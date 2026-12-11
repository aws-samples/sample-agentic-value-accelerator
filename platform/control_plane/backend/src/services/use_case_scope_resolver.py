"""Foundry slug -> registered use case (`uc-`) anchor resolution.

WHY THIS MODULE EXISTS
----------------------
Three unrelated things in this codebase are called a "use case":

  A. `uc-<10hex>` - a REGISTERED use case (models/prioritization.py). This is the
     scope anchor every module is meant to filter by.
  B. a catalog use case id - a design-time template in the `catalog_use_case` table.
  C. a Foundry SLUG (e.g. `kyc_banking`) - the token that actually reaches
     deployments and FinOps spend, via `template_id="foundry-<slug>"` and LiteLLM
     virtual-key `metadata["use_case"]`.

Only C reaches the money. Only A is the anchor. Nothing joined them, so no FinOps
figure could be attributed to an initiative. This module is that join, and nothing
else: it reads the `foundry_slug` attribute the prioritization table now promotes
and answers "which registered use case, if any, claims this slug".

WHY THE PURE HALF LIVES IN core/use_case_scope.py
-------------------------------------------------
`models/prioritization.py` has to validate `uc-` ids and normalize slugs, and it
cannot import a services module that reads DynamoDB. So the regexes, the
normalizers and the `ScopeResolution` shape live in `core.use_case_scope`, which
imports nothing but `re`/`typing`/`pydantic`. This module adds the one thing that
needs AWS: the table read.

WHY A MISS IS NEVER A GUESS
---------------------------
`resolve_slug` always returns a `ScopeResolution` and never raises for a miss. It
distinguishes FOUR facts that a boolean or an Optional would collapse:

  1. MAPPED      - exactly one use case claims the slug.       live=True,  id set
  2. UNMAPPED    - the table read fine; nobody claims it.      live=True,  id None
  3. CONFLICT    - two or more use cases claim it.             live=True,  id None
  4. UNAVAILABLE - the table could not be read at all.         live=False, id None

Outcomes 2 and 4 are the pair that matters. In 2 the ABSENCE was measured, so a
row carrying that slug is honestly *unattributed*. In 4 nothing was measured, so
the same row's attribution is *unknown* - and a caller that treats it as
unattributed has published a measurement it never made. That collapse is the
exact defect `govern_data_source_probes` was written to stop ("'reachable but
empty' and 'AccessDenied' have collapsed into the same value and cannot be
recovered").

Outcome 3 refuses to pick. Choosing the first, the newest or the highest-scoring
claimant would move real spend onto the wrong initiative's dashboard with no error
anywhere - the failure would present as a plausible number, which is the worst
shape a FinOps defect can take.
"""

from __future__ import annotations

import json
import logging
from typing import Any, Dict, Iterable, List, Optional, Tuple

import boto3
from boto3.dynamodb.conditions import Attr
from botocore.exceptions import BotoCoreError, ClientError

from core import region_config
from core.config import settings
from core.ttl_cache import get_or_load, invalidate
from core.use_case_scope import (
    DeclaredGovernance,
    ScopeResolution,
    normalize_foundry_slug,
    normalize_uc_id,
)
from core import aws_clients
from services.govern_data_source_probes import DENIAL_CODES

logger = logging.getLogger(__name__)

#: `source` values on a ScopeResolution. Three distinct provenances, not three
#: flavours of one: a completed table read, a read that never happened, and an
#: input that was never a slug.
SOURCE_TABLE = "prioritization-table"
SOURCE_UNAVAILABLE = "unavailable"
SOURCE_INVALID_INPUT = "invalid-input"

#: A snapshot of the slug -> claiming-`uc-`-ids mapping, plus whether the read
#: completed and, when it did not, why. Returned as a tuple (not a model) because
#: it is what `core.ttl_cache` stores, and `should_cache` has to read element [1].
ScopeMapSnapshot = Tuple[Dict[str, List[str]], bool, str]

