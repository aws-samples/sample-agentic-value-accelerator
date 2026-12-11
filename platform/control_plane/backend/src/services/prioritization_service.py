"""Prioritization service — DynamoDB-backed CRUD for use cases + scoring."""

from __future__ import annotations

import json
import logging
from datetime import datetime
from decimal import Decimal
from typing import TYPE_CHECKING, List, Optional

import boto3
from boto3.dynamodb.conditions import Attr
from botocore.exceptions import ClientError

from models.govern_use_case_lifecycle import (
    LifecycleStage,
    LifecycleTransitionRequest,
)
from models.prioritization import (
    UseCase,
    UseCaseCreate,
    UseCaseUpdate,
    UseCaseStatus,
    compute,
)
from models.use_case_lifecycle_join import (
    BusinessCaseRequirement,
    BusinessCaseState,
    JoinStoreRead,
    StageState,
    UseCaseLifecycleJoinResponse,
    UseCaseLifecycleJoinRow,
    business_case_requirement_of,
    describe_stage,
    requirement_buckets,
    stage_state_buckets,
)
from core import aws_clients
from core.use_case_scope import normalize_uc_id

if TYPE_CHECKING:  # pragma: no cover - import-time only
    # TYPE-ONLY, so the heavy service module is not imported on every Plan request just to
    # annotate a parameter. The MODELS above are imported for real because `create` constructs
    # a `LifecycleTransitionRequest` at runtime; the SERVICE is only ever received.
    from services.business_case_service import BusinessCaseService
    from services.govern_use_case_lifecycle_service import GovernUseCaseLifecycleService

logger = logging.getLogger(__name__)


