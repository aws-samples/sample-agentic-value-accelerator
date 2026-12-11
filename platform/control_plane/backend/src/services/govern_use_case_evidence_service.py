"""Collects the six-domain evidence package for a governed use case from AVA's signals.

WHAT THIS DOES THAT THE SOURCE PLATFORM DOES NOT
------------------------------------------------
`models/govern_use_case_evidence.py` holds the taxonomy and records, per item, whether an
AVA read exists for it. This module is the half that reads. The behavioural differences
from the AI Trust platform's own evidence array are:

1. **Three states, not two.** Its `status` is `'Collected'` or `'Collecting'`, so an item
   AVA cannot produce at all is indistinguishable from one nobody has produced yet. Here an
   item nothing can produce reports `not-collectable` with a reason naming what is missing.
2. **Nothing is collected without being read.** Every one of the source's 41 items is
   authored in a fixture - including 16 distinct `'Auto -- <engine>'` provenances for
   engines that do not exist (`Risk Engine`, `Framework Mapper`, `ECOA Engine`,
   `Pattern Engine`, ...) and artifact filenames (`UC-001_risk_assessment.json`) that name
   no real object. Every `collected` here carries an `observed` string stating what was read
   and from where, and nothing reaches `collected` without a successful read in this process.
3. **A denied read is never a zero.** `classify_read_error` from `govern_assurance_reads` is
   reused rather than re-implemented, so an `AccessDeniedException` naming a principal and
   an action lands as DENIED (an IAM gap) while one that talks about "your account" is
   demoted to NOT_ENABLED (a service-level refusal). Both become `collectable` with the
   masked error, never `collected: 0`.
4. **Expectation is per stage.** An item not yet expected at the use case's stage is not a
   gap and is excluded from `gap_count`, so a pre-governance use case reports zero gaps BY
   CONSTRUCTION rather than by luck.
5. **The digest is real or absent.** See `content_digest` in the model module.

WHICH READS THIS PAYS FOR, AND WHEN
-----------------------------------
Only the signals the items actually need, and only once per request whatever asks for them.
The cheap Plan read (DynamoDB) always runs. Five reads are behind `include_live_signals`,
defaulting OFF, and report `collectable: not-requested` until asked for:

  * the fleet fan-out (~38-66s cold) - EV-PUR-04, EV-CTL-01, and the agent join EV-RES-01
    needs;
  * the control-action feed (cheap on its own, but useless without the fleet to join to);
  * the account posture probe (~15 AWS probes) - EV-ASR-01, EV-ASR-02;
  * GuardDuty (`list_detectors` + paged `list_findings` + `get_findings`) - EV-RES-03;
  * the resilience-assurance fan-out (shared 40s deadline over five limbs) - EV-ASR-04.

That is the same trade `GET /govern/use-case-portfolio?include_build=` and
`GET /readiness?include_live_signals=` already make on this router, and the same reason: a
compliance panel that blocks on the fleet read is a panel nobody opens twice. The
difference from a cost-saving default is that the not-asked state is reported as an UNKNOWN
rather than as an absence - a `collectable: not-requested` is explicitly not evidence that
the artifact does not exist.

NOTHING BILLABLE RUNS ON A DEFAULT VIEW. Cost Explorer is not read here at all (no evidence
item needs spend), and the one read with a per-call charge anywhere near this surface is
left to the services that own it.

WHY IT REUSES `_agent_rows` FROM THE PORTFOLIO SERVICE
------------------------------------------------------
Imported rather than copied, for the reason the gate service gives for the same import: it
is the shape-sniffer for a fleet response whose field name has moved before, and three
copies of that is how three surfaces come to disagree about how many agents exist. The
per-agent attribution loop applies the same `scope_live`-before-`scope_use_case_id`
ordering, because an agent whose tag read was DENIED also has a null `scope_use_case_id`,
and testing the id first files "we could not look" under "carries no tag".
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, Dict, List, Optional, Tuple

from botocore.exceptions import ClientError

from core import aws_clients
from core.ttl_cache import get_or_load, invalidate
from core.use_case_scope import (
    AGENT_USE_CASE_TAG,
    DeclaredGovernance,
    normalize_uc_id,
    scope_item_attrs,
)
from models.govern_use_case_evidence import (
    COLLECTOR_TIERING,
    EVIDENCE_CATALOG,
    EVIDENCE_DOMAINS,
    NOT_COLLECTABLE_KINDS,
    NO_EVIDENCE_EXPECTED_REASONS,
    SOURCE_NONE,
    SOURCE_TIERING,
    TIERING_MODULE_ABSENT_REASON,
    DomainEvidence,
    EvidenceDomain,
    EvidenceGapKind,
    EvidenceItem,
    EvidenceItemSpec,
    EvidenceProvenance,
    EvidenceStatus,
    EvidenceTaxonomyResponse,
    StageExpectation,
    TaxonomyDomain,
    TaxonomySignal,
    UseCaseEvidenceResponse,
    all_evidence_specs,
    content_digest,
    expectation_for,
    is_wired,
    provenance_label,
    status_for_kind,
)
from models.govern_use_case_evidence_snapshot import (
    PERSISTENCE_IS_NOT_TAMPER_EVIDENCE,
    TAXONOMY_DOMAIN_COUNT,
    TAXONOMY_FINGERPRINT,
    TAXONOMY_ITEM_COUNT,
    EvidenceSnapshot,
    EvidenceSnapshotCaptureResponse,
    EvidenceSnapshotListResponse,
    EvidenceSnapshotRequest,
    EvidenceSnapshotResponse,
    EvidenceSnapshotStoreSnapshot,
    EvidenceSnapshotSummary,
    new_snapshot_id,
)
from models.govern_use_case_lifecycle import LifecycleStage, band_of
from models.govern_use_case_portfolio import UseCasePortfolioRow
from services.govern_assurance_reads import (
    READ_DENIED,
    READ_NOT_ENABLED,
    classify_read_error,
)

# ONE shape-sniffer for the fleet response, not three. See the module docstring.
from services.govern_use_case_portfolio_service import _agent_rows
from services.use_case_agent_join import attribute_agent_rows

logger = logging.getLogger(__name__)

#: Short, because the inputs are short-lived: the lifecycle store is 30s and the governance
#: map 60s, and an evidence package that outlives the stage it describes is worse than a
#: re-read. Matches `_TTL_READINESS` on the gate service for the same reason.
_TTL_EVIDENCE = 30

#: The taxonomy is static code, so its only cost is assembling the models. Cached anyway so
#: a dashboard polling it does not rebuild thirty pydantic objects per second.
_TTL_TAXONOMY = 600

#: Page size asked of the control-action feed. The service caps its own partition read at
#: 1000; asking for more means a short page is evidence of truncation rather than of the
#: page size binding.
_CONTROL_FEED_LIMIT = 2000

#: SNAPSHOT reads are cached longer than live packages, and the asymmetry is the point: a
#: live package is a measurement of a moving estate and goes stale in 30s, while a stored
#: snapshot is IMMUTABLE - the only way the set can change is a capture, and a capture
#: invalidates this key explicitly. So the TTL bounds how stale a read can be when ANOTHER
#: process did the capturing, and nothing else.
_TTL_SNAPSHOTS = 60


# ─────────────────────────── per-item outcome ───────────────────────────


@dataclass(frozen=True)
class _Outcome:
    """One item's resolution plus the evidence for it.

    `reason` is REQUIRED for anything but collected and `kind` determines the status, both
    asserted by `_build_item` rather than left to each collector's discipline.
    """

    kind: Optional[EvidenceGapKind] = None
    observed: Optional[str] = None
    reason: Optional[str] = None
    #: Overrides the spec's `source` on the wire. Used only where a runtime fact changes
    #: which source applies - the tiering module landing is the one real case.
    source_override: Optional[str] = None
    #: Overrides the spec's prospective provenance. Used where the spec declares none
    #: (because nothing could produce the item) but a runtime read found a producer.
    provenance_override: Optional[EvidenceProvenance] = None
    collector_override: Optional[str] = None


def _collected(observed: str) -> _Outcome:
    return _Outcome(observed=observed)


def _collectable(kind: EvidenceGapKind, reason: str, **kw: Any) -> _Outcome:
    # DERIVED FROM THE MODEL'S OWN SET, not retyped. This read `not in
    # (EvidenceGapKind.NO_SIGNAL,)` until 2026-12-02 - a hand-kept copy of a membership that
    # had already grown to two on 2026-12-01, so the guard had silently stopped covering
    # `NOT_APPLICABLE`. A second copy of a membership is free to disagree with the one
    # `status_for_kind` actually consults, which is the whole reason that set is public.
    assert kind not in NOT_COLLECTABLE_KINDS, (
        f"{kind} is in NOT_COLLECTABLE_KINDS, so it means not-collectable; use "
        "_not_collectable"
    )
    return _Outcome(kind=kind, reason=reason, **kw)


def _not_collectable(reason: str) -> _Outcome:
    return _Outcome(kind=EvidenceGapKind.NO_SIGNAL, reason=reason)


# ─────────────────────────── signal reads ───────────────────────────


@dataclass
class _PlanRead:
    """The Plan-side registry read: the portfolio rows plus the declared governance."""

    rows: Dict[str, UseCasePortfolioRow] = field(default_factory=dict)
    declared: Dict[str, DeclaredGovernance] = field(default_factory=dict)
    live: bool = False
    source: str = "unavailable"
    note: Optional[str] = None


@dataclass
class _AgentRead:
    """Agents attributed to each use case by the `ava:use-case-id` tag, with coverage."""

    by_use_case: Dict[str, List[Dict[str, Any]]] = field(default_factory=dict)
    measured: int = 0
    #: Agents whose tag read was DENIED or errored. Any of them could belong to any use
    #: case, which is what makes every per-use-case count a FLOOR rather than a total.
    unmeasured: int = 0
    live: bool = False
    source: str = "not-requested"
    reason: Optional[str] = None
    kind: Optional[EvidenceGapKind] = None


@dataclass
class _ControlActionRead:
    """Performed (non-dry-run) per-agent stop records, keyed by the agent they named."""

    #: agent id -> the arm/disarm records naming it, dry runs excluded.
    by_agent: Dict[str, List[Any]] = field(default_factory=dict)
    #: Records that named no agent (every fleet-wide action). Counted, never attributed.
    unattributed: int = 0
    #: True when the feed's own page was short of its total, so every count is a floor.
    truncated: bool = False
    #: True when the rows came from DynamoDB rather than the in-process memory buffer. A
    #: `recorded` row in `_mem` evaporates on container restart, so an evidence item
    #: collected off one would be unreproducible - which is worse than not collecting it.
    durable: bool = False
    source: str = "not-requested"
    live: bool = False
    reason: Optional[str] = None
    kind: Optional[EvidenceGapKind] = None


@dataclass
class _TrailRead:
    """The account/region CloudTrail reading behind the two Assurance items."""

    trails: int = 0
    validated: int = 0
    digests: int = 0
    status_unreadable: int = 0
    region: str = ""
    live: bool = False
    source: str = "not-requested"
    reason: Optional[str] = None
    kind: Optional[EvidenceGapKind] = None


@dataclass
class _GuardDutyRead:
    """Account-scoped GuardDuty findings."""

    total: int = 0
    by_severity: Tuple[str, ...] = ()
    live: bool = False
    source: str = "not-requested"
    reason: Optional[str] = None
    kind: Optional[EvidenceGapKind] = None


@dataclass
class _ArtifactRead:
    """Account-scoped AWS Artifact report catalog."""

    reports: Optional[int] = None
    series: Tuple[str, ...] = ()
    truncated: bool = False
    status: str = "unmeasured"
    live: bool = False
    source: str = "not-requested"
    reason: Optional[str] = None
    kind: Optional[EvidenceGapKind] = None


@dataclass
class _TierRead:
    """One use case's tier record, from the module another workstream owns.

    EVERY FIELD IS READ WITH `getattr`, not by attribute access, and that is deliberate
    rather than timid: `models/govern_use_case_tiering.py` is owned by a separate workstream
    and landed mid-flight here. A rename there must cost this surface an honest UNKNOWN on
    two items, never an AttributeError that takes out all thirty-one.
    """

    #: The signed record, or None when the store answered and holds none for this use case.
    record: Any = None
    #: `approved` on the tier response: a record with an approver exists.
    approved: bool = False
    #: Factor ids the record left unscored. A non-empty list makes the tier a FLOOR.
    unscored: Tuple[str, ...] = ()
    #: The record's own provisional flag - true whenever any factor is unscored.
    provisional: bool = False
    #: How many factors the methodology defines, read from the module rather than assumed.
    factor_total: Optional[int] = None
    live: bool = False
    source: str = "not-wired"
    reason: Optional[str] = None
    kind: Optional[EvidenceGapKind] = None
    #: The UNSIGNED proposal, read ONLY when `record` is None. Added 2026-12-01 with REQ-07's
    #: rewiring. A SEPARATE FIELD, never folded into `record`: a proposal is not an evidence
    #: artifact, and the two must not share a container on a surface whose entire job is to
    #: say what evidence exists.
    proposal: Any = None
    #: True when the proposal store could not be consulted - either the wired tiering service
    #: has no `get_proposal` (version skew) or the read raised. Tracked separately from
    #: `live`, which speaks for the RECORD store only: the two are different reads and a
    #: record that answered says nothing about whether a proposal could be found.
    proposal_read_failed: bool = False


def _tiering_module_available() -> Tuple[bool, Optional[str]]:
    """Whether the use-case tiering module is importable, and the import error if not.

    ATTEMPTED ON EVERY READ rather than cached at import time, and that is the point: the
    tiering module is being built by a separate workstream, so this surface must pick it up
    when it lands without anybody editing this file. The two Risk items flip from
    `not-collectable` to `collectable` the moment the import resolves.

    `ImportError` ONLY. A broader `except Exception` here would swallow a real failure
    inside a module that DID land - a syntax error or a bad transitive import would then be
    reported as "the module is absent", sending somebody to build a thing that already
    exists. Anything other than an absent module should propagate to the caller's own
    degrade, where it is logged.
    """
    try:
        import models.govern_use_case_tiering  # noqa: F401
        import services.govern_use_case_tiering_service  # noqa: F401
    except ImportError as exc:
        return False, str(exc)
    return True, None


class _Signals:
    """Lazily loads each signal AT MOST ONCE per request, whatever asks for it.

    Memoised per instance, and an instance lives for exactly one `get_or_load` loader call.
    Several items share a signal - the fleet read serves EV-PUR-04, EV-CTL-01 and the join
    behind EV-RES-01 - so without this the fleet fan-out would be paid three times for one
    response.
    """

    def __init__(
        self, svc: "GovernUseCaseEvidenceService", include_live_signals: bool
    ) -> None:
        self._svc = svc
        self._include_live = include_live_signals
        self._plan: Optional[_PlanRead] = None
        self._agents: Optional[_AgentRead] = None
        self._actions: Optional[_ControlActionRead] = None
        self._trails: Optional[_TrailRead] = None
        self._guardduty: Optional[_GuardDutyRead] = None
        self._artifact: Optional[_ArtifactRead] = None
        self._tier: Optional[_TierRead] = None

    # ── a shared not-requested reason ───────────────────────────────────────

    @staticmethod
    def _not_requested(what: str, why: str) -> Tuple[EvidenceGapKind, str]:
        return (
            EvidenceGapKind.NOT_REQUESTED,
            (
                f"{what} was not read for this request, so this item is UNKNOWN rather "
                f"than absent. {why} Pass include_live_signals=true to collect it. This "
                "is NOT evidence that the artifact does not exist."
            ),
        )

    # ── Plan ────────────────────────────────────────────────────────────────

    def plan(self) -> _PlanRead:
        if self._plan is None:
            self._plan = self._load_plan()
        return self._plan

    def _load_plan(self) -> _PlanRead:
        """The portfolio board, reused as this module's population and stage source.

        `include_build=False` deliberately: the board's agent counts are not read here (this
        module does its own per-agent pass for `has_policy` and for the stop join), so
        asking the board for them would pay the fleet fan-out twice in one request.
        """
        portfolio = self._svc.portfolio
        try:
            board = portfolio.get_portfolio(include_build=False)
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("portfolio read failed for use-case evidence", exc_info=True)
            return _PlanRead(
                live=False,
                source="unavailable",
                note=(
                    "The use-case portfolio could not be read, so no evidence could be "
                    "collected and no stage expectation could be derived. Nothing below is "
                    "a statement about any use case's evidence."
                ),
            )
        declared: Dict[str, DeclaredGovernance] = {}
        try:
            gov_map, _live, _note = portfolio.resolver.governance_map()
            declared = dict(gov_map)
        except Exception:  # noqa: BLE001
            logger.warning("governance map read failed for evidence", exc_info=True)
        return _PlanRead(
            rows={r.use_case_id: r for r in board.rows},
            declared=declared,
            live=bool(board.live),
            source=board.source,
            note=board.note,
        )

    # ── fleet ───────────────────────────────────────────────────────────────

    def agents(self) -> _AgentRead:
        if self._agents is None:
            self._agents = self._load_agents()
        return self._agents

    def _load_agents(self) -> _AgentRead:
        if not self._include_live:
            kind, reason = self._not_requested(
                "The AWS fleet",
                "The fleet fan-out is ~38-66s cold and costs two AWS calls per agent.",
            )
            return _AgentRead(source="not-requested", kind=kind, reason=reason)
        if self._svc.fleet is None:
            return _AgentRead(
                source="not-wired",
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "No fleet service is wired into this evidence service, so no agent can "
                    "be attributed to this use case and nothing that depends on the "
                    "attribution can be collected."
                ),
            )
        try:
            inventory = self._svc.fleet._fetch_all_agents()
        except Exception as exc:  # noqa: BLE001
            logger.warning("fleet read failed for use-case evidence", exc_info=True)
            return _AgentRead(
                source="unavailable",
                kind=EvidenceGapKind.READ_FAILED,
                reason=self._denial_reason("The fleet", exc),
            )
        rows = _agent_rows(inventory)
        if rows is None:
            return _AgentRead(
                source="unparsed",
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "The fleet answered in a shape this build does not recognise, so no "
                    "agent could be attributed. This usually means a fleet response field "
                    "was renamed - it is a read failure, not an empty fleet."
                ),
            )

        # DELEGATED TO THE PURE ATTRIBUTION BODY, 2026-11-25, AND IT FIXES A DEFECT.
        #
        # The loop this replaces read `agent.get("scope_use_case_id")`. MEASURED against
        # live us-east-1 on 2026-11-25: that key is ABSENT from the fleet rows entirely -
        # they carry `use_case_id` - so the expression was STATICALLY None across all 55
        # agents and `by_use_case` could only ever be empty. Every evidence item that
        # depends on the agent attribution was therefore reporting an empty population
        # with full confidence. `attribute_agent_rows` reads either spelling.
        #
        # `attribute_agent_rows`, NOT `resolve_agents_by_use_case`: the fetch and the
        # shape check above are KEPT, because this surface runs a failed fetch through
        # `_denial_reason`, which distinguishes an IAM denial from a service-level refusal
        # off the raw message. The fetching wrapper discards the exception, and swapping
        # precise remedies for a generic "could not be read" would be a regression here.
        # Calling the wrapper as well would also have read the fleet TWICE at ~38-66s cold.
        #
        # `scope_live` is still tested before the id inside that function, which is the
        # collapse this module exists to prevent.
        join = attribute_agent_rows(rows)
        return _AgentRead(
            by_use_case=join.by_use_case,
            measured=join.measured,
            unmeasured=join.unmeasured,
            live=True,
            source=f"aws-resource-tag:{AGENT_USE_CASE_TAG}",
        )

    # ── control actions (tested stops) ──────────────────────────────────────

    def actions(self) -> _ControlActionRead:
        if self._actions is None:
            self._actions = self._load_actions()
        return self._actions

    def _load_actions(self) -> _ControlActionRead:
        if not self._include_live:
            kind, reason = self._not_requested(
                "The control-action audit feed",
                (
                    "The feed itself is one DynamoDB query, but attributing a stop to a use "
                    "case needs the fleet read to resolve the agent, so it is gated with it."
                ),
            )
            return _ControlActionRead(source="not-requested", kind=kind, reason=reason)
        if self._svc.control_audit is None:
            return _ControlActionRead(
                source="not-wired",
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "No control-audit service is wired into this evidence service, so "
                    "whether a stop was ever performed on this use case's agents is "
                    "unknown, not zero."
                ),
            )
        try:
            feed = self._svc.control_audit.feed(limit=_CONTROL_FEED_LIMIT)
        except Exception as exc:  # noqa: BLE001
            logger.warning("control-action feed failed for evidence", exc_info=True)
            return _ControlActionRead(
                source="unavailable",
                kind=EvidenceGapKind.READ_FAILED,
                reason=self._denial_reason(
                    "The control-action audit feed", exc
                ),
            )
        if not getattr(feed, "live", False):
            return _ControlActionRead(
                source=str(getattr(feed, "source", "unavailable")),
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "The control-action store did not answer from its table "
                    f"(source={getattr(feed, 'source', 'unknown')!r}), so an empty result "
                    "is the absence of a measurement rather than the absence of a tested "
                    "stop."
                ),
            )

        records = list(getattr(feed, "records", None) or [])
        total = int(getattr(feed, "total", len(records)) or 0)
        by_agent: Dict[str, List[Any]] = {}
        unattributed = 0
        for rec in records:
            # A DRY RUN IS NOT A TESTED STOP. The route only records a control action when
            # `dry_run` is false, so a true value here should not occur - but an evidence
            # item claiming containment was exercised must not rest on that invariant
            # holding somewhere else.
            if bool(getattr(rec, "dry_run", False)):
                continue
            agent_id = getattr(rec, "agent_id", None)
            if not agent_id:
                unattributed += 1
                continue
            by_agent.setdefault(str(agent_id), []).append(rec)
        return _ControlActionRead(
            by_agent=by_agent,
            unattributed=unattributed,
            truncated=len(records) < total or bool(getattr(feed, "truncated", False)),
            durable=str(getattr(feed, "source", "")) == "dynamodb",
            live=True,
            source=str(getattr(feed, "source", "dynamodb")),
        )

    # ── CloudTrail (account posture) ────────────────────────────────────────

    def trails(self) -> _TrailRead:
        if self._trails is None:
            self._trails = self._load_trails()
        return self._trails

    def _load_trails(self) -> _TrailRead:
        """The raw CloudTrail probe, NOT `get_posture()`.

        Reads `_measure().probe("cloudtrail")` for the reason the gate service gives for the
        same choice: `get_posture()` folds this probe into control NR-09, whose claim is
        stricter than either of the two items here, and publishing a composite control's
        status under an individual item's name would answer a different question than the
        one asked. The two facts are split into two items precisely so the weaker one
        cannot be read as the stronger.
        """
        if not self._include_live:
            kind, reason = self._not_requested(
                "The account posture read",
                "It runs roughly fifteen AWS probes.",
            )
            return _TrailRead(source="not-requested", kind=kind, reason=reason)
        if self._svc.posture is None:
            return _TrailRead(
                source="not-wired",
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "No audit-posture service is wired into this evidence service, so "
                    "CloudTrail's state is unknown. It is NOT assumed on."
                ),
            )
        try:
            measurement = self._svc.posture._measure()
            probe = measurement.probe("cloudtrail")
        except Exception as exc:  # noqa: BLE001
            logger.warning("audit posture read failed for evidence", exc_info=True)
            return _TrailRead(
                source="unavailable",
                kind=EvidenceGapKind.READ_FAILED,
                reason=self._denial_reason("The CloudTrail probe", exc),
            )
        if probe is None or not getattr(probe, "ok", False):
            code = getattr(probe, "error_code", None) if probe else None
            return _TrailRead(
                source="unavailable",
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "The CloudTrail probe did not answer"
                    + (f" ({code})" if code else "")
                    + ", so whether log-file validation is enabled is unknown rather than "
                    "false. An unreadable trail configuration is not an absent one."
                ),
            )
        data = getattr(probe, "data", None) or {}
        return _TrailRead(
            trails=int(data.get("trails") or 0),
            validated=int(data.get("validated") or 0),
            digests=int(data.get("digests") or 0),
            status_unreadable=int(data.get("status_unreadable") or 0),
            region=str(getattr(measurement, "region", "") or ""),
            live=True,
            source="cloudtrail:describe-trails+get-trail-status",
        )

    # ── GuardDuty ───────────────────────────────────────────────────────────

    def guardduty(self) -> _GuardDutyRead:
        if self._guardduty is None:
            self._guardduty = self._load_guardduty()
        return self._guardduty

    def _load_guardduty(self) -> _GuardDutyRead:
        if not self._include_live:
            kind, reason = self._not_requested(
                "GuardDuty",
                (
                    "The read is a detector list plus up to ten paged finding lists and a "
                    "per-page detail fetch."
                ),
            )
            return _GuardDutyRead(source="not-requested", kind=kind, reason=reason)
        if self._svc.guardduty is None:
            return _GuardDutyRead(
                source="not-wired",
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "No GuardDuty service is wired into this evidence service, so whether "
                    "any finding exists is unknown, not zero."
                ),
            )
        try:
            resp = self._svc.guardduty.get_findings()
        except Exception as exc:  # noqa: BLE001
            logger.warning("guardduty read failed for evidence", exc_info=True)
            return _GuardDutyRead(
                source="unavailable",
                kind=EvidenceGapKind.READ_FAILED,
                reason=self._denial_reason("GuardDuty", exc),
            )
        if not getattr(resp, "live", False):
            return _GuardDutyRead(
                source=str(getattr(resp, "source", "unavailable")),
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "GuardDuty did not answer "
                    f"(source={getattr(resp, 'source', 'unknown')!r}), so an empty finding "
                    "list is the absence of a measurement and not a clean account. "
                    "GuardDuty being disabled and GuardDuty being unreadable are also "
                    "different facts, and this read cannot tell them apart."
                ),
            )
        sev = tuple(
            f"{getattr(s, 'severity', '?')}={getattr(s, 'count', '?')}"
            for s in (getattr(resp, "by_severity", None) or [])
        )
        return _GuardDutyRead(
            total=int(getattr(resp, "total", 0) or 0),
            by_severity=sev,
            live=True,
            source=str(getattr(resp, "source", "guardduty")),
        )

    # ── AWS Artifact ────────────────────────────────────────────────────────

    def artifact(self) -> _ArtifactRead:
        if self._artifact is None:
            self._artifact = self._load_artifact()
        return self._artifact

    def _load_artifact(self) -> _ArtifactRead:
        if not self._include_live:
            kind, reason = self._not_requested(
                "AWS Artifact",
                (
                    "It is one limb of a five-limb fan-out sharing a 40s deadline and a "
                    "120-read budget."
                ),
            )
            return _ArtifactRead(source="not-requested", kind=kind, reason=reason)
        if self._svc.resilience is None:
            return _ArtifactRead(
                source="not-wired",
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "No resilience-assurance service is wired into this evidence service, "
                    "so the AWS Artifact report catalog is unknown, not empty."
                ),
            )
        try:
            resp = self._svc.resilience.get_resilience_assurance()
        except Exception as exc:  # noqa: BLE001
            logger.warning("artifact read failed for evidence", exc_info=True)
            return _ArtifactRead(
                source="unavailable",
                kind=EvidenceGapKind.READ_FAILED,
                reason=self._denial_reason("AWS Artifact", exc),
            )
        limb = getattr(resp, "aws_artifact", None)
        if limb is None:
            return _ArtifactRead(
                source=str(getattr(resp, "source", "unavailable")),
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "The resilience-assurance response carried no AWS Artifact limb, so "
                    "the report catalog is unknown. This is a response-shape change, not "
                    "an empty catalog."
                ),
            )
        status_s = str(getattr(limb, "status", "unmeasured"))
        reports = getattr(limb, "reports", None)
        if status_s != "measured" or reports is None:
            return _ArtifactRead(
                status=status_s,
                source=str(getattr(resp, "source", "unavailable")),
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    f"The AWS Artifact limb reported status {status_s!r} and no report "
                    "count, so the catalog was not measured. Its own note: "
                    f"{getattr(limb, 'note', None) or 'none given'}. A limb starved by the "
                    "shared deadline reports unmeasured rather than zero, which is why "
                    "this is not a count of nothing."
                ),
            )
        series = tuple(
            f"{k}={v}" for k, v in sorted((getattr(limb, "by_series", None) or {}).items())
        )
        return _ArtifactRead(
            reports=int(reports),
            series=series[:8],
            truncated=bool(getattr(limb, "truncated", False)),
            status=status_s,
            live=True,
            source="artifact:list-reports",
        )

    # ── tier record ─────────────────────────────────────────────────────────

    def tier(self, uc_id: str) -> _TierRead:
        if self._tier is None:
            self._tier = self._load_tier(uc_id)
        return self._tier

    def _load_tier(self, uc_id: str) -> _TierRead:
        """The tier record for one use case, read from the tiering workstream's service.

        NOT behind `include_live_signals`: the tier store is a DynamoDB read that the
        tiering service caches itself, so it costs no AWS fan-out and nothing billable.

        The module-absent arm is kept even though the module HAS landed, because that is
        the arm a fresh clone or a partial checkout takes, and because the two Risk items
        must degrade to a stated platform gap rather than to an exception if it is ever
        pulled. The import is attempted per read, so nothing here needs editing either way.
        """
        available, import_error = _tiering_module_available()
        if not available:
            return _TierRead(
                source="module-absent",
                kind=EvidenceGapKind.NO_SIGNAL,
                reason=(
                    TIERING_MODULE_ABSENT_REASON
                    + f" Import error at read time: {import_error}"
                ),
            )
        if self._svc.tiering is None:
            return _TierRead(
                source="not-wired",
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "The tiering module is present in this build but no tiering service is "
                    "wired into this evidence service, so whether this use case has a "
                    "signed tier is unknown - NOT un-tiered."
                ),
            )
        try:
            resp = self._svc.tiering.get_tier(uc_id)
        except Exception as exc:  # noqa: BLE001
            logger.warning("tier read failed for use-case evidence", exc_info=True)
            return _TierRead(
                source="unavailable",
                kind=EvidenceGapKind.READ_FAILED,
                reason=self._denial_reason("The tier store", exc),
            )
        if not getattr(resp, "live", False):
            return _TierRead(
                source=str(getattr(resp, "source", "unavailable")),
                kind=EvidenceGapKind.READ_FAILED,
                reason=(
                    "The tier store did not answer "
                    f"(source={getattr(resp, 'source', 'unknown')!r}), so whether this use "
                    "case has a recorded tier is UNKNOWN. That is not the same as "
                    "un-tiered, and it must not be rendered as 'not assessed'. "
                    + (getattr(resp, "note", None) or "")
                ).strip(),
            )
        record = getattr(resp, "recorded", None)
        total: Optional[int] = None
        try:
            from models.govern_use_case_tiering import FACTOR_IDS

            total = len(FACTOR_IDS)
        except Exception:  # noqa: BLE001 - the count is a nicety, not the measurement
            total = None

        # THE PROPOSAL HALF, read ONLY when there is no signed record. Added 2026-12-01 with
        # REQ-07's rewiring, and it exists to stop this surface contradicting the gate about
        # the same fact: an untiered use case reported here as `no-population` while the gate
        # calls it `not-tiered` or `tier-unsigned` is the "two surfaces, two words for one
        # thing" failure the mirrored enum exists to prevent.
        #
        # NOT read when a record exists, deliberately. A proposal SURVIVES the signature that
        # supersedes it (it is that signature's provenance), so the record always wins and
        # paying for a read that cannot change the outcome would be waste.
        proposal: Any = None
        proposal_read_failed = False
        if record is None:
            if not hasattr(self._svc.tiering, "get_proposal"):
                # Version skew, not an empty store. Flagged rather than treated as absence.
                proposal_read_failed = True
            else:
                try:
                    proposal = self._svc.tiering.get_proposal(uc_id)
                except Exception:  # noqa: BLE001 - any failure is the same unknown
                    logger.warning(
                        "tier PROPOSAL read failed for use-case evidence", exc_info=True
                    )
                    proposal_read_failed = True

        return _TierRead(
            record=record,
            approved=bool(getattr(resp, "approved", False)),
            unscored=tuple(getattr(record, "unscored_factors", None) or ()),
            provisional=bool(getattr(record, "provisional", False)),
            factor_total=total,
            live=True,
            source=str(getattr(resp, "source", "tier-store")),
            proposal=proposal,
            proposal_read_failed=proposal_read_failed,
        )

    # ── shared helpers ──────────────────────────────────────────────────────

    @staticmethod
    def _denial_reason(what: str, exc: BaseException) -> str:
        """Turn a read failure into a reason that names the RIGHT REMEDY.

        `classify_read_error` is reused for the coarse split (denied / not-enabled /
        failed) so this surface shares one vocabulary with the rest of Govern. But it is
        NOT sufficient on its own, and that is a measured finding rather than a guess:

        THE TWO HINT LISTS IN THIS REPO HAVE DIVERGED. `govern_data_source_probes` carries
        `"your account is not authorized to perform this operation"` in its
        `_NOT_ENABLED_HINTS`, with a comment calling it "the whole discriminator";
        `govern_assurance_reads` does NOT, and its own comment says the sets are kept
        separate on purpose so the two can diverge. So `classify_read_error` returns DENIED
        for a service-level refusal, and taking that at face value would publish an
        IAM-gap remedy for something no IAM change can fix. This repo has already shipped
        exactly that error once, against Security Lake, and the entry recording it notes
        why it is worse than a missing hint: after the policy fails to help, suspicion
        falls on the policy rather than on the hint.

        So the shape is read off the RAW message, positively rather than by hint list. An
        IAM denial names the action after a colon ("is not authorized to perform:
        securitylake:ListDataLakes") and usually names the principal ARN. A service-level
        refusal says "your account" and names NO action - the trailing "this operation"
        where an IAM message would carry a service:Action pair is the tell. The raw message
        is used because `safe_error` masks ARNs and account ids out of the published note,
        which removes the very tokens this test needs; only the masked form is published.
        """
        status, note = classify_read_error(exc)
        raw = ""
        response = getattr(exc, "response", None)
        if isinstance(response, dict):
            raw = str(response.get("Error", {}).get("Message", "") or "")
        raw = (raw or str(exc)).lower()

        if status == READ_DENIED:
            names_an_action = "is not authorized to perform:" in raw
            names_a_principal = "arn:" in raw or raw.startswith(("user:", "role:"))
            says_your_account = "your account" in raw
            if names_an_action or (names_a_principal and not says_your_account):
                return (
                    f"{what} was DENIED, which is an UNKNOWN and not a zero. The error "
                    f"names a principal and an action, so this is an IAM gap: {note} Grant "
                    "the action to the role this backend runs as, then re-read."
                )
            if says_your_account:
                return (
                    f"{what} was refused at the SERVICE or ACCOUNT level rather than at "
                    f"IAM, so no policy change will fix it: {note} The message talks about "
                    "'your account' and names no action, which is the shape a service uses "
                    "when the account is not enabled, not subscribed, or not the "
                    "delegated administrator - an IAM grant here would change nothing "
                    "while looking like a fix. Enable or subscribe the service, then "
                    "re-read. (Confirm it in one call: re-run the same read as an "
                    "Administrator principal; if Admin is denied too, it is not IAM.)"
                )
            return (
                f"{what} was DENIED, which is an UNKNOWN and not a zero - but the error "
                f"names neither an action nor 'your account', so WHICH remedy applies is "
                f"itself unclear: {note} Re-run the same read as an Administrator "
                "principal; if Admin is denied too it is a service-level refusal and no "
                "IAM change will help."
            )
        if status == READ_NOT_ENABLED:
            return (
                f"{what} refused at the SERVICE or ACCOUNT level, not at IAM - so no "
                f"policy change will fix it: {note} Enable or subscribe the service (or "
                "delegate administration to this account), then re-read. An IAM grant here "
                "would change nothing while looking like a fix."
            )
        return (
            f"{what} could not be read, so this item is unknown rather than absent: {note}"
        )


# ─────────────────────────── the collectors ───────────────────────────


@dataclass
class _Ctx:
    """Everything a collector may read. Passed rather than reached for, so a collector
    cannot quietly acquire a dependency the request did not pay for."""

    use_case_id: str
    row: UseCasePortfolioRow
    declared: Optional[DeclaredGovernance]
    signals: _Signals


def _c_purpose_name(ctx: _Ctx) -> _Outcome:
    """EV-PUR-01. WIRED to the registry record's own name."""
    plan = ctx.signals.plan()
    if not plan.live:
        return _collectable(
            EvidenceGapKind.READ_FAILED,
            "The use-case registry could not be read, so the declared purpose is unknown "
            "rather than absent. " + (plan.note or ""),
        )
    name = (ctx.declared.name if ctx.declared else None) or ctx.row.name
    if not name or not str(name).strip():
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            "The registry answered and this use case's record carries no name, so there is "
            "no declared purpose to collect. A measured absence, not an unread field.",
        )
    return _collected(
        f"Registry record name {str(name)!r}, read from the prioritization table."
    )


