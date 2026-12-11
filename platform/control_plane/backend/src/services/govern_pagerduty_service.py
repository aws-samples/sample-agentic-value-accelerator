"""PagerDuty connector — real paging provider behind AI Ops on-call and incidents.

AI Ops has had `source: "pagerduty"` printed on its on-call models since they were
written, while the only thing behind it was `PAGERDUTY_API_KEY` read straight from the
environment in `govern_operations_service._fetch_pagerduty_oncall` — one endpoint
(`/oncalls`), no incidents, no schedules, no connection test, and no way for a customer
to configure it other than editing the container environment. This module is the actual
integration: credentials in AWS Secrets Manager, three measured states, and the four
reads the module needs.

## Deliberately NOT a second convention

Everything structural here is imported from `multicloud_connector_service` rather than
re-implemented, including the private names:

    _SecretsBackedConnector   credential cache, the decaying auth cool-off, auth_state()
    _get_secret / _save_secret  Secrets Manager read/write
    _json_body                refuses a body that hit safe_fetch's size cap
    _CONNECTOR_FETCH_HEADERS  the fixed User-Agent a customer edge can allowlist
    connector_status          the three-state `detail` wording, one copy
    TestConnectionResult / ConnectorStatus / ConnectorWriteResult / MultiCloudIncidentFeed

Every outbound call goes through `core.safe_fetch.fetch`, so the SSRF guard, the pinned
resolved address and the per-hop redirect re-validation apply here exactly as they do to
the ServiceNow and Pega reads.

## Why PagerDuty is NOT in the multi-cloud census

`MultiCloudConnectorService.get_connector_status()` answers for six providers of agent
inventory and cloud spend. PagerDuty is neither: it is a paging provider for AI Ops.
Folding it in would change the denominator every one of those counts is against ("0 of 6
connected" is a measured fact about agent/cost coverage) to answer a different question.
So this connector reports its own `ConnectorStatus` through GET /govern/pagerduty/status,
in the same shape, with the same wording, and the multi-cloud census is left alone.

## Credentials

Secret `ava/connectors/pagerduty`:

    {"api_token": "<PagerDuty REST API token>", "service_region": "us" | "eu"}

`service_region` is optional and absent means `us`, which is PagerDuty's default service
region — absent is a documented default here, not "unset" (same argument as the Pega
token/DX paths). The two API hosts are FIXED LITERALS in this module and selected by that
key; there is no caller-supplied host. That is a deliberate narrowing relative to the
ServiceNow and Pega connectors, which must accept a tenant URL: a PagerDuty REST token is
a bearer credential for a single global SaaS with two published API hosts, so accepting an
arbitrary base URL would mean this platform could be configured to POST that token
anywhere, for no functional gain.

The token itself is never logged, never returned, and never placed in a note. It is
validated for SHAPE before it is written into an `Authorization` header — see
`_validate_pagerduty_token`, which exists because a stored value carrying a newline is
header injection into every request this module makes.

## The three states, never collapsed

    not configured    live=False, source="not-configured" — nothing was asked
    auth rejected     live=False, source="pagerduty"      — PagerDuty was asked and refused
    connected         live=True                            — including a measured zero

`source="not-configured"` on the first arm is not a free-text choice: the frontend's
`classifyRead` (useOpsLiveData.ts) keys the 'not-configured' state off that exact literal,
mirroring `GovernOperationsService._store_provenance`. It is the reason this module's
feeds differ from `ServiceNowConnector.get_incidents`, which pins `source` to a constant
in all three arms — nothing classifies that feed with `classifyRead` yet, and this one is
built to be classified.

It WILL be unconfigured in the development account, and that is the expected reading.

## shifts_defined is None, never 0

`/oncalls` answers for the shift that covers *now*. It is not asked how many shifts exist,
so this module cannot report a count and leaves `CurrentOnCallResponse.shifts_defined`
None. 0 would assert "no rotation was ever defined", which is the distinction
OnCallCenter.tsx keys a red coverage alarm off. `get_schedules()` is how that question
gets an answer.
"""

from __future__ import annotations

import logging
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field

from core import safe_fetch
from core.safe_fetch import SafeFetchError
from core.ttl_cache import get_or_load
from models.govern_operations import (
    CurrentOnCallResponse,
    Incident,
    IncidentSeverity,
    IncidentStatus,
    OnCallPerson,
)
from services.multicloud_connector_service import (
    _CONNECTOR_FETCH_HEADERS,
    ConnectorStatus,
    ConnectorWriteResult,
    MultiCloudIncidentFeed,
    TestConnectionResult,
    _json_body,
    _save_secret,
    _SecretsBackedConnector,
    connector_status,
)

logger = logging.getLogger(__name__)

PAGERDUTY_SECRET_NAME = "ava/connectors/pagerduty"

# The two published PagerDuty REST API hosts, as fixed literals. `service_region` selects
# one; nothing caller-supplied reaches the host. An account provisioned in the EU service
# region answers ONLY on the second host - a US-host call with an EU account's token is a
# 401, which this module would report as a rejected credential, so the key is required for
# those accounts even though it is optional for everyone else.
_PAGERDUTY_API_BASES = {
    "us": "https://api.pagerduty.com",
    "eu": "https://api.eu.pagerduty.com",
}
_PAGERDUTY_DEFAULT_SERVICE_REGION = "us"

# Selects REST API v2. PagerDuty treats this header as the API version selector, and a
# plain `application/json` gets the older default, so it overrides the `Accept` in
# _CONNECTOR_FETCH_HEADERS (whose User-Agent is kept - see that constant for why a
# customer edge routinely 403s a UA-less request).
_PAGERDUTY_ACCEPT = "application/vnd.pagerduty+json;version=2"

# PagerDuty's own maximum for `limit` on a list endpoint. One page, hard cap, and the floor
# is DISCLOSED rather than walked with `offset`: an offset walk over a customer's incident
# table is an unbounded read against their production paging system. Same choice, and the
# same disclosure, as the ServiceNow and Pega reads.
_PAGERDUTY_PAGE_SIZE = 100

# PagerDuty refuses an `/incidents` window wider than six months, so the clamp is the
# API's constraint rather than a local preference. Clamped rather than rejected for the
# reason _servicenow_window_days gives: every call site is internal, and the clamp is also
# the injection guard, since only an int is ever interpolated.
_PAGERDUTY_MIN_WINDOW_DAYS = 1
_PAGERDUTY_MAX_WINDOW_DAYS = 180
_PAGERDUTY_DEFAULT_WINDOW_DAYS = 30

# How long a SUCCESSFUL auth probe is trusted before the next caller re-probes. The OAuth
# connectors get this for free from their token expiry; a PagerDuty REST token does not
# expire, so without a window every is_connected() call would spend a round trip on
# /abilities. 900s is the same order as a token lifetime and short enough that a revoked
# token is noticed within the quarter hour. Monotonic, so a clock step cannot extend it.
_AUTH_VERIFY_TTL_SECONDS = 900

