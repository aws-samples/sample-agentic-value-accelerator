"""Evaluates the approval-gate requirement table against AVA's real signals.

WHAT THIS DOES THAT THE SOURCE PLATFORM DOES NOT
------------------------------------------------
`models/govern_use_case_gates.py` holds the ported table and records, per requirement,
whether an AVA signal exists for it. This module is the half that reads. The behavioural
differences from `_check_use_case_readiness` in
`aml_bedrock_evaluation/api/agents/governance_automation_agent.py` are:

1. **Three verdicts, not a boolean.** A requirement nothing can answer reports
   `unmeasurable`, never `met`. The source's grading is `passed: bool`, and nine of its
   checks had no code path that could return False.
2. **`ready` requires zero unmeasurable.** There, `ready = len(blockers) == 0`; a use case
   whose evidence nobody could read was READY. Here an unknown blocks, because a gate that
   clears over unknowns is the thing this port was asked to stop.
3. **`readiness_pct` is over the MEASURED subset and is null when that subset is empty.**
   The source divides by the full requirement count, so its percentage silently credits
   every assumed pass; and it would publish 0 for "nothing could be measured", which reads
   as total failure rather than total ignorance.
4. **A stage with nothing to attest says so.** Pre-governance, terminal and gate-less
   stages return `requirements_apply=False` with a reason. The source returns
   `{'ready': False, 'blockers': [], 'met': []}` for a stage it has no row for - and a
   consumer reading `met_count == 0, blockers == []` cannot tell that from a clean sweep.

WHICH READS THIS PAYS FOR, AND WHEN
-----------------------------------
Only the signals the CURRENT stage's requirements actually need. A use case at Submitted
costs the Plan read; one at Deployed also costs the incident query; one at Onboarding also
costs the fleet fan-out and the CloudTrail read. That laziness is not an optimisation
detail - it is what makes a portfolio-wide sweep affordable, because on an estate where no
use case sits at Onboarding the fleet is never touched.

The two expensive signals (fleet ~66s cold, audit posture ~15 probes) are additionally
behind `include_live_signals`, defaulting OFF, and report
`unmeasurable: not-requested` until asked for. That is the same trade
`GET /govern/use-case-portfolio?include_build=` already makes, and the same reason: a board
that blocks on the fleet read is a board nobody opens twice. The difference from the
portfolio board is that the not-asked state is reported as an UNKNOWN rather than as a
zero.

WHY IT REUSES `_agent_rows` AND `_agents_by_use_case`'s ORDERING RULE
--------------------------------------------------------------------
`_agent_rows` is imported from `govern_use_case_portfolio_service` rather than copied: it
is the shape-sniffer for a fleet response whose field name has moved before, and two
copies of that is how the board and this surface would come to disagree about how many
agents exist. The per-agent attribution loop IS written out again here, because this module
needs each agent's `has_policy` and `_agents_by_use_case()` discards everything but the
name - but it applies the same `scope_live`-before-`scope_use_case_id` ordering for the
same reason, and `tests/test_govern_use_case_gates.py` asserts the two produce the same
attribution over one fixture so the duplication cannot drift.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
import re
from typing import Any, Dict, List, Optional, Sequence, Tuple

from core.incident_provenance import SEEDED_PREDICATE_NOTE, is_seeded_record
from core.ttl_cache import get_or_load
from core.use_case_scope import AGENT_USE_CASE_TAG, DeclaredGovernance, normalize_uc_id
from core.use_case_declarations import (
    DECLARED_NONE,
    frameworks_without_catalog_controls,
)
from models.govern_use_case_approver import EffectiveApprover, resolve_approver
from models.govern_use_case_artefacts import (
    ARTEFACT_KIND_SPECS_BY_KIND,
    ArtefactKind,
    ArtefactVerdict,
)
from models.govern_use_case_gates import (
    SIGNAL_NONE,
    STAGES_WITHOUT_A_GATE,
    GateRequirementSpec,
    PortfolioReadinessResponse,
    ReadinessBlocker,
    ReadinessBlockerRef,
    RequirementResult,
    RequirementVerdict,
    UnmeasurableKind,
    UseCaseReadinessResponse,
    UseCaseReadinessRow,
    gate_for,
)
from models.govern_use_case_lifecycle import (
    PRE_GOVERNANCE_STAGES,
    TERMINAL_STAGES,
    LifecycleStage,
    band_of,
)
from models.govern_use_case_portfolio import UseCasePortfolioRow

# ONE shape-sniffer for the fleet response, not two. See the module docstring.
from services.govern_use_case_portfolio_service import _agent_rows
from services.use_case_agent_join import resolve_agents_by_use_case

logger = logging.getLogger(__name__)

#: Short, because the inputs are short-lived: the lifecycle store is 30s, the governance
#: map 60s, and a gate verdict that outlives the stage it describes is worse than a
#: re-read. Matches `_TTL_LIFECYCLE`.
_TTL_READINESS = 30

#: THE FLEET JOIN IS CACHED SEPARATELY, AND MUCH LONGER, BECAUSE IT IS THE ONLY EXPENSIVE
#: INPUT AND THE ONLY ONE THAT IS NOT PER-USE-CASE.
#:
#: `resolve_agents_by_use_case` reads the whole fleet and returns `{uc-id: [agents]}` for the
#: entire portfolio. Nothing use-case-specific goes in, so ONE read serves every use case -
#: but it was memoised per READER INSTANCE, and an instance lives for exactly one
#: `get_or_load` loader call. So the ~15-66s fan-out was paid once PER USE CASE, which is
#: what made `include_live_signals` unaffordable enough to be off by default, which in turn
#: left REQ-23 to REQ-26 reporting `not-requested` on 100% of UI traffic.
#:
#: WHY 900 AND NOT A ROUND NUMBER: the background pre-warmer sweeps every
#: GOVERN_PREWARM_INTERVAL seconds, default **150**, and `cache_prewarm` documents that it can
#: only hold rows "whose TTL exceeds the interval". A 30s entry is unholdable by construction -
#: the warmer would re-read continuously and still usually miss. 900 is comfortably above 150,
#: matching the one other long row the warmer already keeps hot.
#:
#: A 15-MINUTE-OLD FLEET COUNT IS ONLY HONEST IF IT SAYS SO. `get_or_load` returns
#: `(value, cached_at)` precisely "so callers can show how stale the data is", and this
#: service was discarding it. `_AgentRead.measured_at` now carries it through to the
#: requirement's observed text. Without that disclosure this constant would be trading
#: honesty for latency, which is the wrong trade in this module.
_TTL_FLEET_JOIN = 900

#: Window for the incident read behind REQ-30. Effectively unwindowed on purpose: an
#: incident that is still OPEN after a year is exactly the one a revalidation gate must
#: see, and the source platform's equivalent (`monitoring.incidents`) carries no window at
#: all. `list_incidents` caps the underlying partition read at 1000 rows and reports
#: truncation, which the evaluator turns into `unmeasurable` rather than a smaller count.
_INCIDENT_WINDOW_DAYS = 3650

#: Page size asked of `list_incidents`. Larger than the cap the service applies to its own
#: DynamoDB read (1000), so the page can never be the binding limit - if the page comes
#: back short of `total`, the partition read truncated and the answer is a floor.
_INCIDENT_PAGE_SIZE = 2000

#: How many blocker chips the portfolio summary returns. The cardinality of the whole set
#: travels beside it (`distinct_blocking_requirements`), because a truncated list with no
#: count invites a reader to treat the top N as all of it.
_TOP_BLOCKERS = 12


# ─────────────────────────── per-requirement outcome ───────────────────────────


@dataclass(frozen=True)
class _Outcome:
    """One requirement's verdict plus the evidence for it.

    `reason` is REQUIRED for anything but `met`, and `kind` is required for
    `unmeasurable`; both are asserted by `_build_result` rather than left to each
    evaluator's discipline.
    """

    verdict: RequirementVerdict
    observed: Optional[str] = None
    reason: Optional[str] = None
    kind: Optional[UnmeasurableKind] = None


def _met(observed: str) -> _Outcome:
    return _Outcome(RequirementVerdict.MET, observed=observed)


def _unmet(observed: str, reason: str) -> _Outcome:
    return _Outcome(RequirementVerdict.UNMET, observed=observed, reason=reason)


def _unmeasurable(
    kind: UnmeasurableKind, reason: str, observed: Optional[str] = None
) -> _Outcome:
    return _Outcome(
        RequirementVerdict.UNMEASURABLE, observed=observed, reason=reason, kind=kind
    )


# ─────────────────────────── signal reads ───────────────────────────


@dataclass
class _PlanRead:
    """The Plan-side registry read: one portfolio response plus the declared governance."""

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
    unmeasured: int = 0
    live: bool = False
    source: str = "not-requested"
    #: Why the read is not usable. None only when `live` is True.
    reason: Optional[str] = None
    kind: Optional[UnmeasurableKind] = None
    #: Wall-clock epoch at which the FLEET was actually read, which is NOT when this request
    #: was served - the join is cached for `_TTL_FLEET_JOIN` and shared across every use
    #: case. None when nothing was read.
    #:
    #: This field is the reason the long TTL is defensible. A cached fleet count presented
    #: without its age is a measurement claiming to be fresher than it is, and "how many
    #: agents does this use case have" is exactly the kind of number an operator would act
    #: on. `get_or_load` has always returned the load time for this purpose; it was being
    #: discarded.
    measured_at: Optional[float] = None


@dataclass
class _IncidentRead:
    """Open incidents, split by attribution and by seeded provenance."""

    #: uc-id -> active, NON-seeded incidents attributed to it.
    active_by_use_case: Dict[str, List[Any]] = field(default_factory=dict)
    #: Active, non-seeded incidents carrying no `scope_use_case_id` at all. These make
    #: every per-use-case zero a FLOOR: one of them could belong to any use case.
    active_unattributed: int = 0
    #: Active incidents the demo seeder wrote. Counted and never graded - a seeded row is
    #: not something that happened to this estate.
    active_seeded: int = 0
    live: bool = False
    truncated: bool = False
    source: str = "not-wired"
    reason: Optional[str] = None
    kind: Optional[UnmeasurableKind] = None


@dataclass
class _TrailRead:
    """The account/region CloudTrail reading behind REQ-26."""

    trails: int = 0
    logging: int = 0
    status_unreadable: int = 0
    names: Tuple[str, ...] = ()
    region: str = ""
    live: bool = False
    source: str = "not-requested"
    reason: Optional[str] = None
    kind: Optional[UnmeasurableKind] = None


def _fleet_age_suffix(read: "_AgentRead") -> str:
    """"; fleet read Ns ago" for an observed string, or "" when the age is unknown.

    THE DISCLOSURE THAT MAKES `_TTL_FLEET_JOIN` DEFENSIBLE. The fleet join is cached for 15
    minutes and shared across every use case, so the agent count a gate reports can be
    materially older than the request that returned it. A cached count rendered without its
    age is a measurement claiming to be fresher than it is - and "how many agents does this
    use case have, and do they carry guardrails" is exactly the kind of number an operator
    acts on.

    Returns "" rather than "unknown age" when `measured_at` is absent, because every caller
    of this is on a `live` path where the field is set; a visible "age unknown" there would
    be reporting a defect in prose instead of failing. `test_a_live_fleet_read_always_carries
    _its_measured_at` is what keeps that assumption honest.
    """
    at = getattr(read, "measured_at", None)
    if not at:
        return ""
    age = max(0, int(time.time() - at))
    return f"; fleet read {age}s ago"


def _tier_approver_for(tier_value: int) -> Optional[str]:
    """The approver a numeric tier requires, read from the tiering module's own table.

    IMPORTED LAZILY AND FAILING TO NONE, matching the evidence service's
    `_tiering_module_available`: that module is owned by a separate workstream, so an import
    error or a rename there must cost this field its tier-side input - which the resolver
    then reports as "the use case has no tier, so there is no seniority floor to apply" -
    rather than taking out the whole readiness response.

    The mapping is NEVER restated here. `effective_controls` resolves the control set for a
    tier, including the cumulative dimensions, and a second copy of the approver column in
    this file is exactly the duplicate the approver module was written to eliminate.
    """
    try:
        from models.govern_use_case_tiering import RiskTier, effective_controls
    except Exception:  # noqa: BLE001 - the module is another workstream's
        logger.warning("tiering module unavailable for approver resolution", exc_info=True)
        return None
    try:
        controls = effective_controls(RiskTier(tier_value))
    except (ValueError, KeyError):
        # A tier the methodology does not define. Not guessed at.
        return None
    return getattr(controls, "approver", None)


@dataclass
class _ApprovalRead:
    """One use case's approval decisions, wrapped for the usual cross-workstream reason."""

    response: Any = None
    live: bool = False
    source: str = "not-wired"
    reason: Optional[str] = None
    kind: Optional[UnmeasurableKind] = None


@dataclass
class _ConditionRead:
    """One use case's approval conditions."""

    response: Any = None
    live: bool = False
    source: str = "not-wired"
    reason: Optional[str] = None
    kind: Optional[UnmeasurableKind] = None


@dataclass
class _ServiceApprovalRead:
    """One use case's service-approval state, for REQ-22.

    Wrapped for the reason `_TierRead` states: the service-approval model belongs to another
    workstream, so a rename there must cost THIS requirement a stated unmeasurable rather
    than an AttributeError that takes out all thirty-one verdicts. Every field is read with
    `getattr` at the use site for the same reason.
    """

    response: Any = None
    live: bool = False
    source: str = "not-wired"
    reason: Optional[str] = None
    kind: Optional[UnmeasurableKind] = None


@dataclass
class _BusinessCaseRead:
    """The business cases ATTRIBUTED to one use case, for REQ-05.

    A LIST, not a single record, because nothing stops two business cases naming the same
    use case and the store has no uniqueness constraint. Collapsing to "the" business case
    would silently pick one and hide the other, so the count travels and the evaluator says
    how many it found.

    `matched is None` means the store could not be read AT ALL, which must grade
    unmeasurable; an empty list means the store answered and holds nothing for this use
    case, which is a MEASURED absence and grades unmet. Those are different facts and the
    whole module is shaped against conflating them.
    """

    matched: Optional[list] = None
    live: bool = False
    source: str = "not-wired"
    reason: Optional[str] = None
    kind: Optional[UnmeasurableKind] = None


@dataclass
class _ArtefactRead:
    """One use case's FOUR artefact signals, off ONE store read.

    ALL FOUR TOGETHER, NEVER ONE PER REQUIREMENT, and the artefact service's own docstring
    is the reason: four `artefact_signal` calls are four cache lookups inside a TTL window
    and four Queries across one, so the four verdicts could STRADDLE A WRITE and disagree
    with each other on the same screen. `get_artefacts` takes one snapshot and derives all
    four from it.

    Wrapped rather than held directly, for the reason `_TierRead` states: the artefact model
    belongs to another workstream, so a rename there must cost these four requirements an
    honest `unmeasurable` rather than an AttributeError that takes out all thirty-one.
    """

    response: Any = None
    live: bool = False
    source: str = "not-wired"
    reason: Optional[str] = None
    kind: Optional[UnmeasurableKind] = None


@dataclass
class _BuildRead:
    """One use case's Build posture. Wrapped for the reason `_TierRead` states: the
    posture model belongs to another workstream, and a rename there must cost two
    requirements an honest unmeasurable rather than an AttributeError across all 31."""

    posture: Any = None
    live: bool = False
    source: str = "not-wired"
    reason: Optional[str] = None
    kind: Optional[UnmeasurableKind] = None


@dataclass
class _EvalRead:
    """One use case's evaluation evidence, from the evaluations workstream's own store.

    A THIN WRAPPER RATHER THAN THE STORE'S OBJECT DIRECTLY, for the reason the evidence
    service states about `_TierRead`: that object is owned by another workstream, and a
    rename there must cost these three requirements an honest `unmeasurable` rather than an
    AttributeError that takes out all thirty-one. `evidence` is read with `getattr` at the
    use site for the same reason.
    """

    #: The store's `UseCaseEvalEvidence`, or None when it could not be read at all.
    evidence: Any = None
    live: bool = False
    source: str = "not-wired"
    #: Why there is no evidence, when there is none. Published into the verdict's reason.
    reason: Optional[str] = None


@dataclass
class _TierRead:
    """The whole tier store, read ONCE per request, for the effective-approver resolution.

    ONE SNAPSHOT RATHER THAN A CALL PER USE CASE, because this service sweeps the board:
    `all_tier_records()` returns every record in a single read, where `get_tier(uc_id)`
    would be N reads AND would additionally COMPUTE a tier per use case - which this
    surface deliberately does not want (see `_tier_side_approver`).

    EVERY FIELD IS READ WITH `getattr` AT THE USE SITE, matching the evidence service's
    `_TierRead`: the tiering module is owned by a separate workstream, so a rename there
    must cost this surface a stated null on ONE field, never an AttributeError that takes
    out all thirty-one verdicts.
    """

    #: use_case_id -> the recorded tier record. Empty when nothing is recorded anywhere.
    records: Dict[str, Any] = field(default_factory=dict)
    live: bool = False
    source: str = "not-wired"
    #: Why the read produced nothing, when it did. Published into the approver's `reason`.
    reason: Optional[str] = None
    #: use_case_id -> the UNSIGNED proposal, for REQ-07. A SEPARATE DICT, never merged into
    #: `records`: a proposal is not an evidence artifact, and the only reliable guard against
    #: one being read as a signature is that they never share a container.
    #:
    #: ADDED 2026-12-01 with REQ-07's rewiring. `proposals_live` is tracked separately from
    #: `live` because the two partitions are two Queries - the record store answering tells
    #: you nothing about the proposal store, and reading an unreadable proposal store as "no
    #: proposal exists" would report an untiered use case as merely unsigned, or worse.
    proposals: Dict[str, Any] = field(default_factory=dict)
    proposals_live: bool = False
    #: WHY the proposal read produced nothing, when it did. Four distinct states that a
    #: boolean `proposals_live` cannot carry, and the distinction is for whoever has to fix
    #: it: `not-supported` means the wired tiering service has no `all_proposals` at all (a
    #: version skew - deploy the matching backend), `unavailable` means the Query failed (a
    #: retry or an IAM grant), `unrecognised` means it answered in an unexpected shape, and
    #: `dynamodb` / `memory` are the two successful reads. Reported rather than collapsed,
    #: because "nobody has proposed a tier" is a believable wrong answer for all three
    #: failures and sends the reader looking at the wrong thing.
    proposals_source: str = "not-supported"
    #: use_case_id -> the per-tier security-requirements attestation, for REQ-09. A THIRD
    #: separate dict, same reasoning as the proposals one: three artefacts that must never
    #: share a container, because only one of them is a tier and only one of them is an
    #: identification of controls.
    #:
    #: `attestations_source` is tracked separately for the same reason `proposals_source` is -
    #: three partitions are three Queries, and one answering says nothing about the others.
    attestations: Dict[str, Any] = field(default_factory=dict)
    attestations_live: bool = False
    attestations_source: str = "not-supported"


@dataclass(frozen=True)
class _EvidencePackageRead:
    """ONE use case's compliance-evidence package, for REQ-18.

    A THIN WRAPPER, for the reason `_EvalRead` and `_TierRead` both state: the package object
    belongs to the compliance workstream, so a rename there must cost REQ-18 an honest
    `unmeasurable` rather than an AttributeError that takes out all thirty-one verdicts.
    Every field on it is read with `getattr` at the use site.

    `live` IS ABOUT WHETHER THIS GATE COULD ASK, NOT ABOUT THE PACKAGE'S VERDICT. The
    package carries its own three-valued `package_verdict` plus a blocker list, and an
    `indeterminate` package is a perfectly successful READ - so `live=True` with an
    indeterminate verdict is the normal case, not a contradiction. `live=False` means the
    service was absent or raised, which is the only state where this module has nothing at
    all to publish.
    """

    package: Any = None
    live: bool = False
    source: str = "not-wired"
    #: Why there is no package, when there is none. Published into the verdict's reason.
    reason: Optional[str] = None


@dataclass(frozen=True)
class _RevalidationRead:
    """ONE use case's revalidation ANCHOR - when it was last confirmed fit, and by which
    stage entry.

    WHY THIS IS NOT `_TierRead`. That read is the whole tier STORE in one snapshot, and the
    anchor is not in the store at all: it is computed per use case from the LIFECYCLE
    HISTORY by `revalidation_anchor`, which the tiering service already owns and publishes
    on `get_tier(uc_id).revalidation`. So this is the one accessor that deliberately pays
    `get_tier` per use case rather than reusing `all_tier_records()` - and it is affordable
    precisely because REQ-28 sits on ONE transition, so a portfolio sweep pays it only for
    use cases actually being considered for Revalidated.

    REUSED RATHER THAN RECOMPUTED, which is the point. `revalidation_anchor`'s two-limb
    rule (most recent entry into Revalidated, else the FIRST entry into Deployed) and its
    unreadable-history handling are already written and reviewed over there. A second
    implementation here would be a second place for the Deployed-twice edge case to be got
    wrong, and the two could disagree about the same use case on two surfaces.

    EVERY FIELD IS READ WITH `getattr` AT THE USE SITE, matching `_TierRead`: the tiering
    module belongs to another workstream, so a rename there must cost REQ-28 a stated
    `unmeasurable` rather than an AttributeError that takes out all thirty-one verdicts.
    """

    #: The last confirmation of fitness. `Any`, not `datetime`, because it crosses a
    #: workstream boundary and is normalised at the use site by `_as_utc`.
    anchored_at: Any = None
    #: Which stage entry anchored the clock ('Revalidated' or 'Deployed'). Published so the
    #: date in the verdict is auditable rather than asserted.
    anchor_stage: Optional[str] = None
    live: bool = False
    source: str = "not-wired"
    #: Why there is no anchor, when there is none. Published into the verdict's reason.
    note: Optional[str] = None


