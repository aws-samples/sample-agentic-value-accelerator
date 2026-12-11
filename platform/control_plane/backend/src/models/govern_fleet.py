"""Govern Fleet — Server-side aggregation for 10k+ agent fleet scaling.

Pre-aggregates agent inventory data into governance-relevant rollups (summary,
segments, exception queue) so the frontend never fetches 10k raw agent records.

Sources: Bedrock Agents, AgentCore runtimes, AVA deployments, multi-cloud connector
metadata. Aggregation runs server-side with caching; the client receives pre-computed
counts and a bounded exception queue.
"""

from __future__ import annotations

from typing import List, Literal, Optional

from pydantic import BaseModel, Field

from models.govern_region_provenance import RegionProvenance


# The value every "not determined" bucket and key uses, so one string is searchable across
# the API, the aggregations and the UI rather than four near-identical spellings.
NOT_DETERMINED = "not determined"


class GovernanceDistribution(BaseModel):
    """Governance status distribution across the fleet.

    `unknown` means the status could NOT BE DETERMINED, not that an agent is in a state
    called unknown. It is the honest bucket for an agent whose compliance depends on
    attributes AWS does not publish - see FleetSummary for which ones those are.
    """

    compliant: int = 0
    review_needed: int = 0
    blocked: int = 0
    unknown: int = Field(
        0,
        description=(
            "Governance could not be determined for this many agents. Compliance depends "
            "on policy attachment, autonomy scope and environment; where those are "
            "unmeasured, no verdict is published. NOT a violation count."
        ),
    )


class RiskDistribution(BaseModel):
    """Risk tier distribution (0-100 score bucketed into 4 tiers).

    `not_determined` exists because risk here is a composite of autonomy scope,
    environment, open incidents and policy attachment - and the first three have no AWS
    source on this estate. This distribution used to have no such bucket, so a score
    computed from four hardcoded constants put the whole fleet in `high`.
    """

    critical: int = Field(0, description="score >= 75")
    high: int = Field(0, description="50 <= score < 75")
    medium: int = Field(0, description="25 <= score < 50")
    low: int = Field(0, description="score < 25")
    not_determined: int = Field(
        0,
        description=(
            "Agents whose risk score could not be computed because its inputs are "
            "unmeasured. Render as a separate state, never folded into `low`."
        ),
    )


class ScopeDistribution(BaseModel):
    """Autonomy scope distribution (AWS Scoping Matrix L1-L4).

    Autonomy scope is an AVA governance concept with NO field or tag behind it on either
    Bedrock Agents or AgentCore runtimes, so on an estate with no operator-supplied
    classification every agent lands in `not_determined`. It previously defaulted to L3
    for every agent, which made this distribution a constant.
    """

    l1_no_agency: int = Field(0, alias="1")
    l2_prescribed: int = Field(0, alias="2")
    l3_supervised: int = Field(0, alias="3")
    l4_full_agency: int = Field(0, alias="4")
    not_determined: int = Field(
        0,
        description=(
            "Agents with no declared autonomy scope. AWS publishes no scope attribute, so "
            "this is the expected bucket until an operator classifies the agent."
        ),
    )

    class Config:
        populate_by_name = True