def _c_purpose_owners(ctx: _Ctx) -> _Outcome:
    """EV-PUR-02. WIRED. Either owner counts; both are reported."""
    plan = ctx.signals.plan()
    if not plan.live:
        return _collectable(
            EvidenceGapKind.READ_FAILED,
            "The use-case registry could not be read, so the declared owners are unknown "
            "rather than absent. " + (plan.note or ""),
        )
    declared = ctx.declared
    business = (declared.business_owner if declared else None) or None
    technical = (declared.technical_owner if declared else None) or None
    if not business and not technical:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            "The registry answered and this use case's record names neither a business nor "
            "a technical owner, so there is no owner attestation to collect.",
        )
    parts = []
    if business:
        parts.append(f"business owner {business!r}")
    if technical:
        parts.append(f"technical owner {technical!r}")
    observed = "Registry record names " + " and ".join(parts) + "."
    if not business or not technical:
        # PARTIAL, not collected. Clause 2.1 wants accountability named, and one of the two
        # roles being blank is a real hole - reporting it collected would publish half an
        # owner record as a whole one.
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            observed
            + " The other role is blank, so accountability is only partly evidenced: "
            + ("no technical owner." if not technical else "no business owner."),
            observed=observed,
        )
    return _collected(observed)


def _c_purpose_agents(ctx: _Ctx) -> _Outcome:
    """EV-PUR-04. WIRED to the fleet tag read, with its coverage floor."""
    read = ctx.signals.agents()
    if not read.live:
        assert read.kind is not None and read.reason is not None
        return _Outcome(kind=read.kind, reason=read.reason)
    agents = read.by_use_case.get(ctx.use_case_id, [])
    if not agents:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            (
                f"The fleet was read and no agent carries this use case's anchor on its "
                f"`{AGENT_USE_CASE_TAG}` tag. "
                + (
                    f"{read.unmeasured} of {read.measured + read.unmeasured} fleet agents "
                    "had an UNREADABLE tag (denied, errored, or no ARN to read), so any of "
                    "those could belong here and this zero is a FLOOR, not a total."
                    if read.unmeasured
                    else f"All {read.measured} fleet agents had a readable tag, so this "
                    "zero is measured rather than a floor."
                )
            ),
        )
    names = sorted(str(a.get("name") or a.get("id") or "unnamed") for a in agents)
    observed = (
        f"{len(agents)} agent(s) carry this use case's anchor on the "
        f"`{AGENT_USE_CASE_TAG}` tag: {', '.join(names[:8])}"
        + (f" (+{len(names) - 8} more)" if len(names) > 8 else "")
    )
    if read.unmeasured:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            observed
            + f". But {read.unmeasured} of {read.measured + read.unmeasured} fleet agents "
            "had an unreadable tag, so the attributed set is a FLOOR and the population "
            "this use case governs cannot be stated completely.",
            observed=observed,
        )
    return _collected(observed + ", over a fully tag-measured fleet.")


