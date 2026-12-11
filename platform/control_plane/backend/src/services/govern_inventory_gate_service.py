"""The AI-inventory gate — mechanism.

See models/govern_inventory_gate.py for the obligation, the three states, and the
role-sharing trap. This module is where the safety invariant is enforced in code.

WHAT THIS READS, AND WHY IT READS NOTHING OF ITS OWN
----------------------------------------------------
The membership partition comes from `GovernAgentCoreService.get_agents()` - the SAME
call that backs `/govern/agentcore/agents`, through the same TTL cache - and the
partition itself from the SAME `partition_scope` helper that builds that endpoint's
envelope. That is deliberate and it is the main architectural decision here: a gate that
re-read the tags would be a second tag reader free to disagree with the one the dashboard
shows, and "the gate enforced against an agent the dashboard says is compliant" is the
worst possible failure of this control. Sharing the reader makes that disagreement
impossible rather than unlikely, and it also means a warm cache costs this endpoint zero
AWS calls for the whole membership dimension.

The one thing the gate reads for itself is the per-agent EXECUTION ROLE, because no
Govern endpoint exposed it and enforcement cannot be planned without it. It resolves
those through `GovernAgentKillSwitchService.resolve_execution_role` - again the same
implementation the enforcement path itself uses, so the exclusivity analysis and the
write target cannot be computed from different answers.

A KNOWN, DELIBERATE LIMIT OF THE SHARED READER
----------------------------------------------
Because the gate shares the discovery path, it also inherits that path's blind spot:
`bedrock-agent:ListAgents` summaries carry no resource ARN, so classic Bedrock agents
arrive as `tags-no-arn` and land in UNREADABLE. Re-verified against the live account
2026-10-26: the summary keys are exactly agentId / agentName / agentStatus /
latestAgentVersion / updatedAt - there is no ARN field to miss - and all 7 classic agents
do in fact carry a valid `ava:use-case-id`. The fleet service reaches it by paying one
extra `GetAgent` per agent, whose full response does include `agentArn`.

THIS IS WHY THE TWO SURFACES DISAGREE, and it is the whole of it: on 2026-10-26 the gate
published 23 in-inventory / 8 absent / 7 unreadable while `/govern/fleet/summary` published
30 / 8 / 0 over the same 38 agents. 23 + 7 == 30. Both were honest; neither was a
correction of the other.

THOSE COUNTS ARE A DATED ILLUSTRATION, NOT CURRENT STATE, and this paragraph used to give
them in the present tense as though they were. RE-MEASURED 2026-11-29 in us-east-1 by
paginating `bedrock-agentcore-control:ListAgentRuntimes` and calling `ListTagsForResource`
on every runtime: 55 runtimes, 0 carrying `ava:use-case-id`, 0 tag reads denied or errored
- a MEASURED ZERO rather than a gap in the read, so the counts are not a floor. The
30/23/7 reading was real when taken; the runtimes were recreated between the two reads and
no cause beyond that is asserted here.

THE ARITHMETIC ARGUMENT IS WHAT MATTERS HERE AND IT IS UNAFFECTED. The point was never the
value of the three numbers - it is that the two surfaces apply different METHODS to one
estate, so `23 + 7 == 30` reconciles them and neither number corrects the other. That
identity holds at any estate size, including an estate where every agent is untagged: the
gate's UNREADABLE bucket is a property of AVA's reader, and an absent tag and an unreadable
one stay different facts no matter how many of each there are. Re-derive the counts before
quoting them; do not re-derive the reconciliation.

THE REASON THIS GAP STAYS OPEN, CORRECTED
-----------------------------------------
This docstring used to give the reason as cost: "it would add a per-agent call to a
45s-cold demo-visible endpoint". THAT IS FALSE, and it is the kind of false that gets
re-derived by the next author, so it is corrected here rather than only in a review.

The gate ALREADY MAKES THE CALL. `_resolve_roles` below runs
`self._killswitch.resolve_execution_role(aid)` for every agent in the fleet, and for a
`bedrock-` prefixed id that resolver's implementation is
`bedrock_agent.get_agent(agentId=bare)` - the exact call whose response carries
`agentArn`. It returns a 4-tuple of (role_arn, platform, name, error) and DISCARDS
`agentArn`. So there is no per-agent call to add; there is a field being thrown away.
Marginal cost of closing the gap is 7 `ListTagsForResource` calls, measured against the
live account 2026-10-26 at ~0.15s across 8 workers (0.547s for GetAgent+ListTags vs
~0.39s for GetAgent alone, 7 agents, steady state after the connection pool is warm).
That is not a latency trade.

The gap stays open on ARCHITECTURAL grounds alone - the ones in the section above. A
supplementary read here would make the gate a SECOND tag reader, free to disagree with
the one the dashboard shows, and "the gate enforced against an agent the dashboard says
is compliant" is a production outage on a third party's agent. Closing it properly means
teaching the SHARED reader (`govern_agentcore_service.get_agents`) to resolve the classic
ARN, so that this gate, `/govern/agentcore/agents` and `/govern/fleet/summary` all move
together. That is a change to a shared reader and a third endpoint's latency, so it is
reported as a finding rather than taken unilaterally.

What IS done here: the difference is stated in the status `note`, naming the method and
the direction, so a viewer reading 23 next to 30 can see why. Note also that closing it
would change the enforce set by EXACTLY ZERO on this estate - all 7 carry a tag, so a
deeper read moves them from EXCLUDED_TAG_UNREADABLE to EXCLUDED_IN_INVENTORY. Excluded
either way.
"""