class _Signals:
    """Lazily loads each signal AT MOST ONCE per request, whatever asks for it.

    Memoised per instance, and an instance lives for exactly one `get_or_load` loader call.
    That is what lets a portfolio-wide sweep over ten use cases pay for the fleet read once
    (or never, if no use case's stage needs it) while each use case is evaluated
    independently.
    """

    def __init__(self, svc: "GovernUseCaseGateService", include_live_signals: bool) -> None:
        self._svc = svc
        self._include_live = include_live_signals
        self._plan: Optional[_PlanRead] = None
        self._agents: Optional[_AgentRead] = None
        self._incidents: Optional[_IncidentRead] = None
        self._trails: Optional[_TrailRead] = None
        self._tiers: Optional[_TierRead] = None
        #: Keyed by use case, unlike the other signals: `runs_for_use_case` is already a
        #: per-use-case query, so there is no portfolio-wide read to amortise. Memoised so
        #: the three Evaluated requirements on one use case pay for one call, not three.
        self._evals: Dict[str, "_EvalRead"] = {}
        #: Per use case, memoised, so two requirements on one use case ask once.
        self._build: Dict[str, "_BuildRead"] = {}
        self._approvals: Dict[str, "_ApprovalRead"] = {}
        self._conditions: Dict[str, "_ConditionRead"] = {}
        #: Per use case, memoised so the FOUR artefact requirements on one use case pay for
        #: one store read. Memoisation is load-bearing here rather than an optimisation: it
        #: is what guarantees the four verdicts come off one snapshot and cannot disagree.
        self._artefacts: Dict[str, "_ArtefactRead"] = {}
        #: Per use case - the FILTERED result, which is cheap.
        self._business_cases: Dict[str, "_BusinessCaseRead"] = {}
        #: Per use case. The accessor pays a Query plus up to 25 bounded S3 report reads,
        #: so one requirement asking twice would pay it twice.
        self._svc_approval: Dict[str, "_ServiceApprovalRead"] = {}
        #: The STORE-WIDE scan behind them, memoised once for the whole request. See
        #: `_all_business_cases` for why this is not keyed by use case.
        self._all_bc: Optional[tuple] = None
        #: Per use case. REQ-28 only, and the one accessor that pays `get_tier(uc_id)`
        #: rather than reusing the `all_tier_records()` snapshot - see `_RevalidationRead`
        #: for why the anchor cannot come from the store.
        self._revalidation: Dict[str, "_RevalidationRead"] = {}
        #: Per use case. REQ-18 only. Memoised like the rest, and keyed by use case AND
        #: declared-framework scope: the package's denominator is the frameworks passed in,
        #: so two calls with different scopes are genuinely different reads and must not
        #: share a cache entry.
        self._evidence_pkg: Dict[tuple, "_EvidencePackageRead"] = {}

    # ── Plan ────────────────────────────────────────────────────────────────

    def plan(self) -> _PlanRead:
        if self._plan is None:
            self._plan = self._load_plan()
        return self._plan

    def _load_plan(self) -> _PlanRead:
        """The portfolio board, reused as this module's population.

        `include_build=False` deliberately: the board's agent counts are not read here at
        all (this module does its own per-agent pass for `has_policy`), so asking the board
        for them would pay the fleet fan-out twice.
        """
        portfolio = self._svc.portfolio
        try:
            board = portfolio.get_portfolio(include_build=False)
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("portfolio read failed for gate readiness", exc_info=True)
            return _PlanRead(
                live=False,
                source="unavailable",
                note=(
                    "The use-case portfolio could not be read, so no gate could be "
                    "evaluated. Nothing below is a statement about any use case's "
                    "readiness."
                ),
            )
        declared: Dict[str, DeclaredGovernance] = {}
        try:
            gov_map, _gov_live, _gov_note = portfolio.resolver.governance_map()
            declared = dict(gov_map)
        except Exception:  # noqa: BLE001
            logger.warning("governance map read failed for gate readiness", exc_info=True)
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
            return _AgentRead(
                live=False,
                source="not-requested",
                kind=UnmeasurableKind.NOT_REQUESTED,
                reason=(
                    "The AWS fleet was not read for this request, so which agents belong "
                    "to this use case - and whether any of them carries a guardrail - is "
                    "unknown. The fleet read is ~66s cold, so it is off by default; pass "
                    "include_live_signals=true to measure it. This is NOT a measured "
                    "absence of guardrails."
                ),
            )
        if self._svc.fleet is None:
            return _AgentRead(
                live=False,
                source="not-wired",
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "No fleet service is wired into this gate service, so no agent can be "
                    "attributed to a use case and the guardrail state is unknown."
                ),
            )
        # DELEGATED, 2026-11-25, AND IT FIXES A DEFECT RATHER THAN TIDYING ONE.
        #
        # The loop this replaces read `agent.get("scope_use_case_id")`. MEASURED against
        # live us-east-1 on 2026-11-25: that key is ABSENT from the fleet rows entirely -
        # the rows carry `use_case_id` - so the expression was STATICALLY None across all
        # 55 agents and `by_use_case` could only ever be empty. The consequence was not a
        # crash but a silent wrong answer: REQ-23 is one of the requirements that has been
        # WIRED all along, and it has been reporting an empty population (no agent, so no
        # guardrail) for every use case with full confidence.
        #
        # `resolve_agents_by_use_case` reads `scope_use_case_id` OR `use_case_id`, so it
        # works against either spelling, and it is the same body
        # `govern_use_case_portfolio_service._agents_by_use_case` and the per-use-case
        # build posture now use. Three independent restatements of this loop existed and
        # exactly one of the three had the right key - which is the argument for one body
        # rather than three, made concrete.
        #
        # `scope_live` is still read BEFORE the id inside that function: an agent whose tag
        # read was denied has a null id too, so testing the id first files "we could not
        # look" under "carries no tag".
        #
        # IT OWNS THE FETCH AND THE SHAPE CHECK TOO - the `_fetch_all_agents()` call and
        # the `_agent_rows` guard that used to stand here are GONE rather than kept above
        # it. Keeping them would have made this method read the fleet TWICE, at ~38-66s
        # cold each, which is a far worse defect than the one being fixed and would have
        # been invisible in any test with a cached or faked fleet.
        # CACHED ACROSS USE CASES, not just memoised within one request.
        #
        # The join is portfolio-wide - nothing use-case-specific is passed in - so one read
        # serves every use case. Before this, `self._agents` memoised it per READER INSTANCE
        # and an instance lives for exactly one `get_or_load` loader call, so the ~15-66s
        # fan-out was paid once PER USE CASE. That cost is the whole reason
        # `include_live_signals` is off by default, and the reason REQ-23 to REQ-26 report
        # `not-requested` on effectively all UI traffic.
        #
        # Keyed on `_scope` (the prioritization table), NOT a bare global: two gate services
        # pointed at two registries must not serve each other's fleet joins. Same hazard
        # `_scope` itself documents.
        #
        # `should_cache` refuses to store a dead read, so one transient fleet failure cannot
        # pin the whole portfolio to "unknown" for 15 minutes. The value is still returned to
        # this caller, which keeps the failure visible without making it sticky.
        join, fleet_measured_at = get_or_load(
            f"govern:ucgates:fleetjoin:{self._svc._scope}",
            _TTL_FLEET_JOIN,
            lambda: resolve_agents_by_use_case(self._svc.fleet),
            should_cache=lambda j: bool(getattr(j, "live", False)),
        )
        if not join.live:
            source = join.coverage.source if join.coverage else "unavailable"
            # The gate's own wording per failure mode, because each needs a different
            # response and this surface's reader is asking specifically about guardrails.
            reasons = {
                "unavailable": (
                    "The fleet could not be read, so the guardrail state of this use "
                    "case's agents is unknown rather than absent."
                ),
                "unparsed": (
                    "The fleet answered in a shape this build does not recognise, so no "
                    "agent could be attributed. This usually means a fleet response field "
                    "was renamed."
                ),
                "not-wired": (
                    "No fleet service is wired into this gate service, so no agent can be "
                    "attributed to a use case and the guardrail state is unknown."
                ),
            }
            return _AgentRead(
                live=False,
                source=source,
                kind=UnmeasurableKind.READ_FAILED,
                reason=reasons.get(source)
                or (join.coverage.note if join.coverage else None)
                or "The fleet could not be read, so this use case's agents are unknown.",
            )
        # `reason` IS DELIBERATELY LEFT UNSET ON THIS PATH. The field is documented on
        # `_AgentRead` as "Why the read is not usable. None only when `live` is True", and
        # `_eval_guardrails` only consults it inside its `if not read.live` branch. Putting
        # the coverage note here would carry useful prose in a field whose NAME means
        # failure, and the next consumer to test `if read.reason:` as a liveness proxy
        # would then report a fully-read untagged estate as a failed read - the exact
        # field-meaning drift this module's three-state discipline exists to prevent.
        #
        # The information is not lost: `measured` / `unmeasured` are carried, and
        # `_eval_guardrails`' NO_POPULATION branch already states the attribution gap. It
        # does not yet state the measured DENOMINATOR ("55 agents read, 0 attributed"),
        # which would be worth adding - but that is gate wording and belongs to whoever
        # owns the gate table, not to this loader.
        return _AgentRead(
            by_use_case=join.by_use_case,
            measured=join.measured,
            unmeasured=join.unmeasured,
            live=True,
            # Carried so the gate can state HOW OLD the fleet reading is. On a cache hit
            # this is the ORIGINAL load time, not now - which is the entire point.
            measured_at=fleet_measured_at,
            source=f"aws-resource-tag:{AGENT_USE_CASE_TAG}",
        )

    # ── incidents ───────────────────────────────────────────────────────────

    def incidents(self) -> _IncidentRead:
        if self._incidents is None:
            self._incidents = self._load_incidents()
        return self._incidents

    def _load_incidents(self) -> _IncidentRead:
        if self._svc.operations is None:
            return _IncidentRead(
                live=False,
                source="not-wired",
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "No operations service is wired into this gate service, so whether "
                    "this use case has an active incident is unknown, not zero."
                ),
            )
        try:
            resp = self._svc.operations.list_incidents(
                days=_INCIDENT_WINDOW_DAYS, limit=_INCIDENT_PAGE_SIZE, page=1
            )
        except Exception:  # noqa: BLE001
            logger.warning("incident read failed for gate readiness", exc_info=True)
            return _IncidentRead(
                live=False,
                source="unavailable",
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "The incident store could not be read, so whether this use case has "
                    "an active incident is unknown, not zero."
                ),
            )
        if not getattr(resp, "live", False):
            return _IncidentRead(
                live=False,
                source=str(getattr(resp, "source", "unavailable")),
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "The incident store did not answer from its table "
                    f"(source={getattr(resp, 'source', 'unknown')!r}), so an empty result "
                    "is the absence of a measurement rather than the absence of incidents."
                ),
            )

        page = list(getattr(resp, "incidents", None) or [])
        total = int(getattr(resp, "total", len(page)) or 0)
        truncated = len(page) < total

        active_by_uc: Dict[str, List[Any]] = {}
        unattributed = seeded = 0
        for inc in page:
            status = getattr(getattr(inc, "status", None), "value", getattr(inc, "status", None))
            if str(status) == "resolved":
                continue
            if is_seeded_record(inc):
                seeded += 1
                continue
            uc_id = normalize_uc_id(getattr(inc, "scope_use_case_id", None))
            if uc_id is None:
                # Sparse by contract: `_scope_attrs` omits the attribute entirely rather
                # than writing a null, so an unattributed incident could belong to ANY use
                # case. That is what makes a per-use-case zero a floor.
                unattributed += 1
                continue
            active_by_uc.setdefault(uc_id, []).append(inc)
        return _IncidentRead(
            active_by_use_case=active_by_uc,
            active_unattributed=unattributed,
            active_seeded=seeded,
            live=True,
            truncated=truncated,
            source=str(getattr(resp, "source", "dynamodb")),
        )

    # ── CloudTrail ──────────────────────────────────────────────────────────

    def trails(self) -> _TrailRead:
        if self._trails is None:
            self._trails = self._load_trails()
        return self._trails

    def _load_trails(self) -> _TrailRead:
        """The trail census behind REQ-26.

        READS THE RAW PROBE, NOT `get_posture()`, and that is deliberate rather than
        convenient. `get_posture()` folds this probe into control `NR-09`, "CloudTrail log
        file validation" - a STRICTER claim than "logging enabled", since it requires
        `LogFileValidationEnabled` and a delivered digest file on every trail. Publishing
        NR-09's status under REQ-26's name would answer a different question than the one
        asked, which is the substitution this whole port exists to remove. `_measure()` is
        the only accessor that returns the probe's own data, and it is itself cached with
        `should_cache=lambda m: m.live`.
        """
        if not self._include_live:
            return _TrailRead(
                live=False,
                source="not-requested",
                kind=UnmeasurableKind.NOT_REQUESTED,
                reason=(
                    "The account posture read was not requested, so whether CloudTrail is "
                    "logging is unknown. It runs ~15 AWS probes, so it is off by default; "
                    "pass include_live_signals=true to measure it."
                ),
            )
        if self._svc.posture is None:
            return _TrailRead(
                live=False,
                source="not-wired",
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "No audit-posture service is wired into this gate service, so "
                    "CloudTrail's state is unknown. It is NOT assumed on - the source "
                    "platform's `# Always on` comment is exactly the assumption this "
                    "requirement was rewritten to remove."
                ),
            )
        try:
            measurement = self._svc.posture._measure()
            probe = measurement.probe("cloudtrail")
        except Exception:  # noqa: BLE001
            logger.warning("audit posture read failed for gate readiness", exc_info=True)
            return _TrailRead(
                live=False,
                source="unavailable",
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "The account posture read failed, so whether CloudTrail is logging is "
                    "unknown."
                ),
            )
        region = str(getattr(measurement, "govern_region", "") or "")
        if not getattr(probe, "ok", False):
            return _TrailRead(
                region=region,
                live=False,
                source="unavailable",
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "cloudtrail:DescribeTrails/GetTrailStatus did not answer "
                    f"({getattr(probe, 'why', 'call failed')}), so whether CloudTrail is "
                    "logging is unknown, not false."
                ),
            )
        data = dict(getattr(probe, "data", None) or {})
        return _TrailRead(
            trails=int(data.get("trails") or 0),
            logging=int(data.get("logging") or 0),
            status_unreadable=int(data.get("status_unreadable") or 0),
            names=tuple(str(n) for n in (data.get("names") or []) if n),
            region=region,
            live=True,
            source="cloudtrail:describe-trails+get-trail-status",
        )

    # ── risk tiers (for the effective approver, not for any verdict) ─────────

    def approvals(self, uc_id: str) -> "_ApprovalRead":
        cached = self._approvals.get(uc_id)
        if cached is not None:
            return cached
        read = self._load_approvals(uc_id)
        self._approvals[uc_id] = read
        return read

    def _load_approvals(self, uc_id: str) -> "_ApprovalRead":
        svc = self._svc.approvals
        if svc is None:
            return _ApprovalRead(
                kind=UnmeasurableKind.NO_SIGNAL,
                reason=(
                    "No approval service is wired into this gate engine, so decisions "
                    "recorded against this use case could not be read."
                ),
            )
        try:
            resp = svc.get_approvals(uc_id)
        except Exception:  # noqa: BLE001
            logger.warning("approval read failed for gate readiness", exc_info=True)
            return _ApprovalRead(
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "The approval store could not be read, so whether a decision was "
                    "recorded is UNKNOWN rather than no."
                ),
            )
        live = bool(getattr(resp, "live", False))
        return _ApprovalRead(
            response=resp,
            live=live,
            source=str(getattr(resp, "source", "unknown")),
            kind=None if live else UnmeasurableKind.READ_FAILED,
            reason=None if live else getattr(resp, "note", None),
        )

    def conditions(self, uc_id: str) -> "_ConditionRead":
        cached = self._conditions.get(uc_id)
        if cached is not None:
            return cached
        read = self._load_conditions(uc_id)
        self._conditions[uc_id] = read
        return read

    def _load_conditions(self, uc_id: str) -> "_ConditionRead":
        svc = self._svc.conditions
        if svc is None:
            return _ConditionRead(
                kind=UnmeasurableKind.NO_SIGNAL,
                reason=(
                    "No conditions service is wired into this gate engine, so the "
                    "conditions on this use case could not be read."
                ),
            )
        try:
            resp = svc.get_conditions(uc_id)
        except Exception:  # noqa: BLE001
            logger.warning("conditions read failed for gate readiness", exc_info=True)
            return _ConditionRead(
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "The conditions store could not be read, so whether conditions exist "
                    "is UNKNOWN rather than no."
                ),
            )
        live = bool(getattr(resp, "live", False))
        return _ConditionRead(
            response=resp,
            live=live,
            source=str(getattr(resp, "source", "unknown")),
            kind=None if live else UnmeasurableKind.READ_FAILED,
            reason=None if live else getattr(resp, "note", None),
        )

    def service_approval(self, uc_id: str) -> "_ServiceApprovalRead":
        cached = self._svc_approval.get(uc_id)
        if cached is not None:
            return cached
        read = self._load_service_approval(uc_id)
        self._svc_approval[uc_id] = read
        return read

    def _load_service_approval(self, uc_id: str) -> "_ServiceApprovalRead":
        svc = self._svc.service_approval
        if svc is None:
            return _ServiceApprovalRead(
                kind=UnmeasurableKind.NO_SIGNAL,
                reason=(
                    "No service-approval service is wired into this gate engine, so "
                    "whether a service approval is attributed to this use case could not "
                    "be read."
                ),
            )
        try:
            resp = svc.service_approval_state(uc_id)
        except Exception:  # noqa: BLE001
            logger.warning("service approval read failed for gate readiness", exc_info=True)
            return _ServiceApprovalRead(
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "The service-approval store could not be read, so whether an approval "
                    "was granted is UNKNOWN rather than no."
                ),
            )
        # `live` is NOT consulted here to decide measurability, unlike the other joins. This
        # accessor is contracted to return a response in EVERY state and to carry its own
        # three-valued `verdict`, whose `unknown` arm already covers a failed read, a
        # truncated read, a malformed anchor and an unparseable report. Gating on `live`
        # first would collapse those six distinct reasons into one, and the evaluator would
        # lose the response's own `note` explaining which happened.
        return _ServiceApprovalRead(
            response=resp,
            live=bool(getattr(resp, "live", False)),
            source=str(getattr(resp, "source", "unknown")),
        )

    def business_cases(self, uc_id: str) -> "_BusinessCaseRead":
        cached = self._business_cases.get(uc_id)
        if cached is not None:
            return cached
        read = self._load_business_cases(uc_id)
        self._business_cases[uc_id] = read
        return read

    def _all_business_cases(self, svc):
        """The WHOLE business-case store, scanned at most ONCE per request.

        STORE-WIDE RATHER THAN PER USE CASE, and that distinction is the entire reason this
        method exists. `svc.list()` is a full table scan - no reader uses a
        `scope-use-case-index`, because the GSI that would serve one is provisioned on a
        differently-named table that the backend never reads. A memo keyed by use case
        therefore scans the whole store once per USE CASE: ten full scans to grade a ten-row
        portfolio board, which is the shape that makes a board read time out.

        FOUND BY MUTATION, NOT BY DESIGN. The per-use-case memo was written first and its
        mutation SURVIVED - with one requirement consuming one use case's read, removing the
        memo changes nothing observable, so the test could not fail. Chasing that survivor is
        what surfaced the real inefficiency. The lesson is the one CLAUDE.md states about
        unfailable gates, in its less obvious direction: a mutation that cannot be killed is
        sometimes telling you the CODE is wrong, not the test.

        Returns `(records, failed)`. `failed` is carried separately from an empty list on
        purpose - "the scan returned nothing" and "the scan did not happen" must never
        collapse, because that collapse turns an outage into a governance finding.
        """
        if self._all_bc is None:
            try:
                self._all_bc = (list(svc.list() or []), False)
            except Exception:  # noqa: BLE001
                logger.warning("business case read failed for gate readiness", exc_info=True)
                self._all_bc = ([], True)
        return self._all_bc

    def _load_business_cases(self, uc_id: str) -> "_BusinessCaseRead":
        svc = self._svc.business_cases
        if svc is None:
            return _BusinessCaseRead(
                kind=UnmeasurableKind.NO_SIGNAL,
                reason=(
                    "No business-case service is wired into this gate engine, so whether a "
                    "business case is attributed to this use case could not be read."
                ),
            )
        records, failed = self._all_business_cases(svc)
        if failed:
            return _BusinessCaseRead(
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "The business-case store could not be read, so whether a business case "
                    "is attributed to this use case is UNKNOWN rather than no."
                ),
            )
        matched = [
            bc for bc in records
            if normalize_uc_id(getattr(bc, "scope_use_case_id", None) or "") == uc_id
        ]
        return _BusinessCaseRead(
            matched=matched,
            live=True,
            source="dynamodb",
        )

    def artefacts(self, uc_id: str) -> "_ArtefactRead":
        cached = self._artefacts.get(uc_id)
        if cached is not None:
            return cached
        read = self._load_artefacts(uc_id)
        self._artefacts[uc_id] = read
        return read

    def _load_artefacts(self, uc_id: str) -> "_ArtefactRead":
        svc = self._svc.artefacts
        if svc is None:
            return _ArtefactRead(
                kind=UnmeasurableKind.NO_SIGNAL,
                reason=(
                    "No artefact service is wired into this gate engine, so the governance "
                    "artefacts recorded against this use case could not be read."
                ),
            )
        try:
            resp = svc.get_artefacts(uc_id)
        except Exception:  # noqa: BLE001
            logger.warning("artefact read failed for gate readiness", exc_info=True)
            return _ArtefactRead(
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "The artefact store could not be read, so whether these artefacts have "
                    "been recorded is UNKNOWN rather than no. Reporting them absent here "
                    "would manufacture four control findings out of one outage."
                ),
            )
        live = bool(getattr(resp, "live", False))
        return _ArtefactRead(
            response=resp,
            live=live,
            source=str(getattr(resp, "source", "unknown")),
            kind=None if live else UnmeasurableKind.READ_FAILED,
            reason=None if live else getattr(resp, "note", None),
        )

    def build_posture(self, uc_id: str) -> "_BuildRead":
        cached = self._build.get(uc_id)
        if cached is not None:
            return cached
        read = self._load_build_posture(uc_id)
        self._build[uc_id] = read
        return read

    def _load_build_posture(self, uc_id: str) -> "_BuildRead":
        # GATED ON THE FLAG BEFORE THE SERVICE IS CONSULTED: the read behind this is the
        # fleet fan-out, ~38-66s cold and two AWS calls per agent, and REQ-23 already sets
        # the precedent that a minute-long scan is opt-in. A not-requested answer is an
        # UNKNOWN, never an empty agent list.
        if not self._include_live:
            return _BuildRead(
                source="not-requested",
                kind=UnmeasurableKind.NOT_REQUESTED,
                reason=(
                    "The AWS fleet was not read for this request, so the execution roles "
                    "and log-delivery configuration behind this use case are unknown. The "
                    "read is ~38-66s cold, so it is off by default; pass "
                    "include_live_signals=true to pay for it."
                ),
            )
        svc = self._svc.build_posture
        if svc is None:
            return _BuildRead(
                source="not-wired",
                kind=UnmeasurableKind.NO_SIGNAL,
                reason=(
                    "No Build posture service is wired into this gate engine, so the roles "
                    "and monitoring behind this use case could not be read."
                ),
            )
        try:
            posture = svc.get_build_posture(uc_id, include_live_signals=True)
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("build posture read failed for gate readiness", exc_info=True)
            return _BuildRead(
                source="unavailable",
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "The Build posture could not be read, so the roles and monitoring "
                    "behind this use case are UNKNOWN rather than absent."
                ),
            )
        if posture is None:
            return _BuildRead(
                source="invalid-id",
                kind=UnmeasurableKind.READ_FAILED,
                reason=(
                    "The Build posture service did not recognise this use-case id, so "
                    "nothing was looked up."
                ),
            )
        live = bool(getattr(posture, "live", False))
        return _BuildRead(
            posture=posture,
            live=live,
            source=str(getattr(posture, "source", "unknown")),
            kind=None if live else UnmeasurableKind.READ_FAILED,
            reason=None if live else getattr(posture, "note", None),
        )

    def evidence_package(
        self, uc_id: str, in_scope_frameworks: Optional[List[str]]
    ) -> _EvidencePackageRead:
        """ONE use case's evidence package, for the declared framework scope.

        KEYED BY SCOPE AS WELL AS USE CASE. The package's denominator IS
        `in_scope_frameworks`, so the same use case asked with two different scopes is two
        different questions - caching on the id alone would serve the first answer to the
        second question, which is the shape of bug that makes two surfaces disagree.
        """
        key = (uc_id, tuple(in_scope_frameworks) if in_scope_frameworks else None)
        cached = self._evidence_pkg.get(key)
        if cached is not None:
            return cached
        read = self._load_evidence_package(uc_id, in_scope_frameworks)
        self._evidence_pkg[key] = read
        return read

    def _load_evidence_package(
        self, uc_id: str, in_scope_frameworks: Optional[List[str]]
    ) -> _EvidencePackageRead:
        """`use_case_evidence(uc_id, in_scope_frameworks=...)`, defensively.

        THE STORE'S OWN CONTRACT SAYS IT NEVER RAISES AND NEVER RETURNS None, with three
        read verdicts and three package verdicts "exactly so there is nothing a caller has
        to represent with an exception". This still wraps it, for the reason every other
        accessor here does: the guarantee belongs to another workstream's current code, and
        a gate engine that trusts a cross-workstream promise absolutely is one refactor away
        from a 500 on a readiness report that is otherwise answerable.
        """
        svc = self._svc.compliance_evidence
        if svc is None:
            return _EvidencePackageRead(
                source="not-wired",
                reason=(
                    "No compliance-evidence store is wired into this gate engine, so the "
                    "evidence package for this use case could not be read. This is not "
                    "'the package is incomplete'."
                ),
            )
        try:
            package = svc.use_case_evidence(
                uc_id, in_scope_frameworks=in_scope_frameworks
            )
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("evidence package read failed for gate readiness", exc_info=True)
            return _EvidencePackageRead(
                source="unavailable",
                reason=(
                    "The compliance-evidence store could not be read, so whether this use "
                    "case's evidence package is complete is UNKNOWN. This is not a measured "
                    "shortfall."
                ),
            )
        if package is None:
            return _EvidencePackageRead(
                source="unavailable",
                reason=(
                    "The compliance-evidence store returned no package at all, which its "
                    "own contract says cannot happen - so its shape has moved and REQ-18 "
                    "cannot be graded from it."
                ),
            )
        return _EvidencePackageRead(package=package, live=True, source="compliance-evidence")

    def revalidation(self, uc_id: str) -> _RevalidationRead:
        """ONE use case's revalidation anchor. At most one `get_tier` call per use case.

        Memoised like the rest, though REQ-28 is currently its only caller: the memo is
        what keeps a second requirement on the same transition from paying the read twice,
        and it also guarantees two verdicts could not come off two different snapshots.
        """
        cached = self._revalidation.get(uc_id)
        if cached is not None:
            return cached
        read = self._load_revalidation(uc_id)
        self._revalidation[uc_id] = read
        return read

    def _load_revalidation(self, uc_id: str) -> _RevalidationRead:
        """`get_tier(uc_id).revalidation`, defensively.

        EVERY FAILURE IS THE SAME UNKNOWN AND NONE OF THEM IS A ZERO. An absent tiering
        service, a raising read, a missing `revalidation` block and an unreadable lifecycle
        history all produce `live=False` with a stated note - never `anchored_at=None` with
        `live=True`, which a caller could misread as "this use case has no anchor" when the
        truth is "we could not look".
        """
        svc = self._svc.tiering
        if svc is None:
            return _RevalidationRead(
                source="not-wired",
                note=(
                    "No tiering service is wired into this gate engine, so when this use "
                    "case was last confirmed fit could not be read. This is not 'never "
                    "confirmed'."
                ),
            )
        try:
            response = svc.get_tier(uc_id)
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("tier read failed for revalidation anchor", exc_info=True)
            return _RevalidationRead(
                source="unavailable",
                note=(
                    "The tier record for this use case could not be read, so the date it "
                    "was last confirmed fit is UNKNOWN and no revalidation window can be "
                    "established."
                ),
            )
        block = getattr(response, "revalidation", None)
        if block is None:
            return _RevalidationRead(
                source="unavailable",
                note=(
                    "The tier response carried no revalidation block, so no anchor date "
                    "could be read. The tiering module's shape has moved."
                ),
            )
        anchored_at = getattr(block, "anchored_at", None)
        if anchored_at is None:
            # A READABLE ABSENCE, and it is NOT the same as a failed read - so `live` is
            # True and the caller decides what an absent anchor means for its requirement.
            # `RevalidationDue` documents this state as "never been deployed or the history
            # is unread", and its own `reason` distinguishes the two, so it is forwarded
            # verbatim rather than re-described here.
            return _RevalidationRead(
                live=True,
                source="tiering",
                anchor_stage=getattr(block, "anchor_stage", None),
                note=getattr(block, "reason", None),
            )
        return _RevalidationRead(
            anchored_at=anchored_at,
            anchor_stage=getattr(block, "anchor_stage", None),
            live=True,
            source="tiering",
            note=getattr(block, "reason", None),
        )

    def evaluations(self, uc_id: str) -> _EvalRead:
        """Evaluation runs attributed to ONE use case. At most one store call per use case.

        `runs_for_use_case` RAISES on a malformed id by contract, which is deliberate on the
        store's side - a typo must not degrade into a confident "never evaluated" - so that
        is caught here and reported as unknown rather than allowed to 500 a readiness
        report that is otherwise answerable.
        """
        cached = self._evals.get(uc_id)
        if cached is not None:
            return cached
        read = self._load_evaluations(uc_id)
        self._evals[uc_id] = read
        return read

    def _load_evaluations(self, uc_id: str) -> _EvalRead:
        svc = self._svc.evaluations
        if svc is None:
            return _EvalRead(
                source="not-wired",
                reason=(
                    "No evaluation store is wired into this gate engine, so runs attributed "
                    "to this use case could not be read. This is not 'no runs exist'."
                ),
            )
        try:
            evidence = svc.runs_for_use_case(uc_id)
        except ValueError as exc:
            # The store refuses a malformed anchor on purpose. Surface it as unknown.
            return _EvalRead(
                source="invalid-id",
                reason=(
                    f"The evaluation store refused this use-case id ({exc}), so no run was "
                    "looked up. Reported as unknown rather than as an absence of runs."
                ),
            )
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("evaluation read failed for gate readiness", exc_info=True)
            return _EvalRead(
                source="unavailable",
                reason=(
                    "The evaluation store could not be read, so whether this use case has "
                    "been evaluated is UNKNOWN. This is not a measured absence of runs."
                ),
            )
        if not getattr(evidence, "live", False):
            return _EvalRead(
                evidence=evidence,
                live=False,
                source=str(getattr(evidence, "source", "unavailable")),
                reason=(
                    getattr(evidence, "reason", None)
                    or "The evaluation store did not answer, so no verdict can be given."
                ),
            )
        return _EvalRead(
            evidence=evidence,
            live=True,
            source=str(getattr(evidence, "source", "unknown")),
        )

    def tiers(self) -> _TierRead:
        if self._tiers is None:
            self._tiers = self._load_tiers()
        return self._tiers

    def _load_tiers(self) -> _TierRead:
        """The tier store, once. Not gated on `include_live_signals`.

        NOT GATED, deliberately, unlike the fleet and posture reads: the tiering service
        caches itself and reads one DynamoDB table, so it costs no AWS fan-out and nothing
        billable - the same reasoning the evidence service states for its own tier read.
        Gating it would make the effective approver disappear from the cheap board sweep,
        which is the surface that most needs it.
        """
        svc = self._svc.tiering
        if svc is None:
            return _TierRead(
                source="not-wired",
                reason=(
                    "No tiering service is wired into this gate engine, so the use case's "
                    "risk tier could not be read and the stage's approver is the only one "
                    "available."
                ),
            )
        try:
            snapshot = svc.all_tier_records()
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("tier store read failed for gate readiness", exc_info=True)
            return _TierRead(
                source="unavailable",
                reason=(
                    "The risk-tier store could not be read, so whether this use case's "
                    "tier requires a more senior approver than the stage is UNKNOWN. This "
                    "is not 'no tier is recorded'."
                ),
            )
        records = getattr(snapshot, "records", None)
        if not isinstance(records, dict):
            # A shape this surface does not recognise is an UNKNOWN, never an empty store.
            # `{}` here would publish every use case as untiered - a confident wrong answer
            # about a risk assessment, which is the exact shape this repo's wrong-region
            # reads produce.
            return _TierRead(
                source="unrecognised",
                reason=(
                    "The risk-tier store answered in a shape this surface does not "
                    "recognise, so no tier could be read. Reported as unknown rather than "
                    "as an empty store."
                ),
            )
        # THE PROPOSAL PARTITION, READ SEPARATELY AND FAILING SEPARATELY. Wrapped in its own
        # try/except rather than sharing the one above, because a proposal-store failure must
        # not downgrade a perfectly good record read: REQ-07 consults the record FIRST, so a
        # use case with a signed tier stays `met` even when the proposal store is unreadable.
        # Collapsing the two would make a signed tier unmeasurable because of a store that
        # has no bearing on it.
        proposals: Dict[str, Any] = {}
        proposals_live = False
        proposals_source = "not-supported"
        if hasattr(svc, "all_proposals"):
            proposals_source = "unavailable"
            try:
                prop_snapshot = svc.all_proposals()
                raw = getattr(prop_snapshot, "proposals", None)
                if isinstance(raw, dict):
                    proposals = dict(raw)
                    proposals_live = bool(getattr(prop_snapshot, "live", False))
                    proposals_source = str(getattr(prop_snapshot, "source", "unknown"))
                else:
                    # Same rule as `records` above: an unexpected shape is an UNKNOWN, never
                    # an empty store. `{}` here would report every use case as never
                    # proposed, which is the confident-wrong-answer shape.
                    proposals_source = "unrecognised"
            except Exception:  # noqa: BLE001 - any failure is the same unknown
                logger.warning(
                    "tier PROPOSAL store read failed for gate readiness", exc_info=True
                )
        # THE SECURITY-REQUIREMENTS ATTESTATION STORE, for REQ-09. Its own try/except for the
        # third time and the same reason: three partitions are three Queries, and an
        # attestation-store failure must not downgrade a tier verdict that does not depend
        # on it. REQ-09 depends on BOTH (it asks whether requirements were identified at the
        # use case's CURRENT tier), which is why they are read together here and kept apart
        # in the result.
        attestations: Dict[str, Any] = {}
        attestations_live = False
        attestations_source = "not-supported"
        if hasattr(svc, "all_security_requirements"):
            attestations_source = "unavailable"
            try:
                att_snapshot = svc.all_security_requirements()
                raw_att = getattr(att_snapshot, "attestations", None)
                if isinstance(raw_att, dict):
                    attestations = dict(raw_att)
                    attestations_live = bool(getattr(att_snapshot, "live", False))
                    attestations_source = str(getattr(att_snapshot, "source", "unknown"))
                else:
                    attestations_source = "unrecognised"
            except Exception:  # noqa: BLE001 - any failure is the same unknown
                logger.warning(
                    "security-requirements store read failed for gate readiness",
                    exc_info=True,
                )
        return _TierRead(
            records=dict(records),
            live=bool(getattr(snapshot, "live", False)),
            source=str(getattr(snapshot, "source", "unknown")),
            proposals=proposals,
            proposals_live=proposals_live,
            proposals_source=proposals_source,
            attestations=attestations,
            attestations_live=attestations_live,
            attestations_source=attestations_source,
        )


