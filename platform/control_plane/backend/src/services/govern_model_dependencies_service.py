"""The model dependency graph service: declared edges, observed edges, and the gap.

    DECLARED  bedrock-agent:GetAgent.foundationModel            7 classic agents
              bedrock-agent:GetKnowledgeBase.embeddingModelArn  6 knowledge bases
              bedrock:ListInferenceProfiles(APPLICATION)        16 app profiles
    OBSERVED  /aws/bedrock/model-invocations  x  execution role  (model, role) pairs
    WORKLOAD  agent -> `ava:use-case-id` tag -> prioritization registry row
    ABSENT    AgentCore runtimes declare no model in ANY field

WHAT IS DELEGATED AND WHY. The population, the fleet denominator, the use-case chain and
the KB inventory all come from services that already own them, so this module is a JOIN
and a provenance statement, not a fresh way to talk to Bedrock:

    population + display names   GovernModelOnboardingService.get_onboarding()
    fleet agents + use cases     GovernFleetService._fetch_all_agents()
    knowledge bases              GovernKnowledgeBasesService.get_knowledge_bases()
    role -> [agent_id]           govern_agent_killswitch_service._discover_fleet_roles()

Two of those are private, and both are called with the same justification the repo already
records at `govern_backup_recovery_service.py:638` and `govern_identity_center_service.py:
591`: each is the ONLY whole-fleet producer in its service, and the public alternatives are
bounded or filtered views whose completeness is a coincidence of the current estate.
`_discover_fleet_roles` is additionally the only place `roleArn` is resolved for BOTH
platforms behind one deadline — the fleet service's agent rows do not carry it.

THREE READS THIS SERVICE DOES ITSELF, and the reason each is not a delegation:

  * `bedrock-agent:ListAgents` + `GetAgent` for the classic DECLARED edge. The fleet
    service reads `foundationModel` into its agent rows, but it also drops any agent whose
    GetAgent failed into the same `model=None` bucket as the 31 AgentCore runtimes that
    CANNOT declare one. That conflation is exactly the distinction this module exists to
    publish, so the classic edge is read where its failure can be told apart.
  * `bedrock:ListInferenceProfiles(typeEquals="APPLICATION")`. No service exposes the
    per-profile `models[]` list. `typeEquals` is MANDATORY here: omitting it returns only
    SYSTEM_DEFINED and makes all 16 APPLICATION profiles invisible. That is a known trap in
    this repo and it is the difference between 16 declared edges and none.
  * One Logs Insights query grouping `modelId` x `identity.arn`. `GovernInvocationsService`
    groups by model OR by caller, never by the PAIR, and the pair is the edge.

WHY AN OBSERVED EDGE NAMES A ROLE AND NOT AN AGENT. The log group records
`identity.arn`, which resolves to an execution role; roles are shared. Measured
2026-11-02 in us-east-1 over 720h: 11 (model, role) pairs carrying 58 invocations joined to
the fleet, covering 15 of 38 agents — 9 uniquely and 6 behind two roles holding three
agents each. Resolving one of those six to a single agent would invent a dependency AND
leave its two co-occupants looking retirement-safe. So the edge's identity is the role, and
`candidates` carries all three. See `observed_attribution`.

THE DENOMINATOR IS THE OTHER HALF OF THE ANSWER. 23 of 38 agents have no measured model
edge at all, and 15,675 of 15,724 invocations in the window carried a parseable role while
49 did not. Both are published, because a dependency list that shows only what it found
reads as complete.

Gated by tests/test_model_dependencies.py.
"""

from __future__ import annotations

import logging
import re
import time
from typing import Dict, Iterable, List, NamedTuple, Optional, Sequence, Set, Tuple

from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.model_id import canonical_model_id
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load
from core.agent_id import fleet_agent_id
from models.govern_model_dependencies import (
    ATTRIB_AMBIGUOUS,
    ATTRIB_NO_FLEET_OCCUPANT,
    ATTRIB_UNIQUE,
    KIND_AGENTCORE_RUNTIME,
    KIND_BEDROCK_AGENT,
    KIND_EXECUTION_ROLE,
    KIND_INFERENCE_PROFILE,
    KIND_KNOWLEDGE_BASE,
    PROV_DECLARED,
    PROV_OBSERVED,
    RETIRE_HAS_DEPENDENTS,
    RETIRE_NONE_MEASURED,
    RETIRE_UNKNOWN,
    AbsentDeclaration,
    DependencyCoverage,
    FanOutDisclosure,
    ModelDependenciesResponse,
    ModelDependencyEdge,
    ModelDependencyRow,
    WorkloadRef,
)

logger = logging.getLogger(__name__)

#: 10 min, matching the onboarding spine this graph joins to. Any shorter and the two
#: surfaces could disagree about the population for reasons that are purely about cache age.
_TTL = 600

#: 720h / 30 days. The window the observed edges were measured over, and wider than
#: `GovernInvocationsService`'s route cap of 168h — which is why this query is issued here
#: rather than requested from that endpoint. ALL 11 measured pairs are older than 168h on
#: this estate, so a 168h window would report ZERO observed edges and the surface would say
#: no agent depends on any model.
_WINDOW_HOURS = 720

LOG_GROUP = "/aws/bedrock/model-invocations"

#: Bounds on the fleet fan-out. `_discover_fleet_roles` costs one Get per agent, so an
#: estate 10x this size would otherwise hold the request open for minutes.
_AGENTS_CAP = 400

#: The role walk's pool size, IMPORTED from the walk that actually owns it rather than
#: restated here. A hand-copied 8 beside a delegate that later moved to 16 would be a
#: disclosure that lies about the fan-out it exists to disclose.
try:  # pragma: no cover - import shape, not behaviour
    from services.govern_agent_killswitch_service import (
        _ARMABILITY_WORKERS as _ROLE_WORKERS,
    )
except ImportError:  # pragma: no cover
    _ROLE_WORKERS = 0

#: 60s, measured rather than chosen: the walk is 38 Gets at 8 workers and took just over
#: 25s from this host on a cold cache, so a 25s budget reported `hit_deadline` on a walk
#: that had in fact completed. The endpoint is cached for 10 minutes, so the budget only
#: bounds a cache miss.
_ROLE_DEADLINE_S = 60

#: Logs Insights grouping cap and poll budget. Reaching the row cap makes every observed
#: count a FLOOR, which `FanOutDisclosure.observed_rows_truncated` discloses.
_QUERY_ROW_LIMIT = 1000
_QUERY_MAX_POLLS = 40