# Response cache TTLs. Deliberately short: an on-call rota that is fifteen minutes stale is
# worse than no answer during an incident. `should_cache=lambda r: r.live` everywhere, so a
# not-configured or rejected answer is never cached - it must re-probe as soon as an
# operator fixes the secret.
_TTL_ONCALL = 60
_TTL_INCIDENTS = 120
_TTL_SCHEDULES = 300

# A PagerDuty REST API token as issued: the legacy 20-character form
# (`y_NbAkKc66ryYTWUXYEu`) and the newer `u+`-prefixed one both fall inside this class. The
# bounds are generous because the point is NOT to predict PagerDuty's token format - it is
# to guarantee the value is a single line of printable ASCII before it is written into an
# `Authorization` header. See _validate_pagerduty_token.
_PAGERDUTY_TOKEN_RE = re.compile(r"[A-Za-z0-9+/_=.~-]{12,200}")

# triggered | acknowledged | resolved are the only three statuses a v2 incident has.
# `acknowledged` maps to INVESTIGATING because someone has taken it and is working it,
# which is what that value means. Nothing maps to IDENTIFIED or MONITORING: both assert a
# diagnosis or a landed fix, and PagerDuty's status field makes neither claim.
_PAGERDUTY_INCIDENT_STATUS = {
    "triggered": IncidentStatus.OPEN,
    "acknowledged": IncidentStatus.INVESTIGATING,
    "resolved": IncidentStatus.RESOLVED,
}

# PagerDuty priority (an optional account feature) -> IncidentSeverity. The label is the
# account's own, so this reads the standard P1..P5 names and falls through for a renamed
# scale rather than guessing at one.
#
# When an account has NO priorities configured - which is the common case - severity takes
# IncidentSeverity's own default of SEV3 and `urgency` is preserved in `tags`. urgency is
# deliberately NOT force-mapped onto a severity band: it is a two-value routing flag
# (high/low), and turning `high` into SEV1 or SEV2 invents an emergency band PagerDuty
# never asserted, exactly as _SERVICENOW_INCIDENT_SEVERITY refuses to guess from an
# unrecognised priority.
_PAGERDUTY_PRIORITY_SEVERITY = {
    "p1": IncidentSeverity.SEV1,
    "p2": IncidentSeverity.SEV2,
    "p3": IncidentSeverity.SEV3,
    "p4": IncidentSeverity.SEV4,
    "p5": IncidentSeverity.SEV4,
}


class InvalidPagerDutyTokenError(ValueError):
    """A stored api_token that is not a single line of printable ASCII.

    Its message names the GRAMMAR and never the value, and unlike
    `InvalidConnectorIdentifierError` the value is not logged either: this one is the
    credential. A caller that cannot see the rejected bytes can still fix it, because the
    only way to fail this check is to have pasted something that is not a token.
    """


class InvalidPagerDutyRegionError(ValueError):
    """A stored service_region that is not one of PagerDuty's published API regions.

    Safe to return verbatim: the message names the two accepted values, and the rejected
    one is a short region token rather than a credential. Logged with %r for the same
    reason `_url_path_credential` logs its field - an operator cannot fix a stored value
    nobody will name.
    """


class _PagerDutyReadError(Exception):
    """A PagerDuty read that came back, but not with rows.

    Carries the user-visible sentence so every caller reports an identical condition
    identically. Mirrors `_ServiceNowReadError`.
    """

    def __init__(self, note: str) -> None:
        super().__init__(note)
        self.note = note


def _validate_pagerduty_token(value: Optional[str]) -> str:
    """Return `value` if it is shaped like a PagerDuty REST API token, else raise.

    This is not a guess at PagerDuty's token format and it is not an authorisation check -
    only PagerDuty can say whether a token works, and `_probe_auth` asks. What it
    guarantees is narrower and load-bearing: the value is a single line of printable ASCII
    before it is interpolated into

        Authorization: Token token=<value>

    A stored token carrying a CR/LF splits that header and appends attacker-chosen headers
    to every request this module makes; one carrying a non-latin-1 character raises
    UnicodeEncodeError inside http.client, surfacing as an unexplained transport failure
    rather than as the configuration error it is. Neither is hypothetical for a value an
    admin pastes into a form and an operator can edit straight into Secrets Manager.

    Surrounding whitespace is trimmed and the trimmed value is what is returned and used -
    validating one string and sending another is how this class of check gets bypassed.
    A trailing newline from a copy-paste is therefore accepted and cleaned, which is the
    common case; whitespace INSIDE the token is refused.
    """
    if not isinstance(value, str) or not value.strip():
        raise InvalidPagerDutyTokenError("api_token must be a non-empty string")
    candidate = value.strip()
    if not _PAGERDUTY_TOKEN_RE.fullmatch(candidate):
        # The value is deliberately absent from this message AND from any log line: it is
        # the credential. The grammar is everything the operator needs.
        raise InvalidPagerDutyTokenError(
            "api_token must be 12 to 200 characters of letters, digits and the symbols "
            "'+', '/', '_', '=', '.', '~' or '-' - the shape PagerDuty issues a REST API "
            "token in. Whitespace and control characters are refused because the value is "
            "written into an Authorization header."
        )
    return candidate


def _validate_pagerduty_service_region(value: Optional[str]) -> str:
    """Return the API region token for `value`, defaulting to `us` when absent.

    Absent means "the US service region", which is PagerDuty's default and the region every
    account is in unless it was explicitly provisioned in the EU. That is a documented
    default rather than an unset field, so it is not an error.

    A value that is present but unknown IS an error, and is not silently defaulted: an
    account in the EU region whose key was typed `eu-west-1` would otherwise be called on
    the US host, get a 401, and be reported as a rejected credential - pointing the
    operator at the token instead of at the typo.
    """
    if value is None or (isinstance(value, str) and not value.strip()):
        return _PAGERDUTY_DEFAULT_SERVICE_REGION
    if not isinstance(value, str):
        raise InvalidPagerDutyRegionError(
            "service_region must be a string: 'us' or 'eu'"
        )
    candidate = value.strip().lower()
    if candidate not in _PAGERDUTY_API_BASES:
        raise InvalidPagerDutyRegionError(
            "service_region must be 'us' or 'eu' - the two PagerDuty API service regions. "
            "Leave it unset for 'us'."
        )
    return candidate


def _pagerduty_window_days(days: Any) -> int:
    """Clamp a requested window to [1, 180] days. See _PAGERDUTY_MAX_WINDOW_DAYS."""
    try:
        requested = int(days)
    except (TypeError, ValueError):
        requested = _PAGERDUTY_DEFAULT_WINDOW_DAYS
    return max(_PAGERDUTY_MIN_WINDOW_DAYS, min(requested, _PAGERDUTY_MAX_WINDOW_DAYS))


def _pd_datetime(value: Any) -> Optional[datetime]:
    """Parse a PagerDuty ISO-8601 timestamp into a NAIVE UTC datetime, or None.

    Naive to match the Operations models, whose every timestamp default is
    `datetime.utcnow()`. Returning an aware datetime here would put two serialisations of
    the same instant in one list - some rows with `+00:00`, some without - and
    `parseUtc` in useOpsLiveData.ts reads an offset-less timestamp as UTC, so a mixed list
    renders some shift boundaries hours out.

    An unparseable or empty value returns None rather than a substituted `now`.
    """
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)
    return parsed


