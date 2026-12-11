"""Use-case portfolio lifecycle routes.

The portfolio board, a per-use-case detail with its cross-module joins, and the stage
transition. Reads the Plan registry and the AWS fleet; writes only the Govern-owned
lifecycle store.

SYNC ON PURPOSE. Every handler here is a plain `def`, never `async def`, because every one
does blocking DynamoDB or AWS I/O. FastAPI dispatches a plain `def` to the anyio
threadpool; an `async def` would run it on the event loop and block every other request in
the process for the duration of a DynamoDB round trip - and with the fleet join that is
seconds, not milliseconds. `tests/test_api_route_handlers_are_sync.py` is the gate, and it
pins the comment itself as well as the shape, so this paragraph is load-bearing.

THE FOUR REFUSALS ARE FOUR STATUS CODES, on purpose. A transition can fail because the
request is malformed (422, at the model boundary), because the move is not permitted (400),
because the caller was looking at a stale board (409), or because the store could not be
read (503). Collapsing them is the defect: a 400 "illegal transition" sent for a
concurrency problem makes an operator study the transition table instead of reloading, and
a 400 sent for an unreachable store makes them doubt their own input.
"""

from __future__ import annotations

from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, Field

from core import region_scope
from core.config import settings
from core.rbac import Role, audit_actor, require_role
from core import aws_clients, region_config
from models.govern_enforcement import Disposition
from models.govern_use_case_lifecycle import (
    LIFECYCLE_STAGES,
    LIFECYCLE_TRANSITIONS,
    STAGES_REQUIRING_REASON,
    LifecycleStage,
    LifecycleTransitionError,
    LifecycleTransitionRequest,
    UseCaseLifecycleResponse,
    band_of,
    position_of,
)
from models.govern_use_case_promotion_record import (
    CounterfactualReport,
    PromotionDecisionLog,
    replay_log,
)
from models.govern_use_case_evidence import (
    EvidenceTaxonomyResponse,
    UseCaseEvidenceResponse,
)
from models.govern_use_case_evidence_snapshot import (
    EvidenceSnapshotCaptureResponse,
    EvidenceSnapshotListResponse,
    EvidenceSnapshotRequest,
    EvidenceSnapshotResponse,
)
from models.govern_use_case_artefacts import (
    ArtefactRecordRequest,
    ArtefactTaxonomyResponse,
    UseCaseArtefactsResponse,
)
from models.govern_use_case_approvals import (
    ApprovalScopeCoverage,
    UseCaseApprovalsResponse,
)
from models.govern_use_case_conditions import (
    ConditionCreate,
    ConditionVerifyRequest,
    ApprovalCondition,
    UseCaseConditionsResponse,
    UseCaseConditionsSummary,
)
from models.govern_use_case_control_posture import ControlPosture
from models.govern_use_case_gates import (
    PortfolioReadinessResponse,
    UseCaseReadinessResponse,
)
from models.govern_use_case_portfolio import (
    UseCasePortfolioDetail,
    UseCasePortfolioResponse,
)
from models.govern_use_case_security_requirements import (
    SecurityRequirementsAttestation,
    SecurityRequirementsAttestationRequest,
)
from models.govern_use_case_tiering import (
    TierAssignmentRequest,
    TierProposalRequest,
    TieringMethodologyResponse,
    UseCaseTierProposal,
    UseCaseTierResponse,
)
from services.govern_use_case_artefact_service import GovernUseCaseArtefactService
from services.govern_use_case_approval_service import GovernUseCaseApprovalService
from services.govern_use_case_conditions_service import (
    ConditionAlreadyVerifiedError,
    ConditionNotFoundError,
    ConditionsStoreUnavailableError,
    GovernUseCaseConditionsService,
)
from services.govern_use_case_evidence_service import GovernUseCaseEvidenceService
from services.govern_use_case_gate_service import GovernUseCaseGateService
from services.govern_use_case_build_posture_service import (
    GovernUseCaseBuildPostureService,
)
from models.govern_use_case_build_posture import UseCaseBuildPostureResponse
from services.govern_use_case_lifecycle_service import (
    GovernUseCaseLifecycleService,
    LifecycleConflictError,
    LifecycleStoreUnavailableError,
    PromotionNotReadyError,
)
from services.govern_use_case_portfolio_service import GovernUseCasePortfolioService
from services.govern_use_case_control_posture_service import (
    GovernUseCaseControlPostureService,
)
from services.govern_use_case_tiering_service import GovernUseCaseTieringService
from services.use_case_scope_resolver import UseCaseScopeResolver

router = APIRouter(prefix="/govern/use-case-portfolio", tags=["govern-use-case-portfolio"])

# ACCOUNT_PINNED: the two stores this reads (prioritization, govern-operations) are
# control-plane tables with one home region each, and the fleet join is already merged
# across governed regions by the fleet service before it reaches here. Declaring
# MULTI_REGION would claim this surface fans out itself, which it does not.
REGION_SCOPE = region_scope.declare(
    "govern_use_case_portfolio",
    region_scope.ACCOUNT_PINNED,
    prefix="/govern/use-case-portfolio",
)


def get_lifecycle_service() -> GovernUseCaseLifecycleService:
    """Lazy singleton for the lifecycle store."""

    def _build() -> GovernUseCaseLifecycleService:
        # The Govern operations table, under its own partition key. See the service
        # docstring for why this is not a dedicated table: the live `fsi-control-plane-*`
        # tables are declared with pk/sk and no indexes, and the Terraform module that
        # carries the scope GSIs is instantiated under a name prefix the backend does not
        # read - so a new table means a Terraform change and a deploy before one row can
        # be written. `table_region`, not `settings.AWS_REGION`, for the reason the
        # operations route gives: a relocation knob honoured by 3 of 4 stores is worse
        # than none.
        return GovernUseCaseLifecycleService(
            table_name=settings.GOVERN_OPERATIONS_TABLE_NAME,
            region=region_config.table_region("GOVERN_OPERATIONS"),
        )

    return aws_clients.process_cached("govern_uc_lifecycle:get_service", _build)


def get_portfolio_service() -> GovernUseCasePortfolioService:
    """Lazy singleton for the portfolio join.

    The fleet service is resolved lazily INSIDE the builder and tolerated as None. The
    fleet import is heavy and its read is ~66s cold; a portfolio board that cannot be
    constructed because the fleet module failed to import would be a worse outcome than one
    that reports the build join as unmeasured - which is exactly what `coverage` is for.
    """

    def _build() -> GovernUseCasePortfolioService:
        fleet = None
        try:
            from api.routes.govern_fleet import get_service as _fleet_service

            fleet = _fleet_service()
        except Exception:  # noqa: BLE001 - degrade to an unmeasured build join
            fleet = None
        resolver = UseCaseScopeResolver(
            table_name=settings.PRIORITIZATION_TABLE_NAME,
            region=region_config.table_region("PRIORITIZATION"),
        )
        return GovernUseCasePortfolioService(
            lifecycle_service=get_lifecycle_service(),
            scope_resolver=resolver,
            fleet_service=fleet,
            # The resolver's own table handle, reused rather than a second client, so the
            # unscored check cannot end up pointed at a different table or region than the
            # governance map it annotates.
            prioritization_table=resolver.table,
            # Both lazy and both optional. A failed import or construction leaves the
            # corresponding join reporting UNKNOWN rather than taking out the whole
            # portfolio - the same trade the fleet service takes above.
            business_case_service=_optional(_business_case_service),
            cost_service=_optional(_cost_service),
            # Taken from `get_tiering_service` for the usual reason - one builder decides
            # which table holds the tier records. No cycle: that builder depends on the
            # LIFECYCLE service, not on this one.
            tiering_service=_optional(get_tiering_service),
        )

    return aws_clients.process_cached("govern_uc_portfolio:get_service", _build)


def get_tiering_service() -> GovernUseCaseTieringService:
    """Lazy singleton for the risk-tier store.

    Same table and the same region resolution as the lifecycle store, under its own
    partition key (`PK_USE_CASE_TIER`). See that service's docstring for why a dedicated
    table is not provisioned, and `region_config.table_region` rather than
    `settings.AWS_REGION` for the reason the operations route gives: a relocation knob
    honoured by 3 of 4 stores is worse than none.
    """

    def _build() -> GovernUseCaseTieringService:
        lifecycle = None
        try:
            # TAKEN FROM `get_lifecycle_service` rather than constructed here, the same
            # refusal `get_evidence_service` makes about this very builder: both services
            # let their caller choose the table, so a second construction could come to
            # disagree about where the history lives - and that does not fail loudly. It
            # reports every use case as never deployed, which renders as "the revalidation
            # clock has not started" for a live portfolio.
            lifecycle = get_lifecycle_service()
        except Exception:  # noqa: BLE001 - degrade the revalidation block to UNKNOWN
            lifecycle = None
        return GovernUseCaseTieringService(
            table_name=settings.GOVERN_OPERATIONS_TABLE_NAME,
            region=region_config.table_region("GOVERN_OPERATIONS"),
            lifecycle_service=lifecycle,
        )

    return aws_clients.process_cached("govern_uc_tiering:get_service", _build)


def get_artefact_service() -> GovernUseCaseArtefactService:
    """Lazy singleton for the per-use-case governance artefact store.

    Same table and the same region resolution as the lifecycle and tier stores, under its own
    partition key (`PK_USE_CASE_ARTEFACT`). See that service's docstring for why a dedicated
    table is not provisioned, and `region_config.table_region` rather than
    `settings.AWS_REGION` for the reason the operations route gives: a relocation knob
    honoured by 3 of 4 stores is worse than none.

    NO OPTIONAL COLLABORATORS, unlike `get_gate_service` and `get_evidence_service`. This
    store reads nothing but itself - deliberately, because the one dependency surface that
    looks relevant (`/govern/model-dependencies`, behind REQ-12) is ~213 seconds cold and
    must never land on an arrival path. A use case's artefact panel is opened to read and
    record records, not to start a four-minute fan-out, and wiring that service in "for
    later" is how it would end up on this path.
    """

    def _build() -> GovernUseCaseArtefactService:
        return GovernUseCaseArtefactService(
            table_name=settings.GOVERN_OPERATIONS_TABLE_NAME,
            region=region_config.table_region("GOVERN_OPERATIONS"),
        )

    return aws_clients.process_cached("govern_uc_artefact:get_service", _build)


def get_control_posture_service() -> GovernUseCaseControlPostureService:
    """Lazy singleton for the control-posture engine.

    THE TIERING SERVICE IS TAKEN FROM `get_tiering_service` AND NEVER CONSTRUCTED HERE, the
    same refusal `get_evidence_service` makes below. That builder decides which table holds
    the tier records, and a second one here could come to disagree - which does not fail
    loudly: this surface would report every use case as having no recorded tier, and so
    publish `applies=false` for a portfolio that is in fact tiered. A confident, plausible,
    wrong answer about a control posture.
    """

    def _build() -> GovernUseCaseControlPostureService:
        return GovernUseCaseControlPostureService(
            tiering_service=_optional(get_tiering_service),
        )

    return aws_clients.process_cached("govern_uc_control_posture:get_service", _build)


def get_build_posture_service() -> GovernUseCaseBuildPostureService:
    """Lazy singleton for the per-use-case Build posture (roles, monitoring, kill switch).

    THE FLEET SERVICE IS TAKEN FROM `api.routes.govern_fleet.get_service`, the same handle
    `get_portfolio_service` and `get_gate_service` use, and that sharing is the point rather
    than tidiness: the fleet read is ~38-66s cold, and a second instance would be a second
    set of TTL caches, so the role join could be describing a different estate than the
    board shown beside it. Tolerated as None - a posture response that cannot be BUILT
    because the fleet module failed to import is worse than one reporting every join as
    `agents-unknown` and naming why.
    """

    def _build() -> GovernUseCaseBuildPostureService:
        fleet = None
        try:
            from api.routes.govern_fleet import get_service as _fleet_service

            fleet = _fleet_service()
        except Exception:  # noqa: BLE001 - degrade every join to agents-unknown
            fleet = None
        # TIER 2 - the GOVERNED fleet region, never the control-plane one. Getting these
        # backwards fails SILENTLY (core/region_config.py): the wrong region returns a
        # smaller or empty inventory rather than raising, so this surface would report a
        # use case with no agents, no roles and no monitoring gap - every badge green.
        # Passed explicitly rather than left to the service's own fallback so this route's
        # region choice is visible beside the other builders' table-region choices.
        governed = region_config.get_governed_regions()
        region = governed[0] if governed else None
        agentcore = None
        try:
            # `_svc_for(region)`, which is that module's own per-region cache - there is no
            # `get_service()` there, unlike govern_fleet. Reusing its cache rather than
            # constructing a second GovernAgentCoreService matters for the same reason the
            # fleet handle is shared: that service holds the 300s agents cache, and a
            # private instance would read the estate again on its own clock.
            from api.routes.govern_agentcore import _svc_for as _agentcore_service

            agentcore = _agentcore_service(region or region_config.control_region())
        except Exception:  # noqa: BLE001 - degrade the monitoring join only
            agentcore = None
        return GovernUseCaseBuildPostureService(
            region=region,
            fleet=fleet,
            agentcore=agentcore,
        )

    return aws_clients.process_cached("govern_uc_build_posture:get_service", _build)