# ─────────────────────────── the service ───────────────────────────


@dataclass(frozen=True)
class _Ctx:
    """Everything one requirement evaluator may read. Frozen so an evaluator cannot
    accumulate state that leaks into the next requirement's verdict."""

    use_case_id: str
    row: Optional[UseCasePortfolioRow]
    declared: Optional[DeclaredGovernance]
    signals: _Signals


class GovernUseCaseGateService:
    """Reads AVA's signals and grades the ported requirement table against them."""

    def __init__(
        self,
        portfolio_service,
        fleet_service=None,
        operations_service=None,
        posture_service=None,
        tiering_service=None,
        evaluations_service=None,
        build_posture_service=None,
        approvals_service=None,
        conditions_service=None,
        artefact_service=None,
        business_case_service=None,
        service_approval_service=None,
        compliance_evidence_service=None,
    ) -> None:
        self.portfolio = portfolio_service
        # All three are OPTIONAL and tolerated as None, each degrading to a stated
        # `unmeasurable` rather than to a verdict. That is not defensive padding: the fleet
        # import is heavy and its read is ~66s cold, the posture read fans out over ~15
        # probes, and a readiness report that cannot be built at all because one of them
        # failed to import would be a worse outcome than one that says which signal is
        # missing.
        self.fleet = fleet_service
        self.operations = operations_service
        self.posture = posture_service
        # Optional on the same terms, and it costs the EFFECTIVE APPROVER rather than any
        # verdict: with no tiering service the response still carries the stage's approver,
        # and `effective_approver` is null with a reason instead of silently reporting the
        # stage's answer as the reconciled one.
        self.tiering = tiering_service
        # Optional on the same terms as the rest, and it costs the three EVALUATED-stage
        # verdicts rather than any other: without it REQ-13/14/16 report unmeasurable with a
        # stated reason instead of the service failing to construct.
        self.evaluations = evaluations_service
        # Optional on the same terms, costing REQ-24 and REQ-25 their verdicts and
        # nothing else. Both additionally gate on `include_live_signals` below.
        self.build_posture = build_posture_service
        # Both optional, each costing exactly its own two requirements.
        self.approvals = approvals_service
        self.conditions = conditions_service
        # Optional on the same terms, costing the FOUR artefact requirements
        # (REQ-10/11/12/27) their verdicts and nothing else. Note what absence costs here:
        # without it the whole Threat Modeled stage reverts to three unmeasurables, which is
        # a stage with nothing to act on - so this is the one optional service whose absence
        # is visible as a hole in the pipeline rather than as one missing row.
        self.artefacts = artefact_service
        # Optional on the same terms, costing REQ-05 its verdict and nothing else. Taken
        # from the same builder the portfolio service uses so there is ONE decision about
        # which table holds business cases.
        self.business_cases = business_case_service
        # Optional on the same terms, costing REQ-22 its verdict and nothing else.
        self.service_approval = service_approval_service
        # Optional on the same terms, costing REQ-18 its verdict and nothing else. The
        # evidence store's per-use-case read (`use_case_evidence`) was built AS REQ-18's
        # entry point - its own docstring says so - and this is the dependency that reaches
        # it. Absent, REQ-18 reports `unmeasurable` with a stated reason rather than
        # reporting an incomplete package nobody measured.
        self.compliance_evidence = compliance_evidence_service

    # ── cache scoping ───────────────────────────────────────────────────────

    @property
    def _scope(self) -> str:
        """The store this service's population comes from, for the cache key.

        Keyed on the PRIORITIZATION TABLE rather than left as a bare global, matching
        `GovernUseCaseLifecycleService._cache_key`. Two gate services pointed at two
        registries must not serve each other's verdicts - the same hazard
        `_measure_cache_key` in the posture service spells out: a measurement taken
        against one account's inventory served as another's.
        """
        resolver = getattr(self.portfolio, "resolver", None)
        return str(getattr(resolver, "table_name", None) or "no-registry")

    # ── public reads ────────────────────────────────────────────────────────

    def get_readiness(
        self, use_case_id: str, include_live_signals: bool = False
    ) -> Optional[UseCaseReadinessResponse]:
        """One use case's gate readiness, or None when the registry has no such id.

        None (-> 404 at the route) ONLY when the registry answered and does not list the
        id, mirroring `GovernUseCasePortfolioService.get_detail`. An unreadable registry
        returns a response with `live=False` instead, because "we cannot tell you" and
        "that use case does not exist" are different answers and a 404 is the wrong one for
        the first.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return None
        key = f"govern:ucgates:one:{self._scope}:{uc_id}:{int(bool(include_live_signals))}"
        result, _cached_at = get_or_load(
            key,
            _TTL_READINESS,
            lambda: self._load_readiness(uc_id, include_live_signals),
            # A sentinel None (id not in the registry) is NOT cacheable either: `r.live`
            # on None would raise, so the guard tests for the model first. A 404 that
            # outlives the creation of the use case is a 404 nobody can clear.
            should_cache=lambda r: isinstance(r, UseCaseReadinessResponse) and r.live,
        )
        return result

    def get_portfolio_readiness(
        self, include_live_signals: bool = False
    ) -> PortfolioReadinessResponse:
        """The whole portfolio's readiness, shaped for a header strip."""
        key = f"govern:ucgates:all:{self._scope}:{int(bool(include_live_signals))}"
        result, _cached_at = get_or_load(
            key,
            _TTL_READINESS,
            lambda: self._load_portfolio_readiness(include_live_signals),
            should_cache=lambda r: r.live,
        )
        return result

    # ── per-use-case ────────────────────────────────────────────────────────

    def _load_readiness(
        self, uc_id: str, include_live_signals: bool
    ) -> Optional[UseCaseReadinessResponse]:
        signals = _Signals(self, include_live_signals)
        plan = signals.plan()
        row = plan.rows.get(uc_id)
        if row is None:
            if plan.live:
                return None  # the registry answered and does not have it: a real 404
            return UseCaseReadinessResponse(
                use_case_id=uc_id,
                requirements_apply=False,
                not_applicable_reason=(
                    "The use-case registry could not be read, so this use case's stage - "
                    "and therefore which gate applies to it - is unknown. This is NOT "
                    "'no requirements apply'; nothing was evaluated. "
                    + (plan.note or "")
                ).strip(),
                ready=False,
                readiness_basis=(
                    "No requirement was evaluated, so there is no denominator to state."
                ),
                live=False,
                source=plan.source,
                note=plan.note,
            )
        return self._evaluate(uc_id, row, plan, signals)

    def _evaluate(
        self,
        uc_id: str,
        row: UseCasePortfolioRow,
        plan: _PlanRead,
        signals: _Signals,
    ) -> UseCaseReadinessResponse:
        stage = row.stage
        declared = plan.declared.get(uc_id)
        base = {
            "use_case_id": uc_id,
            "name": row.name,
            "current_stage": stage,
            "band": band_of(stage) if stage is not None else None,
            "source": plan.source,
        }

        not_applicable = self._not_applicable_reason(stage)
        if not_applicable is not None:
            return UseCaseReadinessResponse(
                **base,
                requirements_apply=False,
                not_applicable_reason=not_applicable,
                ready=False,
                readiness_basis=(
                    "No requirement applies at this stage, so there is no denominator to "
                    "state. This is NOT a zero out of zero."
                ),
                live=plan.live,
                note=plan.note,
            )

        gate = gate_for(stage)
        assert gate is not None  # _not_applicable_reason covers every gate-less stage
        ctx = _Ctx(use_case_id=uc_id, row=row, declared=declared, signals=signals)
        results = [self._grade(spec, ctx) for spec in gate.requirements]

        met = [r for r in results if r.verdict is RequirementVerdict.MET]
        unmet = [r for r in results if r.verdict is RequirementVerdict.UNMET]
        unknown = [r for r in results if r.verdict is RequirementVerdict.UNMEASURABLE]
        # The partition is the property, not a coincidence of the three filters above.
        assert len(met) + len(unmet) + len(unknown) == len(results)

        denominator = len(met) + len(unmet)
        pct = round(len(met) / denominator * 100, 1) if denominator else None
        basis = self._readiness_basis(len(met), len(unmet), len(unknown), len(results))

        blockers = [
            ReadinessBlocker(
                requirement_id=r.id,
                requirement=r.name,
                verdict=r.verdict,
                reason=r.reason,
            )
            for r in results
            if r.verdict is not RequirementVerdict.MET
        ]

        # `live` is about the READS, not about the verdicts. A deliberate not-asked signal
        # keeps live=True (and is therefore cacheable - the answer will not change until
        # the caller asks differently); a FAILED read sets it False so `should_cache` will
        # not pin the failure for a TTL window. PARTIAL_COVERAGE stays live, matching the
        # board, where `complete=False` travels under `live=True`.
        read_failed = any(r.unmeasurable_kind is UnmeasurableKind.READ_FAILED for r in results)
        return UseCaseReadinessResponse(
            **base,
            next_stage=gate.next_stage,
            approver=gate.approver,
            effective_approver=self._effective_approver(uc_id, gate.approver, signals),
            auto_advance=gate.auto_advance,
            requirements_apply=True,
            ready=bool(results) and not unmet and not unknown,
            requirements=results,
            met_count=len(met),
            unmet_count=len(unmet),
            unmeasurable_count=len(unknown),
            total_requirements=len(results),
            readiness_pct=pct,
            readiness_denominator=denominator,
            readiness_basis=basis,
            blockers=blockers,
            live=plan.live and not read_failed,
            note=plan.note,
        )

    def _effective_approver(
        self, uc_id: str, stage_approver: Optional[str], signals: _Signals
    ) -> Optional[EffectiveApprover]:
        """Reconcile the gate's approver with the one the RECORDED tier requires.

        THE COMPUTED TIER IS DELIBERATELY NOT USED HERE, and that is the whole judgement
        call in this method. `UseCaseTierResponse` carries both a recorded and a computed
        tier, and the computed one is available for every use case - but it is arithmetic
        over the registry's factor scores, and `_eval_risk_tier` already establishes that
        every use case in this estate carries DEFAULT scores (the scoring model computes
        3x3=9 for an untouched form). Escalating a sign-off requirement off a default form
        would manufacture a committee obligation nobody agreed to, from data nobody entered
        - a strictly worse failure than reporting the stage's approver and saying no tier is
        recorded. So an untiered use case gets the stage's answer WITH a stated reason, and
        the resolver's own `advisory` flag is left to cover the narrower case below: a
        record that exists but carries no approver.

        Returns None ONLY when the tier store was unreadable, which is a different answer
        from "no tier is recorded" and must not be collapsed into it.
        """
        read = signals.tiers()
        if read.reason is not None:
            # Unreadable / unwired / unrecognised: say nothing about seniority at all.
            return None

        record = read.records.get(uc_id)
        tier_value: Optional[int] = None
        tier_approver: Optional[str] = None
        tier_is_signed = False
        if record is not None:
            raw_tier = getattr(record, "tier", None)
            if raw_tier is not None:
                try:
                    tier_value = int(raw_tier)
                except (TypeError, ValueError):
                    tier_value = None
            if tier_value is not None:
                tier_approver = _tier_approver_for(tier_value)
            # SIGNED means a named approver put their name to the record. A PROVISIONAL
            # record (unscored factors) still counts as signed, and that is defensible
            # rather than sloppy: an unscored factor can only RAISE the tier, so the
            # approver a floor tier implies is a lower bound on the real requirement.
            tier_is_signed = bool((getattr(record, "approver", None) or "").strip())

        return resolve_approver(
            stage_approver,
            tier_approver,
            tier=tier_value,
            tier_is_signed=tier_is_signed,
        )

    @staticmethod
    def _not_applicable_reason(stage: Optional[LifecycleStage]) -> Optional[str]:
        """Why no requirement applies, or None when a gate does apply.

        FOUR distinct reasons, each named. An empty requirement list with no reason reads
        as "all requirements met", which is the single most dangerous shape here - and it
        is exactly what the source platform returns for a stage it has no row for.
        """
        if stage is None:
            return (
                "This use case has never entered the governed lifecycle, so there is no "
                "stage to compute a gate from and nothing has been attested. Reported as "
                "no requirements rather than as zero met: entering the lifecycle is a "
                "decision somebody records, and defaulting it to the first stage would "
                "claim a decision nobody made."
            )
        if stage in PRE_GOVERNANCE_STAGES:
            return (
                f"{stage.value} is a PRE-GOVERNANCE stage: an idea being shaped, where no "
                "governance artefact is expected yet and nothing has been attested. The "
                "requirement gates begin at the band boundary, which is promotion into "
                "Submitted. An empty requirement list here means 'nothing to attest', not "
                "'everything satisfied'."
            )
        if stage in TERMINAL_STAGES:
            return (
                f"{stage.value} is a TERMINAL stage and has no outgoing transition, so "
                "there is no next stage whose entry requirements could apply. A "
                "decommissioned use case is not restarted; a new one is raised."
            )
        gateless = STAGES_WITHOUT_A_GATE.get(stage)
        if gateless is not None:
            return gateless
        return None

    @staticmethod
    def _readiness_basis(met: int, unmet: int, unknown: int, total: int) -> str:
        """The sentence that makes `readiness_pct` interpretable.

        Stated on the wire rather than left to a renderer, because the number's denominator
        is NOT the requirement count and a reader who assumes it is will compute a
        different, more flattering figure from the same counts.
        """
        denominator = met + unmet
        if denominator == 0:
            return (
                f"readiness_pct is null: none of the {total} requirement(s) at this stage "
                "could be measured, so there is no denominator. Null rather than 0 - a 0% "
                "here would read as total failure when it means total ignorance."
            )
        head = (
            f"readiness_pct = {met} met / {denominator} measured "
            f"({met} met + {unmet} unmet) of {total} requirement(s) at this stage."
        )
        if unknown:
            return (
                f"{head} The {unknown} unmeasurable requirement(s) are EXCLUDED from the "
                "denominator rather than counted as unmet, so this percentage describes "
                "only the part of the gate AVA can see - and `ready` is false regardless, "
                "because a gate cannot clear over unknowns."
            )
        return f"{head} Every requirement at this stage was measurable."

    # ── grading ─────────────────────────────────────────────────────────────

    def _grade(self, spec: GateRequirementSpec, ctx: _Ctx) -> RequirementResult:
        """Grade one requirement. Short-circuits anything with no AVA signal."""
        if spec.signal is SIGNAL_NONE or spec.signal == SIGNAL_NONE:
            # The reason is a PROPERTY OF THE TABLE, written once beside the requirement,
            # so it cannot drift between the declaration and the verdict.
            outcome = _unmeasurable(
                UnmeasurableKind.NO_SIGNAL,
                spec.unmeasurable_reason
                or (
                    "No AVA signal answers this requirement, and no reason was recorded "
                    "for that - which is itself a defect in the table."
                ),
            )
            return self._build_result(spec, outcome)

        evaluator = _EVALUATORS.get(spec.source_check)
        if evaluator is None:
            # A wired signal with no evaluator is a WIRING defect, not a measurement, and
            # it reports as unknown rather than as a pass. `tests/` asserts the two sets
            # agree, so this arm should be unreachable in a healthy tree.
            outcome = _unmeasurable(
                UnmeasurableKind.READ_FAILED,
                f"{spec.id} declares the signal {spec.signal!r} but this build has no "
                f"evaluator for {spec.source_check!r}, so nothing was read.",
            )
            return self._build_result(spec, outcome)
        return self._build_result(spec, evaluator(spec, ctx))

    @staticmethod
    def _build_result(spec: GateRequirementSpec, outcome: _Outcome) -> RequirementResult:
        """Assemble the wire row, enforcing the two invariants every evaluator must meet."""
        if outcome.verdict is not RequirementVerdict.MET:
            assert outcome.reason, f"{spec.id}: a non-met verdict must carry a reason"
        if outcome.verdict is RequirementVerdict.UNMEASURABLE:
            assert outcome.kind is not None, f"{spec.id}: unmeasurable must carry a kind"
        else:
            assert outcome.kind is None, f"{spec.id}: only unmeasurable carries a kind"
        return RequirementResult(
            id=spec.id,
            name=spec.name,
            verdict=outcome.verdict,
            source_check=spec.source_check,
            signal=spec.signal,
            threshold=spec.threshold,
            observed=outcome.observed,
            reason=outcome.reason,
            unmeasurable_kind=outcome.kind,
            narrowed_from=spec.narrowed_from,
            source_defect=spec.source_defect,
        )

    # ── portfolio sweep ─────────────────────────────────────────────────────

    def _load_portfolio_readiness(
        self, include_live_signals: bool
    ) -> PortfolioReadinessResponse:
        signals = _Signals(self, include_live_signals)
        plan = signals.plan()
        if not plan.live and not plan.rows:
            return PortfolioReadinessResponse(
                live=False,
                source=plan.source,
                note=(
                    "The use-case portfolio could not be read, so no readiness was "
                    "computed. Every count here is zero because nothing was measured, "
                    "NOT because nothing is blocked. "
                    + (plan.note or "")
                ).strip(),
            )

        rows: List[UseCaseReadinessRow] = []
        blockers: List[ReadinessBlockerRef] = []
        ready = blocked = not_applicable = ungoverned = 0
        blocked_unmeasurable_only = 0
        any_read_failed = False

        for uc_id, board_row in sorted(plan.rows.items()):
            report = self._evaluate(uc_id, board_row, plan, signals)
            any_read_failed = any_read_failed or not report.live
            rows.append(
                UseCaseReadinessRow(
                    use_case_id=uc_id,
                    name=report.name,
                    current_stage=report.current_stage,
                    next_stage=report.next_stage,
                    requirements_apply=report.requirements_apply,
                    ready=report.ready,
                    blocker_count=len(report.blockers),
                    unmeasurable_count=report.unmeasurable_count,
                    readiness_pct=report.readiness_pct,
                )
            )
            if not report.requirements_apply:
                # The two gate-less states are counted SEPARATELY, because "parked in
                # Ideation" and "never governed at all" are different facts and the source
                # platform's two-bucket summary would have called both of them blocked.
                if report.current_stage is None:
                    ungoverned += 1
                else:
                    not_applicable += 1
            elif report.ready:
                ready += 1
            else:
                blocked += 1
                # THE FIFTH BUCKET, ADDED 2026-11-30. `blocked` alone merges "somebody has
                # work to do" with "this platform cannot currently produce the evidence",
                # and the aggregate is the number read first. Derived from the row's own
                # verdicts rather than from `blockers`, so it cannot disagree with the
                # partition asserted on every report (`met + unmet + unmeasurable == total`).
                if report.unmeasurable_count > 0 and not any(
                    r.verdict is RequirementVerdict.UNMET for r in report.requirements
                ):
                    blocked_unmeasurable_only += 1
            for blocker in report.blockers:
                blockers.append(
                    ReadinessBlockerRef(
                        use_case_id=uc_id,
                        use_case_name=report.name,
                        requirement_id=blocker.requirement_id,
                        requirement=blocker.requirement,
                        verdict=blocker.verdict,
                    )
                )

        total = len(rows)
        # THE ACCOUNTING IDENTITY. Every use case lands in exactly one bucket, so none can
        # be dropped from the strip by failing to classify it.
        assert ready + blocked + not_applicable + ungoverned == total

        # UNMET BEFORE UNMEASURABLE in the chip order: a requirement somebody can clear is
        # more actionable than one nobody can read, and the chips are a work queue. Then by
        # requirement id so the list is stable between calls rather than varying with the
        # scan order of a dict.
        blockers.sort(
            key=lambda b: (
                0 if b.verdict is RequirementVerdict.UNMET else 1,
                b.requirement_id,
                b.use_case_id,
            )
        )
        distinct = len({b.requirement_id for b in blockers})

        notes: List[str] = []
        if plan.note:
            notes.append(plan.note)
        if not plan.live:
            notes.append(
                "The portfolio read was not fully live, so this strip may be missing rows "
                "entirely - it is not a complete census of what can advance."
            )
        if ungoverned:
            notes.append(
                f"{ungoverned} of {total} use case(s) have no lifecycle record, so no gate "
                "applies to them. They are counted separately from `blocked`: nothing is "
                "blocking them, nobody has started them."
            )
        if not_applicable:
            notes.append(
                f"{not_applicable} use case(s) are at a stage with nothing to attest "
                "(pre-governance, terminal, or Revalidated, which cycles rather than "
                "advancing). Also not blocked."
            )
        if len(blockers) > _TOP_BLOCKERS:
            notes.append(
                f"{len(blockers)} blocker(s) across {distinct} distinct requirement(s); "
                f"the top {_TOP_BLOCKERS} are returned. `distinct_blocking_requirements` "
                "is the full cardinality - do not read the returned list as the whole set."
            )
        unknown_chips = sum(
            1 for b in blockers if b.verdict is RequirementVerdict.UNMEASURABLE
        )
        if unknown_chips:
            notes.append(
                f"{unknown_chips} of {len(blockers)} blocker(s) are UNMEASURABLE rather "
                "than unmet - evidence this platform cannot produce, not work somebody has "
                "left undone. Each carries its verdict, and a reader must not render them "
                "as failures. In the platform this gate table was ported from, every one "
                "of them would have been reported as MET."
            )

        return PortfolioReadinessResponse(
            rows=sorted(
                rows,
                # Ready first, then the closest to ready, matching the source's
                # `check_all_pipeline` ordering. A null percentage sorts LAST rather than
                # as 0: "nothing measurable" is not "0% done", and putting it at the top of
                # a work queue would send someone to a use case they cannot progress.
                key=lambda r: (
                    0 if r.ready else 1,
                    -(r.readiness_pct if r.readiness_pct is not None else -1),
                    r.use_case_id,
                ),
            ),
            total_use_cases=total,
            ready_count=ready,
            blocked_count=blocked,
            blocked_by_unmeasurable_only_count=blocked_unmeasurable_only,
            not_applicable_count=not_applicable,
            ungoverned_count=ungoverned,
            top_blockers=blockers[:_TOP_BLOCKERS],
            distinct_blocking_requirements=distinct,
            live=plan.live and not any_read_failed,
            source=plan.source,
            note=" ".join(n for n in notes if n).strip() or None,
        )


