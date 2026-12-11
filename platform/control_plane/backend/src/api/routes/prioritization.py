"""Use Case Prioritization CRUD API routes."""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from sqlalchemy.orm import Session

from core.rbac import audit_actor, require_role, Role

from core import aws_clients, region_config
from core.config import settings
from core.database import get_db
from core.use_case_declarations import DeclarationVocabulary, declaration_vocabulary
from models.prioritization import (
    DIMENSION_WEIGHTS_DEFAULT,
    DimensionWeights,
    SUB_WEIGHTS,
    UseCase,
    UseCaseCreate,
    UseCaseStatus,
    UseCaseUpdate,
)
from models.use_case_lifecycle_join import UseCaseLifecycleJoinResponse
from services.prioritization_service import (
    CatalogAlreadyPromotedError,
    PrioritizationService,
)
from services.score_preseed import score_preseed
from services.transformation_value_model_service import (
    CatalogService,
    NotFound,
    pick_primary_domain,
)

# ROUTE IMPORTING A ROUTE, deliberately and in one direction only. This borrows the lifecycle
# store's single resolver rather than rebuilding it, so the table name, the region override
# and the `process_cached` memo (which is what prevents a singleton pinning an expired boto3
# session) cannot drift between the two call sites. Verified non-cyclic: the portfolio route
# imports no routes at all, so nothing points back here.
from api.routes.govern_use_case_portfolio import get_lifecycle_service

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/prioritization", tags=["prioritization"])

_catalog = CatalogService()


def get_service() -> PrioritizationService:
    def _build() -> PrioritizationService:
        return PrioritizationService(
            table_name=settings.PRIORITIZATION_TABLE_NAME,
            # table_region("PRIORITIZATION"), not settings.AWS_REGION. With no override set
            # the two resolve to the identical string (table_region falls through to
            # `(settings.AWS_REGION or "us-east-1").strip()`), so this is a no-op for every
            # shipped configuration - what it changes is that PRIORITIZATION_TABLE_REGION and
            # CONTROL_PLANE_TABLE_REGION now reach this table at all. Reading AWS_REGION raw
            # meant a relocation knob silently did nothing on this path. These two tables are
            # fixed here because they anchor use-case scope; they are NOT the last raw sites
            # in the backend - 20 `region=settings.AWS_REGION` constructions alongside a
            # `*_TABLE_NAME` remain (maturity, knowledge, service_approval, applications, and
            # four Govern routes that each build their own GovernAuditService). See the
            # coverage note in core/region_config.table_region().
            #
            # Silently is literal. A Scan against the wrong region does raise
            # ResourceNotFoundException, but PrioritizationService.list() catches that exact
            # code and returns [] behind a logger.warning (prioritization_service.py, list()
            # and get()), so a misrouted read surfaces as "no use cases" in a 200 response,
            # not as a failure. This table holds the use-case scope anchor, so an empty answer
            # here unattributes every dashboard downstream of it.
            #
            # "PRIORITIZATION" is not a new key: govern_data_source_probes.py already registers
            # this table with table_key="PRIORITIZATION" and resolves it through
            # table_region(). So the data-source probe has been reading the override all along
            # while this route ignored it - the status page could report the table healthy in
            # its new region while these endpoints scanned the old one and found nothing.
            region=region_config.table_region("PRIORITIZATION"),
            # SO A NEWLY CREATED USE CASE ENTERS THE LIFECYCLE AT IDEATION. Without this,
            # `create` writes no lifecycle record, the portfolio reports `stage=None`, and
            # the innovation funnel - the only surface showing the pre-governance stages -
            # drops the row. Measured 2026-11-30: nothing could ENTER that funnel by any
            # route, because `new_lifecycle()` was reachable only from the transition
            # endpoint, whose UI callers are both Govern detail surfaces.
            #
            # REUSED, NOT RECONSTRUCTED. `get_lifecycle_service()` resolves the table name and
            # region and memoises through `aws_clients.process_cached`, which is what stops a
            # long-lived singleton pinning an expired boto3 session - the ExpiredToken defect
            # fixed on the evidence route. Building a second one here would duplicate the
            # table/region resolution AND opt out of that fix.
            #
            # THIS IS THE ONLY CONSTRUCTION SITE for PrioritizationService (verified by grep),
            # and both UI creation paths - the Plan drawer and EntityDetail's catalog preseed -
            # go through POST /prioritization, so wiring it here covers every real caller.
            lifecycle_service=get_lifecycle_service(),
            # SO `GET /prioritization/lifecycle-join` CAN SAY WHETHER A BUSINESS CASE IS
            # ATTACHED. Read by that one endpoint and by nothing else - no CRUD path touches
            # it - so this is additive to every existing caller.
            #
            # OPTIONAL AND TOLERATED AS None, on the same terms the Govern portfolio route
            # applies to its own joins. `BusinessCaseService.__init__` builds a boto3
            # resource and a Table handle eagerly, so a construction failure here would
            # otherwise 500 the whole prioritization router - including the create and list
            # paths, which do not use it at all. A None reports the business-case store as
            # `not-wired` and every REQ-05 verdict as UNKNOWN, which is the honest answer to
            # "is a business case attached" when nothing can read the store.
            #
            # Imported inside the builder rather than at module scope: this route already
            # imports one route module (`govern_use_case_portfolio`, for the lifecycle
            # resolver) and a second import-time edge between routers is how an import cycle
            # arrives later. `business_cases.get_service` is reused rather than a second
            # BusinessCaseService constructed, so there is ONE decision about which table
            # and which region holds business cases - a second construction could come to
            # disagree, and a wrong-region read of that table returns an EMPTY list behind a
            # logger.warning, which would publish every use case as having no business case.
            business_case_service=_business_case_service(),
        )

    return aws_clients.process_cached("prioritization:get_service", _build)