from __future__ import annotations

import logging
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Dict, List, Optional, Tuple

from core.region_config import get_governed_regions, control_region
from core.security_utils import mask_arn
from core.ttl_cache import get_or_load
from models.govern_agent_killswitch import AgentKillSwitchRequest
from core.use_case_scope import SCOPE_TAGS_NO_ARN
from core.agent_id import fleet_agent_id
from models.govern_agentcore import (
    SCOPE_TAGS_SOURCE_NOT_APPLICABLE,
    SCOPE_TAGS_SOURCE_NOT_READ,
)
from models.govern_inventory_gate import (
    EnforcementAction,
    EnforcementVerdict,
    ExecutionRoleGroup,
    InventoryGateAgent,
    InventoryGateEnforceRequest,
    InventoryGateEnforceResponse,
    InventoryGateStatus,
    InventoryMembership,
    RoleOccupant,
)
from services.govern_agent_killswitch_service import (
    KILLSWITCH_POLICY_NAME,
    GovernAgentKillSwitchService,
    _role_name_from_arn,
)
from services.govern_agentcore_service import GovernAgentCoreService, partition_scope

logger = logging.getLogger(__name__)

#: TTL for the gate status. Shorter than the agents cache it sits on (300s) so a newly
#: applied tag shows up reasonably promptly, and long enough that an operator paging
#: between the status view and a dry run does not pay the role walk twice.
_TTL = 120

#: Count cap on the execution-role fan-out. One call per agent, so an estate far larger
#: than the reference account's 38 would otherwise make this an unbounded N+1 inside a
#: request the UI waits on. When the cap bites, the walk is INCOMPLETE and therefore no
#: role's exclusivity can be proven - which the note says and the verdicts reflect.
_ROLE_MAX_READS = 400

#: Wall-clock budget for the same walk, in seconds. A cap alone is not enough: 400 calls
#: against a throttling account can still blow a request budget. Measured on the
#: reference account 2026-10-23: 38 resolutions across 8 workers took 5.94s, 38/38
#: resolved, so 30s is roughly a 5x headroom on the real figure.
_ROLE_BUDGET_S = 30.0

#: Fan-out width. Matches the tag-read batch in govern_agentcore_service; botocore
#: clients are safe for concurrent calls.
_ROLE_WORKERS = 8