#: The same shape for the declared-governance read: `(uc-id -> DeclaredGovernance, live,
#: note)`. A tuple for the same reason - `should_cache` reads element [1].
GovernanceMapSnapshot = Tuple[Dict[str, DeclaredGovernance], bool, str]


def _as_int(value: Any) -> Optional[int]:
    """Coerce a DynamoDB number to int, or None.

    DynamoDB hands numbers back as `Decimal`, and a declared autonomy level of
    `Decimal('3')` would fail an `int` field and 422 the whole fleet response. None rather
    than 0 on a bad value: 0 is not a valid autonomy level and would read as a measured
    one.
    """
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


#: Fields on `DeclaredGovernance` that are NOT operator declarations. Hand-listed because
#: there is no mark on the model distinguishing them, and listing the EXCLUSIONS is the safe
#: direction: a field added to the model and forgotten here is counted as a declaration
#: (correct for every new declarable field), whereas an inclusion list would silently drop
#: it. `tests/` asserts every name here still exists on the model, so a rename cannot leave
#: a stale entry quietly widening the set.
#:
#:   use_case_id            the identity, not an attribute of it
#:   name, status           set by the Plan form on every record, so counting them would
#:                          make `declared` equal the record count and say nothing
#:   go_no_go, risk_score   COMPUTED from the scoring model, not declared - and both are
#:                          non-null on an entirely unscored record (risk 9, 'CONDITIONAL
#:                          GO'), which is the defect `scoring_is_default` exists to expose
_NON_DECLARED_FIELDS = frozenset(
    {"use_case_id", "name", "status", "go_no_go", "risk_score"}
)

#: Every field that represents something an operator DECLARED, derived from the model.
#: Derived rather than retyped so adding a declaration to `DeclaredGovernance` cannot leave
#: the published `declared` count understating it.
DECLARABLE_GOVERNANCE_FIELDS: Tuple[str, ...] = tuple(
    field_name
    for field_name in DeclaredGovernance.model_fields
    if field_name not in _NON_DECLARED_FIELDS
)


def _declares_anything(governance: DeclaredGovernance) -> bool:
    """True when at least one declarable attribute carries a value.

    Falsy covers all three of None, "" and [] - and that is correct for a COUNT: none of
    the three is a declaration. It does not mean the three are interchangeable elsewhere;
    `DeclaredGovernance` documents why a consumer must still read the snapshot's `live`
    flag before reading a None as an absence.
    """
    return any(
        getattr(governance, field_name, None)
        for field_name in DECLARABLE_GOVERNANCE_FIELDS
    )


def _as_declared_list(value: Any) -> Optional[List[str]]:
    """Read a multi-valued declaration off a raw blob. None for undeclared, never [].

    FOUR inputs that must NOT be allowed to diverge, because three of them mean the same
    thing and only one is a declaration:

      * key absent, `None`, `[]`                 -> None. NOT DECLARED.
      * a list of strings                        -> that list, blanks dropped.
      * `["none-apply"]`                         -> itself. DECLARED, and none apply. It is
                                                    an ordinary term, so it needs no special
                                                    case here; it is named only because
                                                    folding it to None would destroy the one
                                                    state this field exists to express.
      * anything else (a string, a dict, a number) -> None.

    An empty list folds to None rather than surviving as `[]`. The write path never stores
    one, so a `[]` in a blob is a hand edit or an older shape, and reading it as "assessed,
    and none apply" would credit the record with a determination nobody made - the
    conservative direction, and the same reasoning as `body.get(...) or None` on the scalar
    fields above.

    NOT re-validated against the vocabulary. The write path in
    `core/use_case_declarations.py` is the authority on legal terms; raising here would let
    one hand-edited record blank the whole fleet's governance, and this function is reached
    from a scan over every use case.
    """
    if not isinstance(value, (list, tuple)):
        return None
    terms = [item.strip() for item in value if isinstance(item, str) and item.strip()]
    return terms or None