def _tier_preamble(read: _TierRead) -> Optional[_Outcome]:
    """The arms EV-RSK-01 and EV-RSK-02 share: unreadable store, or no record at all."""
    if not read.live:
        assert read.kind is not None and read.reason is not None
        return _Outcome(
            kind=read.kind,
            reason=read.reason,
            source_override=(
                None if read.kind is EvidenceGapKind.NO_SIGNAL else SOURCE_TIERING
            ),
            provenance_override=(
                None if read.kind is EvidenceGapKind.NO_SIGNAL else EvidenceProvenance.AUTO
            ),
            collector_override=(
                None if read.kind is EvidenceGapKind.NO_SIGNAL else COLLECTOR_TIERING
            ),
        )
    if read.record is None:
        # REWORKED 2026-12-01 with REQ-07. This arm reported `NO_POPULATION` for every
        # untiered use case, and that was the wrong class on this surface's own terms:
        # `NO_POPULATION` is the vacuous-truth arm, for when the SUBJECT of the question does
        # not exist. The subject here - the use case - plainly exists; what is absent is the
        # ASSESSMENT, which is outstanding work rather than a vacuum. `UnmeasurableKind`'s
        # docstring for NOT_TIERED makes exactly that argument, so leaving this as
        # NO_POPULATION had the two surfaces contradicting each other about one fact, which
        # is the failure the mirrored enum exists to prevent.
        #
        # THE THREE ARMS ARE THREE DIFFERENT REMEDIES, which is the whole reason the kinds
        # are distinct: score it / sign it / go and find out which.
        if read.proposal_read_failed:
            return _collectable(
                EvidenceGapKind.READ_FAILED,
                (
                    "No SIGNED tier record exists for this use case - that part is a measured "
                    "absence - but the tier PROPOSAL store could not be consulted, so whether "
                    "somebody has already scored the ten factors and is waiting on a signature "
                    "is UNKNOWN. Those two states need different things done about them "
                    "(scoring versus signing), so neither is assumed here."
                ),
                source_override=SOURCE_TIERING,
                provenance_override=EvidenceProvenance.AUTO,
                collector_override=COLLECTOR_TIERING,
            )
        if read.proposal is not None:
            unscored = tuple(getattr(read.proposal, "unscored_factors", None) or ())
            proposed_by = str(getattr(read.proposal, "proposed_by", "") or "unknown")
            tier_label = getattr(read.proposal, "tier_label", None) or getattr(
                read.proposal, "tier", None
            )
            return _collectable(
                EvidenceGapKind.TIER_UNSIGNED,
                (
                    f"The ten factors HAVE been scored - proposed by {proposed_by!r}, deriving "
                    f"{str(tier_label)!r} - and NOBODY HAS SIGNED IT. So two of the three parts "
                    "this item needs exist (the factor scores and a date) and the third, an "
                    "approver, does not. A proposal is not an assignment and must not be "
                    "collected as one; the methodology publishes who should sign at each tier."
                    + (
                        f" It is also PROVISIONAL: {len(unscored)} factor(s) unscored "
                        f"({', '.join(unscored)}), so the proposed tier is a FLOOR and the "
                        "scoring should be finished before anyone signs it."
                        if unscored
                        else ""
                    )
                ),
                source_override=SOURCE_TIERING,
                provenance_override=EvidenceProvenance.AUTO,
                collector_override=COLLECTOR_TIERING,
            )
        return _collectable(
            EvidenceGapKind.NOT_TIERED,
            (
                "The tier store was read and holds no tier record for this use case, and no "
                "unsigned proposal either, so nobody has assessed a tier for it at all. A "
                "MEASURED absence, not an unread one - and emphatically not Tier 1: an "
                "unscored use case has no tier, and defaulting one would publish a risk "
                "classification nobody chose. The ten factors can be scored in the Plan "
                "workflow's Score step."
            ),
            source_override=SOURCE_TIERING,
            provenance_override=EvidenceProvenance.AUTO,
            collector_override=COLLECTOR_TIERING,
        )
    return None


