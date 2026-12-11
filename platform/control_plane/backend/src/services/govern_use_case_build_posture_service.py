"""Per-use-case BUILD posture — mechanism. See models/govern_use_case_build_posture.py
for the obligation, the state vocabularies, and why least privilege is not claimable.

WHAT THIS READS, AND WHAT IT DELIBERATELY DOES NOT ADD
-----------------------------------------------------
Three signals, and the headline is how little new I/O they cost:

  THE AGENT->USE-CASE JOIN   `services/use_case_agent_join.resolve_agents_by_use_case`,
                             the same body `govern_use_case_portfolio_service.
                             _agents_by_use_case` now delegates to. ZERO new calls -
                             it is the existing fleet read.

  THE EXECUTION ROLE         Read off the fleet rows' `execution_role_arn`, which
                             `govern_fleet_service` now carries. ZERO new calls: both
                             enrichers were ALREADY calling the describe that returns it
                             (`bedrock-agent:GetAgent` -> `agentResourceRoleArn`,
                             `GetAgentRuntime` -> `roleArn`) and discarding the field.
                             This is the correction worth knowing:
                             `govern_inventory_gate_service._resolve_roles` pays one EXTRA
                             call per agent for the same answer, and
                             `_NOT_OBSERVABLE["Read-only allow-list"]`'s remedy ("Carry
                             each agent's execution-role ARN on the fleet join") reads as
                             if a new read were needed. It was not. It was a field being
                             thrown away.

  THE ROLE'S PERMISSIONS     NEW I/O, and the only new I/O here:
                             `iam:ListAttachedRolePolicies` + `ListRolePolicies` + the
                             document fetches, ONCE PER DISTINCT ROLE rather than per
                             agent. On the reference estate that is 18 roles for 38
                             agents, and for a single use case it is typically one or two.

  MONITORING CONFIG          `GovernAgentCoreService.get_observability_setup()`, one call
                             set for the whole response regardless of agent count.

  KILL-SWITCH REACH          `cached_fleet_killswitch_armability`, TTL-cached at 900s and
                             already consumed by two posture surfaces, so a warm cache
                             costs nothing and a cold one is shared with them.

ARMED-NESS IS FREE, which is why it is here at all. `GovernAgentKillSwitchService.state()`
costs resolve_execution_role + ListRolePolicies PER AGENT. This service already holds the
role (from the fleet join) and already calls ListRolePolicies (for the permissions read),
so "is the deny policy on this role right now" is one membership test on a list it has in
hand. No per-agent call was added for it.

THE LATENCY RULE THIS MODULE IS BUILT AROUND
--------------------------------------------
The fleet read is ~38-66s cold, two AWS calls per agent. So EVERY read here sits behind
`include_live_signals`, exactly as `/{use_case_id}/readiness` and `/{use_case_id}/evidence`
do, and with the flag off every join returns `not-requested` - which is an UNKNOWN and NOT
a measured absence. Nothing here may ever be on a page's arrival path. Each of the three
signals ALSO degrades independently, because they need three different IAM grants and a
single `live` would leave a reader unable to tell which one is missing.

WHY IT DOES NOT TOUCH THE GATE TABLE OR THE POSTURE SERVICE
-----------------------------------------------------------
`models/govern_use_case_gates.py` and `govern_use_case_control_posture_service.py` are the
serialization point across several workstreams. This module therefore publishes SIGNALS
and never verdicts: no method here returns met/unmet or in-place/not-in-place. What a
signal means for REQ-24, REQ-25 or "Stop-all" is the gate table's decision.
"""

from __future__ import annotations

import logging
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Set, Tuple

from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.agent_id import strip_fleet_agent_id
from core.aws_paging import DENIAL_CODES
from core.execution_role_reading import ROLE_ABSENT, ROLE_PRESENT
from core.region_config import control_region, get_governed_regions
from core.ttl_cache import get_or_load
from core.use_case_scope import AGENT_USE_CASE_TAG, normalize_uc_id
from models.govern_use_case_build_posture import (
    LEAST_PRIVILEGE_CLAIM,
    KillSwitchReach,
    LeastPrivilegeVerdict,
    MonitoringState,
    STATE_AGENTS_UNKNOWN,
    STATE_NO_AGENTS,
    STATE_NOT_REQUESTED,
    STATE_UNAVAILABLE,
    UseCaseAgentMonitoring,
    UseCaseBuildPostureResponse,
    UseCaseKillSwitchAgent,
    UseCaseKillSwitchJoin,
    UseCaseMonitoringJoin,
    UseCaseRoleFinding,
    UseCaseRoleJoin,
)
from models.govern_use_case_portfolio import JoinCoverage
from services.use_case_agent_join import (
    AgentUseCaseJoin,
    not_requested_join,
    resolve_agents_by_use_case,
)

logger = logging.getLogger(__name__)

#: TTL for a whole build-posture response. Matches `govern_inventory_gate_service._TTL`
#: deliberately: both sit on the same agents population, and two different freshness
#: windows over one estate is how two surfaces come to disagree on the same screen.
_TTL = 120

#: Distinct-role cap and wall-clock budget for the permissions read. A cap alone is not
#: enough - 40 roles against a throttling account can still blow a request budget - so
#: whatever is not reached is reported UNREADABLE and drops the verdict to UNKNOWN rather
#: than being extrapolated from the roles that fitted.
_ROLE_MAX = 40
_ROLE_BUDGET_S = 25.0
_ROLE_WORKERS = 8

#: Cap on the per-agent CloudWatch traffic probe. TRAFFIC ONLY - it grades nothing (see
#: `traffic_is_not_the_control`), so it is the first thing to give up on. 3 CloudWatch
#: calls per agent, hence the low cap and the short budget.
_TRAFFIC_MAX_AGENTS = 12
_TRAFFIC_BUDGET_S = 10.0

#: Published list bounds. `action_count` carries the true total, so truncating the display
#: lists loses nothing an operator needs and keeps an unbounded policy out of a response.
_MAX_WILDCARD_SHOWN = 12
_MAX_SENSITIVE_SHOWN = 12
_MAX_RESOURCE_SHOWN = 4


@dataclass
class _RolePermissions:
    """One role's effective grants, as read. Every absence here is explained, not implied."""

    role_name: str
    actions: Set[str] = field(default_factory=set)
    wildcards: Set[str] = field(default_factory=set)
    sensitive: Set[str] = field(default_factory=set)
    resources: Set[str] = field(default_factory=set)
    policies_read: int = 0
    policies_unreadable: int = 0
    #: None when ListRolePolicies never answered, so the kill-switch state is UNKNOWN.
    killswitch_armed: Optional[bool] = None
    #: True only when BOTH list calls answered. False means `actions` is not a statement
    #: about this role - it may be empty because we could not look.
    listed: bool = False
    error_code: Optional[str] = None
    denied: bool = False

    @property
    def source(self) -> str:
        if self.listed:
            return "iam:ListAttachedRolePolicies+ListRolePolicies"
        if self.denied:
            return f"denied:{self.error_code or 'AccessDenied'}"
        if self.error_code:
            return f"error:{self.error_code}"
        return "not-read"


