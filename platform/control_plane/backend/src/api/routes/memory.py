"""Bedrock AgentCore Memory API routes.

Thin wrapper over `bedrock-agentcore-control:{Create,Get,Update,Delete,List}Memory`
so the UI can surface Memory as a first-class Build primitive.

v1 scope:
  * list / get / create / update / delete a memory instance
  * strategy list is the canonical set from the AgentCore docs

Memory instances created here are addressable by ARN; the Harness Create
wizard picks from this catalog instead of always spinning up managed memory.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from botocore.exceptions import ClientError
from fastapi import APIRouter, HTTPException, Depends as RBACDepends
from pydantic import BaseModel, Field

from core import aws_clients
from core.aws_paging import denial_note, paginate_bounded
from core.config import settings
from core.rbac import Role, require_role
from core.security_utils import mask_aws_error, sanitize_error_message
from core.ttl_cache import get_or_load

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/memory", tags=["memory"])

# ── PAGE SIZE, BOUND AND TTL FOR THE MEMORY LIST ─────────────────────────────────────
#
# `bedrock-agentcore-control:ListMemories.maxResults` caps at 100 - read off the botocore
# service model on 1.43.118, generated from the service's own API spec. The call passed no
# page size and no token at all, so the service chose the page AND the first page was the
# whole answer.
_MEMORY_PAGE_SIZE = 100

# Item ceiling. Exceeding it is disclosed as truncation from the paginator's own
# resume_token (never from comparing a length against the cap) and degrades to live=False.
_MEMORY_MAX = 2000

# AWS error codes meaning "AgentCore has no memory resource here", which is a MEASURED
# zero rather than a failed read. Keeping them out of the failure bucket is what lets a
# region that legitimately has no memory still produce a cacheable live=True response -
# otherwise the surface is permanently uncacheable and permanently badged degraded.
_ABSENT_CODES = frozenset({"ResourceNotFoundException", "NotFoundException"})

# Cache TTL. Memory instances are created by an operator through this same UI or by IaC,
# so the list changes at human cadence, not machine cadence. 300s matches the AgentCore
# inventory TTL next door (govern_agentcore_service.py, _TTL=300) for the same reason, and
# the create/update/delete handlers in this module are the only writers - they are POST /
# PUT / DELETE and so cannot be served from this entry.
#
# `get_or_load` sets expiry on a FRESH LOAD ONLY, so a hit does not extend it; and
# `should_cache` keeps a partial list out of the shared cache. NOT added to
# core/cache_prewarm.py: this is a Build-surface demand path, not a dashboard read, so a
# warm row would spend sweep budget on an endpoint no dashboard loads.
_MEMORY_TTL = 300


def _control():
    # process_cached, not a module-level global: the client is built through
    # core.aws_clients, so under a scoped role it holds assumed credentials STATICALLY
    # and a process-lifetime memo starts raising ExpiredToken ~50 minutes in.
    return aws_clients.process_cached(
        "memory:agentcore-control",
        lambda: aws_clients.client("bedrock-agentcore-control", settings.AWS_REGION),
    )


# ─── Shapes ─────────────────────────────────────────────────────────────────


# EPISODIC is documented in the AgentCore harness docs but not yet exposed
# in the standalone CreateMemory API. Ship the three that work today.
AVAILABLE_STRATEGIES = ["SEMANTIC", "SUMMARIZATION", "USER_PREFERENCE"]


class MemoryCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    description: Optional[str] = None
    event_expiry_duration: int = Field(default=30, ge=1, le=365, description="Days to retain short-term events.")
    strategies: List[str] = Field(default_factory=lambda: ["SEMANTIC", "SUMMARIZATION"])


class MemoryUpdateRequest(BaseModel):
    description: Optional[str] = None
    event_expiry_duration: Optional[int] = Field(default=None, ge=1, le=365)


def _summarize(m: Dict[str, Any]) -> Dict[str, Any]:
    """Collapse a full Memory response into a UI-shaped card row."""
    return {
        "memory_id": m.get("memoryId") or m.get("id"),
        "memory_arn": m.get("memoryArn") or m.get("arn"),
        "name": m.get("name"),
        "description": m.get("description") or "",
        "status": m.get("status"),
        "strategies": [
            (s.get("type") or s.get("strategyType") or "").upper()
            for s in (m.get("strategies") or [])
            if isinstance(s, dict)
        ],
        "event_expiry_duration": m.get("eventExpiryDuration"),
        "created_at": _isoformat(m.get("createdAt")),
        "updated_at": _isoformat(m.get("updatedAt")),
    }


def _isoformat(v: Any) -> str:
    if v is None:
        return ""
    if hasattr(v, "isoformat"):
        try:
            return v.isoformat()
        except Exception:
            return str(v)
    return str(v)


# ─── Routes ─────────────────────────────────────────────────────────────────


@router.get("/strategies")
async def list_strategies(_=RBACDepends(require_role(Role.VIEWER))):
    """Static list of built-in strategies. Frontend consumes this for the wizard."""
    return {
        "strategies": [
            {"id": "SEMANTIC",        "label": "Semantic",        "description": "Extract factual knowledge for retrieval via semantic search."},
            {"id": "SUMMARIZATION",   "label": "Summarization",   "description": "Running conversation summaries scoped by actor + session."},
            {"id": "USER_PREFERENCE", "label": "User Preference", "description": "Capture user preferences expressed during conversations."},
        ]
    }


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/list")
def list_memories(_=RBACDepends(require_role(Role.VIEWER))):
    """List every memory instance in this account/region — paged, cached, disclosed.

    Four defects, all fixed here:

    **No pagination.** `list_memories()` was one call and its first page was reported as
    "every memory instance in this account/region" - the docstring said so in those words.
    `bedrock-agentcore-control:ListMemories.maxResults` caps at 100 (botocore service
    model, 1.43.118) and the operation IS paginable (`can_paginate` is True, verified), so
    the only thing standing between this and a correct list was reading the token. The old
    docstring acknowledged the gap - "revisit with pagination + parallelism if that
    changes" - which is a bet that the account stays small, made on a surface whose job is
    to tell you how big the account is.

    **An N+1 whose failures were merged, not counted.** `GetMemory` runs once per row to
    hydrate name/description/strategies. When one was refused, the handler appended
    `_summarize(r)` - the un-hydrated summary - into the same list as the fully read rows,
    so a row with no name sat beside complete ones with nothing distinguishing them. That
    is the "partial read published as complete" defect: the row is in the output AND in
    the failure log at once. Unhydrated rows are now EXCLUDED and counted.

    **A raw botocore message in the response body.** `return {"memories": [],
    "warning": str(e)}` published the AWS error text to the browser. A denied
    `ClientError` message quotes the calling principal's own
    `assumed-role/<role>/<session>` ARN and the resource ARN, so this leaked the account
    id on every failure. The response now carries the error CODE only.

    **No cache.** Every request re-walked the list and re-ran the whole GetMemory fan-out.
    """
    result, _cached_at = get_or_load(
        f"memory:list:{settings.AWS_REGION}",
        _MEMORY_TTL,
        _load_memories,
        should_cache=lambda r: r["live"],
    )
    return result


def _load_memories() -> Dict[str, Any]:
    """Live loader. Rows whose GetMemory enrichment failed are EXCLUDED, not merged."""
    client = _control()
    read = paginate_bounded(
        client, "list_memories", "memories",
        page_size=_MEMORY_PAGE_SIZE, max_items=_MEMORY_MAX,
    )
    if read.failed and read.error_code not in _ABSENT_CODES:
        # The list itself did not answer. An empty list here is an artifact of the
        # failure, never a measurement, so it ships live=False and is not cached.
        logger.warning(
            "ListMemories is UNMEASURED (%s); %d partial row(s) discarded.",
            read.failure_reason, len(read.items),
        )
        return {
            "memories": [],
            "live": False,
            "source": "unavailable-fallback",
            # The CODE, not the message. See the handler docstring.
            "note": denial_note("The AgentCore memory list", read),
            "attempted": 0, "measured": 0, "unmeasured": 0,
        }

    # `memories` is the ONLY result key. The previous code read
    # `resp.get("memories") or resp.get("memorySummaries")`, and `memorySummaries` does not
    # exist: verified against the service model on botocore 1.43.118, where
    # `ListMemories.output_shape` has exactly two members, `memories` and `nextToken`. So
    # that fallback could never fire, and re-reading the list to honour it would spend a
    # second HTTP call per request to guard a field the service cannot return - which is
    # the same "spend calls on nothing" habit this whole change is about. The paginator's
    # modelled `result_key` is `memories`, confirmed from the paginator model.
    rows = read.items

    # AWS answered definitively that there is no memory resource in this region. That is a
    # MEASURED fact contributing zero rows, NOT a failed read, so it must not be allowed to
    # reach the `live` expression below through `read.complete` - which is False for any
    # failure, absent-code included. Getting this wrong (as the first cut of this change
    # did) makes the surface permanently uncacheable and permanently badged degraded in a
    # region that simply has no memory, which is the same trap the reference Service Quotas
    # fix needed `NoSuchResourceException` carved out for.
    measured_absent = read.failed and read.error_code in _ABSENT_CODES

    enriched: List[Dict[str, Any]] = []
    unmeasured: List[str] = []
    codes: set = set()

    for r in rows:
        mid = r.get("memoryId") or r.get("id")
        if not mid:
            # No id means GetMemory cannot be attempted at all, so this row can never be
            # hydrated. It is unmeasured by construction rather than by failure.
            unmeasured.append("a row with no memoryId")
            continue
        try:
            full = client.get_memory(memoryId=mid)
            enriched.append(_summarize((full or {}).get("memory") or full or r))
        except ClientError as get_err:
            # EXCLUDED, not merged. Appending the un-hydrated summary put a nameless row
            # beside complete ones with no way to tell them apart.
            code = (get_err.response.get("Error") or {}).get("Code") or "ClientError"
            codes.add(code)
            unmeasured.append(f"{mid} ({code})")
            logger.warning(
                "bedrock-agentcore:GetMemory %s failed (%s): %s; the row is EXCLUDED "
                "rather than shown un-hydrated.",
                mid, code, mask_aws_error(str(get_err)),
            )

    # `attempted` is the number of rows the LIST walk returned, counted independently of
    # the two outcome buckets. Deriving it as `len(enriched) + len(unmeasured)` would make
    # the assert below restate its own inputs - it could never fail, which is worse than
    # no assert because it reads like a guard.
    attempted = len(rows)
    # Three buckets, never two. This now genuinely tests the partition: a row that is
    # neither enriched nor recorded as unmeasured fails here.
    assert len(enriched) + len(unmeasured) == attempted, (
        f"memory row buckets do not partition: {len(enriched)} measured + "
        f"{len(unmeasured)} unmeasured != {attempted} attempted"
    )

    notes: List[str] = []
    if measured_absent:
        notes.append(
            f"AgentCore reports no memory resource in {settings.AWS_REGION} "
            f"({read.error_code}); that is a measured zero, not a failed read."
        )
    if not read.complete and not read.failed:
        # Truncated or out of budget: the list is a floor and `read.note` says so.
        notes.append(read.note or "")
    if unmeasured:
        notes.append(
            f"{len(enriched)} of {attempted} memory instance(s) measured. GetMemory could "
            f"not be read for {', '.join(unmeasured)}, so those rows are EXCLUDED - not "
            f"shown with missing names. The list is a floor, not a total."
        )
    if not enriched and not unmeasured and not read.failed:
        notes.append(
            f"AgentCore answered for {settings.AWS_REGION} but the account holds no memory "
            "instances; that is a measured zero, not a failed read."
        )

    return {
        "memories": enriched,
        # A FLOOR: True only when the list was fully read - either walked to the end, or
        # answered with a definitive "no such resource" - AND every row hydrated.
        "live": (read.complete or measured_absent) and not unmeasured,
        "source": "bedrock-agentcore-control:ListMemories + GetMemory",
        "note": " ".join(n for n in notes if n) or None,
        "attempted": attempted,
        "measured": len(enriched),
        "unmeasured": len(unmeasured),
    }


@router.get("/{memory_id}")
def get_memory(memory_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    try:
        resp = _control().get_memory(memoryId=memory_id)
        return _summarize(resp.get("memory") or resp)
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code in ("ResourceNotFoundException", "NotFoundException"):
            raise HTTPException(status_code=404, detail=f"Memory {memory_id} not found")
        # `str(e)` published the raw botocore message to the browser. A denied message
        # quotes the calling principal's own assumed-role ARN and the resource ARN, so
        # this leaked the account id on every failure. The CODE is the actionable part and
        # carries nothing sensitive; sanitize_error_message is the response-side helper
        # (mask_aws_error is for logs, which keep the full text).
        logger.error("get_memory %s failed: %s", memory_id, mask_aws_error(str(e)))
        raise HTTPException(
            status_code=500,
            detail=f"GetMemory failed: {code or sanitize_error_message(str(e))}",
        )


@router.post("", status_code=201)
def create_memory(req: MemoryCreateRequest, _=RBACDepends(require_role(Role.OPERATOR))):
    """Create an AgentCore Memory instance.

    Wire format notes (verified against boto3 bedrock-agentcore-control):
    * The parameter is `memoryStrategies` (not `strategies`).
    * Each strategy is a typed object keyed by kind — `semanticMemoryStrategy`,
      `summaryMemoryStrategy`, `userPreferenceMemoryStrategy`,
      `customMemoryStrategy` — and every object requires its own `name`.
      There is no `EPISODIC` in the SDK yet, though it's documented; we
      reject it with a clear error until AWS ships the shape.
    """
    bad = [s for s in req.strategies if s not in AVAILABLE_STRATEGIES]
    if bad:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported strategies: {bad}. Allowed: {AVAILABLE_STRATEGIES}",
        )

    # Translate the UI-friendly strategy identifiers into the wire shape.
    strategy_key_by_id = {
        "SEMANTIC":         "semanticMemoryStrategy",
        "SUMMARIZATION":    "summaryMemoryStrategy",
        "USER_PREFERENCE":  "userPreferenceMemoryStrategy",
    }
    unsupported = [s for s in req.strategies if s not in strategy_key_by_id]
    if unsupported:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Strategy not yet supported by the AgentCore SDK: {unsupported}. "
                f"Supported today: {list(strategy_key_by_id)}"
            ),
        )
    # Strategy names must match [a-zA-Z][a-zA-Z0-9_]{0,47} (no hyphens or
    # dots, max 48 chars). We derive per-strategy names by concatenating the
    # sanitized memory name with an underscore + a short strategy suffix.
    def _sanitize(v: str) -> str:
        # Strip anything outside letters/digits/underscore; leading digit gets
        # a "m_" prefix so the name still starts with a letter.
        cleaned = "".join(c if (c.isalnum() or c == "_") else "_" for c in v)
        if not cleaned:
            cleaned = "memory"
        if not cleaned[0].isalpha():
            cleaned = f"m_{cleaned}"
        return cleaned
    strategy_suffix_by_id = {
        "SEMANTIC":        "semantic",
        "SUMMARIZATION":   "summary",
        "USER_PREFERENCE": "userpref",
    }
    base = _sanitize(req.name)
    memory_strategies = []
    for s in req.strategies:
        suffix = strategy_suffix_by_id[s]
        # Reserve room for underscore + suffix within the 48-char limit.
        max_base = 48 - 1 - len(suffix)
        strategy_name = f"{base[:max_base]}_{suffix}"
        memory_strategies.append({strategy_key_by_id[s]: {"name": strategy_name}})

    kwargs: Dict[str, Any] = {
        "name": req.name,
        "eventExpiryDuration": req.event_expiry_duration,
        "memoryStrategies": memory_strategies,
    }
    if req.description:
        kwargs["description"] = req.description

    try:
        resp = _control().create_memory(**kwargs)
        return _summarize(resp.get("memory") or resp)
    except ClientError as e:
        code = (e.response.get("Error") or {}).get("Code") or ""
        logger.error("create_memory failed: %s", mask_aws_error(str(e)))
        raise HTTPException(
            status_code=500,
            detail=f"CreateMemory failed: {code or sanitize_error_message(str(e))}",
        )


@router.patch("/{memory_id}")
def update_memory(memory_id: str, req: MemoryUpdateRequest, _=RBACDepends(require_role(Role.OPERATOR))):
    kwargs: Dict[str, Any] = {"memoryId": memory_id}
    if req.description is not None:
        kwargs["description"] = req.description
    if req.event_expiry_duration is not None:
        kwargs["eventExpiryDuration"] = req.event_expiry_duration
    try:
        return _control().update_memory(**kwargs)
    except ClientError as e:
        code = (e.response.get("Error") or {}).get("Code") or ""
        logger.error("update_memory failed: %s", mask_aws_error(str(e)))
        raise HTTPException(
            status_code=500,
            detail=f"UpdateMemory failed: {code or sanitize_error_message(str(e))}",
        )


@router.delete("/{memory_id}", status_code=204)
def delete_memory(memory_id: str, _=RBACDepends(require_role(Role.OPERATOR))):
    try:
        _control().delete_memory(memoryId=memory_id)
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code in ("ResourceNotFoundException", "NotFoundException"):
            return
        logger.error("delete_memory %s failed: %s", memory_id, mask_aws_error(str(e)))
        raise HTTPException(
            status_code=500,
            detail=f"DeleteMemory failed: {code or sanitize_error_message(str(e))}",
        )