class GovernInventoryGateService:
    """Status and enforcement for the AI-inventory gate."""

    def __init__(self, region: Optional[str] = None) -> None:
        # TIER 2 - the GOVERNED fleet, never AVA's own control-plane region. Getting
        # these backwards fails SILENTLY (core/region_config.py): the wrong region
        # returns a smaller or empty inventory rather than raising, so the gate would
        # report a clean estate and an empty enforce set with every badge green.
        if region:
            self.region = region
        else:
            governed = get_governed_regions()
            self.region = governed[0] if governed else control_region()
        self._agentcore = GovernAgentCoreService(region=self.region)
        self._killswitch = GovernAgentKillSwitchService(region=self.region)

    # ───────────────────────────────── status ─────────────────────────────────

    def status(self) -> InventoryGateStatus:
        result, cached_at = get_or_load(
            f"inventory-gate:status:{self.region}", _TTL, self._fetch_status,
            should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # model_copy, not mutation: get_or_load hands back the object the cache still
            # holds, so appending to `note` in place would grow the cached note once per
            # hit for the whole TTL.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    @staticmethod
    def _prefixed_id(platform: str, bare_id: str) -> str:
        """`agentcore-<id>` / `bedrock-<id>` — the id every other Govern surface uses.

        Delegates to `core.agent_id.fleet_agent_id`. This body was byte-identical to the
        copy in `govern_fleet_actions_service.py`, and the two of them sat alongside 17
        inline f-strings minting the same id in eight services. It matters more on this
        path than most: the gate's rows are handed straight to the enforce endpoint, and
        an unprefixed id there makes the backend probe both control planes and act on
        whichever answers.
        """
        return fleet_agent_id(platform, bare_id)

    @staticmethod
    def _membership(scope_live: bool, use_case_id: Optional[str]) -> InventoryMembership:
        """Map one discovery row to its membership state.

        `scope_live` is tested FIRST. Testing `use_case_id` first is the two-state
        collapse the module docstring warns about: a denied or unread tag also leaves
        `use_case_id` None, so the id-first order silently files "we could not look"
        under "carries no tag".
        """
        if not scope_live:
            return InventoryMembership.UNREADABLE
        return (
            InventoryMembership.IN_INVENTORY if use_case_id
            else InventoryMembership.MEASURED_ABSENCE
        )

    def _resolve_roles(
        self, agents: List[dict]
    ) -> Tuple[Dict[str, Optional[str]], Dict[str, str], int, bool, Optional[str]]:
        """Execution role per agent, bounded. Returns (roles, errors, attempted, complete, note).

        `roles` maps prefixed agent id -> UNMASKED role ARN (or None when unresolved);
        `errors` maps the same id -> AWS error code. `complete` is True only when every
        agent in the fleet was attempted AND resolved, because that is the precondition
        for proving ANY role exclusively occupied - an agent whose role is unknown might
        be sitting on the role about to be denied.

        Bounded by a count cap AND a monotonic deadline, with per-agent failures COUNTED
        rather than collapsed into an empty result. Same shape as `_load_scp_policies`
        in govern_governance_service: a systematic denial here must leave a trace, not
        produce a fleet where every role reads as unknown for no stated reason.
        """
        roles: Dict[str, Optional[str]] = {}
        errors: Dict[str, str] = {}
        notes: List[str] = []

        to_read = agents[:_ROLE_MAX_READS]
        deferred = agents[_ROLE_MAX_READS:]
        if deferred:
            notes.append(
                f"Execution-role resolution is capped at {_ROLE_MAX_READS} agent(s) per "
                f"request and {len(deferred)} agent(s) fell outside it, so their roles "
                "are unknown and no role can be proven exclusively occupied. Nothing "
                "will be enforced on this reading."
            )

        deadline = time.monotonic() + _ROLE_BUDGET_S
        timed_out = False

        def _one(row: dict) -> Tuple[str, Optional[str], Optional[str]]:
            aid = self._prefixed_id(row.get("platform", ""), row.get("id", ""))
            if time.monotonic() >= deadline:
                return aid, None, "Deadline"
            # Delegated to the kill switch's own resolver so the role this gate reasons
            # about is byte-for-byte the role the enforcement path will write to.
            role_arn, _platform, _name, err = self._killswitch.resolve_execution_role(aid)
            return aid, role_arn, err

        if to_read:
            with ThreadPoolExecutor(max_workers=min(_ROLE_WORKERS, len(to_read))) as pool:
                for aid, role_arn, err in pool.map(_one, to_read):
                    roles[aid] = role_arn
                    if err:
                        errors[aid] = err
                        if err == "Deadline":
                            timed_out = True
                    elif not role_arn:
                        errors[aid] = "NoRoleOnResource"

        if timed_out:
            notes.append(
                f"The execution-role walk hit its {int(_ROLE_BUDGET_S)}s budget, so some "
                "agents' roles are unknown. Nothing will be enforced on this reading: an "
                "unresolved agent may share a role with an enforcement candidate."
            )
        if errors:
            # COUNTED and disclosed. A silent systematic denial here would present as a
            # fleet in which nothing is enforceable, with no stated cause.
            failed_codes = sorted({c for c in errors.values()})
            notes.append(
                f"{len(errors)} of {len(to_read)} execution-role resolution(s) failed "
                f"({', '.join(failed_codes)}). Error codes only - an AccessDenied quotes "
                "the caller's own role ARN, which carries the account id."
            )

        resolved = sum(1 for v in roles.values() if v)
        complete = (
            not deferred
            and not timed_out
            and len(roles) == len(agents)
            and resolved == len(agents)
        )
        return (
            roles,
            errors,
            len(to_read),
            complete,
            " ".join(notes) if notes else None,
        )

    def _fetch_status(self) -> InventoryGateStatus:
        discovered = self._agentcore.get_agents()
        rows = [a.model_dump() for a in discovered.agents]

        if not discovered.live:
            return InventoryGateStatus(
                total=None, in_inventory=None, measured_absence=None, unreadable=None,
                scope_measured=None, roles_measured=None, roles_total=None,
                live=False, source="unavailable", region=self.region,
                note=(
                    "The agent inventory itself could not be read "
                    f"({discovered.note or 'no detail'}), so nothing is known about who "
                    "is inside or outside the use-case inventory. Every count is None, "
                    "not 0: a failed read is not a measured empty estate."
                ),
            )

        # THE SHARED PARTITION. Same helper as `/govern/agentcore/agents`, over the same
        # rows, so the gate's three-way count and that endpoint's envelope are the same
        # arithmetic over the same input and cannot diverge.
        part = partition_scope(rows)

        # Was any tag read attempted at all? This, not `scope_tags_live`, is the
        # enforcement precondition - see `_refusal_reason`.
        nothing_measured = (
            part.measured == 0
            or discovered.scope_tags_source in (
                SCOPE_TAGS_SOURCE_NOT_READ, SCOPE_TAGS_SOURCE_NOT_APPLICABLE
            )
        )

        roles, role_errors, attempted, roles_complete, role_note = self._resolve_roles(rows)

        # ── Build the per-agent rows ──
        gate_agents: List[InventoryGateAgent] = []
        for row in rows:
            aid = self._prefixed_id(row.get("platform", ""), row.get("id", ""))
            membership = self._membership(
                bool(row.get("scope_live")), row.get("scope_use_case_id")
            )
            role_arn = roles.get(aid)
            err = role_errors.get(aid)
            gate_agents.append(InventoryGateAgent(
                agent_id=aid,
                name=row.get("name") or aid,
                platform=row.get("platform") or "unknown",
                status=row.get("status") or None,
                membership=membership,
                use_case_id=row.get("scope_use_case_id"),
                scope_source=row.get("scope_source") or SCOPE_TAGS_SOURCE_NOT_READ,
                scope_note=row.get("scope_note"),
                execution_role_name=_role_name_from_arn(role_arn) if role_arn else None,
                execution_role_masked=mask_arn(role_arn) if role_arn else None,
                execution_role_source=(
                    "resolved" if role_arn else (f"error:{err}" if err else "not-resolved")
                ),
                # Placeholders; the verdict pass below is the only thing allowed to set
                # these, so there is exactly one place a verdict is decided.
                verdict=EnforcementVerdict.EXCLUDED_IN_INVENTORY,
                verdict_detail="",
            ))

        # ── Group by execution ROLE, which is the real unit of enforcement ──
        by_role: Dict[str, List[InventoryGateAgent]] = {}
        for a in gate_agents:
            if a.execution_role_name:
                by_role.setdefault(a.execution_role_name, []).append(a)

        groups: List[ExecutionRoleGroup] = []
        exclusive_roles: set[str] = set()
        for role_name, members in sorted(by_role.items()):
            absent = [m for m in members if m.membership is InventoryMembership.MEASURED_ABSENCE]
            if not absent:
                # Not a candidate role at all; it holds no finding. Omitted from the
                # blast-radius table to keep that table about enforcement.
                continue
            # Partitioned on membership, not by identity-testing against `absent`:
            # pydantic models compare by VALUE, so `m not in absent` would treat two
            # distinct agents with identical field values as the same row.
            collateral = [
                m for m in members
                if m.membership is not InventoryMembership.MEASURED_ABSENCE
            ]
            exclusive = not collateral
            if exclusive:
                exclusive_roles.add(role_name)
            groups.append(ExecutionRoleGroup(
                role_name=role_name,
                role_arn_masked=members[0].execution_role_masked,
                occupants=[
                    RoleOccupant(
                        agent_id=m.agent_id, name=m.name, membership=m.membership,
                        use_case_id=m.use_case_id,
                    ) for m in sorted(members, key=lambda x: x.name.lower())
                ],
                absent_count=len(absent),
                collateral_count=len(collateral),
                exclusive=exclusive,
            ))

        # ── The verdict pass. ONE place, so the invariant has one gate to hold. ──
        #
        # Collateral is counted as a SET of agent ids, not as a running sum of blockers
        # per candidate. The sum double-counts an agent that blocks several candidates on
        # the same role: on the reference account it reported 32 (10x3 + 1x2) where the
        # honest answer - the number of distinct agents a role-blind implementation would
        # have denied - is 11. A blast-radius figure larger than the fleet it describes is
        # not a conservative estimate, it is a wrong one.
        collateral_ids: set[str] = set()
        for a in gate_agents:
            if a.membership is InventoryMembership.IN_INVENTORY:
                a.verdict = EnforcementVerdict.EXCLUDED_IN_INVENTORY
                a.verdict_detail = (
                    f"Carries use case {a.use_case_id}, so it is IN the inventory. "
                    "Nothing to restrict."
                )
                continue

            if a.membership is InventoryMembership.UNREADABLE:
                # THE SAFETY INVARIANT, first of three places it is applied.
                a.verdict = EnforcementVerdict.EXCLUDED_TAG_UNREADABLE
                a.verdict_detail = (
                    "Excluded, not enforced, reason: tag unreadable. Its "
                    f"{a.scope_source} reading means attribution was never established, "
                    "so its absence from the inventory is UNKNOWN, not measured. "
                    "Restricting it would punish a limitation in AVA's reader rather "
                    "than a governance failure by the agent."
                )
                continue

            # Measured absence from here down - the only candidates.
            if not a.execution_role_name:
                a.verdict = EnforcementVerdict.BLOCKED_ROLE_UNRESOLVED
                a.verdict_detail = (
                    "A measured absence, but its execution role could not be resolved "
                    f"({a.execution_role_source}), so there is nothing to write a Deny "
                    "to and no way to know what else shares it."
                )
                continue

            peers = [
                m for m in by_role.get(a.execution_role_name, []) if m.agent_id != a.agent_id
            ]
            a.shares_role_with = [
                RoleOccupant(
                    agent_id=p.agent_id, name=p.name, membership=p.membership,
                    use_case_id=p.use_case_id,
                ) for p in sorted(peers, key=lambda x: x.name.lower())
            ]
            blockers = [
                p for p in peers if p.membership is not InventoryMembership.MEASURED_ABSENCE
            ]
            if blockers:
                collateral_ids.update(b.agent_id for b in blockers)
                a.verdict = EnforcementVerdict.BLOCKED_SHARED_ROLE
                named = ", ".join(f"{b.name} ({b.membership.value})" for b in blockers[:6])
                more = f" and {len(blockers) - 6} more" if len(blockers) > 6 else ""
                a.verdict_detail = (
                    f"A measured absence, but its execution role {a.execution_role_name} "
                    f"is shared with {len(blockers)} agent(s) that are not: {named}{more}. "
                    "Denying that role would stop them too, so this agent cannot be "
                    "restricted without collateral and is blocked. Give it its own "
                    "execution role, or tag it."
                )
                continue

            if not roles_complete:
                a.verdict = EnforcementVerdict.BLOCKED_EXCLUSIVITY_UNPROVEN
                a.verdict_detail = (
                    f"A measured absence, and no OTHER agent resolved to its role "
                    f"{a.execution_role_name} - but the fleet-wide execution-role walk "
                    "did not complete, so that exclusivity is unproven: an agent whose "
                    "own role is unknown may be sitting on this one. Blocked until the "
                    "whole fleet's roles resolve."
                )
                continue

            a.verdict = EnforcementVerdict.ENFORCEABLE
            a.verdict_detail = (
                f"A measured absence on execution role {a.execution_role_name}, which no "
                "other fleet agent occupies. Restricting it stops this agent and nothing "
                "else."
            )

        enforceable = sum(1 for a in gate_agents if a.verdict is EnforcementVerdict.ENFORCEABLE)
        blocked_shared = sum(
            1 for a in gate_agents if a.verdict is EnforcementVerdict.BLOCKED_SHARED_ROLE
        )

        notes: List[str] = []
        if nothing_measured:
            notes.append(
                "No tag read was established for any agent "
                f"(scope_tags_source={discovered.scope_tags_source}), so no absence is "
                "measured and the gate will refuse to enforce."
            )
        notes.append(
            f"{part.attributed} in inventory, {part.unattributed} measured absence(s), "
            f"{part.indeterminate} unreadable, of {part.total} agents "
            f"({part.measured} attribution(s) measured)."
        )
        if part.indeterminate:
            notes.append(
                f"{part.indeterminate} agent(s) are EXCLUDED from enforcement because "
                "their tags could not be read - an unreadable tag is not an absent tag."
            )

        # ── RECONCILIATION WITH /govern/fleet/summary, WHICH PUBLISHES A HIGHER COUNT ──
        #
        # Two Govern screens showing different fleet sizes is the demo problem, and
        # silently picking one number would be a worse fix than explaining both. So the
        # difference is named here, by METHOD and DIRECTION rather than by quoting the
        # other surface's number - a hardcoded "30" would rot the moment the estate
        # changes, and this note is where a viewer looks.
        #
        # Keyed on the no-ARN rows specifically, not on `part.indeterminate`: an agent
        # unreadable because its tag read was DENIED is a different fact with a different
        # fix (grant the permission), and the fleet service cannot see past a denial
        # either. Only the no-ARN rows are ones the deeper read recovers.
        no_arn = sum(
            1 for a in gate_agents
            if a.membership is InventoryMembership.UNREADABLE
            and a.scope_source == SCOPE_TAGS_NO_ARN
        )
        if no_arn:
            notes.append(
                f"METHOD: {no_arn} of those are unreadable HERE because this surface "
                "reads bedrock-agent:ListAgents SUMMARIES, which carry no ARN field at "
                "all, and tags can only be read on an ARN. /govern/fleet/summary pays an "
                "extra bedrock-agent:GetAgent per classic agent, whose response DOES "
                f"include agentArn, so it attributes these {no_arn} and reports an "
                f"in-inventory count {no_arn} HIGHER than the {part.attributed} here, "
                "with 0 unreadable. Both figures are measured; they are not the same "
                "measurement. The gate keeps the cheaper reader on purpose so that it and "
                "/govern/agentcore/agents cannot disagree about who is compliant - and "
                "the difference costs nothing in enforcement, because an agent that a "
                "deeper read finds tagged is excluded either way."
            )
        if blocked_shared:
            notes.append(
                f"{blocked_shared} measured absence(s) are BLOCKED because their "
                f"execution role is shared with {len(collateral_ids)} distinct agent(s) "
                "that are not findings. Enforcing role-blind would have denied those too."
            )
        if role_note:
            notes.append(role_note)
        if discovered.scope_tags_note:
            notes.append(discovered.scope_tags_note)

        return InventoryGateStatus(
            total=part.total,
            in_inventory=part.attributed,
            measured_absence=part.unattributed,
            unreadable=part.indeterminate,
            scope_measured=part.measured,
            partitions=part.partitions and (part.measured + part.indeterminate == part.total),
            tag_dimension_complete=part.complete,
            enforceable_count=enforceable,
            blocked_by_shared_role=blocked_shared,
            collateral_if_role_shared=len(collateral_ids),
            roles_measured=sum(1 for v in roles.values() if v),
            roles_total=attempted,
            role_failures=len(role_errors),
            role_groups=groups,
            agents=sorted(gate_agents, key=lambda x: x.name.lower()),
            live=True,
            source="bedrock+agentcore tags + iam execution roles",
            region=self.region,
            note=" ".join(notes) if notes else None,
        )

    # ───────────────────────────────── enforce ─────────────────────────────────

    @staticmethod
    def _refusal_reason(status: InventoryGateStatus) -> Optional[str]:
        """Why the whole operation must be refused, or None to proceed.

        WHAT "THE TAG DIMENSION IS NOT LIVE" MEANS HERE, PRECISELY. The refusal is keyed
        on whether ANYTHING was measured, not on `scope_tags_live` / `tag_dimension_
        complete`. Those flags mean "EVERY agent was measured", and on the reference
        account they are False purely because 7 classic agents have no readable ARN -
        so keying the refusal off them would make enforcement permanently impossible and
        would reduce the three-state model to a two-state one with extra steps.

        The honest precondition is: at least one agent's attribution was actually
        established, so that "carries no tag" is a reading rather than a default. When
        nothing was measured, "no tag" and "we never looked" are the same value, and
        acting on that is precisely the error this gate exists to prevent.
        """
        if not status.live:
            return (
                "Refused: the agent inventory could not be read, so there is no measured "
                "absence to act on. Nothing was enforced."
            )
        if not status.partitions:
            # Should be unreachable - the counts are derived from the rows. Refusing
            # rather than trusting it, because an inconsistent partition means the
            # membership of some agent is ambiguous.
            logger.error(
                "Inventory gate counts do not partition the fleet (%s/%s/%s of %s); "
                "refusing to enforce from an inconsistent reading",
                status.in_inventory, status.measured_absence, status.unreadable,
                status.total,
            )
            return (
                "Refused: the three membership counts do not partition the fleet, so at "
                "least one agent's membership is ambiguous. Nothing was enforced."
            )
        if not status.scope_measured:
            # TWO DISTINCT CASES, and the old single sentence could contradict itself
            # across them. `not status.scope_measured` is true for None (the tag
            # dimension was never measured) AND for a measured 0 (every agent's tag
            # read failed), and the counts were rendered through `or 0` — so the
            # unmeasured arm printed "measured NOTHING on this reading (0 of 0 agents
            # unreadable)", which says in the same breath that nothing was read and
            # that nothing was unreadable. The refusal is right in both cases; only
            # the prose was wrong, so each case now states its own counts or says it
            # has none.
            #
            # The None arm is currently UNREACHABLE: `status.live` is checked above and
            # the live path always sets the four counts from the same partition. The
            # guard stays anyway. `not X` is the honest precondition — it has to catch
            # the measured zero, which IS reachable (a fleet where every tag read is
            # refused) — and once the branch admits None it must not print a number it
            # does not have. Narrowing the test to `== 0` would silently resume
            # ENFORCING on a None, which is the exact failure this gate exists to
            # prevent, and that is a far worse trade than one unreachable sentence.
            if status.scope_measured is None:
                return (
                    "Refused: the use-case tag dimension was not measured on this reading "
                    "and reported no agent counts at all, so no agent's absence from the "
                    "inventory has been established. An unread tag is not an absent tag. "
                    "Nothing was enforced."
                )
            if status.unreadable is not None and status.total is not None:
                detail = f"{status.unreadable} of {status.total} agents unreadable"
            else:
                detail = "the unreadable/total split was itself not reported"
            return (
                "Refused: the use-case tag dimension measured 0 attributions on this "
                f"reading ({detail}), so no agent's absence from the inventory has been "
                "established. An unread tag is not an absent tag. Nothing was enforced."
            )
        return None

    def enforce(
        self,
        request: InventoryGateEnforceRequest,
        requested_by: Optional[str] = None,
    ) -> InventoryGateEnforceResponse:
        """Plan (default) or apply the inventory restriction.

        Acts ONLY on agents the status pass marked ENFORCEABLE, which by construction
        means a measured absence on an exclusively occupied execution role.
        """
        status = self.status()
        refusal = self._refusal_reason(status)
        if refusal:
            return InventoryGateEnforceResponse(
                dry_run=request.dry_run,
                refused=True,
                refusal_reason=refusal,
                excluded=[
                    EnforcementAction(
                        agent_id=a.agent_id, name=a.name, membership=a.membership,
                        verdict=a.verdict, role_name=a.execution_role_name,
                        detail=a.verdict_detail or "Not assessed; the operation was refused.",
                    ) for a in status.agents
                ],
                counts_source=status,
                reason=request.reason,
                requested_by=requested_by,
                note=(
                    "No AWS call was made. The refusal is a precondition failure, not a "
                    "finding that the estate is clean."
                ),
            )

        wanted = {i.strip() for i in request.agent_ids if i.strip()}
        enforceable: List[EnforcementAction] = []
        excluded: List[EnforcementAction] = []
        roles_would_deny: List[str] = []

        for a in status.agents:
            action_detail = a.verdict_detail

            if a.verdict is not EnforcementVerdict.ENFORCEABLE:
                excluded.append(EnforcementAction(
                    agent_id=a.agent_id, name=a.name, membership=a.membership,
                    verdict=a.verdict, role_name=a.execution_role_name,
                    detail=action_detail,
                ))
                continue

            # A caller-supplied subset can only NARROW the set, never widen it: the
            # filter is applied after the verdict, so naming an id is not a route around
            # the invariant.
            if wanted and a.agent_id not in wanted:
                excluded.append(EnforcementAction(
                    agent_id=a.agent_id, name=a.name, membership=a.membership,
                    verdict=a.verdict, role_name=a.execution_role_name,
                    detail=(
                        "Enforceable, but not named in this request's agent_ids, so it "
                        "was not acted on."
                    ),
                ))
                continue

            # ── BELT AND BRACES ──
            #
            # The verdict pass above already guarantees MEASURED_ABSENCE here; this
            # re-asserts it immediately before the action, so a future edit that lets an
            # unreadable or compliant agent reach this point REFUSES rather than
            # enforcing. Same shape as the guardrail arm of `run_auto_detection` in
            # govern_compliance_service: a logger.error plus a forced downgrade, not a
            # silent pass. A wrong Deny here is a production outage on a third party's
            # agent, so the duplicated check is cheap at any price.
            if a.membership is not InventoryMembership.MEASURED_ABSENCE:
                logger.error(
                    "INVENTORY GATE SAFETY GUARD TRIPPED: agent=%s reached the enforce "
                    "action with membership=%s, which is not a measured absence. "
                    "Refusing to restrict it. This is a code defect in the verdict pass, "
                    "not a condition of the estate.",
                    a.agent_id, a.membership.value,
                )
                excluded.append(EnforcementAction(
                    agent_id=a.agent_id, name=a.name, membership=a.membership,
                    verdict=EnforcementVerdict.EXCLUDED_TAG_UNREADABLE
                    if a.membership is InventoryMembership.UNREADABLE
                    else EnforcementVerdict.EXCLUDED_IN_INVENTORY,
                    role_name=a.execution_role_name,
                    detail=(
                        "Excluded by the pre-action safety guard: it was marked "
                        f"enforceable but its membership is {a.membership.value}, not a "
                        "measured absence. Nothing was done to it."
                    ),
                ))
                continue

            # Second limb of the same guard: re-prove role exclusivity from the group
            # table rather than trusting the verdict, because the blast radius of a
            # shared role is the other half of the safety story.
            blockers = [
                o for o in a.shares_role_with
                if o.membership is not InventoryMembership.MEASURED_ABSENCE
            ]
            if blockers:
                logger.error(
                    "INVENTORY GATE SAFETY GUARD TRIPPED: agent=%s was marked "
                    "enforceable but its execution role is shared with %d agent(s) that "
                    "are not measured absences. Refusing to restrict it.",
                    a.agent_id, len(blockers),
                )
                excluded.append(EnforcementAction(
                    agent_id=a.agent_id, name=a.name, membership=a.membership,
                    verdict=EnforcementVerdict.BLOCKED_SHARED_ROLE,
                    role_name=a.execution_role_name,
                    detail=(
                        "Excluded by the pre-action safety guard: its execution role is "
                        f"shared with {len(blockers)} agent(s) that are not findings. "
                        "Nothing was done to it."
                    ),
                ))
                continue

            # ── Delegate to the kill switch. NO parallel suppression mechanism. ──
            #
            # The restriction IS the kill switch's access-revocation limb: an inline Deny
            # named AvaAgentKillSwitchDeny on the execution role, reversible with
            # DeleteRolePolicy via the disarm endpoint. Reusing it means one mechanism to
            # audit, one policy name to grep for, and one documented set of things it
            # deliberately does not do.
            # PIN THE ROLE THE EXCLUSIVITY PROOF WAS RUN AGAINST. `execution_role_name` is
            # the role the two guard limbs above reasoned about; the kill switch accepts an
            # ARN, a mask_arn tail or a bare name and reduces all three to a role name, so
            # the bare name is a valid expectation. If the agent has been redeployed onto a
            # different role since the (up to _TTL seconds old) status read, the
            # access-revocation limb is REFUSED and nothing is written. None when the role
            # was never read: nothing was proved, so there is no expectation to state.
            ks = self._killswitch.arm(
                a.agent_id,
                AgentKillSwitchRequest(
                    reason=f"AI-inventory gate: {request.reason}",
                    dry_run=request.dry_run,
                ),
                requested_by=requested_by,
                expected_role=a.execution_role_name,
            )

            # THIRD LIMB OF THE GUARD: did the mechanism target the role we ANALYSED?
            #
            # `arm()` re-resolves the execution role for itself rather than accepting one,
            # which is good (an independent second read) and is also a seam: the gate
            # proved EXCLUSIVITY for one role, and if arm() resolved a different one then
            # that proof does not cover what gets written. The two can diverge if the
            # agent is redeployed onto a new role between the status read - which may be
            # up to _TTL seconds old - and this call.
            #
            # Compared on the masked tail because that is what LimbResult.target carries;
            # a full ARN must not be held here.
            #
            # THE RACE IS NOW PREVENTED, NOT MERELY RECORDED (2026-11-02). The sentences
            # that used to end this comment said preventing it "needs arm() to accept an
            # expected-role argument, which is a change to a shared mechanism and is
            # reported rather than taken". That change had already been taken - arm()
            # accepts `expected_role`, and `_expected_role_refusal`'s docstring names "the
            # inventory gate proves exclusivity for one role" as one of the two reasons it
            # exists - so the explanation of a deferral had become the reason nobody wired
            # it up. The kwarg is now passed above.
            #
            # This comparison is DELIBERATELY KEPT as a second, independent check: the
            # refusal closes the window between the status read and the call, and this
            # closes the one between the refusal's own resolve and the write. A visible
            # consequence of the kwarg: a DRY RUN for an agent whose role has moved now
            # reports a FAILED ExpectedRoleMismatch limb rather than a planned one.
            revocation = next(
                (l for l in ks.limbs if l.limb.value == "access_revocation"), None
            )
            targeted = revocation.target if revocation else None
            role_mismatch = bool(
                targeted and a.execution_role_masked and targeted != a.execution_role_masked
            )
            if role_mismatch:
                logger.error(
                    "INVENTORY GATE ROLE MISMATCH: agent=%s was analysed against role %s "
                    "but the kill switch targeted %s. The exclusivity proof does not "
                    "cover the role that was acted on. dry_run=%s",
                    a.agent_id, a.execution_role_masked, targeted, request.dry_run,
                )

            # Did the limb actually plan or apply? With `expected_role` pinned above, a
            # role that moved makes this FAILED and NOTHING is written - so describing the
            # action as "WOULD attach inline policy ... No other fleet agent occupies that
            # role" would be a false statement about both the write AND the blast radius.
            # The refusal's own detail is published instead, verbatim.
            revocation_refused = bool(
                revocation and revocation.outcome.value in ("failed", "unavailable")
            )
            if revocation_refused:
                detail = (
                    f"NOT ENFORCED. The kill switch refused the access-revocation limb, so "
                    f"no policy was attached to role {a.execution_role_name}: "
                    f"{revocation.detail}"
                )
            else:
                detail = (
                    f"WOULD attach inline policy {KILLSWITCH_POLICY_NAME} to role "
                    f"{a.execution_role_name}, denying this agent the ability to "
                    "invoke a model or any bedrock-agentcore action. No other fleet "
                    "agent occupies that role. Reversible via the kill-switch disarm "
                    "endpoint."
                ) if request.dry_run else (
                    f"Restricted: {KILLSWITCH_POLICY_NAME} applied to role "
                    f"{a.execution_role_name}. armed={ks.armed}."
                )
            # `roles_would_deny` must not claim a role that was refused.
            if (
                not revocation_refused
                and a.execution_role_name
                and a.execution_role_name not in roles_would_deny
            ):
                roles_would_deny.append(a.execution_role_name)
            enforceable.append(EnforcementAction(
                agent_id=a.agent_id, name=a.name, membership=a.membership,
                verdict=a.verdict, role_name=a.execution_role_name,
                detail=detail + (
                    " WARNING: the kill switch re-resolved this agent's execution role "
                    f"as {targeted}, which is NOT the role {a.execution_role_masked} the "
                    "exclusivity analysis was run against. Treat the blast radius above "
                    "as unverified."
                    if role_mismatch else ""
                ),
                limbs=ks.limbs,
            ))

        if not request.dry_run and enforceable:
            logger.warning(
                "AI-INVENTORY GATE ENFORCED: %d agent(s) restricted on %d role(s) by=%s "
                "reason=%r agents=%s",
                len(enforceable), len(roles_would_deny), requested_by or "unknown",
                request.reason, [a.agent_id for a in enforceable],
            )

        unreadable_names = [
            a.name for a in status.agents
            if a.verdict is EnforcementVerdict.EXCLUDED_TAG_UNREADABLE
        ]
        note_parts = [
            "DRY RUN - no AWS write was made. Send dry_run=false to enforce."
            if request.dry_run else
            "Live run. Each restriction is reversible via POST "
            "/govern/agent-killswitch/{agent_id}/disarm.",
            f"{len(enforceable)} agent(s) in the enforce set, {len(excluded)} excluded.",
        ]
        if unreadable_names:
            note_parts.append(
                f"{len(unreadable_names)} agent(s) excluded, NOT enforced, reason: tag "
                f"unreadable - {', '.join(sorted(unreadable_names))}."
            )
        if status.blocked_by_shared_role:
            note_parts.append(
                f"{status.blocked_by_shared_role} measured absence(s) blocked by a "
                f"shared execution role, which would have taken "
                f"{status.collateral_if_role_shared} non-finding agent(s) with them."
            )
        # `enforceable` is the set this run ATTEMPTED, and with `expected_role` pinned some
        # of those attempts can now be REFUSED by the kill switch - a role that moved
        # between the status read and the call. Counted in the note because
        # `InventoryGateEnforceResponse` has no field for it; adding `refused_count` beside
        # `enforceable` is the better home and needs models/govern_inventory_gate.py.
        role_refusals = [
            a.agent_id for a in enforceable if (a.detail or "").startswith("NOT ENFORCED")
        ]
        if role_refusals:
            note_parts.append(
                f"{len(role_refusals)} of those {len(enforceable)} were REFUSED by the "
                f"kill switch and NOTHING was written for them ({', '.join(role_refusals)}) "
                f"- their execution role changed after the exclusivity analysis, so the "
                f"proof no longer covered the role that would have been denied. Re-read "
                f"the status and retry."
            )

        return InventoryGateEnforceResponse(
            dry_run=request.dry_run,
            refused=False,
            refusal_reason=None,
            enforceable=enforceable,
            excluded=excluded,
            roles_would_deny=sorted(roles_would_deny),
            counts_source=status,
            reason=request.reason,
            requested_by=requested_by,
            note=" ".join(note_parts),
        )