class GovernUseCaseBuildPostureService:
    """The three Build-side per-use-case joins: role, monitoring, kill-switch reach."""

    def __init__(
        self,
        region: Optional[str] = None,
        fleet: Any = None,
        agentcore: Any = None,
        killswitch_region: Optional[str] = None,
    ) -> None:
        # TIER 2 - the GOVERNED fleet, never AVA's own control-plane region, and getting
        # these backwards fails SILENTLY (core/region_config.py): the wrong region returns
        # a smaller or empty inventory rather than raising, so this surface would report a
        # use case with no agents, no roles and no monitoring gap, every badge green.
        if region:
            self.region = region
        else:
            governed = get_governed_regions()
            self.region = governed[0] if governed else control_region()
        self._fleet = fleet
        self._agentcore = agentcore
        self._killswitch_region = killswitch_region or self.region

    # ───────────────────────────── lazily wired deps ─────────────────────────────
    #
    # IMPORTED AT CALL TIME, not at module import. `govern_fleet_service` and
    # `govern_agentcore_service` are large and are reached by most of Govern; importing
    # them at module scope here would put this module in their import cycle and make a
    # rename in either one a start-up failure for the whole app rather than a degraded
    # limb on this surface. Same arrangement `_tier_approver_for` uses in the gate service.

    @property
    def fleet(self):
        if self._fleet is None:
            try:
                from services.govern_fleet_service import GovernFleetService

                self._fleet = GovernFleetService(region=self.region)
            except Exception:  # noqa: BLE001 - a missing dep is a coverage gap, not a 500
                logger.warning("fleet service unavailable for build posture", exc_info=True)
        return self._fleet

    @property
    def agentcore(self):
        if self._agentcore is None:
            try:
                from services.govern_agentcore_service import GovernAgentCoreService

                self._agentcore = GovernAgentCoreService(region=self.region)
            except Exception:  # noqa: BLE001
                logger.warning("agentcore service unavailable for build posture", exc_info=True)
        return self._agentcore

    # ───────────────────────────── public surface ─────────────────────────────

    def get_build_posture(
        self, use_case_id: str, *, include_live_signals: bool = False
    ) -> Optional[UseCaseBuildPostureResponse]:
        """The three Build joins for ONE use case. `None` for a malformed id.

        Returns None - not an empty response - when `use_case_id` does not normalize to a
        `uc-` anchor, so the route can answer 404 for a malformed id rather than reporting
        an empty posture for a use case that was never asked about. "That is not an id" and
        "that use case has nothing built" are different answers.

        A use case the registry does not list is NOT distinguished here: this service reads
        the fleet, not the registry, so it cannot tell an unregistered anchor from a
        registered one with no agents. The route composes that check.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return None
        if not include_live_signals:
            return self._not_requested(uc_id)
        result, cached_at = get_or_load(
            f"uc-build-posture:{self.region}:{uc_id}",
            _TTL,
            lambda: self._load_one(uc_id),
            should_cache=lambda r: r.live,
        )
        return _stamp_cache_age(result, cached_at)

    def get_portfolio_build_posture(
        self, *, include_live_signals: bool = False
    ) -> Dict[str, UseCaseBuildPostureResponse]:
        """Every use case with at least one attributed agent, from ONE fleet read.

        THE REASON THIS EXISTS alongside the per-use-case accessor: the fleet read is the
        expensive part and it is not per use case, so a board sweeping N use cases through
        `get_build_posture` would pay it N times. The role permissions read is deduplicated
        across the whole board too - a role shared by three use cases is read once.

        Use cases with no attributed agent are ABSENT from the result, which the caller must
        read as "no agent carries this use case's tag", not as a failed lookup. The caller
        already holds the registry; intersecting is its job, and inventing a row here for
        every registered id would make this response's size a function of the registry
        rather than of what was measured.
        """
        if not include_live_signals:
            return {}
        result, cached_at = get_or_load(
            f"uc-build-posture:board:{self.region}",
            _TTL,
            self._load_board,
            should_cache=lambda r: any(v.live for v in r.values()),
        )
        return {k: _stamp_cache_age(v, cached_at) for k, v in result.items()}

    # ───────────────────────────── loaders ─────────────────────────────

    def _not_requested(self, uc_id: str) -> UseCaseBuildPostureResponse:
        """Every join in `not-requested`. The honest shape when the flag is off.

        ONE note, repeated into each join, naming the LATENCY reason and the flag. A reader
        who sees `agents: []` with no explanation treats it as the answer, and this response
        is specifically the one that is not an answer.
        """
        note = (
            "The AWS fleet was not read for this request, so which agents belong to this "
            "use case - and therefore its execution roles, its monitoring configuration "
            "and whether the kill switch reaches it - is UNKNOWN. This is NOT zero agents "
            "and NOT an absence of controls. The fleet read is ~38-66s cold (two AWS calls "
            "per agent), so it is off by default; pass include_live_signals=true to measure "
            "it."
        )
        join = not_requested_join(note)
        coverage = join.coverage
        return UseCaseBuildPostureResponse(
            use_case_id=uc_id,
            role=UseCaseRoleJoin(
                state=STATE_NOT_REQUESTED,
                coverage=coverage,
                live=False,
                source=STATE_NOT_REQUESTED,
                note=note,
                least_privilege_verdict=LeastPrivilegeVerdict.UNKNOWN,
                least_privilege_claim=LEAST_PRIVILEGE_CLAIM,
            ),
            monitoring=UseCaseMonitoringJoin(
                state=STATE_NOT_REQUESTED,
                coverage=coverage,
                live=False,
                source=STATE_NOT_REQUESTED,
                note=note,
            ),
            killswitch=UseCaseKillSwitchJoin(
                state=STATE_NOT_REQUESTED,
                coverage=coverage,
                live=False,
                source=STATE_NOT_REQUESTED,
                note=note,
            ),
            agents=[],
            agent_coverage=coverage,
            live=False,
            source=STATE_NOT_REQUESTED,
            note=note,
        )

    def _load_one(self, uc_id: str) -> UseCaseBuildPostureResponse:
        join = resolve_agents_by_use_case(self.fleet)
        board = self._build(join, {uc_id})
        return board.get(uc_id) or self._empty_for(uc_id, join)

    def _load_board(self) -> Dict[str, UseCaseBuildPostureResponse]:
        join = resolve_agents_by_use_case(self.fleet)
        return self._build(join, set(join.by_use_case))

    # ───────────────────────────── the build ─────────────────────────────

    def _build(
        self, join: AgentUseCaseJoin, wanted: Set[str]
    ) -> Dict[str, UseCaseBuildPostureResponse]:
        """Compose the three joins for `wanted`, sharing every read across them."""
        if not join.live:
            return {
                uc_id: self._empty_for(uc_id, join) for uc_id in sorted(wanted)
            }

        # EVERY DISTINCT ROLE ACROSS THE WHOLE FLEET, not just the wanted use cases'. The
        # fleet-wide set is what `role_exclusive` is decided against: a role looks exclusive
        # to a use case right up until you look at the agents outside it.
        occupancy = _role_occupancy(join)
        wanted_roles = {
            arn
            for uc_id in wanted
            for a in join.by_use_case.get(uc_id, [])
            if (arn := a.get("execution_role_arn"))
        }
        permissions, perms_note = self._read_role_permissions(sorted(wanted_roles))
        delivery, delivery_note = self._read_delivery()
        armability, arm_note = self._read_armability()

        out: Dict[str, UseCaseBuildPostureResponse] = {}
        for uc_id in sorted(wanted):
            agents = join.by_use_case.get(uc_id, [])
            if not agents:
                # THROUGH `_empty_for`, NOT through the three joins with an empty list.
                # Each join already answers `no-agents` for an empty list, but the
                # TOP-LEVEL note would then come from `join.coverage.note` - which is None
                # for a complete read. So a use case nobody has built reported
                # `agents: []` with no explanation at all, which is the exact defect this
                # module is organised against: a reader treats an unexplained empty list
                # as the answer. Caught by a test asserting the measured-zero sentence.
                out[uc_id] = self._empty_for(uc_id, join)
                continue
            role = self._role_join(uc_id, agents, join, occupancy, permissions, perms_note)
            monitoring = self._monitoring_join(agents, join, delivery, delivery_note)
            killswitch = self._killswitch_join(
                agents, join, armability, permissions, arm_note
            )
            out[uc_id] = UseCaseBuildPostureResponse(
                use_case_id=uc_id,
                role=role,
                monitoring=monitoring,
                killswitch=killswitch,
                agents=[_name(a) for a in agents],
                agent_coverage=join.coverage,
                # A FLOOR, and useless alone: true once ANY of the three measured. The
                # three `state` fields are the answer; this exists only so a caller can
                # skip a response in which nothing at all was read.
                live=bool(role.live or monitoring.live or killswitch.live),
                source=f"aws-resource-tag:{AGENT_USE_CASE_TAG}",
                note=join.coverage.note if join.coverage else None,
            )
        return out

    def _empty_for(
        self, uc_id: str, join: AgentUseCaseJoin
    ) -> UseCaseBuildPostureResponse:
        """The response for a use case whose agents could not be resolved, or has none.

        TWO DIFFERENT STATES THROUGH ONE CONSTRUCTOR, and the discriminator is
        `join.live`: a completed tag read with no match is `no-agents`, a MEASURED zero
        and the correct answer for a use case nobody has built. A failed read is
        `agents-unknown`. Both produce an empty `agents` list, and only the state tells
        them apart - which is precisely why the state field exists.
        """
        state = STATE_NO_AGENTS if join.live else STATE_AGENTS_UNKNOWN
        coverage = join.coverage or JoinCoverage(
            source="unavailable", complete=False, measured=0, unmeasured=0,
            note="No coverage was computed for the agent join.",
        )
        note = (
            (
                f"No agent carries an `{AGENT_USE_CASE_TAG}` tag naming {uc_id}, and the "
                "tag read COMPLETED, so this is a measured zero: nothing has been built "
                "for this use case yet. Its roles, monitoring and kill-switch reach are "
                "therefore not absent controls - there is nothing for them to apply to."
            )
            if join.live
            else (
                coverage.note
                or "The fleet could not be read, so this use case's agents are unknown."
            )
        )
        return UseCaseBuildPostureResponse(
            use_case_id=uc_id,
            role=UseCaseRoleJoin(
                state=state, coverage=coverage, live=False, source=state, note=note,
                agents_total=0 if join.live else None,
            ),
            monitoring=UseCaseMonitoringJoin(
                state=state, coverage=coverage, live=False, source=state, note=note,
                agents_total=0 if join.live else None,
            ),
            killswitch=UseCaseKillSwitchJoin(
                state=state, coverage=coverage, live=False, source=state, note=note,
                agents_total=0 if join.live else None,
            ),
            agents=[],
            agent_coverage=coverage,
            live=False,
            source=state,
            note=note,
        )

    # ───────────────────────────── signal 1: roles ─────────────────────────────

    def _read_role_permissions(
        self, role_arns: List[str]
    ) -> Tuple[Dict[str, _RolePermissions], Optional[str]]:
        """Effective grants per DISTINCT role, bounded. `{role_name: _RolePermissions}`.

        ONE READ PER ROLE, NOT PER AGENT - 18 roles for 38 agents on the reference estate,
        and a role shared across use cases is read once for the whole board.

        Bounded by a count cap AND a monotonic deadline, with per-role failures COUNTED
        rather than collapsed into an empty result. Same shape as `_resolve_roles` in the
        inventory gate and `_load_scp_policies` in the governance service: a systematic
        denial here must leave a trace, not produce a fleet where every role reads as
        granting nothing - which is the reassuring direction and therefore the dangerous
        one.
        """
        from core.execution_role_reading import role_name_from_arn

        notes: List[str] = []
        by_name: Dict[str, _RolePermissions] = {}
        if not role_arns:
            return by_name, None

        to_read = role_arns[:_ROLE_MAX]
        deferred = role_arns[_ROLE_MAX:]
        if deferred:
            notes.append(
                f"The execution-role permissions read is capped at {_ROLE_MAX} distinct "
                f"role(s) per request and {len(deferred)} fell outside it, so their grants "
                "are UNKNOWN and no least-privilege verdict can be given for them."
            )

        deadline = time.monotonic() + _ROLE_BUDGET_S
        try:
            iam = aws_clients.client("iam", self.region)
        except Exception as exc:  # noqa: BLE001
            logger.warning("IAM client unavailable for build posture", exc_info=True)
            return by_name, (
                f"No IAM client could be built ({type(exc).__name__}), so no role's grants "
                "were read. Every least-privilege verdict is UNKNOWN, not clean."
            )

        names = [n for arn in to_read if (n := role_name_from_arn(arn))]
        skipped = len(to_read) - len(names)
        if skipped:
            notes.append(
                f"{skipped} execution-role value(s) were not IAM role ARNs, so no role name "
                "could be derived and their grants are UNKNOWN. The value is not guessed at."
            )
        if not names:
            return by_name, " ".join(notes) if notes else None

        timed_out = False

        def _one(role_name: str) -> _RolePermissions:
            if time.monotonic() >= deadline:
                return _RolePermissions(role_name=role_name, error_code="Deadline")
            return self._read_one_role(iam, role_name)

        with ThreadPoolExecutor(max_workers=min(_ROLE_WORKERS, len(names))) as pool:
            for perms in pool.map(_one, names):
                by_name[perms.role_name] = perms
                if perms.error_code == "Deadline":
                    timed_out = True

        if timed_out:
            notes.append(
                f"The execution-role permissions read hit its {int(_ROLE_BUDGET_S)}s budget, "
                "so some roles' grants are UNKNOWN - not clean."
            )
        failures = sorted(
            {p.error_code for p in by_name.values() if p.error_code and not p.listed}
        )
        if failures:
            # COUNTED and disclosed. A silent systematic denial here presents as a fleet
            # in which no role over-grants, with no stated cause - a false all-clear.
            notes.append(
                f"{len(failures)} distinct IAM error code(s) while reading role grants "
                f"({', '.join(failures)}). Error codes only - an AccessDenied message quotes "
                "the caller's own role ARN, which carries the account id."
            )
        return by_name, " ".join(notes) if notes else None

    def _read_one_role(self, iam, role_name: str) -> _RolePermissions:
        """Attached + inline Allow grants for one role, plus its kill-switch engagement.

        THE `listed` CONTRACT IS LOAD-BEARING, and it is the same one
        `govern_model_enforcement_service._role_policy_documents` documents: if a LIST call
        fails we do not know what policies exist, so an empty `actions` must read as UNKNOWN
        and never as "this role grants nothing". Returning the reassuring shape on a failed
        list is how a role with `*` on `*` comes to look compliant.

        `killswitch_armed` rides along because `ListRolePolicies` is already being called -
        the deny policy is an INLINE policy, so its presence is a membership test on a list
        this method has in hand. `GovernAgentKillSwitchService.state()` would cost a
        resolve + a second list, per agent.
        """
        from services.govern_agent_killswitch_service import KILLSWITCH_POLICY_NAME
        from services.govern_iam_service import (
            _extract_allow,
            _fetch_managed_policy,
            _is_sensitive,
        )

        perms = _RolePermissions(role_name=role_name)
        try:
            attached = iam.list_attached_role_policies(RoleName=role_name).get(
                "AttachedPolicies"
            ) or []
            inline = iam.list_role_policies(RoleName=role_name).get("PolicyNames") or []
        except (BotoCoreError, ClientError) as e:
            code = _error_code(e)
            perms.error_code = code
            perms.denied = code in DENIAL_CODES
            return perms

        perms.listed = True
        # The deny policy is inline, so this list answers it. True/False here are both
        # MEASURED; None survives only when the list above failed, which returned already.
        perms.killswitch_armed = KILLSWITCH_POLICY_NAME in inline

        documents: List[Tuple[str, Any]] = []
        for pol in attached:
            arn = pol.get("PolicyArn")
            if not arn:
                perms.policies_unreadable += 1
                continue
            try:
                actions, resources = _fetch_managed_policy(iam, arn)
                documents.append(("managed", (actions, resources)))
            except (BotoCoreError, ClientError):
                # ONE unreadable document makes the whole role's verdict UNKNOWN: the
                # document we could not read may be the one granting `*`.
                perms.policies_unreadable += 1
        for name in inline:
            try:
                doc = iam.get_role_policy(RoleName=role_name, PolicyName=name).get(
                    "PolicyDocument"
                )
                documents.append(("inline", _extract_allow(doc)))
            except (BotoCoreError, ClientError):
                perms.policies_unreadable += 1

        for _kind, (actions, resources) in documents:
            perms.policies_read += 1
            perms.resources |= {str(r) for r in resources}
            # `has_wildcard_resource` per STATEMENT SET, matching
            # `govern_iam_service._accumulate`: an empty resource set means the document
            # had no Resource at all, which an identity policy cannot, so it is treated as
            # `*` - the pessimistic reading, which is the correct direction here.
            wildcard_resource = (not resources) or ("*" in resources)
            for action in actions:
                text = str(action)
                perms.actions.add(text)
                if text == "*" or text.lower().endswith(":*"):
                    perms.wildcards.add(text)
                if _is_sensitive(text, wildcard_resource):
                    perms.sensitive.add(text)
        return perms

    def _role_join(
        self,
        uc_id: str,
        agents: List[Dict[str, Any]],
        join: AgentUseCaseJoin,
        occupancy: Dict[str, "_RoleOccupant"],
        permissions: Dict[str, _RolePermissions],
        perms_note: Optional[str],
    ) -> UseCaseRoleJoin:
        """Compose this use case's role posture. Never raises."""
        from core.execution_role_reading import role_name_from_arn

        if not agents:
            return UseCaseRoleJoin(
                state=STATE_NO_AGENTS,
                coverage=join.coverage,
                live=False,
                source=STATE_NO_AGENTS,
                agents_total=0,
                note=(
                    f"No agent is attributed to {uc_id}, so it has no execution role. "
                    "A measured zero, not a missing control."
                ),
            )

        with_role: List[Dict[str, Any]] = []
        absent = 0
        unreadable = 0
        for a in agents:
            source = a.get("execution_role_source")
            # THREE-WAY, and the middle arm is the one that must not absorb the third.
            # `ROLE_ABSENT` alone - not `in ROLE_MEASURED_SOURCES` - because that frozenset
            # also contains ROLE_PRESENT, so an agent marked present with an empty ARN
            # would have fallen through to `absent` and been published as an estate fact.
            # `classify_execution_role_arn` cannot produce that pair today; relying on it
            # not to would make this branch correct by coincidence.
            if source == ROLE_PRESENT and a.get("execution_role_arn"):
                with_role.append(a)
            elif source == ROLE_ABSENT:
                # Measured: the describe answered and exposed no role. An estate fact.
                absent += 1
            else:
                # Denied, errored, never read, or PRESENT-with-no-ARN. An IAM/coverage
                # fact. Kept apart from `absent` because the two need opposite responses:
                # grant the read, versus fix (or accept) the resource.
                unreadable += 1

        findings: List[UseCaseRoleFinding] = []
        overgranted: List[str] = []
        any_unknown = False
        by_role: Dict[str, List[Dict[str, Any]]] = {}
        for a in with_role:
            by_role.setdefault(str(a["execution_role_arn"]), []).append(a)

        for arn, members in sorted(by_role.items()):
            role_name = role_name_from_arn(arn) or "<unparseable>"
            occupant = occupancy.get(arn)
            others = sorted((occupant.use_cases - {uc_id}) if occupant else set())
            unattributed = occupant.unattributed if occupant else 0
            # EXCLUSIVITY IS UNPROVEN, NOT FALSE, WHEN THE TAG JOIN IS INCOMPLETE. An agent
            # whose tag could not be read might be sitting on this very role, so a True
            # here would be a claim the measurement does not support. None is not False.
            exclusive: Optional[bool]
            if not (join.coverage and join.coverage.complete):
                exclusive = None
            else:
                exclusive = not others and unattributed == 0

            perms = permissions.get(role_name)
            notes: List[str] = []
            if exclusive is None:
                notes.append(
                    f"{join.unmeasured} fleet agent(s) had an unreadable "
                    f"`{AGENT_USE_CASE_TAG}` tag, so whether this role is occupied ONLY by "
                    f"{uc_id}'s agents is UNPROVEN - not disproven. Any grant below may "
                    "belong to another initiative as well."
                )
                any_unknown = True
            elif exclusive is False:
                shared = ", ".join(others) if others else "no other registered use case"
                notes.append(
                    f"This role is SHARED: {shared}"
                    + (
                        f" and {unattributed} agent(s) measured as carrying no use-case tag"
                        if unattributed
                        else ""
                    )
                    + " also run on it. The grants below are therefore a fact about every "
                    "agent on the role, not about this use case alone, and denying anything "
                    "here would reach those agents too."
                )
            if perms is None or not perms.listed:
                any_unknown = True
                notes.append(
                    "This role's policies could not be listed, so its grants are UNKNOWN - "
                    "NOT an absence of grants. "
                    + (perms.source if perms else "not-read")
                )
                findings.append(
                    UseCaseRoleFinding(
                        role_name=_safe_role_name(role_name) or "<unparseable>",
                        agents=[_name(m) for m in members],
                        role_exclusive=exclusive,
                        shared_with_use_cases=others,
                        shared_with_unattributed_agents=unattributed,
                        action_count=None,
                        policies_read=None,
                        policies_unreadable=perms.policies_unreadable if perms else 0,
                        killswitch_armed=perms.killswitch_armed if perms else None,
                        permissions_source=perms.source if perms else "not-read",
                        note=" ".join(notes),
                    )
                )
                continue

            if perms.policies_unreadable:
                any_unknown = True
                notes.append(
                    f"{perms.policies_unreadable} of this role's policy document(s) could "
                    f"not be fetched, so its verdict is UNKNOWN rather than clean: the "
                    "document that could not be read may be the one granting a wildcard."
                )
            if perms.wildcards:
                overgranted.append(_safe_role_name(role_name))
                notes.append(
                    f"MEASURED OVER-GRANT: {len(perms.wildcards)} wildcard action(s) are "
                    "allowed on this role, which is a least-privilege failure on evidence."
                )
            findings.append(
                UseCaseRoleFinding(
                    role_name=_safe_role_name(role_name) or "<unparseable>",
                    agents=[_name(m) for m in members],
                    role_exclusive=exclusive,
                    shared_with_use_cases=others,
                    shared_with_unattributed_agents=unattributed,
                    action_count=len(perms.actions),
                    wildcard_actions=sorted(perms.wildcards)[:_MAX_WILDCARD_SHOWN],
                    sensitive_actions=sorted(perms.sensitive)[:_MAX_SENSITIVE_SHOWN],
                    resource_scope=_resource_scope(perms.resources),
                    policies_read=perms.policies_read,
                    policies_unreadable=perms.policies_unreadable,
                    killswitch_armed=perms.killswitch_armed,
                    permissions_source=perms.source,
                    note=" ".join(notes) or None,
                )
            )

        # THE ASYMMETRY, enforced here rather than left to a caller. An over-grant is
        # positive evidence and wins outright. Otherwise any unknown - an unreadable policy,
        # an unproven exclusivity, an agent whose role we could not read - makes the verdict
        # UNKNOWN. Only a complete, exclusive, fully-read set of roles with no wildcard
        # reaches NO_OVERGRANT_DETECTED, and even that is NOT least privilege.
        if overgranted:
            verdict = LeastPrivilegeVerdict.OVER_GRANTED
        elif any_unknown or unreadable or not findings:
            verdict = LeastPrivilegeVerdict.UNKNOWN
        else:
            verdict = LeastPrivilegeVerdict.NO_OVERGRANT_DETECTED

        if unreadable and with_role:
            state = "roles-partial"
        elif not with_role:
            state = "roles-absent" if absent and not unreadable else STATE_UNAVAILABLE
        else:
            state = "roles-resolved"

        note_parts = [p for p in (perms_note, join.coverage.note if join.coverage else None) if p]
        if unreadable:
            note_parts.insert(
                0,
                f"{unreadable} of this use case's {len(agents)} agent(s) had an UNREADABLE "
                "execution role (denied, errored, or the describe did not answer), so every "
                "count here is a FLOOR and no role can be proven exclusively occupied. An "
                "unreadable role is not an absent one.",
            )
        if absent:
            note_parts.append(
                f"{absent} agent(s) were measured as exposing NO execution role, which is "
                "an estate fact rather than a permissions gap: there is nothing to grant on "
                "and nothing for the kill switch to write to."
            )
        return UseCaseRoleJoin(
            state=state,
            roles=findings,
            agents_total=len(agents),
            agents_with_role=len(with_role),
            agents_role_absent=absent,
            agents_role_unreadable=unreadable,
            least_privilege_verdict=verdict,
            least_privilege_claim=LEAST_PRIVILEGE_CLAIM,
            overgranted_roles=sorted(set(overgranted)),
            coverage=join.coverage,
            live=bool(findings) and any(f.action_count is not None for f in findings),
            source="fleet execution_role_arn + iam:ListAttachedRolePolicies/ListRolePolicies",
            note=" ".join(note_parts) or None,
        )

    # ───────────────────────────── signal 2: monitoring ─────────────────────────────

    def _read_delivery(self) -> Tuple[Optional[Any], Optional[str]]:
        """`get_observability_setup()` once, or `(None, reason)`.

        ONE CALL SET FOR THE WHOLE RESPONSE regardless of agent count: it reads delivery
        SOURCES and DELIVERIES account-wide and the join is done locally. A per-agent
        delivery read would be the dominant cost of this surface for no extra information.
        """
        svc = self.agentcore
        if svc is None:
            return None, (
                "No AgentCore service is wired in, so monitoring configuration could not be "
                "read. UNKNOWN, not off."
            )
        try:
            return svc.get_observability_setup(), None
        except Exception as exc:  # noqa: BLE001 - a failed read is a coverage gap
            logger.warning("observability setup read failed for build posture", exc_info=True)
            return None, (
                f"The observability delivery configuration could not be read "
                f"({type(exc).__name__}), so whether monitoring is CONFIGURED for this use "
                "case's agents is UNKNOWN. It is emphatically not 'monitoring is off'."
            )

    def _monitoring_join(
        self,
        agents: List[Dict[str, Any]],
        join: AgentUseCaseJoin,
        delivery: Optional[Any],
        delivery_note: Optional[str],
    ) -> UseCaseMonitoringJoin:
        """Compose monitoring posture, keeping CONFIGURED and TRAFFIC in separate fields.

        THE DISTINCTION REQ-25 ASKS FOR, implemented as two independent reads:

          CONFIGURED  CloudWatch vended-log delivery per runtime - a source AND a delivery
                      linking it. A measured absence here IS the control being off.
          TRAFFIC     whether any datapoint landed in the window. Grades NOTHING, lives on
                      `datapoints_present`, and carries `traffic_is_not_the_control`.

        The two cannot collapse because no code path lets traffic influence `state`.
        """
        if not agents:
            return UseCaseMonitoringJoin(
                state=STATE_NO_AGENTS,
                coverage=join.coverage,
                live=False,
                source=STATE_NO_AGENTS,
                agents_total=0,
                note=(
                    "No agent is attributed to this use case, so there is nothing to "
                    "monitor. A measured zero, not a disabled control."
                ),
            )
        if delivery is None:
            return UseCaseMonitoringJoin(
                state=STATE_UNAVAILABLE,
                coverage=join.coverage,
                live=False,
                source=STATE_UNAVAILABLE,
                agents_total=len(agents),
                note=delivery_note,
            )

        rows = {
            str(getattr(r, "runtime_name", "")): r
            for r in (getattr(delivery, "runtimes", None) or [])
        }
        # `live` on the delivery response is True only when the runtime list AND the source
        # list both answered. Without both there is no denominator, so a runtime missing
        # from `rows` means UNKNOWN rather than "configured nowhere" - the difference
        # between an IAM gap and a control failure.
        delivery_live = bool(getattr(delivery, "live", False))

        per_agent: List[UseCaseAgentMonitoring] = []
        configured = absent = unknown = 0
        for a in agents:
            name = _name(a)
            platform = a.get("platform")
            row = rows.get(name)
            if not delivery_live:
                state_source = STATE_UNAVAILABLE
                conf: Optional[bool] = None
                note = (
                    "The delivery configuration read did not complete, so this agent's "
                    "monitoring configuration is UNKNOWN, not absent."
                )
            elif row is not None:
                has_logs = bool(getattr(row, "has_logs_source", False))
                has_traces = bool(getattr(row, "has_traces_source", False))
                conf = has_logs and has_traces
                state_source = "logs:DescribeDeliverySources+DescribeDeliveries"
                note = (
                    None
                    if conf
                    else (
                        "Measured: this agent has "
                        + (
                            "a logs delivery but no traces delivery"
                            if has_logs
                            else "a traces delivery but no logs delivery"
                            if has_traces
                            else "NO delivery source at all"
                        )
                        + ", so its monitoring is incompletely configured. This is a "
                        "configuration read, not an inference from an empty metric window."
                    )
                )
            elif platform == "bedrock-agent":
                # NOT A FAILURE. The delivery read enumerates AgentCore runtimes; a classic
                # Bedrock agent is outside its denominator entirely, so its per-agent
                # monitoring configuration is unreadable rather than absent. Counting it as
                # absent would publish a platform limitation as a control failure.
                conf = None
                state_source = "not-readable-for-platform"
                note = (
                    "This is a classic Bedrock agent. The delivery configuration read "
                    "enumerates AgentCore runtimes only, so whether monitoring is "
                    "configured for this agent is UNKNOWN - it is NOT a measured absence, "
                    "and must not be read as monitoring being off."
                )
            else:
                conf = False
                state_source = "logs:DescribeDeliverySources+DescribeDeliveries"
                note = (
                    "Measured: the delivery configuration was read in full and this runtime "
                    "appears in none of it, so it has NO delivery source. Its logs and "
                    "traces emit nowhere."
                )
            if conf is True:
                configured += 1
            elif conf is False:
                absent += 1
            else:
                unknown += 1
            per_agent.append(
                UseCaseAgentMonitoring(
                    agent_name=name,
                    platform=platform,
                    delivery_configured=conf,
                    has_logs_source=(
                        bool(getattr(row, "has_logs_source", False)) if row is not None else None
                    ),
                    has_traces_source=(
                        bool(getattr(row, "has_traces_source", False)) if row is not None else None
                    ),
                    undelivered_sources=list(getattr(row, "undelivered_sources", []) or [])
                    if row is not None
                    else [],
                    configured_source=state_source,
                    note=note,
                )
            )

        # STATE IS DECIDED ON CONFIGURATION ONLY. `datapoints_present` is computed AFTER
        # and never consulted here - that ordering is the guarantee, not a convention.
        if not delivery_live:
            state = STATE_UNAVAILABLE
        elif unknown == len(agents):
            state = MonitoringState.NOT_READABLE_FOR_PLATFORM.value
        elif configured and not absent:
            state = MonitoringState.DELIVERY_COMPLETE.value
        elif absent and not configured:
            state = MonitoringState.DELIVERY_ABSENT.value
        elif absent:
            state = MonitoringState.DELIVERY_PARTIAL.value
        else:
            state = MonitoringState.NOT_READABLE_FOR_PLATFORM.value

        traffic, traffic_note = self._read_traffic(agents, per_agent)

        notes = [n for n in (delivery_note, getattr(delivery, "note", None), traffic_note) if n]
        if unknown:
            notes.insert(
                0,
                f"{unknown} of {len(agents)} agent(s) have an UNKNOWN monitoring "
                "configuration and are excluded from both the configured and the absent "
                "count rather than being added to either. Excluding them keeps a platform "
                "limitation from reading as a control failure.",
            )
        return UseCaseMonitoringJoin(
            state=state,
            agents=per_agent,
            agents_total=len(agents),
            delivery_configured=configured,
            delivery_absent=absent,
            delivery_unknown=unknown,
            datapoints_present=traffic,
            transaction_search_enabled=getattr(delivery, "transaction_search_enabled", None),
            coverage=join.coverage,
            live=delivery_live,
            source=(
                "logs:DescribeDeliverySources + logs:DescribeDeliveries + "
                "bedrock-agentcore:ListAgentRuntimes"
            ),
            note=" ".join(notes) or None,
        )

    def _read_traffic(
        self, agents: List[Dict[str, Any]], per_agent: List[UseCaseAgentMonitoring]
    ) -> Tuple[Optional[bool], Optional[str]]:
        """Did ANY attributed agent return a CloudWatch datapoint? Traffic, not the control.

        Deliberately the cheapest, most-abandonable read here, and the only one whose
        failure costs nothing: it grades nothing, so `None` is a perfectly good answer and
        the cap is low. Three CloudWatch calls per agent via the operations service's
        existing `_get_agent_metrics`, so it is capped and deadlined rather than fanned out.

        `strip_fleet_agent_id` is REQUIRED: the fleet rows carry prefixed ids
        (`bedrock-<id>` / `agentcore-<id>`) and the CloudWatch `AgentId` dimension is the
        BARE id. A prefixed value there matches no series and returns no datapoints - which
        would render as "no traffic" for every agent in the fleet, i.e. a fabricated
        finding produced by a string prefix.
        """
        try:
            from services.govern_operations_service import GovernOperationsService
        except Exception:  # noqa: BLE001
            return None, None
        try:
            ops = GovernOperationsService()
        except Exception:  # noqa: BLE001
            return None, None

        by_name = {m.agent_name: m for m in per_agent}
        subjects = agents[:_TRAFFIC_MAX_AGENTS]
        deadline = time.monotonic() + _TRAFFIC_BUDGET_S
        any_datapoint = False
        measured = 0
        for a in subjects:
            if time.monotonic() >= deadline:
                break
            bare = strip_fleet_agent_id(a.get("id") or "")
            if not bare:
                continue
            namespace = (
                "AgentCore" if a.get("platform") == "agentcore-runtime" else "AWS/Bedrock"
            )
            try:
                metrics = ops._get_agent_metrics(bare, namespace=namespace)
            except Exception:  # noqa: BLE001 - traffic grades nothing; absence is fine
                continue
            measured += 1
            seen = bool(getattr(metrics, "invocations_24h", 0))
            any_datapoint = any_datapoint or seen
            row = by_name.get(_name(a))
            if row is not None:
                row.datapoints_in_window = seen
        if measured == 0:
            return None, None
        return any_datapoint, (
            f"Traffic was probed for {measured} of {len(agents)} agent(s) over 24h. This is "
            "TRAFFIC and it grades nothing: an agent that served no requests returns no "
            "datapoints while its monitoring is perfectly configured. Only the delivery "
            "CONFIGURATION above decides whether monitoring is active."
        )

    # ───────────────────────────── signal 3: kill switch ─────────────────────────────

    def _read_armability(self) -> Tuple[Optional[Any], Optional[str]]:
        """The TTL-cached fleet armability probe, shared with the two posture surfaces.

        `cached_fleet_killswitch_armability` is cached at 900s and already read by two other
        surfaces, so one cache key means this join and those cannot report a different
        armability on the same screen. Uncached it is ~21s and fires one
        `iam:SimulatePrincipalPolicy` per distinct execution role - read-only throughout,
        never an attempt-and-revert, which would momentarily deny a live agent.
        """
        try:
            from services.govern_agent_killswitch_service import (
                cached_fleet_killswitch_armability,
            )
        except Exception:  # noqa: BLE001
            return None, (
                "The kill-switch service could not be imported, so whether the switch "
                "reaches this use case's agents is UNKNOWN, not false."
            )
        try:
            result, reason = cached_fleet_killswitch_armability(self._killswitch_region)
        except Exception as exc:  # noqa: BLE001
            logger.warning("armability probe failed for build posture", exc_info=True)
            return None, (
                f"The kill-switch armability probe could not run ({type(exc).__name__}), so "
                "reachability is UNKNOWN, not false."
            )
        return result, reason

    def _killswitch_join(
        self,
        agents: List[Dict[str, Any]],
        join: AgentUseCaseJoin,
        armability: Optional[Any],
        permissions: Dict[str, _RolePermissions],
        arm_note: Optional[str],
    ) -> UseCaseKillSwitchJoin:
        """Compose Stop-all for one use case: REACH from the probe, engagement from IAM.

        THE JOIN KEY IS THE PREFIXED AGENT ID, not the role name. `RoleArmabilityResult.role`
        is `mask_arn(role_arn)`, which is masked and therefore lossy, whereas
        `RoleArmabilityResult.agents` holds `fleet_agent_id(...)` values - the exact same
        minting the fleet rows use. Joining on the masked name would silently mismatch any
        role whose name contains something the mask rewrites.
        """
        from services.govern_agent_killswitch_service import (
            RoleArmability,
            classify_execution_role,
        )
        from core.execution_role_reading import role_name_from_arn

        if not agents:
            return UseCaseKillSwitchJoin(
                state=STATE_NO_AGENTS,
                coverage=join.coverage,
                live=False,
                source=STATE_NO_AGENTS,
                agents_total=0,
                note=(
                    "No agent is attributed to this use case, so there is nothing to stop. "
                    "A measured zero, not an unreachable control."
                ),
            )
        if armability is None:
            return UseCaseKillSwitchJoin(
                state=STATE_UNAVAILABLE,
                coverage=join.coverage,
                live=False,
                source=STATE_UNAVAILABLE,
                agents_total=len(agents),
                note=arm_note,
            )

        # agent id -> its role's probe result.
        by_agent: Dict[str, Any] = {}
        for role_result in getattr(armability, "roles", None) or []:
            for agent_id in getattr(role_result, "agents", None) or []:
                by_agent[str(agent_id)] = role_result

        rows: List[UseCaseKillSwitchAgent] = []
        reachable = not_reachable = undetermined = 0
        armed_count = 0
        armed_measured = 0
        default_only = 0
        for a in agents:
            agent_id = str(a.get("id") or "")
            arn = a.get("execution_role_arn")
            role_name = role_name_from_arn(arn) if arn else None
            perms = permissions.get(role_name) if role_name else None
            armed = perms.killswitch_armed if perms else None
            if armed is not None:
                armed_measured += 1
                if armed:
                    armed_count += 1

            probe = by_agent.get(agent_id)
            if probe is None:
                undetermined += 1
                rows.append(
                    UseCaseKillSwitchAgent(
                        agent_name=_name(a),
                        role_name=_safe_role_name(role_name),
                        role_class=classify_execution_role(arn) if arn else None,
                        armability=None,
                        currently_armed=armed,
                        detail=(
                            "The armability probe did not cover this agent's execution "
                            "role, so whether the kill switch can reach it is UNDETERMINED "
                            "- not false. The probe is capped per request and an agent "
                            "whose role did not resolve is excluded from it entirely."
                        ),
                    )
                )
                continue

            state = getattr(probe, "state", None)
            if state is RoleArmability.PROVEN_ARMABLE:
                reachable += 1
            elif state is RoleArmability.PROVEN_NOT_ARMABLE:
                not_reachable += 1
            elif state is RoleArmability.ARMABLE_ONLY_VIA_DEFAULT_SERVICE_ROLE:
                default_only += 1
            else:
                undetermined += 1
            rows.append(
                UseCaseKillSwitchAgent(
                    agent_name=_name(a),
                    role_name=_safe_role_name(role_name),
                    role_class=getattr(probe, "role_class", None),
                    armability=getattr(state, "value", None),
                    currently_armed=armed,
                    detail=getattr(probe, "detail", None),
                )
            )

        # REACH, not engagement. `armed_count` plays NO part in this verdict - a switch
        # that is currently armed means the agents are stopped right now, which is an
        # incident response rather than a control in steady state.
        if not_reachable:
            reach = KillSwitchReach.CANNOT_REACH.value
        elif undetermined:
            # Coverage unproven is not coverage. One undetermined role may be the one
            # carrying the agent nobody can contain.
            reach = KillSwitchReach.UNDETERMINED.value
        elif default_only and not reachable:
            reach = KillSwitchReach.DEFAULT_SERVICE_ROLE_ONLY.value
        elif default_only:
            reach = KillSwitchReach.PARTIAL.value
        elif reachable == len(agents):
            reach = KillSwitchReach.REACHES_ALL.value
        else:
            reach = KillSwitchReach.PARTIAL.value

        notes = [n for n in (arm_note, getattr(armability, "note", None) or None) if n]
        if armed_measured < len(agents):
            notes.append(
                f"Current engagement was measured for {armed_measured} of {len(agents)} "
                "agent(s); for the rest IAM could not be read, so `currently_armed` is "
                "UNKNOWN rather than false. Reporting 'not armed' from a denial would be a "
                "false all-clear on the one control checked during an incident."
            )
        if armed_count:
            notes.append(
                f"{armed_count} agent(s) of this use case are CURRENTLY CONTAINED - the deny "
                "policy is on their execution role now. That is an incident in progress, not "
                "a better Stop-all score, and the two are reported separately for that reason."
            )
        if default_only:
            notes.append(
                f"{default_only} agent(s) are armable only by mutating an AWS DEFAULT SERVICE "
                "ROLE. Deliberately NOT counted as reachable: AWS owns that role's purpose, "
                "so a Deny on it is not a contained per-agent action."
            )
        return UseCaseKillSwitchJoin(
            state=reach,
            agents=rows,
            agents_total=len(agents),
            agents_reachable=reachable,
            agents_not_reachable=not_reachable,
            agents_undetermined=undetermined,
            agents_currently_armed=armed_count if armed_measured else None,
            arming_is_fleet_wide=True,
            coverage=join.coverage,
            live=bool(getattr(armability, "live", False)),
            source="iam:SimulatePrincipalPolicy (read-only) + iam:ListRolePolicies",
            note=" ".join(notes) or None,
        )


