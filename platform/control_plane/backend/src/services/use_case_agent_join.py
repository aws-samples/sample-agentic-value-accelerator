"""THE resolver for "which agents belong to this use case?" — one body, several callers.

WHY THIS MODULE EXISTS
----------------------
Three surfaces needed the same join and two of them had already grown their own copy:

    govern_use_case_portfolio_service._agents_by_use_case   -> {uc: [agent NAMES]}
    govern_use_case_gate_service._load_agents               -> {uc: [agent DICTS]}

Both bodies carry the same `scope_live`-before-`scope_use_case_id` ordering and the same
coverage arithmetic, independently restated. `core/use_case_scope.py`'s header records
what happens when that goes wrong: `govern_fleet_service` and `govern_agentcore_service`
once read two different spellings of the tag, so a tag written to satisfy either surface
was invisible to the other. Two copies of a join rule is two places it can stop agreeing,
and the per-use-case build posture would have made it three.

So the BODY lives here and `_agents_by_use_case` delegates to it. That method's external
contract is unchanged - same tuple, same source strings, same note text - because it is
read by a demo-visible board; only the arithmetic moved.

THE ORDERING IS THE POINT, AND IT IS NOT A STYLE PREFERENCE
-----------------------------------------------------------
`scope_live` is tested FIRST. An agent whose tag read was denied, errored, or had no ARN
to read ALSO has a null `scope_use_case_id`, so testing the id first files "we could not
look" under "carries no tag" - and that bucket is the shadow-AI finding. Publishing an
IAM gap as an ungoverned fleet is the alarming direction, which is why every count this
module produces is a FLOOR whenever `unmeasured > 0` and says so in its own note.

WHY IT TAKES THE FLEET SERVICE AND NOT A REGION
-----------------------------------------------
The caller owns the fleet instance, and that is load-bearing for cost: the fleet read is
~38-66s cold and `_fetch_all_agents` is NOT itself cached (each public accessor caches its
own aggregate). Handing the service in lets one request resolve the join once and share it
across every signal that needs it, which is what `_Signals` in the gate service does.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from core.use_case_scope import AGENT_USE_CASE_TAG, normalize_uc_id
from models.govern_use_case_portfolio import JoinCoverage

logger = logging.getLogger(__name__)


@dataclass
class AgentUseCaseJoin:
    """Agents attributed to each use case by the `ava:use-case-id` tag, with coverage.

    `by_use_case` holds the FULL agent dicts, not names: callers need `execution_role_arn`,
    `platform` and `name` off the same rows, and a names-only join forces a second fleet
    read to get them back. `agent_names()` is the narrower view the portfolio board wants.

    `live` is False for every not-measured outcome, and `coverage.source` names which one.
    A caller MUST NOT read `by_use_case` as "the agents of this use case" when `live` is
    False - it is "the agents we could attribute", which on a failed read is `{}` and is
    not the same claim as an empty fleet.
    """

    by_use_case: Dict[str, List[Dict[str, Any]]] = field(default_factory=dict)
    #: Agents whose tag was READ and carries no valid use case. A MEASURED finding - this is
    #: the shadow-AI population - and it is carried rather than dropped because it is
    #: load-bearing for anything that reasons about a SHARED resource. An execution role
    #: occupied by one of these is not exclusive to any use case, and a consumer that only
    #: saw `by_use_case` would conclude it was. Distinct from `unmeasured`, which is the
    #: count of agents whose tag could not be read at all.
    unattributed: List[Dict[str, Any]] = field(default_factory=list)
    measured: int = 0
    unmeasured: int = 0
    live: bool = False
    coverage: Optional[JoinCoverage] = None

    def agent_names(self) -> Dict[str, List[str]]:
        """`{uc-id: [display names]}` — the shape the portfolio board publishes.

        The fallback chain `agent_name` -> `name` -> `agent_id` -> `"unnamed"` is carried
        verbatim from `_agents_by_use_case`, including the literal `"unnamed"`. The fleet
        rows use `name`/`id`; `agent_name`/`agent_id` are the operations service's
        spelling, and accepting both is what lets either population feed this join.
        """
        return {
            uc_id: [
                str(
                    a.get("agent_name")
                    or a.get("name")
                    or a.get("agent_id")
                    or a.get("id")
                    or "unnamed"
                )
                for a in agents
            ]
            for uc_id, agents in self.by_use_case.items()
        }


def not_requested_join(note: str) -> AgentUseCaseJoin:
    """The join for a request that deliberately did not pay for the fleet read.

    A SEPARATE CONSTRUCTOR rather than a flag, so the `not-requested` coverage can never
    be produced by accident alongside a real read. `complete=False` with `measured=0`:
    nothing was measured, so this is UNKNOWN and NOT zero agents, and the note has to say
    so because a reader seeing `agent_count: 0` will otherwise treat it as the answer.
    """
    return AgentUseCaseJoin(
        live=False,
        coverage=JoinCoverage(
            source="not-requested", complete=False, measured=0, unmeasured=0, note=note
        ),
    )


def resolve_agents_by_use_case(fleet: Any) -> AgentUseCaseJoin:
    """Resolve the fleet into `{uc-id: [agent dicts]}` plus its coverage. Never raises.

    `fleet` is a `GovernFleetService` (or None). Every failure mode returns a join whose
    `live` is False and whose `coverage.source` names the cause, because each needs a
    different response: wire the service, grant the read, retry, or fix a renamed field.
    """
    if fleet is None:
        return AgentUseCaseJoin(
            live=False,
            coverage=JoinCoverage(
                source="not-wired",
                complete=False,
                measured=0,
                unmeasured=0,
                note=(
                    "No fleet service is wired in, so no agent can be attributed to a use "
                    "case. Every agent count is UNKNOWN, not zero."
                ),
            ),
        )

    try:
        # `_fetch_all_agents()`, NOT `get_inventory()`. get_inventory returns model
        # BREAKDOWNS (`by_model: List[InventoryRow]`), which carry no `scope_live` or
        # `scope_use_case_id` at all - so the join read UNPARSED for every use case. It
        # is private, and that is a deliberate trade: it is the ONLY accessor returning
        # the per-agent dicts after `_apply_declared_governance` has resolved the
        # use-case tag onto them, which is the whole population this join needs.
        inventory = fleet._fetch_all_agents()
    except Exception:  # noqa: BLE001 - any fleet failure is the same coverage gap
        logger.warning("fleet read failed for the use-case agent join", exc_info=True)
        return AgentUseCaseJoin(
            live=False,
            coverage=JoinCoverage(
                source="unavailable",
                complete=False,
                measured=0,
                unmeasured=0,
                note=(
                    "The fleet could not be read, so the build join is unknown rather "
                    "than empty. Do not render zero agents."
                ),
            ),
        )

    rows = agent_rows(inventory)
    if rows is None:
        return AgentUseCaseJoin(
            live=False,
            coverage=JoinCoverage(
                source="unparsed",
                complete=False,
                measured=0,
                unmeasured=0,
                note=(
                    "The fleet answered but in a shape this build does not recognise, so "
                    "no agent could be attributed and the count is UNKNOWN rather than "
                    "zero. This usually means a fleet response field was renamed."
                ),
            ),
        )
    return attribute_agent_rows(rows)


def attribute_agent_rows(rows: List[Dict[str, Any]]) -> AgentUseCaseJoin:
    """THE attribution body. Pure: takes rows, does no I/O, never raises.

    SPLIT OUT FROM `resolve_agents_by_use_case` so a caller that wants to own its own
    error handling can still share this one loop. `govern_use_case_evidence_service` is
    that caller, and its reason is good: it runs the failed fetch through
    `_denial_reason`, which reads the RAW error message to tell an IAM denial (names a
    principal and an action) from a SERVICE-level refusal (says "your account"). Those
    need different remedies, and this repo has already shipped a `grant-iam` hint for
    something no IAM change could fix. Funnelling that caller through the fetching
    wrapper would have discarded the exception and replaced a precise remedy with a
    generic "could not be read".

    So: `resolve_agents_by_use_case` = fetch + shape-check + this. This = the rule.
    """
    by_uc: Dict[str, List[Dict[str, Any]]] = {}
    unattributed: List[Dict[str, Any]] = []
    measured = 0
    unmeasured = 0
    for agent in rows:
        if not agent.get("scope_live"):
            # Tag unreadable: denied, errored, or the resource had no ARN to read.
            unmeasured += 1
            continue
        measured += 1
        uc_id = normalize_uc_id(agent.get("scope_use_case_id") or agent.get("use_case_id"))
        if uc_id is None:
            # Measured absence: the tag genuinely is not there. A real finding, but not
            # attributable to any use case, so it contributes to no `by_use_case` row -
            # and it is KEPT, because a shared resource (an execution role, a log group)
            # occupied by one of these is not exclusive to any use case, and a consumer
            # that cannot see them would conclude that it is.
            unattributed.append(agent)
            continue
        by_uc.setdefault(uc_id, []).append(agent)

    complete = unmeasured == 0
    total = measured + unmeasured
    if not complete:
        note = (
            f"{unmeasured} of {total} agents had an unreadable "
            f"`{AGENT_USE_CASE_TAG}` tag (denied, errored, or no ARN to read), so "
            "every agent count here is a FLOOR. An unreadable tag is not an absent "
            "one, and the two must not be added together."
        )
    elif measured and not by_uc:
        # MEASURED ZERO ATTRIBUTION, and it needs its own sentence. Measured against live
        # us-east-1 on 2026-11-25: 55 agents, `scope_live` True on ALL 55, `scope_source`
        # `tags-absent` on all 55 - so the join legitimately yields nothing and NOTHING
        # was denied. Without this note the caller sees an empty map beside
        # `complete=True, note=None` and cannot tell a fully-read untagged estate from a
        # read that quietly returned nothing, which is the same unexplained-empty defect
        # this module is organised against. This is also the ONE case where a zero with
        # `complete=True` is the honest answer and the counts are NOT a floor.
        #
        # Do NOT restate CLAUDE.md's "30 of 38 agents carry the tag" - it is not
        # reproducible in us-east-1 and was a different region or a different day.
        note = (
            f"All {measured} agents' `{AGENT_USE_CASE_TAG}` tags were read successfully and "
            "NONE of them carries one, so 0 agents are attributed to any use case. This is "
            "a MEASURED ZERO, not a failed read and not a floor: every agent in the estate "
            "is honestly unattributed, which is the shadow-AI finding rather than a gap in "
            "this join. Tag the agents to attribute them."
        )
    elif not total:
        # Both platform listings succeeded and returned nothing.
        note = (
            "The fleet was read successfully and contains no agents, so there is nothing to "
            "attribute. A measured empty estate, not a failed read."
        )
    else:
        note = None

    return AgentUseCaseJoin(
        by_use_case=by_uc,
        unattributed=unattributed,
        measured=measured,
        unmeasured=unmeasured,
        live=True,
        coverage=JoinCoverage(
            source=f"aws-resource-tag:{AGENT_USE_CASE_TAG}",
            complete=complete,
            measured=measured,
            unmeasured=unmeasured,
            note=note,
        ),
    )


def agent_rows(inventory: Any) -> Optional[List[Dict[str, Any]]]:
    """Pull the agent rows out of whatever shape the fleet service returned.

    Defensive on purpose: the fleet response field name has moved before, and a wrong
    attribute would RAISE rather than degrade - taking out a whole surface for a rename.

    `None`, NOT `[]`, on an unrecognised shape. An empty list is indistinguishable from
    "the fleet has no agents", and a caller turned that into
    `measured=0, unmeasured=0, complete=True, note=None` - a not-measured zero published
    as complete coverage, which is the exact defect class this module is organised
    against. None gives the caller something it can report as unknown.
    """
    # `_fetch_all_agents` returns a 4-tuple whose first element is the agent list. Handled
    # first and explicitly, because a tuple is iterable and a looser shape-sniffer would
    # happily treat the whole tuple as rows and then fail per-element.
    if isinstance(inventory, tuple) and inventory and isinstance(inventory[0], list):
        return [g if isinstance(g, dict) else g.model_dump() for g in inventory[0]]
    for attr in ("agents", "items", "rows", "inventory"):
        got = getattr(inventory, attr, None)
        if isinstance(got, list):
            return [g if isinstance(g, dict) else g.model_dump() for g in got]
    if isinstance(inventory, dict):
        for key in ("agents", "items", "rows", "inventory"):
            got = inventory.get(key)
            if isinstance(got, list):
                return [g if isinstance(g, dict) else dict(g) for g in got]
    logger.warning("fleet inventory shape not recognised: %s", type(inventory).__name__)
    return None