def _pd_str(value: Any) -> str:
    """A PagerDuty scalar as a stripped string, or "" - never the literal "None"."""
    if value is None or isinstance(value, (dict, list, bool)):
        return ""
    return str(value).strip()


def _pd_summary(obj: Any) -> str:
    """The `summary` of a PagerDuty reference object, or "".

    Every v2 reference (`service`, `schedule`, `escalation_policy`, `assignee`) carries a
    human label in `summary`. A reference with no summary resolves to an opaque 7-character
    id, which is not a label, so this returns empty instead - the same choice `_sn_label`
    makes for a sys_id.
    """
    if not isinstance(obj, dict):
        return ""
    return _pd_str(obj.get("summary"))


def _pd_text(value: Any, limit: int) -> str:
    """Free text truncated to what the target model accepts.

    `Incident.title` is max_length=500 and `Incident.description` is max_length=5000, so an
    over-long PagerDuty value would raise ValidationError and drop the whole row. Truncated
    with a marker rather than silently, so a reader can tell the text is not the full value.
    """
    text = _pd_str(value)
    if len(text) <= limit:
        return text
    return text[: limit - 1].rstrip() + "…"


# ─── Response models ───────────────────────────────────────────────────────────

class PagerDutySchedule(BaseModel):
    """One PagerDuty on-call schedule DEFINITION - a rotation, not a shift.

    A new shape rather than a reuse, because nothing existing fits: `OnCallShift` is a
    person in a time window, and `/schedules` returns the rotations themselves. Squeezing
    a rotation into `OnCallShift` would require inventing start and end times.
    """

    id: str
    name: str
    time_zone: Optional[str] = None
    description: Optional[str] = None
    html_url: Optional[str] = None
    user_count: Optional[int] = Field(
        None,
        description=(
            "Members of the rotation. None when the list response carried no user roster - "
            "never 0, which would assert an empty rotation on a field that was not "
            "returned."
        ),
    )


class PagerDutySchedulesResponse(BaseModel):
    """The rotations defined in PagerDuty.

    This is the endpoint that answers the question `CurrentOnCallResponse.shifts_defined`
    cannot when the source is PagerDuty: `total` here is a measured count of rotations, so
    "nobody is on call" can be told apart from "no rotation exists" WITHOUT this module
    inventing a 0 on the on-call read. A caller that wants that distinction must read both.
    """

    schedules: List[PagerDutySchedule] = Field(default_factory=list)
    total: int = 0
    live: bool = False
    source: str = "pagerduty-schedules"
    note: Optional[str] = None


# Stored-configuration notes, defined once because three reads report them identically.
# Neither names the rejected value: the first is a short region token that is logged at the
# point of rejection, and the second IS the credential and is never named anywhere.
_STORED_REGION_NOTE = (
    "The stored PagerDuty service_region is not 'us' or 'eu', so no request was sent. "
    "Re-save it in Settings > Connectors."
)
_STORED_TOKEN_NOTE = (
    "The stored PagerDuty API token is not shaped like a REST API token, so it was not "
    "sent. Re-paste it in Settings > Connectors."
)


# ─── Connector ─────────────────────────────────────────────────────────────────