# ───────────────────────────── module helpers ─────────────────────────────


@dataclass
class _RoleOccupant:
    """Who is on one execution role, across the WHOLE fleet.

    The fleet-wide population is the point: a role looks exclusive to a use case right up
    until you look at the agents outside it, and `UseCaseRoleFinding.role_exclusive` is the
    field that decides whether that role's grants are attributable to the use case at all.
    """

    use_cases: Set[str] = field(default_factory=set)
    unattributed: int = 0


def _role_occupancy(join: AgentUseCaseJoin) -> Dict[str, _RoleOccupant]:
    """`{role_arn: _RoleOccupant}` over every attributed agent in the fleet.

    Counts only agents whose TAG was read (that is the whole population `by_use_case` is
    built from, plus the measured-untagged ones it drops). An agent whose tag could not be
    read contributes to NOTHING here - which is exactly why `role_exclusive` is None rather
    than True whenever `join.coverage.complete` is False: this map cannot see those agents,
    so it cannot prove a role is unoccupied by them.
    """
    out: Dict[str, _RoleOccupant] = {}
    for uc_id, agents in join.by_use_case.items():
        for a in agents:
            arn = a.get("execution_role_arn")
            if arn:
                out.setdefault(str(arn), _RoleOccupant()).use_cases.add(uc_id)
    # The MEASURED-UNTAGGED agents, which is why `AgentUseCaseJoin` carries them instead of
    # dropping them. An agent with no use-case tag sitting on a use case's execution role
    # makes that role non-exclusive just as surely as another initiative's agent does, and
    # it is additionally the shadow-AI finding in its own right. Omitting them would let a
    # role read as exclusive while an unattributed agent shares its grants.
    for a in join.unattributed:
        arn = a.get("execution_role_arn")
        if arn:
            out.setdefault(str(arn), _RoleOccupant()).unattributed += 1
    return out