class FleetSummary(BaseModel):
    """Pre-aggregated fleet summary — the only thing the hero needs (no row rendering).

    WHAT IS MEASURED AND WHAT IS NOT, on a Bedrock + AgentCore estate
    -----------------------------------------------------------------
    Measured, per agent, from AWS:
      - `model`          classic agents only, `GetAgent.foundationModel`
      - `has_policy`     classic agents only, `GetAgent.guardrailConfiguration`
      - `network_mode`   AgentCore only, `GetAgentRuntime.networkConfiguration`
      - `status`         both platforms, from the list call

    NOT published by AWS anywhere on this estate, and therefore never asserted here:
      - `environment`    no environment/env/stage tag exists on any Bedrock resource
      - `scope_level`    an AVA governance concept with no AWS field or tag
      - `open_incidents` this service joins no incident source
      - `model`          for AgentCore runtimes - it lives in the container code, not the API
      - `has_policy`     for AgentCore runtimes - the API exposes no policy/guardrail field

    Every counter below that depends on an unmeasured input is Optional and is None rather
    than 0, because a 0 on this object reads as a measured absence ("no prod full-agency
    agents", "no unprotected agents") and that is the specific claim this service cannot
    make. The distributions carry their own `not_determined` buckets for the same reason.
    """

    total: int = 0
    governance: GovernanceDistribution = Field(default_factory=GovernanceDistribution)
    risk: RiskDistribution = Field(default_factory=RiskDistribution)
    scope: ScopeDistribution = Field(default_factory=ScopeDistribution)
    prod_full_agency: Optional[int] = Field(
        None,
        description=(
            "Agents that are both prod and scope L4 - the highest blast radius. None when "
            "environment or scope is unmeasured for the fleet, because 0 would assert that "
            "no such agent exists when the question was never answerable."
        ),
    )
    open_incidents: Optional[int] = Field(
        None,
        description=(
            "Sum of the per-agent open-incident counts for incidents that are NOT demo "
            "seed, i.e. the number of MEASURED (agent, open incident) ASSOCIATIONS - not "
            "a count of distinct incidents. An incident names many agents in "
            "`affected_agents`, so this double-counts by design: measured 2026-10-22, it "
            "read 20 while the Operations store held 5 open incidents. Do not present it "
            "as an incident count; it answers 'how much of the fleet is touched by an "
            "open incident'. The Operations module owns the distinct incident count. "
            "None means the incident source was unreadable - 0 would assert an "
            "incident-free fleet. READ `open_incidents_seeded` BESIDE THIS: all six rows "
            "in the reference account's store are demo seed, so this field is 0 there "
            "while the store is full. "
            "(This description previously said this service joins no incident source. "
            "That was true before _apply_open_incidents existed and is now wrong.)"
        ),
    )
    open_incidents_seeded: Optional[int] = Field(
        None,
        description=(
            "The SEEDED half of the same split: (agent, open incident) associations whose "
            "incident carries the demo seeder's markers (a `demo-seed` or "
            "`AVA-DEMO-SEED:<slug>` tag, else a `[DEMO] ` title prefix - see "
            "core/incident_provenance.py, the same predicate /govern/operations renders). "
            "Published so the measured count above has a visible denominator: `0 open` "
            "beside `20 seeded` is a very different statement from `0 open` beside "
            "`0 seeded`. EXCLUDED from every governance verdict, risk score and attention "
            "reason by design - a plant must not grade an estate. None when the incident "
            "source was unreadable, same as the measured half."
        ),
    )
    unprotected: Optional[int] = Field(
        None,
        description=(
            "Agents MEASURED to have no guardrail/policy attached. Counts only agents whose "
            "policy state was actually read - see `policy_unmeasured` for the rest. None "
            "when no agent's policy state could be read at all."
        ),
    )
    policy_unmeasured: int = Field(
        0,
        description=(
            "Agents whose policy attachment could not be read. AgentCore's control-plane "
            "API exposes no guardrail or policy field, so every runtime lands here - which "
            "is why the previous hardcoded `has_policy=True` for AgentCore was not merely "
            "unmeasured but affirmatively wrong."
        ),
    )
    public_network: Optional[int] = Field(
        None,
        description=(
            "AgentCore runtimes MEASURED as networkMode=PUBLIC, a real governance signal "
            "this fleet view previously ignored. None when no runtime's network mode could "
            "be read."
        ),
    )
    # ─────────── Inventory binding (HKMA Principle A.3) ───────────
    # A.3 requires an up-to-date inventory of APPROVED use cases and that use of
    # solutions outside it be restricted. These counts are what makes that auditable
    # rather than aspirational.
    #
    # THE JUSTIFICATION THAT USED TO SIT HERE WAS FALSE, and it was the defect. It read:
    # "they are plain ints because the binding is always measurable: the
    # `ava:use-case-id` tag is either on the resource or it is not, and that read either
    # succeeded or the whole fleet read failed." The second clause does not hold. The
    # tag read is a SEPARATE per-agent API call (`ListTagsForResource`) from the
    # inventory listing, and it fails on its own - a denial, a throttle, or a GetAgent
    # that never answered and so yielded no ARN. The fleet listing succeeds, `live` is
    # True off that listing, and the agent whose tags nobody could read used to land in
    # `not_in_inventory`: the SHADOW-A.I. bucket. An alarming verdict manufactured from
    # a permission error, which then reached HKMA-A-3 as OUTCOME_FAIL at confidence 0.8.
    #
    # So there are FOUR buckets now, and the first three partition only the agents whose
    # tags were actually READ:
    #
    #   in_inventory             tag read, resolves to a registered use case
    #   not_in_inventory         tag read, NO tag -> a MEASURED absence, the finding
    #   dangling_use_case_refs   tag read, tag resolves to nothing -> a broken reference
    #   inventory_unreadable     tag NOT read -> UNKNOWN, which is not an absence
    #
    # `in_inventory + not_in_inventory + dangling_use_case_refs + inventory_unreadable
    # == total`, asserted in govern_fleet_service._fetch_summary.
    in_inventory: int = Field(
        0,
        description=(
            "Agents whose tags were READ and carry an `ava:use-case-id` tag that resolves "
            "to a registered use case. These are the agents whose owner, environment and "
            "autonomy scope can be populated from a declaration."
        ),
    )
    not_in_inventory: int = Field(
        0,
        description=(
            "Agents whose tags were READ and carry NO `ava:use-case-id` tag. This is the "
            "shadow-A.I. count: a deployed agent that no registered use case claims, "
            "which HKMA Principle A.3 expects to be restricted. Detectable from AWS alone "
            "- an untagged resource is the finding - so it does not depend on AVA being "
            "consulted.\n\n"
            "A MEASURED absence only. An agent whose tag read was refused is NOT counted "
            "here; it is in `inventory_unreadable`. Counting it here was the defect: it "
            "turned an IAM gap into a governance finding."
        ),
    )
    dangling_use_case_refs: int = Field(
        0,
        description=(
            "Agents whose tags were READ and carry a `uc-` id that no registered use case "
            "claims. A broken reference, which is a DIFFERENT finding from being "
            "untagged: someone intended to bind this agent and the target is gone or was "
            "never created."
        ),
    )
    inventory_unreadable: int = Field(
        0,
        description=(
            "Agents whose `ava:use-case-id` attribution could NOT be established at all - "
            "the per-agent `ListTagsForResource` was denied, errored, or there was no ARN "
            "to read tags on. UNKNOWN, not absent, and therefore excluded from the three "
            "counts above rather than folded into any of them.\n\n"
            "A plain int and a MEASURED ZERO when it is 0: every agent in the fleet is "
            "classified into exactly one of the four buckets, so 0 here means every "
            "agent's attribution was established. Non-zero means the three counts above "
            "are FLOORS over `inventory_measured`, not over `total`."
        ),
    )
    inventory_measured: int = Field(
        0,
        description=(
            "Agents whose attribution WAS established, either way: in_inventory + "
            "not_in_inventory + dangling_use_case_refs. The honest denominator for any "
            "'N of the fleet are untagged' sentence - `total` is not, because it includes "
            "the agents nothing could look at. Published so a partial figure reads as a "
            "floor instead of being inferred by subtraction."
        ),
    )
    inventory_method: str = Field(
        "",
        description=(
            "HOW the four counts above were established, named so a viewer can see why "
            "this surface and /govern/inventory-gate/status report DIFFERENT in-inventory "
            "numbers over the same estate. They are both honest; they use different "
            "readers.\n\n"
            "THIS surface pays one `GetAgent` per classic Bedrock agent, and GetAgent's "
            "full response carries `agentArn`, so it can go on to read that agent's tags. "
            "The inventory gate reads only `ListAgents` SUMMARIES, which carry no ARN "
            "field at all (verified against the live account 2026-10-26: the summary keys "
            "are agentId/agentName/agentStatus/latestAgentVersion/updatedAt), so every "
            "classic agent lands in its UNREADABLE bucket. On the reference estate that "
            "is the whole difference: 7 classic agents, so the gate reports 7 fewer "
            "in-inventory than this does and 7 unreadable where this reports 0.\n\n"
            "Neither number is a correction of the other. Compare `inventory_measured` "
            "before comparing `in_inventory`."
        ),
    )
    use_case_resolution_measured: bool = Field(
        False,
        description=(
            "Whether the use-case REGISTRY read that splits `in_inventory` from "
            "`dangling_use_case_refs` succeeded. This is a TIER 1 control-plane read (the "
            "prioritization table) and it fails INDEPENDENTLY of the Tier 2 tag read.\n\n"
            "When False the split is UNMEASURED and `dangling_use_case_refs` must not be "
            "rendered as a finding. Measured 2026-10-26 by pointing Tier 1 at a region "
            "with no such table: `in_inventory` collapsed 30 -> 0 and "
            "`dangling_use_case_refs` went 0 -> 30 with `live` still True and "
            "`inventory_unreadable` still 0 - 30 correctly-tagged agents reported as "
            "broken references, an alarming verdict manufactured from a failed read.\n\n"
            "`not_in_inventory` is NOT affected: it needs only the tag read, so the "
            "shadow-A.I. count stays measured when this is False."
        ),
    )
    # WHY THERE IS NO `discovery_attempted` FIELD HERE.
    #
    # `total` is `len(agents)` and used to be a POST-DROP count: `_fan_out` caught a bare
    # `Exception` so one agent could not cost the fleet, and DISCARDED the row. Measured
    # 2026-10-26 by raising a non-boto error in 3 of 31 AgentCore enrichers: total went
    # 38 -> 35, the four buckets still partitioned (35 == 35 + 0) because the denominator
    # shrank with them, and `source` read "28 AgentCore" with nothing saying 3 were lost.
    # A silently shrinking denominator under a Live badge, invisible to the partition
    # assertion by construction.
    #
    # The fix is in `_fan_out`, which now substitutes a fully-unmeasured placeholder, so
    # `len(out) == len(items)` always and `total` is the discovered count again. A
    # published `discovery_attempted` would therefore be equal to `total` on every
    # response - API surface that can only ever restate another field. The invariant is
    # asserted where both numbers are actually known instead, in `_fan_out` itself.
    #
    # The ONE floor this does not cover: a whole platform's list call failing (so nothing
    # was attempted for it) leaves `total` short with `live` still True. That is disclosed
    # in `source` as "<platform> unavailable (<region>)" and is what `regions` on the
    # response wrapper exists for; it is a region-level fact, not a per-agent one.
    ownerless: Optional[int] = Field(
        None,
        description=(
            "Agents with no named accountable owner - HKMA Principle A.2 requires one per "
            "deployed use case. None when the declarations could not be read at all, "
            "because 0 would assert that every agent has an owner."
        ),
    )
    needs_attention: int = Field(0, description="size of the exception set")
    pct_compliant: Optional[int] = Field(
        None,
        description=(
            "compliant / (compliant + review_needed + blocked) * 100 - a share of the "
            "agents whose governance COULD be determined, NOT a share of the fleet. None "
            "when no agent's governance could be determined. Present it beside "
            "governance.unknown or it reads as a fleet-wide figure."
        ),
    )
    live: bool = False
    source: str = "aggregation"
    note: Optional[str] = None