def _c_risk_tier_factors(ctx: _Ctx) -> _Outcome:
    """EV-RSK-01. WIRED to the tier record's ten factor scores.

    A PROVISIONAL TIER IS NOT COLLECTED EVIDENCE. The tiering module's own field
    description states why: because the tier rule is a max, an unscored factor can only
    raise the tier, so a provisional tier is a FLOOR. Publishing a floor as the assessed
    tier would understate risk in the one direction that matters.
    """
    read = ctx.signals.tier(ctx.use_case_id)
    early = _tier_preamble(read)
    if early is not None:
        return early

    record = read.record
    scores = dict(getattr(record, "factor_scores", None) or {})
    total = read.factor_total or len(scores) or 0
    scored = {k: v for k, v in scores.items() if v is not None}
    tier_label = getattr(record, "tier_label", None) or getattr(record, "tier", None)

    if not scored:
        return _collectable(
            EvidenceGapKind.UNSCORED_DEFAULTS,
            (
                f"A tier record exists but not one of its {total} factors carries a score, "
                "so there is no factor assessment to collect and any tier on it is "
                "arithmetic over nothing. Have the factors scored."
            ),
            source_override=SOURCE_TIERING,
            provenance_override=EvidenceProvenance.AUTO,
            collector_override=COLLECTOR_TIERING,
        )

    observed = (
        f"Tier record {str(tier_label)!r} with {len(scored)} of {total} factor(s) scored: "
        + ", ".join(f"{k}={v}" for k, v in sorted(scored.items())[:10])
    )
    if read.unscored or read.provisional:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            observed
            + ". The record is PROVISIONAL"
            + (
                f" - {len(read.unscored)} factor(s) unscored: "
                + ", ".join(sorted(read.unscored)[:10])
                if read.unscored
                else ""
            )
            + ". Because the tier rule is a maximum over the factors, scoring a missing one "
            "can only RAISE the tier - so this tier is a FLOOR and the factor set is "
            "incomplete evidence rather than complete evidence of a lower tier.",
            observed=observed,
            source_override=SOURCE_TIERING,
            provenance_override=EvidenceProvenance.AUTO,
            collector_override=COLLECTOR_TIERING,
        )
    return _collected(
        observed + f", all {total} scored and the record not provisional."
    )


def _c_risk_tier_approver(ctx: _Ctx) -> _Outcome:
    """EV-RSK-02. WIRED to the tier record's approver and date.

    `approved` on the tier response means "a record with an approver exists", and its own
    field description says that False makes every tier on the response arithmetic rather
    than a decision. That is exactly the distinction clause 2.2 asks for, so it is honoured
    here rather than collapsed into "a tier exists".
    """
    read = ctx.signals.tier(ctx.use_case_id)
    early = _tier_preamble(read)
    if early is not None:
        return early

    record = read.record
    approver = (getattr(record, "approver", None) or "").strip()
    recorded_at = getattr(record, "recorded_at", None)
    determined_by = (getattr(record, "determined_by", None) or "").strip()

    if not read.approved or not approver:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            (
                "A tier record exists but carries no approver, so the tier is arithmetic "
                "rather than a decision somebody signed. An unsigned tier cannot evidence "
                "clause 2.2's approver and date"
                + (f" (determined_by={determined_by!r})" if determined_by else "")
                + ". Have an accountable approver sign the tier."
            ),
            source_override=SOURCE_TIERING,
            provenance_override=EvidenceProvenance.AUTO,
            collector_override=COLLECTOR_TIERING,
        )
    if recorded_at is None:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            f"The tier was approved by {approver!r} but the record carries no date, so "
            "WHEN it was signed cannot be evidenced. Clause 2.2 asks for both.",
            observed=f"Tier approved by {approver!r}; no recorded date.",
            source_override=SOURCE_TIERING,
            provenance_override=EvidenceProvenance.AUTO,
            collector_override=COLLECTOR_TIERING,
        )
    return _collected(
        f"Tier approved by {approver!r} on {recorded_at}"
        + (f", determined by {determined_by!r}" if determined_by else "")
        + ", read from the tier store."
    )


def _c_risk_score(ctx: _Ctx) -> _Outcome:
    """EV-RSK-03. WIRED, with the all-defaults guard.

    A record whose every sub-score is still the model default reports UNSCORED_DEFAULTS and
    never collected. The portfolio model records why that matters on this estate: all ten
    use cases reported risk_score 9 and 'CONDITIONAL GO' purely because the scoring model
    multiplies `6 - min(score)` by itself, so an entirely unscored use case computes 3x3=9
    and lands mid-scale. Publishing that as collected risk evidence would put a number
    nobody chose in front of an auditor.
    """
    plan = ctx.signals.plan()
    if not plan.live:
        return _collectable(
            EvidenceGapKind.READ_FAILED,
            "The use-case registry could not be read, so the risk score is unknown rather "
            "than absent. " + (plan.note or ""),
        )
    row = ctx.row
    if row.scoring_is_default is None:
        return _collectable(
            EvidenceGapKind.READ_FAILED,
            "Whether this use case has actually been scored could not be read (the raw "
            "sub-scores were unreadable), so the composite risk score cannot be published "
            "as an assessment. The number exists; whether it means anything is unknown.",
        )
    if row.scoring_is_default:
        return _collectable(
            EvidenceGapKind.UNSCORED_DEFAULTS,
            (
                "Every one of this use case's sub-scores is still the model's default, so "
                f"the composite score ({row.risk_score}) is arithmetic on untouched "
                "defaults rather than an assessment. Nobody has scored it, so there is no "
                "risk evidence to collect - and the number must not be rendered as a risk. "
                "Have the use case scored in the Plan module."
            ),
        )
    if row.risk_score is None:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            "The record has been scored but carries no composite risk score, so there is "
            "no value to collect.",
        )
    return _collected(
        f"Composite risk score {row.risk_score} from the prioritization table, over "
        "sub-scores that have been changed from their defaults (so this is an assessment, "
        "not arithmetic on untouched fields)."
    )


def _c_risk_autonomy(ctx: _Ctx) -> _Outcome:
    """EV-RSK-04. WIRED to the declared autonomy scope level."""
    plan = ctx.signals.plan()
    if not plan.live:
        return _collectable(
            EvidenceGapKind.READ_FAILED,
            "The use-case registry could not be read, so the declared autonomy level is "
            "unknown rather than absent. " + (plan.note or ""),
        )
    level = ctx.declared.autonomy_scope_level if ctx.declared else None
    if level is None:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            "The registry answered and this use case's record carries no autonomy scope "
            "level, so how much it may do unsupervised has not been declared.",
        )
    return _collected(
        f"Declared autonomy scope level {level}, read from the prioritization table."
    )


def _c_control_guardrail(ctx: _Ctx) -> _Outcome:
    """EV-CTL-01. WIRED to the fleet's per-agent guardrail reading.

    `has_policy` IS TRI-STATE and all three states are honoured. None is UNMEASURED, not
    false: an AgentCore runtime's `GetAgentRuntime` exposes no guardrail field at all, so
    its guardrail state is unknown. Reporting None as a measured absence would be as wrong
    as reporting it as a presence, in the opposite direction.
    """
    read = ctx.signals.agents()
    if not read.live:
        assert read.kind is not None and read.reason is not None
        return _Outcome(kind=read.kind, reason=read.reason)
    agents = read.by_use_case.get(ctx.use_case_id, [])
    if not agents:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            (
                "No agent is attributed to this use case, so there is no agent whose "
                "guardrail could be read. AN EMPTY POPULATION IS NOT A SATISFIED CONTROL - "
                "it means the control has nothing to apply to."
                + (
                    f" {read.unmeasured} fleet agents had an unreadable tag, so one of them "
                    "could belong here."
                    if read.unmeasured
                    else ""
                )
            ),
        )
    present = [a for a in agents if a.get("has_policy") is True]
    absent = [a for a in agents if a.get("has_policy") is False]
    unknown = [a for a in agents if a.get("has_policy") is None]
    observed = (
        f"{len(present)} of {len(agents)} attributed agent(s) carry a guardrail "
        f"({len(absent)} measured without one, {len(unknown)} with no guardrail field to "
        "read)"
    )
    if absent:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            observed
            + ". "
            + f"{len(absent)} agent(s) were READ and carry no guardrail configuration: "
            + ", ".join(
                sorted(str(a.get("name") or a.get("id") or "unnamed") for a in absent)
            )
            + ". This is a measured absence - attach a Bedrock guardrail to each.",
            observed=observed,
        )
    if unknown:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            observed
            + f". {len(unknown)} of {len(agents)} attributed agent(s) expose no guardrail "
            "field - an AgentCore runtime's `GetAgentRuntime` carries none - so whether "
            "they are guarded is UNKNOWN, not false. The evidence is therefore incomplete "
            "rather than negative.",
            observed=observed,
        )
    if read.unmeasured:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            observed
            + f". Every attributed agent carries one, but {read.unmeasured} of "
            f"{read.measured + read.unmeasured} fleet agents had an unreadable tag, so the "
            "attributed set is a FLOOR and full coverage cannot be claimed over it.",
            observed=observed,
        )
    return _collected(
        observed + ", over a fully tag-measured fleet and a fully read guardrail field."
    )


def _c_resilience_tested_stops(ctx: _Ctx) -> _Outcome:
    """EV-RES-01. WIRED: performed per-agent stops joined to the attributed agents."""
    agents_read = ctx.signals.agents()
    if not agents_read.live:
        assert agents_read.kind is not None and agents_read.reason is not None
        return _Outcome(kind=agents_read.kind, reason=agents_read.reason)
    actions = ctx.signals.actions()
    if not actions.live:
        assert actions.kind is not None and actions.reason is not None
        return _Outcome(kind=actions.kind, reason=actions.reason)

    agents = agents_read.by_use_case.get(ctx.use_case_id, [])
    if not agents:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            "No agent is attributed to this use case, so there is no agent whose stop "
            "could have been tested. Not a failed drill - nothing to drill."
            + (
                f" {agents_read.unmeasured} fleet agents had an unreadable tag, so one of "
                "them could belong here."
                if agents_read.unmeasured
                else ""
            ),
        )
    ids = {str(a.get("id") or a.get("name") or "") for a in agents} - {""}
    hits = {aid: actions.by_agent.get(aid, []) for aid in sorted(ids)}
    stopped = {aid: recs for aid, recs in hits.items() if recs}
    if not stopped:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            (
                f"The control-action store was read and holds no performed stop naming any "
                f"of this use case's {len(ids)} attributed agent(s), so containment has "
                "never been exercised here. The capability existing is a different fact "
                "and is not collected under this item."
                + (
                    " The feed was TRUNCATED, so this is a floor: an older stop could sit "
                    "beyond the page that was read."
                    if actions.truncated
                    else ""
                )
                + (
                    f" {actions.unattributed} record(s) in the feed name no agent at all "
                    "(every fleet-wide action), and those cannot be attributed here either "
                    "way."
                    if actions.unattributed
                    else ""
                )
            ),
        )
    count = sum(len(v) for v in stopped.values())
    observed = (
        f"{count} performed (non-dry-run) stop record(s) across "
        f"{len(stopped)} of {len(ids)} attributed agent(s): "
        + ", ".join(f"{aid} x{len(recs)}" for aid, recs in sorted(stopped.items())[:6])
    )
    if not actions.durable:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            observed
            + f". But the feed answered from {actions.source!r} rather than from DynamoDB, "
            "so these rows are in the process's memory buffer and will not survive a "
            "restart. An evidence item collected off a row that can evaporate is not "
            "reproducible, so this is reported as incomplete rather than collected.",
            observed=observed,
        )
    if actions.truncated:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            observed
            + ". The feed was TRUNCATED, so the count is a FLOOR - there may be older "
            "stops beyond the page that was read. The stops found are real; the total is "
            "not established.",
            observed=observed,
        )
    return _collected(observed + ", read from the durable control-action table.")


def _c_resilience_guardduty(ctx: _Ctx) -> _Outcome:
    """EV-RES-03. WIRED, ACCOUNT-SCOPED. The scope field carries that onto the wire."""
    read = ctx.signals.guardduty()
    if not read.live:
        assert read.kind is not None and read.reason is not None
        return _Outcome(kind=read.kind, reason=read.reason)
    if read.total == 0:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            "GuardDuty answered and reports no AI-relevant finding in this account and "
            "region. A measured zero, and a genuinely good one - but it is an ACCOUNT fact, "
            "so it evidences the environment this use case runs in rather than the use "
            "case. It also cannot be narrowed: no finding carries a resource identity that "
            "could be attributed to a use case (see EV-RES-04).",
        )
    return _collected(
        f"{read.total} AI-relevant GuardDuty finding(s) in the account/region"
        + (f" by severity: {', '.join(read.by_severity)}" if read.by_severity else "")
        + ". ACCOUNT-SCOPED: true of every use case in this account equally, and NOT "
        "narrowable to this one - no finding carries an agent or role identity."
    )


def _c_assurance_validation(ctx: _Ctx) -> _Outcome:
    """EV-ASR-01. WIRED, ACCOUNT-SCOPED. The weaker of the two CloudTrail claims."""
    read = ctx.signals.trails()
    if not read.live:
        assert read.kind is not None and read.reason is not None
        return _Outcome(kind=read.kind, reason=read.reason)
    if read.trails == 0:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            "The CloudTrail read succeeded and found no trail in this account and region, "
            "so there is no trail whose validation setting could be collected. An absent "
            "trail is a finding in its own right and emphatically not a satisfied control.",
        )
    scope = f"Account/region scope{f' ({read.region})' if read.region else ''}"
    if read.validated < read.trails:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            f"{read.validated} of {read.trails} trail(s) have log-file validation enabled, "
            f"so {read.trails - read.validated} do not. {scope}. A trail without validation "
            "produces logs that cannot be shown to be unaltered, so partial coverage here "
            "is a real hole rather than a rounding issue.",
            observed=(
                f"{read.validated} of {read.trails} trail(s) with "
                f"LogFileValidationEnabled. {scope}."
            ),
        )
    return _collected(
        f"All {read.trails} trail(s) have LogFileValidationEnabled. {scope}. "
        "ACCOUNT-SCOPED: CloudTrail is not a per-use-case resource, so this evidences the "
        "environment, not this use case. It is also the CONFIG claim only - that validation "
        "is switched on - and not that any digest was verified (EV-ASR-03)."
    )


def _c_assurance_digest(ctx: _Ctx) -> _Outcome:
    """EV-ASR-02. WIRED, ACCOUNT-SCOPED. Delivery observed - still not verification."""
    read = ctx.signals.trails()
    if not read.live:
        assert read.kind is not None and read.reason is not None
        return _Outcome(kind=read.kind, reason=read.reason)
    if read.trails == 0:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            "No trail exists in this account and region, so no digest could have been "
            "delivered. Not a failed delivery - nothing to deliver from.",
        )
    scope = f"Account/region scope{f' ({read.region})' if read.region else ''}"
    if read.status_unreadable:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            f"{read.status_unreadable} of {read.trails} trail(s) had an unreadable status, "
            "so whether a digest has been delivered for them is UNKNOWN rather than false. "
            f"{read.digests} of {read.trails} are confirmed delivering. {scope}.",
            observed=(
                f"{read.digests} of {read.trails} trail(s) with a "
                f"LatestDigestDeliveryTime; {read.status_unreadable} unreadable. {scope}."
            ),
        )
    if read.digests < read.trails:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            f"{read.digests} of {read.trails} trail(s) have ever delivered a digest file, "
            f"so {read.trails - read.digests} have not. {scope}. Validation being enabled "
            "without a delivered digest means the mechanism is configured but has produced "
            "nothing verifiable yet.",
            observed=(
                f"{read.digests} of {read.trails} trail(s) with a "
                f"LatestDigestDeliveryTime. {scope}."
            ),
        )
    return _collected(
        f"All {read.trails} trail(s) report a LatestDigestDeliveryTime, so digests are "
        f"being delivered. {scope}. ACCOUNT-SCOPED. This is the DELIVERY claim: a digest "
        "exists to be checked. It is NOT a verification of one - nothing in this platform "
        "reads a digest object or walks its signature chain (EV-ASR-03)."
    )