# ─────────────────────────── the evaluators ───────────────────────────
#
# Keyed by the SOURCE's own `field`/`check` token, so a reader can line each one up against
# the row it replaces in `ADVANCE_REQUIREMENTS`. Only the requirements with a real AVA
# signal have one; everything else short-circuits in `_grade` with the reason recorded on
# the table beside the requirement.
#
# THIS SAID "the six requirements" UNTIL 2026-11-30, WHEN THE COUNT WAS 25. A bare number in
# a comment is a measurement with an expiry date and no alarm on it, and this one sat three
# lines above an `_EVALUATORS` dict a reader could have counted. The count is deliberately
# NOT restated here now - `test_the_evaluator_set_is_exactly_the_wired_requirement_set`
# pins it by value against the gate table, in one place, where moving it is a visible diff.


def _eval_name(spec: GateRequirementSpec, ctx: _Ctx) -> _Outcome:
    """REQ-01. (a) WIRED to the registry record's own `name`."""
    plan = ctx.signals.plan()
    if not plan.live or ctx.declared is None:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            "The use-case registry did not answer, so whether this record carries a name "
            "is unknown.",
        )
    name = (ctx.declared.name or "").strip()
    if name:
        return _met(f"the registry record carries the name {name!r}")
    return _unmet(
        "the registry record carries no name",
        "The registered use case has no name. Set one on the use-case record in Plan.",
    )


def _eval_owner(spec: GateRequirementSpec, ctx: _Ctx) -> _Outcome:
    """REQ-02. (a) WIRED to `business_owner` / `technical_owner`.

    EITHER satisfies it, because the source asked only for "an owner". Both are reported
    so a reader can see which one is named: HKMA Principle A.2 wants the BUSINESS owner
    accountable, and Annex C(a) is explicit that a technology function "may not always be
    the accountable owner" - so a use case named only by its technical owner clears this
    requirement as the source defined it while still being worth looking at.
    """
    plan = ctx.signals.plan()
    if not plan.live or ctx.declared is None:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            "The use-case registry did not answer, so whether an owner is assigned is "
            "unknown, not absent.",
        )
    business = (ctx.declared.business_owner or "").strip()
    technical = (ctx.declared.technical_owner or "").strip()
    if business and technical:
        return _met(f"business owner {business!r}, technical owner {technical!r}")
    if business:
        return _met(f"business owner {business!r}; no technical owner declared")
    if technical:
        return _met(
            f"technical owner {technical!r}; NO BUSINESS OWNER declared, which is the "
            "accountable role HKMA Principle A.2 asks for"
        )
    return _unmet(
        "neither a business nor a technical owner is declared",
        "No owner is assigned to this use case. Declare a business owner on the use-case "
        "record in Plan; a technical owner alone also clears this gate but is not the "
        "accountable role.",
    )


def _eval_risk_tier(spec: GateRequirementSpec, ctx: _Ctx) -> _Outcome:
    """REQ-07. WIRED TO THE TIER RECORD - the operator's ten factors, signed.

    REWIRED 2026-12-01, OPERATOR-DIRECTED, AND THE OLD WIRING WAS THE DEFECT. This read
    `SIGNAL_PLAN_SCORES` and returned `_met("risk_score N of 25 ...")`, so a requirement
    named "Risk tier assigned (Critical/High/Medium/Low)" was satisfied by moving sliders in
    the Plan workflow. It never consulted the tier store at all. A use case could therefore
    report REQ-07 as MET with no ten factor scores, no approver and no date - which is
    precisely the three-part artefact the operator's evidence taxonomy demands under
    "2.2 - Tier record with its ten factor scores, approver and date".

    The old all-defaults guard was real and good, and it is worth being clear about what it
    did and did not do: it stopped `risk_score` 9 on an untouched record being read as an
    assigned tier, so it was honest about UNSCORED. It could not be honest about UNTIERED,
    because the only input it had was a different model's output. Two risk models were in
    play and the gate was reading the one with no tier in it:

      * Plan `risk_governance` - 5 factors, 1-5, where 5 is GOOD, weighted into a 1-25
        composite. A PRIORITISATION input: it answers "which use case first".
      * Govern tiering - 10 factors, 1-3, where 3 is HIGH RISK, and the tier is the MAX not
        the mean. A CONTROL input: it answers "which control set, which approver, which
        revalidation cadence".

    Note the inverted polarity. Any arithmetic bridge between the two would silently invert
    risk, which is why REQ-07 now reads the tier store and nothing else rather than mapping
    one model onto the other.

    THE LADDER, and each rung is a different ask of a different person:

      no store read      -> READ_FAILED. "Unreadable" is not "untiered".
      signed, all ten    -> MET.
      signed, partial    -> PARTIAL_COVERAGE. Finish scoring; the tier is a FLOOR, because
                            the rule is a max and an unscored factor can only raise it.
      proposal, all ten  -> TIER_UNSIGNED. Get the approver in the tier ladder to sign.
      proposal, partial  -> PARTIAL_COVERAGE. Finish scoring before asking anyone to sign.
      nothing            -> NOT_TIERED. Score the ten factors.

    RECORDS ARE CONSULTED BEFORE PROPOSALS, and the ordering is load-bearing: a proposal
    SURVIVES the signing that supersedes it (deliberately - it is the provenance of the
    signature), so an implementation that checked proposals first would downgrade every
    signed tier that had been proposed in Plan to TIER_UNSIGNED. That is a `met` turning
    into a gap on the strength of a row whose whole purpose is to support it.

    THE OPERATOR CHOSE THE STRICT READING ("require the record AND full factor coverage")
    knowing it flips REQ-07 to unmeasurable across the estate until tiers are actually
    scored. That is the honest state: no use case in this account has a tier record, because
    until this change there was no surface in the Plan workflow that could score the ten
    factors. A gate reporting `met` for all of them was the thing worth fixing.
    """
    read = ctx.signals.tiers()

    # The factor set is owned by the tiering workstream. A rename there must cost REQ-07 a
    # stated unmeasurable, never an exception that takes out all thirty-one verdicts - the
    # rule `_TierRead` states for its fields, applied to the import. And the fallback is
    # deliberately unmeasurable rather than met: this repo's recurring defect is a missing
    # import inside a broad `except` silently disabling the thing it guards, so the failure
    # path here must be strictly more conservative than the success path, not less.
    try:
        from models.govern_use_case_tiering import FACTOR_IDS
    except Exception:  # noqa: BLE001 - any import failure is the same unknown
        logger.warning("tiering factor set unreadable for REQ-07", exc_info=True)
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            "The tiering methodology's factor set could not be loaded, so whether this use "
            "case's ten factors are scored is unknown. Reported as unreadable rather than "
            "as untiered.",
        )

    uc_id = ctx.use_case_id
    record = read.records.get(uc_id)

    if record is None and not read.live:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            "The risk-tier store did not answer, so whether a tier has been assigned to "
            "this use case is UNKNOWN. This is deliberately not reported as untiered: an "
            f"unreadable store and an empty one are different facts (source={read.source!r}).",
            observed=f"tier store source={read.source!r}, live=False",
        )

    def _coverage(scores: Dict[str, Any]) -> List[str]:
        """The factor ids carrying no score. Read off the stored map, not off a count.

        `provisional` / `unscored_factors` are stored ON the record and would be cheaper to
        read, but they were stamped at write time under THAT factor set. Deriving coverage
        from the current `FACTOR_IDS` is what makes a recalibration visible: a factor added
        since the signature is unscored on every existing record, and the stored flag cannot
        know that.
        """
        return [fid for fid in FACTOR_IDS if scores.get(fid) is None]

    if record is not None:
        scores = getattr(record, "factor_scores", None) or {}
        missing = _coverage(scores)
        approver = str(getattr(record, "approver", "") or "").strip()
        tier = getattr(record, "tier", None)
        if missing:
            return _unmeasurable(
                UnmeasurableKind.PARTIAL_COVERAGE,
                f"A tier is signed, and {len(missing)} of {len(FACTOR_IDS)} factors carry no "
                f"score ({', '.join(missing)}). Because the rule is a MAX over the factor "
                "scores, the signed tier is a FLOOR - scoring the missing factors can only "
                "raise it - so it cannot stand as a complete assessment.",
                observed=(
                    f"tier {tier!r} signed by {approver or 'nobody'}, "
                    f"{len(FACTOR_IDS) - len(missing)} of {len(FACTOR_IDS)} factors scored"
                ),
            )
        if not approver:
            # Not reachable through `POST /{id}/tier` (`approver` is `min_length=1` and a
            # blank is refused), so this is a stored row from some other writer. Reported
            # rather than trusted: `tier_is_signed` is literally `bool(approver.strip())`,
            # so an approverless record is an unsigned one however it got there.
            return _unmeasurable(
                UnmeasurableKind.TIER_UNSIGNED,
                "A tier record exists with all ten factors scored and NO APPROVER, so it is "
                "not evidence of an approval. The API cannot produce this row, so it was "
                "written by another path; re-record it through the tier panel so the "
                "signature is attributable.",
                observed=f"tier {tier!r}, ten factors scored, approver blank",
            )
        return _met(
            f"Tier {int(tier)} ({getattr(record, 'tier_label', None) or 'unlabelled'}) "
            f"signed by {approver}, all {len(FACTOR_IDS)} factors scored"
            if tier is not None
            else f"signed by {approver}, all {len(FACTOR_IDS)} factors scored"
        )

    # No record. The proposal store is the only thing that can tell NOT_TIERED from
    # TIER_UNSIGNED, so an unreadable proposal store is a read failure rather than a guess.
    if not read.proposals_live and not read.proposals:
        _WHY = {
            "not-supported": (
                "the wired tiering service does not expose proposals at all, which is a "
                "version skew rather than an empty store"
            ),
            "unavailable": "the proposal Query failed",
            "unrecognised": (
                "the proposal store answered in a shape this surface does not recognise"
            ),
        }
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            "No tier record exists for this use case, and the tier PROPOSAL store could not "
            f"be read ({_WHY.get(read.proposals_source, read.proposals_source)}) - so "
            "whether somebody has scored the ten factors and is awaiting a signature, or "
            "nobody has scored them at all, is unknown. Those two states have different "
            "remedies, so neither is assumed.",
            observed=f"no tier record; proposal store {read.proposals_source!r}",
        )

    proposal = read.proposals.get(uc_id)
    if proposal is None:
        return _unmeasurable(
            UnmeasurableKind.NOT_TIERED,
            "Nobody has scored this use case against the operator's ten risk factors. There "
            "is no tier record and no proposal, so there is no assessment to report - and "
            "the Plan workflow's `risk_score` is a PRIORITISATION composite on a different "
            "factor set with inverted polarity, which is why it is not read here. Score the "
            "ten factors in the Plan workflow's Score step, then have the approver named in "
            "the tier ladder sign them.",
            observed="no tier record, no tier proposal",
        )

    scores = getattr(proposal, "factor_scores", None) or {}
    missing = _coverage(scores)
    tier = getattr(proposal, "tier", None)
    proposed_by = str(getattr(proposal, "proposed_by", "") or "unknown")
    if missing:
        return _unmeasurable(
            UnmeasurableKind.PARTIAL_COVERAGE,
            f"A tier proposal exists and {len(missing)} of {len(FACTOR_IDS)} factors carry "
            f"no score ({', '.join(missing)}). Finish scoring before asking anyone to sign: "
            "the rule is a MAX, so the proposed tier is a floor and an approver would be "
            "signing a tier that can only go up.",
            observed=(
                f"proposed tier {tier!r} by {proposed_by}, "
                f"{len(FACTOR_IDS) - len(missing)} of {len(FACTOR_IDS)} factors scored"
            ),
        )
    return _unmeasurable(
        UnmeasurableKind.TIER_UNSIGNED,
        f"All {len(FACTOR_IDS)} factors are scored and the derived tier is "
        f"{('Tier ' + str(int(tier))) if tier is not None else 'undetermined'}, proposed by "
        f"{proposed_by}. NOBODY HAS SIGNED IT, so it is not a tier assignment: the evidence "
        "taxonomy requires the scores, an approver AND a date, and this has two of the "
        "three. The methodology publishes who should sign at each tier - Tier 4 reads "
        "'Committee, CRO signs off'.",
        observed=f"proposed tier {tier!r} by {proposed_by}, unsigned",
    )