class PagerDutyConnector(_SecretsBackedConnector):
    """PagerDuty REST API v2 connector: on-call, incidents, schedules, connection test.

    Inherits the credential cache, its invalidation, and the DECAYING auth cool-off from
    `_SecretsBackedConnector`. It does not inherit the token expiry, because a PagerDuty
    REST token does not expire - so the success side is rate-limited by
    `_auth_verified_until` instead, and `invalidate_credentials` is extended to clear it.
    Without that extension a token repaired through Settings > Connectors would keep being
    reported on the strength of a probe against the OLD token.
    """

    _label = "PagerDuty"
    _secret_names = (PAGERDUTY_SECRET_NAME,)

    def __init__(self, region: str = "us-east-1"):
        super().__init__(region)
        # Monotonic deadline, not a datetime: an NTP step must not be able to extend or
        # skip this window. Same argument as the cool-off timers in the base class.
        self._auth_verified_until: Optional[float] = None

    # ── Credentials ───────────────────────────────────────────────────────────

    def invalidate_credentials(self) -> None:
        """Forget everything learned about the current credentials, verification included."""
        super().invalidate_credentials()
        self._auth_verified_until = None

    def is_configured(self) -> bool:
        """Whether an api_token is PRESENT - not whether PagerDuty accepts it.

        Presence only, matching `AzureConnector.is_configured`: this stays True for a token
        PagerDuty 401s. `is_connected()` and `auth_state()` carry the measured outcome.

        A token that is present but malformed is still "configured" here, and the verdict
        on its shape is recorded by `_probe_auth` as `incomplete` - the same split the
        Azure connector makes between "the field is there" and "this platform can use it".
        """
        creds = self._load_credentials()
        return bool(creds and _pd_str(creds.get("api_token")))

    def _api_base(self, creds: Dict[str, Any]) -> str:
        """The PagerDuty API host for this account. A fixed literal, selected not built."""
        try:
            region = _validate_pagerduty_service_region(creds.get("service_region"))
        except InvalidPagerDutyRegionError:
            # %r on a caller-supplied value: repr escapes an embedded CR/LF that would
            # otherwise forge a second log record. Safe to name - it is a region token,
            # not the credential.
            logger.warning(
                "%s: stored service_region %r is not a PagerDuty API region",
                self._label,
                creds.get("service_region"),
            )
            raise
        return _PAGERDUTY_API_BASES[region]

    def _api_token(self, creds: Dict[str, Any]) -> str:
        """The stored token, shape-validated. Never logged, by this method or its caller."""
        return _validate_pagerduty_token(creds.get("api_token"))

    @staticmethod
    def _headers(token: str) -> Dict[str, str]:
        """Request headers carrying the REST token.

        The returned dict holds the credential, so it is built per call and never logged,
        stored on the instance, or put in a response. `_CONNECTOR_FETCH_HEADERS` supplies
        the User-Agent; `Accept` is overridden to select API v2.
        """
        return {
            **_CONNECTOR_FETCH_HEADERS,
            "Accept": _PAGERDUTY_ACCEPT,
            "Authorization": f"Token token={token}",
        }

    # ── Auth measurement ──────────────────────────────────────────────────────

    def _auth_verified(self) -> bool:
        """Whether a successful probe is still inside its trust window."""
        if self._auth_verified_until is None:
            return False
        return time.monotonic() < self._auth_verified_until

    def _probe_auth(self) -> bool:
        """Ask PagerDuty whether the stored token is accepted. Cached and cooled off.

        `GET /abilities` is the probe because it is the one authenticated endpoint that
        answers for BOTH token kinds: a `/users/me` probe 400s for an account-level REST
        API token, which is the kind an integration is normally given, so it would report a
        perfectly good token as rejected.

        Returns False without sending anything while a cool-off is running, so a 401 costs
        one request per 900s rather than one per poll - the asymmetry
        `_SecretsBackedConnector` exists to fix.
        """
        creds = self._load_credentials()
        if not creds:
            return False
        if self._auth_verified():
            return True
        if self._auth_suppressed():
            return False

        try:
            base = self._api_base(creds)
            token = self._api_token(creds)
        except InvalidPagerDutyRegionError:
            self._mark_auth_incomplete("stored service_region is not 'us' or 'eu'")
            return False
        except InvalidPagerDutyTokenError:
            # The detail reaches the UI through ConnectorStatus.auth_detail, so it names the
            # field and the problem and never the value.
            self._mark_auth_incomplete("stored api_token is not shaped like a PagerDuty token")
            return False

        try:
            response = safe_fetch.fetch(
                f"{base}/abilities", headers=self._headers(token), timeout=10
            )
        except SafeFetchError as e:
            # Reason and detail only. The detail names the host and its resolved address and
            # belongs in a log, not a response; %r because it can quote an upstream string.
            logger.warning(
                "PagerDuty auth probe refused or failed: %s (%r)", e.reason, e.detail
            )
            self._mark_auth_fetch_error(e)
            return False
        except Exception as e:
            self._mark_auth_error(e)
            return False

        if response.status == 200:
            self._mark_auth_ok()
            self._auth_verified_until = time.monotonic() + _AUTH_VERIFY_TTL_SECONDS
            return True
        self._auth_verified_until = None
        self._mark_auth_status(response.status)
        return False

    def is_connected(self) -> bool:
        """Whether PagerDuty accepted the stored token, as last measured.

        During a cool-off this answers from the recorded failure rather than re-sending a
        request that just failed, so it is "the last measurement said no", never a guess.
        """
        return self._probe_auth()

    def status(self) -> ConnectorStatus:
        """This connector's three-state status, in the shared connector shape.

        Deliberately NOT part of `MultiCloudConnectorService.get_connector_status()`; see
        the module docstring for why the six-provider denominator is left alone.
        """
        return connector_status(
            self,
            provider="pagerduty",
            label="PagerDuty (On-Call + Incidents)",
            source="pagerduty",
            connected_detail="Connected — live on-call and incident data from PagerDuty.",
            config_hint="Add a PagerDuty REST API token.",
        )

    # ── Shared note wording ───────────────────────────────────────────────────

    def _not_configured_note(self, subject: str) -> str:
        """State 1 of 3: nothing was asked, so there is nothing to report but that."""
        return (
            f"PagerDuty is not configured, so no {subject} lookup was attempted. Add a "
            "PagerDuty REST API token in Settings > Connectors."
        )

    def _auth_failed_note(self, subject: str) -> str:
        """State 2 of 3: PagerDuty WAS asked and refused. Not a measured zero.

        Worded to stay distinguishable from state 3 in the UI, because the two are one
        boolean apart in a payload and miles apart in meaning: an empty list under
        live=False means "we could not look", an empty list under live=True means "we
        looked and there are none". A paging provider is exactly the surface where the
        difference matters - rendering "0 incidents" for a rejected token tells an operator
        their fleet is quiet when nobody actually asked.
        """
        return (
            f"PagerDuty rejected or did not answer this request "
            f"({self.auth_detail() or 'no successful authentication measured'}), so no "
            f"{subject} could be read. This is not a measured zero - PagerDuty was asked."
        )

    @staticmethod
    def _join_notes(*notes: Optional[str]) -> Optional[str]:
        parts = [n for n in notes if n]
        return " ".join(parts) if parts else None

    def _page_floor_note(self, count: int, subject: str) -> Optional[str]:
        """Disclose that a full page is a floor, not a total. See _PAGERDUTY_PAGE_SIZE."""
        if count < _PAGERDUTY_PAGE_SIZE:
            return None
        return (
            f"Showing the newest {_PAGERDUTY_PAGE_SIZE} {subject}; this read is capped at "
            "one page, so the count is a floor rather than a total."
        )

    @staticmethod
    def _skipped_note(skipped: int, total: int, subject: str) -> Optional[str]:
        """Disclose rows that came back but could not be mapped.

        Dropping them silently would under-report under a live badge, which is the same
        defect as a fabricated number pointed the other way.
        """
        if not skipped:
            return None
        return (
            f"{skipped} of {total} {subject} returned by PagerDuty could not be mapped and "
            "are not shown."
        )

    # ── Reads ─────────────────────────────────────────────────────────────────

    def _read_collection(self, path: str, key: str, params: Dict[str, str]) -> List[Dict[str, Any]]:
        """Read one page of a PagerDuty list endpoint and return its rows.

        `path` and `key` are module-level literals, never caller input. Raises
        _PagerDutyReadError for a non-2xx or a body whose `key` is not a list; returns []
        for a 200 carrying an empty list, which is a MEASUREMENT the caller must report as
        one.
        """
        creds = self._load_credentials()
        if not creds:
            # Reachable only if the secret was invalidated between the caller's
            # is_configured() check and here. Reported as "cannot look", not as an error.
            raise _PagerDutyReadError(self._not_configured_note(key))
        base = self._api_base(creds)
        token = self._api_token(creds)

        response = safe_fetch.fetch(
            f"{base}{path}", headers=self._headers(token), params=params, timeout=15
        )

        if response.status != 200:
            # Status only. A PagerDuty error body echoes the request and can name account
            # internals, and this sentence is user-visible.
            logger.warning("PagerDuty %s query failed: %s", path, response.status)
            if response.status in (401, 403):
                # A read verdict is an auth verdict, so it feeds the same state machine the
                # probe does - otherwise a token that passes /abilities but cannot read
                # incidents would keep this connector reporting auth_state "ok" while every
                # read failed, and would re-send the failing read on every poll.
                self._auth_verified_until = None
                self._mark_auth_status(response.status)
                raise _PagerDutyReadError(
                    f"PagerDuty returned HTTP {response.status} for {path}. The token was "
                    "accepted but is not permitted to read this data - check the token's "
                    "access level and, for a user token, that the user can see these "
                    "objects."
                )
            if response.status == 429:
                self._mark_auth_status(response.status)
                raise _PagerDutyReadError(
                    f"PagerDuty rate-limited this request (HTTP 429) for {path}, so no rows "
                    "were read. Retried automatically; this is not a measured zero."
                )
            raise _PagerDutyReadError(f"PagerDuty {path} returned HTTP {response.status}.")

        data = _json_body(response)
        rows = data.get(key) if isinstance(data, dict) else None
        if not isinstance(rows, list):
            # A 200 whose body has no `key` list is not an empty collection. Refusing here
            # keeps it out of the measured-zero arm.
            raise _PagerDutyReadError(
                f"PagerDuty returned HTTP 200 for {path} with no '{key}' list - the "
                "response did not come from the REST API v2 endpoint this expects."
            )
        return [row for row in rows if isinstance(row, dict)]

    def get_oncall(self) -> CurrentOnCallResponse:
        """Who is on call right now, with escalation level and schedule name.

        Maps onto the Operations store's own `CurrentOnCallResponse`, so no frontend type
        is added: `primary` is the lowest escalation level PagerDuty reports, `secondary`
        the next distinct one above it.

        `shifts_defined` is None in EVERY arm, including the connected one, and that is the
        single most important line in this method. `/oncalls` is asked who covers *now*; it
        is not asked how many rotations exist, so there is no count to report. A 0 there
        asserts "no rotation was ever defined", which OnCallCenter.tsx treats as the NOT-an-
        incident case, while ">0 with no primary" is a real red coverage alarm. Reporting 0
        from a source that was never asked would silence a genuine gap. `get_schedules()`
        is the read that answers the rotation-count question.

        Sorted by escalation level rather than taking the first two rows in payload order:
        PagerDuty does not document `/oncalls` as ordered, and "primary" means level 1.
        """
        source_live = "pagerduty-oncalls"

        if not self.is_configured():
            return CurrentOnCallResponse(
                live=False,
                # The literal the frontend's classifyRead keys 'not-configured' off. See
                # the module docstring.
                source="not-configured",
                note=self._not_configured_note("on-call"),
            )
        if not self._probe_auth():
            return CurrentOnCallResponse(
                live=False,
                source="pagerduty",
                note=self._auth_failed_note("on-call rota"),
            )

        try:
            rows = self._read_collection(
                "/oncalls",
                "oncalls",
                {
                    "time_zone": "UTC",
                    "limit": str(_PAGERDUTY_PAGE_SIZE),
                    # Expands each `user` reference into a full user object, which is the
                    # only way `email` arrives - a bare reference carries id and summary
                    # only, and OnCallPerson.email would then be an empty string for every
                    # person. Only users are expanded: schedule and escalation policy
                    # summaries come in the reference for free.
                    "include[]": "users",
                },
            )
        except _PagerDutyReadError as e:
            return CurrentOnCallResponse(live=False, source="pagerduty", note=e.note)
        except InvalidPagerDutyRegionError:
            return CurrentOnCallResponse(
                live=False,
                source="pagerduty",
                note=_STORED_REGION_NOTE,
            )
        except InvalidPagerDutyTokenError:
            return CurrentOnCallResponse(
                live=False, source="pagerduty", note=_STORED_TOKEN_NOTE
            )
        except SafeFetchError as e:
            logger.warning("PagerDuty on-call read refused or failed: %s (%r)", e.reason, e.detail)
            return CurrentOnCallResponse(
                live=False, source="pagerduty", note=f"PagerDuty API error: {e.reason}"
            )
        except Exception as e:
            # Type only: a failure raised while reading the response can quote the
            # response, which names people.
            logger.warning("PagerDuty on-call read failed: %s", type(e).__name__)
            return CurrentOnCallResponse(
                live=False, source="pagerduty", note=f"PagerDuty API error: {type(e).__name__}"
            )

        entries = [e for e in (_map_oncall_entry(row) for row in rows) if e is not None]
        entries.sort(key=lambda e: e[0].escalation_level)
        skipped = len(rows) - len(entries)

        if not entries:
            note = (
                "PagerDuty answered with nobody currently on call. That is a measured zero "
                "from a provider that responded, not a failed lookup. It does NOT mean no "
                "rotation exists: /oncalls reports the current shift only, which is why "
                "`shifts_defined` is null - read /govern/pagerduty/schedules to find out "
                "whether any rotation is defined."
            )
            return CurrentOnCallResponse(
                live=True,
                source=source_live,
                note=self._join_notes(note, self._skipped_note(skipped, len(rows), "on-call entries")),
                # Explicitly None, not 0, and not omitted - see the docstring.
                shifts_defined=None,
            )

        primary, primary_meta = entries[0]
        secondary = None
        for person, _meta in entries[1:]:
            if person.escalation_level > primary.escalation_level:
                secondary = person
                break

        caveats: List[str] = [
            "`shifts_defined` is null because PagerDuty's /oncalls answers for the current "
            "shift only and was not asked for a rotation count; read "
            "/govern/pagerduty/schedules for that."
        ]
        if not primary_meta["schedule_name"]:
            # A real and actionable distinction: a user attached straight to an escalation
            # policy is permanently on call with no rotation and no shift end, which reads
            # identically to a missing schedule name unless it is said.
            caveats.append(
                "The primary is attached directly to an escalation policy rather than "
                "through a rotating schedule, so PagerDuty reports no schedule and no "
                "shift end for them."
            )
        caveats.append(self._page_floor_note(len(rows), "on-call entries") or "")
        caveats.append(self._skipped_note(skipped, len(rows), "on-call entries") or "")

        return CurrentOnCallResponse(
            primary=primary,
            secondary=secondary,
            escalation_policy=primary_meta["escalation_policy"] or None,
            schedule_name=primary_meta["schedule_name"] or None,
            shift_ends_at=primary_meta["end"],
            shifts_defined=None,
            live=True,
            source=source_live,
            note=self._join_notes(*caveats),
        )

    def get_incidents(self, days: int = _PAGERDUTY_DEFAULT_WINDOW_DAYS) -> MultiCloudIncidentFeed:
        """PagerDuty incidents created in the last `days` days.

        Returns the Operations store's own `Incident` rows inside the same
        `MultiCloudIncidentFeed` envelope the ServiceNow ITSM feed uses, so a caller can
        concatenate PagerDuty, ServiceNow and the store's own incidents with no new type.

        `source` follows `_store_provenance` rather than the ServiceNow feed's fixed string
        - see the module docstring for why the not-configured arm has to say
        "not-configured" verbatim.
        """
        window = _pagerduty_window_days(days)

        if not self.is_configured():
            return MultiCloudIncidentFeed(
                provider="pagerduty",
                window_days=window,
                live=False,
                source="not-configured",
                note=self._not_configured_note("incident"),
            )
        if not self._probe_auth():
            return MultiCloudIncidentFeed(
                provider="pagerduty",
                window_days=window,
                live=False,
                source="pagerduty",
                note=self._auth_failed_note("incidents"),
            )

        until = datetime.now(timezone.utc)
        since = until - timedelta(days=window)
        try:
            rows = self._read_collection(
                "/incidents",
                "incidents",
                {
                    # PagerDuty resolves the window against these absolute instants, so the
                    # boundary is not this process guessing at the account's timezone.
                    "since": since.replace(microsecond=0).isoformat(),
                    "until": until.replace(microsecond=0).isoformat(),
                    "limit": str(_PAGERDUTY_PAGE_SIZE),
                    "time_zone": "UTC",
                    "sort_by": "created_at:desc",
                    # Skip the total-count computation. This read is capped at one page and
                    # never consults the count, and on a large incident table it is the
                    # expensive half of the request.
                    "total": "false",
                },
            )
        except _PagerDutyReadError as e:
            return MultiCloudIncidentFeed(
                provider="pagerduty", window_days=window, live=False, source="pagerduty",
                note=e.note,
            )
        except InvalidPagerDutyRegionError:
            return MultiCloudIncidentFeed(
                provider="pagerduty", window_days=window, live=False, source="pagerduty",
                note=_STORED_REGION_NOTE,
            )
        except InvalidPagerDutyTokenError:
            return MultiCloudIncidentFeed(
                provider="pagerduty", window_days=window, live=False, source="pagerduty",
                note=_STORED_TOKEN_NOTE,
            )
        except SafeFetchError as e:
            logger.warning("PagerDuty incident read refused or failed: %s (%r)", e.reason, e.detail)
            return MultiCloudIncidentFeed(
                provider="pagerduty", window_days=window, live=False, source="pagerduty",
                note=f"PagerDuty API error: {e.reason}",
            )
        except Exception as e:
            # Type only, not str(e): an incident title is customer narrative and a parse
            # failure can quote it.
            logger.warning("PagerDuty incident read failed: %s", type(e).__name__)
            return MultiCloudIncidentFeed(
                provider="pagerduty", window_days=window, live=False, source="pagerduty",
                note=f"PagerDuty API error: {type(e).__name__}",
            )

        incidents: List[Incident] = []
        skipped = 0
        for row in rows:
            mapped = _map_pagerduty_incident(row)
            if mapped is None:
                skipped += 1
                continue
            incidents.append(mapped)

        if not rows:
            note = (
                f"PagerDuty reported no incident created in the last {window} days - a "
                "measured zero from a provider that answered, not a failed lookup."
            )
        else:
            note = self._join_notes(
                self._page_floor_note(len(rows), "incidents"),
                self._skipped_note(skipped, len(rows), "incidents"),
            )

        return MultiCloudIncidentFeed(
            provider="pagerduty",
            incidents=incidents,
            total=len(incidents),
            window_days=window,
            live=True,
            source="pagerduty-incidents",
            note=note,
        )

    def get_schedules(self) -> PagerDutySchedulesResponse:
        """The on-call rotations defined in PagerDuty.

        This is the honest answer to the question `get_oncall()` refuses to guess at: a
        measured count of rotations. `total == 0` under `live=True` means PagerDuty was
        asked and has no schedule defined; `live=False` means it was not asked or refused.
        """
        if not self.is_configured():
            return PagerDutySchedulesResponse(
                live=False,
                source="not-configured",
                note=self._not_configured_note("schedule"),
            )
        if not self._probe_auth():
            return PagerDutySchedulesResponse(
                live=False, source="pagerduty", note=self._auth_failed_note("schedules")
            )

        try:
            rows = self._read_collection(
                "/schedules",
                "schedules",
                {"limit": str(_PAGERDUTY_PAGE_SIZE), "total": "false", "time_zone": "UTC"},
            )
        except _PagerDutyReadError as e:
            return PagerDutySchedulesResponse(live=False, source="pagerduty", note=e.note)
        except InvalidPagerDutyRegionError:
            return PagerDutySchedulesResponse(
                live=False, source="pagerduty", note=_STORED_REGION_NOTE
            )
        except InvalidPagerDutyTokenError:
            return PagerDutySchedulesResponse(
                live=False, source="pagerduty", note=_STORED_TOKEN_NOTE
            )
        except SafeFetchError as e:
            logger.warning("PagerDuty schedule read refused or failed: %s (%r)", e.reason, e.detail)
            return PagerDutySchedulesResponse(
                live=False, source="pagerduty", note=f"PagerDuty API error: {e.reason}"
            )
        except Exception as e:
            logger.warning("PagerDuty schedule read failed: %s", type(e).__name__)
            return PagerDutySchedulesResponse(
                live=False, source="pagerduty", note=f"PagerDuty API error: {type(e).__name__}"
            )

        schedules: List[PagerDutySchedule] = []
        skipped = 0
        for row in rows:
            mapped = _map_pagerduty_schedule(row)
            if mapped is None:
                skipped += 1
                continue
            schedules.append(mapped)

        if not rows:
            note = (
                "PagerDuty has no on-call schedule defined - a measured zero from a "
                "provider that answered. Nobody being on call is expected in that state "
                "and is not a coverage gap."
            )
        else:
            note = self._join_notes(
                self._page_floor_note(len(rows), "schedules"),
                self._skipped_note(skipped, len(rows), "schedules"),
            )

        return PagerDutySchedulesResponse(
            schedules=schedules,
            total=len(schedules),
            live=True,
            source="pagerduty-schedules",
            note=note,
        )

    def test_connection(self) -> TestConnectionResult:
        """Test the PagerDuty connection and report what was actually measured."""
        # An operator-triggered test reports tested_at = now, so it must measure the
        # credentials as they are NOW: re-read the secret and drop any cool-off and any
        # verification window, or a token repaired seconds ago is reported as still failing.
        self.invalidate_credentials()
        start_time = time.time()
        tested_at = datetime.now(timezone.utc).isoformat()

        if not self.is_configured():
            return TestConnectionResult(
                provider="pagerduty",
                success=False,
                message="Not configured. Add a PagerDuty REST API token.",
                tested_at=tested_at,
            )

        creds = self._load_credentials() or {}
        try:
            base = self._api_base(creds)
            token = self._api_token(creds)
        except InvalidPagerDutyRegionError as e:
            # A verdict on stored configuration, not on PagerDuty. Reporting it as
            # "Connection failed" would send the operator to check the network for a value
            # this module refused to build a URL from. The message names the two accepted
            # values and nothing else.
            self._mark_auth_incomplete("stored service_region is not 'us' or 'eu'")
            return TestConnectionResult(
                provider="pagerduty",
                success=False,
                message=f"Stored connector configuration rejected: {e} Re-save it in "
                        f"Settings > Connectors.",
                details={"error": "invalid_stored_service_region"},
                latency_ms=int((time.time() - start_time) * 1000),
                tested_at=tested_at,
            )
        except InvalidPagerDutyTokenError as e:
            self._mark_auth_incomplete("stored api_token is not shaped like a PagerDuty token")
            return TestConnectionResult(
                provider="pagerduty",
                success=False,
                message=f"Stored API token rejected before it was sent: {e}",
                details={"error": "invalid_stored_token"},
                latency_ms=int((time.time() - start_time) * 1000),
                tested_at=tested_at,
            )

        try:
            response = safe_fetch.fetch(
                f"{base}/abilities", headers=self._headers(token), timeout=10
            )
        except SafeFetchError as e:
            # Reason only. e.detail names the host and its resolved address and goes to the
            # log; %r because it can quote an upstream-supplied string.
            logger.warning("PagerDuty connection test refused or failed: %s (%r)", e.reason, e.detail)
            self._mark_auth_fetch_error(e)
            return TestConnectionResult(
                provider="pagerduty",
                success=False,
                message=f"Connection failed: {e.reason}",
                details={"error": e.reason, "auth_state": self.auth_state()},
                latency_ms=int((time.time() - start_time) * 1000),
                tested_at=tested_at,
            )
        except Exception as e:
            self._mark_auth_error(e)
            return TestConnectionResult(
                provider="pagerduty",
                success=False,
                message=f"Connection failed: {type(e).__name__}",
                details={"error": type(e).__name__, "auth_state": self.auth_state()},
                latency_ms=int((time.time() - start_time) * 1000),
                tested_at=tested_at,
            )

        latency_ms = int((time.time() - start_time) * 1000)

        if response.status == 200:
            self._mark_auth_ok()
            self._auth_verified_until = time.monotonic() + _AUTH_VERIFY_TTL_SECONDS
            abilities: List[str] = []
            try:
                body = _json_body(response)
                if isinstance(body, dict) and isinstance(body.get("abilities"), list):
                    # PagerDuty's own feature flags for the account, e.g.
                    # "teams", "urgencies", "priorities". Reported because "priorities" is
                    # exactly what decides whether get_incidents can band a severity at all.
                    abilities = [a for a in body["abilities"] if isinstance(a, str)][:40]
            except SafeFetchError:
                # A 200 that PagerDuty authenticated is still a successful connection test;
                # only the ability list is unavailable, and it is reported as absent.
                abilities = []
            return TestConnectionResult(
                provider="pagerduty",
                success=True,
                message=(
                    f"Connected to PagerDuty ({base}). "
                    + (
                        f"{len(abilities)} account abilities reported."
                        if abilities
                        else "The ability list was not readable, so it is not reported."
                    )
                ),
                details={
                    "api_base": base,
                    "abilities": abilities,
                    "priorities_enabled": "priorities" in abilities if abilities else None,
                },
                latency_ms=latency_ms,
                tested_at=tested_at,
            )

        self._mark_auth_status(response.status)
        if response.status in (401, 403):
            message = (
                f"PagerDuty rejected the token (HTTP {response.status}). Check that it is "
                "a REST API token for this account and has not been revoked."
            )
        elif response.status == 429:
            message = (
                "PagerDuty rate-limited the test (HTTP 429), so the token was not "
                "evaluated. Retry in a minute."
            )
        else:
            message = f"PagerDuty returned HTTP {response.status} for the ability check."
        return TestConnectionResult(
            provider="pagerduty",
            success=False,
            message=message,
            details={
                "status_code": response.status,
                "auth_state": self.auth_state(),
                "api_base": base,
            },
            latency_ms=latency_ms,
            tested_at=tested_at,
        )