def _c_assurance_artifact(ctx: _Ctx) -> _Outcome:
    """EV-ASR-04. WIRED, ACCOUNT-SCOPED. The catalog, never the content."""
    read = ctx.signals.artifact()
    if not read.live:
        assert read.kind is not None and read.reason is not None
        return _Outcome(kind=read.kind, reason=read.reason)
    if not read.reports:
        return _collectable(
            EvidenceGapKind.NO_POPULATION,
            "AWS Artifact answered and lists no report available to this account, so there "
            "is no third-party assurance catalog to collect.",
        )
    observed = (
        f"{read.reports} AWS Artifact report(s) available to this account"
        + (f"; by series: {', '.join(read.series)}" if read.series else "")
        + ". ACCOUNT-SCOPED, and about AWS rather than about this use case: an Artifact "
        "report evidences AWS's controls over its own services. The CATALOG only - report "
        "content cannot be captured unattended (EV-ASR-05)."
    )
    if read.truncated:
        return _collectable(
            EvidenceGapKind.PARTIAL_COVERAGE,
            observed
            + " The listing hit a page cap or deadline, so the count is a FLOOR.",
            observed=observed,
        )
    return _collected(observed)


def _c_static_gap(spec: EvidenceItemSpec) -> Callable[[_Ctx], _Outcome]:
    """A collector for an item whose gap is a property of the build, not of the use case.

    Every statically-gapped item routes through here rather than being special-cased at the
    call site, so the reason published on the wire is THE SAME STRING the taxonomy endpoint
    publishes. Two copies of a gap explanation is how a surface comes to disagree with its
    own documentation.

    BOTH STATIC KINDS PASS THROUGH UNCHANGED. A `NO_SIGNAL` spec becomes not-collectable; a
    `JOIN_NOT_WIRED` spec becomes collectable and keeps the source it would be read from.
    The kind is taken from the spec rather than hardcoded here, so the status cannot come to
    disagree with the reason text beside it - which it did in this file's first draft, where
    two items explained themselves as join gaps while reporting as platform gaps.
    """

    def _collect(_ctx: _Ctx) -> _Outcome:
        assert spec.gap_reason, f"{spec.id}: a statically-gapped spec must carry a reason"
        assert spec.static_gap_kind is not None, f"{spec.id}: and must carry a kind"
        return _Outcome(kind=spec.static_gap_kind, reason=spec.gap_reason)

    return _collect


#: item id -> collector. EXHAUSTIVE over the catalog, asserted in the gates: an item with no
#: collector would otherwise silently resolve to a default, and on this surface a default is
#: either a false negative or a false assurance. The wired ones are listed explicitly; the
#: not-collectable ones are filled in from the catalog below so a new static gap cannot be
#: forgotten here.
_COLLECTORS: Dict[str, Callable[[_Ctx], _Outcome]] = {
    "EV-PUR-01": _c_purpose_name,
    "EV-PUR-02": _c_purpose_owners,
    "EV-PUR-04": _c_purpose_agents,
    "EV-RSK-01": _c_risk_tier_factors,
    "EV-RSK-02": _c_risk_tier_approver,
    "EV-RSK-03": _c_risk_score,
    "EV-RSK-04": _c_risk_autonomy,
    "EV-CTL-01": _c_control_guardrail,
    "EV-RES-01": _c_resilience_tested_stops,
    "EV-RES-03": _c_resilience_guardduty,
    "EV-ASR-01": _c_assurance_validation,
    "EV-ASR-02": _c_assurance_digest,
    "EV-ASR-04": _c_assurance_artifact,
}

for _spec in all_evidence_specs():
    if _spec.id not in _COLLECTORS:
        _COLLECTORS[_spec.id] = _c_static_gap(_spec)
del _spec


# ─────────────────────────── the service ───────────────────────────