class FleetSummaryResponse(BaseModel):
    """Response wrapper for fleet summary."""

    summary: FleetSummary
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(
        default=None,
        description=(
            "Which governed regions this aggregate covers. When `unreachable` is "
            "non-empty every total here is a floor, not a count."
        ),
    )


class SegmentRow(BaseModel):
    """One segment (grouped by business unit, provider, or environment).

    THE DENOMINATOR IS THE DETERMINED AGENTS, NOT `total`, and this row used to be the
    only place in the service that disagreed. `FleetSummary.pct_compliant` divides by
    `compliant + review_needed + blocked` and is `None` when none of them is non-zero,
    with a comment explaining why; this row divided by `total` and defaulted to `0`. So a
    segment of 10 agents whose governance nobody could determine published `0% compliant`
    - a measured fleet-wide failure manufactured from ten unanswered questions - while the
    summary over the same agents correctly published nothing at all.
    """

    key: str
    total: int = 0
    compliant: int = 0
    review_needed: int = 0
    blocked: int = 0
    unknown: int = Field(
        0,
        description=(
            "Agents in this segment whose governance could NOT be determined. The field "
            "the row was missing: `compliant + review_needed + blocked` did not sum to "
            "`total` and nothing published the shortfall, so a consumer could not tell a "
            "segment of compliant agents from a segment nobody assessed. NOT a violation "
            "count - see GovernanceDistribution.unknown."
        ),
    )
    critical: int = 0
    high: int = 0
    pct_compliant: Optional[int] = Field(
        None,
        description=(
            "compliant / (compliant + review_needed + blocked) * 100 - a share of the "
            "agents in this segment whose governance COULD be determined, NOT a share of "
            "the segment. None when none could be determined, because 0% there is a "
            "verdict on data nobody read. Render None as 'not determined', never as 0%, "
            "and print `unknown` beside it. Same contract as "
            "FleetSummary.pct_compliant, which this field used to contradict."
        ),
    )