class UseCaseScopeResolver:
    """Resolves Foundry slugs to `uc-` anchor ids off the prioritization table.

    Construction matches PrioritizationService/BusinessCaseService byte for byte -
    `(table_name, region)` with an eager `boto3.resource` - because this reads the
    same table those two write, and a second construction shape for one table is
    how a region drift gets introduced.
    """

    CACHE_TTL_SECONDS: float = 60.0

    #: The prioritization table's partition-key prefix for a use case record. The
    #: scan filters on it so a uniqueness marker (`UCSLUG#<slug>`) or any other
    #: non-use-case item in the same table is never parsed as a use case.
    PK_PREFIX = "USECASE#"

    def __init__(self, table_name: str, region: str = "us-east-1") -> None:
        self.table_name = table_name
        self.region = region
        self._dynamodb = aws_clients.resource("dynamodb", region)
        self.table = self._dynamodb.Table(table_name)

    # ── the one method that touches DynamoDB ─────────────────────────────────

    def slug_map(self) -> ScopeMapSnapshot:
        """`(slug -> [claiming uc- ids], live, note)`, cached for CACHE_TTL_SECONDS.

        Read through `core.ttl_cache` with `should_cache=lambda r: r[1]`, so an
        UNREADABLE table is never cached: a fixed IAM grant or a provisioned table
        takes effect on the next call instead of being frozen out for a minute.

        ── the returned value is the cache's own object ──
        Per ttl_cache's IMMUTABILITY CONTRACT a hit hands back the dict the cache
        still holds. Callers read it and build a NEW `ScopeResolution`; nothing in
        this module mutates the mapping or its lists.
        """
        key = f"ucscope:slugmap:{self.table_name}"
        snapshot, _cached_at = get_or_load(
            key,
            self.CACHE_TTL_SECONDS,
            self._load_slug_map,
            should_cache=lambda r: r[1],
        )
        return snapshot

    def governance_map(self) -> GovernanceMapSnapshot:
        """`(uc-id -> DeclaredGovernance, live, note)`, cached for CACHE_TTL_SECONDS.

        Same honest-degrade contract as `slug_map`: `live` is False only when the table
        could not be READ, and a caller must keep that apart from a use case that simply
        declares nothing. The first means the agent's governance attributes are UNKNOWN;
        the second means they were measured as undeclared. The fleet aggregation publishes
        `not determined` for both but must not report the first as live.

        Unlike `_load_slug_map` this DOES parse the `data` blob, because the declared
        governance attributes are not promoted to top-level attributes. That costs nothing
        in import terms - it reads raw dict keys, never `models.prioritization` - and it
        means a use case written before those fields existed simply yields None for them,
        which is the correct answer rather than a migration requirement.
        """
        key = f"ucscope:govmap:{self.table_name}"
        snapshot, _cached_at = get_or_load(
            key,
            self.CACHE_TTL_SECONDS,
            self._load_governance_map,
            should_cache=lambda r: r[1],
        )
        return snapshot

    def _load_governance_map(self) -> GovernanceMapSnapshot:
        """Scan the prioritization table for each use case's declared governance."""
        out: Dict[str, DeclaredGovernance] = {}
        scan_kwargs: Dict[str, object] = {
            "FilterExpression": Attr("pk").begins_with(self.PK_PREFIX),
            # `data` is a DynamoDB reserved word, so it has to be aliased even in a
            # projection - an unaliased ProjectionExpression of "data" raises
            # ValidationException rather than returning nothing, which would have
            # presented as UNAVAILABLE for every use case.
            "ProjectionExpression": "use_case_id, #d",
            "ExpressionAttributeNames": {"#d": "data"},
        }
        try:
            while True:
                resp = self.table.scan(**scan_kwargs)
                for item in resp.get("Items", []):
                    uc_id = normalize_uc_id(item.get("use_case_id"))
                    if not uc_id:
                        continue
                    try:
                        body = json.loads(item["data"]) if item.get("data") else {}
                    except (KeyError, TypeError, ValueError):
                        # A single unparseable record must not blank the whole fleet's
                        # governance. It yields an all-None entry, i.e. "declares nothing",
                        # which is indistinguishable to a caller from a record that
                        # genuinely declares nothing - and that is the conservative
                        # direction here.
                        logger.warning("Use case %s has an unparseable data blob", uc_id)
                        body = {}
                    computed = body.get("computed") or {}
                    out[uc_id] = DeclaredGovernance(
                        use_case_id=uc_id,
                        name=body.get("name") or None,
                        business_owner=(body.get("business_owner") or None),
                        technical_owner=(body.get("technical_owner") or None),
                        status=body.get("status") or None,
                        go_no_go=(computed.get("go_no_go") or computed.get("gate") or None),
                        risk_score=_as_int(computed.get("risk_score")),
                        deployment_environment=body.get("deployment_environment") or None,
                        autonomy_scope_level=_as_int(body.get("autonomy_scope_level")),
                        # The four declarations REQ-03 / REQ-04 / REQ-06 / REQ-08 read.
                        # Read key by key off the blob, like everything above, so a record
                        # written before any one of them existed yields None for that one
                        # and keeps its other declarations - which is why these are four
                        # keys and not one nested object.
                        selected_model_id=body.get("selected_model_id") or None,
                        deployment_regions=_as_declared_list(
                            body.get("deployment_regions")
                        ),
                        data_classifications=_as_declared_list(
                            body.get("data_classifications")
                        ),
                        regulatory_frameworks=_as_declared_list(
                            body.get("regulatory_frameworks")
                        ),
                    )
                lek = resp.get("LastEvaluatedKey")
                if not lek:
                    break
                scan_kwargs["ExclusiveStartKey"] = lek
        except (ClientError, BotoCoreError) as e:
            code = self._error_code(e)
            note = (
                f"Declared governance unavailable: {self.table_name} in {self.region} "
                f"raised {code}; all {len(DECLARABLE_GOVERNANCE_FIELDS)} declared "
                "governance attributes are UNKNOWN for every agent, not undeclared."
            )
            logger.warning(
                "Use-case governance map unreadable: table=%r region=%s code=%s: %s",
                self.table_name, self.region, code, e,
            )
            return {}, False, note

        # EVERY declarable attribute, and it has to stay every one of them. The note below
        # publishes this as "N declare at least one governance attribute", so a field left
        # out of this predicate makes the note UNDERSTATE - a use case that declares only a
        # model would be counted as declaring nothing, and the understatement is invisible
        # because the number is plausible either way. `tests/` asserts this tuple against
        # DeclaredGovernance's own declarable field set rather than against a hand-typed
        # list, so a field added to the model and forgotten here goes red.
        declared = sum(1 for g in out.values() if _declares_anything(g))
        return (
            out,
            True,
            f"{len(out)} registered use case(s) read; {declared} declare at least one "
            "governance attribute.",
        )

    def invalidate(self) -> None:
        """Drop the cached mappings so the next resolve re-reads the table.

        For write paths that have just changed a use case's `foundry_slug` or its declared
        governance and must not serve the old answer for up to a minute. Both keys are
        dropped together: a single use-case write can change either, and remembering which
        is a bug waiting to happen.
        """
        invalidate(f"ucscope:slugmap:{self.table_name}")
        invalidate(f"ucscope:govmap:{self.table_name}")

    def _load_slug_map(self) -> ScopeMapSnapshot:
        """Scan the prioritization table for promoted `use_case_id` / `foundry_slug`.

        Reads ONLY those two PROMOTED top-level attributes and deliberately does
        not `json.loads` the `data` blob, which is what keeps this module free of
        the `models.prioritization` import cycle. Note the consequence, because it
        is not obvious: `PrioritizationService._from_item` reconstructs a use case
        from `data` alone, so the promoted attrs are write-only derived duplicates.
        A record whose blob carries a `foundry_slug` but which was written before
        the promotion line existed is invisible here until its next normal re-put.
        That is a visible-as-unmapped state (outcome 2), never a wrong join.
        """
        mapping: Dict[str, List[str]] = {}
        scan_kwargs: Dict[str, object] = {
            "FilterExpression": Attr("pk").begins_with(self.PK_PREFIX),
            "ProjectionExpression": "use_case_id, foundry_slug",
        }
        try:
            while True:
                resp = self.table.scan(**scan_kwargs)
                for item in resp.get("Items", []):
                    uc_id = normalize_uc_id(item.get("use_case_id"))
                    slug = normalize_foundry_slug(item.get("foundry_slug"))
                    if not uc_id or not slug:
                        continue
                    claims = mapping.setdefault(slug, [])
                    if uc_id not in claims:
                        claims.append(uc_id)
                lek = resp.get("LastEvaluatedKey")
                if not lek:
                    break
                scan_kwargs["ExclusiveStartKey"] = lek
        except (ClientError, BotoCoreError) as e:
            code = self._error_code(e)
            note = (
                f"Scope mapping unavailable: {self.table_name} in {self.region} raised "
                f"{code}; attribution is UNKNOWN, not absent."
            )
            # Named at WARNING with the classification, because the operator's next
            # action differs entirely: a denial is our IAM gap, a missing table is a
            # provisioning gap, and the message alone cannot be used to tell them
            # apart (see govern_data_source_probes: read the code, not the text).
            logger.warning(
                "Use-case scope mapping unreadable (%s): table=%r region=%s code=%s: %s",
                self._classify(code), self.table_name, self.region, code, e,
            )
            return {}, False, note

        # Deterministic claimant order so a CONFLICT note reads the same every time
        # rather than varying with DynamoDB's scan order.
        for claims in mapping.values():
            claims.sort()
        return mapping, True, ""

    @staticmethod
    def _error_code(exc: Exception) -> str:
        """Structured error code for an AWS failure - never the message text.

        `ClientError` carries a contractual code; a `BotoCoreError` (no endpoint, no
        credentials, connection reset) has none, so its class name is the most
        specific stable token available.
        """
        if isinstance(exc, ClientError):
            return exc.response.get("Error", {}).get("Code", "") or type(exc).__name__
        return type(exc).__name__

    @staticmethod
    def _classify(code: str) -> str:
        """'access-denied' / 'table-not-found' / 'error' from the structured code."""
        if code in DENIAL_CODES:
            return "access-denied"
        if code == "ResourceNotFoundException":
            return "table-not-found"
        return "error"

    # ── resolution ───────────────────────────────────────────────────────────

    def resolve_slug(self, slug: Optional[str]) -> ScopeResolution:
        """Resolve one Foundry slug. Always returns; never raises for a miss."""
        normalized = normalize_foundry_slug(slug)
        if not normalized:
            return self._invalid_input()
        return self.resolve_slug_in(normalized, self.slug_map())

    def resolve_slugs(self, slugs: Iterable[Optional[str]]) -> Dict[str, ScopeResolution]:
        """Resolve a batch with exactly ONE `slug_map()` call for the whole batch.

        Keyed by the NORMALIZED slug, one entry per distinct normalized input.
        Inputs that normalize to nothing are keyed by `""`. Every input is
        represented: a dropped key is how a row loses attribution silently, so the
        caller can always look up what it passed in.
        """
        keys = [normalize_foundry_slug(s) or "" for s in slugs]
        distinct = list(dict.fromkeys(keys))
        out: Dict[str, ScopeResolution] = {}
        # No DynamoDB call at all when nothing in the batch is even a slug.
        snapshot = self.slug_map() if any(distinct) else ({}, True, "")
        for key in distinct:
            out[key] = self._invalid_input() if not key else self.resolve_slug_in(key, snapshot)
        return out

    def resolve_slug_in(self, slug: Optional[str], snapshot: ScopeMapSnapshot) -> ScopeResolution:
        """Resolve one slug against an ALREADY-FETCHED snapshot.

        Exists for callers that have to key a cache on the mapping. They need the
        fingerprint of the mapping and the per-row resolutions to come from the SAME
        snapshot; letting each row re-enter `slug_map()` allows the 60s TTL to roll
        between the two and cache a response under a fingerprint that does not
        describe it. This is also the single implementation of the four outcomes -
        `resolve_slug` and `resolve_slugs` both funnel through here so the semantics
        cannot drift between the one-shot and batch paths.
        """
        normalized = normalize_foundry_slug(slug)
        if not normalized:
            return self._invalid_input()

        mapping, live, note = snapshot
        if not live:
            # Outcome 4. The note names the table, the region and the error code; the
            # slug is carried in `slug`. `use_case_id` is None and the caller must NOT
            # report the record as unattributed - that is outcome 2's claim, not this one's.
            return ScopeResolution(
                slug=normalized, use_case_id=None, live=False,
                source=SOURCE_UNAVAILABLE, note=note,
            )

        claims = mapping.get(normalized) or []
        if len(claims) == 1:
            # Outcome 1.
            return ScopeResolution(
                slug=normalized, use_case_id=claims[0], live=True,
                source=SOURCE_TABLE, note="",
            )
        if len(claims) > 1:
            # Outcome 3. Refusing is the point - see the module docstring.
            logger.warning(
                "Foundry slug %r is claimed by %d use cases (%s); refusing to attribute it.",
                normalized, len(claims), ", ".join(claims),
            )
            return ScopeResolution(
                slug=normalized, use_case_id=None, live=True, source=SOURCE_TABLE,
                note=(
                    f"Foundry slug '{normalized}' is claimed by {len(claims)} use cases "
                    f"({', '.join(claims)}); refusing to pick one."
                ),
            )
        # Outcome 2. live=True is load-bearing: the ABSENCE was measured.
        return ScopeResolution(
            slug=normalized, use_case_id=None, live=True, source=SOURCE_TABLE,
            note=(
                f"Foundry slug '{normalized}' is not claimed by any registered use case; "
                "records carrying it are unattributed, not unscoped."
            ),
        )

    @staticmethod
    def _invalid_input() -> ScopeResolution:
        """No slug was supplied. Distinct from every table-read outcome, and free."""
        return ScopeResolution(
            slug="", use_case_id=None, live=False,
            source=SOURCE_INVALID_INPUT, note="No Foundry slug supplied.",
        )


def get_scope_resolver() -> UseCaseScopeResolver:
    """Process-wide resolver singleton. The ONLY place the wiring is written.

    Held by `aws_clients.process_cached`, which supplies the lock this used to own
    explicitly - it is called off request threads (the spend-aggregator sync, deployment
    hooks) where two initialisers can genuinely race, and `process_cached` serialises the
    store while building outside the lock.

    It also supplies the part the hand-rolled singleton could not: `UseCaseScopeResolver`
    RETAINS its DynamoDB resource (`self._dynamodb`), so under an assumed role a
    process-lifetime instance keeps presenting the expired session and every slug
    resolution starts failing about 50 minutes in - on a deployment that worked all along,
    because the ambient path has no such boundary. Keying on the credential epoch turns a
    rotation into an ordinary cache miss. See `core.aws_clients.credential_epoch`.
    """

    def _build() -> UseCaseScopeResolver:
        return UseCaseScopeResolver(
            table_name=settings.PRIORITIZATION_TABLE_NAME,
            region=region_config.table_region("PRIORITIZATION"),
        )

    return aws_clients.process_cached("use_case_scope_resolver:get_scope_resolver", _build)