# ─── Row mapping ───────────────────────────────────────────────────────────────

def _map_oncall_entry(row: Dict[str, Any]):
    """Map one `/oncalls` entry to (OnCallPerson, meta), or None if unmappable.

    None only when the entry names no user id - there is then no stable identity to render
    a person under, and an unnamed "someone is on call" is worse than an honest omission.

    `email` comes from the expanded user object (`include[]=users`). When PagerDuty returns
    a bare reference it is "", which is what `OnCallPerson.email` - a required str with no
    optional form - can honestly hold for an unmeasured address. It is NOT filled with the
    id or a synthesised address.
    """
    user = row.get("user")
    if not isinstance(user, dict):
        return None
    user_id = _pd_str(user.get("id"))
    if not user_id:
        return None

    level_raw = row.get("escalation_level")
    try:
        level = int(level_raw)
    except (TypeError, ValueError):
        # The field's own documented floor. Used only for ordering and for the "primary vs
        # secondary" split, so a missing level sorts as first rather than being dropped.
        level = 1

    person = OnCallPerson(
        id=user_id,
        name=_pd_str(user.get("name")) or _pd_summary(user) or user_id,
        email=_pd_str(user.get("email")),
        # PagerDuty exposes contact methods on a separate endpoint this read does not call,
        # so `phone` stays None rather than being filled from anything else.
        role=_pd_str(user.get("role")) or "engineer",
        escalation_level=max(1, level),
    )
    meta = {
        "schedule_name": _pd_summary(row.get("schedule")),
        "escalation_policy": _pd_summary(row.get("escalation_policy")),
        # None for a user attached directly to an escalation policy: PagerDuty sends null,
        # and there is no shift to end. Never substituted with a computed boundary.
        "end": _pd_datetime(row.get("end")),
    }
    return person, meta