class FleetSegmentsResponse(BaseModel):
    """Segments grouped by a dimension (for heatmap)."""

    group_by: str = Field(..., description="businessUnit | provider | environment")
    segments: List[SegmentRow] = Field(default_factory=list)
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(
        default=None,
        description=(
            "Which governed regions this aggregate covers. When `unreachable` is "
            "non-empty every total here is a floor, not a count."
        ),
    )


class ExceptionAgent(BaseModel):
    """One agent in the exception/attention queue (bounded, never the full fleet).

    The four Optional attributes below were previously required - `environment` was even a
    `Literal["prod","pilot","dev"]`, so the shape itself made "unmeasured" unrepresentable
    and the mapper had no choice but to invent a value. Widening them is what lets the
    queue say "I flagged this agent because I cannot tell whether it is governed", which is
    a different and more actionable statement than "this agent is a prod L4 risk".
    """

    id: str
    name: str
    business_unit: str
    environment: Optional[Literal["prod", "pilot", "dev"]] = Field(
        None,
        description=(
            "None when unmeasured, which is every agent on an estate with no "
            "environment/env/stage tag. Render as 'not determined', never as 'dev'."
        ),
    )
    provider: str
    scope_level: Optional[int] = Field(
        None, ge=1, le=4, description="None when no autonomy scope has been declared"
    )
    governance_status: str
    risk_score: Optional[int] = Field(
        None,
        ge=0,
        le=100,
        description=(
            "None when the composite could not be computed. Never 0 for an unscored "
            "agent - 0 is the lowest risk tier and would read as a clean bill of health."
        ),
    )
    open_incidents: Optional[int] = Field(
        None,
        description=(
            "Open, NON-SEEDED incidents naming THIS agent, joined from the Operations "
            "store by `_apply_open_incidents` against `affected_agents` (exact name, else "
            "the leading `<project>_` segment). 0 is a measured zero; None means the "
            "incident source was unreadable. Read `open_incidents_seeded` beside it: "
            "0 here with a non-zero there means the only rows naming this agent are demo "
            "plants, which is not the same finding as a quiet agent. "
            "(Previously described as 'this service joins no incident source' - stale "
            "since the join landed.)"
        ),
    )
    open_incidents_seeded: Optional[int] = Field(
        None,
        description=(
            "The seeded half of the same join - open incidents naming this agent that "
            "carry the demo seeder's markers (core/incident_provenance.py). Never an "
            "input to `reasons`, `attention_score` or `risk_score`; published only so the "
            "measured count has a denominator."
        ),
    )
    has_policy: Optional[bool] = Field(
        None, description="None when policy attachment could not be read (all AgentCore)"
    )
    network_mode: Optional[str] = Field(
        None,
        description="AgentCore networkConfiguration.networkMode (PUBLIC | VPC); None for classic agents",
    )
    # ─────────── Declared governance, from the bound use case ───────────
    # These were resolved onto the agent and then DROPPED here: the summary's
    # `ownerless` count was computed from `owner`, but the per-agent view that an
    # operator actually reads returned None for all of them. Produced and not
    # consumed, which is the defect pattern this module keeps finding elsewhere.
    use_case_id: Optional[str] = Field(
        None, description="The `uc-` id from the agent's `ava:use-case-id` resource tag."
    )
    use_case_name: Optional[str] = Field(
        None,
        description=(
            "Name of the bound use case. None when the tag is absent, or present but "
            "pointing at an unregistered id - the latter is a dangling reference and is "
            "surfaced in `reasons`, not silently blanked."
        ),
    )
    owner: Optional[str] = Field(
        None,
        description=(
            "The accountable BUSINESS owner declared on the use case - the named owner "
            "HKMA Principle A.2 requires. Reported separately from technical_owner "
            "because Annex C(a) is explicit that the business function behind the intent "
            "is normally accountable while technology functions 'may not always be the "
            "accountable owners'."
        ),
    )
    technical_owner: Optional[str] = None
    lifecycle_status: Optional[str] = Field(
        None, description="The use case's lifecycle status (A.3's 'lifecycle ... status')."
    )
    approval_status: Optional[str] = Field(
        None, description="The use case's GoNoGo gate outcome (A.3's '... and approval status')."
    )
    risk_classification: Optional[int] = Field(
        None, description="The use case's 0-25 risk score (A.3's 'risk classification')."
    )
    attention_score: int = Field(0, description="composite score driving queue order")
    reasons: List[str] = Field(default_factory=list, description="why this agent is flagged")
    region: Optional[str] = Field(
        None,
        description="AWS region this agent was read from; None for non-region-scoped sources",
    )