#: EVERY session-name prefix AgentCore sets on a fleet runtime's STS session, imported as the
#: DERIVED TUPLE so this cannot drift from the table that defines them.
#:
#: CORRECTED 2026-12-08. This imported the SINGULAR `FLEET_SESSION_PREFIX`, which is the
#: LEGACY shape (`BedrockAgentCore-`, last seen 2026-10-28T17:09:30Z), and the query at the
#: `fleet_session` field below therefore matched only that one. The CURRENT shape is
#: `AgentCore-MicroVM-<8hex>-<endpoint>`.
#:
#: MEASURED, Logs Insights over `/aws/bedrock/model-invocations`, us-east-1, window 30d,
#: denominator n=685: `BedrockAgentCore-` matches 24, `AgentCore-MicroVM-` matches 210,
#: either shape 234. So this field reported 24 of 685 where the truth is 234 - it discarded
#: 90% of the fleet's own sessions and the result looked like a measurement.
#:
#: AND THE OLD COMMENT ARGUED FOR THE RIGHT THING WHILE DOING THE WRONG ONE. It read
#: "Imported from `core.invocation_origin` rather than spelled here so the two cannot drift",
#: and then spelled the literal in its own ImportError fallback AND imported the one-member
#: name. Importing a single member of a two-member table is drift by construction; the
#: fallback merely made it survivable.
#: AND THE try/except FALLBACK IS GONE, which is the other half of the fix. It read
#: `except ImportError: FLEET_SESSION_PREFIX = "BedrockAgentCore-"`, and that fallback WAS
#: the drift: a degraded path that knows fewer shapes than the module it stands in for is a
#: silent under-count wearing the shape of resilience. There is also nothing for it to
#: protect against - `core.invocation_origin` is in this same tree and imports nothing from
#: `services`, so no cycle exists and the import cannot fail in any configuration this
#: service runs in. If it ever did, a hard ImportError is the right outcome: this service
#: cannot answer correctly without the table, so failing loudly beats answering about 24 of
#: 685 records. Same reasoning as removing the `getattr(settings, ..., "")` default on
#: HARNESS_AUDIT_BUCKET - a silent fallback turns a missing dependency into a permanent
#: wrong answer.
from core.invocation_origin import FLEET_SESSION_PREFIXES

#: A Logs Insights `like /regex/` alternation over every known shape. Built from the tuple so
#: a third shape added to the table reaches this query with no edit here.
_FLEET_SESSION_RE = "^(" + "|".join(FLEET_SESSION_PREFIXES) + ")"

_IAM_ROLE_TAIL = re.compile(r":role/(.+)$")


class _WorkloadReading(NamedTuple):
    """The workload chain's outcome, including WHICH of its two reads answered.

    A plain tuple carried these and the registry flag was simply not in it, which is how a
    failed registry read came to be published as 30 dangling references. Named so the
    distinction cannot be dropped by a caller that unpacks fewer values than it should.
    """

    by_agent: Dict[str, WorkloadRef]
    tags_measured: bool
    registry_measured: bool
    agents_total: Optional[int]
    tagged: Optional[int]
    resolved: Optional[int]
    dangling: Optional[int]


# ===========================================================================
# Pure logic. No AWS, no I/O — every branch below is reachable from a test.
# ===========================================================================


def role_name_from_arn(role_arn: Optional[str]) -> Optional[str]:
    """`arn:aws:iam::<acct>:role/Path/Name` -> `Name`, or None.

    Returns None rather than guessing on a malformed value. A wrong role name would
    attribute an edge to the wrong agent, which is worse than publishing no attribution.
    """
    if not role_arn:
        return None
    m = _IAM_ROLE_TAIL.search(role_arn)
    if not m:
        return None
    return m.group(1).rsplit("/", 1)[-1] or None


#: The occupancy at which an observed attribution stops being certain. One agent on a role
#: means the invocation was that agent's; two means the log cannot say which. Named so a
#: mutation of it is visible, and so the gate can prove the branch is crossed.
MAX_UNAMBIGUOUS_OCCUPANTS = 1


def observed_attribution(occupants: Sequence[str]) -> str:
    """The three-way verdict for an observed edge, and the ONLY place it is decided.

    Exactly one occupant is `unique`. SEVERAL is `ambiguous` and stays ambiguous: the role
    is the only principal the invocation log records, so nothing in the data distinguishes
    the co-occupants, and choosing one would fabricate a dependency while making its
    co-occupants look retirement-safe. NONE is `no_fleet_occupant` — a real dependent
    (an application Lambda, a KB execution role) that is simply not a governed agent, which
    is neither a failure nor an absence of dependency.

    The boundary this branches on is occupancy > 1. `MAX_UNAMBIGUOUS_OCCUPANTS` names it so
    a mutation of it is visible.
    """
    n = len(occupants)
    if n == 0:
        return ATTRIB_NO_FLEET_OCCUPANT
    if n > MAX_UNAMBIGUOUS_OCCUPANTS:
        return ATTRIB_AMBIGUOUS
    return ATTRIB_UNIQUE


def declared_edge(
    *,
    model_id: str,
    dependent_kind: str,
    dependent_id: str,
    dependent_name: str,
    method: str,
    workloads: Optional[List[WorkloadRef]] = None,
) -> ModelDependencyEdge:
    """A config edge. `invocations` stays None — a declared edge makes no traffic claim.

    A 0 there would read as "declared but never used", which is a measurement this edge
    cannot support: nothing about `GetAgent.foundationModel` says anything about traffic.
    """
    return ModelDependencyEdge(
        model_id=model_id,
        provenance=PROV_DECLARED,
        dependent_kind=dependent_kind,
        dependent_id=dependent_id,
        dependent_name=dependent_name,
        method=method,
        attribution=None,
        ambiguous=False,
        candidates=[],
        candidate_count=None,
        invocations=None,
        window_hours=None,
        fleet_session=None,
        workloads=list(workloads or []),
    )


def observed_edge(
    *,
    model_id: str,
    role_name: str,
    occupants: Sequence[str],
    invocations: int,
    window_hours: int,
    fleet_session: Optional[bool],
    method: str,
    workloads: Optional[List[WorkloadRef]] = None,
) -> ModelDependencyEdge:
    """A traffic edge, naming the ROLE the log recorded and every agent behind it.

    `ambiguous` is derived from `attribution` HERE and nowhere else, so the boolean a
    surface filters on and the three-way verdict an auditor reads can never disagree.
    `candidates` is the full occupant list even when it is ambiguous — especially then.
    """
    attribution = observed_attribution(occupants)
    return ModelDependencyEdge(
        model_id=model_id,
        provenance=PROV_OBSERVED,
        dependent_kind=KIND_EXECUTION_ROLE,
        dependent_id=role_name,
        dependent_name=role_name,
        method=method,
        attribution=attribution,
        ambiguous=attribution == ATTRIB_AMBIGUOUS,
        candidates=list(occupants),
        candidate_count=len(occupants),
        invocations=invocations,
        window_hours=window_hours,
        fleet_session=fleet_session,
        workloads=list(workloads or []),
    )