def _map_pagerduty_incident(row: Dict[str, Any]) -> Optional[Incident]:
    """Map one PagerDuty incident onto the store's `Incident`, or None if unmappable.

    None only when the row carries no id, i.e. there is no stable identity to render it
    under. Everything else degrades field by field.

    What is deliberately NOT populated, and why:

      ttd_minutes    No onset signal exists. `created_at` is when PagerDuty opened the
                     incident, which is what this maps to `created_at`, so any difference
                     would be 0 by construction - the exact fabrication
                     Incident.ttd_minutes documents.
      detected_at    Same reason: it would only ever equal `created_at`.
      ttr_minutes    IS populated, from created_at -> resolved_at, and only when PagerDuty
                     reports the incident as resolved. Both are PagerDuty's own
                     timestamps, so it is measured rather than derived.
      affected_agents
                     No join key exists between a PagerDuty service and an AVA agent id: no
                     PagerDuty service carries a runtime ARN and no AVA agent record
                     carries a PagerDuty service id. Guessing a match would put a real page
                     against the wrong agent, which is worse than against none.
      timeline       Would require a per-incident /log_entries read - N+1 requests against
                     a customer's production paging system for data nothing renders.
      resolution_summary
                     PagerDuty has no resolution-note field on the incident object.
      created_by     PagerDuty incidents are usually machine-created, and the human who
                     triggered one lives in `first_trigger_log_entry`, which this read does
                     not fetch. Left None rather than filled with the integration name.
    """
    incident_id = _pd_str(row.get("id"))
    if not incident_id:
        return None

    status_raw = _pd_str(row.get("status")).lower()
    priority_label = _pd_summary(row.get("priority")).lower()
    urgency = _pd_str(row.get("urgency")).lower()

    created = _pd_datetime(row.get("created_at"))
    updated = _pd_datetime(row.get("updated_at")) or _pd_datetime(row.get("last_status_change_at"))
    resolved = None
    if status_raw == "resolved":
        # Only for an incident PagerDuty reports as resolved. `last_status_change_at` is the
        # fallback because `resolved_at` is not on every payload shape, and stamping either
        # onto a still-open incident would assert a resolution that has not happened.
        resolved = _pd_datetime(row.get("resolved_at")) or _pd_datetime(
            row.get("last_status_change_at")
        )

    ttr_minutes: Optional[float] = None
    if created and resolved and resolved >= created:
        ttr_minutes = round((resolved - created).total_seconds() / 60.0, 1)

    # The raw PagerDuty values, preserved so the lossy mappings above lose nothing: an
    # account with no priorities feature keeps its urgency here, and an unrecognised or
    # renamed priority label keeps its own name.
    tags = ["pagerduty"]
    number = _pd_str(row.get("incident_number"))
    if number:
        tags.append(f"pd-number:{number}")
    if status_raw:
        tags.append(f"pd-status:{status_raw}")
    if urgency:
        tags.append(f"pd-urgency:{urgency}")
    priority_display = _pd_summary(row.get("priority"))
    if priority_display:
        tags.append(f"pd-priority:{priority_display}")
    escalation_policy = _pd_summary(row.get("escalation_policy"))
    if escalation_policy:
        tags.append(f"pd-escalation-policy:{escalation_policy}")

    services = [s for s in [_pd_summary(row.get("service"))] if s]

    owner = None
    assignments = row.get("assignments")
    if isinstance(assignments, list):
        for assignment in assignments:
            if not isinstance(assignment, dict):
                continue
            label = _pd_summary(assignment.get("assignee"))
            if label:
                owner = label
                break

    fields: Dict[str, Any] = {
        "id": incident_id,
        # min_length=1, so a blank title needs a real fallback or the row dies.
        "title": _pd_text(row.get("title"), 500) or f"PagerDuty incident {number or incident_id}",
        "description": _pd_text(row.get("description"), 5000),
        "severity": _PAGERDUTY_PRIORITY_SEVERITY.get(priority_label, IncidentSeverity.SEV3),
        "status": _PAGERDUTY_INCIDENT_STATUS.get(status_raw, IncidentStatus.OPEN),
        "affected_services": services,
        "owner": owner,
        "tags": tags,
        "resolved_at": resolved,
        "ttr_minutes": ttr_minutes,
    }
    # Omitted rather than passed as None: both fields are non-optional with a utcnow()
    # default, and passing None would fail validation while passing now() would invent a
    # timestamp for a row PagerDuty gave no usable one for.
    if created:
        fields["created_at"] = created
    if updated or created:
        fields["updated_at"] = updated or created

    try:
        return Incident(**fields)
    except Exception as e:
        # Type only - the payload that failed is customer text.
        logger.warning("PagerDuty incident row could not be mapped: %s", type(e).__name__)
        return None