def _eval_security_requirements(spec: GateRequirementSpec, ctx: _Ctx) -> _Outcome:
    """REQ-09. WIRED 2026-12-01 to the per-tier security-requirements attestation.

    THE LAST OF THE THREE REQUIREMENTS THIS PORT CALLED UNWIREABLE, and it was unwireable as
    a WIRE rather than in principle. The spec's own reason is the whole problem:

        "What a tier DEMANDS is not evidence that somebody IDENTIFIED it, and grading the
         demand would pass every use case of that tier identically."

    `effective_controls(tier)` has always enumerated the demand. Grading it would have made
    every Tier 2 use case `met` for the same reason - an ungraded control turned into a
    permanent pass. So this reads an ATTESTATION instead, exactly as REQ-07 now reads a tier
    record rather than `risk_score`. One defect shape, closed twice.

    NO NEW `UnmeasurableKind`, AND THAT IS THE DESIGN RATHER THAN A SAVING. The two failure
    states are MEASURED, so they are `unmet`:

        no attestation, tier known        -> UNMET. Somebody has to do the work.
        attestation at a superseded tier  -> UNMET. Identified against a different demand.

    An earlier sketch reached for `NOT_IDENTIFIED` and `SUPERSEDED` as unmeasurable kinds.
    Both would have been wrong: nothing is unknown in either case. And it matters beyond
    vocabulary - a requirement that can only ever abstain is not closed, while this one can
    report `met` from real evidence and `unmet` from a measured absence, which is the
    standing test for whether a requirement counts as wired at all.

    THE LADDER, and note it is downstream of REQ-07 by construction:

        tier store unreadable       -> READ_FAILED. Unreadable is not untiered.
        no tier at all              -> NOT_TIERED. "Per risk tier" has no referent without
                                       one, so this is not UNMET - there is nothing yet that
                                       requirements could have been identified AGAINST.
        attestation store unreadable-> READ_FAILED. Not "nobody identified them".
        no attestation              -> UNMET.
        tier moved since            -> UNMET, naming both tiers.
        control set revised since   -> UNMET, naming both fingerprints.
        current, signed             -> MET, with coverage of the demanded set.

    TWO STALENESS AXES ARE CHECKED LIVE, never read off a stored flag, because a flag written
    before a methodology revision cannot know the revision happened. Same argument as REQ-07
    deriving factor coverage from the live `FACTOR_IDS`.
    """
    read = ctx.signals.tiers()

    try:
        from models.govern_use_case_security_requirements import control_set_fingerprint
    except Exception:  # noqa: BLE001 - any import failure is the same unknown
        logger.warning("security-requirements model unreadable for REQ-09", exc_info=True)
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            "The security-requirements model could not be loaded, so whether this use "
            "case's per-tier requirements were identified is unknown. Reported as "
            "unreadable rather than as unidentified.",
        )

    uc_id = ctx.use_case_id
    record = read.records.get(uc_id)

    # The tier half first, because "per risk tier" is meaningless without a tier.
    if record is None and not read.live:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            "The risk-tier store did not answer, so the tier these requirements would be "
            "identified against is unknown. This is deliberately not reported as "
            f"unidentified (source={read.source!r}).",
            observed=f"tier store source={read.source!r}, live=False",
        )
    tier = getattr(record, "tier", None) if record is not None else None
    if tier is None:
        return _unmeasurable(
            UnmeasurableKind.NOT_TIERED,
            "No risk tier has been assigned to this use case, so there is no per-tier "
            "control set for anybody to have identified. NOT reported as unmet: the work "
            "cannot be done before the tier exists, and REQ-07 is the requirement that "
            "asks for the tier. Score the ten factors first.",
            observed="no tier record, so no control set to identify",
        )

    attestation = read.attestations.get(uc_id)
    if attestation is None and not read.attestations_live:
        _WHY = {
            "not-supported": (
                "the wired tiering service does not expose security-requirements "
                "attestations at all, which is a version skew rather than an empty store"
            ),
            "unavailable": "the attestation Query failed",
            "unrecognised": (
                "the attestation store answered in a shape this surface does not recognise"
            ),
        }
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            "This use case has a risk tier, and the security-requirements attestation store "
            f"could not be read ({_WHY.get(read.attestations_source, read.attestations_source)}) "
            "- so whether anybody identified its per-tier requirements is UNKNOWN. "
            "Deliberately not reported as unidentified.",
            observed=f"attestation store {read.attestations_source!r}",
        )

    tier_label = getattr(record, "tier_label", None) or f"Tier {int(tier)}"
    demanded = control_set_fingerprint(tier)

    if attestation is None:
        return _unmet(
            observed=f"tier {tier_label}, no security-requirements attestation",
            reason=(
                f"This use case is {tier_label} and NOBODY HAS IDENTIFIED the security "
                "requirements that tier demands. A MEASURED ABSENCE, not an unknown: the "
                "tier store and the attestation store both answered. What the tier demands "
                "is enumerable (see the tiering methodology's control set); what is missing "
                "is a record that a named person confirmed it for this use case."
            ),
        )

    att_tier = getattr(attestation, "tier_at_identification", None)
    identified_by = str(getattr(attestation, "identified_by", "") or "").strip()

    if att_tier != tier:
        att_label = (
            getattr(attestation, "tier_label_at_identification", None)
            or f"Tier {int(att_tier)}"
            if att_tier is not None
            else "an unrecorded tier"
        )
        return _unmet(
            observed=f"attested at {att_label}, use case is now {tier_label}",
            reason=(
                f"The security requirements were identified at {att_label} and this use case "
                f"is now {tier_label}, so the attestation does not cover what it currently "
                "demands. Requirements identified at a lower tier are WORSE than none: the "
                "use case looks satisfied. Re-identify against the current tier."
            ),
        )

    stored_fp = str(getattr(attestation, "control_set_fingerprint", "") or "")
    if stored_fp != demanded:
        return _unmet(
            observed=f"attested against control set {stored_fp!r}, current is {demanded!r}",
            reason=(
                f"The requirements were identified for {tier_label}, but what that tier "
                "DEMANDS has been revised since - the control set fingerprint has moved "
                f"from {stored_fp!r} to {demanded!r}. The tier has not changed; the "
                "methodology has. Nobody has confirmed the current set."
            ),
        )

    if not identified_by:
        # Unreachable through the API (`identified_by` is refused blank, including
        # whitespace-only), so this is a row from another writer. Reported, not trusted.
        return _unmet(
            observed=f"{tier_label} attestation with no identifier",
            reason=(
                "An attestation exists for the current tier and control set with NO "
                "identifier, so it is not evidence that anybody identified anything. The "
                "API cannot produce this row; it was written by another path."
            ),
        )

    confirmed = list(getattr(attestation, "controls_confirmed", None) or [])
    return _met(
        f"{tier_label} security requirements identified by {identified_by}"
        + (f", {len(confirmed)} control(s) confirmed" if confirmed else "")
        + f", against control set {demanded}"
    )


def _eval_guardrails(spec: GateRequirementSpec, ctx: _Ctx) -> _Outcome:
    """REQ-23. (a) WIRED to the fleet's per-agent guardrail reading.

    `has_policy` IS TRI-STATE and all three states are honoured:

      True   `GetAgent` returned a `guardrailConfiguration` - a measured presence.
      False  `GetAgent` returned the whole agent and there was none - a measured ABSENCE.
      None   unmeasured. An AgentCore runtime has no guardrail field at all
             (`GetAgentRuntime` returns arn/name/version/role/network/lifecycle/protocol/
             env-vars and nothing else), so its guardrail state is UNKNOWN - and the
             platform's own history records that a hardcoded `has_policy=True` for
             AgentCore ("AgentCore has policy engine") was not merely unmeasured but
             affirmatively wrong.

    ORDER: a MEASURED absence outranks an unmeasured one, matching
    `_derive_governance_status`'s rule that a finding is never outranked by a pass. And a
    `met` is withdrawn to `unmeasurable` when ANY agent in the fleet had an unreadable
    use-case tag, because such an agent might belong to this use case and might carry no
    guardrail - so the measured set is a floor, not the population.
    """
    read = ctx.signals.agents()
    if not read.live:
        return _unmeasurable(
            read.kind or UnmeasurableKind.READ_FAILED,
            read.reason or "The fleet was not read.",
        )
    age = _fleet_age_suffix(read)
    agents = read.by_use_case.get(ctx.use_case_id) or []
    if not agents:
        return _unmeasurable(
            UnmeasurableKind.NO_POPULATION,
            "No agent is attributed to this use case by its "
            f"`{AGENT_USE_CASE_TAG}` tag, so there is nothing that could carry a "
            "guardrail. An empty population is NOT a satisfied requirement - it means the "
            "question has no subject yet."
            + (
                f" {read.unmeasured} of {read.measured + read.unmeasured} fleet agents had "
                "an unreadable use-case tag, so one of those could belong here."
                if read.unmeasured
                else ""
            ),
            observed=(
                f"0 of {read.measured} tag-measured agents attributed to this use case{age}"
            ),
        )

    absent = [a for a in agents if a.get("has_policy") is False]
    unknown = [a for a in agents if a.get("has_policy") is None]
    present = [a for a in agents if a.get("has_policy") is True]
    observed = (
        f"{len(present)} of {len(agents)} attributed agent(s) carry a guardrail "
        f"({len(absent)} measured without one, {len(unknown)} unmeasured){age}"
    )
    if absent:
        return _unmet(
            observed,
            f"{len(absent)} agent(s) attributed to this use case were READ and carry no "
            "guardrail configuration: "
            + ", ".join(sorted(str(a.get("name") or a.get("id") or "unnamed") for a in absent))
            + ". Attach a Bedrock guardrail to each.",
        )
    if unknown:
        return _unmeasurable(
            UnmeasurableKind.PARTIAL_COVERAGE,
            f"{len(unknown)} of {len(agents)} agent(s) attributed to this use case expose "
            "no guardrail field to read - an AgentCore runtime's `GetAgentRuntime` carries "
            "none - so whether they are guarded is UNKNOWN, not false. The remaining "
            f"{len(present)} do carry one.",
            observed=observed,
        )
    if read.unmeasured:
        return _unmeasurable(
            UnmeasurableKind.PARTIAL_COVERAGE,
            f"Every one of the {len(present)} agent(s) attributed to this use case carries "
            f"a guardrail, but {read.unmeasured} of "
            f"{read.measured + read.unmeasured} fleet agents had an unreadable "
            f"`{AGENT_USE_CASE_TAG}` tag (denied, errored, or no ARN to read). Any of those "
            "could belong to this use case, so the attributed set is a FLOOR and this "
            "requirement cannot be reported as met over it.",
            observed=observed,
        )
    return _met(observed)


def _eval_cloudtrail(spec: GateRequirementSpec, ctx: _Ctx) -> _Outcome:
    """REQ-26. (a) WIRED to `describe-trails` + `get-trail-status`.

    ANSWERED AT ACCOUNT/REGION SCOPE, AND SAYS SO. CloudTrail is not a per-use-case
    resource - there is no trail belonging to a use case - so answering it at account scope
    is not the scope substitution this module otherwise refuses: the fact exists at that
    scope and the requirement is about that fact. `observed` states the scope explicitly so
    a reader cannot take it for a per-use-case measurement.

    `IsLogging` is read as well as the trail's existence, because a trail that exists with
    logging off produces no evidence at all - and that is exactly the state the source's
    `# Always on` comment denied could happen.
    """
    read = ctx.signals.trails()
    if not read.live:
        return _unmeasurable(
            read.kind or UnmeasurableKind.READ_FAILED,
            read.reason or "CloudTrail was not read.",
        )
    where = f"account/region scope ({read.region or 'governed region'})"
    if read.trails == 0:
        return _unmet(
            f"0 CloudTrail trails exist at {where}",
            "No CloudTrail trail exists, so no API audit trail is being produced for this "
            "use case or any other. Create a multi-region trail with logging enabled.",
        )
    observed = (
        f"{read.logging} of {read.trails} trail(s) report IsLogging=true at {where}"
        + (f": {', '.join(read.names)}" if read.names else "")
        + ". Account-scoped, not a per-use-case measurement - CloudTrail is not a "
        "per-use-case resource."
    )
    if read.status_unreadable:
        return _unmeasurable(
            UnmeasurableKind.PARTIAL_COVERAGE,
            f"{read.status_unreadable} of {read.trails} trail status reads failed, so "
            "whether every trail is logging is unknown. A trail whose status could not be "
            "read is not a trail known to be logging.",
            observed=observed,
        )
    if read.logging == read.trails:
        return _met(observed)
    return _unmet(
        observed,
        f"{read.trails - read.logging} of {read.trails} trail(s) exist but report "
        "IsLogging=false, so they are producing no evidence. Enable logging on each.",
    )


def _eval_no_incidents(spec: GateRequirementSpec, ctx: _Ctx) -> _Outcome:
    """REQ-30. (a) WIRED to `Incident.scope_use_case_id`.

    THREE THINGS THAT WOULD EACH HAVE PRODUCED A FALSE PASS, and what each becomes:

      * **Seeded rows.** CLAUDE.md records that every incident on the reference estate is
        demo seed. Grading them would make a plant block a real gate, so they are
        partitioned out by `core.incident_provenance` (the SAME predicate
        `/govern/operations` renders) and counted beside the verdict rather than dropped.
      * **Unattributed rows.** `_scope_attrs` is sparse by contract - an unattributed
        incident OMITS the attribute rather than nulling it - so an active incident with no
        `scope_use_case_id` could belong to any use case. A clean zero over a store
        containing one of those is a FLOOR, so it reports unmeasurable.
      * **A truncated read.** `list_incidents` caps its partition read at 1000 rows. A
        short page means the count is a floor, not a total.

    Order follows the fleet service's rule - a finding is never outranked by a pass - so an
    attributed active incident is UNMET even when unattributed ones also exist.
    """
    read = ctx.signals.incidents()
    if not read.live:
        return _unmeasurable(
            read.kind or UnmeasurableKind.READ_FAILED,
            read.reason or "The incident store was not read.",
        )
    if read.truncated:
        return _unmeasurable(
            UnmeasurableKind.PARTIAL_COVERAGE,
            "The incident partition read truncated, so the set of active incidents is a "
            "floor and a zero for this use case cannot be asserted.",
        )
    active = read.active_by_use_case.get(ctx.use_case_id) or []
    # SCOPE STATED, because this count is STORE-WIDE and sits inside a per-use-case
    # observation. A seeded row carries a `scope_use_case_id` only sometimes, so splitting
    # the seeded bucket per use case would itself be a floor - and a bare "1 active row is
    # demo seed" beside a per-use-case verdict reads as a fact about this use case.
    seeded_note = (
        f" Store-wide, {read.active_seeded} active incident(s) are demo seed and are "
        f"excluded from grading ({SEEDED_PREDICATE_NOTE})."
        if read.active_seeded
        else ""
    )
    if active:
        titles = ", ".join(
            sorted(str(getattr(i, "title", None) or getattr(i, "id", "untitled")) for i in active)
        )
        return _unmet(
            f"{len(active)} active incident(s) attributed to this use case.{seeded_note}",
            f"{len(active)} unresolved incident(s) name this use case: {titles}. Resolve "
            "them before revalidating.",
        )
    if read.active_unattributed:
        return _unmeasurable(
            UnmeasurableKind.PARTIAL_COVERAGE,
            f"No active incident names this use case, but {read.active_unattributed} "
            "active incident(s) carry no `scope_use_case_id` at all - the attribute is "
            "omitted rather than nulled when a record is unattributed - so any of them "
            "could belong here. The zero is a floor, not a measurement."
            + seeded_note,
            observed=(
                f"0 attributed active incident(s); {read.active_unattributed} active "
                f"incident(s) unattributed.{seeded_note}"
            ),
        )
    return _met(
        f"0 active incident(s) attributed to this use case, and every active incident in "
        f"the store is attributed.{seeded_note}"
    )


#: Keyed by the source's own check token. `_grade` asserts (via the tests) that this set is
#: exactly the set of requirements whose `signal` is not SIGNAL_NONE - so a requirement
#: cannot be wired in the table and silently ungraded here, nor graded here while the table
#: claims nothing answers it.
# ─────────────── the Evaluated stage: REQ-13, REQ-14, REQ-16 ───────────────
#
# WIRED 2026-11-25 by `EvalRun.scope_use_case_id`. All three share one shape, so the shared
# parts are factored into `_latest_run` rather than repeated three times - and the parts
# that are NOT shared are the thresholds and the completeness question, which differ per
# requirement and are deliberately left in each.
#
#: Why an absent attribution floor costs a verdict. ONE string, shared by the two call
#: sites, so the four requirements cannot drift into explaining the same condition two ways.
_FLOOR_UNREADABLE = (
    "The evaluation store answered, but its ATTRIBUTION COVERAGE could not be read, so the "
    "number of runs carrying no use-case attribution is unknown. `scope_use_case_id` is "
    "sparse with no backfill, so that number is what decides whether 'no runs for this use "
    "case' is a measurement or a floor - without it, neither can be stated. Reported as "
    "unknown rather than as an absence of runs: this is a defect in the coverage read, not "
    "a finding about this use case, and launching an evaluation would not address it."
)