def retirement_signal(
    *,
    declared_count: int,
    observed_count: int,
    declared_measured: bool,
    observed_measured: bool,
) -> Tuple[str, str]:
    """`(signal, reason)`. The three-state answer to "is this model safe to retire".

    THE BRANCH THAT MATTERS: an empty edge list means NOTHING until the reads behind it are
    known to have answered. "No dependents" is a safe-to-retire signal; "we could not look"
    is not, and acting on the second breaks production. So a zero-edge model with any
    unanswered read is `unknown`, and only an all-answered zero is
    `no_dependents_measured`.

    `has_dependents` is returned on a non-zero count regardless of the flags, because a
    found edge is found whether or not its siblings answered. That asymmetry is deliberate:
    a partial read can only ever UNDERSTATE dependency.
    """
    if declared_count or observed_count:
        return (
            RETIRE_HAS_DEPENDENTS,
            f"{declared_count} declared and {observed_count} observed edge(s) found; "
            "a found edge stands whether or not the other reads answered",
        )
    unread = [
        name
        for name, ok in (("declared", declared_measured), ("observed", observed_measured))
        if not ok
    ]
    if unread:
        return (
            RETIRE_UNKNOWN,
            "no edges found, but the "
            + " and ".join(unread)
            + " read did not answer, so this is 'we could not look', NOT 'no dependents'",
        )
    return (
        RETIRE_NONE_MEASURED,
        "every dependency read answered and named nothing, so zero dependents is a "
        "MEASURED finding",
    )


def build_rows(
    *,
    declared: Iterable[ModelDependencyEdge],
    observed: Iterable[ModelDependencyEdge],
    population: Iterable[str],
    display_names: Optional[Dict[str, str]] = None,
    declared_measured: bool,
    observed_measured: bool,
) -> List[ModelDependencyRow]:
    """Group edges onto one row per canonical model id.

    `population` is the onboarding spine's model ids. Any model an edge names that the
    population does not hold is ADDED rather than dropped: an edge to a model the catalog
    has retired is exactly the finding a retirement review needs, and silently discarding
    it would hide a live dependency on a delisted model.

    `agents_unique` and `agents_ambiguous` are DISJOINT per row: an agent attributed with
    certainty by one edge is not also counted as uncertain because another edge could not
    distinguish it. Without that subtraction one agent would appear in both buckets and the
    two would no longer sum to anything.
    """
    names = dict(display_names or {})
    by_model: Dict[str, Tuple[List[ModelDependencyEdge], List[ModelDependencyEdge]]] = {}
    for mid in population:
        if mid:
            by_model.setdefault(mid, ([], []))
    for e in declared:
        by_model.setdefault(e.model_id, ([], []))[0].append(e)
    for e in observed:
        by_model.setdefault(e.model_id, ([], []))[1].append(e)

    rows: List[ModelDependencyRow] = []
    for mid in sorted(by_model):
        dec, obs = by_model[mid]

        unique: Set[str] = set()
        ambiguous: Set[str] = set()
        for e in dec:
            # A classic agent NAMES its model, so the agent attribution is as certain as
            # the config read that produced it.
            if e.dependent_kind == KIND_BEDROCK_AGENT and e.dependent_id:
                unique.add(e.dependent_id)
        for e in obs:
            if e.attribution == ATTRIB_UNIQUE:
                unique.update(e.candidates)
            elif e.attribution == ATTRIB_AMBIGUOUS:
                ambiguous.update(e.candidates)
        ambiguous -= unique

        invocations: Optional[int] = None
        if observed_measured:
            invocations = sum(int(e.invocations or 0) for e in obs)

        workloads = _merge_workloads(dec, obs)
        signal, reason = retirement_signal(
            declared_count=len(dec),
            observed_count=len(obs),
            declared_measured=declared_measured,
            observed_measured=observed_measured,
        )
        rows.append(
            ModelDependencyRow(
                model_id=mid,
                display_name=names.get(mid) or mid,
                declared_edges=dec,
                observed_edges=obs,
                declared_count=len(dec),
                observed_count=len(obs),
                agents_unique=len(unique),
                agents_ambiguous=len(ambiguous),
                observed_invocations=invocations,
                workloads=workloads,
                retirement_signal=signal,
                retirement_reason=reason,
            )
        )
    return rows


def _merge_workloads(*edge_groups: Iterable[ModelDependencyEdge]) -> List[WorkloadRef]:
    """Union the use cases across a model's edges, summing the agent counts.

    The key is `(use_case_id, resolved)` and `resolved` is TRI-state, so one use-case id
    can legitimately produce up to three rows: resolved, measured-dangling, and
    registry-unreadable. All three are different facts and merging any pair loses one.
    Keying on truthiness instead of identity would fold the last two together, which is the
    conflation that reported 30 false dangling references on a live run.
    """
    merged: Dict[Tuple[str, bool], WorkloadRef] = {}
    for group in edge_groups:
        for e in group:
            for w in e.workloads:
                key = (w.use_case_id, w.resolved)
                prev = merged.get(key)
                if prev is None:
                    merged[key] = w.model_copy(deep=True)
                else:
                    prev.agents += w.agents
    return sorted(merged.values(), key=lambda w: (-w.agents, w.use_case_id))


def workloads_for_agents(
    agent_ids: Iterable[str], by_agent: Dict[str, WorkloadRef]
) -> List[WorkloadRef]:
    """The use cases a set of agents is bound to, with per-use-case agent counts.

    Takes the AGENT IDS of an edge (its candidates, or a declared agent) so an ambiguous
    edge's workload list spans all three candidates. That is correct and deliberate: the
    traffic really did come from one of them, so every candidate's use case is a possible
    workload for the model, and narrowing to one would make the same fabrication the
    attribution refuses to make.
    """
    counts: Dict[Tuple[str, bool], WorkloadRef] = {}
    for aid in agent_ids:
        w = by_agent.get(aid)
        if w is None:
            continue
        key = (w.use_case_id, w.resolved)
        prev = counts.get(key)
        if prev is None:
            counts[key] = WorkloadRef(
                use_case_id=w.use_case_id,
                use_case_name=w.use_case_name,
                owner=w.owner,
                resolved=w.resolved,
                agents=1,
            )
        else:
            prev.agents += 1
    return sorted(counts.values(), key=lambda w: (-w.agents, w.use_case_id))


# ===========================================================================
# The service
# ===========================================================================