def _business_case_service():
    """The business-case store, or None if it cannot be constructed.

    A deliberately broad except: any construction failure is the same degrade, and the
    alternative is a read-only join taking out this router's write path.
    """
    try:
        from api.routes.business_cases import get_service as _svc

        return _svc()
    except Exception:  # noqa: BLE001 - degrade the join, never fail the router
        logger.warning(
            "business-case service could not be constructed for the lifecycle join; the "
            "join will report the business-case store as not-wired",
            exc_info=True,
        )
        return None


def _resolve_catalog_context(db: Session, use_case_id: str) -> dict:
    """Resolve a catalog use case's related evidence for Score_Preseed.

    Returns the context dict expected by ``score_preseed``: related solutions,
    value levers, KPIs, data assets (with edge readiness), technology components,
    and the business domain reached via the use case's FIRST solution by id - and,
    within that solution, its **primary** domain (see ``pick_primary_domain``).

    **"PRIMARY" WAS FALSE WHEN THIS SAID IT (corrected 2026-12-01) AND IS NOW HALF TRUE
    (2026-12-07). Read the halves separately, because conflating them is how this went
    wrong in the first place.**

    * THE DOMAIN PICK NOW HONOURS ``is_primary``. The junction column is carried through
      ``_resolve_relationships`` and consulted by ``pick_primary_domain``, with explicit arms for
      no-primary and multiple-primary. Over the committed seed every solution has exactly
      one primary domain, so this is authored rather than arbitrary for the whole live
      population.
    * THE SOLUTION PICK IS STILL ``solutions[0]`` AND STILL ARBITRARY, because
      ``catalog_solution_use_case`` has no ``is_primary`` column to honour. For the 58
      single-solution use cases that is moot; for the 10 multi-solution ones the answer
      narrows from 2-5 reachable domains to 2-3 and the rest is still a draw.

    The original claim was not merely unhonoured, it was **unhonourable** with the old
    payload - ``_resolve_relationships`` built each item as ``{id, name, type}`` and dropped
    the column. That is the half that is fixed.

    WHY THIS MATTERED RATHER THAN BEING A DOC NIT. The domain reached here decides
    `data_infrastructure` and `process_maturity` in `score_preseed`, via that domain's
    readiness bands. Measured 2026-12-01: this use case's catalog entity links to 2 solutions
    reaching 5 domains, and the same seed entity resolved to THREE different domain picks
    across three catalog databases - which is how the registry came to hold one catalog use
    case TWICE, 32 days apart, with different domains and different composite scores. A
    reader who trusted "primary" would have concluded the duplicate rows were two distinct
    use cases rather than two draws from the same lottery.

    **AND THE "AT LEAST REPRODUCIBLE" CONSOLATION THIS PARAGRAPH USED TO OFFER WAS WRONG.**
    It read: "`_resolve_relationships` now orders by id, so the pick is at least REPRODUCIBLE
    and no further variant can be minted." Catalog ids come from ``uuid.uuid4()`` at import,
    so ordering by id orders by a fresh random draw - reproducible within one SQLite file and
    not across a reseed. Measured 2026-12-07 over six independent fresh imports: the
    ``domains[0]`` pick moved for **67 of 68** catalog use cases, 39-50 changing per trial.
    A fourth variant could absolutely have been minted, and the sentence promising otherwise
    is why nobody looked.

    THE REMAINING EXPOSURE IS A DEPLOY FACT, NOT A CODE ONE, and it is the reason the solution
    pick matters more than it looks. The deployed task definition sets no ``DATABASE_URL``, so
    ``sqlite:///./control_plane.db`` resolves against the process CWD (``/app``); no COPY in
    the Dockerfile puts a database there; SQLite creates an empty file and startup reseeds it
    with new random ids. With several tasks started at different times, **two identical preseed
    requests routed to different tasks can resolve different domains and different composite
    scores today.** Honouring ``is_primary`` removes that for single-solution use cases and
    narrows it for the rest; it does not remove it. Pinning the catalog is the other half.
    """
    uc = _catalog.get(db, "use-cases", use_case_id, with_relationships=True)
    rels = uc.get("relationships", {})

    def _load(slug: str, items):
        return [_catalog.get(db, slug, it["id"]) for it in items]

    solutions = _load("solutions", rels.get("solutions", []))
    data_assets = []
    for it in rels.get("data_assets", []):
        da = _catalog.get(db, "data-assets", it["id"])
        # Carry the edge's current_readiness onto the asset for scoring.
        from models import catalog_orm as orm
        edge = db.query(orm.UseCaseDataRequirement).filter(
            orm.UseCaseDataRequirement.use_case_id == use_case_id,
            orm.UseCaseDataRequirement.data_asset_id == it["id"],
        ).first()
        if edge is not None and edge.current_readiness is not None:
            da = {**da, "current_readiness": edge.current_readiness}
        data_assets.append(da)
    tech = _load("technology-components", rels.get("technology_components", []))

    # Value levers + KPIs + domain reached through the primary solution.
    value_levers, kpis, business_domain = [], [], None
    if solutions:
        sol = _catalog.get(db, "solutions", solutions[0]["id"], with_relationships=True)
        srels = sol.get("relationships", {})
        value_levers = _load("value-levers", srels.get("value_levers", []))
        domains = srels.get("domains", [])
        if domains:
            business_domain = _catalog.get(db, "business-domains", pick_primary_domain(domains)["id"])
        for lev in value_levers:
            lrel = _catalog.get(db, "value-levers", lev["id"], with_relationships=True)
            kpis.extend(_load("kpis", lrel.get("relationships", {}).get("kpis", [])))

    return {
        "solutions": solutions,
        "value_levers": value_levers,
        "kpis": kpis,
        "data_assets": data_assets,
        "technology_components": tech,
        "business_domain": business_domain,
    }