class GovernUseCaseEvidenceService:
    """Resolves the evidence catalog against AVA's signals, per use case.

    EVERY DEPENDENCY IS INJECTED, and that is a testability property rather than a style
    choice: it is what lets `tests/test_govern_use_case_evidence.py` drive the whole engine
    with hand-written fakes and no monkeypatching BY NAME. The standing failure in this repo
    is a test that patches a guessed attribute, silently patches nothing, and reaches a live
    table; there is no attribute name to guess here.

    Five of the six are Optional and tolerated as None. A missing service costs its own
    items their collection and nothing else - the same degrade the gate service takes, and
    for the same reason: an evidence package that cannot be BUILT because one signal module
    failed to import would be worse than one that reports that signal as unread and names it.

    IT ALSO OWNS THE DATED SNAPSHOT STORE, and `snapshot_table_name` DEFAULTS TO EMPTY so
    every existing construction of this service keeps working with the in-memory path. That
    is a deliberate, stated degrade rather than an oversight: a process with no snapshot
    table configured reports `source="memory"` and `live=False` on every snapshot read, which
    says the snapshots are not durable - and `capture_snapshot` says so in its own `note`.
    The alternative, a required argument, would have made this service unconstructable from
    the two existing test fixtures and from any future caller that only wants to read
    packages.

    PERSISTING A PACKAGE IS NOT TAMPER-EVIDENCE. See
    `models/govern_use_case_evidence_snapshot.PERSISTENCE_IS_NOT_TAMPER_EVIDENCE`, which this
    service carries onto every snapshot response as a field value. There are no signing
    primitives in this backend at all, the digest travels inside the same unsigned row as the
    content it covers, and the table has neither point-in-time recovery nor deletion
    protection. A snapshot answers "what did the package say on this date"; it cannot answer
    "has this row been altered since".
    """

    #: ITS OWN PARTITION KEY, not a sort-key prefix under another artefact's. The same
    #: structural separation `PK_USE_CASE_TIER` / `PK_USE_CASE_TIER_PROPOSAL` makes, and for
    #: the same reason: the strongest available guarantee that a snapshot can never be read
    #: as a tier record, a lifecycle row or a recorded artefact is that the Query which loads
    #: each of those cannot see it at all. A snapshot carries a whole evidence package and
    #: no approver; a type confusion here would render an unsigned, unattested document
    #: wherever one of those artefacts was expected.
    PK_USE_CASE_EVIDENCE_SNAPSHOT = "USECASE_EVIDENCE_SNAPSHOT"

    def __init__(
        self,
        portfolio_service: Any,
        fleet_service: Any = None,
        control_audit_service: Any = None,
        posture_service: Any = None,
        guardduty_service: Any = None,
        resilience_service: Any = None,
        tiering_service: Any = None,
        snapshot_table_name: str = "",
        region: str = "us-east-1",
    ) -> None:
        self.portfolio = portfolio_service
        self.fleet = fleet_service
        self.control_audit = control_audit_service
        self.posture = posture_service
        self.guardduty = guardduty_service
        self.resilience = resilience_service
        self.tiering = tiering_service

        # ── the dated snapshot store ──────────────────────────────────────────
        self.snapshot_table_name = snapshot_table_name
        self.region = region
        self._dynamodb = None
        self._snapshot_table = None
        # In-memory fallback, keyed by `snapshot_id` rather than by use case, because this
        # store is APPEND-ONLY: twelve snapshots of one use case are twelve rows, so a
        # per-use-case dict would make each capture overwrite the dated artefact before it -
        # which is precisely the history a snapshot store exists to keep. Same reasoning as
        # `GovernUseCaseArtefactService._mem`.
        self._mem_snapshots: Dict[str, EvidenceSnapshot] = {}
        # Set False by a failed table call so a response can say live=False rather than
        # reporting an unread store as a use case nobody has ever snapshotted.
        self._snapshot_table_ok: Optional[bool] = None

    @property
    def _scope(self) -> str:
        """The registry this service's population comes from, for the cache key.

        Keyed on the PRIORITIZATION TABLE rather than left as a bare global, matching the
        gate and lifecycle services. Two evidence services pointed at two registries must
        not serve each other's packages - the same hazard the posture service's cache key
        spells out: a measurement taken against one account's inventory served as another's.
        """
        resolver = getattr(self.portfolio, "resolver", None)
        return str(getattr(resolver, "table_name", None) or "no-registry")

    # ── public reads ────────────────────────────────────────────────────────

    def get_taxonomy(self) -> EvidenceTaxonomyResponse:
        """The six domains, their clauses, and what AVA can and cannot read for each.

        Static, so always `live`: it describes the PLATFORM'S capability and says nothing
        about any use case. The tiering items are the one dynamic part - their availability
        is a build fact (is the module importable) rather than a use-case fact, so it is
        resolved here and stated.
        """
        result, _cached_at = get_or_load(
            "govern:ucevidence:taxonomy",
            _TTL_TAXONOMY,
            self._load_taxonomy,
            should_cache=lambda r: r.live,
        )
        return result

    def get_evidence(
        self, use_case_id: str, include_live_signals: bool = False
    ) -> Optional[UseCaseEvidenceResponse]:
        """One use case's evidence package, or None when the registry has no such id.

        None (-> 404 at the route) ONLY when the registry answered and does not list the id,
        mirroring the portfolio detail and the gate readiness. An unreadable registry
        returns a response with `live=False` instead, because "we cannot tell you" and "that
        use case does not exist" are different answers and a 404 is the wrong one for the
        first.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return None
        key = (
            f"govern:ucevidence:one:{self._scope}:{uc_id}:"
            f"{int(bool(include_live_signals))}"
        )
        result, _cached_at = get_or_load(
            key,
            _TTL_EVIDENCE,
            lambda: self._load_evidence(uc_id, include_live_signals),
            # A sentinel None (id not in the registry) is NOT cacheable either: `r.live` on
            # None would raise, so the guard tests for the model first. A 404 that outlives
            # the creation of the use case is a 404 nobody can clear.
            should_cache=lambda r: isinstance(r, UseCaseEvidenceResponse) and r.live,
        )
        return result

    # ── taxonomy ────────────────────────────────────────────────────────────

    def _load_taxonomy(self) -> EvidenceTaxonomyResponse:
        tiering_ok, tiering_err = _tiering_module_available()
        domains: List[TaxonomyDomain] = []
        available = unavailable = billable = 0
        for domain in EVIDENCE_DOMAINS:
            yes: List[TaxonomySignal] = []
            no: List[TaxonomySignal] = []
            for spec in EVIDENCE_CATALOG[domain]:
                # THE TIERING ITEMS ARE THE ONLY ONES WHOSE STATE IS A BUILD FACT, resolved
                # here so the taxonomy cannot advertise a read this build cannot run. Their
                # specs declare no static gap because their collector IS wired; the module
                # being absent is what subtracts them, and it is a property of the build
                # rather than of any use case, which is why it is answered once here.
                is_tiering = spec.id in ("EV-RSK-01", "EV-RSK-02")

                # READABLE TODAY is the bucket split: no static gap at all. A join gap is
                # NOT readable today even though the platform holds both of its sides, and
                # putting it in `signals_available` would promise a read that does not run.
                # The two tiering items declare NO static gap (their collector is wired), so
                # the module being ABSENT has to subtract them here - otherwise the taxonomy
                # would advertise a read that cannot run in this build.
                readable_today = spec.static_gap_kind is None and not (
                    is_tiering and not tiering_ok
                )
                # COLLECTABLE IN PRINCIPLE is the finer question asked of the unavailable
                # list: is this a local change somebody can make, or a product gap?
                buildable = readable_today or (
                    is_wired(spec) and not (is_tiering and not tiering_ok)
                )

                reason = spec.gap_reason
                if is_tiering and not tiering_ok:
                    reason = (
                        TIERING_MODULE_ABSENT_REASON + f" Import error: {tiering_err}"
                    )

                provenance = spec.provenance
                collector_name = spec.collector
                sig = TaxonomySignal(
                    id=spec.id,
                    name=spec.name,
                    description=spec.description,
                    first_expected_at=spec.first_expected_at,
                    scope=spec.scope,
                    collectable_in_principle=buildable,
                    source=(spec.source if spec.source != SOURCE_NONE else None),
                    provenance=provenance,
                    collector=collector_name,
                    provenance_label=provenance_label(provenance, collector_name),
                    needs_live_signals=spec.needs_live_signals,
                    # PUBLISHED WHENEVER ONE EXISTS, in either bucket. A join gap sitting in
                    # the unavailable list with no reason beside it is the shrug this whole
                    # module replaced a two-state model to remove.
                    gap_reason=reason,
                    narrowed_from=spec.narrowed_from,
                )
                if readable_today:
                    yes.append(sig)
                    available += 1
                    if spec.needs_live_signals:
                        billable += 1
                else:
                    no.append(sig)
                    unavailable += 1
            domains.append(
                TaxonomyDomain(
                    domain=domain,
                    clauses=list(_clauses(domain)),
                    definition=_definition(domain),
                    signals_available=yes,
                    signals_unavailable=no,
                    available_count=len(yes),
                    unavailable_count=len(no),
                    total_count=len(yes) + len(no),
                )
            )
        total = available + unavailable
        buildable = sum(
            1
            for d in domains
            for s in d.signals_unavailable
            if s.collectable_in_principle
        )
        return EvidenceTaxonomyResponse(
            domains=domains,
            domain_count=len(domains),
            item_count=total,
            available_count=available,
            unavailable_count=unavailable,
            billable_count=billable,
            live=True,
            source="static",
            note=(
                f"{available} of {total} catalog items have a read this build actually "
                f"runs; {unavailable} do not, and each states why. This describes the "
                "PLATFORM, not any use case - an item listed as available is one AVA knows "
                "how to read, not one that has been read. "
                f"Of the {unavailable} unavailable, {buildable} are JOIN GAPS: both sides "
                "are readable and no read HERE produces the item - for some the hop between "
                "the two sides is unbuilt, for others another surface already reads the "
                "join and this one does not call it yet. Either way they close with a local "
                f"code change, while the other {unavailable - buildable} are product gaps "
                "where "
                "the platform holds no signal at all. Those two go to different people, "
                "which is why they are counted apart rather than summed. "
                f"{billable} of the available items sit behind include_live_signals because "
                "their read is slow or billable, so a default per-use-case view reports "
                "those as not-requested rather than paying for them. The tiering module is "
                + ("PRESENT" if tiering_ok else "ABSENT")
                + " in this build, which is what decides the two Risk tier items."
            ),
        )

    # ── per use case ────────────────────────────────────────────────────────

    def _load_evidence(
        self, uc_id: str, include_live_signals: bool
    ) -> Optional[UseCaseEvidenceResponse]:
        signals = _Signals(self, include_live_signals)
        plan = signals.plan()
        row = plan.rows.get(uc_id)
        if row is None:
            if plan.live:
                return None  # the registry answered and does not have it: a real 404
            return UseCaseEvidenceResponse(
                use_case_id=uc_id,
                evidence_expected_at_stage=False,
                no_evidence_expected_reason=(
                    "The use-case registry could not be read, so this use case's stage - "
                    "and therefore which evidence is expected of it - is unknown. This is "
                    "NOT 'no evidence expected'; nothing was evaluated. "
                    + (plan.note or "")
                ).strip(),
                live=False,
                source=plan.source,
                note=plan.note,
            )
        return self._resolve(uc_id, row, plan, signals)

    def _resolve(
        self,
        uc_id: str,
        row: UseCasePortfolioRow,
        plan: _PlanRead,
        signals: _Signals,
    ) -> UseCaseEvidenceResponse:
        stage = row.stage
        ctx = _Ctx(
            use_case_id=uc_id,
            row=row,
            declared=plan.declared.get(uc_id),
            signals=signals,
        )

        domains: List[DomainEvidence] = []
        all_items: List[EvidenceItem] = []
        for domain in EVIDENCE_DOMAINS:
            items = [
                self._resolve_item(spec, ctx, stage)
                for spec in EVIDENCE_CATALOG[domain]
            ]
            all_items.extend(items)
            domains.append(self._roll_up(domain, items, stage))

        collected = sum(d.collected_count for d in domains)
        collectable = sum(d.collectable_count for d in domains)
        not_collectable = sum(d.not_collectable_count for d in domains)
        total = sum(d.total_count for d in domains)
        # The partition is the property, not a coincidence of three filters.
        assert collected + collectable + not_collectable == total

        expected_anywhere = any(d.expected_count for d in domains)
        band = band_of(stage) if stage is not None else None
        no_expect_reason: Optional[str] = None
        if not expected_anywhere:
            if stage is None:
                no_expect_reason = NO_EVIDENCE_EXPECTED_REASONS["ungoverned"]
            elif band == "terminal":
                no_expect_reason = NO_EVIDENCE_EXPECTED_REASONS["terminal"]
            elif band == "pre-governance":
                no_expect_reason = NO_EVIDENCE_EXPECTED_REASONS["pre-governance"]
            else:
                no_expect_reason = (
                    f"No catalog item is expected at {stage.value} - the earliest "
                    "expectation on this axis falls later. A missing item here is correct."
                )

        return UseCaseEvidenceResponse(
            use_case_id=uc_id,
            name=row.name,
            current_stage=stage,
            band=band,
            evidence_expected_at_stage=expected_anywhere,
            no_evidence_expected_reason=no_expect_reason,
            domains=domains,
            collected_count=collected,
            collectable_count=collectable,
            not_collectable_count=not_collectable,
            total_count=total,
            gap_count=sum(d.gap_count for d in domains),
            platform_gap_count=sum(d.platform_gap_count for d in domains),
            # A real hash, or nothing. Never a random one. See `content_digest`.
            content_sha256=content_digest(all_items) if all_items else None,
            live=plan.live,
            source=plan.source,
            note=plan.note,
        )

    def _resolve_item(
        self, spec: EvidenceItemSpec, ctx: _Ctx, stage: Optional[LifecycleStage]
    ) -> EvidenceItem:
        collector = _COLLECTORS.get(spec.id)
        if collector is None:
            # Unreachable while the gates hold; a loud, honest degrade rather than a
            # default if they ever stop.
            outcome = _collectable(
                EvidenceGapKind.READ_FAILED,
                f"This build has no collector registered for {spec.id!r}, so nothing was "
                "read. A wiring defect in this service, not a fact about the use case.",
            )
        else:
            outcome = collector(ctx)
        return self._build_item(spec, outcome, stage)

    @staticmethod
    def _build_item(
        spec: EvidenceItemSpec,
        outcome: _Outcome,
        stage: Optional[LifecycleStage],
    ) -> EvidenceItem:
        """Assemble the wire row, enforcing every invariant a collector must meet.

        These are asserted rather than documented because each one, if violated, publishes a
        specific falsehood: a collected item with no `observed` is an assertion with no
        evidence behind it; a not-collectable item carrying a provenance claims something
        produced a thing nothing can produce; and a status that disagrees with its kind is
        how a platform gap gets filed as somebody's outstanding task.
        """
        status = status_for_kind(outcome.kind)

        if status is EvidenceStatus.COLLECTED:
            assert outcome.observed, f"{spec.id}: a collected item must say what was read"
            assert not outcome.reason, f"{spec.id}: a collected item needs no reason"
        else:
            assert outcome.reason, f"{spec.id}: a non-collected item must carry a reason"

        if status is EvidenceStatus.NOT_COLLECTABLE:
            assert (
                outcome.kind is EvidenceGapKind.NO_SIGNAL
            ), f"{spec.id}: not-collectable is NO_SIGNAL only"
            provenance = None
            collector_name = None
            source = None
            observed = None
        else:
            provenance = outcome.provenance_override or spec.provenance
            collector_name = outcome.collector_override or spec.collector
            source = outcome.source_override or spec.source
            observed = outcome.observed if status is EvidenceStatus.COLLECTED else None
            assert source and source != SOURCE_NONE, (
                f"{spec.id}: a {status.value} item must name the source that produced or "
                "would produce it"
            )
            assert provenance is not None, (
                f"{spec.id}: a {status.value} item must say whether it is auto or manual"
            )
            if provenance is EvidenceProvenance.AUTO:
                assert collector_name, f"{spec.id}: an auto item must name its engine"

        expectation, expectation_reason = expectation_for(stage, spec.first_expected_at)

        return EvidenceItem(
            id=spec.id,
            domain=spec.domain,
            name=spec.name,
            description=spec.description,
            status=status,
            gap_kind=outcome.kind,
            reason=outcome.reason,
            scope=spec.scope,
            provenance=provenance,
            collector=collector_name,
            provenance_label=provenance_label(provenance, collector_name),
            source=source,
            observed=observed,
            expectation=expectation,
            expectation_reason=expectation_reason,
            first_expected_at=spec.first_expected_at,
            narrowed_from=spec.narrowed_from,
        )

    @staticmethod
    def _roll_up(
        domain: EvidenceDomain,
        items: List[EvidenceItem],
        stage: Optional[LifecycleStage],
    ) -> DomainEvidence:
        collected = [i for i in items if i.status is EvidenceStatus.COLLECTED]
        collectable = [i for i in items if i.status is EvidenceStatus.COLLECTABLE]
        not_collectable = [
            i for i in items if i.status is EvidenceStatus.NOT_COLLECTABLE
        ]
        assert len(collected) + len(collectable) + len(not_collectable) == len(items)

        expected = [i for i in items if i.expectation is StageExpectation.EXPECTED]
        not_yet = [
            i for i in items if i.expectation is StageExpectation.NOT_EXPECTED_YET
        ]
        unknown_exp = [
            i for i in items if i.expectation is StageExpectation.EXPECTATION_UNKNOWN
        ]
        assert len(expected) + len(not_yet) + len(unknown_exp) == len(items)

        # THE TWO GAP COUNTS ARE THE POINT OF THIS MODULE. Only an EXPECTED item can be a
        # gap, and an expected item nobody CAN collect is a platform gap rather than
        # somebody's outstanding task. Both exclude anything not yet expected, which is what
        # makes a pre-governance use case report zero by construction.
        gaps = [i for i in expected if i.status is EvidenceStatus.COLLECTABLE]
        platform_gaps = [
            i for i in expected if i.status is EvidenceStatus.NOT_COLLECTABLE
        ]

        return DomainEvidence(
            domain=domain,
            clauses=list(_clauses(domain)),
            definition=_definition(domain),
            items=items,
            collected_count=len(collected),
            collectable_count=len(collectable),
            not_collectable_count=len(not_collectable),
            total_count=len(items),
            expected_count=len(expected),
            not_expected_yet_count=len(not_yet),
            expectation_unknown_count=len(unknown_exp),
            gap_count=len(gaps),
            platform_gap_count=len(platform_gaps),
            coverage_note=_coverage_note(
                stage=stage,
                items=items,
                collected=collected,
                collectable=collectable,
                not_collectable=not_collectable,
                expected=expected,
                not_yet=not_yet,
                unknown_exp=unknown_exp,
                gaps=gaps,
                platform_gaps=platform_gaps,
            ),
        )

    # ════════════════════ the dated snapshot store ════════════════════
    #
    # WHAT PERSISTENCE BUYS, AND WHAT IT DOES NOT. A live package answers "what does the
    # evidence say now". It cannot answer "show me the package as it stood on 1 November",
    # which is the question an auditor actually opens a file to ask - and a cold read
    # exceeded 300s in measurement, so the live package was not even interactively
    # obtainable at the moment somebody asked. These methods make a package DATED and
    # RETRIEVABLE.
    #
    # THEY DO NOT MAKE IT TAMPER-EVIDENT, and nothing below should ever be described as if
    # they did. Measured 2026-12-01: there are ZERO signing primitives in this backend (no
    # KMS Sign, no HMAC, no prev_hash, no chain, no merkle); `content_sha256` is real and
    # recomputable but travels inside the same UNSIGNED row as the package it covers; and the
    # table underneath runs point-in-time recovery DISABLED with no deletion protection and
    # no CMK, while the Terraform for the durable evidence table DECLARES recovery enabled.
    # So the substrate can be altered or deleted without trace.
    #
    # CORRECTED TWICE on the substrate clause: it said PITR DISABLED unconditionally, then
    # 1 of 9 on 2026-12-07. Measured 2026-12-08 by a FRESH `dynamodb
    # describe_continuous_backups` per table (boto3, region passed explicitly) after the
    # write rather than from the write's own response, over the nine names
    # `audit_evidence_table_names()` returns: PITR is enabled on **9 of 9 in us-east-1** and
    # still **0 of 9 in us-east-2**, so the claim needs its region.
    #
    # PITR PROTECTS FORWARD ONLY, AND THAT IS THE WHOLE LIMIT OF WHAT IT BUYS. Earliest
    # restorable reads 2026-12-08T08:52:06-06:00 on the eight newly enabled - the instant of
    # the write - and 2026-12-04T11:46:48-06:00 on `fsi-control-plane-govern-operations` from
    # its earlier hand-enable. Nothing before those instants is recoverable.
    # AND RECOVERABILITY IS NOT DETECTION: a deletion that can be restored is still one that
    # nothing recorded. So the clause above stands - what changed is that a deletion in
    # us-east-1 is now recoverable, not that it would be noticed. (Phrased without repeating
    # the claim-word on purpose: a cardinality pin counts occurrences of it in this file,
    # because a module accumulating sentences about the property is drifting towards
    # asserting it. The two refusals already here are sufficient.)
    #
    # Deletion protection is unchanged at 0 of 9. Encryption is WEAKER than "no CMK" implies:
    # `describe_table` returns no `SSEDescription` at all on any of the nine, which is
    # AWS-OWNED encryption, a tier below the AWS-managed key. And Terraform declares
    # `enabled = true` for ALL NINE: that is now in force on all nine, but by hand rather
    # than by an apply, so the declaration is still not the reason and an apply from a root
    # holding no state could turn it back off.
    #
    # Every response here therefore carries `PERSISTENCE_IS_NOT_TAMPER_EVIDENCE` as a FIELD
    # VALUE, not as a docstring - a docstring is read by the next author, a field reaches the
    # screen. This matches the standard the platform already set when it named its audit
    # export `'AVA Audit Event Export v2 (unattested)'`.

    # ── table access ────────────────────────────────────────────────────────

    def _get_snapshot_table(self):
        """The boto3 Table for the snapshot store, built lazily.

        `_snapshot_table` is the attribute the tests assign, and it is the attribute this
        method actually consults - which is the point. The standing failure in this repo is a
        test that patches a GUESSED accessor name (`_table`, `_ddb`, `_dynamo`), silently
        patches nothing, and reaches a live table; `tests/conftest.py` blocks the traffic, but
        only after the test has already stopped testing what it thinks it is. Note this
        service deliberately does NOT call its handle `_table`, because the sibling stores do
        and a test copied from one of them must fail loudly here rather than patch a name
        that happens to exist on the wrong object.
        """
        if self._snapshot_table is None and self.snapshot_table_name:
            if self._dynamodb is None:
                self._dynamodb = aws_clients.resource("dynamodb", self.region)
            self._snapshot_table = self._dynamodb.Table(self.snapshot_table_name)
        return self._snapshot_table

    def _snapshot_cache_key(self, uc_id: str) -> str:
        """Per use case, and keyed on the TABLE NAME as well.

        Two services pointed at two tables must not serve each other's snapshots - the same
        hazard `_scope` spells out for packages, and sharper here: a snapshot read from the
        wrong store is a dated artefact about the wrong estate, which is this repo's
        wrong-region-read failure in its worst form (populated-looking data from the wrong
        place).
        """
        return f"govern:ucevidence:snapshots:{self.snapshot_table_name}:{uc_id}"

    # ── serialisation ───────────────────────────────────────────────────────

    @classmethod
    def snapshot_sort_key(cls, snapshot: EvidenceSnapshot) -> str:
        """`<uc-id>#<snapshot_id>`. One definition, used by the write, the read and the tests.

        THE DATE IS DELIBERATELY NOT IN THE KEY, and that is a considered trade rather than
        an omission. Putting `captured_at` in the sort key would make the store lexically
        time-ordered, so a Query could ask DynamoDB for the newest row directly. It would
        also put a SECOND COPY of the date in the row - and the key is the one copy
        `_from_snapshot_item` cannot ignore, so the two could come to disagree about when an
        artefact was captured. On an evidence artefact whose entire value is its date, a
        second source of truth for that date is the wrong trade.

        The consequence is stated rather than hidden: ordering is done in Python over
        `captured_at` read out of `data`, so a list read pages that use case's whole snapshot
        history. The uc-id LEADS so a `begins_with` Query narrows to one use case without
        reading the partition, which is what keeps that bounded.
        """
        return f"{snapshot.use_case_id}#{snapshot.snapshot_id}"

    def _to_snapshot_item(self, snapshot: EvidenceSnapshot) -> Dict[str, Any]:
        """The whole snapshot as JSON in `data`, plus WRITE-ONLY promoted attributes.

        `_from_snapshot_item` rehydrates from `data` ALONE, so a promoted copy can never
        become a second, divergent source of truth. They exist so a future server-side filter
        ("every use case with no snapshot this quarter") has something to filter on without
        parsing JSON.

        `package` IS NOT PROMOTED, deliberately. It is 31 items with prose on each; a
        promoted copy would double the item size for a filter nobody would run over a
        document body. It lives in `data` only.

        `captured_at` IS promoted, as an ISO string - and note that makes it the one
        duplicated field here. It is promoted because a dated store whose dates cannot be
        filtered server-side is a store that must be read whole to answer "anything since
        November", and the read path still ignores it entirely (see `_from_snapshot_item`),
        so the duplicate is write-only and cannot diverge into an answer.
        """
        return {
            "pk": self.PK_USE_CASE_EVIDENCE_SNAPSHOT,
            "sk": self.snapshot_sort_key(snapshot),
            # The shared sparse scope attribute, not a literal `use_case_id`, so one GSI
            # serves this store and every other scoped one. See `scope_item_attrs`: a stored
            # NULL would make an unattributed row look like a row attributed to nothing in
            # particular, and would make the PutItem fail outright once an index is keyed on
            # it.
            **scope_item_attrs(snapshot.use_case_id),
            "snapshot_id": snapshot.snapshot_id,
            "captured_at": snapshot.captured_at.isoformat(),
            "taxonomy_fingerprint": snapshot.taxonomy_fingerprint,
            "data": json.dumps(snapshot.model_dump(mode="json")),
        }

    @staticmethod
    def _from_snapshot_item(item: Dict[str, Any]) -> Optional[EvidenceSnapshot]:
        """Rehydrate from `data`. Returns None on a row this code cannot parse.

        None rather than raising: one malformed row must not take out the whole snapshot
        read. The caller COUNTS what it could not parse and publishes that count, so a
        corrupt row is visible as a gap rather than as an outage - and on an evidence store
        an unparseable row is itself a finding, because "we cannot read it" is otherwise
        indistinguishable from "nobody ever took one".

        AND THIS IS WHY `EvidenceSnapshot.package` IS AN OPAQUE DICT. If the package were
        typed as `UseCaseEvidenceResponse`, renaming one evidence domain or retiring one gap
        kind would make every previously-stored row fail validation here, return None, and
        VANISH from the list - quietly, logged as "unparseable". The surface would then
        answer "no snapshots exist" for a use case with a year of them, which is the worst
        available shape: a believable wrong answer on the one surface whose entire purpose is
        reading old artefacts. See the model module's docstring.
        """
        raw = item.get("data")
        if not raw:
            return None
        try:
            return EvidenceSnapshot(**json.loads(raw))
        except Exception:  # noqa: BLE001 - any parse/validation failure is the same gap
            logger.warning(
                "unparseable use-case evidence SNAPSHOT row sk=%s",
                item.get("sk"),
                exc_info=True,
            )
            return None

    # ── reads ───────────────────────────────────────────────────────────────

    @staticmethod
    def _newest_first(snapshots: List[EvidenceSnapshot]) -> List[EvidenceSnapshot]:
        """Sorted by `(captured_at, snapshot_id)` DESCENDING.

        The id tiebreak is load-bearing rather than tidiness: two captures inside the same
        `utcnow()` tick would otherwise sort by whatever order the Query returned them in, so
        "which snapshot is the latest" would differ between two reads of the same store. The
        id is the stable second key, which makes the answer deterministic even though it is
        arbitrary between the two - and a deterministic arbitrary answer is what stops a
        rendered "latest snapshot" flapping between page loads.
        """
        return sorted(
            snapshots, key=lambda s: (s.captured_at, s.snapshot_id), reverse=True
        )

    def _load_snapshots(self, uc_id: str) -> EvidenceSnapshotStoreSnapshot:
        """Every snapshot for ONE use case, as a store read carrying its own `live`.

        A Query with `begins_with(sk, "<uc-id>#")`, not a Scan and not a whole-partition
        Query: `pk` is the partition key and the sort key leads with the anchor, so one use
        case's history is one narrowed Query. Reading the whole partition would make a
        per-use-case panel pay for every other use case's snapshots.

        `source` is TRI-STATE and load-bearing - see `EvidenceSnapshotStoreSnapshot` for why
        a boolean cannot carry it.

        THE MERGE RULE IS A UNION, NOT A REPLACE, and that is a real difference from the
        lifecycle and tier stores. Those hold one row per use case and merge by recency,
        because a fallback row is a failed overwrite of a stored row for the SAME key. This
        store is APPEND-ONLY, so a fallback row is a row that is simply MISSING from
        DynamoDB - there is nothing it was trying to overwrite. Merging by recency per use
        case would DELETE dated artefacts, which is the one thing a snapshot store may never
        do. The property both rules preserve is identical: a failed durable write stays
        visible to the process that made it, so the very next read cannot contradict the
        response the write just returned.
        """
        table = self._get_snapshot_table()
        mine = [
            s for s in self._mem_snapshots.values() if s.use_case_id == uc_id
        ]
        if table is None:
            return EvidenceSnapshotStoreSnapshot(
                snapshots=self._newest_first(mine),
                unparseable=0,
                source="memory",
                live=False,
            )

        stored: Dict[str, EvidenceSnapshot] = {}
        unparseable = 0
        try:
            kwargs: Dict[str, Any] = {
                "KeyConditionExpression": "pk = :pk AND begins_with(sk, :sk)",
                "ExpressionAttributeValues": {
                    ":pk": self.PK_USE_CASE_EVIDENCE_SNAPSHOT,
                    # The trailing `#` matters even though anchors are fixed-length: it keeps
                    # the prefix a whole-segment match, so a future id format change cannot
                    # make one use case's history leak into another's.
                    ":sk": f"{uc_id}#",
                },
            }
            while True:
                resp = table.query(**kwargs)
                for item in resp.get("Items", []):
                    snapshot = self._from_snapshot_item(item)
                    if snapshot is None:
                        unparseable += 1
                        continue
                    stored[snapshot.snapshot_id] = snapshot
                nxt = resp.get("LastEvaluatedKey")
                if not nxt:
                    break
                kwargs["ExclusiveStartKey"] = nxt
            self._snapshot_table_ok = True

            merged = dict(stored)
            for snapshot_id, mem_row in self._mem_snapshots.items():
                if mem_row.use_case_id != uc_id:
                    continue
                # A UNION by id. An id on both sides is a retry that landed twice, and the
                # stored copy wins - a snapshot is immutable, so the two cannot differ in any
                # way worth choosing between.
                merged.setdefault(snapshot_id, mem_row)
            return EvidenceSnapshotStoreSnapshot(
                snapshots=self._newest_first(list(merged.values())),
                unparseable=unparseable,
                source="dynamodb",
                live=True,
            )
        except ClientError:
            logger.warning(
                "use-case evidence snapshot query failed uc=%s", uc_id, exc_info=True
            )
            self._snapshot_table_ok = False
            return EvidenceSnapshotStoreSnapshot(
                snapshots=self._newest_first(mine),
                unparseable=unparseable,
                source="unavailable",
                live=False,
            )

    def all_snapshots(self, uc_id: str) -> EvidenceSnapshotStoreSnapshot:
        """Cached `_load_snapshots`. Cached ONLY when the table answered.

        `should_cache=lambda r: r.live` is the honesty hook, and
        `EvidenceSnapshotStoreSnapshot.live` is True only for `source="dynamodb"`. So an
        `unavailable` result is returned to this caller but never stored - one transient
        DynamoDB failure cannot pin the surface to "unreadable" for a whole TTL window - and
        a `memory` result is not stored either, because the dict IS the store and caching a
        snapshot of it would serve a stale copy of something already in this process.
        """
        result, _cached_at = get_or_load(
            self._snapshot_cache_key(uc_id),
            _TTL_SNAPSHOTS,
            lambda: self._load_snapshots(uc_id),
            should_cache=lambda r: r.live,
        )
        return result

    def list_snapshots(self, use_case_id: str) -> EvidenceSnapshotListResponse:
        """The dated snapshots held for one use case, newest first, WITHOUT their packages.

        SUMMARIES, NOT PACKAGES, and the type enforces it - see `EvidenceSnapshotSummary` for
        why a nulled `package` field would have been the wrong shape. A list of twelve
        packages is hundreds of kilobytes of body for a view whose job is to show dates.

        `earliest_captured_at` IS PUBLISHED BESIDE THE COUNT, because the count cannot answer
        the question this store exists for. A store holding twelve snapshots all taken this
        week cannot answer "show me 1 November", and only the earliest date says so.

        `live` IS ABOUT THE READ, NOT THE ROWS. An empty list with `live=True` is a measured
        absence - nobody has captured one. An empty list with `live=False` is UNKNOWN, and
        rendering it as "no snapshots have been taken" would answer an outage with a fact
        about the use case.

        NOTHING HERE IS TAMPER-EVIDENCE. `integrity_note` carries that onto the response as a
        value; see this section's header comment for the three measured reasons.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return EvidenceSnapshotListResponse(
                use_case_id=str(use_case_id),
                snapshots=[],
                snapshot_count=0,
                live=False,
                source="invalid-id",
                note=(
                    f"{str(use_case_id)!r} is not a use-case anchor. An anchor is 'uc-' "
                    "followed by exactly 10 lowercase hex characters. NO LOOKUP WAS "
                    "ATTEMPTED, so this is not a statement that the use case has no "
                    "snapshots."
                ),
            )

        store = self.all_snapshots(uc_id)
        summaries = [EvidenceSnapshotSummary.of(s) for s in store.snapshots]
        drifted = sum(1 for s in summaries if s.taxonomy_drifted)

        notes: List[str] = []
        if store.source == "unavailable":
            notes.append(
                "THE SNAPSHOT STORE COULD NOT BE READ, so whether this use case has dated "
                "evidence snapshots is UNKNOWN. This is NOT 'no snapshots have been taken' "
                "- do not render it as an empty history."
            )
        elif store.source == "memory":
            notes.append(
                "Read from this process's in-memory store because no snapshot table is "
                "configured. Correct for this process, invisible to every other one, and "
                "gone on restart - so nothing listed here is durable evidence."
            )
        if store.unparseable:
            notes.append(
                f"{store.unparseable} stored row(s) could not be parsed by this build and "
                "are therefore ABSENT from the list above. An unparseable snapshot is a "
                "finding, not a gap in the history: the artefact exists and this build "
                "cannot read it."
            )
        if drifted:
            notes.append(
                f"{drifted} of {len(summaries)} snapshot(s) were produced under a DIFFERENT "
                "evidence catalog than this build holds, and carry "
                "`taxonomy_drifted: true`. They are exactly what they were; their counts "
                "have a different denominator and must not be compared directly against a "
                "package produced today."
            )
        notes.append(
            f"The catalog this build holds has {TAXONOMY_ITEM_COUNT} items in "
            f"{TAXONOMY_DOMAIN_COUNT} domains (fingerprint {TAXONOMY_FINGERPRINT})."
        )

        return EvidenceSnapshotListResponse(
            use_case_id=uc_id,
            snapshots=summaries,
            snapshot_count=len(summaries),
            unparseable=store.unparseable,
            latest_captured_at=summaries[0].captured_at if summaries else None,
            earliest_captured_at=summaries[-1].captured_at if summaries else None,
            live=store.live,
            source=store.source,
            note=" ".join(notes),
        )

    def get_snapshot(
        self, use_case_id: str, snapshot_id: str
    ) -> EvidenceSnapshotResponse:
        """ONE dated snapshot WITH its package, or a stated reason there is none.

        Reads the use case's narrowed Query and selects by id in Python rather than issuing a
        `get_item` on the composite key. That is deliberate: a `get_item` needs the exact sort
        key, and the sort key is `<uc-id>#<snapshot_id>`, so it would work - but it would also
        make the key's FORMAT load-bearing at every call site instead of only in
        `snapshot_sort_key`, and it would answer a store failure and a missing id with the
        same empty result. The narrowed Query already carries the tri-state `source` this
        response needs to tell those two apart.

        `snapshot=None` MEANS THREE DIFFERENT THINGS and `live`/`source` separate them: the
        store answered and holds no such id (a real 404 at the route), the store could not be
        read (emphatically not a 404), or the anchor was malformed so nothing was looked up.

        A SNAPSHOT IS NOT TAMPER-EVIDENCE. This is the response that hands a reader a dated
        compliance document, so it is the response on which an implied integrity claim would
        do the most damage; `integrity_note` states the limitation as a field value.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return EvidenceSnapshotResponse(
                use_case_id=str(use_case_id),
                snapshot_id=str(snapshot_id),
                snapshot=None,
                live=False,
                source="invalid-id",
                note=(
                    f"{str(use_case_id)!r} is not a use-case anchor, so no snapshot was "
                    "looked up. This is not a statement that the snapshot does not exist."
                ),
            )

        store = self.all_snapshots(uc_id)
        found = next(
            (s for s in store.snapshots if s.snapshot_id == snapshot_id), None
        )

        if found is not None:
            notes = [
                f"This package was captured on {found.captured_at.isoformat()} and is "
                "served from the store exactly as written. It was NOT recomputed - the "
                "counts and the digest are the ones produced that day."
            ]
            if not found.is_from_current_taxonomy:
                notes.append(
                    "THE EVIDENCE CATALOG HAS CHANGED SINCE: this package was produced "
                    f"under fingerprint {found.taxonomy_fingerprint!r} and this build holds "
                    f"{TAXONOMY_FINGERPRINT!r}, so its counts have a different denominator "
                    "and must not be compared directly against a package produced today."
                )
            if not found.package_live:
                notes.append(
                    "THE PACKAGE ITSELF WAS NOT A LIVE READ when captured "
                    f"(package_source={found.package_source!r}). It is a faithful dated "
                    "record of what this platform could resolve that day, not a measurement "
                    "of the estate."
                )
            if not store.live:
                # SERVED FROM THE FALLBACK, AND THAT IS WHY THIS ARM EXISTS RATHER THAN
                # DISCARDING `found`. The tier service records the exact defect that comes
                # of the alternative: an `unavailable` short-circuit that threw away a row
                # the process was holding, so a POST returned the artefact and the immediate
                # GET returned null. An operator is told their snapshot exists AND that it is
                # not durable - two true things, where the old answer was one false one.
                notes.append(
                    "SERVED FROM THIS PROCESS'S IN-MEMORY STORE "
                    f"(source={store.source!r}): either no snapshot table is configured, or "
                    "the durable write failed, or the table could not be read just now. "
                    "This artefact is REAL and NOT DURABLE: invisible to every other "
                    "process and gone on restart, so it is not evidence. Re-capture it once "
                    "the store is reachable."
                )
            return EvidenceSnapshotResponse(
                use_case_id=uc_id,
                snapshot_id=snapshot_id,
                snapshot=found,
                taxonomy_drifted=not found.is_from_current_taxonomy,
                live=store.live,
                source=store.source,
                note=" ".join(notes),
            )

        if store.source == "unavailable":
            return EvidenceSnapshotResponse(
                use_case_id=uc_id,
                snapshot_id=snapshot_id,
                snapshot=None,
                taxonomy_drifted=None,
                live=False,
                source="unavailable",
                note=(
                    "THE SNAPSHOT STORE COULD NOT BE READ, so whether this snapshot exists "
                    "is UNKNOWN. This must NOT be answered as a 404: 'we cannot tell you' "
                    "and 'that does not exist' are different answers, and a 404 on a dated "
                    "evidence artefact reads as the artefact having been deleted."
                ),
            )

        return EvidenceSnapshotResponse(
            use_case_id=uc_id,
            snapshot_id=snapshot_id,
            snapshot=None,
            taxonomy_drifted=None,
            live=store.live,
            source=store.source,
            note=(
                f"The store answered and holds no snapshot {snapshot_id!r} for {uc_id}. A "
                f"MEASURED absence over {len(store.snapshots)} snapshot(s) read for this "
                "use case."
                + (
                    " Read from this process's in-memory store, because no snapshot table "
                    "is configured - so this absence is a fact about this process and not "
                    "about any durable store."
                    if store.source == "memory"
                    else ""
                )
            ),
        )

    # ── the write ───────────────────────────────────────────────────────────

    def capture_snapshot(
        self, use_case_id: str, req: EvidenceSnapshotRequest
    ) -> Optional[EvidenceSnapshotCaptureResponse]:
        """Produce a package NOW and store it with the date. The SERVER stamps everything.

        Returns None (-> 404 at the route) ONLY when the registry answered and does not list
        the id, mirroring `get_evidence`. Raises `ValueError` (-> 400) on a malformed anchor,
        before the store is touched, so a bad id cannot leave a partial row behind.

        FIVE THINGS ARE DELIBERATELY NOT TAKEN FROM THE REQUEST, and the body model refuses
        all five BY NAME:

          * THE DATE. `datetime.utcnow()` at the moment of the write. A caller-supplied date
            on a dated evidence artefact is a caller-supplied audit trail, and the date is
            the entire value of the artefact.
          * THE ACTOR. From `audit_actor` at the route.
          * THE ID. `new_snapshot_id()`. In an append-only store, a caller who could choose
            the id could overwrite an artefact that already exists.
          * THE PACKAGE. Produced here by `get_evidence`, never accepted from a caller. A
            caller-supplied package would be a fabricated dated compliance document, which is
            strictly worse than having none: a false assurance is load-bearing in a reader's
            decision not to verify, where a missing one is merely missing.
          * THE DIGEST and the TAXONOMY FINGERPRINT. Copied off the package and the build.

        A NON-LIVE PACKAGE IS STILL STORED, with `package_live=False` recorded on the row.
        That is honest and useful: a package resolved from a memory fallback is a real
        package, and hiding it would lose the dated record of what was readable that day. An
        EMPTY package is NOT stored - see the refusal below.

        PERSISTING THIS DOES NOT MAKE IT TAMPER-EVIDENT. `integrity_note` on the response
        says so as a value, and `durable` is published separately from `live` so "the write
        reached the store" is not read as "the row cannot be changed".
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            raise ValueError(
                f"{str(use_case_id)!r} is not a use-case anchor ('uc-' + 10 lowercase hex). "
                "No evidence snapshot was captured."
            )

        package = self.get_evidence(
            uc_id, include_live_signals=req.include_live_signals
        )
        if package is None:
            # The registry answered and does not list the id. A real 404 at the route - NOT
            # an empty snapshot, which would be a dated artefact about a use case that does
            # not exist.
            return None

        if package.total_count == 0:
            # REFUSED, AND THIS IS THE ONE REFUSAL ON THIS WRITE. A package with zero items
            # resolved is not a thin package, it is a package that could not be produced -
            # the shape `_load_evidence` returns when the registry itself was unreadable.
            # Storing it would put a row in the dated history whose `gap_count: 0` and
            # `total_count: 0` sit beside real snapshots, so a reader scanning dates would
            # find an entry for that date asserting nothing while looking like an all-clear.
            # A believable empty artefact is worse than a refusal with a reason.
            return EvidenceSnapshotCaptureResponse(
                use_case_id=uc_id,
                snapshot=None,
                durable=False,
                live=False,
                source=package.source,
                note=(
                    "NO SNAPSHOT WAS CAPTURED. The evidence package resolved ZERO items, "
                    "which means it could not be produced rather than that this use case "
                    "has no evidence - the underlying read did not answer. Storing it would "
                    "add a dated row to this use case's history whose zero counts would read "
                    "as an all-clear. Retry once the signals are readable. The package "
                    "reported: " + (package.note or f"source={package.source}")
                ),
            )

        snapshot = EvidenceSnapshot(
            snapshot_id=new_snapshot_id(),
            use_case_id=uc_id,
            # STAMPED BY THE SERVER, never by the caller.
            captured_at=datetime.utcnow(),
            # `audit_actor` resolves to the literal "unknown" when there is no verified
            # principal, and the route only overrides the body's actor with a REAL identity -
            # "unknown" is truthy, so a naive `if actor` would have overwritten a usable
            # dev-auth actor with the placeholder. Recorded rather than refused: a snapshot
            # with no attributable requester is still a dated package, and nobody signs one.
            captured_by=req.actor or "unknown",
            reason=req.reason,
            # THE PACKAGE, SERIALIZED AND NEVER RE-VALIDATED ON READ. `mode="json"` so every
            # enum and datetime is already a primitive in the stored blob - which is half of
            # why an old snapshot survives a taxonomy change: there is no enum left in the
            # row for a future build to reject.
            package=package.model_dump(mode="json"),
            include_live_signals=req.include_live_signals,
            package_live=package.live,
            package_source=package.source,
            content_sha256=package.content_sha256,
            collected_count=package.collected_count,
            collectable_count=package.collectable_count,
            not_collectable_count=package.not_collectable_count,
            total_count=package.total_count,
            gap_count=package.gap_count,
            platform_gap_count=package.platform_gap_count,
            domain_count=len(package.domains),
            # A plain STRING, not the enum, for the same taxonomy-tolerance reason: a stage
            # that is later renamed must not make the row unparseable.
            current_stage=(
                package.current_stage.value
                if package.current_stage is not None
                else None
            ),
            evidence_expected_at_stage=package.evidence_expected_at_stage,
            taxonomy_fingerprint=TAXONOMY_FINGERPRINT,
            taxonomy_item_count=TAXONOMY_ITEM_COUNT,
            taxonomy_domain_count=TAXONOMY_DOMAIN_COUNT,
        )

        table = self._get_snapshot_table()
        stored = False
        if table is not None:
            try:
                table.put_item(Item=self._to_snapshot_item(snapshot))
                stored = True
                self._snapshot_table_ok = True
            except ClientError:
                logger.warning(
                    "use-case evidence snapshot write failed uc=%s", uc_id, exc_info=True
                )
                self._snapshot_table_ok = False
        if not stored:
            self._mem_snapshots[snapshot.snapshot_id] = snapshot

        invalidate(self._snapshot_cache_key(uc_id))

        notes: List[str] = []
        if not stored:
            notes.append(
                "THIS SNAPSHOT WAS NOT PERSISTED. "
                + (
                    "The snapshot table did not accept the write, so the artefact exists in "
                    "this process only: it will be lost on restart, no other process can "
                    "see it, and it is NOT durable evidence. Re-capture it once the store is "
                    "reachable."
                    if self.snapshot_table_name
                    else "No snapshot table is configured, so this process's in-memory store "
                    "is the intended store here. Correct for this process, invisible to "
                    "every other one, and not durable evidence."
                )
            )
        if not package.live:
            notes.append(
                "THE PACKAGE ITSELF WAS NOT A LIVE READ "
                f"(source={package.source!r}), and that is recorded on the row as "
                "`package_live: false`. The snapshot is a faithful dated record of what this "
                "platform could resolve at that moment - it is NOT a measurement of the "
                "estate, and its counts must not be compared against a live package as if "
                "they were."
            )
        if not req.include_live_signals:
            notes.append(
                "CAPTURED WITHOUT `include_live_signals`, so the items behind the five "
                "slow/billable AWS reads report `not-requested` - an UNKNOWN, not a measured "
                "absence. This snapshot therefore UNDERSTATES what had been collected. The "
                "flag is recorded on the row so a later comparison against a snapshot taken "
                "WITH it does not read a different question as a change in the estate."
            )
        notes.append(PERSISTENCE_IS_NOT_TAMPER_EVIDENCE)

        return EvidenceSnapshotCaptureResponse(
            use_case_id=uc_id,
            snapshot=snapshot,
            durable=stored,
            live=stored,
            source="dynamodb" if stored else "memory",
            note=" ".join(notes),
        )