class GovernModelDependenciesService:
    def __init__(self, region: str = "us-east-1"):
        self.region = region
        self._bedrock = None
        self._bedrock_agent = None
        self._logs = None
        #: Set by _fetch_observed. Invocations whose identity carried no parseable
        #: assumed-role, so they cannot be joined to anything. Disclosed, never dropped.
        self._invocations_total = 0
        self._invocations_with_role = 0
        self._observed_truncated = False

    # ---------------- clients ----------------

    def _bedrock_client(self):
        if self._bedrock is None:
            self._bedrock = aws_clients.client("bedrock", self.region)
        return self._bedrock

    def _bedrock_agent_client(self):
        if self._bedrock_agent is None:
            self._bedrock_agent = aws_clients.client("bedrock-agent", self.region)
        return self._bedrock_agent

    def _logs_client(self):
        if self._logs is None:
            self._logs = aws_clients.client("logs", self.region)
        return self._logs

    # ---------------- public, cached ----------------

    def get_dependencies(self) -> ModelDependenciesResponse:
        result, _cached_at = get_or_load(
            f"model-dependencies:{self.region}:{_WINDOW_HOURS}",
            _TTL,
            self._fetch_dependencies,
            should_cache=lambda r: r.live,
        )
        return result

    # ---------------- DECLARED ----------------

    def _fetch_classic_agent_edges(
        self, workload_by_agent: Dict[str, WorkloadRef]
    ) -> Tuple[List[ModelDependencyEdge], bool, int, int]:
        """`(edges, measured, agents_total, agents_with_model)`.

        A `GetAgent` that fails leaves that agent OUT of `agents_with_model` while still
        counted in `agents_total`, so the published pair stays an honest numerator over an
        honest denominator instead of shrinking both. `ListAgents` failing entirely is
        measured=False, because then the denominator itself is unknown.
        """
        edges: List[ModelDependencyEdge] = []
        try:
            client = self._bedrock_agent_client()
            summaries: List[dict] = []
            token = None
            while True:
                kwargs = {"maxResults": 100}
                if token:
                    kwargs["nextToken"] = token
                resp = client.list_agents(**kwargs)
                summaries.extend(resp.get("agentSummaries", []) or [])
                token = resp.get("nextToken")
                if not token or len(summaries) >= _AGENTS_CAP:
                    break
        except (ClientError, BotoCoreError) as e:
            logger.warning("Dependencies: bedrock-agent:ListAgents failed: %s", type(e).__name__)
            return edges, False, 0, 0

        with_model = 0
        for s in summaries:
            agent_id = s.get("agentId")
            if not agent_id:
                continue
            try:
                a = client.get_agent(agentId=agent_id)["agent"]
            except (ClientError, BotoCoreError, KeyError) as e:
                # Counted in the denominator, absent from the numerator. A refused GetAgent
                # is NOT a classic agent that declares no model.
                logger.warning(
                    "Dependencies: GetAgent failed for one classic agent (%s); its declared "
                    "model is UNKNOWN, not absent",
                    type(e).__name__,
                )
                continue
            cid = canonical_model_id(a.get("foundationModel") or "")
            if not cid:
                continue
            with_model += 1
            fleet_id = fleet_agent_id("bedrock-agent", agent_id)
            edges.append(
                declared_edge(
                    model_id=cid,
                    dependent_kind=KIND_BEDROCK_AGENT,
                    dependent_id=fleet_id,
                    dependent_name=a.get("agentName") or agent_id,
                    method=(
                        "bedrock-agent:GetAgent.agent.foundationModel — a config field, so "
                        "this edge holds whether or not the agent has run"
                    ),
                    workloads=workloads_for_agents([fleet_id], workload_by_agent),
                )
            )
        return edges, True, len(summaries), with_model

    def _fetch_kb_edges(self) -> Tuple[List[ModelDependencyEdge], bool, int, int]:
        """`(edges, measured, kbs_total, kbs_with_model)` — delegated to the KB service.

        That service already canonicalises `embeddingModelArn` with `canonical_model_id`
        (its local copy used to split an ARN on its last ':' and render every versioned
        embedding model as the bare string "0"), so this is a projection of its rows.

        NOT ATTEMPTED HERE, and stated so the omission is visible rather than looking like
        completeness: the KB's own execution role is NOT exposed by that service, so the
        titan-embed traffic the invocation log attributes to
        `AmazonBedrockExecutionRoleForKnowledgeBase_*` is published as a role edge with no
        fleet occupant rather than resolved to a KB. Attributing it by ROLE NAME would be a
        naming-convention inference, and on this estate it would also be wrong to narrow:
        one such role serves two knowledge bases.
        """
        edges: List[ModelDependencyEdge] = []
        try:
            from services.govern_knowledge_bases_service import GovernKnowledgeBasesService

            resp = GovernKnowledgeBasesService(region=self.region).get_knowledge_bases()
        except Exception as e:  # noqa: BLE001 - a broken delegate must degrade, not 500
            logger.warning("Dependencies: knowledge-base read failed: %s", type(e).__name__)
            return edges, False, 0, 0
        if not resp.live:
            return edges, False, 0, 0

        with_model = 0
        for kb in resp.knowledge_bases or []:
            cid = canonical_model_id(kb.embedding_model_arn or "")
            if not cid:
                continue
            with_model += 1
            edges.append(
                declared_edge(
                    model_id=cid,
                    dependent_kind=KIND_KNOWLEDGE_BASE,
                    dependent_id=kb.knowledge_base_id,
                    dependent_name=kb.name or kb.knowledge_base_id,
                    method=(
                        "bedrock-agent:GetKnowledgeBase.knowledgeBaseConfiguration."
                        "vectorKnowledgeBaseConfiguration.embeddingModelArn — a config field"
                    ),
                )
            )
        return edges, True, len(resp.knowledge_bases or []), with_model

    def _fetch_profile_edges(self) -> Tuple[List[ModelDependencyEdge], bool, int]:
        """`(edges, measured, profiles_total)` for APPLICATION inference profiles.

        `typeEquals="APPLICATION"` IS MANDATORY. Omitting it returns only SYSTEM_DEFINED
        profiles and makes every application profile invisible — a trap this repo has hit
        before (it broke an existence check, a diff AND a cleanup in one go). Measured
        2026-11-02: 16 APPLICATION profiles, every one of them an app-level dependency on a
        model, and all 16 would be missing without the filter.

        An application inference profile IS the app-level construct — it is what an
        application invokes through — so the profile is published as the dependent. Its
        `agent` tag is NOT read here: that would be a second fan-out of one call per
        profile, and the profile's own identity is already a declared edge.
        """
        edges: List[ModelDependencyEdge] = []
        total = 0
        token = None
        measured = False
        client = self._bedrock_client()
        while True:
            kwargs = {"typeEquals": "APPLICATION", "maxResults": 100}
            if token:
                kwargs["nextToken"] = token
            try:
                resp = client.list_inference_profiles(**kwargs)
            except (ClientError, BotoCoreError) as e:
                logger.warning(
                    "Dependencies: APPLICATION inference-profile read failed: %s",
                    type(e).__name__,
                )
                return edges, measured, total
            measured = True
            for p in resp.get("inferenceProfileSummaries", []) or []:
                total += 1
                name = p.get("inferenceProfileName") or p.get("inferenceProfileId") or ""
                # The profile's own id, masked: an APPLICATION profile ARN carries the
                # account id.
                pid = mask_account_id(p.get("inferenceProfileId") or name) or name
                seen: Set[str] = set()
                for m in p.get("models", []) or []:
                    cid = canonical_model_id(m.get("modelArn") or "")
                    # One profile lists the same model once per routed region (3 regions on
                    # this estate), and all three reduce to one canonical id. Deduped, or
                    # the same app would appear three times as three dependencies.
                    if not cid or cid in seen:
                        continue
                    seen.add(cid)
                    edges.append(
                        declared_edge(
                            model_id=cid,
                            dependent_kind=KIND_INFERENCE_PROFILE,
                            dependent_id=pid,
                            dependent_name=name,
                            method=(
                                "bedrock:ListInferenceProfiles(typeEquals=APPLICATION)"
                                ".models[].modelArn — a config field. typeEquals is "
                                "mandatory: without it these profiles are invisible"
                            ),
                        )
                    )
            token = resp.get("nextToken")
            if not token:
                break
        return edges, measured, total

    # ---------------- OBSERVED ----------------

    def _fetch_observed_pairs(self) -> Tuple[List[dict], bool]:
        """`(rows, measured)` — one row per (modelId, role, fleet-session) group.

        ONE Logs Insights query. `GovernInvocationsService` groups by model OR by caller and
        never by the pair, and the pair is the edge, so this is a read that service does not
        offer rather than a duplicate of one it does.

        The window is 720h deliberately. All 11 pairs measured on this estate are older than
        the 168h that `GovernInvocationsService`'s ROUTE caps a request at, so a 168h
        reading would publish zero observed edges — "no agent depends on any model" — which
        is the false all-clear this module's whole shape exists to avoid.

        The fleet-session flag uses `like /^<prefix>/`, ANCHORED, matching
        `core.invocation_origin.classify_invocation_origin`'s `.startswith()`. An unanchored
        `strcontains` would be a second definition of fleet-origin and could over-report,
        since a session name is attacker-influenceable in general.
        """
        try:
            logs = self._logs_client()
        except (ClientError, BotoCoreError) as e:
            logger.warning("Dependencies: logs client init failed: %s", type(e).__name__)
            return [], False

        end = int(time.time())
        start = end - _WINDOW_HOURS * 3600
        query = (
            "fields identity.arn as a, modelId as mid "
            '| parse a "assumed-role/*/*" as _role, _session '
            "| stats count(*) as invocations by mid, _role, "
            f"_session like /{_FLEET_SESSION_RE}/ as fleet_session"
        )
        try:
            qid = logs.start_query(
                logGroupName=LOG_GROUP,
                startTime=start,
                endTime=end,
                queryString=query,
                limit=_QUERY_ROW_LIMIT,
            )["queryId"]
        except (ClientError, BotoCoreError, KeyError) as e:
            logger.warning(
                "Dependencies: start_query on the invocation log failed: %s", type(e).__name__
            )
            return [], False

        raw: Optional[list] = None
        for _ in range(_QUERY_MAX_POLLS):
            try:
                r = logs.get_query_results(queryId=qid)
            except (ClientError, BotoCoreError) as e:
                logger.warning("Dependencies: get_query_results failed: %s", type(e).__name__)
                return [], False
            status = r.get("status")
            if status == "Complete":
                raw = r.get("results", []) or []
                break
            if status in ("Failed", "Cancelled", "Timeout"):
                logger.warning("Dependencies: observed-edge query ended status=%s", status)
                return [], False
            time.sleep(1)
        if raw is None:
            # The poll budget ran out. The query may still be running, so this is
            # unmeasured, not empty.
            logger.warning("Dependencies: observed-edge query did not complete in budget")
            return [], False

        self._observed_truncated = len(raw) >= _QUERY_ROW_LIMIT
        rows = [{f["field"]: f.get("value") for f in row} for row in raw]
        total = with_role = 0
        for d in rows:
            n = _to_int(d.get("invocations"))
            total += n
            if d.get("_role"):
                with_role += n
        self._invocations_total = total
        self._invocations_with_role = with_role
        return rows, True

    def _fetch_fleet_roles(
        self, deadline: float
    ) -> Tuple[Dict[str, List[str]], int, int, bool]:
        """`(role_name -> [agent_id], agents_discovered, role_unresolved, measured)`.

        Delegates to `govern_agent_killswitch_service._discover_fleet_roles`, which is
        private and is called for the documented reason: it is the only producer in this
        repo that resolves an execution role for BOTH agent platforms behind one deadline
        and one bounded thread pool, and the fleet service's agent rows do not carry
        `roleArn` at all. Re-implementing it would be a second walk that could disagree with
        the kill switch about who occupies a role — and the kill switch ARMS on that answer.

        Keyed on the role NAME, because that is what the log group's
        `assumed-role/<name>/<session>` gives us to join on. An ARN would not join.
        """
        try:
            from services.govern_agent_killswitch_service import _discover_fleet_roles

            roles, discovered, unresolved, errors = _discover_fleet_roles(
                self.region, deadline
            )
        except Exception as e:  # noqa: BLE001
            logger.warning("Dependencies: fleet role walk failed: %s", type(e).__name__)
            return {}, 0, 0, False
        if errors:
            logger.warning(
                "Dependencies: fleet role walk reported %d partial error(s)", len(errors)
            )
        if not discovered:
            # Nothing enumerated at all: an unreadable fleet, not a fleet of zero agents.
            return {}, 0, unresolved, False

        by_name: Dict[str, List[str]] = {}
        for role_arn, agent_ids in (roles or {}).items():
            name = role_name_from_arn(role_arn)
            if not name:
                continue
            by_name.setdefault(name, []).extend(agent_ids)
        return by_name, discovered, unresolved, True

    # ---------------- WORKLOAD ----------------

    def _fetch_workloads(self) -> "_WorkloadReading":
        """The workload chain, as a reading with its TWO reads reported separately.

        Delegated wholly to `GovernFleetService._fetch_all_agents()`, which already owns the
        hard parts: the `ava:use-case-id` tag read per platform, the four-state binding
        (unreadable / untagged / dangling / bound), and the resolution against the
        prioritization registry. Re-reading the tags here would be a second opinion on
        shadow-AI, and this repo has already paid for two populations disagreeing.

        The private call follows the precedent at `govern_backup_recovery_service.py:638`:
        it is the only whole-fleet producer in that service, and `get_exceptions()` is a
        bounded attention QUEUE whose returning all 38 agents is a coincidence of the
        current estate.

        THE TAG READ AND THE REGISTRY READ FAIL INDEPENDENTLY, and conflating them is a
        defect this endpoint shipped for one live run before it was caught. The fleet
        service stamps `governance_declarations_live` on every agent precisely so a caller
        can tell them apart; reading only `use_case_name` does not. A run that pointed the
        prioritization `Scan` at the wrong region got `ResourceNotFoundException` and
        reported all 30 tagged agents as DANGLING REFERENCES — a failed read rendered as 30
        governance findings, and entirely plausible-looking. So:

            registry answered + name     -> resolved=True
            registry answered + no name  -> resolved=False, a genuine dangling reference
            registry silent              -> resolved=None, and NO dangling count published
        """
        try:
            from services.govern_fleet_service import GovernFleetService

            agents, live, _source, _prov = GovernFleetService(
                region=self.region
            )._fetch_all_agents()
        except Exception as e:  # noqa: BLE001
            logger.warning("Dependencies: fleet walk failed: %s", type(e).__name__)
            return _WorkloadReading({}, False, False, None, None, None, None)
        if not live:
            return _WorkloadReading({}, False, False, None, None, None, None)

        rows = agents or []
        # True only if at least one agent reports the registry as readable. The fleet
        # service stamps the same value on every agent, so `any` and `all` agree; `any` is
        # used so an empty fleet does not report the registry as live.
        registry_live = any(a.get("governance_declarations_live") for a in rows)

        out: Dict[str, WorkloadRef] = {}
        tagged = resolved = dangling = 0
        for a in rows:
            aid = (a.get("id") or "").strip()
            uc = a.get("use_case_id")
            if not aid or not uc:
                continue
            tagged += 1
            name = a.get("use_case_name") if registry_live else None
            if registry_live:
                if name:
                    resolved += 1
                else:
                    dangling += 1
            out[aid] = WorkloadRef(
                use_case_id=str(uc),
                use_case_name=name or None,
                owner=(a.get("owner") or None) if registry_live else None,
                # None, not False, when the registry did not answer.
                resolved=bool(name) if registry_live else None,
                agents=1,
            )
        return _WorkloadReading(
            out,
            True,
            registry_live,
            len(rows),
            tagged,
            resolved if registry_live else None,
            dangling if registry_live else None,
        )

    # ---------------- POPULATION ----------------

    def _fetch_population(self) -> Tuple[List[str], Dict[str, str], bool, str]:
        """`(model_ids, display_names, measured, source)` from the ONBOARDING SPINE.

        Taken from the spine rather than from `list_foundation_models` on purpose: the spine
        is already the single model population for this module, keyed on
        `canonical_model_id`, and reading the catalog again here would found a sixth
        population that could disagree with it about which models exist.

        A failed spine read is NOT fatal. `rows` then covers only the models an edge named,
        which is a FLOOR, and `population_measured=False` says so — the retirement
        shortlist is simply not computable without a candidate pool.
        """
        try:
            from services.govern_model_onboarding_service import GovernModelOnboardingService

            spine = GovernModelOnboardingService(region=self.region).get_onboarding()
        except Exception as e:  # noqa: BLE001
            logger.warning("Dependencies: onboarding spine read failed: %s", type(e).__name__)
            return [], {}, False, "/govern/models/onboarding (read failed)"
        if not spine.live:
            return [], {}, False, "/govern/models/onboarding (not live)"
        ids = [r.model_id for r in spine.rows if r.model_id]
        names = {r.model_id: (r.display_name or r.model_id) for r in spine.rows}
        # ── RENDERED, NOT INTERNAL ────────────────────────────────────────────────────────
        # `source` reaches the UI as a `LiveDataBadge` tooltip, so it has to be a reader
        # value. Before this, the drift panel rendered
        # `Live (bedrock-eval-s3 + govern-model-onboarding-spine)` — and `spine` is in the
        # model module's own `JARGON_WORDS`. The ROUTE PATH is jargon-free and checkable in
        # a network tab, the convention already used by `ModelRegistry.tsx` and the SCP
        # panel beside this one. Same shape as the three previous `source=` fixes this week.
        return ids, names, True, "/govern/models/onboarding"

    # ---------------- the join ----------------

    def _fetch_dependencies(self) -> ModelDependenciesResponse:
        wl = self._fetch_workloads()
        workload_by_agent = wl.by_agent
        workloads_measured = wl.tags_measured
        classic_edges, classic_measured, classic_total, classic_with_model = (
            self._fetch_classic_agent_edges(workload_by_agent)
        )
        kb_edges, kb_measured, kb_total, kb_with_model = self._fetch_kb_edges()
        profile_edges, profiles_measured, profiles_total = self._fetch_profile_edges()
        pairs, observed_rows_measured = self._fetch_observed_pairs()

        # THE DEADLINE STARTS HERE, NOT AT THE TOP OF THE REQUEST, and that ordering is a
        # correctness fix rather than a tuning one. It was originally taken before the
        # reads above; on the live estate those take ~70s (the fleet walk alone is 38 Gets
        # plus 38 tag reads, and the 720h Logs Insights query polls), so the role walk
        # received an ALREADY-EXPIRED budget, enumerated nothing, and the whole observed arm
        # degraded to UNKNOWN on every call. The honest degrade worked perfectly and hid a
        # bug: the surface said "we could not look" forever and nothing looked wrong.
        role_deadline = time.monotonic() + _ROLE_DEADLINE_S
        role_map, agents_discovered, role_unresolved, roles_measured = self._fetch_fleet_roles(
            role_deadline
        )
        hit_deadline = time.monotonic() >= role_deadline

        population, display_names, population_measured, population_source = (
            self._fetch_population()
        )

        # An observed EDGE needs both halves: the traffic rows AND the role map to attribute
        # them against. Either one missing makes the observed arm unmeasured, because an
        # unattributable pair cannot say whether a fleet agent is behind it.
        observed_measured = observed_rows_measured and roles_measured

        observed_edges: List[ModelDependencyEdge] = []
        matched_groups = unmatched_groups = 0
        if observed_measured:
            for d in pairs:
                role = d.get("_role")
                raw_model = d.get("mid")
                if not role or not raw_model:
                    # No role to join on, or no modelId on the record. Counted in
                    # `invocations_without_a_role` and never turned into an edge to a model
                    # called "unknown".
                    continue
                cid = canonical_model_id(raw_model)
                if not cid or cid == "unknown":
                    continue
                occupants = sorted(role_map.get(role, []))
                if occupants:
                    matched_groups += 1
                else:
                    unmatched_groups += 1
                observed_edges.append(
                    observed_edge(
                        model_id=cid,
                        role_name=_safe_role(role),
                        occupants=occupants,
                        invocations=_to_int(d.get("invocations")),
                        window_hours=_WINDOW_HOURS,
                        fleet_session=_to_bool(d.get("fleet_session")),
                        method=(
                            f"CloudWatch Logs Insights over {LOG_GROUP}, {_WINDOW_HOURS}h, "
                            "grouped by modelId x identity.arn; the role is parsed from "
                            "assumed-role/<role>/<session> and joined to "
                            "GetAgentRuntime.roleArn / GetAgent.agentResourceRoleArn. "
                            "INFERRED FROM TRAFFIC, not declared"
                        ),
                        workloads=workloads_for_agents(occupants, workload_by_agent),
                    )
                )

        declared_edges = classic_edges + kb_edges + profile_edges
        # Strict conjunction: a model with no declared edge is only MEASURED to have none
        # when all three declared reads answered. One silent read and the honest answer is
        # "we could not look".
        declared_measured = classic_measured and kb_measured and profiles_measured

        rows = build_rows(
            declared=declared_edges,
            observed=observed_edges,
            population=population,
            display_names=display_names,
            declared_measured=declared_measured,
            observed_measured=observed_measured,
        )

        coverage = self._coverage(
            rows=rows,
            population_measured=population_measured,
            fleet_total=wl.agents_total if workloads_measured else None,
            agents_discovered=agents_discovered if roles_measured else None,
            role_unresolved=role_unresolved if roles_measured else None,
            classic_measured=classic_measured,
            classic_total=classic_total,
            classic_with_model=classic_with_model,
            kb_measured=kb_measured,
            kb_total=kb_total,
            kb_with_model=kb_with_model,
            profiles_measured=profiles_measured,
            profiles_total=profiles_total,
            observed_measured=observed_measured,
            matched_groups=matched_groups,
            unmatched_groups=unmatched_groups,
            observed_rows_measured=observed_rows_measured,
            wl_tagged=wl.tagged,
            wl_resolved=wl.resolved,
            wl_dangling=wl.dangling,
            declared_edges=declared_edges,
            observed_edges=observed_edges,
        )

        fan_out = FanOutDisclosure(
            agents_cap=_AGENTS_CAP,
            workers=_ROLE_WORKERS,
            deadline_seconds=_ROLE_DEADLINE_S,
            hit_agents_cap=classic_total >= _AGENTS_CAP,
            hit_deadline=hit_deadline,
            observed_rows_truncated=self._observed_truncated,
        )

        live = declared_measured or observed_measured
        return ModelDependenciesResponse(
            rows=rows,
            coverage=coverage,
            absent_declared_classes=[_agentcore_absence(agents_discovered if roles_measured else None)],
            fan_out=fan_out,
            classic_agents_measured=classic_measured,
            knowledge_bases_measured=kb_measured,
            profiles_measured=profiles_measured,
            observed_measured=observed_measured,
            fleet_measured=workloads_measured,
            fleet_roles_measured=roles_measured,
            workloads_measured=workloads_measured,
            workload_registry_measured=wl.registry_measured,
            population_measured=population_measured,
            population_source=population_source,
            window_hours=_WINDOW_HOURS if observed_measured else None,
            region=self.region,
            live=live,
            source=(
                "bedrock-agent:GetAgent + bedrock-agent:GetKnowledgeBase + "
                "bedrock:ListInferenceProfiles(APPLICATION) + cloudwatch-logs-insights + "
                "bedrock-agentcore-control:GetAgentRuntime"
            ),
            note=self._note(
                classic_measured=classic_measured,
                kb_measured=kb_measured,
                profiles_measured=profiles_measured,
                observed_rows_measured=observed_rows_measured,
                roles_measured=roles_measured,
                observed_measured=observed_measured,
                workloads_measured=workloads_measured,
                registry_measured=wl.registry_measured,
                population_measured=population_measured,
                coverage=coverage,
                fan_out=fan_out,
                rows=rows,
            ),
        )

    # ---------------- coverage + note ----------------

    def _coverage(self, **kw) -> DependencyCoverage:
        rows: List[ModelDependencyRow] = kw["rows"]
        declared_edges: List[ModelDependencyEdge] = kw["declared_edges"]
        observed_edges: List[ModelDependencyEdge] = kw["observed_edges"]
        population_measured: bool = kw["population_measured"]
        observed_measured: bool = kw["observed_measured"]

        with_edge = sum(1 for r in rows if r.declared_count or r.observed_count)
        total_models = len(rows) if population_measured else None

        # Fleet-agent attribution, deduped ACROSS models: the same agent attributed on two
        # models is one covered agent, not two. Unique wins over ambiguous globally for the
        # same reason it does per row.
        unique_agents: Set[str] = set()
        ambiguous_agents: Set[str] = set()
        for e in declared_edges:
            if e.dependent_kind == KIND_BEDROCK_AGENT and e.dependent_id:
                unique_agents.add(e.dependent_id)
        for e in observed_edges:
            if e.attribution == ATTRIB_UNIQUE:
                unique_agents.update(e.candidates)
            elif e.attribution == ATTRIB_AMBIGUOUS:
                ambiguous_agents.update(e.candidates)
        ambiguous_agents -= unique_agents
        covered = len(unique_agents) + len(ambiguous_agents)

        # THE FLEET WALK IS THE DENOMINATOR, NOT THE ROLE WALK'S REACH. These were the
        # other way round, and that is a silently-shrinking denominator: the role walk
        # stops paginating at its deadline, so a partial walk would have reported a smaller
        # fleet AND a correspondingly smaller "agents without an edge", making coverage
        # look better the worse the read went. The role walk's own reach is published
        # separately as `role_walk_agents_discovered`, and the two disagreeing is the
        # partial-walk signal.
        fleet_total = kw["fleet_total"]
        if fleet_total is None:
            fleet_total = kw["agents_discovered"]

        attributable_measured = observed_measured and kw["classic_measured"]
        return DependencyCoverage(
            models_total=total_models,
            models_with_any_edge=with_edge,
            models_without_any_edge=(total_models - with_edge) if total_models is not None else None,
            fleet_agents_total=fleet_total,
            fleet_agents_with_model_edge=covered if attributable_measured else None,
            fleet_agents_without_model_edge=(
                max(fleet_total - covered, 0)
                if attributable_measured and fleet_total is not None
                else None
            ),
            fleet_agents_attributed_uniquely=len(unique_agents) if attributable_measured else None,
            fleet_agents_attributed_ambiguously=(
                len(ambiguous_agents) if attributable_measured else None
            ),
            fleet_agents_role_unresolved=kw["role_unresolved"],
            role_walk_agents_discovered=kw["agents_discovered"],
            classic_agents_total=kw["classic_total"] if kw["classic_measured"] else None,
            classic_agents_with_declared_model=(
                kw["classic_with_model"] if kw["classic_measured"] else None
            ),
            knowledge_bases_total=kw["kb_total"] if kw["kb_measured"] else None,
            knowledge_bases_with_declared_model=(
                kw["kb_with_model"] if kw["kb_measured"] else None
            ),
            application_profiles_total=kw["profiles_total"] if kw["profiles_measured"] else None,
            observed_role_groups_total=(
                kw["matched_groups"] + kw["unmatched_groups"] if observed_measured else None
            ),
            observed_role_groups_matched_to_fleet=(
                kw["matched_groups"] if observed_measured else None
            ),
            observed_role_groups_unmatched=(
                kw["unmatched_groups"] if observed_measured else None
            ),
            invocations_in_window=(
                self._invocations_total if kw["observed_rows_measured"] else None
            ),
            invocations_with_a_role=(
                self._invocations_with_role if kw["observed_rows_measured"] else None
            ),
            invocations_without_a_role=(
                self._invocations_total - self._invocations_with_role
                if kw["observed_rows_measured"]
                else None
            ),
            workload_tagged_agents=kw["wl_tagged"],
            workload_resolved_agents=kw["wl_resolved"],
            workload_dangling_agents=kw["wl_dangling"],
        )

    @staticmethod
    def _note(**kw) -> Optional[str]:
        coverage: DependencyCoverage = kw["coverage"]
        fan_out: FanOutDisclosure = kw["fan_out"]
        rows: List[ModelDependencyRow] = kw["rows"]
        notes: List[str] = []

        if not kw["classic_measured"]:
            notes.append(
                "bedrock-agent:ListAgents did not answer, so classic-agent declared edges "
                "are UNKNOWN rather than absent"
            )
        if not kw["kb_measured"]:
            notes.append(
                "the knowledge-base read did not answer, so embedding-model edges are "
                "UNKNOWN rather than absent"
            )
        if not kw["profiles_measured"]:
            notes.append(
                "the APPLICATION inference-profile read did not answer, so app-level "
                "declared edges are UNKNOWN rather than absent"
            )
        if not kw["observed_rows_measured"]:
            notes.append(
                "the invocation-log query did not answer, so NO model can be called "
                "unused: every observed edge list is empty for want of a READ"
            )
        elif not kw["roles_measured"]:
            notes.append(
                "the fleet execution-role walk did not answer, so the traffic rows could "
                "not be attributed and observed edges are UNKNOWN rather than absent"
            )
        if not kw["workloads_measured"]:
            notes.append(
                "the fleet walk did not answer, so no workload or owner can be named and "
                "the agent denominator is unknown"
            )
        elif not kw["registry_measured"]:
            notes.append(
                f"{coverage.workload_tagged_agents} agent(s) carry a use-case tag, but the "
                "prioritization registry did not answer, so no use-case NAME or OWNER is "
                "published and NO tag is called dangling: an unreadable registry is not "
                "evidence that a declared use case does not exist"
            )
        if not kw["population_measured"]:
            notes.append(
                "the onboarding spine did not answer, so these rows cover only models an "
                "edge named - a FLOOR, and the retirement shortlist is not computable"
            )

        amb = coverage.fleet_agents_attributed_ambiguously
        if amb:
            notes.append(
                f"{amb} agent(s) sit behind an execution role shared by several fleet "
                "agents, so their model attribution is AMBIGUOUS; every candidate is "
                "listed and none is chosen"
            )
        if (
            coverage.fleet_agents_with_model_edge is not None
            and coverage.fleet_agents_total
        ):
            notes.append(
                f"{coverage.fleet_agents_with_model_edge} of "
                f"{coverage.fleet_agents_total} fleet agents have a measured model edge; "
                f"{coverage.fleet_agents_without_model_edge} have none"
            )
        if coverage.invocations_without_a_role:
            notes.append(
                f"{coverage.invocations_without_a_role} of "
                f"{coverage.invocations_in_window} invocations in the window carried no "
                "parseable assumed-role identity, so observed coverage is a FLOOR"
            )
        if coverage.observed_role_groups_unmatched:
            notes.append(
                f"{coverage.observed_role_groups_unmatched} observed (model, role) group(s) "
                "belong to a principal that is NOT a governed fleet agent - an application "
                "role, a KB execution role or a human. Real dependents, not failures"
            )
        if fan_out.observed_rows_truncated:
            notes.append(
                "the invocation-log grouping hit its row cap, so observed edges are a "
                "FLOOR and a model with none may simply have fallen off the list"
            )
        reached = coverage.role_walk_agents_discovered
        if reached is not None and coverage.fleet_agents_total and reached < coverage.fleet_agents_total:
            # The honest partial-walk signal, and it is a COMPARISON rather than a clock:
            # `hit_deadline` alone fired on a walk that had used its whole budget and still
            # finished, which reads as "this may be partial" about an answer that is not.
            notes.append(
                f"the execution-role walk reached {reached} of "
                f"{coverage.fleet_agents_total} agents, so observed attribution is a FLOOR "
                "and an agent with no edge may simply not have been walked"
            )
        elif fan_out.hit_deadline:
            notes.append(
                f"the {fan_out.deadline_seconds}s fan-out budget was fully consumed; the "
                "role walk still reached every agent, so this is a latency note rather "
                "than a coverage one"
            )
        if fan_out.hit_agents_cap:
            notes.append(
                f"the classic-agent enumeration hit its cap of {fan_out.agents_cap}, so "
                "declared agent edges are a FLOOR"
            )

        unknown = sum(1 for r in rows if r.retirement_signal == RETIRE_UNKNOWN)
        safe = sum(1 for r in rows if r.retirement_signal == RETIRE_NONE_MEASURED)
        notes.append(
            f"retirement signal: {safe} model(s) measured to have no dependents, "
            f"{unknown} UNKNOWN because a read did not answer. 'No dependents' and 'we "
            "could not look' are different answers and only the first is safe to act on"
        )
        notes.append(
            "AgentCore runtimes declare no model in any field, so their edges can only be "
            "OBSERVED; see absent_declared_classes"
        )
        return "; ".join(notes) if notes else None