def _map_complexity(value: Optional[str]):
    from models.prioritization import Complexity
    mapping = {"low": Complexity.LOW, "medium": Complexity.MEDIUM,
              "moderate": Complexity.MEDIUM, "high": Complexity.HIGH,
              "very high": Complexity.HIGH}
    return mapping.get(str(value).strip().lower(), Complexity.MEDIUM) if value else Complexity.MEDIUM


# --- Reference / framework metadata ---

@router.get("/framework")
async def get_framework(_=Depends(require_role(Role.VIEWER))):
    """Return dimension weights, sub-criteria weights, and Go/No-Go thresholds.

    Used by the frontend to render scoring forms without hard-coding the schema.
    """
    return {
        "dimension_weights": DIMENSION_WEIGHTS_DEFAULT,
        "sub_weights": SUB_WEIGHTS,
        "thresholds": {
            "GO": {"composite": ">=3.5", "risk": "<=15", "readiness": ">=3.0"},
            "CONDITIONAL_GO": {"composite": "2.5-3.49", "risk": "16-20", "readiness": "2.0-2.99"},
            "NO_GO": {"composite": "<2.5", "risk": ">20", "readiness": "<2.0"},
        },
    }


@router.get("/declaration-vocabulary", response_model=DeclarationVocabulary)
def get_declaration_vocabulary(_=Depends(require_role(Role.VIEWER))):
    """The controlled vocabularies and shapes the four governance declarations accept.

    Serves `data_classifications` and `regulatory_frameworks` as terms, plus the two
    regexes `deployment_regions` and `selected_model_id` are validated against, so the
    use-case form renders exactly what the server will accept. A hand-kept TypeScript copy
    of the terms would fail silently in both directions - a term in the picker the
    validator refuses is a 422 the operator cannot act on, and a term the validator accepts
    but the picker omits is a declaration nobody can make.

    PURE AND SYNC. No AWS, no DynamoDB, no database: it reads two module-level dicts and the
    compliance catalog that is already loaded at import. `def` rather than `async def`
    because that is this module's convention (see the note below) and because a sync handler
    costs a threadpool token rather than blocking the single event loop.

    Read-only and VIEWER-gated, the same as `/framework` above. It discloses no account id,
    no ARN and no resource name - the framework ids are the compliance catalog's public
    control-framework identifiers, which `GET /govern/compliance/catalog` already serves.
    """
    return declaration_vocabulary()


