"""The model dependency graph: what depends on each model, and HOW we know.

WHAT THIS ANSWERS. "Which workloads, apps and agents is this model connected to" — the
question an operator asks immediately before retiring a model, and the one the onboarding
spine (`models/govern_model_onboarding.py`) deliberately does not answer. The spine says
whether a model is in use; this says BY WHAT. Both are keyed on
`core.model_id.canonical_model_id` so a row here joins to a row there; this module adds no
sixth model population.

PROVENANCE IS THE PRODUCT, not a decoration on it. Three words, and a reader must never
have to guess which applies:

    declared   the model is NAMED IN A CONFIG we read. `GetAgent.foundationModel`,
               `GetKnowledgeBase.embeddingModelArn`, an inference profile's `models[]`.
               Exact, and it survives a quiet period: a declared edge is still there when
               traffic is zero.
    observed   the model and a principal co-occur in the invocation log. Inferred from
               TRAFFIC, so it is evidence of real use and nothing else — it goes stale,
               it is bounded by the query window, and the principal it names is an IAM
               ROLE, which is not always one agent.
    absent     the dependent class CANNOT declare a model at all. Not "we found none" —
               there is no field to find. Published as a first-class class-level fact in
               `absent_declared_classes`, because the alternative is a reader concluding
               that 31 AgentCore runtimes use no model.

Measured 2026-11-02 in us-east-1, which is why `absent` had to exist: all 31
`GetAgentRuntime` responses were walked recursively and returned 0 hits for a
vendor-prefix / foundation-model / inference-profile regex over every string at every
depth, and 0 keys containing "model". An AgentCore runtime's model choice lives inside its
S3 code artifact. The repo already states this at `models/govern_fleet.py:112` and
`services/govern_fleet_service.py:1669`. An AgentCore DECLARED edge does not exist and
must not be synthesised — which is precisely why the OBSERVED half of this module carries
its weight.

AMBIGUITY IS PUBLISHED, NEVER RESOLVED. An observed edge names the execution role the
invocation assumed, and roles are shared: measured 2026-11-02, two AgentCore SDK roles
hold three fleet agents each, so 6 of the 15 attributable agents sit behind a role that
cannot distinguish them. Picking one would FABRICATE a dependency and leave the other two
looking retirement-safe. So an observed edge's `dependent_id` is the role — the thing the
log actually named — and `candidates` carries EVERY occupant with `candidate_count` beside
it. `attribution` is the three-way verdict and `ambiguous` is the boolean a surface
filters on; both come from one function (`observed_attribution`) so they cannot drift.

THE RETIREMENT SIGNAL IS WHY null != 0 MATTERS HERE MORE THAN ANYWHERE. Three states, and
collapsing the last two is the defect this module exists to prevent:

    has_dependents           at least one edge. Do not retire.
    no_dependents_measured   every read ANSWERED and found nothing. A safe-to-retire
                             signal, and the only state that is one.
    unknown                  a read did not answer. We could not look.

"This model has no dependents" and "we could not look" render identically if a failed read
is allowed to produce an empty edge list, and acting on the second breaks production. So
`retirement_signal` is computed from the measured FLAGS, not from `len(edges) == 0`.

Gated by tests/test_model_dependencies.py.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field

# ---------------------------------------------------------------------------
# The provenance vocabulary. All three words live here so a reader sees the complete
# set in one place, and so `absent` is impossible to forget.
# ---------------------------------------------------------------------------

PROV_DECLARED = "declared"
PROV_OBSERVED = "observed"
PROV_ABSENT = "absent"

PROVENANCE_VALUES: tuple[str, ...] = (PROV_DECLARED, PROV_OBSERVED, PROV_ABSENT)

# ---------------------------------------------------------------------------
# Dependent kinds. An observed edge is ALWAYS `execution_role`, because that is the
# granularity the log group records; the agents behind it are `candidates`, never the
# edge's identity.
# ---------------------------------------------------------------------------

KIND_BEDROCK_AGENT = "bedrock_agent"
KIND_KNOWLEDGE_BASE = "knowledge_base"
KIND_INFERENCE_PROFILE = "inference_profile"
KIND_EXECUTION_ROLE = "execution_role"
KIND_AGENTCORE_RUNTIME = "agentcore_runtime"

# ---------------------------------------------------------------------------
# Attribution of an observed edge to fleet agents.
# ---------------------------------------------------------------------------

#: Exactly one fleet agent occupies the role. The attribution is certain.
ATTRIB_UNIQUE = "unique"
#: Several fleet agents share the role. EVERY candidate is listed; none is chosen.
ATTRIB_AMBIGUOUS = "ambiguous"
#: No fleet agent occupies the role — an application Lambda, a KB execution role, a
#: console session. Real traffic and a real dependent, just not a governed agent. NOT a
#: failure, and not an absence of dependency.
ATTRIB_NO_FLEET_OCCUPANT = "no_fleet_occupant"

# ---------------------------------------------------------------------------
# Retirement signal.
# ---------------------------------------------------------------------------

RETIRE_HAS_DEPENDENTS = "has_dependents"
RETIRE_NONE_MEASURED = "no_dependents_measured"
RETIRE_UNKNOWN = "unknown"


class WorkloadRef(BaseModel):
    """A use case an edge's dependent is bound to — the APP/WORKLOAD half of the question.

    The chain is `model -> agent -> ava:use-case-id tag -> prioritization row`, and it has
    TWO reads in it that fail independently, which is why `resolved` is tri-state:

        True    the tag resolved against the prioritization registry.
        False   the registry ANSWERED and holds no such use case. A DANGLING tag — a real
                finding, and a different one from carrying no tag at all.
        None    the registry did not answer. We could not look.

    False and None were one value until a live run proved why they cannot be. The
    prioritization table lives in a different region from the governed fleet, and a run
    against the wrong region made its `Scan` return `ResourceNotFoundException` — which
    reported all 30 tagged agents as DANGLING REFERENCES. That is a failed read presented
    as 30 governance findings, the exact inversion this module exists to prevent, and it
    looked completely plausible.
    """

    use_case_id: str
    use_case_name: Optional[str] = Field(
        default=None,
        description="null = either the tag did not resolve OR the registry did not answer; "
                    "`resolved` is what tells those apart",
    )
    owner: Optional[str] = None
    resolved: Optional[bool] = Field(
        default=None,
        description="True resolved | False measured-dangling | None registry unreadable. "
                    "None is NOT False.",
    )
    agents: int = Field(0, description="Agents on THIS model bound to this use case")


class ModelDependencyEdge(BaseModel):
    """One dependency, with the provenance and the method that produced it.

    `invocations` is None on a declared edge BY CONSTRUCTION, never 0: a config edge says
    nothing at all about traffic, and a 0 there would read as "declared but never used",
    which is a claim this edge cannot support.
    """

    model_config = {"protected_namespaces": ()}

    model_id: str = Field(..., description="Canonical id via canonical_model_id; the join key")
    provenance: str = Field(..., description="declared | observed. See PROVENANCE_VALUES")
    dependent_kind: str
    dependent_id: str = Field(..., description="Masked. Never a raw ARN or account id")
    dependent_name: str = ""

    method: str = Field(
        ...,
        description="WHICH API and WHICH field, or WHICH query over WHICH window with "
                    "WHICH predicate. Carried per edge because the two provenances have "
                    "different reliability and an auditor will ask.",
    )

    # ---- attribution, observed edges only ----
    attribution: Optional[str] = Field(
        default=None,
        description="unique | ambiguous | no_fleet_occupant. None on a declared edge, "
                    "which names its dependent directly and needs no attribution step.",
    )
    ambiguous: bool = Field(
        False,
        description="Several fleet agents share this role, so the attribution is "
                    "genuinely uncertain. Derived from `attribution` in ONE place.",
    )
    candidates: List[str] = Field(
        default_factory=list,
        description="EVERY fleet agent that could be behind this edge. Never narrowed to "
                    "one when several qualify.",
    )
    candidate_count: Optional[int] = Field(
        default=None, description="len(candidates), published so a 0 is visibly a 0"
    )

    # ---- observed evidence ----
    invocations: Optional[int] = Field(
        default=None,
        description="Observed edges only. null on a declared edge, NEVER 0 — a config "
                    "edge carries no traffic claim.",
    )
    window_hours: Optional[int] = Field(
        default=None, description="The window `invocations` was counted over"
    )
    fleet_session: Optional[bool] = Field(
        default=None,
        description="Observed only: did the STS session name begin with the AgentCore "
                    "fleet prefix. null = the identity carried no parseable session.",
    )

    workloads: List[WorkloadRef] = Field(default_factory=list)


class AbsentDeclaration(BaseModel):
    """A dependent class that structurally CANNOT declare a model.

    This is the `absent` provenance, published at class level because there is no edge to
    hang it on. Without it, 31 AgentCore runtimes with no declared model read as 31
    runtimes that use no model.
    """

    provenance: str = PROV_ABSENT
    dependent_kind: str
    population: Optional[int] = Field(
        default=None, description="How many of this class exist. null = not enumerated"
    )
    declared_edges_found: int = 0
    probe: str = Field(..., description="What was looked for, and where")
    reason: str = Field(..., description="Why no field exists, and where the model does live")


class DependencyCoverage(BaseModel):
    """The denominators. A dependency list that shows only what it FOUND reads as complete.

    Every field is Optional for the same reason the edges are: a denominator built on a
    read that did not answer is not a denominator.
    """

    models_total: Optional[int] = Field(
        default=None,
        description="The model population, taken from the onboarding spine so this graph "
                    "joins to it rather than founding a sixth population. null = the "
                    "spine did not answer and `rows` covers only models an edge named, "
                    "which is a FLOOR.",
    )
    models_with_any_edge: Optional[int] = None
    models_without_any_edge: Optional[int] = Field(
        default=None,
        description="Candidates nothing measured depends on. A retirement shortlist ONLY "
                    "when every read answered — see ModelDependencyRow.retirement_signal.",
    )

    fleet_agents_total: Optional[int] = None
    fleet_agents_with_model_edge: Optional[int] = Field(
        default=None, description="Agents named by at least one declared or observed edge"
    )
    fleet_agents_without_model_edge: Optional[int] = Field(
        default=None,
        description="Measured absence of any model edge. These agents are NOT model-free; "
                    "their model is unmeasurable (see absent_declared_classes).",
    )
    fleet_agents_attributed_uniquely: Optional[int] = None
    fleet_agents_attributed_ambiguously: Optional[int] = Field(
        default=None, description="Behind a shared role. Counted, never resolved."
    )
    fleet_agents_role_unresolved: Optional[int] = Field(
        default=None, description="Execution role unreadable, so unattributable either way"
    )
    role_walk_agents_discovered: Optional[int] = Field(
        default=None,
        description="How many agents the execution-role walk reached. BELOW "
                    "`fleet_agents_total` means the walk stopped paginating at its "
                    "deadline, so observed attribution is a FLOOR. Published separately "
                    "because this must never BE the denominator: a partial walk would then "
                    "shrink the denominator too and make coverage look better the worse the "
                    "read went.",
    )

    classic_agents_total: Optional[int] = None
    classic_agents_with_declared_model: Optional[int] = None
    knowledge_bases_total: Optional[int] = None
    knowledge_bases_with_declared_model: Optional[int] = None
    application_profiles_total: Optional[int] = Field(
        default=None,
        description="APPLICATION-type inference profiles. list_inference_profiles REQUIRES "
                    "typeEquals='APPLICATION' to return these; omitting it is a known trap "
                    "in this repo and makes all of them invisible.",
    )

    observed_role_groups_total: Optional[int] = None
    observed_role_groups_matched_to_fleet: Optional[int] = None
    observed_role_groups_unmatched: Optional[int] = Field(
        default=None, description="Real dependents that are not governed fleet agents"
    )
    invocations_in_window: Optional[int] = None
    invocations_with_a_role: Optional[int] = Field(
        default=None, description="Had a parseable assumed-role identity to join on"
    )
    invocations_without_a_role: Optional[int] = Field(
        default=None,
        description="No assumed-role identity, so unjoinable. Disclosed so observed "
                    "coverage reads as the FLOOR it is.",
    )

    workload_tagged_agents: Optional[int] = Field(
        default=None,
        description="Agents carrying an `ava:use-case-id` tag. Measured by the TAG read, "
                    "which is independent of the registry read below.",
    )
    workload_resolved_agents: Optional[int] = Field(
        default=None, description="null when the prioritization registry did not answer"
    )
    workload_dangling_agents: Optional[int] = Field(
        default=None,
        description="Tagged with a use case the registry ANSWERED and does not hold. null "
                    "when the registry did not answer — an unreadable registry must never "
                    "report every tagged agent as a dangling reference.",
    )


class FanOutDisclosure(BaseModel):
    """What this endpoint spends, and whether a bound actually bit.

    Disclosed rather than merely bounded: a cap that silences part of the estate turns
    every count below it into a floor, and a reader cannot see that from the numbers.
    """

    agents_cap: int
    workers: int
    deadline_seconds: int
    hit_agents_cap: bool = False
    hit_deadline: bool = False
    observed_rows_truncated: bool = Field(
        False,
        description="The Logs Insights grouping hit its row cap, so observed edges are a "
                    "FLOOR and a model with none may simply have fallen off the list.",
    )


class ModelDependencyRow(BaseModel):
    """One canonical model and everything measured to depend on it."""

    model_config = {"protected_namespaces": ()}

    model_id: str
    display_name: str = ""

    declared_edges: List[ModelDependencyEdge] = Field(default_factory=list)
    observed_edges: List[ModelDependencyEdge] = Field(default_factory=list)
    declared_count: int = 0
    observed_count: int = 0

    agents_unique: int = Field(
        0, description="Fleet agents attributed to this model with certainty"
    )
    agents_ambiguous: int = Field(
        0, description="Fleet agents behind a shared role. Possible, not proven."
    )
    observed_invocations: Optional[int] = Field(
        default=None,
        description="Summed over observed edges. null when the observed read did not "
                    "answer, NEVER 0 — see the module docstring.",
    )

    workloads: List[WorkloadRef] = Field(default_factory=list)

    retirement_signal: str = Field(
        ...,
        description="has_dependents | no_dependents_measured | unknown. The third is NOT "
                    "the second: one is a safe-to-retire signal, the other is a failed read.",
    )
    retirement_reason: str = Field(..., description="Which reads answered, and what they said")


class ModelDependenciesResponse(BaseModel):
    """The graph, keyed to the onboarding spine's model population."""

    model_config = {"protected_namespaces": ()}

    rows: List[ModelDependencyRow] = Field(default_factory=list)
    coverage: DependencyCoverage = Field(default_factory=DependencyCoverage)
    absent_declared_classes: List[AbsentDeclaration] = Field(default_factory=list)
    fan_out: Optional[FanOutDisclosure] = None

    # ---- the reads degrade INDEPENDENTLY, so each publishes its own flag ----
    classic_agents_measured: bool = False
    knowledge_bases_measured: bool = False
    profiles_measured: bool = False
    observed_measured: bool = Field(
        False,
        description="The invocation-log join answered. False => every observed edge list "
                    "is empty FOR WANT OF A READ, which is why retirement_signal becomes "
                    "unknown rather than no_dependents_measured.",
    )
    fleet_measured: bool = Field(
        False, description="The fleet walk answered, so the agent denominator is real"
    )
    fleet_roles_measured: bool = Field(
        False, description="Execution roles were resolved, so observed edges can attribute"
    )
    workloads_measured: bool = Field(
        False,
        description="The fleet TAG read answered, so which agents carry an "
                    "`ava:use-case-id` is known. Says nothing about whether those ids "
                    "resolve — that is `workload_registry_measured`.",
    )
    workload_registry_measured: bool = Field(
        False,
        description="The prioritization registry answered, so a use-case NAME and OWNER "
                    "are real and a non-resolving tag is genuinely dangling. False => "
                    "every WorkloadRef.resolved is null and no dangling count is published.",
    )
    population_measured: bool = Field(
        False,
        description="The onboarding spine answered, so `rows` is the full candidate "
                    "population. False => rows covers only models an edge named and the "
                    "retirement shortlist is not computable.",
    )
    population_source: Optional[str] = Field(
        default=None, description="Where the model population came from"
    )

    window_hours: Optional[int] = None
    region: Optional[str] = None

    live: bool
    source: str
    note: Optional[str] = None