# ===========================================================================
# helpers
# ===========================================================================


def _to_int(v: Optional[str]) -> int:
    try:
        return int(float(v)) if v not in (None, "") else 0
    except (TypeError, ValueError):
        return 0


def _to_bool(v: Optional[str]) -> Optional[bool]:
    """Logs Insights returns the `like` result as "1"/"0", and omits the field entirely
    when the parse did not match. None for the omitted case, because "we could not tell
    whether this was a fleet session" is not "it was not one"."""
    if v in (None, ""):
        return None
    return str(v).strip() not in ("0", "false", "False")


def _safe_role(role: str) -> str:
    """A role name safe to put in a response: masked, whitespace-collapsed, bounded.

    A role NAME carries no account id, but the value arrives from a log record and the
    repo's rule covers responses, so it goes through the mask anyway rather than relying on
    the shape of today's data.
    """
    masked = mask_account_id(mask_arn_in_text(role)) or ""
    return " ".join(masked.split())[:120]


def _agentcore_absence(population: Optional[int]) -> AbsentDeclaration:
    """The `absent` provenance, published so 31 runtimes do not read as model-free."""
    return AbsentDeclaration(
        dependent_kind=KIND_AGENTCORE_RUNTIME,
        population=population,
        declared_edges_found=0,
        probe=(
            "every GetAgentRuntime response walked recursively for a vendor-prefix / "
            "foundation-model / inference-profile pattern over every string at every "
            "depth, and for any key containing 'model'"
        ),
        reason=(
            "AgentCore exposes no model field at all - the model choice lives inside the "
            "runtime's S3 code artifact, which no control-plane API returns (stated at "
            "models/govern_fleet.py:112 and govern_fleet_service.py:1669). This is NOT 'we "
            "found none': there is no field to find, so an AgentCore DECLARED edge cannot "
            "exist and must not be synthesised. Their edges are OBSERVED only."
        ),
    )