class FleetExceptionsResponse(BaseModel):
    """Bounded exception queue — top N agents needing attention."""

    queue: List[ExceptionAgent] = Field(default_factory=list)
    queue_size: int = Field(0, description="size of returned queue")
    total_needing_attention: int = Field(0, description="full count before limit")
    limit: int = Field(100, description="max agents returned")
    filter_key: Optional[str] = Field(None, description="filter applied (e.g. business unit)")
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(
        default=None,
        description=(
            "Which governed regions this aggregate covers. When `unreachable` is "
            "non-empty every total here is a floor, not a count."
        ),
    )


class InventoryRow(BaseModel):
    """Inventory breakdown row (by model, provider, etc.)."""

    key: str
    count: int
    pct_of_fleet: int


class FleetInventoryResponse(BaseModel):
    """Inventory breakdown for the registry lens."""

    by_model: List[InventoryRow] = Field(
        default_factory=list,
        description=(
            "Only agents whose foundation model was actually read - classic Bedrock agents, "
            "via GetAgent. AgentCore runtimes are excluded and counted in "
            "`model_not_determined`, because their model lives in the container image and "
            "no control-plane API returns it. `pct_of_fleet` is still over the whole fleet, "
            "so these percentages will not sum to 100 while any model is undetermined."
        ),
    )
    model_not_determined: int = Field(
        0,
        description=(
            "Agents excluded from `by_model` because their model is unmeasured. This "
            "replaced an 'Unknown' row that previously held the entire fleet."
        ),
    )
    by_provider: List[InventoryRow] = Field(default_factory=list)
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(
        default=None,
        description=(
            "Which governed regions this aggregate covers. When `unreachable` is "
            "non-empty every total here is a floor, not a count."
        ),
    )