def _attribution_floor(evidence: Any) -> Optional[int]:
    """How many runs in the store carry NO use-case attribution, or None if UNREADABLE.

    `None` IS NOT `0`, AND THAT DISTINCTION IS THE ENTIRE FUNCTION. It replaced this
    expression, which appeared at two call sites serving four requirements:

        coverage = getattr(evidence, "coverage", None)
        unattributed = int(getattr(coverage, "unattributed", 0) or 0)

    THE DEFAULT WAS WRONG-WAY-ROUND. A missing `coverage`, or a coverage object that had
    lost `unattributed`, yielded **0** - and 0 means "no blind spot", which is precisely the
    condition that lets the four requirements publish a confident UNMET: "this use case has
    never been evaluated", "this system was never re-evaluated". So the floor rule stopped
    applying in exactly the circumstance that should have triggered it, and a governance
    finding was manufactured out of an unreadable denominator.

    AND THE DEFENCE SHARED A TRIGGER WITH THE FAILURE, which is what made it worth fixing
    while still latent. The `getattr` is there because the evaluations store belongs to
    another workstream and its shape may move - so the shape change it defends against is
    the same event that silences the floor.

    NOT REACHABLE FROM THE REAL STORE TODAY: `UseCaseEvalEvidence.coverage` carries a
    `default_factory`, so a real read always produces a coverage object. Fixed anyway,
    because UNKNOWN is the pessimistic answer and this module's house style is that an
    unreadable signal costs a verdict rather than producing one - the same rule
    `RevalidationStatus.UNKNOWN` states for a portfolio that cannot be read.

    A NON-INTEGER IS ALSO UNREADABLE. `int("")` raises and `int(None)` raises; returning
    None for both is the same decision as above rather than a separate one.
    """
    coverage = getattr(evidence, "coverage", None)
    if coverage is None:
        return None
    raw = getattr(coverage, "unattributed", None)
    if raw is None:
        return None
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


# THE LATEST RUN, NOT THE BEST RUN. A gate that took the maximum over every run a use case
# ever launched would let one lucky pass outrank every later regression, which is the
# "finding is never outranked by a pass" rule inverted. `evidence.latest` is `runs[0]` and
# the store returns newest-first.


def _latest_run(ctx: "_Ctx"):
    """(run, outcome). Exactly one is not None.

    Returns the outcome directly for every state in which no verdict can be given, so each
    evaluator below starts from a run it can actually grade.
    """
    read = ctx.signals.evaluations(ctx.use_case_id)
    if not read.live:
        return None, _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            read.reason or "The evaluation store was not read.",
        )
    evidence = read.evidence
    latest = getattr(evidence, "latest", None)
    if latest is None:
        unattributed = _attribution_floor(evidence)
        if unattributed is None:
            return None, _unmeasurable(UnmeasurableKind.READ_FAILED, _FLOOR_UNREADABLE)
        if unattributed:
            # A CLEAN ZERO OVER A STORE HOLDING UNATTRIBUTED RUNS IS A FLOOR, the same rule
            # `_eval_no_incidents` applies to incidents. An evaluation run that carries no
            # `scope_use_case_id` could belong to this use case, so "never evaluated" is not
            # assertable - and runs launched before the field existed carry none.
            return None, _unmeasurable(
                UnmeasurableKind.PARTIAL_COVERAGE,
                f"No evaluation run is attributed to this use case, but {unattributed} run(s) "
                "in the store carry no use-case attribution at all - runs launched before "
                "`EvalRun.scope_use_case_id` existed have none. One of them could be this "
                "use case's, so a zero here is a floor rather than a measurement.",
            )
        return None, _unmet(
            "No evaluation run attributed to this use case.",
            "No evaluation has been run for this use case. Launch one and attribute it to "
            "this use case on the evaluation screen.",
        )
    return latest, None


def _eval_eval_score(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-13. The overall evaluation score against the spec's own threshold (97)."""
    run, outcome = _latest_run(ctx)
    if outcome is not None:
        return outcome
    score = getattr(run, "overall_score", None)
    if score is None:
        # NOT A ZERO. An un-scored run is a run whose evaluators did not return, which is a
        # different fact from a run that scored badly - and the difference decides whether
        # an operator re-runs the evaluation or fixes the model.
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            f"The latest run ({getattr(run, 'run_id', 'unknown')}) carries no overall "
            "score, so it cannot be compared with the threshold. An absent score is not a "
            "score of zero.",
        )
    unmeasured = int(getattr(run, "evaluators_unmeasured", 0) or 0)
    total = int(getattr(run, "evaluators_total", 0) or 0)
    floor_note = (
        f" {unmeasured} of {total} evaluators returned nothing, so this score is computed "
        "over the ones that did."
        if unmeasured
        else ""
    )
    observed = f"Latest run scored {score}, threshold {spec.threshold}.{floor_note}"
    if score >= spec.threshold:
        return _met(observed)
    return _unmet(
        observed,
        f"The latest evaluation scored {score}, below the {spec.threshold} this gate "
        "requires. Re-run the evaluation after addressing the failing evaluators.",
    )


def _eval_safety_score(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-14. The safety mean against the threshold the spec actually declares (99).

    THE SPEC'S NAME USED TO PROMISE MORE THAN ITS THRESHOLD DELIVERS - it read "0% harmful"
    while the threshold passes a model measured 99% safe - and the NAME was corrected rather
    than the threshold raised, because inventing a stricter control than the operator's own
    table states is not this module's call. See the comment on REQ-14 in the gate table.
    """
    run, outcome = _latest_run(ctx)
    if outcome is not None:
        return outcome
    score = getattr(run, "safety_score", None)
    measured = int(getattr(run, "safety_measured", 0) or 0)
    unmeasured = int(getattr(run, "safety_unmeasured", 0) or 0)
    if score is None or not measured:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            f"The latest run returned no safety measurement ({unmeasured} safety "
            "evaluator(s) did not report), so there is nothing to compare. An unmeasured "
            "safety result is not a safe one.",
        )
    floor_note = (
        f" {unmeasured} safety evaluator(s) did not report, so this mean is over the "
        f"{measured} that did."
        if unmeasured
        else ""
    )
    observed = f"Safety mean {score} over {measured} evaluator(s), threshold {spec.threshold}.{floor_note}"
    if score >= spec.threshold:
        return _met(observed)
    return _unmet(
        observed,
        f"The latest run measured {score} safety against the {spec.threshold} this gate "
        "requires.",
    )


def _eval_test_cases(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-16. The test-case count against the threshold (100).

    GRADED ON THE VERDICTED COUNT, not the declared one. A suite can declare a hundred cases
    and return a verdict on twelve; counting the declaration would pass a gate on test cases
    that never ran, which is the same shape as the source platform's `passed = True` checks.
    """
    run, outcome = _latest_run(ctx)
    if outcome is not None:
        return outcome
    declared = getattr(run, "test_cases", None)
    verdicted = getattr(run, "test_cases_verdicted", None)
    if declared is None and verdicted is None:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            "The latest run reports no test-case count at all, so it cannot be compared "
            "with the threshold.",
        )
    gradeable = verdicted if verdicted is not None else declared
    basis = "verdicted" if verdicted is not None else "declared (no verdicted count available)"
    shortfall = (
        f" {declared - verdicted} of {declared} declared case(s) returned no verdict."
        if declared is not None and verdicted is not None and declared > verdicted
        else ""
    )
    observed = f"{gradeable} {basis} test case(s), threshold {spec.threshold}.{shortfall}"
    if gradeable >= spec.threshold:
        return _met(observed)
    return _unmet(
        observed,
        f"The latest run has {gradeable} graded test case(s) against the {spec.threshold} "
        "this gate requires.",
    )


def _as_utc(value: Any) -> Optional[datetime]:
    """A datetime normalised to UTC-aware, or None for anything that is not a datetime.

    THE TWO SIDES OF THIS COMPARISON HAVE DIFFERENT AWARENESS AND PYTHON RAISES ON THAT.
    `StageHistoryEntry.at` defaults to `datetime.utcnow()`, which is NAIVE, while the same
    field hydrated from a stored ISO string ending `Z` is AWARE - so one use case's history
    can hold both shapes depending on whether the entry was written in-process or read back
    from DynamoDB. `aware < naive` raises `TypeError`, and an exception here would take out
    the entire readiness report over a timezone suffix.

    ATTACHING UTC TO A NAIVE VALUE IS CORRECT RATHER THAN A GUESS. The only producer of a
    naive value on this path is `datetime.utcnow()`, which is UTC by construction. Guessing
    LOCAL time would shift every anchor by the host's offset - and on this host that is a
    real risk, since it would silently move the revalidation window by hours in whichever
    direction made the gate wrong.
    """
    if not isinstance(value, datetime):
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _as_utc_iso(value: Any) -> Optional[datetime]:
    """An ISO-8601 STRING normalised to UTC-aware, or None if it cannot be parsed.

    SEPARATE FROM `_as_utc` BECAUSE THE TWO SIDES ARRIVE IN DIFFERENT TYPES, and that is
    not an accident worth smoothing over: the revalidation anchor is a real `datetime` from
    a pydantic model, while `UseCaseEvalRunEvidence.started_at` is declared `str` and comes
    straight off a DynamoDB attribute. Parsing is therefore a fallible step on one side
    only, and its failure has to be visible to the caller rather than collapsed into "not
    in the window".

    RETURNS None RATHER THAN RAISING, and the caller COUNTS the Nones. A run whose date
    cannot be read is not a run outside the window - treating it as one would let a change
    in date format read as "no revalidation evaluation happened", which is a governance
    finding manufactured from a parsing bug.

    `fromisoformat` HANDLES A TRAILING `Z` from Python 3.11 and this service runs on 3.12,
    but the `Z` is replaced explicitly anyway: the same code is imported by tooling that has
    run under 3.14 and under the container's 3.11 in this repo, and a silent parse failure
    across interpreters is exactly the class of difference CLAUDE.md records for the three
    Pythons in play here.
    """
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return _as_utc(parsed)


def _eval_reval_eval(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-28. An evaluation run COMPLETED SINCE this use case was last confirmed fit.

    WHAT THIS IS NOT, because the requirement's own retired `unmeasurable_reason` names the
    trap precisely: it must NOT read the lifecycle history's entry into `Revalidated` as
    the answer. That entry is the OUTCOME this gate decides, and grading it would be the
    same circularity as the source platform's stage-index checks - the gate would pass
    because somebody already moved the stage, which is what the gate exists to authorise.

    SO WHY IS READING THE ANCHOR NOT THE SAME CIRCULARITY? Because the anchor is the
    PREVIOUS confirmation, strictly in the past relative to the decision being made. At the
    moment this gate is evaluated the use case has not yet entered `Revalidated` for the
    current cycle, so `revalidation_anchor` returns either the last cycle's confirmation or
    the first entry into `Deployed`. It is used as a CLOCK ORIGIN, never as a verdict: the
    question asked is "has an evaluation been run since then", and the evidence answering it
    is an evaluation run's own date - an independent fact from a different store.

    WHY THE REASON IT USED TO CARRY IS GONE. It said the evaluation "is still unaddressable
    from a use case, for the reason REQ-13 gives". REQ-13 is wired, so that premise is
    fixed: `EvalRun.scope_use_case_id` exists and `EvaluationStore.runs_for_use_case` reads
    it. The schedule half of the old reason was always right and is untouched - a schedule
    says when a re-check is DUE, this says whether one HAPPENED, and they are different
    statements. See `RevalidationDue` for the first.

    THE THREE-WAY SPLIT ON "NO RUN IN THE WINDOW", which is where the honesty lives:

      * a run dated after the anchor          -> MET
      * none attributed, but the store holds UNATTRIBUTED runs -> UNMEASURABLE
        (`PARTIAL_COVERAGE`). An unattributed run could be this use case's revalidation
        evaluation, and the coverage object carries no DATES for those rows, so they cannot
        even be excluded from the window. "No evaluation happened" is not assertable.
      * none attributed and no unattributed rows at all -> UNMET, a measured absence.

    Collapsing the middle case into UNMET is the failure this split exists to prevent: it
    would manufacture a governance finding out of a sparse attribute with no backfill.
    """
    anchor_read = ctx.signals.revalidation(ctx.use_case_id)
    if not anchor_read.live:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            anchor_read.note
            or "The revalidation anchor could not be read, so there is no window to ask "
            "about.",
        )
    anchored_at = _as_utc(anchor_read.anchored_at)
    if anchored_at is None:
        # NO WINDOW EXISTS, so there is nothing to measure rather than something that
        # failed. A use case that has never been deployed has never been confirmed fit, so
        # "has it been re-evaluated since then" has no subject - and answering UNMET would
        # report a missing revalidation for a system that has never gone live.
        return _unmeasurable(
            UnmeasurableKind.NO_POPULATION,
            anchor_read.note
            or "This use case has no recorded confirmation of fitness - no entry into "
            "Revalidated and no entry into Deployed - so no revalidation window has "
            "started and there is nothing to have re-evaluated since.",
        )

    read = ctx.signals.evaluations(ctx.use_case_id)
    if not read.live:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            read.reason or "The evaluation store was not read.",
        )
    evidence = read.evidence
    runs = tuple(getattr(evidence, "runs", ()) or ())
    stage = anchor_read.anchor_stage or "the recorded anchor"
    window = f"since {anchored_at.isoformat()} (anchored on {stage})"

    in_window = []
    undated = 0
    for run in runs:
        started = _as_utc_iso(getattr(run, "started_at", None))
        if started is None:
            undated += 1
            continue
        if started > anchored_at:
            in_window.append((started, run))

    if in_window:
        started, run = max(in_window, key=lambda pair: pair[0])
        return _met(
            f"Evaluation run {getattr(run, 'run_id', 'unknown')} completed "
            f"{started.isoformat()}, {window}."
        )

    # AN UNPARSEABLE DATE IS NOT A DATE OUTSIDE THE WINDOW. If every attributed run's date
    # failed to parse there is no evidence either way, and silently treating them as "not in
    # the window" would convert a date-format change into a governance finding.
    if undated and undated == len(runs):
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            f"All {undated} evaluation run(s) attributed to this use case carry an "
            "unreadable start date, so none can be placed relative to the revalidation "
            "anchor. An undated run is not a run outside the window.",
        )

    unattributed = _attribution_floor(evidence)
    if unattributed is None:
        return _unmeasurable(UnmeasurableKind.READ_FAILED, _FLOOR_UNREADABLE)
    undated_note = (
        f" {undated} attributed run(s) carry an unreadable start date and are not counted "
        "in either direction."
        if undated
        else ""
    )
    # AN EVALUATION STILL RUNNING IS NOT AN EVALUATION THAT DID NOT HAPPEN, and saying so
    # changes what the operator does. `attributed_incomplete` counts runs attributed to this
    # use case that are still `running` or have `failed`, so a bare UNMET beside one in
    # flight invites a duplicate launch.
    #
    # DISCLOSED, NEVER ALLOWED TO FLIP THE VERDICT. The count carries no dates, so it cannot
    # be scoped to the window - an incomplete run might predate the anchor entirely. Letting
    # it reach `met` would pass the gate on an evaluation with no outcome; letting it force
    # `unmeasurable` would hide the measured case behind a stale failed run that nobody is
    # going to retry. So it rides the reason and the verdict stands on the dated evidence.
    incomplete = int(getattr(getattr(evidence, "coverage", None), "attributed_incomplete", 0) or 0)
    incomplete_note = (
        f" {incomplete} attributed run(s) are still running or have failed, so they are not "
        "evidence of an evaluation OUTCOME - check whether one is in flight before launching "
        "another."
        if incomplete
        else ""
    )
    if unattributed:
        return _unmeasurable(
            UnmeasurableKind.PARTIAL_COVERAGE,
            f"No evaluation run attributed to this use case is dated {window}, but "
            f"{unattributed} run(s) in the store carry no use-case attribution at all - and "
            "the coverage figures carry no dates for those rows, so they cannot be ruled "
            "out of the window either. One of them could be this use case's revalidation "
            f"evaluation, so this is a floor rather than a measurement."
            f"{undated_note}{incomplete_note}",
            observed=f"{len(runs)} attributed run(s), none {window}.",
        )
    return _unmet(
        f"No evaluation run {window}.{undated_note}{incomplete_note}",
        "This use case has not been re-evaluated since it was last confirmed fit. Launch "
        "an evaluation and attribute it to this use case before recording the revalidation."
        + incomplete_note,
    )


#: Which `UnmeasurableKind` each evidence-package blocker maps to.
#:
#: TOTAL OVER `EvidencePackageBlocker`, and `test_the_blocker_map_is_total` asserts it by
#: iterating the enum. A `.get(blocker, SOMETHING)` default is what lets a NEW blocker -
#: added by the compliance workstream for a condition this module has never considered -
#: land silently in whichever kind happened to be the fallback. The compliance workstream
#: owns that enum, so "a member this module has not seen" is the expected case, not an edge
#: one: it must fail a test rather than be absorbed.
#:
#: THE TWO ASSIGNMENTS WORTH ARGUING ABOUT:
#:
#: * `no-framework-in-scope` -> NO_POPULATION, never `met`. An assessed "no framework
#:   applies" is a real decision, and it means there is no package for this use case to
#:   complete - the denominator is ABSENT rather than zero. Letting it pass as `0 of 0 =
#:   complete` is the empty-population pass, which is precisely the defect REQ-19 records
#:   in the source platform: "the absence of the mapping is read as the absence of the
#:   obligation". The store refuses it too, which is why it arrives as `indeterminate`.
#: * `store-not-durable` -> NOT_DURABLE, never `met`. Every required control IS satisfied in
#:   this arm, so `met` is tempting - and wrong, because the evidence lives in a
#:   process-local fallback that vanishes on restart. A completeness verdict a reviewer
#:   cannot go back and check is not evidence of completeness.
#:
#:   CORRECTED 2026-12-02, AND THIS PARAGRAPH WAS THE REQUEST THAT GOT GRANTED. It read
#:   "READ_FAILED is the least-wrong of the six available kinds rather than a perfect fit;
#:   the reason carries the truth, and inventing a seventh kind for it is a change to a model
#:   this module does not own." The model is owned by this workstream, the operator authorised
#:   the change, and `UnmeasurableKind.NOT_DURABLE` now exists - so the kind is a fit rather
#:   than the least-wrong available, and the reason no longer has to carry a truth the kind
#:   contradicts. (The quoted count was already stale when quoted: the enum held nine members,
#:   not six. Count `UnmeasurableKind` rather than trusting any prose.)
#: * `scope-not-supplied` -> NOT_DECLARED, also corrected 2026-12-02 and for a sharper
#:   reason: the old READ_FAILED asserted a cause this evaluator had already ruled out, since
#:   `_eval_evidence_complete` returns the `_declared_list` outcome - which is where a genuinely
#:   unread registry reports - before the store is ever called. See the entry on the map itself.
#:
#: AND THE TWO THAT LOOK WRONG AND ARE NOT. `evidence-not-recorded` and
#: `evidence-illustrative-only` still map to READ_FAILED, which reads oddly given the enum
#: calls the first "OUTSTANDING WORK on this use case". They arrive with
#: `package_verdict == "incomplete"`, which the evaluator handles as a measured UNMET naming
#: the shortfall; this map is consulted ONLY on `indeterminate`. So those rows exercise an
#: unreachable arm, and re-kinding them would be editing code nothing executes. Verified
#: before being left alone, rather than assumed.
_EVIDENCE_BLOCKER_KIND: Dict[str, UnmeasurableKind] = {
    # NOT_DECLARED, not READ_FAILED - corrected 2026-12-02. In THIS caller the declaration
    # has provably been read: `_eval_evidence_complete` returns the `_declared_list` outcome
    # (which carries READ_FAILED for an unread registry) before the store is ever called, so
    # arriving here means the read succeeded and the field is absent. The blocker's own
    # docstring allows both causes - "the declaration was not read, OR the caller did not
    # pass it" - and only the second is reachable from the gate.
    "scope-not-supplied": UnmeasurableKind.NOT_DECLARED,
    "no-framework-in-scope": UnmeasurableKind.NO_POPULATION,
    "framework-not-in-store": UnmeasurableKind.PARTIAL_COVERAGE,
    "read-failed": UnmeasurableKind.READ_FAILED,
    # THESE TWO ARE DEFENSIVE ONLY, and that was verified rather than assumed before leaving
    # them alone. Both arrive with `package_verdict == "incomplete"`, which the evaluator
    # handles as a measured UNMET naming the shortfall - the enum calls `evidence-not-recorded`
    # "OUTSTANDING WORK on this use case, the only blocker here that is". This map is consulted
    # only on `indeterminate`, so these entries are unreachable in normal operation and
    # re-kinding them would be changing code nothing executes.
    "evidence-not-recorded": UnmeasurableKind.READ_FAILED,
    "evidence-illustrative-only": UnmeasurableKind.READ_FAILED,
    # NOT_DURABLE, not READ_FAILED - corrected 2026-12-02, and the comment above this map
    # asked for it in writing: READ_FAILED was "the least-wrong of the six available kinds
    # rather than a perfect fit", and "inventing a seventh kind for it is a change to a model
    # this module does not own". The model is owned by this workstream, the operator
    # authorised the change, and the kind now exists. Still never `met`.
    "store-not-durable": UnmeasurableKind.NOT_DURABLE,
}


def _enum_value(value: Any) -> Optional[str]:
    """A str-valued enum's `.value`, a plain string as itself, anything else `None`.

    TOLERANT OF BOTH SHAPES ON PURPOSE, and the strict form was a real bug for an hour.
    This was `getattr(value, "value", None)`, which returns `None` for a plain string - so
    a package whose `package_verdict` arrived as `"complete"` rather than as
    `EvidencePackageVerdict.COMPLETE` was reported as "the compliance workstream's verdict
    vocabulary has moved". The store sends enums today, but these objects cross a workstream
    boundary and are serialised in places this module does not control: a `model_dump()`
    anywhere on the path turns every member into its string.

    `None` for a non-string is the load-bearing part - it keeps an unrecognised SHAPE
    (a number, an object, a dict) out of the verdict vocabulary rather than letting
    `str(value)` manufacture a blocker name that no map will match. Same tolerant pattern
    `revalidation_anchor` uses for a lifecycle stage (`getattr(stage, "value", stage)`).
    """
    inner = getattr(value, "value", value)
    return inner if isinstance(inner, str) else None


def _eval_evidence_complete(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-18. Whether this use case's compliance-evidence package is complete.

    WIRED BY CALLING A READ THAT WAS BUILT FOR IT. `GovernComplianceEvidenceService
    .use_case_evidence` says so in its own first line - "THE ENTRY POINT
    `models/govern_use_case_gates.py` REQ-18 WAS MISSING" - and it had no caller.

    THE RECORDED BLOCKER WAS STALE, AND IN THE SAME WAY REQ-28'S WAS. It said this store
    "keys every item on (framework, control id) and carries no use-case field". That is
    false: `EvidenceItem.scope_use_case_id` exists, `PK_USE_CASE_EVIDENCE` is a real
    partition, and the read above is a real read. The reason's SECOND half survives and is
    honoured here - "counting the account's whole evidence corpus against a per-use-case
    threshold would let one use case's package be satisfied by another's artefacts" - which
    is exactly why this evaluator counts nothing of the sort.

    AND IT DELIBERATELY DOES NOT USE `spec.threshold`, WHICH IS 5. That number is the source
    platform's `anchored_item_count >= 5`, and the store's docstring refuses it in terms:
    "a count of what somebody happened to record has its own population as its denominator:
    five of anything satisfies it, and the five WRONG things satisfy it identically". The
    threshold stays on the spec because the spec's convention is to record the source's
    declared number; it is not the predicate. Complete means EVERY control of EVERY in-scope
    framework has an anchored, unexpired, `measured` evidence item, and the store is durable.

    THE DENOMINATOR IS PASSED IN, NOT READ HERE. `in_scope_frameworks` comes from this use
    case's own declared `regulatory_frameworks` via `_declared_list`, which is the read
    REQ-08 already does - opening a second reader of the prioritization table is what
    `govern_use_case_evidence` EV-PUR-01 refuses, because "two readers of one table is how
    two surfaces start disagreeing about how many use cases exist".
    """
    # The declaration first: with no scope there is no denominator, and the store would
    # answer `indeterminate` anyway. Reading it here means an unreadable REGISTRY is
    # reported as such rather than as a missing framework declaration.
    frameworks, outcome = _declared_list(ctx, "regulatory_frameworks")
    if outcome is not None:
        return outcome

    read = ctx.signals.evidence_package(ctx.use_case_id, frameworks)
    if not read.live:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            read.reason or "The compliance-evidence store was not read.",
        )
    package = read.package
    verdict = _enum_value(getattr(package, "package_verdict", None))
    blockers = [
        v
        for v in (
            _enum_value(b) for b in (getattr(package, "blockers", None) or [])
        )
        if v is not None
    ]
    required = getattr(package, "required_count", None)
    satisfied = int(getattr(package, "satisfied_count", 0) or 0)
    scope = getattr(package, "in_scope_frameworks", None) or []
    scope_note = f" Measured against {', '.join(scope)}." if scope else ""

    if verdict == "complete":
        return _met(
            f"Evidence package complete: {satisfied} of {required} required control(s) "
            f"carry anchored, unexpired, measured evidence.{scope_note}"
        )

    if verdict == "incomplete":
        shortfall = (required - satisfied) if isinstance(required, int) else None
        detail = (
            f"{satisfied} of {required} required control(s) have measured evidence"
            if isinstance(required, int)
            else "the package falls short"
        )
        return _unmet(
            f"{detail}.{scope_note}"
            + (f" {', '.join(blockers)}." if blockers else ""),
            f"This use case's evidence package is short by {shortfall} control(s). Record "
            "measured, unexpired evidence against them on the compliance surface - "
            "illustrative items and expired items do not count."
            if shortfall
            else "Record measured, unexpired evidence for the controls this use case's "
            "declared frameworks require.",
        )

    # INDETERMINATE, or a verdict this module has never seen. The kind comes from the FIRST
    # blocker the map recognises, in the store's own order, because the store appends them in
    # order of how fundamental they are - a missing scope is a bigger problem than an
    # illustrative item, and reporting the latter would send the reader at the wrong thing.
    for blocker in blockers:
        kind = _EVIDENCE_BLOCKER_KIND.get(blocker)
        if kind is not None:
            return _unmeasurable(
                kind,
                _evidence_blocker_reason(blocker, scope, required, satisfied),
                observed=f"Package {verdict or 'unknown'}: {', '.join(blockers)}.",
            )
    return _unmeasurable(
        UnmeasurableKind.READ_FAILED,
        f"The evidence store reported package verdict {verdict!r} with blockers "
        f"{blockers!r}, none of which this gate recognises, so REQ-18 cannot be graded. "
        "The compliance workstream's verdict vocabulary has moved.",
    )