# ─────────────────────────── coverage prose ───────────────────────────


def _coverage_note(
    *,
    stage: Optional[LifecycleStage],
    items: List[EvidenceItem],
    collected: List[EvidenceItem],
    collectable: List[EvidenceItem],
    not_collectable: List[EvidenceItem],
    expected: List[EvidenceItem],
    not_yet: List[EvidenceItem],
    unknown_exp: List[EvidenceItem],
    gaps: List[EvidenceItem],
    platform_gaps: List[EvidenceItem],
) -> str:
    """The story behind `collected_count`. NEVER EMPTY, asserted in the gates.

    A bare zero is the defect: it reads as a measured absence when it is usually an unasked
    question or a denied read. So the note always names which of the four causes produced
    the shortfall - not requested, read failed, nothing in the population, or nothing can
    produce it - and the two gap counts are stated with their own meaning rather than left
    for a reader to infer from the difference between two other numbers.
    """
    parts: List[str] = [
        f"{len(collected)} of {len(items)} item(s) collected from a real read."
    ]

    if not expected:
        where = (
            "this use case has no lifecycle record"
            if stage is None
            else f"it is at {stage.value}"
        )
        parts.append(
            f"NO ITEM IN THIS DOMAIN IS EXPECTED YET because {where}, so a shortfall here "
            "is CORRECT and the gap count is zero by construction rather than by luck."
        )
    else:
        parts.append(
            f"{len(expected)} item(s) are expected at this stage; {len(gaps)} of those are "
            "collectable-but-not-collected (somebody's outstanding work) and "
            f"{len(platform_gaps)} cannot be produced by this platform at all (a platform "
            "gap, which nobody closes by working harder)."
        )
        if not_yet:
            parts.append(
                f"{len(not_yet)} item(s) are not expected until a later stage and are "
                "excluded from both gap counts."
            )
        if unknown_exp:
            parts.append(
                f"{len(unknown_exp)} item(s) have an undetermined expectation (a terminal "
                "stage has no pipeline position), so they are counted in neither."
            )

    by_kind: Dict[EvidenceGapKind, int] = {}
    for item in collectable:
        if item.gap_kind is not None:
            by_kind[item.gap_kind] = by_kind.get(item.gap_kind, 0) + 1
    if by_kind:
        parts.append(
            "Of the collectable item(s): "
            + ", ".join(
                f"{n} {_KIND_PROSE[k]}" for k, n in sorted(by_kind.items(), key=_kind_key)
            )
            + "."
        )
    if not_collectable:
        parts.append(
            f"{len(not_collectable)} item(s) have NO AVA signal at all; each carries the "
            "reason on its own row."
        )
    if not collected:
        parts.append(
            "A COLLECTED COUNT OF ZERO HERE IS NOT A MEASURED ABSENCE OF EVIDENCE - read "
            "the per-item reasons above before treating it as one."
        )
    return " ".join(parts)