def _map_pagerduty_schedule(row: Dict[str, Any]) -> Optional[PagerDutySchedule]:
    """Map one `/schedules` row, or None when it carries no id.

    `user_count` is None unless the row actually carried a `users` list. PagerDuty's list
    response does not always include the roster, and a 0 there would assert an empty
    rotation - the same "unmeasured is not zero" rule that keeps `shifts_defined` null.
    """
    schedule_id = _pd_str(row.get("id"))
    if not schedule_id:
        return None

    users = row.get("users")
    user_count = len(users) if isinstance(users, list) else None

    try:
        return PagerDutySchedule(
            id=schedule_id,
            name=_pd_text(row.get("name"), 300) or _pd_summary(row) or schedule_id,
            time_zone=_pd_str(row.get("time_zone")) or None,
            description=_pd_text(row.get("description"), 1000) or None,
            html_url=_pd_str(row.get("html_url")) or None,
            user_count=user_count,
        )
    except Exception as e:
        logger.warning("PagerDuty schedule row could not be mapped: %s", type(e).__name__)
        return None


# ─── Service ───────────────────────────────────────────────────────────────────

class GovernPagerDutyService:
    """Cached facade over PagerDutyConnector, and the Secrets Manager write path.

    Caching follows `GovernOperationsService`: `get_or_load(key, TTL, loader,
    should_cache=lambda r: r.live)`, so a not-configured or rejected answer is NEVER
    cached and an operator who fixes the secret sees the change on the next request rather
    than at the end of a TTL. Nothing here mutates a returned object - see the immutability
    contract in core/ttl_cache.py, where appending a freshness stamp to a cached `note`
    grows it without bound across a window.
    """

    def __init__(self, region: str = "us-east-1"):
        self.region = region
        self._connector = PagerDutyConnector(region)

    def status(self) -> ConnectorStatus:
        """Uncached: it IS the liveness probe, and a cached one answers for the past."""
        return self._connector.status()

    def get_oncall(self) -> CurrentOnCallResponse:
        result, _cached_at = get_or_load(
            f"pagerduty:oncall:{self.region}",
            _TTL_ONCALL,
            self._connector.get_oncall,
            should_cache=lambda r: r.live,
        )
        return result

    def get_incidents(self, days: int = _PAGERDUTY_DEFAULT_WINDOW_DAYS) -> MultiCloudIncidentFeed:
        window = _pagerduty_window_days(days)
        result, _cached_at = get_or_load(
            # The window is in the key: two callers asking for different windows are asking
            # different questions, and one key would serve the first one's answer to both.
            f"pagerduty:incidents:{self.region}:{window}",
            _TTL_INCIDENTS,
            lambda: self._connector.get_incidents(window),
            should_cache=lambda r: r.live,
        )
        return result

    def get_schedules(self) -> PagerDutySchedulesResponse:
        result, _cached_at = get_or_load(
            f"pagerduty:schedules:{self.region}",
            _TTL_SCHEDULES,
            self._connector.get_schedules,
            should_cache=lambda r: r.live,
        )
        return result

    def test_connection(self) -> TestConnectionResult:
        """Operator-triggered test. Never cached: it reports tested_at = now."""
        return self._connector.test_connection()

    def configure(
        self, api_token: str, service_region: Optional[str] = None
    ) -> ConnectorWriteResult:
        """Store the PagerDuty credentials.

        Raises InvalidPagerDutyTokenError for a token that is not a single line of
        printable ASCII, and InvalidPagerDutyRegionError for a service_region that is not
        one of PagerDuty's two. Validated BEFORE the write, so bad config is never stored -
        and validated again at every use, because a secret edited straight into the
        Secrets Manager console never passed through here (the same argument as
        `_url_path_credential`).

        `url_verified` is None in the result: both API hosts are fixed literals in this
        module, so there is no caller-supplied URL whose reachability this write could have
        measured, and claiming one either way would be an invention.

        An absent service_region is stored as 'us' explicitly rather than omitted, so the
        stored secret states which host this connector will call instead of leaving a
        reader to know the default.
        """
        secret = {
            "api_token": _validate_pagerduty_token(api_token),
            "service_region": _validate_pagerduty_service_region(service_region),
        }
        saved = _save_secret(PAGERDUTY_SECRET_NAME, secret, self.region)
        if saved:
            # Without this the connector keeps serving the credentials it read at start-up:
            # the cache has no expiry, so saving a fix here would change nothing until the
            # process restarted, and the auth cool-off would keep suppressing the re-probe.
            self._connector.invalidate_credentials()
        return ConnectorWriteResult(saved=saved)

    def is_configured(self) -> bool:
        """Whether a token is present. Presence only - see PagerDutyConnector."""
        return self._connector.is_configured()


_service: Optional[GovernPagerDutyService] = None


def get_pagerduty_service(region: str = "us-east-1") -> GovernPagerDutyService:
    """Get the PagerDuty service singleton.

    A singleton because the credential cache, the auth cool-off and the verification
    window all live on the connector instance: a per-request instance would re-read the
    secret and re-probe PagerDuty on every call, which is the amplification
    `_SecretsBackedConnector` was written to stop.
    """
    global _service
    if _service is None:
        _service = GovernPagerDutyService(region)
    return _service


# Referenced by the route module's `days` Query bounds so the HTTP contract and the clamp
# cannot drift apart.
MIN_WINDOW_DAYS = _PAGERDUTY_MIN_WINDOW_DAYS
MAX_WINDOW_DAYS = _PAGERDUTY_MAX_WINDOW_DAYS
DEFAULT_WINDOW_DAYS = _PAGERDUTY_DEFAULT_WINDOW_DAYS