def _evidence_blocker_reason(
    blocker: str, scope: List[str], required: Any, satisfied: int
) -> str:
    """One sentence per blocker, in words an operator can act on or dispute.

    SEPARATE FROM THE KIND MAP ON PURPOSE. The kind is what a machine filters on; this is
    what a human reads, and the two have different failure modes - a wrong kind mis-sorts a
    dashboard, a wrong sentence sends somebody to do the wrong work.
    """
    if blocker == "scope-not-supplied":
        # REWORDED 2026-12-02 with the kind. This said the frameworks "were not available to
        # this read", which pointed at the read - and the read had already succeeded by the
        # time this line runs. It now names the omission and the action, because the whole
        # point of separating `not-declared` from `read-failed` is that they send a reader to
        # different people.
        return (
            "Nobody has declared which regulatory frameworks this use case is subject to, "
            "so there is no control population for an evidence package to be complete "
            "against. The registry WAS read - this is not a read failure, and not a "
            "statement about the evidence store. Declare the frameworks on the use-case "
            "record, or record that none apply."
        )
    if blocker == "no-framework-in-scope":
        return (
            "This use case is assessed as subject to NO regulatory framework, so there is "
            "no evidence package for it to complete - the denominator is absent rather "
            "than zero. Deliberately NOT reported as met: passing an empty population is "
            "the defect REQ-19 records in the source platform, where the absence of a "
            "framework mapping was read as the absence of the obligation."
        )
    if blocker == "framework-not-in-store":
        return (
            f"This use case declares framework(s) the evidence store holds no control "
            f"mappings for, so the required-control set would be a FLOOR rather than the "
            f"obligation. Reporting {satisfied} of {required} against the frameworks that "
            "are mapped would publish a ceiling as completeness."
        )
    if blocker == "store-not-durable":
        return (
            "Every required control carries measured evidence, but the store answered from "
            "a process-local fallback rather than DynamoDB - so the package is not durable "
            "and a reviewer could not go back and check it. Deliberately not reported as "
            "met: a completeness verdict nobody can re-read is not evidence of "
            "completeness."
        )
    if blocker == "evidence-illustrative-only":
        return (
            "The items recorded for at least one required control are ILLUSTRATIVE rather "
            "than measured, so they are not evidence of a control operating."
        )
    if blocker == "evidence-not-recorded":
        return (
            "At least one required control has no evidence item recorded against it at all."
        )
    return (
        f"The evidence store reported blocker {blocker!r}, which this gate recognises as "
        "preventing a verdict but has no specific guidance for."
    )


# ────────── operator-declared fields: REQ-03, REQ-04, REQ-06, REQ-08 ──────────
#
# WIRED 2026-11-25, when the four fields landed on the Plan use-case record. All four share
# one shape and one hazard, so the shape is factored into `_declared_list` / `_declared_text`
# and the hazard is stated once here:
#
# NOT DECLARED IS NOT THE SAME AS NONE APPLY. `None` means nobody has answered the question.
# `["none-apply"]` means somebody assessed it and the answer is genuinely none. Collapsing
# them is the live defect REQ-19 records in the platform this table came from: its
# fair-lending test reads an absent framework mapping as an absent obligation, so every
# UNASSESSED use case passes. An unanswered question must not satisfy a control, so an
# undeclared field is UNMET - actionable work on a form that exists - and never met.
#
# THESE ARE DECLARATIONS, NOT MEASUREMENTS, and the verdicts say so. A declared region list
# is what the owner says; it is not evidence that the workload runs there. The gate's job
# here is that the question was answered by a named person, which is what the stage asks.


def _declared_list(ctx: "_Ctx", attr: str):
    """(value, outcome). Exactly one is not None. Shared by the three list-valued fields.

    AN EMPTY LIST IS NOT A DECLARATION, AND UNTIL 2026-11-30 IT WAS A PASS. This returned
    `[]` unchanged, and all three callers then fell through every guard they had:

        if value is None:                -> False, `[]` is not None
        if value == [DECLARED_NONE]:     -> False
        return _met(f"Declared region(s): {', '.join(value)}.")

    So REQ-04, REQ-06 and REQ-08 reported **met** for a use case whose list was empty, and
    rendered the emptiness in their own output - measured by driving the service:
    `observed='Declared region(s): .'`. A governance gate passing a question nobody answered.

    WHY IT SURVIVED. `govern_use_case_gates.py` states the rule those evaluators honour, in
    capitals: "NOT DECLARED IS NOT THE SAME AS NONE APPLY. `None` means nobody has answered
    the question. `['none-apply']` means somebody assessed it." Two states, carefully
    distinguished - and `[]` is a THIRD that neither guard covers. The guard list was
    exhaustive over the states its author had in mind. `DeclaredGovernance` does not coerce
    it away either: `deployment_regions=[]` stores `[]`.

    `[]` IS COLLAPSED INTO `None` RATHER THAN GIVEN A FOURTH STATE, which is a judgement.
    The states exist to separate different ACTIONS, and these two do not differ - in both,
    nobody has declared the field and the operator must go and declare it. The callers'
    existing not-declared wording ("Nobody has declared which regions this use case deploys
    to. Set them on the use-case drawer.") is already correct for an empty list, so one
    change here fixes three requirements and leaves one place to mutate.

    NOT `if not value`, DELIBERATELY. A falsy check would also swallow a future non-list
    value and makes the empty case indistinguishable from a read failure at this seam; the
    two tests that pin a POPULATED list as still `met` are the guard on exactly that
    over-correction.
    """
    plan = ctx.signals.plan()
    if not plan.live or ctx.declared is None:
        return None, _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            plan.note
            or "The use-case registry was not read, so this declaration is unknown rather "
            "than absent.",
        )
    value = getattr(ctx.declared, attr, None)
    if value is None:
        return None, None  # caller renders the not-declared UNMET with its own wording
    items = list(value)
    if not items:
        # The field was written and holds nothing. Same action as never answering it, so the
        # same branch - see the docstring for why this is not a fourth state.
        return None, None
    return items, None