# ─────────────────── Component lineage (HKMA Annex C(b)) ───────────────────
#
# Annex C(b), "Visibility over material A.I. agents": an inventory of material agents is
# wanted because "Agentic AI applications may rely on interconnected models, data, tools,
# infrastructure and third-party services. These interdependencies can make it more
# difficult to identify the root cause and potential impact of an incident. Building
# resilience therefore requires clear component lineage."
#
# Annex C is a concept note and states it "does not constitute specific supervisory
# requirements at this stage", so this is built as capability, not as a conformance claim.
#
# What is MEASURED here, per AgentCore runtime, all from GetAgentRuntime and the gateway
# APIs: the execution role, the memory store, the code artifact (S3 bucket, prefix,
# runtime, entry point), the workload identity, the network mode, the platform version,
# and the gateway plus its tool targets.
#
# What is NOT, and is reported as such rather than omitted: the MODEL an AgentCore runtime
# uses (it lives in the container code and no control-plane API returns it) and
# third-party services (nothing enumerates an agent's outbound calls). Listing only the
# components we can see, with no statement about the rest, would read as a complete
# dependency graph - which is the specific thing C(b) says incident analysis depends on.


class LineageComponent(BaseModel):
    """One measured dependency of an agent."""

    kind: str = Field(
        ...,
        description=(
            "execution-role | memory | code-artifact | workload-identity | network | "
            "platform | gateway | tool-target | model | guardrail"
        ),
    )
    identifier: str = Field(
        ..., description="The component's id or name. ARNs are masked to their tail."
    )
    detail: Optional[str] = None
    source: str = Field(
        ..., description="The AWS API this was read from, so an auditor can re-derive it."
    )


class AgentLineageResponse(BaseModel):
    """An agent's component lineage, with its gaps named."""

    agent_id: str
    agent_name: Optional[str] = None
    platform: Optional[str] = None
    components: List[LineageComponent] = Field(default_factory=list)
    unmeasured: List[str] = Field(
        default_factory=list,
        description=(
            "Component classes that exist but cannot be read, each naming why. Present "
            "even when empty-looking lineage would be more flattering: a dependency graph "
            "presented as complete when it is not is worse for incident analysis than one "
            "that states its own edges."
        ),
    )
    live: bool = False
    source: str = "unavailable"
    note: Optional[str] = None