_KIND_PROSE: Dict[EvidenceGapKind, str] = {
    EvidenceGapKind.NOT_REQUESTED: (
        "were not read because the request did not ask for the slow or billable signal "
        "(an UNKNOWN, not an absence)"
    ),
    EvidenceGapKind.READ_FAILED: (
        "had a read that was DENIED or errored (an UNKNOWN, emphatically not a zero)"
    ),
    # ADDED 2026-12-02 with `NOT_DECLARED` / `NOT_DURABLE`, for the same reason the REQ-07
    # pair below was added: this table is subscripted directly and both new kinds are
    # COLLECTABLE, so an omission here is a KeyError rendering the summary.
    #
    # BOTH ARE WORDED AGAINST `READ_FAILED` ABOVE ON PURPOSE. All three used to be one kind,
    # and the whole point of splitting them is that a reader of this sentence must come away
    # knowing which of three different things to do: grant or retry, declare, or configure a
    # store. "Not available" for any of them would undo the split.
    EvidenceGapKind.NOT_DECLARED: (
        "were read successfully and the input they need was NEVER DECLARED - nobody answered "
        "the question, so this is an OMISSION and not an assessed 'none apply', and nothing "
        "is broken (declaring the field closes it)"
    ),
    EvidenceGapKind.NOT_DURABLE: (
        "are fully satisfied and their evidence sits in a PROCESS-MEMORY fallback that dies "
        "on restart, so a reviewer cannot go back and re-read it (the read worked; what is "
        "missing is a durable store)"
    ),
    EvidenceGapKind.UNSCORED_DEFAULTS: (
        "rest on fields nobody has changed from their defaults, so there is no assessment "
        "to collect"
    ),
    EvidenceGapKind.PARTIAL_COVERAGE: (
        "were read for only part of their population, so any count is a FLOOR"
    ),
    EvidenceGapKind.NO_POPULATION: (
        "were read successfully and found nothing to collect (a measured empty, which is "
        "not the same as a satisfied control)"
    ),
    EvidenceGapKind.JOIN_NOT_WIRED: (
        "need a join between two readable signals that nobody has built yet (code, not a "
        "product gap - the cheapest class to close)"
    ),
    EvidenceGapKind.NO_SIGNAL: "have no signal at all",
    # ADDED 2026-12-01 with REQ-07, AND THEIR ABSENCE WOULD HAVE BEEN A 500, not a cosmetic
    # gap. The consumer at `:2133` subscripts this table directly (`_KIND_PROSE[k]`) over the
    # kinds of COLLECTABLE items, so a collectable kind with no entry here raises KeyError
    # while rendering the evidence summary. Both of these are collectable - neither is in
    # `NOT_COLLECTABLE_KINDS` - and every use case in the estate is currently untiered, so
    # the first evidence package read would have thrown.
    #
    # `NOT_APPLICABLE` is legitimately NOT in this table, and the difference is worth naming
    # so nobody "fixes" it: it IS in `NOT_COLLECTABLE_KINDS`, so it is counted in the
    # `not_collectable` branch and never reaches `by_kind`. The totality this table needs is
    # over the COLLECTABLE kinds, not over the whole enum. `test_kind_prose_covers_every_
    # collectable_kind` pins that, derived from `NOT_COLLECTABLE_KINDS` rather than listed.
    EvidenceGapKind.NOT_TIERED: (
        "have no risk tier assessed at all - no signed record and no proposal - so the ten "
        "factors still need scoring (and the use case EXISTS, which is why this is not a "
        "measured empty)"
    ),
    EvidenceGapKind.TIER_UNSIGNED: (
        "have their ten factors scored and NOBODY HAS SIGNED the result, so the scores and "
        "the date exist and the approver does not - two thirds of the artefact, which is not "
        "an assignment"
    ),
}


def _kind_key(pair: Tuple[EvidenceGapKind, int]) -> str:
    return pair[0].value


def _clauses(domain: EvidenceDomain) -> Tuple[str, ...]:
    from models.govern_use_case_evidence import DOMAIN_CLAUSES

    return DOMAIN_CLAUSES[domain]


def _definition(domain: EvidenceDomain) -> str:
    from models.govern_use_case_evidence import DOMAIN_DEFINITIONS

    return DOMAIN_DEFINITIONS[domain]