# --- Catalog unification (Req 7) ---

# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/preseed-from-catalog/{use_case_id}", response_model=UseCaseCreate)
def preseed_from_catalog(
    use_case_id: str,
    db: Session = Depends(get_db),
    _=Depends(require_role(Role.VIEWER)),
):
    """Return a UseCaseCreate pre-seeded from a catalog use case's evidence.

    Read-only: resolves the catalog use case + related context, runs the
    deterministic Score_Preseed mapper, and returns a create-shaped payload
    (scores populated, ``catalog_use_case_id`` set). The frontend POSTs this to
    the existing create endpoint, so standalone scoring behavior is untouched.
    """
    try:
        uc = _catalog.get(db, "use-cases", use_case_id)
    except NotFound:
        raise HTTPException(status_code=404, detail=f"Catalog use case '{use_case_id}' not found")

    context = _resolve_catalog_context(db, use_case_id)
    scores = score_preseed(uc, context)

    domain = context.get("business_domain") or {}
    return UseCaseCreate(
        name=uc.get("name") or "Untitled use case",
        description=uc.get("description") or "",
        business_domain=(domain.get("name") or "")[:80],
        complexity=_map_complexity(uc.get("complexity")),
        scores=scores,
        weights=DimensionWeights(),
        catalog_use_case_id=use_case_id,
    )


# --- CRUD ---