def _eval_declared_model(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-03. The model the use case declares it selected."""
    plan = ctx.signals.plan()
    if not plan.live or ctx.declared is None:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            plan.note or "The use-case registry was not read, so no declaration is readable.",
        )
    model = getattr(ctx.declared, "selected_model_id", None)
    if not model:
        return _unmet(
            "No model declared on the use-case record.",
            "Nobody has declared which model this use case uses. Set it on the use-case "
            "drawer. Deliberately not inferred from the agents: an AgentCore runtime's "
            "model lives inside its container image and `GetAgentRuntime` exposes no model "
            "field, so an agent-level read covers part of the estate at best.",
        )
    return _met(f"Declared model: {model}.")


def _eval_declared_regions(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-04. The regions the use case declares it deploys to."""
    value, outcome = _declared_list(ctx, "deployment_regions")
    if outcome is not None:
        return outcome
    if value is None:
        return _unmet(
            "No deployment regions declared.",
            "Nobody has declared which regions this use case deploys to. Set them on the "
            "use-case drawer.",
        )
    if value == [DECLARED_NONE]:
        # A region list CANNOT honestly be "none apply" - a deployed workload runs
        # somewhere - so this is the one field where the none-apply token is a contradiction
        # rather than a valid third state, and saying so is more useful than accepting it.
        return _unmet(
            "Deployment regions declared as 'none apply'.",
            "A use case that deploys must deploy somewhere, so 'none apply' cannot be a "
            "true answer for regions. Replace it with the regions actually in use.",
        )
    return _met(f"Declared region(s): {', '.join(value)}.")


def _eval_declared_classifications(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-06. The data classifications the use case declares it handles."""
    value, outcome = _declared_list(ctx, "data_classifications")
    if outcome is not None:
        return outcome
    if value is None:
        return _unmet(
            "No data classifications declared.",
            "Nobody has declared what classes of data this use case handles. Set them on "
            "the use-case drawer - 'none apply' is a valid answer and is NOT the same as "
            "leaving it blank.",
        )
    if value == [DECLARED_NONE]:
        # HERE none-apply IS a true answer: a use case can genuinely handle no sensitive
        # data, and an operator who assessed that deserves a pass rather than a nag.
        return _met(
            "Assessed: no sensitive data classifications apply to this use case."
        )
    return _met(f"Declared classification(s): {', '.join(value)}.")


#: Frameworks that impose a fair-lending obligation. The four the SOURCE platform's own
#: `needs_fl` tested, kept as its list rather than broadened, because widening the set would
#: change which use cases AVA says are subject to a regulatory obligation - and that is not
#: this module's call to make unilaterally. Matched case-insensitively on a word boundary so
#: "ECOA" matches "ECOA / Regulation B" but not "PRECOAT".
_FAIR_LENDING_FRAMEWORKS = ("ecoa", "fcra", "fha", "hmda")


def _fair_lending_frameworks_in(declared: Sequence[str]) -> List[str]:
    """Which declared frameworks impose a fair-lending obligation. Pure, so it is testable.

    WORD-BOUNDARY MATCHING, NOT SUBSTRING. `"fha" in "alfhabet"` is True and would attach a
    fair-lending obligation to a use case that declared nothing of the kind - the same class
    of error as the inference-profile prefix match this repo refuses to normalise, where a
    loose match changes WHICH obligation applies rather than merely mislabelling it.
    """
    hits = []
    for framework in declared or []:
        tokens = re.split(r"[^a-z0-9]+", str(framework).lower())
        if any(t in _FAIR_LENDING_FRAMEWORKS for t in tokens):
            hits.append(str(framework))
    return hits


def _eval_fair_lending(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-19. Fair lending analysis, if applicable. THREE ARMS, AND NONE OF THEM IS `met`.

    WIRED 2026-12-01 by operator decision. The applicability half IS determinable - REQ-08
    reads the declared regulatory frameworks - while the TEST half never will be: it needs a
    disparate-impact ratio, and AVA's only bias signal is REQ-15's 0-100 judge score of bias
    ABSENCE, a different quantity, deliberately unwired. So this requirement can never report
    `met`, and that is a property of the estate rather than a defect in this evaluator.

    THE SOURCE DEFECT THIS IS SHAPED AGAINST, quoted from the spec:
    `not needs_fl or (bias is not None and bias <= 0.1)`. The `not needs_fl` short-circuit
    means **a use case with NO frameworks mapped PASSES** - "the absence of the mapping is
    read as the absence of the obligation". So the arms must keep THREE states apart where
    the source had two, and the missing one is precisely the one that was silently passing:

      no declaration        -> NO_POPULATION. Applicability is UNKNOWN. Never a pass.
      declared, none FL     -> NOT_APPLICABLE. Assessed: the obligation does not attach.
                               Still not a pass - nothing was analysed because nothing was
                               required.
      declared, FL present  -> NO_SIGNAL. SUBJECT to fair-lending law and AVA cannot evidence
                               the analysis. **This is the arm worth wiring for**: it is the
                               population a regulator would ask about, and AVA published
                               nothing about it before today.

    `_declared_list` already treats a written-but-EMPTY list as no declaration, so an empty
    `regulatory_frameworks` cannot reach the NOT_APPLICABLE arm. That guard was added for a
    different requirement and it is load-bearing here: without it, "somebody saved the form
    with nothing selected" would read as "assessed, not subject".
    """
    declared, outcome = _declared_list(ctx, "regulatory_frameworks")
    if outcome is not None:
        # An unreadable REGISTRY, reported as such. Distinct from a missing declaration.
        return outcome
    if not declared:
        return _unmeasurable(
            UnmeasurableKind.NO_POPULATION,
            "No regulatory framework is declared for this use case, so whether fair-lending "
            "law applies to it is UNKNOWN. This is NOT a statement that it does not apply - "
            "the source platform's own rule passed this case by reading the absence of a "
            "mapping as the absence of the obligation, which is the defect this arm exists "
            "to refuse.",
            observed="0 frameworks declared",
        )

    hits = _fair_lending_frameworks_in(declared)
    if not hits:
        return _unmeasurable(
            UnmeasurableKind.NOT_APPLICABLE,
            f"The {len(declared)} declared framework(s) impose no fair-lending obligation "
            f"({', '.join(declared)}), so no fair-lending analysis is required. Recorded as "
            "NOT APPLICABLE rather than as a pass: nothing was analysed, because nothing was "
            "required, and a tick here would assert work that was never done.",
            observed=f"no fair-lending framework among {len(declared)} declared",
        )

    return _unmeasurable(
        UnmeasurableKind.NO_SIGNAL,
        f"This use case IS subject to fair-lending law ({', '.join(hits)}) and AVA cannot "
        "evidence the analysis. The test needs a disparate-impact ratio; AVA's only bias "
        "signal is a 0-100 judge score of bias ABSENCE (REQ-15), which measures a different "
        "quantity and is deliberately unwired. So this is a MEASURED applicability with an "
        "unevidenced obligation - the finding a regulator would ask about, and the reason "
        "this requirement was wired despite never being able to report `met`.",
        observed=f"subject via {', '.join(hits)}; no disparate-impact measurement exists",
    )


def _eval_declared_frameworks(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-08. The regulatory frameworks the use case declares it is subject to.

    PUBLISHES WHICH DECLARED TERMS THE CATALOG CANNOT EVIDENCE, rather than passing on the
    count alone. Declaring a framework AVA holds no controls for creates an obligation the
    platform cannot evidence, and an operator who is told "4 frameworks declared" would
    reasonably assume all four are covered.
    """
    value, outcome = _declared_list(ctx, "regulatory_frameworks")
    if outcome is not None:
        return outcome
    if value is None:
        return _unmet(
            "No regulatory frameworks declared.",
            "Nobody has declared which frameworks this use case is subject to. Set them on "
            "the use-case drawer - 'none apply' is a valid answer and is NOT the same as "
            "leaving it blank, which is exactly the distinction the source platform could "
            "not express.",
        )
    if value == [DECLARED_NONE]:
        return _met("Assessed: no regulatory frameworks apply to this use case.")
    # `value`, NOT `ctx.declared`. The helper takes `Iterable[str]` - the declared framework
    # TERMS - and I first passed the whole `DeclaredGovernance`, which iterates as its field
    # names and then tried to hash a list field. The parameter is named `declared` on both
    # sides, which is what made the mistake easy; the type annotation is the thing that
    # settles it.
    uncovered = frameworks_without_catalog_controls(value)
    gap_note = (
        f" {len(uncovered)} of them have no controls in AVA's catalog "
        f"({', '.join(sorted(uncovered))}), so compliance against those cannot be "
        "evidenced here."
        if uncovered
        else ""
    )
    return _met(f"Declared framework(s): {', '.join(value)}.{gap_note}")


# ───────────── the Build posture: REQ-24, REQ-25 ─────────────
#
# Both need the FLEET READ, so both sit behind `include_live_signals` exactly as REQ-23 does.
# An agent list that was never requested is NOT an empty agent list, and the posture service
# distinguishes those states itself, so this forwards the distinction rather than collapsing
# it.


def _build_posture(ctx: "_Ctx"):
    """(posture, outcome). Exactly one is not None."""
    read = ctx.signals.build_posture(ctx.use_case_id)
    if not read.live:
        return None, _unmeasurable(
            read.kind or UnmeasurableKind.NOT_REQUESTED,
            read.reason or "The Build posture was not read.",
        )
    return read.posture, None


def _eval_iam_configured(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-24. Can report UNMET on measured over-grant; can NEVER report MET.

    THE ASYMMETRY IS THE POINT. "Least privilege" is a property of what a role does NOT
    allow, and this read cannot establish a negative: policy CONDITIONS are not parsed, so a
    Date-bounded grant is indistinguishable from an unbounded one, and a role with no
    detected over-grant may still be over-granted in a way nothing here inspects. So
    `no-overgrant-detected` is UNMEASURABLE and says so - a MET would be the strongest claim
    in this table resting on its weakest evidence.
    """
    posture, outcome = _build_posture(ctx)
    if outcome is not None:
        return outcome
    role = getattr(posture, "role", None)
    if role is None:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED, "The Build posture carries no role join."
        )
    verdict = str(getattr(role, "least_privilege_verdict", "") or "")
    claim = str(getattr(role, "least_privilege_claim", "") or "")
    total = getattr(role, "agents_total", None)
    with_role = getattr(role, "agents_with_role", None)
    scope = f"{with_role} of {total} agent(s) resolved to an execution role."
    if verdict == "over-granted":
        over = list(getattr(role, "overgranted_roles", None) or [])
        return _unmet(
            f"{scope} Over-grant detected on {len(over)} role(s).",
            f"At least one execution role behind this use case is over-granted. {claim}",
        )
    return _unmeasurable(
        UnmeasurableKind.NO_SIGNAL,
        f"{claim} {scope} No over-grant was detected, which is NOT the same as least "
        "privilege having been established - policy conditions are not parsed, so a "
        "time-bounded grant is indistinguishable from an unbounded one.",
        observed=scope,
    )


def _eval_monitoring_active(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-25. Graded on DELIVERY CONFIGURATION, never on datapoints.

    An agent that returned no datapoints is an agent nobody invoked, which is a different
    fact from monitoring being off - failing a correctly-instrumented use case for being
    idle would be the worse error. The posture response keeps traffic in a separate field
    and no branch below reads it.
    """
    posture, outcome = _build_posture(ctx)
    if outcome is not None:
        return outcome
    mon = getattr(posture, "monitoring", None)
    if mon is None:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED, "The Build posture carries no monitoring join."
        )
    state = str(getattr(mon, "state", "") or "")
    total = getattr(mon, "agents_total", None)
    configured = getattr(mon, "delivery_configured", None)
    absent = getattr(mon, "delivery_absent", None)
    unknown = getattr(mon, "delivery_unknown", None)
    scope = f"{configured} of {total} agent(s) have CloudWatch log delivery configured."
    if state == "delivery-complete":
        return _met(scope)
    if state == "delivery-absent":
        return _unmet(
            scope,
            "No agent behind this use case has CloudWatch vended-log delivery configured, "
            "so its activity is not being recorded. Configure delivery on each runtime.",
        )
    if state == "delivery-partial":
        return _unmet(
            scope,
            f"{absent} agent(s) behind this use case have no CloudWatch log delivery, so "
            "the use case is only partly observable. Monitoring is a per-agent control, so "
            "a partial answer is a real gap rather than a rounding error.",
        )
    return _unmeasurable(
        UnmeasurableKind.PARTIAL_COVERAGE if unknown else UnmeasurableKind.NO_SIGNAL,
        getattr(mon, "note", None)
        or f"Log-delivery configuration could not be read for this use case ({state}).",
        observed=scope,
    )


# ───────── approvals and conditions: REQ-17, REQ-20, REQ-21, REQ-29 ─────────


def _approvals(ctx: "_Ctx"):
    read = ctx.signals.approvals(ctx.use_case_id)
    if not read.live:
        return None, _unmeasurable(
            read.kind or UnmeasurableKind.READ_FAILED,
            read.reason or "The approval store was not read.",
        )
    return read.response, None


def _conditions(ctx: "_Ctx"):
    read = ctx.signals.conditions(ctx.use_case_id)
    if not read.live:
        return None, _unmeasurable(
            read.kind or UnmeasurableKind.READ_FAILED,
            read.reason or "The conditions store was not read.",
        )
    return read.response, None


def _eval_mrm_review(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-17. A review by the body THIS gate names, from recorded decisions only."""
    resp, outcome = _approvals(ctx)
    if outcome is not None:
        return outcome
    bodies = list(getattr(resp, "decided_review_bodies", None) or [])
    auto = int(getattr(resp, "decided_auto", 0) or 0)
    unattributed = int(getattr(resp, "unattributed_decided", 0) or 0)
    floor = ""
    if auto:
        floor += (
            f" {auto} decision(s) were auto-approved without consulting the policy engine "
            "and are excluded from grading."
        )
    if unattributed:
        floor += (
            f" {unattributed} recorded decision(s) carry no use-case attribution, so this "
            "answer is a floor."
        )
    if bodies:
        return _met(f"Reviewed by: {', '.join(bodies)}.{floor}")
    if unattributed:
        return _unmeasurable(
            UnmeasurableKind.PARTIAL_COVERAGE,
            "No review is attributed to this use case, but recorded decisions exist that "
            "carry no attribution - one of them could be this use case's, so a zero here "
            f"is a floor rather than a measurement.{floor}",
        )
    return _unmet(
        f"No review body has recorded a decision for this use case.{floor}",
        "No committee review is recorded against this use case. Record the decision, or "
        "attribute an existing one to this use case.",
    )


def _eval_approval_record(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-20. `decision_recorded` is tri-state; None means the read could not answer."""
    resp, outcome = _approvals(ctx)
    if outcome is not None:
        return outcome
    recorded = getattr(resp, "decision_recorded", None)
    # TRI-STATE, AND IT WAS `bool(getattr(resp, "truncated", False))` UNTIL 2026-11-30.
    #
    # `live` IS CHECKED BY `_approvals` AND DOES NOT COVER THIS. That check establishes the
    # store ANSWERED; truncation is orthogonal - a read can succeed and still be capped,
    # which is the entire purpose of the flag. So a `False` default asserted "this read was
    # not capped" on no evidence, and if the field ever went missing a capped read would be
    # graded COMPLETE: `decision_recorded=False` would become a MEASURED UNMET against a use
    # case whose approval merely fell outside the page that was read.
    #
    # That is the exact failure the flag was introduced to prevent -
    # `govern_use_case_approval_service.py:83` records that a capped read produced "a false
    # UNMET" - so defaulting it to the value that permits one inverted its purpose.
    #
    # ANYTHING THAT IS NOT AN EXPLICIT BOOL IS UNKNOWN, not False. The old `bool(...)`
    # coercion turned `None`, `""` and a missing attribute all into "not truncated"; each of
    # those means the flag could not be read, and an unreadable completeness flag makes the
    # count a floor rather than a measurement.
    #
    # This is the ONE exception found by sweeping all 31 falsy `getattr` defaults in this
    # module. The other 30 are safe because `live` is checked first, so a falsy default
    # describes a read that genuinely succeeded. Only truncation sits outside what `live`
    # can tell you.
    truncated = getattr(resp, "truncated", None)
    if recorded is None or not isinstance(truncated, bool) or truncated:
        return _unmeasurable(
            UnmeasurableKind.PARTIAL_COVERAGE,
            getattr(resp, "note", None)
            or "The approval read was truncated, or whether it was truncated could not be "
            "read, so the absence of a decision cannot be asserted - a capped partition "
            "read makes a zero a floor.",
        )
    n = int(getattr(resp, "decided_recorded", 0) or 0)
    if recorded:
        return _met(f"{n} decision(s) recorded by an approver and attributed here.")
    auto = int(getattr(resp, "decided_auto", 0) or 0)
    note = (
        f" {auto} decision(s) exist but were auto-approved without the policy engine, so "
        "they are not an approver's decision."
        if auto
        else ""
    )
    return _unmet(
        f"No approver decision recorded for this use case.{note}",
        "No approve or deny has been recorded by an approver against this use case.",
    )


def _eval_conditions_set(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-21. An empty population is UNMET - outstanding work, not an absent obligation."""
    resp, outcome = _conditions(ctx)
    if outcome is not None:
        return outcome
    documented = getattr(resp, "documented", None)
    total = int(getattr(resp, "total", 0) or 0)
    if documented is None:
        return _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            getattr(resp, "note", None) or "The conditions store gave no verdict.",
        )
    if documented:
        return _met(f"{total} condition(s) documented for this use case.")
    return _unmet(
        "No approval conditions documented for this use case.",
        "No conditions are recorded against this use case. Record them, or record that "
        "none apply - an empty store is read as outstanding work, never as 'no conditions "
        "were imposed'.",
    )


def _eval_conditions_verified(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-29. NULL on an empty population, never True.

    THE PORTED DEFECT, REFUSED AT THE MODEL. The source computed
    `all(c['status'] == 'Active' for c in conditions) if conditions else True`, so a use
    case with no conditions PASSED. Here an empty population makes `all_verified` None and
    the response model cannot even be constructed with `all_verified=True, total=0`.
    """
    resp, outcome = _conditions(ctx)
    if outcome is not None:
        return outcome
    all_verified = getattr(resp, "all_verified", None)
    total = int(getattr(resp, "total", 0) or 0)
    verified = int(getattr(resp, "verified", 0) or 0)
    unverified = int(getattr(resp, "unverified", 0) or 0)
    if all_verified is None:
        return _unmeasurable(
            UnmeasurableKind.NO_POPULATION,
            "No conditions are recorded for this use case, so there is nothing to verify "
            "and no verdict to give. Deliberately NOT reported as satisfied: the platform "
            "this gate was ported from passed an empty population, which let every use "
            "case with no recorded conditions clear 'all conditions verified'.",
        )
    if all_verified:
        return _met(f"All {total} condition(s) verified.")
    return _unmet(
        f"{verified} of {total} condition(s) verified.",
        f"{unverified} condition(s) remain unverified. Verify them, with the verifier and "
        "date recorded.",
    )


def _eval_service_approval(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-22. The service-approval store's own three-valued verdict, mapped straight.

    `granted` -> MET, `not-granted` -> UNMET (a MEASURED absence), `unknown` ->
    UNMEASURABLE. The mapping is deliberately a pass-through: the store already distinguishes
    six unmeasured states from a measured negative, and re-deriving that here would be a
    second opinion on a question its own module has already answered more carefully.

    WHAT THIS REFUSES TO DO is read `RunStatus.COMPLETED` as an approval. A completed run
    whose report says REQUIRES REMEDIATION is byte-identical on the row to an approved one,
    so status-as-verdict would reproduce this requirement's own ported defect - asserting the
    approval from the stage it is meant to be evidence for - through a new mechanism. The
    accessor parses the report; this evaluator must not second-guess it with the status.
    """
    read = ctx.signals.service_approval(ctx.use_case_id)
    if read.response is None:
        return _unmeasurable(
            read.kind or UnmeasurableKind.READ_FAILED,
            read.reason or "The service-approval store was not read.",
        )
    resp = read.response
    verdict = str(getattr(getattr(resp, "verdict", None), "value", "") or "")
    observed = getattr(resp, "observed", None) or getattr(resp, "claim", None)
    note = getattr(resp, "note", None)

    if verdict == "granted":
        caveat = getattr(resp, "does_not_claim", None)
        sentence = observed or "A service approval is attributed to this use case."
        if caveat:
            sentence = f"{sentence} This does not claim: {caveat}"
        return _met(sentence)
    if verdict == "not-granted":
        return _unmet(
            observed or "No granted service approval is attributed to this use case.",
            "Attribute a service-approval run to this use case and have it reach a granting "
            "report verdict. The store answered and no current attributed run grants, so "
            "this is a measured absence rather than an unread signal."
            + (f" {note}" if note else ""),
        )
    # `unknown`, and the store names which of its six unmeasured states produced it.
    return _unmeasurable(
        UnmeasurableKind.READ_FAILED,
        note
        or getattr(resp, "does_not_claim", None)
        or "The service-approval state could not be determined for this use case.",
    )


def _eval_business_justification(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-05. A business case ATTRIBUTED to this use case, carrying a description.

    THREE OUTCOMES, AND THE MIDDLE ONE IS WHY THIS IS NOT A BOOLEAN:

      * store unreadable                  -> UNMEASURABLE. Not "no business case".
      * store read, nothing attributed    -> UNMET. A MEASURED absence, and actionable:
                                             somebody can attribute one in Plan.
      * attributed, empty description     -> UNMET, named as a SHELL rather than counted.
                                             "Documented" is the entire claim this
                                             requirement makes; a record with no narrative
                                             does not support it.
      * attributed, with a description    -> MET.

    WHAT MET DOES NOT CLAIM, stated in the verdict rather than here: that anyone judged the
    justification ADEQUATE, or that its numbers are right. This grades documentation, not
    quality - the same attestation-not-inspection limit the artefact store carries. Grading
    adequacy would mean inventing a stricter control than the operator's table states, which
    is the REQ-14 lesson in this same file.
    """
    read = ctx.signals.business_cases(ctx.use_case_id)
    if read.matched is None or not read.live:
        return _unmeasurable(
            read.kind or UnmeasurableKind.READ_FAILED,
            read.reason or "The business-case store was not read.",
        )
    if not read.matched:
        return _unmet(
            "No business case is attributed to this use case.",
            "Attribute a business case to this use case in Plan - the business-case drawer "
            "carries a use-case selector. The store answered and holds none for this use "
            "case, so this is a measured absence rather than an unread signal.",
        )
    # Prefer a record that actually carries documentation, so one shell among several
    # cannot mask a real case.
    described = [
        bc for bc in read.matched
        if str(getattr(bc, "description", "") or "").strip()
    ]
    total = len(read.matched)
    if not described:
        return _unmet(
            f"{total} business case(s) attributed to this use case, none carrying a "
            f"description.",
            "The attributed business case has an empty description, so there is no "
            "documented justification to read. Record the justification on the case - "
            "attribution alone does not document anything.",
        )
    extra = f" ({total} attributed, {len(described)} with a description)" if total > 1 else ""
    return _met(
        f"A business case is attributed to this use case and carries a description{extra}. "
        "This records that a justification was WRITTEN DOWN; nobody has judged whether it "
        "is adequate, and its figures are not checked against anything here."
    )


def _artefact_signal(ctx: "_Ctx", kind: ArtefactKind):
    """One kind's signal off the shared per-use-case read, or an outcome explaining why not.

    Returns `(signal, None)` or `(None, outcome)`, matching `_conditions` and `_approvals`.
    """
    read = ctx.signals.artefacts(ctx.use_case_id)
    if not read.live:
        return None, _unmeasurable(
            read.kind or UnmeasurableKind.READ_FAILED,
            read.reason or "The artefact store was not read.",
        )
    signals = list(getattr(read.response, "signals", None) or [])
    match = next((s for s in signals if getattr(s, "kind", None) == kind), None)
    if match is None:
        # The response is contracted to carry ALL FOUR kinds whatever the verdicts, so a
        # missing one is a CONTRACT BREACH in the store, not an absent artefact. Graded
        # unmeasurable rather than unmet: reporting "no threat model recorded" because the
        # response lost the field would be a finding about our own serialization.
        return None, _unmeasurable(
            UnmeasurableKind.READ_FAILED,
            f"The artefact store answered but returned no {kind.value} signal. The response "
            "is contracted to carry every kind, so this is a defect in the read rather than "
            "a statement about this use case.",
        )
    return match, None


def _eval_artefact(spec: GateRequirementSpec, ctx: "_Ctx", kind: ArtefactKind) -> "_Outcome":
    """REQ-10/11/12/27. The store's three-valued verdict, mapped exactly as it specifies.

    `recorded` -> MET, `absent` -> UNMET, `unknown` -> UNMEASURABLE. The third arm is the
    whole point: collapsing `unknown` into `absent` would report a use case as having no
    threat model whenever the store is unreadable, which is a control finding manufactured
    out of an outage.

    MET CARRIES THE DISCLAIMER WITH IT. A record is an attestation that a named person said
    the artefact exists on a stated date - not that it is complete, reviewed, or current. So
    the kind's own `what_a_record_does_not_prove` travels into the observed sentence rather
    than living in a docstring, because the operator reading the tick is the person who
    needs it.
    """
    signal, outcome = _artefact_signal(ctx, kind)
    if outcome is not None:
        return outcome
    verdict = getattr(signal, "verdict", None)
    observed = getattr(signal, "observed", None)
    kind_spec = ARTEFACT_KIND_SPECS_BY_KIND.get(kind)
    label = getattr(kind_spec, "label", kind.value)
    if verdict is ArtefactVerdict.RECORDED:
        caveat = getattr(kind_spec, "what_a_record_does_not_prove", None)
        sentence = observed or f"A {label.lower()} is recorded for this use case."
        if caveat:
            sentence = f"{sentence} This is an attestation, not an inspection: {caveat}"
        return _met(sentence)
    if verdict is ArtefactVerdict.ABSENT:
        return _unmet(
            observed or f"No {label.lower()} is recorded for this use case.",
            f"Record the {label.lower()} against this use case, with who produced it and "
            "when. The store answered and holds nothing, so this is a MEASURED absence "
            "rather than an unread signal.",
        )
    # `unknown` - the store could not be read, or the anchor was malformed.
    return _unmeasurable(
        UnmeasurableKind.READ_FAILED,
        getattr(signal, "note", None)
        or f"The {label.lower()} signal could not be determined for this use case.",
    )


def _eval_threat_model(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    """REQ-10, plus the LENS the threat model was produced under.

    WHY THIS ONE IS SPECIALIZED AND THE OTHER THREE ARE NOT. `method` is on every
    `ArtefactRecord`, but it only carries a governance claim for a threat model: "an
    architecture document produced under STRIDE" is not a meaningful sentence, whereas which
    lens a threat model used determines what it can be expected to have found. MAESTRO and
    STRIDE are agent- and application-level lenses; an AWS or customer control framework
    (CCMv4 / Lightning Lane, NIST 800-53, CIS, ISO 27001) is equally valid and finds
    different things. An operator reading a tick that says only "a threat model is recorded"
    cannot tell which, and the record already knows.

    THE VERDICT IS NOT AFFECTED BY THE LENS, DELIBERATELY. A threat model recorded with no
    declared lens stays MET. Downgrading it to unmeasurable was the obvious alternative and
    it is wrong twice: it would regress every record written before `method` was asked for,
    and this file's own argument for wiring this stage at all applies - "an unmeasurable
    requirement is not a stronger control than an attested one, it is an absent one". So the
    lens is PUBLISHED, never gated. Making a lens mandatory is a policy decision (plausibly
    tier-conditional) and belongs in the gate table as its own requirement, not smuggled in
    here as a side effect of reporting.

    WHAT THIS STILL DOES NOT DO: read the lens. Nothing extracts the referenced standard's
    objectives or checks the threat model against them, so this reports PROVENANCE and never
    COVERAGE. `service_approval/plugin`'s `map-parse-framework` skill already normalizes a
    customer-provided xlsx/json/md framework into `framework_objectives[]` and bundles
    `CCMv4_LightningLane.xlsx`, but that pipeline feeds service approval and nothing joins it
    to this store. `lens_reference` is the prerequisite for that join, not the join.
    """
    outcome = _eval_artefact(spec, ctx, ArtefactKind.THREAT_MODEL)
    if outcome.verdict is not RequirementVerdict.MET:
        # An absent or unreadable threat model has no lens to report, and appending "no lens
        # declared" to an UNMET would read as a second, separate finding.
        return outcome

    signal, _ = _artefact_signal(ctx, ArtefactKind.THREAT_MODEL)
    record = getattr(signal, "current", None) if signal is not None else None
    lens = (getattr(record, "method", None) or "").strip()
    lens_ref = (getattr(record, "lens_reference", None) or "").strip()

    if not lens:
        # NOT "no lens was used". The field was not filled in, and those are different
        # statements - the same distinction this module enforces everywhere else between a
        # measured absence and an unread signal.
        suffix = (
            " No lens is declared on the record, so WHICH threat-modelling standard was "
            "applied is not recorded. That is a gap in the record, not evidence that no "
            "standard was followed."
        )
    elif lens_ref:
        suffix = (
            f" Declared lens: {lens}, published at {lens_ref}. Both are DECLARED by whoever "
            "recorded them - nothing reads the lens or checks the threat model against its "
            "objectives, so this is provenance and not coverage."
        )
    else:
        suffix = (
            f" Declared lens: {lens}, with no reference to where that lens is published. "
            "Declared by whoever recorded it and not checked against anything."
        )

    return _met(f"{outcome.observed or ''}{suffix}".strip())


def _eval_architecture(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    return _eval_artefact(spec, ctx, ArtefactKind.ARCHITECTURE)


def _eval_dependencies(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    return _eval_artefact(spec, ctx, ArtefactKind.DEPENDENCY_MAP)


def _eval_drift_baseline(spec: GateRequirementSpec, ctx: "_Ctx") -> "_Outcome":
    return _eval_artefact(spec, ctx, ArtefactKind.DRIFT_BASELINE)


_EVALUATORS = {
    "name": _eval_name,
    "owner": _eval_owner,
    "risk": _eval_risk_tier,
    # ADDED 2026-12-01. Was absent, so REQ-09 fell through to the no-evaluator path and
    # reported "nothing was read" - which was honest while there was nothing to read.
    "security_requirements": _eval_security_requirements,
    "guardrails_active": _eval_guardrails,
    "cloudtrail_active": _eval_cloudtrail,
    "no_incidents": _eval_no_incidents,
    "eval_score": _eval_eval_score,
    "safety_score": _eval_safety_score,
    "test_cases": _eval_test_cases,
    # REQ-28, wired 2026-11-30. Reads the SAME evaluation store as the three above, joined
    # to the revalidation anchor the tiering service already publishes - so it is a date
    # comparison over two existing reads rather than a new signal.
    "reval_eval": _eval_reval_eval,
    # REQ-18, wired 2026-11-30. Calls `use_case_evidence`, a read the compliance workstream
    # built AS this requirement's entry point and which had no caller. Deliberately does NOT
    # use `spec.threshold` (5) - see the evaluator.
    "evidence_complete": _eval_evidence_complete,
    "model": _eval_declared_model,
    "deploymentRegions": _eval_declared_regions,
    "dataClassifications": _eval_declared_classifications,
    "frameworks": _eval_declared_frameworks,
    "fair_lending": _eval_fair_lending,
    "iam_configured": _eval_iam_configured,
    "monitoring_active": _eval_monitoring_active,
    "mrm_review": _eval_mrm_review,
    "approval_record": _eval_approval_record,
    "conditions_set": _eval_conditions_set,
    "conditions_verified": _eval_conditions_verified,
    # +4 on 2026-11-25, the artefact store. These close the last ZERO stage: Threat Modeled
    # had three requirements and no signal for any of them.
    # +1 on 2026-11-29. REQ-05's blocker was CLOSED BY BUILDING THE MISSING WRITER - a
    # use-case picker in the business-case drawer - not by discovering the blocker was wrong.
    #
    # THIS COMMENT SAID THE OPPOSITE UNTIL 2026-11-30 AND IT WAS THE THIRD COPY OF ONE
    # ERROR. It read "REQ-05's blocker was REFUTED, not closed: a rendered writer already
    # existed". That came from an inventory pass that read the WORKTREE, where the writer
    # existed only as another agent's uncommitted diff; `git show HEAD:<file>` returned zero
    # occurrences in both the drawer and its offline store. The correction landed in
    # `models/govern_use_case_gates.py` and in `tests/test_govern_use_case_gates.py` and
    # MISSED THIS FILE - which is the "fix every artefact, not just the one you noticed"
    # rule failing inside the very change that documented it. Found by a parity audit
    # reading all three copies against each other, not by any test.
    "businessJustification": _eval_business_justification,
    # +1 on 2026-11-30. The anchor was added to the service-approval store, closing a wiring
    # gap in a feature that already existed - a different finding from a missing store.
    "service_approval": _eval_service_approval,
    "threat_model": _eval_threat_model,
    "architecture": _eval_architecture,
    "dependencies": _eval_dependencies,
    "drift_baseline": _eval_drift_baseline,
}
