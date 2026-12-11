"""Govern Model Dependencies — what workloads, apps and agents depend on each model.

SINGLE-REGION ON PURPOSE, and this is the one design choice worth stating at the top. The
two halves of this graph cannot be merged across regions without inventing something:

  * A DECLARED edge is a (model, resource, region) fact and would merge cleanly.
  * An OBSERVED edge is a join between `/aws/bedrock/model-invocations` in ONE region and
    the execution roles of the agents in THAT region. An IAM role is global, so the same
    role name appears in every region's log group, and a cross-region union would attribute
    one region's traffic to another region's agent occupancy. The merged answer would look
    richer and be wrong.

So this endpoint reads the governed region and PUBLISHES which one, rather than fanning out
with `run_over_regions`. The region is in the response.
"""

import logging

from fastapi import APIRouter, Depends

from core import region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_model_dependencies import ModelDependenciesResponse
from services.govern_model_dependencies_service import GovernModelDependenciesService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/model-dependencies", tags=["govern-model-dependencies"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare(
    "govern_model_dependencies",
    region_scope.SINGLE_REGION,
    prefix="/govern/model-dependencies",
)


@router.get("", response_model=ModelDependenciesResponse)
def get_model_dependencies(_=Depends(require_role(Role.VIEWER))):
    """The model dependency graph, keyed to the onboarding spine's model population.

    PROVENANCE IS A FIELD ON EVERY EDGE, not a caveat in a note. `declared` means the model
    is named in a config we read (`GetAgent.foundationModel`,
    `GetKnowledgeBase.embeddingModelArn`, an APPLICATION inference profile's `models[]`);
    `observed` means the model and a principal co-occur in the invocation log, which is
    inferred from TRAFFIC and so goes stale and is bounded by the window. A reader must
    never have to guess which, because an auditor will ask and the two have different
    reliability.

    THERE IS A THIRD WORD, AND IT IS THE INTERESTING ONE. `absent`: all 31 AgentCore
    runtimes were walked recursively and declare a model in NO field at any depth, because
    the choice lives inside the S3 code artifact. That is not "we found none" — there is no
    field to find, so an AgentCore declared edge CANNOT exist and is not synthesised. It is
    published at class level in `absent_declared_classes` so 31 runtimes do not read as 31
    runtimes that use no model.

    AMBIGUITY IS PUBLISHED, NEVER RESOLVED. An observed edge names the execution ROLE the
    invocation assumed, which is the granularity the log records, and roles are shared.
    Measured 2026-11-02 in us-east-1 over 720h: 11 (model, role) pairs carrying 58
    invocations joined to the fleet, covering 15 of 38 agents — 9 uniquely and 6 behind two
    roles holding three agents each. Those 6 attributions are genuinely uncertain, so the
    edge lists EVERY candidate and chooses none: picking one would fabricate a dependency
    and leave its co-occupants looking retirement-safe.

    THE DENOMINATORS ARE THE OTHER HALF OF THE ANSWER. 23 of 38 agents have no measured
    model edge at all, and 49 of 15,724 invocations in the window carried no parseable
    assumed-role identity. A dependency list that shows only what it found reads as
    complete when it is not, so `coverage` publishes the agent, knowledge-base, profile,
    role-group and invocation denominators beside every numerator.

    A FAILED READ DEGRADES TO UNKNOWN, NEVER TO "NO DEPENDENCIES". `retirement_signal` is
    three-state — `has_dependents` / `no_dependents_measured` / `unknown` — and is computed
    from the measured FLAGS rather than from an empty edge list. "This model has no
    dependents" is a safe-to-retire signal; "we could not look" is not, and the two render
    identically the moment a failed read is allowed to produce an empty list.

    Every edge is keyed on `core.model_id.canonical_model_id`, and the population comes
    from the onboarding spine rather than from a fresh catalog read, so this graph joins to
    that spine instead of founding a sixth model population.
    """
    svc = GovernModelDependenciesService(
        region=settings.GOVERN_AWS_REGION or settings.AWS_REGION
    )
    return svc.get_dependencies()