def get_gate_service() -> GovernUseCaseGateService:
    """Lazy singleton for the approval-gate engine.

    All three optional signal services are resolved lazily INSIDE the builder and tolerated
    as None, for the same reason `get_portfolio_service` tolerates a missing fleet: each
    import is heavy, and a readiness report that cannot be BUILT because one signal module
    failed to import would be worse than one that reports that signal as unmeasurable and
    names it. The gate service degrades per requirement, so a missing operations service
    costs REQ-30 its verdict and nothing else.
    """

    def _build() -> GovernUseCaseGateService:
        fleet = None
        try:
            from api.routes.govern_fleet import get_service as _fleet_service

            fleet = _fleet_service()
        except Exception:  # noqa: BLE001 - degrade REQ-23 to unmeasurable
            fleet = None
        operations = None
        try:
            from api.routes.govern_operations import get_service as _ops_service

            operations = _ops_service()
        except Exception:  # noqa: BLE001 - degrade REQ-30 to unmeasurable
            operations = None
        posture = None
        try:
            from api.routes.govern_audit_posture import get_service as _posture_service

            posture = _posture_service()
        except Exception:  # noqa: BLE001 - degrade REQ-26 to unmeasurable
            posture = None
        tiering = None
        try:
            # TAKEN FROM `get_tiering_service` AND NEVER CONSTRUCTED HERE, for the reason
            # `get_evidence_service` spells out below: that builder decides which table
            # holds the tier records, and a second one here could come to disagree - which
            # does not fail loudly, it reports every use case as untiered and so publishes
            # the stage's approver as if no seniority floor existed.
            tiering = get_tiering_service()
        except Exception:  # noqa: BLE001 - degrade `effective_approver` to null
            tiering = None
        evaluations = None
        try:
            # The evaluation store, for REQ-13/14/16. Imported lazily and tolerated as None
            # on the same terms as the other four: without it those three report
            # unmeasurable with a stated reason rather than the gate engine failing to
            # construct. `get_store` is the evaluations workstream's own accessor, so there
            # is one decision about where runs live - the same reasoning that makes the
            # tiering service come from `get_tiering_service` rather than a second
            # construction here.
            from services.evaluation_service import get_store as _eval_store

            evaluations = _eval_store()
        except Exception:  # noqa: BLE001 - degrade REQ-13/14/16 to unmeasurable
            evaluations = None
        return GovernUseCaseGateService(
            portfolio_service=get_portfolio_service(),
            fleet_service=fleet,
            operations_service=operations,
            posture_service=posture,
            tiering_service=tiering,
            evaluations_service=evaluations,
            # The Build posture, for REQ-24 and REQ-25. Taken from
            # `get_build_posture_service` rather than constructed here so there is ONE
            # decision about which fleet handle is used - that builder already shares the
            # fleet service with the portfolio and gate engines, and a second construction
            # would pay the ~38-66s fan-out twice for one request.
            build_posture_service=_optional(get_build_posture_service),
            # Approvals and conditions, for REQ-17/20 and REQ-21/29. Both taken from their
            # own builders for the reason every join above gives: one decision about which
            # table holds the rows. Both are plain DynamoDB reads, so neither is gated on
            # `include_live_signals` - unlike the Build posture, which pays the fleet
            # fan-out.
            approvals_service=_optional(get_approval_scope_service),
            conditions_service=_optional(get_conditions_service),
            # The artefact store, for REQ-10/11/12 (the whole Threat Modeled stage) and
            # REQ-27. Same builder the artefacts endpoint uses, for the same one-decision
            # reason, and the engine reads all four kinds off ONE snapshot per use case so
            # the four verdicts cannot straddle a write and disagree.
            artefact_service=_optional(get_artefact_service),
            # The business-case store, for REQ-05. Same builder the portfolio service's
            # value join uses, for the one-decision reason every join above gives.
            business_case_service=_optional(_business_case_service),
            # The service-approval store, for REQ-22. Taken from the service-approval
            # router's own `get_service` so there is ONE decision about which table and
            # which artifact bucket the approval reports come from - a second construction
            # here could come to disagree, and the verdict is PARSED OUT OF THE REPORT, so
            # a reader pointed at a different bucket would report `unknown` for runs that
            # are in fact approved.
            service_approval_service=_optional(_service_approval_service),
            # The compliance-evidence store, for REQ-18. Taken from the compliance
            # workstream's own builder for the one-decision reason every join above gives -
            # and here it matters more than usual, because the package verdict depends on
            # whether the snapshot came from DynamoDB or from the process-local fallback
            # (`durable`). A second construction could hold a different fallback and report
            # a package as non-durable that the compliance surface shows as durable, or the
            # reverse.
            compliance_evidence_service=_optional(_compliance_evidence_service),
        )

    return aws_clients.process_cached("govern_uc_gates:get_service", _build)


def _compliance_evidence_service():
    """The compliance-evidence reader, imported lazily and tolerated as None.

    Lazy for the reason every other join builder here is: this router must not pay another
    router's import cost at module load, and a construction failure must degrade ONE
    requirement rather than 500 the whole surface.

    `_get_service` IS PRIVATE AND IS STILL THE RIGHT TARGET, which is worth stating because
    importing an underscore name across modules normally is not. It is the compliance
    router's `aws_clients.process_cached("govern_compliance_evidence:get_service", ...)`
    memo, and that memo is the ONE decision about which table, which region and which
    fallback the evidence comes from. Constructing a second
    `GovernComplianceEvidenceService` here would be cheap and wrong: it could resolve a
    different `table_region` - the module's own comment records that this table family has
    byte-identical item ids in two regions and that this repo "has already lost a pass to
    exactly that" - and it could hold a different process-local fallback, so REQ-18 would
    report a package as non-durable that the compliance surface shows as durable.

    THE FIRST VERSION OF THIS FUNCTION IMPORTED `api.routes.govern_compliance
    .get_evidence_service`, WHICH DOES NOT EXIST. Caught by grepping for the symbol rather
    than by a failing test - it is the "patch what the source does, not a plausible name"
    hazard, and the plausible name was in the wrong module AND had the wrong name.
    """
    from api.routes.govern_compliance_evidence import _get_service as _svc

    return _svc()


def _service_approval_service():
    """The service-approval reader, imported lazily and tolerated as None.

    Lazy for the reason every other join builder here is: this router must not pay another
    router's import cost at module load, and a construction failure must degrade ONE
    requirement rather than 500 the whole surface.
    """
    from api.routes.service_approval import get_service as _svc

    return _svc()


def get_conditions_service() -> GovernUseCaseConditionsService:
    """Lazy singleton for the approval-conditions store.

    THE SAME TABLE AND THE SAME REGION RESOLUTION AS THE LIFECYCLE STORE, and both halves
    are deliberate. The table because `GovernUseCaseConditionsService` writes its own
    partition key into the Govern operations table - see its docstring for the measured
    Terraform constraint that rules out a dedicated one. The region through
    `region_config.table_region("GOVERN_OPERATIONS")` rather than `settings.AWS_REGION`, for
    the reason the operations route gives: a relocation knob honoured by 3 of 4 stores is
    worse than none, and this repo has already lost a whole working pass to writing rows in
    us-east-2 that the deployed app read from us-east-1.

    NOT optional and not wrapped in `_optional`, unlike the gate service's signal
    dependencies. A conditions route whose store could not be constructed must fail loudly;
    degrading it to None would make `GET /{id}/conditions` return an empty list, which is
    the one answer this entire design exists to stop being confusable with "no conditions
    recorded".
    """

    def _build() -> GovernUseCaseConditionsService:
        return GovernUseCaseConditionsService(
            table_name=settings.GOVERN_OPERATIONS_TABLE_NAME,
            region=region_config.table_region("GOVERN_OPERATIONS"),
        )

    return aws_clients.process_cached("govern_uc_conditions:get_service", _build)


def get_approval_scope_service() -> GovernUseCaseApprovalService:
    """Lazy singleton for the approval-decision reader.

    Reads `APPROVAL_REQUESTS_TABLE_NAME`, which is a DIFFERENT table from everything else on
    this router - the approval queue's own - so the region comes from `settings.AWS_REGION`
    and not from `table_region("GOVERN_OPERATIONS")`. That is matched to the writer rather
    than chosen: `api/routes/approval_requests.py::_table()` builds its handle with
    `settings.AWS_REGION`, and `agent_registry_client.enqueue_approval` does the same. A
    reader resolving a different region from its writers is the failure mode this repo has
    recorded twice - a populated DUPLICATE table in the wrong region returns rows that look
    exactly like the right answer.

    An empty table name is NOT an error here and is handled inside the service, which
    reports `live=False, source="not-configured"` with a reason. That is the honest
    degradation: with no approval store configured, whether a decision was recorded is
    unknown, not no.
    """

    def _build() -> GovernUseCaseApprovalService:
        return GovernUseCaseApprovalService(
            table_name=settings.APPROVAL_REQUESTS_TABLE_NAME,
            region=settings.AWS_REGION,
        )

    return aws_clients.process_cached("govern_uc_approvals:get_service", _build)


def get_evidence_service() -> GovernUseCaseEvidenceService:
    """Lazy singleton for the evidence-collection engine.

    ALL SIX SIGNAL SERVICES ARE OPTIONAL AND RESOLVED LAZILY INSIDE THE BUILDER, for the
    same reason `get_gate_service` does it: each import is heavy, and an evidence package
    that cannot be BUILT because one signal module failed to import would be worse than one
    that reports that signal as unread and names it. The engine degrades per item, so a
    missing GuardDuty service costs EV-RES-03 its collection and nothing else.

    THE TIERING SERVICE IS TAKEN FROM `get_tiering_service` ABOVE AND NEVER CONSTRUCTED
    HERE, AND THAT IS A DELIBERATE REFUSAL rather than convenience.
    `GovernUseCaseTieringService.__init__` takes a `table_name` and lets its caller choose
    the store, so building a second one here would mean deciding again which table holds the
    tier records. A disagreement there does not fail loudly: the second reader finds an
    empty store and this surface reports "nobody has recorded a tier for this use case" - a
    confident, plausible, wrong answer about a risk assessment, which is the same shape as
    this repo's wrong-region reads that returned populated-looking data from the wrong
    place. One builder means the two surfaces cannot come to disagree about where tiers
    live. It is still wrapped in `_optional`, so if that builder is ever removed the two
    Risk items report themselves unread rather than un-tiered.
    """

    def _build() -> GovernUseCaseEvidenceService:
        return GovernUseCaseEvidenceService(
            portfolio_service=get_portfolio_service(),
            fleet_service=_optional(_fleet_service),
            control_audit_service=_optional(_control_audit_service),
            posture_service=_optional(_posture_service),
            guardduty_service=_optional(_guardduty_service),
            resilience_service=_optional(_resilience_service),
            tiering_service=_optional(_tiering_service),
            # THE DATED SNAPSHOT STORE. The Govern operations table, under its own partition
            # key `PK_USE_CASE_EVIDENCE_SNAPSHOT` - the same table and the same region
            # resolution as the lifecycle, tier and artefact stores on this router, for the
            # reason those three record: the live `fsi-control-plane-*` tables are declared
            # inline with pk/sk and no indexes, while the richer Terraform module carrying the
            # scope GSIs is instantiated under a name prefix the backend does not read, so a
            # dedicated table means a Terraform change and a deploy before one row can be
            # written.
            #
            # `region_config.table_region`, never `settings.AWS_REGION`, for the reason the
            # operations route gives: a relocation knob honoured by 4 of 5 stores is worse
            # than none. The measured hazard is this repo's own - the same table NAME exists
            # and is POPULATED in two regions with identical item ids, so a wrong-region read
            # returns rows that look exactly like the right answer.
            #
            # NOT `_optional`, unlike the six signal services above, because the degrade is
            # different in kind. A missing signal service costs its items their collection
            # and the package still builds; a missing table name costs DURABILITY, and the
            # service already reports that honestly as `source="memory"` with `live=False`
            # rather than failing. Wrapping it would convert a configuration fact into a
            # silent one.
            snapshot_table_name=settings.GOVERN_OPERATIONS_TABLE_NAME,
            region=region_config.table_region("GOVERN_OPERATIONS"),
        )

    return aws_clients.process_cached("govern_uc_evidence:get_service", _build)


def _fleet_service():
    from api.routes.govern_fleet import get_service as _svc

    return _svc()


def _control_audit_service():
    from services.govern_control_audit_service import GovernControlAuditService

    return GovernControlAuditService()


def _posture_service():
    from api.routes.govern_audit_posture import get_service as _svc

    return _svc()


def _guardduty_service():
    from api.routes.govern_guardduty_ai import get_service as _svc

    return _svc()


def _resilience_service():
    from services.govern_resilience_assurance_service import (
        GovernResilienceAssuranceService,
    )

    return GovernResilienceAssuranceService()


def _tiering_service():
    """The ONE tier-store singleton this router already builds. See `get_evidence_service`
    for why a second one is refused rather than constructed."""
    return get_tiering_service()


def _optional(factory):
    """Call a service factory, returning None if it raises.

    The joins all treat None as "not available" and say so in their coverage note, so a
    service that cannot be constructed degrades one panel instead of 500ing the surface.
    """
    try:
        return factory()
    except Exception:  # noqa: BLE001 - any construction failure is the same degrade
        return None