@router.post("", response_model=UseCase, status_code=201)
def create_use_case(
    req: UseCaseCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    # created_by from the VERIFIED token's email, falling back to the x-user-email header
    # (which only carries an identity under the dev-auth bypass), then "unknown" -
    # require_role returns only a Role, never a principal. The literal "user" read like a
    # real principal, so a record with no captured author looked fully attributed.
    svc = get_service()
    try:
        return svc.create(req, created_by=audit_actor(request, x_user_email))
    except CatalogAlreadyPromotedError as exc:
        # 409, not 400: the payload is well formed and the resource already exists. A 400
        # would send the caller to check a body that is perfectly correct.
        #
        # THE EXISTING IDS GO IN THE BODY, not only the message. This guard exists because
        # one catalog use case was promoted twice and nobody could tell the rows apart; a
        # refusal that does not say WHICH row is already there repeats that in miniature.
        #
        # `matched_on` TRAVELS TOO. A `name` match means the existing row carries a different
        # catalog id - the catalog was re-seeded - so a caller who compares ids and finds them
        # unequal would otherwise conclude the refusal was wrong and retry.
        raise HTTPException(
            status_code=409,
            detail={
                "message": str(exc),
                "refused_by": "catalog-already-promoted",
                "catalog_use_case_id": exc.catalog_use_case_id,
                "existing_use_case_ids": exc.existing_ids,
                "matched_on": exc.matched_on,
            },
        ) from exc


@router.get("", response_model=List[UseCase])
def list_use_cases(status: Optional[str] = Query(default=None), _=Depends(require_role(Role.VIEWER))):
    svc = get_service()
    status_filter = UseCaseStatus(status) if status else None
    return svc.list(status=status_filter)


#: DECLARED BEFORE `/{use_case_id}` AND THAT IS NOT STYLE. FastAPI matches in declaration
#: order, so a static segment placed after a path parameter at the same depth is
#: UNREACHABLE: `/prioritization/lifecycle-join` would bind `use_case_id="lifecycle-join"`,
#: miss in the registry and 404 with a message about a use case that was never requested.
#: The Govern portfolio router carries the same note on `/stages` and `/readiness` for the
#: same reason.
@router.get("/lifecycle-join", response_model=UseCaseLifecycleJoinResponse)
def get_lifecycle_join(
    _=Depends(require_role(Role.VIEWER)),
) -> UseCaseLifecycleJoinResponse:
    """For every use case in Plan's table: where is it governed, and is a business case on it.

    WHY A SEPARATE ENDPOINT RATHER THAN EXTRA FIELDS ON `UseCase`. Plan's list must keep
    working when the Govern stores are unreadable. Extending the `UseCase` model would put
    Govern fields on every Plan consumer - the scoring drawer, the catalog preseed, the
    detail view - and would force those fields to carry SOMETHING on a failed read. The only
    available somethings are null and zero, and both render as "no stage" / "no business
    case", which is precisely the conflation this surface exists to refuse. A separate join
    response lets the frontend fetch it ALONGSIDE `GET /prioritization` and degrade one
    column to "not read" while every other column keeps working. The two are joined on
    `use_case_id`, the anchor both stores already key on, and this endpoint reuses
    `PrioritizationService.list()` so the two populations cannot disagree by a single row.

    THREE READS FOR THE WHOLE RESPONSE, NEVER ONE PER USE CASE: one Scan of the
    prioritization table, one Query of the lifecycle store, one Scan of the business-case
    store. Every row is then a dictionary lookup. `tests/test_use_case_lifecycle_join.py`
    asserts the call counts, because an N+1 here is invisible to a reader.

    READ `stage_state` BEFORE `governed_stage`, AND `business_case` BEFORE
    `business_case_requirement`. Each is three-valued and the third value is always "the
    store could not be read":

      * `stage_state` - `registered` at a stage, `not-registered` (no lifecycle record
        exists at all, which is the normal state for anything created before the entry-stage
        path landed), or `unreadable`. A null `governed_stage` is produced by the last two
        and ONLY `stage_state` tells them apart. Rendering `unreadable` as `not-registered`
        manufactures a governance finding out of a DynamoDB error.
      * `business_case` - `attached`, `not-attached`, or `unreadable`. Attribution is
        `BusinessCase.scope_use_case_id` and nothing else, and that attribute is SPARSE: an
        unattributed business case carries no key, so `not-attached` means "no case names
        this use case" and never "no business case was made for this work". The store-level
        note carries the attribution rate that is the floor under every one of those.

    `business_case_requirement` IS THE REQ-05 VERDICT and has six values, not two. REQ-05
    "Business justification documented" gates Submitted -> Risk Assessed, so: the three
    pre-governance stages are `not-needed-yet`; Submitted is `needed-to-advance`; a use case
    PAST Submitted with nothing attached is `missing-past-gate`, which is a real finding and
    is its own state because a transition is checked against the transition TABLE and never
    against the requirement gate - promotion is not readiness-enforced, so this genuinely
    happens. `attached` wins at any stage. A terminal stage is `not-applicable` (a use case
    that is not advancing has no gate for a business case to be needed for). `unknown` means
    a store could not be read, never a guess. Every row carries `requirement_note`, which is
    mandatory, so no verdict reaches a screen without the reason behind it.

    ONE UNREADABLE STORE DOES NOT POISON THE OTHER. `plan`, `lifecycle` and
    `business_cases` are independent `JoinStoreRead` blocks; if the lifecycle store is down
    and business cases read fine, the response says exactly that. Response-level `live` is
    the CONJUNCTION of all three, so it answers "was everything read" and the blocks answer
    "what failed". `rows_read` is NULL on a failed read and never 0 - a zero there would
    claim a measured empty store.

    A 200 WITH ZERO ROWS AND `live=true` is a successful read of an empty registry. A failed
    read is a 200 with `plan.live=false` and `plan.rows_read=null`, never an empty list
    presented as a measurement.

    VIEWER, and read-only throughout: three reads, no write of any kind.

    SYNC ON PURPOSE - see the module note above. Three blocking DynamoDB reads on an
    `async def` would block the event loop for every other request in the process.
    """
    return get_service().lifecycle_join()


@router.get("/{use_case_id}", response_model=UseCase)
def get_use_case(use_case_id: str, _=Depends(require_role(Role.VIEWER))):
    svc = get_service()
    uc = svc.get(use_case_id)
    if not uc:
        raise HTTPException(status_code=404, detail="Use case not found")
    return uc


@router.put("/{use_case_id}", response_model=UseCase)
def update_use_case(use_case_id: str, req: UseCaseUpdate, _=Depends(require_role(Role.OPERATOR))):
    svc = get_service()
    uc = svc.update(use_case_id, req)
    if not uc:
        raise HTTPException(status_code=404, detail="Use case not found")
    return uc


@router.delete("/{use_case_id}", response_model=UseCase)
def delete_use_case(use_case_id: str, _=Depends(require_role(Role.OPERATOR))):
    svc = get_service()
    uc = svc.delete(use_case_id)
    if not uc:
        raise HTTPException(status_code=404, detail="Use case not found")
    return uc