def _name(agent: Dict[str, Any]) -> str:
    """The display name for an agent row. Same fallback chain as `AgentUseCaseJoin`."""
    return str(
        agent.get("name")
        or agent.get("agent_name")
        or agent.get("id")
        or agent.get("agent_id")
        or "unnamed"
    )


def _resource_scope(resources: Set[str]) -> Optional[str]:
    """A bounded, MASKED summary of the resource patterns, or `*` when any is unscoped.

    `None` for an empty set means nothing was read. That differs from `govern_iam_service.
    _scope_summary`, which maps empty to `"* (all resources)"` - correct there because it is
    only ever called with the resources of a policy that WAS read, and an identity statement
    with no Resource is effectively `*`. Here an empty set can also mean no policy was read
    at all, so mapping it to `*` would publish the most alarming possible scope for a role
    nobody looked at.

    EVERY PATTERN GOES THROUGH `mask_arn`, and that is a leak fix rather than hygiene. A
    policy `Resource` is a full ARN carrying the 12-digit account id, and there is no
    masking middleware behind these response fields. `mask_arn` is the platform's helper
    for exactly this: it reduces the ARN to its resource tail AND masks any account id left
    embedded in the NAME, which AWS conventions bake in routinely (`arn:aws:s3:::sagemaker-
    us-east-1-<account>` has an EMPTY account segment, so stripping the segment alone would
    let the id ride through inside the bucket name - measured in this repo before).
    """
    from core.security_utils import mask_arn

    if not resources:
        return None
    if "*" in resources:
        return "* (all resources)"
    ordered = sorted(m for r in resources if (m := mask_arn(r)))
    if not ordered:
        return None
    if len(ordered) <= _MAX_RESOURCE_SHOWN:
        return ", ".join(ordered)
    return f"{', '.join(ordered[:_MAX_RESOURCE_SHOWN])} (+{len(ordered) - _MAX_RESOURCE_SHOWN} more)"