def _business_case_service():
    from api.routes.business_cases import get_service as _svc

    return _svc()


def _cost_service():
    from api.routes.govern_cost import get_service as _svc

    return _svc()


@router.get("", response_model=UseCasePortfolioResponse)
def get_portfolio(
    include_build: bool = Query(
        False,
        description=(
            "Join the AWS fleet to count agents per use case. Off by default because the "
            "fleet read is ~66s cold. When off, every row reports 0 agents and the "
            "response note says that zero is a NOT-ASKED rather than a measurement."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
) -> UseCasePortfolioResponse:
    """The portfolio board: one row per registered use case, plus the stage funnel."""
    return get_portfolio_service().get_portfolio(include_build=include_build)


@router.get("/stages")
def get_stages(_=Depends(require_role(Role.VIEWER))):
    """The stage axis, its bands, and the legal transitions out of each stage.

    Published so a UI cannot offer a move the store would refuse. Both ends read one table
    (`LIFECYCLE_TRANSITIONS`), which is the property that stops the board and the API
    disagreeing - the failure mode the source platform has, where six files redeclare the
    stage list at three different lengths and a detail view computes a position of -1 for
    any pre-governance use case.

    EACH STAGE NOW CARRIES ITS ENFORCEMENT AND THE AUTHORSHIP OF IT, closing the half of
    §10.2 divergence 1 that a field on the object cannot close by itself: provenance nothing
    renders is still invisible. `enforcement.mode` is DERIVED from the policy table by
    `enforcement_mode_for`, never restated here - there is one dial, and a second copy of
    "which stages block" would be free to disagree with the table that actually decides.

    `authored_by` / `reason` / `authored_at` are null for a stage with no override, which is
    a measured absence rather than a gap: no override means the stage inherits
    `DEFAULT_DISPOSITIONS`, and nobody authored a stage-specific decision to attribute.
    """
    return {
        "stages": [
            {
                "stage": s.value,
                "band": band_of(s),
                "position": position_of(s),
                "legal_next_stages": sorted(
                    x.value for x in LIFECYCLE_TRANSITIONS.get(s, frozenset())
                ),
                "requires_reason": s in STAGES_REQUIRING_REASON,
                "enforcement": _stage_enforcement(s),
            }
            for s in LIFECYCLE_STAGES
        ],
        "live": True,
        "source": "static",
        "note": (
            "The axis is code, not data, so it is always live. A stage's position is null "
            "when it is terminal: Suspended and Decommissioned are outcomes reachable from "
            "any live stage, not steps in the pipeline, and drawing them as steps is what "
            "made them unreachable in the platform this was ported from. "
            "`enforcement.mode` is derived from the promotion policy, so it cannot disagree "
            "with what the gate actually does; an override's author and reason travel with it."
        ),
    }


def _stage_enforcement(stage: LifecycleStage) -> Dict[str, Any]:
    """One stage's enforcement mode plus the provenance of any stage-specific override.

    DERIVED, NOT DECLARED. `mode` comes from `enforcement_mode_for`, which reads the policy
    table - the same table `disposition_for` resolves against. That function exists because
    the first design hardcoded `ADVISORY` at the call site, so setting a DENY would render
    "would block" and refuse nothing; restating the mode here would reintroduce that split
    one layer out.
    """
    from models.govern_use_case_promotion_policy import (
        enforcement_mode_for,
        override_provenance,
    )

    override = override_provenance(stage)
    return {
        "mode": enforcement_mode_for(stage).value,
        "has_stage_override": override is not None,
        "dispositions": (
            {k: v.value for k, v in override.dispositions.items()} if override else None
        ),
        "authored_by": override.authored_by if override else None,
        "reason": override.reason if override else None,
        "authored_at": override.authored_at if override else None,
    }


#: Why this is declared BEFORE `/{use_case_id}`: FastAPI matches in declaration order, so a
#: static segment that comes after a path parameter at the same depth is UNREACHABLE -
#: `/govern/use-case-portfolio/readiness` would bind `use_case_id="readiness"`, fail
#: `normalize_uc_id`, and 404 with a message about anchors. `/stages` above has the same
#: constraint and the same placement.
@router.get("/readiness", response_model=PortfolioReadinessResponse)
def get_portfolio_readiness(
    include_live_signals: bool = Query(
        False,
        description=(
            "Pay for the two expensive AWS signals - the fleet fan-out behind REQ-23 "
            "(~66s cold) and the account posture read behind REQ-26 (~15 probes). OFF by "
            "default because this surface feeds a header strip. When off, those two "
            "requirements report `unmeasurable: not-requested`, which is an UNKNOWN and "
            "not a measured absence - and they still block `ready`, so a strip read "
            "without this flag undercounts what can advance rather than overcounting it."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
) -> PortfolioReadinessResponse:
    """How many use cases can advance, how many cannot, and the top blockers.

    The four buckets partition the portfolio: `ready + blocked + not_applicable +
    ungoverned == total_use_cases`. The last two are published separately from `blocked` on
    purpose - a use case parked in Ideation and a use case with no lifecycle record at all
    are different facts, and the platform this was ported from had only
    `ready_to_advance` / `blocked`, so both would have been reported as blocked.

    `top_blockers` is the chip list ("UC-004: Model evaluation score >= 97%"), carried as
    data rather than a formatted string, with each chip's VERDICT beside it. A chip may be
    `unmeasurable` rather than `unmet`, and a renderer must not draw those as failures:
    they are evidence this platform cannot produce, not work somebody left undone.
    """
    return get_gate_service().get_portfolio_readiness(
        include_live_signals=include_live_signals
    )


#: Declared before `/{use_case_id}` with its two static siblings above, and the reason is
#: NOT the shadowing hazard those two have: `/tiering/methodology` is two segments deep, so
#: `/{use_case_id}` (one segment) could never bind it, and no `/{use_case_id}/{x}` route
#: exists on this router. It sits here anyway, because a reader scanning for "which paths
#: are literal" should find all of them in one place - and because the day somebody adds a
#: two-segment path parameter, this route is already on the safe side of it.
@router.get("/tiering/methodology", response_model=TieringMethodologyResponse)
def get_tiering_methodology(
    _=Depends(require_role(Role.VIEWER)),
) -> TieringMethodologyResponse:
    """The risk-tiering methodology: ten factors, four tiers, five control dimensions.

    Published whole so no UI has to restate any of it - the failure this prevents is the one
    `GET /stages` was built against, where six files redeclared one axis at three different
    lengths. What it publishes:

    * THE TEN FACTORS, as data, each with its 1-3 scale, factor-specific anchors, and the
      evidence it was seeded from.
    * THE FOUR TIERS with all five control dimensions RESOLVED - POLICIES and TESTING
      cumulatively, so a Tier 4 use case shows all eleven policies and all five tests rather
      than the three and one that tier ADDS. Each control carries the tier that introduced
      it, so a renderer can show inherited and new side by side.
    * THE TWO RULES, with what each one is explicitly NOT: rule 1 is a MAX over the factor
      scores, not a mean and not a weighted composite (AVA already has both of those and
      neither is this); rule 2 is a QUALIFYING PREDICATE of three conjoined conditions, not
      a score threshold.
    * THE PROVENANCE. `confirmed_by_operator` is FALSE. The tiers, the dimensions, every cell
      of the table and both rules are the operator's; the ten factor NAMES are this module's
      proposal from repository evidence, and the two candidates considered and not seeded are
      named with reasons. Read it before presenting any tier as an approved tier.

    SYNC ON PURPOSE, like every handler in this module, even though this one is pure: an
    `async def` here would be correct today and one store read away from blocking the loop,
    and a module where one handler is shaped differently is a module where someone "tidies
    up" the other eleven. `/stages` is plain `def` for the same reason.
    """
    return get_tiering_service().get_methodology()


#: Declared BEFORE `/{use_case_id}`, with its siblings, for the same reason: FastAPI matches
#: in declaration order. Two segments, so it could not in fact be shadowed by the
#: single-segment capture; kept here so the rule is not re-derived per route.
@router.get("/conditions/summary", response_model=UseCaseConditionsSummary)
def get_conditions_summary(
    _=Depends(require_role(Role.VIEWER)),
) -> UseCaseConditionsSummary:
    """Portfolio-wide approval conditions in ONE partition read.

    For a board that needs a conditions count per use case without issuing N requests.
    `by_use_case` contains ONLY use cases that have conditions, which is deliberate and is
    the one thing to understand before rendering it: this store cannot enumerate the
    registry, so an entry of `{total: 0}` for every other use case would be a claim about a
    population it never saw. Absence from the map means "this store holds nothing for that
    id", NOT "that use case has no conditions" - join against the registry for the second
    question.

    `unparseable_rows` is published rather than swallowed. A corrupt row is a GAP in the
    numbers beside it, and silently skipping it would make an incomplete count look total -
    which for a conditions count means an unverified obligation could vanish out of the
    denominator of "all conditions verified".

    SYNC ON PURPOSE - blocking DynamoDB. See the module docstring.
    """
    return get_conditions_service().summary()


@router.get("/approvals/coverage", response_model=ApprovalScopeCoverage)
def get_approval_scope_coverage(
    _=Depends(require_role(Role.VIEWER)),
) -> ApprovalScopeCoverage:
    """How much of the approval store joins to a use case AT ALL. The wiring measurement.

    THE NUMBER THAT MAKES THE REQ-17 / REQ-20 JOIN AUDITABLE, and it exists because this
    repo has been burned by the alternative. The sentence this docstring has always leaned
    on is that `BusinessCase.scope_use_case_id` "is declared and validated, but the backend
    is its only writer and no frontend path sets it, so it is never populated by the
    product". From a gate's point of view a field that is declared and never populated is
    indistinguishable from a field that does not exist. This endpoint is how an operator
    sees the difference without reading DynamoDB.

    THE ATTRIBUTION WAS ALSO WRONG, SEPARATELY FROM THE CLAIM, and that is the worse of the
    two defects. This paragraph read "`models/govern_use_case_gates.py` records REQ-05's
    blocker:" and then quoted the sentence - but `git grep` for "backend is its only
    writer" across the module returns exactly ONE file, THIS one. The gate model does not
    contain that sentence and may never have. Checked by executing rather than grepping, so
    that the answer is the object and not the source text: REQ-05's spec carries
    `signal="business-cases:BusinessCase.scope_use_case_id -> BusinessCaseStore.list()"`
    (a real signal, NOT `SIGNAL_NONE`) and a `source_defect` about something else entirely
    - the source platform reading a free-text `businessJustification` off the use-case row.
    A citation that sends a reader to a file which does not contain the quoted text is the
    failure this repo has already recorded once: the assertion was real and the pointer was
    not, and a reader who goes looking and finds nothing cannot tell which of the two is
    broken. The sentence is kept as this file's own words, where it actually lives.

    THAT CLAIM IS NOW FALSE IN ITS LOAD-BEARING HALF, and it is quoted here
    rather than dropped so that whoever meets the old sentence also meets its retraction.
    `BusinessCase.scope_use_case_id` DOES have a frontend writer, as of commit `65470b9a`:
    `frontend/src/components/business_cases/BusinessCaseDrawer.tsx` carries a use-case
    picker and sends the anchor on create AND on update, omitting the key entirely when
    nothing was chosen. Measured live after it landed: 7 business cases, exactly 1
    attributed - and the anchor was verified by RE-READING it, not inferred from the
    create response. So "no frontend path sets it" and "never populated by the product"
    are both retired; the rate is now low rather than structurally zero.

    THE REASON THIS ENDPOINT STILL EARNS ITS KEEP IS THE SENTENCE AFTER THE QUOTE, which
    survives the correction intact: a declared-and-unpopulated field is indistinguishable
    from an absent one from a gate's point of view. A writer existing does not tell an
    operator how much of the store actually carries the join, and 1 of 7 is precisely the
    shape that reads as "wired" from the source and as "almost nothing" from the data.
    Only the measurement separates them, which is what this returns.

    THE THREE ZEROS IT KEEPS APART, because they need three different responses:

    * `live=false`             - the store could not be read. Unknown, not zero.
    * `store_total=0`          - the store is EMPTY. Nothing to attribute, and
                                 `attribution_rate` is null rather than 0% - a rate over an
                                 empty denominator is undefined, and rendering it as 0%
                                 reports a wiring failure for a store that holds nothing.
    * `attributed_total=0` with `store_total>0` - rows exist and NONE is attributed. THAT
                                 is the wiring gap, and the note says so in those words.

    `unattributed_decided` is the figure to watch: every one of those is a recorded
    approve/deny decision that could be about any use case, so it is the floor under every
    per-use-case zero on this surface.

    SYNC ON PURPOSE - blocking DynamoDB Scan. See the module docstring.
    """
    return get_approval_scope_service().coverage()


#: Declared BEFORE `/{use_case_id}` for the reason `/readiness` and `/stages` are: FastAPI
#: matches in declaration order, so a static segment placed after a path parameter at the
#: same depth is unreachable. This one has two segments and could not in fact be shadowed by
#: the single-segment capture - but it is kept with its siblings so the rule does not have
#: to be re-derived per route by whoever adds the next one.
@router.get("/evidence/taxonomy", response_model=EvidenceTaxonomyResponse)
def get_evidence_taxonomy(
    _=Depends(require_role(Role.VIEWER)),
) -> EvidenceTaxonomyResponse:
    """The six evidence domains, their clauses, and what AVA can and cannot read for each.

    SYNC ON PURPOSE - see the module docstring. The taxonomy itself is static, but the
    tiering-module probe is an import and the handler is cached through `get_or_load`, so it
    stays a plain `def` with its siblings rather than becoming the one `async` handler in a
    file whose every other handler blocks.

    THE SECOND LIST IS THE USEFUL ONE. `signals_unavailable` is the platform's own gap
    register: every item AVA cannot produce for a use case, each with the reason it cannot,
    and each flagged `collectable_in_principle` to separate the two kinds that get confused.
    A JOIN GAP has both of its sides readable and only wants the code joining them, so it is
    a local change; a product gap means the platform holds no signal at all. They go to
    different people, so they are counted apart rather than summed into one "missing" number.

    This describes the PLATFORM and says nothing about any use case. An item listed as
    available is one AVA knows how to read - not one that has been read.
    """
    return get_evidence_service().get_taxonomy()


#: Declared BEFORE `/{use_case_id}` with its static siblings above. Two segments deep, so
#: the single-segment capture could not shadow it - it sits here anyway for the reason
#: `/tiering/methodology` does: a reader scanning for "which paths are literal" should find
#: all of them in one place, and the day somebody adds a two-segment path parameter this
#: route is already on the safe side of it.
@router.get("/artefacts/kinds", response_model=ArtefactTaxonomyResponse)
def get_artefact_kinds(
    _=Depends(require_role(Role.VIEWER)),
) -> ArtefactTaxonomyResponse:
    """The four governance artefact kinds, the evidence ladder, and what a record is WORTH.

    Published whole so no UI restates any of it - the same failure `GET /stages` was built
    against, where six files redeclared one axis at three different lengths. Here it is
    sharper than a label drift: each kind carries `what_a_record_does_not_prove`, and those
    sentences are the only thing keeping this store from reading as a verified control. A
    component paraphrasing them is a component free to paraphrase them away.

    WHAT IT PUBLISHES:

    * THE FOUR KINDS - threat model, architecture, dependency map, drift baseline - each
      naming the approval-gate requirement it exists to answer (REQ-10, REQ-11, REQ-12,
      REQ-27) and quoting that requirement's recorded blocker, so a reader can check this
      store against the gate table without opening both.
    * THE EVIDENCE LADDER, three rungs weakest to strongest. ASSERTED is a claim with no
      locator; REFERENCED is a locator AVA HAS NOT RESOLVED; HELD means the text is in this
      store. None of the three means verified, and each rung publishes what it still does
      not claim.
    * THE DIGEST CLAIM, verbatim. A `content_sha256` here is a real SHA-256 over the
      recorded text and establishes only that the text has not changed since recording. It
      is NOT tamper-evidence: the digest travels in the same unsigned record as the content.
      This repo published `crypto.getRandomValues()` under the label "Integrity Hash
      (SHA-256)" with the claim "this document is tamper-evident"; that value authenticated
      nothing, and a false assurance inside a compliance artefact is worse than a missing
      one because it is load-bearing in the reader's decision not to check.
    * THE SUPERSESSION RULE. Append-only; a re-recording supersedes and never edits or
      deletes; a gate reads the current record alone.

    This describes the PLATFORM and says nothing about any use case. SYNC ON PURPOSE, like
    every handler in this module, even though this one is pure - see the module docstring.
    """
    return get_artefact_service().get_taxonomy()


#: The candidate-policy body for the counterfactual. Kept narrow on purpose: a caller may
#: propose dispositions, never write them. Nothing here reaches the shipped policy.
class PromotionCounterfactualRequest(BaseModel):
    """A candidate policy to score against recorded history.

    `defaults` and `stage_overrides` mirror `DEFAULT_DISPOSITIONS` / `STAGE_OVERRIDES`. Both
    optional: omit them and the SHIPPED policy is replayed, which answers "what is the
    current policy doing?" rather than "what would a change cost?".
    """

    defaults: Optional[Dict[str, str]] = Field(
        None,
        description=(
            "verdict class -> 'allow' | 'pause' | 'deny'. Omit to use the shipped defaults. "
            "An unrecognised verdict class is REFUSED rather than ignored, because a typo "
            "that silently does nothing would score as a policy that changes nothing."
        ),
    )
    stage_overrides: Optional[Dict[str, Dict[str, str]]] = Field(
        None,
        description="lifecycle stage value -> (verdict class -> disposition).",
    )
    use_case_id: Optional[str] = Field(
        None, description="Narrow the replayed history to one use case."
    )


@router.get("/promotion-decisions", response_model=PromotionDecisionLog)
def get_promotion_decisions(
    limit: int = Query(
        200, ge=1, le=500,
        description=(
            "Cap on returned decisions. Exceeding the stored history sets `truncated=true`; "
            "it is never silently dropped, because a count over a capped read is a FLOOR."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
) -> PromotionDecisionLog:
    """Every recorded promotion-policy decision, newest first.

    READ `decisions_measured` FIRST. `records: []` with `decisions_measured: true` is a
    FINDING - no transition has been evaluated yet. The same empty list with
    `decisions_measured: false` is an unanswered question. This repo shipped those two as
    byte-identical once, on the enforcement audit trail.

    The policy is ADVISORY: every record here describes a decision that was computed and NOT
    enforced. `would_block` is the field that says what enforcement would have done.
    """
    return get_lifecycle_service().read_promotion_decisions(limit=limit)


@router.post("/promotion-counterfactual", response_model=CounterfactualReport)
def post_promotion_counterfactual(
    req: PromotionCounterfactualRequest,
    limit: int = Query(500, ge=1, le=500),
    _=Depends(require_role(Role.OPERATOR)),
) -> CounterfactualReport:
    """Score a CANDIDATE policy against recorded history. Writes nothing.

    THIS IS THE DELIVERABLE OF THE ADVISORY PHASE. Enforcement gets enabled against a
    measured cost - "this candidate would have refused N of M promotions, here they are" -
    rather than against a guess.

    A POST because the candidate policy is a structured body, not because anything is
    written: no store is touched and the shipped policy is not modified. The existing
    `AffectedPreview` on the model-gate thresholds is the same shape, and it refuses a write
    whose preview could not be measured rather than assuming it.

    `require_role(OPERATOR)` rather than VIEWER: the report enumerates governance history per
    use case, which is a wider read than the aggregate a viewer sees.

    **READ `truncated` AND `decisions_measured` BEFORE `would_refuse`.** Over a capped
    history the refusal count is a floor; over an unmeasured one it is a statement about
    nothing. And read `refusals_resting_on_unreadable_signals` beside it: a candidate that
    refuses mostly on signals AVA could not read is not strict, it is broken, and enabling it
    would make the override the normal path.
    """
    defaults, overrides = _candidate_policy(req)
    log = get_lifecycle_service().read_promotion_decisions(
        use_case_id=req.use_case_id, limit=limit
    )
    # `replay_log`, not `replay_decisions`: it carries `decisions_measured` and `truncated`
    # across, so a report cannot claim a complete measured history over a failed or capped
    # read. Passing bare records would produce identical-looking numbers either way.
    return replay_log(log, defaults=defaults, overrides=overrides)


def _candidate_policy(req: "PromotionCounterfactualRequest"):
    """Validate and coerce the candidate policy, or 422 with the reason.

    REFUSES AN UNKNOWN VERDICT CLASS OR DISPOSITION rather than ignoring it. A typo that is
    silently dropped scores as "a policy that changes nothing", which is indistinguishable
    from a correct answer about a policy that genuinely changes nothing - and the operator
    would read it as evidence that enforcement is safe to enable.
    """
    from models.govern_use_case_promotion_policy import verdict_classes

    known_classes = set(verdict_classes())
    known_dispositions = {d.value for d in Disposition}

    def _coerce(table: Dict[str, str], where: str) -> Dict[str, Disposition]:
        out: Dict[str, Disposition] = {}
        for verdict_class, disposition in table.items():
            if verdict_class not in known_classes:
                raise HTTPException(
                    status_code=422,
                    detail=(
                        f"{where}: {verdict_class!r} is not a verdict class. Known classes: "
                        f"{sorted(known_classes)}"
                    ),
                )
            if disposition not in known_dispositions:
                raise HTTPException(
                    status_code=422,
                    detail=(
                        f"{where}: {disposition!r} is not a disposition. Known: "
                        f"{sorted(known_dispositions)}"
                    ),
                )
            out[verdict_class] = Disposition(disposition)
        return out

    defaults = _coerce(req.defaults, "defaults") if req.defaults else None

    overrides = None
    if req.stage_overrides:
        overrides = {}
        by_value = {s.value: s for s in LifecycleStage}
        for stage_value, table in req.stage_overrides.items():
            stage = by_value.get(stage_value)
            if stage is None:
                raise HTTPException(
                    status_code=422,
                    detail=(
                        f"stage_overrides: {stage_value!r} is not a lifecycle stage. Known: "
                        f"{sorted(by_value)}"
                    ),
                )
            overrides[stage] = _coerce(table, f"stage_overrides[{stage_value}]")

    return defaults, overrides


@router.get("/{use_case_id}", response_model=UseCasePortfolioDetail)
def get_detail(
    use_case_id: str,
    include_build: bool = Query(
        False,
        description=(
            "Resolve the agents attributed to this use case by `ava:use-case-id`. OFF by "
            "default because it pays the fleet fan-out: measured live at 25.1s / 17.3s / "
            "12.9s on three successive detail reads, against under 0.16s for every other "
            "endpoint this page calls. With it off the agent fields report UNMEASURED, not "
            "zero - 'we did not look' and 'this use case has no agents' are different "
            "facts, and only the second is a governance finding. Same flag and same "
            "default as the board read."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
) -> UseCasePortfolioDetail:
    """One use case: its Plan attributes, its governed stage, and what was built for it."""
    detail = get_portfolio_service().get_detail(use_case_id, include_build=include_build)
    if detail is None:
        raise HTTPException(
            status_code=404,
            detail=(
                f"No use case {use_case_id!r} in the registry. An anchor is 'uc-' followed "
                "by exactly 10 lowercase hex characters; a malformed id is reported here "
                "rather than looked up, so this is not a statement that the use case was "
                "deleted."
            ),
        )
    return detail


@router.get(
    "/{use_case_id}/promotion-decisions", response_model=PromotionDecisionLog
)
def get_use_case_promotion_decisions(
    use_case_id: str,
    limit: int = Query(100, ge=1, le=500),
    _=Depends(require_role(Role.VIEWER)),
) -> PromotionDecisionLog:
    """One use case's promotion-policy history, newest first.

    A `begins_with` query on the sort key, not a filtered scan - which is the reason the key
    is `<uc-id>#<iso>#<decision-id>` rather than a bare timestamp.

    Deliberately a 200 with an empty list rather than a 404 when nothing has been recorded.
    "No transition of this use case has been evaluated" is an answer, and `decisions_measured`
    is what separates it from "we could not read the log". A 404 here would make the
    never-evaluated population invisible to anything iterating the portfolio - the same
    reasoning as `get_lifecycle` below.

    A malformed anchor comes back as `decisions_measured: false` with `source: invalid-id`,
    because no lookup was attempted and that is not a statement about whether decisions exist.
    """
    return get_lifecycle_service().read_promotion_decisions(
        use_case_id=use_case_id, limit=limit
    )


@router.get("/{use_case_id}/lifecycle", response_model=UseCaseLifecycleResponse)
def get_lifecycle(
    use_case_id: str, _=Depends(require_role(Role.VIEWER))
) -> UseCaseLifecycleResponse:
    """The governed lifecycle of one use case, with its full stage history.

    Deliberately a 200 with `governed=false` rather than a 404 when no lifecycle record
    exists: "this use case has never been governed" is an answer, and the most important
    one on this surface. A 404 would make the ungoverned population invisible to anything
    iterating the portfolio.
    """
    return get_lifecycle_service().get_lifecycle(use_case_id)


@router.get("/{use_case_id}/readiness", response_model=UseCaseReadinessResponse)
def get_readiness(
    use_case_id: str,
    include_live_signals: bool = Query(
        False,
        description=(
            "See the same parameter on GET /readiness. Off by default; when off, REQ-23 "
            "and REQ-26 report `unmeasurable: not-requested`."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
) -> UseCaseReadinessResponse:
    """Whether this use case meets the requirements for its next stage, and what does not.

    THE ONE THING TO READ OFF THIS RESPONSE FIRST is `unmeasurable_count`. `ready` is true
    only when nothing is unmet AND nothing is unmeasurable, because a gate that clears over
    unknowns is worse than no gate - and in the AI Trust platform this requirement table
    was ported from, nine of its checks could only ever return `True`: four were
    unconditional and four proved the requirement by assuming the stage whose gate they
    guarded. Each requirement here says which AVA signal answered it, or why none can.

    A 200 with `requirements_apply=false` is the answer for a pre-governance stage, a
    terminal stage, Revalidated (which cycles rather than advancing) and an ungoverned use
    case - each with its own reason. It is deliberately NOT an empty requirement list on its
    own, which reads as "all requirements met".

    A 404 means the registry answered and does not list the id. An UNREADABLE registry is a
    200 with `live=false` instead, because "we cannot tell you" and "that does not exist"
    are different answers.
    """
    report = get_gate_service().get_readiness(
        use_case_id, include_live_signals=include_live_signals
    )
    if report is None:
        raise HTTPException(
            status_code=404,
            detail=(
                f"No use case {use_case_id!r} in the registry. An anchor is 'uc-' followed "
                "by exactly 10 lowercase hex characters; a malformed id is reported here "
                "rather than looked up. A use case with a lifecycle record but no registry "
                "entry also lands here - the board publishes that orphan count rather than "
                "dropping it."
            ),
        )
    return report


@router.get("/{use_case_id}/build-posture", response_model=UseCaseBuildPostureResponse)
def get_build_posture(
    use_case_id: str,
    include_live_signals: bool = Query(
        False,
        description=(
            "Pay for the AWS reads behind this surface - the fleet fan-out (~38-66s cold, "
            "two calls per agent), one `iam:ListAttachedRolePolicies`/`ListRolePolicies` "
            "pass per DISTINCT execution role, the account-wide delivery configuration "
            "read, and the TTL-cached kill-switch armability probe. OFF by default, and "
            "nothing here is on any page's arrival path. When off, all three joins report "
            "`not-requested`, which is an UNKNOWN and NOT a measured absence of controls - "
            "so a response read without this flag UNDERSTATES this use case's posture "
            "rather than overstating it."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
) -> UseCaseBuildPostureResponse:
    """The Build-side posture of one use case: execution roles, monitoring, Stop-all reach.

    READ-ONLY throughout. The only IAM calls are LIST and GET; the armability probe is
    `iam:SimulatePrincipalPolicy` against this backend's own identity, never an
    attempt-and-revert, which would momentarily deny a live agent.

    EVERY JOIN HERE HANGS OFF ONE KEY: the `ava:use-case-id` resource tag on each agent.
    So read `agent_coverage` BEFORE any count. When `complete` is false, some agent's tag
    could not be read, that agent might belong to this use case, and every number below is
    a FLOOR. An unreadable tag is a permissions problem and a missing tag is an attribution
    problem; adding them together publishes the first as the second, which is how an IAM
    gap comes to be reported as an ungoverned fleet.

    THE THREE THINGS NOT TO MISREAD, each of which has a field that says so in the response:

      * `role.least_privilege_verdict` IS ASYMMETRIC. `over-granted` is positive evidence -
        a wildcard action really is a least-privilege failure. `no-overgrant-detected` is
        NOT the requirement being met: least privilege is a judgement that each grant is
        the minimum the workload needs, and no AWS read makes it. See
        `least_privilege_claim`, always populated. Policy CONDITIONS are not parsed either,
        so a Date-bounded grant reads here exactly like an unbounded one.

      * `monitoring.datapoints_present` IS TRAFFIC AND GRADES NOTHING. An agent that served
        no requests returns no datapoints while its monitoring is perfectly configured, so
        an empty metric window is not a control failure. Only
        `monitoring.state == 'delivery-absent'` supports "monitoring is not active", and
        that comes from a CONFIGURATION read (a CloudWatch delivery source AND a delivery
        linking it - a source with no delivery emits nowhere). See
        `traffic_is_not_the_control`.

      * `killswitch.state` IS REACH, NOT ENGAGEMENT. "Stop-all" asks whether a mechanism
        exists that can halt this use case; a switch that is currently ARMED means the
        agents are stopped right now, which is an incident response rather than a control
        in steady state. Current engagement is on `agents_currently_armed` and plays no
        part in the state. Before arming anything, read
        `role.roles[].role_exclusive`: an execution role is shared, so arming for one use
        case can contain another's agents on the same role.

    A 404 means the id is not a `uc-` anchor or the registry does not list it. A use case
    with no agents is a 200 with every join in `no-agents` - a MEASURED zero and the right
    answer for something nobody has built yet, which is a different fact from a failed read
    (`agents-unknown`). Both produce an empty `agents` list, and only `state` tells them
    apart.

    SYNC ON PURPOSE - see the module docstring. Every read behind this handler is blocking
    AWS I/O and with the flag on that is tens of seconds, so an `async def` here would
    block the event loop for every other request in the process.
    """
    # THE REGISTRY CHECK COMES FIRST, and it is not redundant with the service's own
    # normalize. The posture service reads the FLEET, not the registry, so it cannot tell
    # an unregistered anchor from a registered one with no agents - both are "no agent
    # carries this tag". Without this, a typo'd-but-well-formed id would return a
    # confident `no-agents` posture for a use case that does not exist.
    detail = get_portfolio_service().get_detail(use_case_id)
    if detail is None:
        raise HTTPException(
            status_code=404,
            detail=(
                f"No use case {use_case_id!r} in the registry. An anchor is 'uc-' followed "
                "by exactly 10 lowercase hex characters; a malformed id is reported here "
                "rather than looked up, so this is not a statement that the use case was "
                "deleted."
            ),
        )
    posture = get_build_posture_service().get_build_posture(
        use_case_id, include_live_signals=include_live_signals
    )
    if posture is None:
        # Only reachable for an id the registry accepted and `normalize_uc_id` rejected,
        # which cannot happen today because the registry's own ids are minted in that
        # shape. Kept rather than asserted: a 404 is the honest answer if the two
        # validators ever disagree, and an `assert` here would be a 500.
        raise HTTPException(
            status_code=404,
            detail=(
                f"{use_case_id!r} is not a registered use case anchor of the form "
                "uc-<10 lowercase hex>, so no build posture was computed for it."
            ),
        )
    return posture


@router.get("/{use_case_id}/evidence", response_model=UseCaseEvidenceResponse)
def get_evidence(
    use_case_id: str,
    include_live_signals: bool = Query(
        False,
        description=(
            "Pay for the five slow AWS reads behind this surface - the fleet fan-out "
            "(~38-66s cold, two calls per agent), the control-action feed that joins to it, "
            "the account posture probe (~15 probes), GuardDuty, and the AWS Artifact "
            "catalog. OFF by default because this panel is opened to read prose, not to "
            "start a minute-long fan-out. When off, the items behind those reads report "
            "`collectable: not-requested`, which is an UNKNOWN and NOT a measured absence "
            "of the artifact - so a package read without this flag UNDERSTATES what has "
            "been collected rather than overstating it. The Plan and tier reads are plain "
            "DynamoDB and always run."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
) -> UseCaseEvidenceResponse:
    """The per-domain evidence package for one use case, each item in one of three states.

    SYNC ON PURPOSE - see the module docstring. Every read behind this handler is blocking
    DynamoDB or AWS I/O, and with `include_live_signals` that is tens of seconds, so an
    `async def` here would block the event loop for every other request in the process.

    THE THREE STATES ARE THE WHOLE POINT, AND THE MIDDLE ONE IS NEW. `collected` means a
    real artifact was read in this process - `observed` says what and from where.
    `collectable` means AVA holds a signal that can produce it and has not: the read was not
    requested, or was DENIED, or found an empty population, or the join between two readable
    signals has not been built. `not-collectable` means AVA holds no signal at all and
    `reason` names what is missing. The platform this was ported from has only
    `'Collected'` / `'Collecting'`, so there "we cannot produce this" and "nobody has done
    this yet" are one string - which makes every platform gap look like somebody's
    unfinished task.

    READ `gap_count` AND `platform_gap_count` AS A PAIR, never summed. `gap_count` is the
    only number here that means somebody has work to do: items EXPECTED at this use case's
    stage that are collectable but not collected. `platform_gap_count` is the items expected
    and not collectable - nobody closes those by working harder. Both exclude anything not
    yet expected at the current stage.

    AN EMPTY PACKAGE IS SOMETIMES CORRECT, and `evidence_expected_at_stage` is how to tell.
    A use case in Ideation, Prototype or Prove Value has attested nothing because nothing is
    yet asked of it, so a false there with a stated reason is the right answer and every gap
    count is zero BY CONSTRUCTION. Rendering that as a gap is a live defect in the platform
    this was ported from, whose detail view computes a stage index against a nine-item list
    and so marks every checklist row not-done for any pre-governance use case.

    `content_sha256` IS A REAL HASH and makes a deliberately weak claim. It is SHA-256 over
    the canonical serialization of the items published, recomputable by any reader, and it
    establishes only that the list was not altered between production and reading - it is
    NOT tamper-evidence, because the digest travels in the same unsigned document as the
    content it covers. The source platform published `crypto.getRandomValues()` under the
    label "Integrity Hash (SHA-256)" and the claim "this document is tamper-evident"; that
    value authenticated nothing at all, and a false assurance inside a compliance artifact
    is worse than a missing one because it is load-bearing in the reader's decision not to
    check.

    A 404 means the registry answered and does not list the id. An UNREADABLE registry is a
    200 with `live=false` instead, because "we cannot tell you" and "that does not exist"
    are different answers.
    """
    package = get_evidence_service().get_evidence(
        use_case_id, include_live_signals=include_live_signals
    )
    if package is None:
        raise HTTPException(
            status_code=404,
            detail=(
                f"No use case {use_case_id!r} in the registry. An anchor is 'uc-' followed "
                "by exactly 10 lowercase hex characters; a malformed id is reported here "
                "rather than looked up, so this is not a statement that the use case was "
                "deleted."
            ),
        )
    return package


# ───────────────────── dated evidence snapshots ─────────────────────
#
# THREE ROUTES, ON THIS EXISTING ROUTER, so no registration is needed anywhere - which
# matters because `src/main.py` has THREE registration sites for a new router and missing
# the third (the second `include_router` under the ROOT_PATH mount) is silent.
#
# WHY THEY EXIST. `GET /{id}/evidence` is computed on demand and was never persisted, so the
# question an auditor actually opens a file to ask - "show me the evidence package as it
# stood on 1 November" - had NO ANSWER. There was no dated artefact to produce, and a cold
# read exceeded 300s in measurement (2026-12-01), so the package was not even interactively
# obtainable at the moment somebody asked for it.
#
# WHAT THEY DO NOT PROVIDE, STATED ONCE HERE AND AGAIN ON EACH HANDLER: a persisted snapshot
# is NOT TAMPER-EVIDENCE. Measured platform-wide 2026-12-01 - zero signing primitives in
# `backend/src` (no KMS Sign, no HMAC, no prev_hash, no chain, no merkle), `content_sha256`
# travelling inside the same UNSIGNED document as the content it covers, and the nine AVA
# audit tables running point-in-time recovery CORRECTED TWICE - this said 0/9, then 1/9 on
# 2026-12-07, and the measured figure is 9/9 in us-east-1 (still 0/9 in us-east-2) as of
# 2026-12-08, by a fresh describe_continuous_backups per table over the nine names
# `audit_evidence_table_names()` returns. PITR PROTECTS FORWARD ONLY: earliest restorable is
# the instant of enablement, so nothing before 2026-12-08 is recoverable on the eight, and a
# recoverable deletion is still an untraceable one because nothing records that it happened -
# and with deletion protection ALSO 9/9 as of 2026-12-08 (this said "still 0/9", which went
# false the same day) - though that stops the whole store vanishing, never the row: DeleteTable
# fails while DeleteItem and UpdateItem are untouched. Encryption did NOT move: no
# SSEDescription at all on any of the nine, i.e. AWS-OWNED rather than merely "no CMK"
# (and Terraform DECLARING recovery enabled for ALL NINE, now in force on all nine but by
# hand rather than by an apply, so the declaration is still not the reason). Persistence buys
# ANSWERABILITY OVER TIME, not integrity. Every
# response carries `integrity_note` as a FIELD VALUE saying exactly that, and the artefact's
# own name is "AVA Use-Case Evidence Snapshot v1 (unattested)" - matching the standard the
# platform already set with 'AVA Audit Event Export v2 (unattested)'.


@router.post(
    "/{use_case_id}/evidence/snapshots",
    response_model=EvidenceSnapshotCaptureResponse,
)
def capture_evidence_snapshot(
    use_case_id: str,
    req: EvidenceSnapshotRequest,
    request: Request,
    x_user_email: Optional[str] = Header(None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
) -> EvidenceSnapshotCaptureResponse:
    """Produce the evidence package NOW and store it with the date. Returns what was written.

    OPERATOR, not VIEWER: this writes a governance artefact, the same level as
    `record_artefact` and `record_tier` on this router. `Role.VIEWER` is 0 and the check is
    `user_role < min_role`, so a mutating endpoint declared at VIEWER authorizes nothing.

    **A PERSISTED SNAPSHOT IS NOT TAMPER-EVIDENCE, AND THIS ROUTE MUST NEVER BE DESCRIBED AS
    IF IT WERE.** It buys ANSWERABILITY OVER TIME - a package that was produced on a date,
    stored, and can be read back with that date - and it buys nothing about integrity. Three
    measured reasons: there are ZERO signing primitives anywhere in this backend; the
    `content_sha256` it stores is real and recomputable but travels inside the same UNSIGNED
    row as the package it covers, so anyone who can edit the package can recompute it; and
    the table underneath has point-in-time recovery DISABLED and no deletion protection, so
    the row can be altered or deleted without trace. `integrity_note` on the response states
    this as a value rather than leaving it in a docstring, and `durable` is published
    SEPARATELY from `live` so "the write reached the store" cannot be read as "the row cannot
    be changed".

    EVERYTHING THAT CARRIES PROVENANCE IS STAMPED BY THE SERVER and refused on the body BY
    NAME: the date, the actor, the snapshot id, the digest, the taxonomy fingerprint, and the
    package itself. A caller-supplied package would be a fabricated dated compliance
    document, which is strictly worse than having none - a false assurance is load-bearing in
    a reader's decision not to verify, where a missing one is merely missing.

    `include_live_signals` IS RECORDED ON THE ROW because it changes what the package MEANS,
    not merely what it cost. With it off, the items behind the five slow/billable reads
    report `not-requested`, which is an UNKNOWN and not a measured absence - so such a
    snapshot UNDERSTATES what had been collected, and comparing it against one taken WITH the
    flag would read a different question as a change in the estate.

    THE ONE REFUSAL: a package that resolved ZERO items is NOT stored, and the response says
    so with `snapshot: null`. That shape is what the engine returns when the registry itself
    was unreadable, and a dated row whose `total_count` and `gap_count` are both 0 would sit
    beside real snapshots and read as an all-clear.

    A 404 means the registry answered and does not list the id. A 400 means the anchor is
    malformed. SYNC ON PURPOSE - blocking DynamoDB plus the whole package build. See the
    module docstring.
    """
    actor = audit_actor(request, x_user_email)
    # OVERRIDE ONLY WITH A REAL IDENTITY, for the reason spelled out on `record_tier`:
    # `audit_actor` falls back to the literal "unknown", which is TRUTHY - so a bare
    # `if actor` overwrote a caller-supplied actor with the placeholder, which is how a store
    # fills up with artefacts captured by "unknown".
    body = (
        req.model_copy(update={"actor": actor})
        if actor and actor != "unknown"
        else req
    )
    try:
        result = get_evidence_service().capture_snapshot(use_case_id, body)
    except ValueError as exc:
        # A malformed anchor that got past the path. Body validation happens at the model
        # boundary (422), so a 400 from this arm is about the use case id and nothing else.
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if result is None:
        raise HTTPException(
            status_code=404,
            detail=(
                f"No use case {use_case_id!r} in the registry, so there is no evidence "
                "package to snapshot. Nothing was written. An anchor is 'uc-' followed by "
                "exactly 10 lowercase hex characters."
            ),
        )
    return result


@router.get(
    "/{use_case_id}/evidence/snapshots",
    response_model=EvidenceSnapshotListResponse,
)
def list_evidence_snapshots(
    use_case_id: str, _=Depends(require_role(Role.VIEWER))
) -> EvidenceSnapshotListResponse:
    """The dated evidence snapshots held for one use case, newest first.

    SUMMARIES, NOT PACKAGES. Each row carries the date, the actor, the counts and the digest;
    the package itself is on `GET /{id}/evidence/snapshots/{snapshot_id}`. A list of twelve
    31-item packages would be hundreds of kilobytes of body for a view whose job is to show
    dates - and the summary type exists so a caller holding one cannot mistake it for the
    artefact.

    READ `earliest_captured_at` BESIDE `snapshot_count`, because the count cannot answer the
    question this store exists for. A store holding twelve snapshots all taken this week
    cannot answer "show me 1 November", and only the earliest date says so.

    `live` IS ABOUT THE READ, NOT THE ROWS. An empty list with `live=true` is a MEASURED
    absence - nobody has captured a snapshot. An empty list with `live=false` is UNKNOWN, and
    rendering it as "no snapshots have been taken" would answer an outage with a fact about
    the use case. `unparseable` is published for the same reason: a row this build cannot read
    is a finding, and it is otherwise indistinguishable from a snapshot nobody took.

    `taxonomy_drifted` PER ROW is how an old snapshot stays comparable-or-not honestly. The
    schema is deliberately tolerant of the 31-item catalog changing - the stored package is
    an opaque document that is never re-validated - so a snapshot produced under an older
    catalog LOADS, and this flag says its counts have a different denominator rather than the
    row silently vanishing.

    NOT TAMPER-EVIDENCE. `integrity_note` carries the standing disclosure as a field value;
    see the section comment above this route for the three measured reasons. A malformed
    anchor is a 200 with `source="invalid-id"`, not a 404: no lookup was attempted, so this
    is not a statement about what exists. SYNC ON PURPOSE - blocking DynamoDB.
    """
    return get_evidence_service().list_snapshots(use_case_id)


@router.get(
    "/{use_case_id}/evidence/snapshots/{snapshot_id}",
    response_model=EvidenceSnapshotResponse,
)
def get_evidence_snapshot(
    use_case_id: str, snapshot_id: str, _=Depends(require_role(Role.VIEWER))
) -> EvidenceSnapshotResponse:
    """ONE dated evidence package, served from the store exactly as it was written.

    THIS IS THE ROUTE THAT ANSWERS THE QUESTION. "Show me the evidence package as it stood on
    1 November" had no answer before this store existed: the package was computed on demand,
    never persisted, and a cold build exceeded 300s. The package returned here is NOT
    recomputed - the counts, the item statuses and the digest are the ones produced that day.

    **AND IT IS NOT TAMPER-EVIDENCE.** This is the response that hands a reader a dated
    compliance document, so it is the response on which an implied integrity claim would do
    the most damage. `content_sha256` on the stored snapshot is a REAL SHA-256 over the
    canonical serialization of the items, recomputable by any reader - and persisting it does
    not change what it establishes. It travels inside the same UNSIGNED row as the content it
    covers, so anyone who can edit the package can recompute it; there is no signing
    primitive anywhere in this backend to seal it with; and the table has neither
    point-in-time recovery nor deletion protection, so the row can be altered or deleted
    without trace. `integrity_note` says all of that as a field value, and the artefact's own
    `artefact_format` carries `(unattested)` inside the name so the limitation survives being
    copied into a filename or a screenshot.

    `taxonomy_drifted` IS NULL, NOT FALSE, WHEN THERE IS NO SNAPSHOT. Null is not "has not
    drifted" - there is nothing to compare.

    A 404 means the store ANSWERED and holds no such snapshot. An unreadable store is a 200
    with `live=false` and `source="unavailable"` instead, because "we cannot tell you" and
    "that does not exist" are different answers - and a 404 on a dated evidence artefact
    reads as the artefact having been deleted, which is the single most alarming wrong answer
    available on this surface. SYNC ON PURPOSE - blocking DynamoDB.
    """
    result = get_evidence_service().get_snapshot(use_case_id, snapshot_id)
    # A 404 ONLY ON A MEASURED ABSENCE. `live` is True only when the store answered, so an
    # unreadable store falls through to the 200 above with its own stated reason. Gating the
    # 404 on `result.live` rather than on `result.snapshot is None` is the whole difference.
    if result.snapshot is None and result.live:
        raise HTTPException(
            status_code=404,
            detail=(
                f"No evidence snapshot {snapshot_id!r} for use case {use_case_id!r}. The "
                "store answered, so this is a MEASURED absence rather than an unreadable "
                "store - list what exists with GET "
                f"{router.prefix}/{use_case_id}/evidence/snapshots."
            ),
        )
    return result


@router.get("/{use_case_id}/artefacts", response_model=UseCaseArtefactsResponse)
def get_artefacts(
    use_case_id: str, _=Depends(require_role(Role.VIEWER))
) -> UseCaseArtefactsResponse:
    """What design-time governance artefacts have been RECORDED for this use case.

    FOUR SIGNALS, ALWAYS, whatever the verdicts - threat model, architecture, dependency map
    and drift baseline, in that order. A filtered list would make "three of four recorded"
    indistinguishable from "three of three", and an empty list reads as "nothing is required
    of this use case" rather than "nothing has been recorded". The three counts partition the
    four: `recorded + absent + unknown == kind_count`.

    EACH VERDICT IS THREE-VALUED AND THE THIRD VALUE IS THE POINT. `recorded` means a current
    record exists. `absent` means the store answered and there is none - a MEASURED absence.
    `unknown` means the store could not be read, or the anchor was malformed. A renderer must
    not draw `unknown` as a failure: it is an outage, not work somebody left undone, and
    collapsing it into `absent` manufactures a control finding out of a DynamoDB error.

    A RECORD IS NOT THE ARTEFACT, and every signal says so in its own words. `claim` is
    exactly what the store supports; `does_not_claim` is exactly what it does not. A signal
    of `recorded` rendered alone reads as "this control is in place"; rendered beside "a named
    person asserted this exists, nobody checked it" it reads as what it is. The platform this
    requirement table was ported from had `passed = True  # Assumed if at this stage` for two
    of these four, and a store that records an assertion and publishes it as a passing
    control arrives at the same place by a longer road.

    `evidence_strength` RANKS THE RECORD AND DOES NOT VALIDATE IT. ASSERTED is a claim with
    no locator, REFERENCED is a locator AVA has not resolved, HELD means the text is in this
    store. See `GET /artefacts/kinds` for the ladder and for the digest's exact claim.

    SUPERSEDED RECORDS ARE PUBLISHED AND ARE NOT COUNTED. `superseded` carries the earlier
    records newest first; the verdict reads the CURRENT record alone, because a use case
    whose threat model was replaced three times is not three times as compliant.

    A 200 WITH EVERY VERDICT `absent` IS THE ANSWER for a use case that has recorded nothing
    - deliberately not a 404, which would make that population invisible to anything
    iterating the portfolio. A malformed anchor comes back as `source="invalid-id"` with no
    lookup attempted, the same shape `GET /{id}/lifecycle` and `GET /{id}/tier` use.

    SYNC ON PURPOSE - blocking DynamoDB. See the module docstring. Nothing behind this
    handler is slow: it is one Query on one partition, cached for 30s. In particular it does
    NOT read `/govern/model-dependencies`, which is ~213 seconds cold and whose MODEL scope
    is the recorded reason REQ-12 is unmeasurable in the first place.
    """
    return get_artefact_service().get_artefacts(use_case_id)


@router.post("/{use_case_id}/artefacts", response_model=UseCaseArtefactsResponse)
def record_artefact(
    use_case_id: str,
    req: ArtefactRecordRequest,
    request: Request,
    x_user_email: Optional[str] = Header(None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
) -> UseCaseArtefactsResponse:
    """Record one governance artefact against this use case. APPEND-ONLY.

    OPERATOR, not VIEWER: this writes an evidence record that four approval-gate
    requirements read. `require_role(Role.VIEWER)` would authenticate the caller and then
    distinguish none of the platform's three roles, which is the defect
    `tests/test_govern_rbac_write_coverage.py` exists for.

    SIX FIELDS ARE DERIVED BY THE SERVER AND REFUSED BY NAME if a body carries them - the id,
    the date, the evidence strength, the content digest, `recorded_by` and `supersedes`. The
    body model declares none of them, forbids extras, and rejects each with a message saying
    why, because pydantic's own "Extra inputs are not permitted" does not and an
    uninterpretable 422 gets worked around rather than fixed. Each one would let a caller
    manufacture the part of the record that carries its authority: the date is the audit
    trail, the strength is what the store claims the record is worth, the digest is an
    integrity claim over bytes, and the id plus `supersedes` are the chain's identity.

    NOTHING IS EDITED AND NOTHING IS DELETED. Recording an artefact of a kind that already
    has one creates a new record that SUPERSEDES the previous one, which stays with its own
    author, date and digest. There is no update route and no delete route, deliberately: a
    retraction path is a way to walk a governance verdict backwards with no audit of why, and
    the correct response to a wrong artefact is to record a right one - the chain then shows
    both and the new record's `notes` can say what was wrong with the old. The consequence is
    stated rather than hidden: an artefact recorded against the WRONG use case cannot be
    retracted, so that use case's verdict stays `recorded`, visibly and attributably.

    `author` AND THE ACTOR ARE DIFFERENT PEOPLE in the normal case and are stored separately.
    Whoever wrote a threat model is routinely not whoever types it into a governance tool, and
    collapsing them fabricates authorship. Attribution uses `audit_actor`, the same helper the
    Operations, lifecycle and tier writes use.

    A 422 means the body was malformed - an unknown kind, a blank title or author, a
    `reference` missing for a pointer kind, `content` missing for `inline-text`, oversized
    inline text, or one of the six derived fields supplied. A 400 means the path's use case id
    is not an anchor. Neither is a statement about whether the use case exists.

    SYNC ON PURPOSE - blocking DynamoDB. See the module docstring.
    """
    actor = audit_actor(request, x_user_email)
    # OVERRIDE ONLY WITH A REAL IDENTITY, for the reason spelled out on `transition` and
    # `record_tier` above: `audit_actor` falls back to the literal "unknown" when there is no
    # verified principal and no x-user-email header, and "unknown" is TRUTHY - so `if actor`
    # overwrote a caller-supplied actor with the placeholder, which is how a store fills up
    # with records authored by "unknown".
    body = (
        req.model_copy(update={"actor": actor})
        if actor and actor != "unknown"
        else req
    )
    try:
        return get_artefact_service().record_artefact(use_case_id, body)
    except ValueError as exc:
        # A malformed anchor that got past the path. Kind, reference and content validation
        # happens at the model boundary (422) rather than here, so a 400 from this arm is
        # about the use case id and nothing else.
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/{use_case_id}/control-posture", response_model=ControlPosture)
def get_control_posture(
    use_case_id: str,
    _=Depends(require_role(Role.VIEWER)),
) -> ControlPosture:
    """Whether the controls this use case's RECORDED tier requires are actually in place.

    THE OTHER HALF OF `GET /{id}/tier`. That route answers "what does this tier require";
    this one answers "is it there". Nothing in the platform asked the second question until
    2026-11-25.

    READ THE TWO BLOCKS SEPARATELY AND NEVER SUM THEM. `cumulative` (POLICIES and TESTING)
    and `replace` (APPROVER, OVERSIGHT, REVALIDATION) are different arithmetics: a Tier 4 use
    case owes SIXTEEN separate accumulated items and exactly ONE approver, one oversight
    model and one cadence. There is deliberately no combined percentage on this response,
    because any single number has to pick a denominator and none is defensible - the platform
    this methodology came from summed them anyway and published a `securityPct` that reached
    **300%**.

    EVERY PERCENTAGE IS OVER THE OBSERVED SUBSET AND MUST BE READ WITH `coverage_pct`. A
    control AVA cannot observe is excluded from both the numerator and the denominator, the
    same way `readiness_pct` excludes unmeasurable requirements - folding unknowns into a
    denominator reports a platform gap as a control failure. The consequence is that
    `pct_of_observed` reads **100.0** on a Tier 4 use case off a denominator of ONE out of
    sixteen, which is honest and useless alone. `coverage_pct` is the companion and is not
    optional: "every control we can see is in place, and we can see 6% of them" is the
    answer.

    MOST OF THE SET IS NOT OBSERVABLE TODAY AND THAT IS THE FINDING, not a footnote. Three
    of the nineteen obligations have a signal behind them - the revalidation cadence, the
    approver's seniority against the tier's floor, and whether an approval was recorded at
    all. The rest carry a reason AND, where one exists, what would make them observable, so
    each gap is something an operator can price rather than a blank. Five are marked as
    having no AWS answer at all, because they are organisational.

    `applies=false` with NULL blocks whenever no tier is recorded or the tier store could
    not be read - never an empty block, which would read as "this tier requires no
    controls". That is false for every tier: Tier 1 already owes a read-only allow-list and
    evaluations with thresholds. The control set is NEVER defaulted to Tier 1's for an
    untiered use case, which would hand it a posture it is not entitled to.

    SYNC ON PURPOSE - see the module docstring. The tier read is blocking DynamoDB.
    """
    return get_control_posture_service().get_posture(use_case_id)


@router.post("/{use_case_id}/transition", response_model=UseCaseLifecycleResponse)
def transition(
    use_case_id: str,
    req: LifecycleTransitionRequest,
    request: Request,
    x_user_email: Optional[str] = Header(None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
) -> UseCaseLifecycleResponse:
    """Move a use case to a new stage.

    OPERATOR, not VIEWER: this is the one write on this surface and it appends an audit
    line. The actor is taken from the authenticated request and OVERRIDES whatever the body
    carried - a client-supplied actor on an audited transition is a client-supplied audit
    trail. `audit_actor` is the same helper the Operations writes use, so a use-case
    transition is attributed the same way an incident is.
    """
    actor = audit_actor(request, x_user_email)
    # OVERRIDE ONLY WITH A REAL IDENTITY. `audit_actor` falls back to the literal
    # "unknown" when there is no verified principal and no x-user-email header, and
    # "unknown" is TRUTHY - so `if actor` overwrote a caller-supplied actor with it. Driving
    # the UI produced a history entry reading "by unknown" on the first transition ever
    # recorded, which is precisely the attribution defect the x-user-email header was added
    # to fix elsewhere in this module ("a table full of incidents authored by 'unknown'").
    #
    # A governance transition with no attributable actor is still recorded - refusing it
    # would be worse - but the body's actor is preferred over the placeholder, and the
    # placeholder only wins when the body has nothing either.
    body = (
        req.model_copy(update={"actor": actor})
        if actor and actor != "unknown"
        else req
    )
    try:
        return get_lifecycle_service().transition(use_case_id, body)
    except LifecycleConflictError as exc:
        # 409, not 400. The move may be perfectly legal from the stage it is actually in.
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except LifecycleStoreUnavailableError as exc:
        # 503, not 400. Nothing about the request is wrong; the same payload would have
        # been accepted a second earlier.
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except PromotionNotReadyError as exc:
        # 422, AND IT MUST COME BEFORE THE GENERIC `ValueError` BELOW. This subclasses
        # ValueError, so without its own clause it would fall through to the 400 that means
        # "a missing reason or a malformed anchor" - conflating a readiness REFUSAL with a
        # malformed REQUEST. The payload here is perfectly well formed; it is the governed
        # state that does not satisfy the policy, which is what 422 means.
        #
        # NOT 409: that is already "the stage moved underneath you", and telling someone to
        # reload a board will not help when the board is right and the use case is unready.
        # NOT 400: it sends them to check their payload.
        # NOT 403: nothing about their identity is the problem.
        #
        # THE BINDING REQUIREMENTS TRAVEL IN THE BODY, not just in the message. A refusal that
        # cannot name what to satisfy is one an operator can only obey, never discharge - so
        # the surface gets structured data, and `str(exc)` stays readable for anything that
        # only shows a message.
        decision = getattr(exc, "decision", None)
        blocking = [
            {
                "requirement_id": r.requirement_id,
                "name": r.requirement_name,
                "verdict_class": r.verdict_class,
                "disposition": r.disposition.value,
                "reason": r.reason,
            }
            for r in (getattr(decision, "requirements", None) or [])
            if r.disposition is not Disposition.ALLOW
        ]
        raise HTTPException(
            status_code=422,
            detail={
                "message": str(exc),
                "refused_by": "promotion-readiness-policy",
                "to_stage": getattr(getattr(decision, "to_stage", None), "value", None),
                "matched_by": getattr(decision, "matched_by", None),
                "blocking_requirements": blocking,
                # So a reader can tell a refusal driven by a FAILED READ from one driven by a
                # failed control - the distinction that decides whether to fix the use case
                # or fix the platform.
                "allowed_on_unreadable_signal": getattr(
                    decision, "allowed_on_unreadable_signal", None
                ),
                "requirements_not_evaluated": getattr(
                    decision, "requirements_not_evaluated", None
                ),
            },
        ) from exc
    except LifecycleTransitionError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ValueError as exc:
        # A missing required reason, or a malformed anchor that got past the path.
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/{use_case_id}/tier", response_model=UseCaseTierResponse)
def get_tier(
    use_case_id: str, _=Depends(require_role(Role.VIEWER))
) -> UseCaseTierResponse:
    """This use case's risk tier: what was signed, what the methodology computes, the delta.

    THE TWO TIERS ARE SEPARATE FIELDS AND THAT IS THE POINT OF THIS RESPONSE.
    `recorded_tier` is what a named person signed on a date; `computed_tier` is arithmetic
    over the record's own ten scores under TODAY's rules and a factor set the operator has
    not confirmed. `approved` says which you are looking at. They disagree when nobody has
    signed - which is every use case on this estate today - and they can disagree after a
    signature if the factor set has since been recalibrated, which `delta
    .factor_set_changed_since_signing` reports rather than papering over.

    A 200 with `approved=false` and `computed.tier=null` is the answer for a use case that
    has never been tiered. Deliberately NOT a 404, and deliberately not Tier 1: "never
    assessed" is an answer, and the most important one on this surface, while a 404 would
    make the un-tiered population invisible to anything iterating the portfolio. An
    UNREADABLE store is a 200 with `live=false` instead, because "we cannot tell you" and
    "that has not been tiered" are different answers.

    A malformed anchor comes back as `source="invalid-id"` with no lookup attempted, rather
    than as a 404 - the same shape `GET /{id}/lifecycle` uses.

    SYNC ON PURPOSE - blocking DynamoDB. See the module docstring.
    """
    return get_tiering_service().get_tier(use_case_id)


@router.post("/{use_case_id}/tier", response_model=UseCaseTierResponse)
def record_tier(
    use_case_id: str,
    req: TierAssignmentRequest,
    request: Request,
    x_user_email: Optional[str] = Header(None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
) -> UseCaseTierResponse:
    """Record a tier assignment: the ten factor scores, the approver, an optional rationale.

    OPERATOR, not VIEWER: this writes an evidence artifact. The operator's evidence taxonomy
    requires, for the Risk domain, "a tier record with its ten factor scores, approver and
    date", so the stored record carries all ten factor ids (null for an unscored one), the
    derived tier, the approver and the date - and is read back rather than recomputed.

    THE SERVER DERIVES THE TIER AND STAMPS THE DATE. A client-supplied tier is NOT accepted
    and is refused by NAME: the body model declares no tier field, forbids extras, and
    explicitly rejects `tier` / `risk_tier` / `tier_label` / `computed_tier` /
    `recorded_tier` with a message saying why. A caller who could name the tier would be
    naming the approver, the control set and the revalidation cadence with it, since all
    three follow from the tier.

    A PARTIAL SCORING IS RECORDED, NOT REFUSED, and marked provisional with the missing
    factors named. Refusing would push an assessor towards filling the gaps with a plausible
    number - and because the rule is a max, a provisional tier is a FLOOR: scoring what is
    missing can only raise it.

    Attribution uses `audit_actor`, the same helper the Operations and lifecycle writes use,
    so a tier assignment is attributed the same way an incident is. Note that `approver` and
    the actor are different people in the normal case and are stored separately: whoever
    signs a Tier 4 off is routinely not whoever types it in.

    SYNC ON PURPOSE - blocking DynamoDB. See the module docstring.
    """
    actor = audit_actor(request, x_user_email)
    # OVERRIDE ONLY WITH A REAL IDENTITY, for the reason spelled out on `transition` above:
    # `audit_actor` falls back to the literal "unknown" when there is no verified principal
    # and no x-user-email header, and "unknown" is TRUTHY - so `if actor` overwrote a
    # caller-supplied actor with the placeholder, which is how a store fills up with records
    # authored by "unknown".
    body = (
        req.model_copy(update={"actor": actor})
        if actor and actor != "unknown"
        else req
    )
    try:
        return get_tiering_service().record_tier(use_case_id, body)
    except ValueError as exc:
        # A malformed anchor that got past the path. Score and factor-id validation happens
        # at the model boundary (422) rather than here, so a 400 from this arm is about the
        # use case id and nothing else.
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/{use_case_id}/tier/proposal", response_model=UseCaseTierProposal)
def propose_tier(
    use_case_id: str,
    req: TierProposalRequest,
    request: Request,
    x_user_email: Optional[str] = Header(None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
) -> UseCaseTierProposal:
    """Propose a tier: the ten factor scores and a rationale. NO APPROVER - see the model.

    WHY THIS ROUTE EXISTS. Until 2026-12-01 the ten factors could only be scored in the
    Govern tier panel, which is reachable only AFTER a use case is promoted into the
    registry. The Plan workflow's Score step - the one place somebody actually sits down and
    assesses a use case - offered 6 dimensions and 26 sub-criteria with a `risk_governance`
    group that is a PRIORITISATION input, and no tiering at all. So the assessment that
    selects the control set happened late, by a different person, or not at all: measured on
    this estate, NO use case carries a tier record.

    THE SEPARATION HERE IS IN THE TYPE, NOT IN THE ROLE, and saying so precisely matters.
    This route is `Role.OPERATOR`, the same as `record_tier`: AVA's RBAC has exactly three
    levels (VIEWER / OPERATOR / ADMIN), so there is no lesser write role to put a proposer
    at. A first draft of this docstring claimed "CONTRIBUTOR, not OPERATOR" - a role that
    does not exist - which would have described a segregation of duties the code does not
    enforce.

    What IS enforced is the artefact: a proposal carries the scores and the date and cannot
    carry an approver (the body model refuses one by name), so scoring the ten factors can
    never by itself produce evidence of an approval. Signing is a separate call to
    `POST /{use_case_id}/tier`, which demands a non-blank approver. An operator can make
    both calls; what they cannot do is make the first one and have it count as the second,
    and REQ-07 is what notices the difference.

    So the duty separation this supports is PROCEDURAL - the methodology's per-tier approver
    ladder, where Tier 4 reads "Committee, CRO signs off" - and the control is that an
    unsigned tier is visibly unsigned on the gate, not that the API refuses the signer.

    THE SERVER DERIVES THE TIER AND STAMPS THE DATE, identically to `record_tier` and via
    the same `compute_tier`, so a proposal and the record it becomes cannot disagree about
    what the scores mean. A body carrying `tier` - or `approver` - is refused by name.

    REQ-07 IS NOT SATISFIED BY A PROPOSAL. It reports `unmeasurable:tier-unsigned`, which is
    a distinct verdict class with its own promotion disposition. A proposal that counted as
    an assignment would reintroduce exactly the defect REQ-07 was rewired to fix.

    SYNC ON PURPOSE - blocking DynamoDB. See the module docstring.
    """
    actor = audit_actor(request, x_user_email)
    # Same real-identity-only override as `record_tier`: "unknown" is truthy, so a bare
    # `if actor` would overwrite a usable dev-auth actor with the placeholder.
    body = (
        req.model_copy(update={"actor": actor})
        if actor and actor != "unknown"
        else req
    )
    try:
        return get_tiering_service().propose_tier(use_case_id, body)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post(
    "/{use_case_id}/security-requirements",
    response_model=SecurityRequirementsAttestation,
)
def record_security_requirements(
    use_case_id: str,
    req: SecurityRequirementsAttestationRequest,
    request: Request,
    x_user_email: Optional[str] = Header(None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
) -> SecurityRequirementsAttestation:
    """Record that a named person identified this use case's per-tier security requirements.

    THIS CLOSES REQ-09, the last of the three gate requirements the port called unwireable -
    and it was unwireable as a WIRE rather than in principle. `effective_controls(tier)` has
    always enumerated what a tier demands; grading that would have passed every use case of
    a tier identically, which is an ungraded control turned into a permanent pass. What was
    missing was an ARTEFACT, and this route writes it.

    OPERATOR, and the separation that matters is in the TYPE rather than the role, exactly
    as for the tier proposal: `identified_by` is required and refused blank (including
    whitespace-only), and it is stored SEPARATELY from the authenticated actor - whoever
    signs off a Tier 4 control set is routinely not whoever types it in.

    THE SERVER SUPPLIES THE TIER, THE CONTROL SET AND THE DATE. A body naming any of them is
    refused by `extra="forbid"`. The reason is sharper than for a tier: a caller who could
    name the control set could attest to requirements that are not the ones their tier
    demands - an attestation to the wrong thing that reads exactly like a correct one.

    REFUSED WITH 400 WHEN THERE IS NO TIER. "Identified per risk tier" has no referent
    without a tier, so an attestation recorded against none would be evidence of nothing.
    Record a tier first; REQ-07 is the requirement that asks for it.

    A PARTIAL CONFIRMATION IS ACCEPTED, not refused. `controls_confirmed` may name a subset,
    and the gate reports the coverage. Refusing a partial would push an assessor to claim
    completeness they do not have, which is the trade the tiering model makes for the same
    reason.

    SYNC ON PURPOSE - blocking DynamoDB. See the module docstring.
    """
    actor = audit_actor(request, x_user_email)
    # Real-identity-only override, as on every other write here: `audit_actor` falls back to
    # the literal "unknown", which is TRUTHY, so a bare `if actor` would overwrite a usable
    # dev-auth actor with the placeholder.
    body = (
        req.model_copy(update={"actor": actor})
        if actor and actor != "unknown"
        else req
    )
    try:
        return get_tiering_service().record_security_requirements(use_case_id, body)
    except ValueError as exc:
        # Covers both a malformed anchor and the no-tier refusal. Score and field validation
        # happens at the model boundary (422), so a 400 here is about the use case's state.
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get(
    "/{use_case_id}/security-requirements",
    response_model=Optional[SecurityRequirementsAttestation],
)
def get_security_requirements(
    use_case_id: str,
    _=Depends(require_role(Role.VIEWER)),
) -> Optional[SecurityRequirementsAttestation]:
    """One use case's security-requirements attestation, or null.

    NULL IS AMBIGUOUS and the caller must treat it as such: it covers both "nobody has
    identified them" and "the store did not answer". REQ-09 distinguishes those two by
    checking the snapshot's `live`, which is why the gate reads the snapshot rather than
    this route.

    A RETURNED ATTESTATION IS NOT NECESSARILY CURRENT. It carries
    `tier_at_identification` and `control_set_fingerprint`; compare them against the use
    case's tier today and the tier's control set today. `is_current_for` does exactly that,
    and it is a method rather than a stored flag because a flag written before a methodology
    revision cannot know the revision happened.

    SYNC ON PURPOSE - blocking DynamoDB. See the module docstring.
    """
    return get_tiering_service().get_security_requirements(use_case_id)


@router.get("/{use_case_id}/tier/proposal", response_model=Optional[UseCaseTierProposal])
def get_tier_proposal(
    use_case_id: str,
    _=Depends(require_role(Role.VIEWER)),
) -> Optional[UseCaseTierProposal]:
    """One use case's unsigned proposal, or null.

    NULL IS AMBIGUOUS AND THE CALLER MUST TREAT IT AS SUCH: it means "no proposal in the
    snapshot this read saw", which covers both "nobody proposed one" and "the store did not
    answer". The tier panel uses this to PRE-FILL the ten factors so an approver signs the
    scores somebody else assessed rather than re-assessing from scratch - and a null simply
    means there is nothing to pre-fill, which is safe in both cases.

    Deliberately NOT folded into `GET /{id}/tier`: that response is about the signed record
    and its delta against a recompute, and adding an unsigned artefact to it is how a
    proposal ends up rendered as an approval.
    """
    return get_tiering_service().get_proposal(use_case_id)


# ─────────────────── approval conditions and approval attribution ───────────────────
#
# THE FOUR ROUTES BELOW CLOSE THE SIGNAL HALF OF FOUR GATE REQUIREMENTS, and the blockers
# they close are quoted verbatim from `models/govern_use_case_gates.py` in the two modules
# that back them (`models/govern_use_case_conditions.py` and
# `models/govern_use_case_approvals.py`). Read those docstrings before changing a response
# shape here: in both cases the SHAPE is the honesty mechanism, not the prose.
#
# The gate table itself is NOT edited by this work. These routes and their services make the
# signals available; wiring `_EVALUATORS` is a separate change, which is why every response
# here carries its own `live` / `source` / `note` rather than a verdict.


@router.get("/{use_case_id}/conditions", response_model=UseCaseConditionsResponse)
def get_conditions(
    use_case_id: str, _=Depends(require_role(Role.VIEWER))
) -> UseCaseConditionsResponse:
    """This use case's approval conditions, and whether they are all verified.

    TWO QUESTIONS, TWO FIELDS, and conflating them is the defect this exists to prevent.
    `documented` answers "are conditions documented"; `all_verified` answers "are they all
    verified". They are both `Optional[bool]` and they disagree in the case that matters:

        total == 0, live    ->  documented = FALSE, all_verified = NULL

    A use case with no recorded conditions has NOT satisfied "all conditions verified" -
    there is nothing for the claim to range over. The platform this methodology came from
    shipped `all(c['status'] == 'Active' for c in conditions) if conditions else True`, so a
    use case with nothing recorded PASSED, and `UseCaseConditionsResponse` now refuses to be
    constructed in that state at all.

    A 200 with `total=0` and `live=true` is a MEASURED ABSENCE and is the answer for most
    use cases today. Deliberately not a 404: "no conditions recorded" is an answer, and the
    most important one on this surface, while a 404 would make the population with no
    conditions invisible to anything iterating the portfolio.

    An UNREADABLE store is a 200 with `live=false` and BOTH verdicts null, because "we
    cannot tell you" and "there are none" are different answers. A malformed anchor comes
    back as `source="invalid-id"` with no lookup attempted - the same shape
    `GET /{id}/lifecycle` and `GET /{id}/tier` use.

    SYNC ON PURPOSE - blocking DynamoDB. See the module docstring.
    """
    return get_conditions_service().get_conditions(use_case_id)


@router.post("/{use_case_id}/conditions", response_model=ApprovalCondition, status_code=201)
def add_condition(
    use_case_id: str,
    req: ConditionCreate,
    request: Request,
    x_user_email: Optional[str] = Header(None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
) -> ApprovalCondition:
    """Record an approval condition against this use case. OPERATOR.

    OPERATOR, not VIEWER: this writes a governance artefact, and
    `tests/test_govern_rbac_write_coverage.py` is an accounting identity over every write in
    the tree - a mutating write gated at VIEWER fails it, and the debt set has a shrink-only
    cardinality pin, so a new one cannot be excused by listing it. The same level the
    lifecycle transition and the tier assignment carry, for the same reason: it is an
    operator act that is recorded, not a decision that needs an approver.

    THE SERVER STAMPS THE AUTHOR AND THE TIME. `ConditionCreate` declares no `set_by` and no
    `set_at` at all, so there is nothing for a caller to supply; `audit_actor` is the same
    helper the Operations writes, the transition and the tier assignment use, so a condition
    is attributed the same way an incident is. A client-supplied author on a governance
    record is a client-supplied audit trail.

    A NEW CONDITION IS ALWAYS UNVERIFIED, and that is not configurable. There is no
    `state` field on the create payload: a condition that could be born verified would let
    one call both impose an obligation and discharge it, which is the whole control
    collapsed into a checkbox. Verification is a second call by a second actor.

    422 on a condition shorter than the substance floor, 400 on a malformed anchor. The
    floor exists for the reason `ModelChangeRequest`'s does - "a change with no readable
    reason is an audit row nobody can use later" - and a condition is the sharper case,
    because somebody has to discharge it later.

    SYNC ON PURPOSE - blocking DynamoDB. See the module docstring.
    """
    actor = audit_actor(request, x_user_email)
    try:
        # `audit_actor` is passed STRAIGHT THROUGH, placeholder and all, and that differs
        # from `transition` / `record_tier` deliberately. Those two prefer a body-supplied
        # actor over the literal "unknown" because their payloads HAVE an `actor` field;
        # `ConditionCreate` has none, so there is no second candidate to prefer and
        # "unknown" is the honest record of an unattributable write. Refusing the write
        # instead would lose the condition, which is worse than recording whoever wrote it
        # as unknown.
        return get_conditions_service().add_condition(use_case_id, req, actor)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post(
    "/{use_case_id}/conditions/{condition_id}/verify", response_model=ApprovalCondition
)
def verify_condition(
    use_case_id: str,
    condition_id: str,
    req: ConditionVerifyRequest,
    request: Request,
    x_user_email: Optional[str] = Header(None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
) -> ApprovalCondition:
    """Record that an approval condition has been verified as discharged. OPERATOR.

    FOUR REFUSALS, FOUR STATUS CODES, on purpose - the same discipline the transition route
    applies, and for the same reason: collapsing them sends the operator to fix the wrong
    thing.

    * 400 - the path's use case id is not an anchor.
    * 404 - no such condition under this use case. Either it never existed, or it belongs
            to a different use case, or someone removed it.
    * 409 - already verified. The FIRST verifier and instant are kept; a second
            verification would overwrite the only evidence that anybody independent checked
            the obligation. If the first was wrong, that is a finding to record, not an
            overwrite.
    * 503 - the conditions store could not be read, so the verification was refused rather
            than applied. Nothing about the request is wrong; the same payload would have
            been accepted a second earlier.

    THE ORDER OF THE CHECKS IS LOAD-BEARING AND IS ENFORCED IN THE SERVICE. The store check
    runs BEFORE the lookup, because an unreadable store yields an empty map and would
    otherwise surface as 404 - telling an operator their condition had been deleted when the
    truth is that nobody can see it.

    SYNC ON PURPOSE - blocking DynamoDB. See the module docstring.
    """
    actor = audit_actor(request, x_user_email)
    try:
        return get_conditions_service().verify_condition(
            use_case_id, condition_id, req, actor
        )
    except ConditionsStoreUnavailableError as exc:
        # 503, not 400 and not 404. See the docstring: nothing about the request is wrong.
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ConditionNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ConditionAlreadyVerifiedError as exc:
        # 409, not 400. The request is well-formed and may even be a duplicate submit; what
        # is wrong is that the state has already moved.
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/{use_case_id}/approvals", response_model=UseCaseApprovalsResponse)
def get_use_case_approvals(
    use_case_id: str, _=Depends(require_role(Role.VIEWER))
) -> UseCaseApprovalsResponse:
    """Approval decisions attributed to this use case, with the floors beside them.

    READ `decision_recorded` AND NOTHING ELSE AS THE VERDICT, and read it with the three
    figures published next to it. Each of those is a reason a bare count would be wrong:

    * `decided_auto` - audit-only AUTO-approvals written at creation by the registry or
      deploy path. Those rows carry `status="approved"` and a synthetic decision entry, and
      one of their own stored comments reads "AUTO-APPROVED WITHOUT CONSULTING THE APPROVAL
      POLICY ENGINE". They are counted separately and can NEVER satisfy
      `decision_recorded`, which the response model enforces.
    * `unattributed_decided` - STORE-WIDE recorded decisions carrying no use-case
      attribution at all. The attribute is sparse, so any of them could be about this use
      case, which makes a zero here a FLOOR rather than a measurement.
    * `truncated` - the Scan did not reach the end of the table, so every count is a floor
      and `decision_recorded` is forced to null.

    `decided_review_bodies` is what keeps REQ-17 and REQ-20 from being the same question.
    The gate table puts "MRM committee review completed" on the Reviewed gate (approver
    "MRM Committee") and "Approval decision recorded" on the Approved gate (approver "AI
    Governance Committee"); a signal that could only say "some decision exists" would answer
    both identically, which the gate table itself names as a defect one row earlier. Only
    bodies on RECORDED decisions appear - an auto-approval names no body that decided
    anything.

    A 200 with `total=0` and `live=true` is a measured absence. `live=false` means the
    approval store could not be read or is not configured, and then BOTH `decision_recorded`
    and every count are unknown rather than zero.

    SYNC ON PURPOSE - blocking DynamoDB Scan. See the module docstring.
    """
    return get_approval_scope_service().get_approvals(use_case_id)