def _to_ddb(value):
    """Recursively convert Pydantic-friendly types to DynamoDB-safe types."""
    if isinstance(value, float):
        return Decimal(str(value))
    if isinstance(value, dict):
        return {k: _to_ddb(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_to_ddb(v) for v in value]
    if isinstance(value, datetime):
        return value.isoformat()
    return value


def _from_ddb(value):
    """Recursively convert DynamoDB Decimal/Item back to JSON-safe types."""
    if isinstance(value, Decimal):
        # Use float — Pydantic handles ints transparently from float when needed.
        return float(value) if value % 1 else int(value)
    if isinstance(value, dict):
        return {k: _from_ddb(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_from_ddb(v) for v in value]
    return value


def promotion_identity(name: Optional[str]) -> str:
    """The identity a promotion is deduplicated on: the NAME, casefolded and whitespace-collapsed.

    WHY NOT THE CATALOG ID, which is the obvious choice and was the original one. Measured
    2026-12-02 against the live account and the local catalog:

        registry row uc-73db50680b  ->  catalog_use_case_id uc-17e4657973
        registry row uc-40d7564253  ->  catalog_use_case_id uc-b52d401fd9
        the ONE catalog row of that name today  ->  uc-bc7d6e538f

    Three ids for one entity. `catalog_use_case` holds exactly ONE row named "AI use-case
    inventory, intake, and risk tiering" and ZERO duplicate names over 68 rows, so the two
    registry rows ARE one entity promoted twice - but no two of the three ids agree, because
    the catalog is re-seeded with fresh ids and `catalog_use_case_id` is a reference to a row
    that does not survive the reseed. Neither stored id exists in the catalog at all.

    So an id-only guard could not refuse the second promotion (the ids differed) and could
    not refuse a third one today (today's id matches neither row). The NAME is the stable
    identity here and the id is not, which is the exact inverse of the usual assumption.

    Casefold and collapse whitespace so a re-seeded label differing only in spacing or case
    is still recognised; do NOT go further. Normalising punctuation or trimming words would
    start merging genuinely different use cases, and this value decides whether a write is
    REFUSED.
    """
    return " ".join((name or "").casefold().split())


class CatalogAlreadyPromotedError(ValueError):
    """This catalog use case is already in the registry. Carries the existing id(s).

    A ValueError, matching the module's other request-level refusals, because the REQUEST is
    what is being refused: promoting this catalog entity again is not an acceptable action in
    the current state. The route maps it to 409 - the resource already exists - rather than
    400, which would send the caller to check a payload that is perfectly well formed.

    THE EXISTING IDS TRAVEL WITH IT. A refusal that says "already promoted" without saying
    WHICH row is already there leaves the caller to go and find it, and the whole reason this
    guard exists is that somebody could not tell one promotion from another.

    AND SO DOES `matched_on`, because the two identities fail differently. A `catalog-id`
    match means this exact catalog row was promoted before. A `name` match means a row of
    this name is already in the registry under a DIFFERENT catalog id - which is the reseed
    case, and the caller needs to know that the ids disagreeing is expected rather than a
    sign they are looking at the wrong row.
    """

    MATCHED_ON_CATALOG_ID = "catalog-id"
    MATCHED_ON_NAME = "name"

    def __init__(
        self, catalog_use_case_id: str, existing_ids: list, matched_on: str = MATCHED_ON_CATALOG_ID
    ) -> None:
        self.catalog_use_case_id = catalog_use_case_id
        self.existing_ids = existing_ids
        self.matched_on = matched_on
        if matched_on == self.MATCHED_ON_NAME:
            why = (
                f"A registry row of this name already exists as {', '.join(existing_ids)}, under a "
                f"DIFFERENT catalog id - the catalog was re-seeded, so the ids disagree while the "
                f"entity is the same."
            )
        else:
            why = (
                f"Catalog use case {catalog_use_case_id!r} is already promoted into the "
                f"registry as {', '.join(existing_ids)}."
            )
        super().__init__(
            f"{why} Promoting it again would create a second row under the same name, which "
            f"makes every name-based governance join ambiguous. Open the existing use case "
            f"instead."
        )


class PrioritizationService:
    PK_PREFIX = "USECASE#"
    SK_LATEST = "LATEST"

    def __init__(
        self,
        table_name: str,
        region: str = "us-east-1",
        lifecycle_service: Optional["GovernUseCaseLifecycleService"] = None,
        business_case_service: Optional["BusinessCaseService"] = None,
    ):
        self.table_name = table_name
        self.region = region
        self._dynamodb = aws_clients.resource("dynamodb", region)
        self.table = self._dynamodb.Table(table_name)
        # OPTIONAL, AND THE DIRECTION OF THIS DEPENDENCY IS THE DESIGN. Plan's service reaches
        # Govern's lifecycle store and never the reverse - `govern_use_case_lifecycle_service`
        # states that boundary in its own header ("`models/prioritization.py` is read-only to
        # this module") and imports no Plan SERVICE, so there is no cycle. Verified rather
        # than assumed: its three "prioritization" mentions are all comments.
        #
        # Optional because a lifecycle store is not required to register a use case. See
        # `_establish_entry_stage` for why a failure there must not fail the create.
        self._lifecycle_service = lifecycle_service
        # OPTIONAL ON EXACTLY THE SAME TERMS as `lifecycle_service` above, and read by
        # `lifecycle_join` ALONE - no CRUD path touches it, so a business-case store that
        # cannot be constructed costs one read-only join column and nothing else. A missing
        # dependency here is a CONFIGURATION, not an error: the join reports the
        # business-case store as `not-wired` and every row's requirement verdict as
        # UNKNOWN, which is the honest answer. Raising instead would take out a read-only
        # endpoint because an unrelated table was absent.
        self._business_case_service = business_case_service

    # --- DDB shape -----------------------------------------------------------

    def _to_item(self, uc: UseCase) -> dict:
        """Build the stored item: the whole use case in `data`, plus promoted attributes.

        Promotion is explicit and allowlisted. A new model field lands inside the `data`
        JSON string automatically and does NOT become a top-level attribute unless it is
        named here, which is exactly why `catalog_use_case_id` was unqueryable: it existed
        only inside `data`, where DynamoDB cannot filter, index or join on it.

        Every promoted attribute is a write-only duplicate - `_from_item` reads `data` and
        nothing else - so none of them is ever the authority on read.
        """
        body = uc.model_dump(mode="json")
        item = _to_ddb({
            "pk": f"{self.PK_PREFIX}{uc.use_case_id}",
            "sk": self.SK_LATEST,
            "use_case_id": uc.use_case_id,
            "status": uc.status.value,
            "name": uc.name,
            "ai_type": uc.ai_type.value,
            "created_at": body["created_at"],
            "updated_at": body["updated_at"],
            "data": json.dumps(body),
        })
        # The two outward join keys: the Foundry slug that reaches deployments and LiteLLM
        # spend, and the Reference Catalog link. Promoted so they can be queried and
        # indexed.
        #
        # Added conditionally, after the dict is built, rather than inline. `_to_ddb` passes
        # None straight through, so `"foundry_slug": uc.foundry_slug` would have boto3 write
        # a NULL attribute for every use case that has no slug - and a NULL is not absence.
        # It puts the attribute on the item, so a sparse index keyed on it stops being
        # sparse, and once such an index exists DynamoDB rejects the whole PutItem for the
        # key's type, turning an unrelated use-case save into a 500. Omission is the only
        # shape that is correct both before and after the index exists.
        if uc.foundry_slug:
            item["foundry_slug"] = uc.foundry_slug
        if uc.catalog_use_case_id:
            item["catalog_use_case_id"] = uc.catalog_use_case_id
        return item

    def _from_item(self, item: dict) -> UseCase:
        """Rehydrate from `data` alone, so records written before a field existed still load.

        An item stored before `foundry_slug` was added simply has no such key in its blob
        and Pydantic fills the Optional default. Reading a promoted top-level attribute here
        instead would make the two copies disagree silently on any record whose `data` was
        rewritten by a path that forgot to re-promote.
        """
        body = _from_ddb(json.loads(item["data"]))
        return UseCase.model_validate(body)

    # --- CRUD ---------------------------------------------------------------

    def create(self, req: UseCaseCreate, created_by: Optional[str] = None) -> UseCase:
        # exclude_none=True, deliberately -- same defect as business_case_service.create.
        # UseCaseCreate declares `scores` and `weights` Optional[...] = None while UseCase
        # declares them non-Optional with defaults, so an explicit None overrode the default
        # and raised `ValidationError: model_type` for Scores and DimensionWeights. POST
        # /prioritization therefore 500'd on the minimal body its OpenAPI schema advertises.
        # `name` is the only required field on UseCase and is required here too, so dropping
        # Nones cannot drop anything mandatory. The update path already does this.
        uc = UseCase(
            **req.model_dump(exclude_none=True),
            created_by=created_by,
        )
        uc.computed = compute(uc)

        # ALREADY-PROMOTED GUARD, and it closes a defect that is live in the account.
        #
        # MEASURED 2026-12-01: the registry holds 14 rows under 13 DISTINCT NAMES. "AI
        # use-case inventory, intake, and risk tiering" exists as BOTH `uc-40d7564253` and
        # `uc-73db50680b` - the same catalog entity promoted twice, 32 days apart, because
        # `GET /prioritization/preseed-from-catalog/{id}` has no idea whether it has already
        # been promoted and this method never asked.
        #
        # WHY THAT IS NOT MERELY UNTIDY. A duplicated name makes every name-based join
        # AMBIGUOUS, so the deployment-anchor tool correctly refuses to join either id - and
        # the human mapping it defers to then has two candidate answers with the same label.
        # It also skews that tool's IDF denominator.
        #
        # TWO CORRECTIONS TO THE PARAGRAPH ABOVE, both measured 2026-12-02, and the first one
        # means the guard as originally written COULD NOT REFUSE THE ROWS IT CITES.
        #
        #   1. "the same catalog entity" is right; keying on the catalog id to detect it was
        #      wrong. The two rows carry catalog ids `uc-17e4657973` and `uc-b52d401fd9`, and
        #      the one catalog row of that name today is a THIRD id, `uc-bc7d6e538f`. Neither
        #      stored id exists in the catalog. An id match would therefore have permitted the
        #      2026-10-23 promotion and would permit a third one right now. See
        #      `promotion_identity` for why the NAME is the stable key and the id is not.
        #
        #   2. "their two differing fields were both artefacts of a non-deterministic
        #      relationship resolver" is false, and it understated the harm. SEVEN fields
        #      differ, and the substantive ones are real scoring divergence, not ordering:
        #      `org_readiness.data_infrastructure` 4 vs 3, `process_maturity` 4 vs 3, hence
        #      `readiness_score` 3.85 vs 3.40 and `composite` 3.60 vs 3.5325. The duplicate
        #      rows RANK DIFFERENTLY in the portfolio, so this was never a harmless copy.
        #      `business_domain` also differs ("Underwriting and Risk Selection" vs
        #      "Technology, Cybersecurity and Operational Resilience"), and a promotion today
        #      resolves a third value again ("Data, Analytics and Artificial Intelligence"),
        #      so deleting one row does not by itself restore consistency with the catalog.
        #
        # READS THROUGH `list()`, NOT A FILTERED SCAN, deliberately. `_from_item` rehydrates
        # from `data` and nothing else, so `list()` sees `catalog_use_case_id` on EVERY row -
        # including the two duplicates above, which predate the write-time promotion of that
        # field to a top-level attribute and are therefore invisible to a DynamoDB
        # FilterExpression. A guard that cannot see the rows that prove it is needed is not a
        # guard.
        #
        # SCOPED TO PROMOTIONS ON PURPOSE. The name check runs only when
        # `catalog_use_case_id` is set, so the standalone create path - where an operator types
        # a name freely - keeps working. Guarding every create on name would be a different and
        # much larger product decision than the one this defect asks for.
        #
        # REFUSES rather than warns, and names the existing id so the caller can navigate to
        # it instead of guessing. If promoting one catalog use case twice is ever legitimate -
        # two variants of one entity, say - that is a product decision and wants an explicit
        # flag, not a silently permitted duplicate.
        if uc.catalog_use_case_id:
            rows = self.list()
            by_id = sorted(
                existing.use_case_id
                for existing in rows
                if existing.catalog_use_case_id == uc.catalog_use_case_id
            )
            if by_id:
                raise CatalogAlreadyPromotedError(
                    uc.catalog_use_case_id,
                    by_id,
                    CatalogAlreadyPromotedError.MATCHED_ON_CATALOG_ID,
                )
            incoming = promotion_identity(uc.name)
            by_name = sorted(
                existing.use_case_id
                for existing in rows
                if promotion_identity(existing.name) == incoming
            )
            if by_name:
                raise CatalogAlreadyPromotedError(
                    uc.catalog_use_case_id,
                    by_name,
                    CatalogAlreadyPromotedError.MATCHED_ON_NAME,
                )

        self.table.put_item(Item=self._to_item(uc))
        self._establish_entry_stage(uc.use_case_id, created_by)
        return uc

    # --- lifecycle entry ----------------------------------------------------

    def _establish_entry_stage(
        self, use_case_id: str, created_by: Optional[str]
    ) -> bool:
        """Put a newly created use case at Ideation. Returns whether a stage was written.

        WHY THIS LIVES HERE AND NOT IN THE ROUTE. Measured 2026-11-30: creating a use case
        wrote NO lifecycle record, `GovernUseCasePortfolioService` reports
        `stage=lc.stage if lc else None`, and the innovation funnel buckets on that stage -
        so every use case created through Plan was invisible on the one surface that shows
        the pre-governance stages. `new_lifecycle()` was reachable ONLY from
        `POST /{id}/transition`, whose UI callers are both Govern detail surfaces. Nothing
        could ENTER the funnel by any route; the missing "submit an idea" button was the
        symptom, not the defect.

        IDEATION ALWAYS, AND NEVER DERIVED FROM THE SUBMITTED `status`. A caller may claim
        `status` of Concept, Active, Pilot, Production, Paused or Archived, and mapping those
        onto lifecycle stages would let a submitter skip the entire funnel by picking a
        dropdown value - manufacturing a governance journey nobody performed. The lifecycle
        stage records what AVA has ATTESTED, and a record created a moment ago has no
        attested history, so the first pre-governance stage is the only honest entry point.
        A later stage is reachable only by an explicit transition, which records who decided
        it and why. `new_lifecycle`'s own docstring makes the same distinction for its
        `from_stage=None` first entry.

        A FAILURE HERE MUST NOT FAIL THE CREATE. Idea capture is the point of the feature;
        refusing to record an idea because a second table was unavailable would be a worse
        outcome than an idea with no stage. So this swallows the exception - but it does NOT
        swallow the CONSEQUENCE: a use case with no stage is now REPORTED by the funnel as a
        stageless row rather than silently dropped from it, which is the user-visible safety
        net for exactly this path. The log line is for the operator; the funnel footnote is
        for everyone else.

        `None` for the lifecycle service is a legitimate configuration, not an error: the
        single construction site wires it, and a direct service caller that does not simply
        gets no stage. Returning a bool rather than raising lets a test assert which happened.
        """
        if self._lifecycle_service is None:
            logger.info(
                "use case %s created with no lifecycle service wired, so no entry stage was "
                "recorded; it will appear in the portfolio but not in the innovation funnel",
                use_case_id,
            )
            return False
        try:
            self._lifecycle_service.transition(
                use_case_id,
                LifecycleTransitionRequest(
                    to_stage=LifecycleStage.IDEATION,
                    actor=created_by or "unknown",
                    reason=(
                        "Registered in Plan. Entered at Ideation, the first pre-governance "
                        "stage, because a newly created record has no attested governance "
                        "history - a later stage requires an explicit transition."
                    ),
                ),
            )
            return True
        except Exception:  # noqa: BLE001 - deliberately broad; see the docstring
            logger.warning(
                "use case %s was created but its Ideation entry stage could not be "
                "recorded, so it will appear in the portfolio and NOT in the innovation "
                "funnel; the funnel reports it as a stageless row",
                use_case_id,
                exc_info=True,
            )
            return False

    def get(self, use_case_id: str) -> Optional[UseCase]:
        try:
            resp = self.table.get_item(Key={
                "pk": f"{self.PK_PREFIX}{use_case_id}",
                "sk": self.SK_LATEST,
            })
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") == "ResourceNotFoundException":
                logging.getLogger(__name__).warning(
                    "Prioritization table not provisioned; returning None for use case get"
                )
                return None
            raise
        item = resp.get("Item")
        if not item:
            return None
        return self._from_item(item)

    def list(self, status: Optional[UseCaseStatus] = None) -> List[UseCase]:
        scan_kwargs = {"FilterExpression": Attr("pk").begins_with(self.PK_PREFIX)}
        if status:
            scan_kwargs["FilterExpression"] = scan_kwargs["FilterExpression"] & Attr("status").eq(status.value)
        try:
            resp = self.table.scan(**scan_kwargs)
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") == "ResourceNotFoundException":
                logging.getLogger(__name__).warning(
                    "Prioritization table not provisioned; returning empty use case list"
                )
                return []
            raise
        items = resp.get("Items", [])
        ucs = [self._from_item(i) for i in items]
        ucs.sort(key=lambda u: (u.computed.composite if u.computed else 0), reverse=True)
        return ucs

    # --- the lifecycle / business-case join ---------------------------------

    def _plan_population(self) -> tuple[List[UseCase], JoinStoreRead]:
        """Plan's own use cases, plus the honesty block for that read.

        `self.list()` IS REUSED RATHER THAN RE-SCANNED, deliberately: this join's whole job
        is to annotate the rows `GET /prioritization` already returns, and a second scan
        with a second parser is how two surfaces come to disagree about how many use cases
        exist. The frontend joins the two responses by `use_case_id`, so a population that
        differed by even one row would leave a Plan row with no stage column and no way to
        tell that from an absent stage.

        THE INHERITED LIMIT IS PUBLISHED, NOT HIDDEN. `list()` catches
        ResourceNotFoundException and returns `[]`, so an absent or wrong-region table is
        indistinguishable from an empty one on this read - and it reads ONE Scan page, so a
        table past 1 MB undercounts. Both facts are stated in the note rather than fixed
        here, because fixing either changes what `GET /prioritization` itself returns and
        that is a different surface's contract.
        """
        single_page = (
            "This is the same single-page Scan `GET /prioritization` performs, reused so "
            "the two populations cannot disagree; it is not paginated, so a prioritization "
            "table past one Scan page would undercount on BOTH surfaces identically."
        )
        try:
            use_cases = self.list()
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("prioritization scan failed for the lifecycle join", exc_info=True)
            return [], JoinStoreRead(
                store="plan",
                live=False,
                source="unavailable",
                rows_read=None,
                note=(
                    "The prioritization table could not be read, so this response lists no "
                    "use cases. That is NOT a statement that none exist - do not render it "
                    "as an empty portfolio."
                ),
            )
        note = single_page
        if not use_cases:
            note = (
                "No use cases were returned, and this zero is NOT proven to be a measured "
                "empty table: `PrioritizationService.list()` catches "
                "ResourceNotFoundException and returns an empty list, so an absent or "
                "wrong-region table reads exactly like an empty one here. Every other "
                "failure raises and is reported as live=false. " + single_page
            )
        return use_cases, JoinStoreRead(
            store="plan",
            live=True,
            source="prioritization",
            rows_read=len(use_cases),
            note=note,
        )

    def _lifecycle_snapshot(self):
        """({uc_id: UseCaseLifecycle} or None, JoinStoreRead). ONE read for the whole response.

        `None` RECORDS MEANS UNREADABLE and every row must then report `stage_state
        = unreadable`, never `not-registered`.

        THE `unavailable` ARM DISCARDS THE PARTIAL MAP ON PURPOSE.
        `GovernUseCaseLifecycleService._load_all` returns `(dict(self._mem), unparseable,
        "unavailable")` on a failed Query - i.e. whatever this process happened to hold in
        its in-memory fallback. Merging that would report some rows as registered and the
        unread remainder as NOT registered, which is the one conflation this response
        exists to prevent, and it would do it with a live-looking badge on the rows that
        happened to be cached.
        """
        if self._lifecycle_service is None:
            return None, JoinStoreRead(
                store="lifecycle",
                live=False,
                source="not-wired",
                rows_read=None,
                note=(
                    "No lifecycle service is wired into this service, so no governed stage "
                    "was read. Every row's stage is UNKNOWN, not absent - this is a "
                    "configuration state, not a finding about any use case."
                ),
            )
        try:
            records, unparseable, source = self._lifecycle_service.all_lifecycles()
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("lifecycle read failed for the lifecycle join", exc_info=True)
            return None, JoinStoreRead(
                store="lifecycle",
                live=False,
                source="unavailable",
                rows_read=None,
                note=(
                    "The lifecycle store raised, so every row's stage is UNKNOWN. This is "
                    "NOT an ungoverned portfolio - do not render it as 'not registered'."
                ),
            )
        if source == "unavailable":
            return None, JoinStoreRead(
                store="lifecycle",
                live=False,
                source="unavailable",
                rows_read=None,
                unparseable_rows=unparseable or None,
                note=(
                    "The lifecycle store could not be read, so every row's stage is "
                    "UNKNOWN. This is NOT an ungoverned portfolio. Any rows this process "
                    "held in its in-memory fallback were DISCARDED for this read rather "
                    "than merged, because a partly-populated map would report the unread "
                    "remainder as never-registered."
                ),
            )
        note = None
        if source != "dynamodb":
            note = (
                "Read from this process's in-memory store because no lifecycle table is "
                "configured. Correct for this process, invisible to every other one, and "
                "gone on restart - so `registered` here is not a durable fact."
            )
        elif unparseable:
            note = (
                f"{unparseable} lifecycle row(s) could not be parsed and are counted here "
                "rather than swallowed. A use case whose only record is one of those "
                "reports `not-registered` below, which understates governance - the gap is "
                "visible as this count and nowhere else."
            )
        return dict(records or {}), JoinStoreRead(
            store="lifecycle",
            live=source == "dynamodb",
            source=source,
            rows_read=len(records or {}),
            unparseable_rows=unparseable,
            note=note,
        )

    def _business_case_snapshot(self):
        """({uc_id: [business_case_id, ...]} or None, JoinStoreRead). ONE read, not N.

        `None` MEANS UNREADABLE, and the caller must then report `business_case
        = unreadable` per row rather than `not-attached`.

        Attribution is `BusinessCase.scope_use_case_id` and nothing else. It is SPARSE - an
        unattributed business case carries no key at all - so the returned map holds only
        use cases some case names, and a `.get()` miss is "no case names this use case",
        never "no business case exists for this work". The note carries the store-wide
        attribution rate, which is the floor under every per-row zero.
        """
        if self._business_case_service is None:
            return None, JoinStoreRead(
                store="business-cases",
                live=False,
                source="not-wired",
                rows_read=None,
                note=(
                    "No business-case service is wired into this service, so whether a "
                    "business case is attached is UNKNOWN rather than absent for every "
                    "row. A configuration state, not a finding about any use case."
                ),
            )
        try:
            cases = self._business_case_service.list()
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning(
                "business-case read failed for the lifecycle join", exc_info=True
            )
            return None, JoinStoreRead(
                store="business-cases",
                live=False,
                source="unavailable",
                rows_read=None,
                note=(
                    "The business-case store could not be read, so whether a business case "
                    "is attached is UNKNOWN for every row, and so is every REQ-05 verdict "
                    "that depends on it. Deliberately NOT reported as 'none attached', "
                    "which would manufacture control findings out of a DynamoDB error."
                ),
            )
        cases = list(cases or [])
        by_uc: dict[str, List[str]] = {}
        for bc in cases:
            anchor = normalize_uc_id(getattr(bc, "scope_use_case_id", None))
            if anchor is None:
                continue
            bc_id = getattr(bc, "business_case_id", None)
            by_uc.setdefault(anchor, []).append(str(bc_id) if bc_id else "")
        attributed = sum(len(v) for v in by_uc.values())
        single_page = (
            "`BusinessCaseService.list()` is one non-paginated Scan and catches "
            "ResourceNotFoundException by returning an empty list, so an absent or "
            "wrong-region table reads here exactly like an empty one."
        )
        if not cases:
            note = (
                "The business-case store answered and holds no business cases at all, so "
                "every `not-attached` below is the absence of ANY case rather than an "
                "attribution gap. " + single_page
            )
        elif attributed == 0:
            note = (
                f"{len(cases)} business case(s) exist and NONE carries a "
                "`scope_use_case_id`, so every `not-attached` below is the WIRING gap and "
                "not evidence that nobody made a business case for the work. " + single_page
            )
        else:
            note = (
                f"{attributed} of {len(cases)} business case(s) carry a "
                "`scope_use_case_id`. Attribution is SPARSE, so an unattributed case names "
                "no use case at all and a `not-attached` row is a FLOOR: the work may "
                "exist and simply not be attributed. " + single_page
            )
        return by_uc, JoinStoreRead(
            store="business-cases",
            live=True,
            source="business-cases",
            rows_read=len(cases),
            attributed_rows=attributed,
            note=note,
        )

    def lifecycle_join(self) -> UseCaseLifecycleJoinResponse:
        """Every Plan use case, its governed stage, and its REQ-05 business-case verdict.

        THREE READS FOR THE WHOLE RESPONSE, NEVER ONE PER ROW. The prioritization table is
        scanned once (via `list()`), the lifecycle store is read once (via
        `all_lifecycles()`), and the business-case store is scanned once; each row is then
        a dictionary lookup. A per-row read would be N scans of a table whose Scan is
        already the most expensive thing on this path - and
        `GovernUseCasePortfolioService._value_join` calls `business_case_service.list()`
        once per use case, which is correct there (it builds one detail) and would be N
        scans here. The gate is `tests/test_use_case_lifecycle_join.py`, which asserts the
        call COUNT, because a reviewer cannot see an N+1 by reading this method.

        ONE UNREADABLE STORE DOES NOT POISON THE OTHER. The three `JoinStoreRead` blocks
        are independent, and so are the two per-row states they feed: a readable
        business-case store still yields `attached` / `not-attached` while the lifecycle
        store is down, and the requirement verdict then reports UNKNOWN because it is
        derived from the stage. The response-level `live` is the conjunction of all three,
        so a reader who only checks that flag is told "not everything was read" and sent
        to the blocks to find out what.
        """
        use_cases, plan_read = self._plan_population()
        lifecycle_records, lifecycle_read = self._lifecycle_snapshot()
        bc_by_uc, bc_read = self._business_case_snapshot()

        by_stage_state = stage_state_buckets()
        by_requirement = requirement_buckets()
        rows: List[UseCaseLifecycleJoinRow] = []

        for uc in use_cases:
            raw_id = getattr(uc, "use_case_id", None)
            # The anchor both stores key on. A non-anchor id cannot match either store, so
            # it is looked up lowercased and simply misses - the registry mints
            # `uc-<10hex>` (`UseCase.use_case_id`'s default_factory), so this is a
            # defensive fallback rather than a reachable path. The row is still PUBLISHED:
            # dropping a use case that cannot be joined would hide it from the one surface
            # built to find unjoined ones.
            key = normalize_uc_id(raw_id) or str(raw_id or "").strip().lower()

            if lifecycle_records is None:
                stage_state = StageState.UNREADABLE
                stage = None
            else:
                lc = lifecycle_records.get(key)
                if lc is None:
                    stage_state = StageState.NOT_REGISTERED
                    stage = None
                else:
                    stage_state = StageState.REGISTERED
                    stage = lc.stage

            if bc_by_uc is None:
                bc_state = BusinessCaseState.UNREADABLE
                bc_ids: List[str] = []
            else:
                bc_ids = list(bc_by_uc.get(key) or [])
                bc_state = (
                    BusinessCaseState.ATTACHED if bc_ids else BusinessCaseState.NOT_ATTACHED
                )

            verdict, verdict_note = business_case_requirement_of(
                stage_state, stage, bc_state
            )
            band, position = describe_stage(stage)

            by_stage_state[stage_state.value] += 1
            by_requirement[verdict.value] += 1
            rows.append(
                UseCaseLifecycleJoinRow(
                    use_case_id=str(raw_id or ""),
                    name=str(getattr(uc, "name", "") or ""),
                    governed_stage=stage,
                    governed_band=band,
                    governed_position=position,
                    stage_state=stage_state,
                    business_case=bc_state,
                    business_case_ids=bc_ids,
                    business_case_requirement=verdict,
                    requirement_note=verdict_note,
                )
            )

        blocks = (plan_read, lifecycle_read, bc_read)
        degraded = [b for b in blocks if not b.live]
        if not degraded:
            note = (
                "All three stores answered - the prioritization table, the lifecycle "
                "store and the business-case store - so every verdict below is measured."
            )
        else:
            note = (
                "NOT A COMPLETE READ: "
                + "; ".join(f"the {b.store} store is {b.source}" for b in degraded)
                + ". The stores that DID answer are still measured, so read the per-store "
                "blocks rather than treating the whole response as unknown."
            )
        if bc_read.live and bc_read.attributed_rows == 0 and (bc_read.rows_read or 0) > 0:
            note += (
                f" Note the attribution floor: {bc_read.rows_read} business case(s) exist "
                "and none names a use case, so every `not-attached` row below is a wiring "
                "gap rather than a measured absence of justification."
            )

        return UseCaseLifecycleJoinResponse(
            rows=rows,
            total=len(rows),
            by_stage_state=by_stage_state,
            by_requirement=by_requirement,
            plan=plan_read,
            lifecycle=lifecycle_read,
            business_cases=bc_read,
            live=all(b.live for b in blocks),
            source=f"{plan_read.source}+{lifecycle_read.source}+{bc_read.source}",
            note=note,
        )

    def update(self, use_case_id: str, req: UseCaseUpdate) -> Optional[UseCase]:
        uc = self.get(use_case_id)
        if not uc:
            return None
        update_data = req.model_dump(exclude_none=True)
        for field, value in update_data.items():
            setattr(uc, field, value)
        uc.updated_at = datetime.utcnow()
        uc.computed = compute(uc)
        self.table.put_item(Item=self._to_item(uc))
        return uc

    def delete(self, use_case_id: str) -> Optional[UseCase]:
        uc = self.get(use_case_id)
        if not uc:
            return None
        self.table.delete_item(Key={
            "pk": f"{self.PK_PREFIX}{use_case_id}",
            "sk": self.SK_LATEST,
        })
        return uc