def _safe_role_name(role_name: Optional[str]) -> Optional[str]:
    """A role name as published. Masked, because a role NAME can embed an account id.

    `AmazonSageMakerProvisioning-<account>` is a real shape on this estate, and `mask_arn`
    documents that its account pass runs on the BARE-NAME path precisely because of it. The
    UNMASKED name stays internal - it is the join key for `permissions` and the write target
    the kill switch would use - so masking happens only at the response boundary, here.

    NONE IS PRESERVED, NOT SUBSTITUTED, and that is the whole reason this returns an
    Optional rather than a placeholder string. On `UseCaseKillSwitchAgent.role_name`, None
    means "this agent's execution role did not resolve" - a real state with its own remedy -
    and folding it into a `"<unnamed>"` sentinel would make an unresolved role read as a
    role that exists and happens to be nameless. `UseCaseRoleFinding.role_name` is a
    REQUIRED str and supplies its own fallback at the call site, where a null cannot occur
    anyway (that branch only runs for an agent that HAS a resolved role ARN).
    """
    from core.security_utils import mask_arn

    if role_name is None:
        return None
    return mask_arn(role_name) or None


def _error_code(e: Exception) -> str:
    """The contractual AWS code, or the exception class when there is none.

    Never `str(e)`: an AccessDenied message quotes the caller's own assumed-role ARN, which
    carries the 12-digit account id, and these values travel into response fields with no
    masking middleware behind them.
    """
    response = getattr(e, "response", None)
    if isinstance(response, dict):
        code = str((response.get("Error") or {}).get("Code") or "")
        if code:
            return code
    return type(e).__name__


def _stamp_cache_age(
    result: UseCaseBuildPostureResponse, cached_at: float
) -> UseCaseBuildPostureResponse:
    """Append a cache-age stamp to the top-level note.

    `model_copy`, NOT mutation: `get_or_load` hands back the object the cache still holds,
    so appending to `note` in place would grow the cached note once per hit for the whole
    TTL. That exact bug is documented at `GovernFleetService.get_summary` and
    `GovernInventoryGateService.status`; this is the third site, which is why it is a
    helper.
    """
    age = int(time.time() - cached_at)
    if not result.live or age < 2:
        return result
    stamp = f"Cached {age}s ago"
    return result.model_copy(
        update={"note": f"{result.note} · {stamp}" if result.note else stamp}
    )
