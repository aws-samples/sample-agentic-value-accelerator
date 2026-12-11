"""Govern Knowledge Bases service — real Bedrock KB inventory, read-through + cached.

Uses bedrock-agent:ListKnowledgeBases (paginated), GetKnowledgeBase for details,
and ListDataSources per KB. Follows the govern_cost convention: honest live/source/note,
graceful live=False fallback, short TTL cache.
"""

from __future__ import annotations

import logging
import time

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from core.model_id import canonical_model_id
from core.ttl_cache import get_or_load
from core.security_utils import mask_arn, mask_aws_error
from core import aws_clients
from models.govern_knowledge_bases import (
    KnowledgeBaseDataSource,
    KnowledgeBaseSummary,
    KnowledgeBasesResponse,
)

logger = logging.getLogger(__name__)

_KB_TTL = 300  # 5 min — KBs don't change often

# ── BEDROCK AGENT PAGE SIZE: 1000 IS THE DOCUMENTED MAXIMUM, AND NOTHING SET IT ──────
#
# Both operations this file pages cap maxResults at 1000 - read off the botocore service
# model on 1.43.118, generated from the service's own API spec:
#
#     bedrock-agent:ListKnowledgeBases.maxResults  min=1 max=1000
#     bedrock-agent:ListDataSources.maxResults     min=1 max=1000
#
# Neither paginator passed a page size, so Bedrock chose. This is the widest gap between
# "what the service chooses" and "what the operation allows" of any paginator in this
# sweep - three orders of magnitude - and it is multiplied by the per-KB fan-out below.
#
# ── THE CALL COUNT, WHICH IS THE N+1 AND NOT THE PAGING ──────────────────────────────
#
# For each knowledge base this does `GetKnowledgeBase` (1 call) and then a full
# `ListDataSources` walk. At the `max_kbs=100` default that is:
#
#     ListKnowledgeBases walk     ceil(100 / page) pages   -> 1 at PageSize=1000
#     GetKnowledgeBase            100 calls                 (one per KB, unavoidable)
#     ListDataSources walks       100 walks x pages each
#
# so 200+ control-plane calls, and 1000+ if a KB has many data sources and the service
# picks a small page. NO BULK OPERATION EXISTS to collapse either leg - checked against
# the service model: `GetKnowledgeBase` takes exactly one required `knowledgeBaseId` and
# `ListDataSources` exactly one required `knowledgeBaseId`, with no batch variant of
# either. One call per KB is the floor; the page size was the defect.
#
# ── RETRIES WERE ALREADY FIRING, FOR AN UNEXPECTED REASON ────────────────────────────
#
# bedrock-agent returns `ThrottlingException` at **HTTP 429** (the shape carries
# `httpStatusCode: 429` in the service model - unusual; most json-protocol AWS services
# use 400 for this). Legacy retry mode has a `too_many_requests` rule matching ANY HTTP
# 429 regardless of error code, so legacy retried this API 4 times already - measured on
# botocore 1.43.118, one case per fresh process: legacy = 5 HTTP attempts, standard
# max_attempts=5 = 6. The "legacy never retries throttles" finding from the Service Quotas
# fix does NOT replicate here, and the fix is the page size and the honest degrade.
_KB_PAGE_SIZE = 1000


class GovernKnowledgeBasesService:
    def __init__(self, region: str = "us-east-1"):
        self.region = region
        self._agent = None

    def _client(self):
        if self._agent is None:
            self._agent = aws_clients.client("bedrock-agent", self.region)
        return self._agent

    def _load_knowledge_bases(self, max_kbs: int) -> KnowledgeBasesResponse:
        """Live loader — called by get_or_load on cache miss.

        THE PER-KB ENRICHMENT FAILURES ARE COUNTED, not swallowed. Both inner `except`
        blocks used to be `logger.debug` - off in every deployed configuration - and then
        fell through to append the row anyway with whatever defaults it had. The effect was
        a partial read published as a complete one, in two separate ways:

          * A denied `ListDataSources` left `data_sources=[]`, so `data_source_count` read
            0 and `total_data_sources` silently understated the estate, under `live=True`.
            Zero data sources and "we could not ask how many data sources" are different
            facts and the response could not tell them apart.
          * A denied `GetKnowledgeBase` left `embedding_model` and `storage_type` as None,
            so the KB vanished from `by_storage_type` and `by_embedding_model` - shrinking
            the DENOMINATOR of both breakdowns rather than appearing in them as unknown.

        Neither left a trace anywhere. They are now counted and disclosed, and `live` is a
        FLOOR: True only when every KB was enriched completely. The KB rows themselves are
        still returned, because the LIST walk genuinely succeeded and dropping them would
        lose measured data - but the counts derived from the failed enrichments are
        declared floors rather than totals.
        """
        client = self._client()
        kbs: list[KnowledgeBaseSummary] = []
        by_storage: dict[str, int] = {}
        by_model: dict[str, int] = {}
        total_ds = 0
        # KBs whose GetKnowledgeBase failed: their storage type and embedding model are
        # UNKNOWN, so they are absent from both breakdowns and that absence is disclosed.
        detail_failures: list[str] = []
        # KBs whose ListDataSources failed: their data-source count is UNKNOWN, not zero.
        ds_failures: list[str] = []
        # The AWS error codes behind the above, so the note names a grant rather than
        # committing to one of three possible causes. Codes only; never the message tail.
        failure_codes: set[str] = set()

        def _code(exc: BaseException) -> str:
            response = getattr(exc, "response", None)
            if isinstance(response, dict):
                code = (response.get("Error") or {}).get("Code")
                if code:
                    return str(code)
            return type(exc).__name__

        try:
            paginator = client.get_paginator("list_knowledge_bases")
            for page in paginator.paginate(
                # PageSize is the operation's documented maximum (1000). See
                # _KB_PAGE_SIZE: omitting it let Bedrock choose, and the choice was then
                # multiplied by the per-KB fan-out below.
                PaginationConfig={"MaxItems": max_kbs, "PageSize": _KB_PAGE_SIZE}
            ):
                for summary in page.get("knowledgeBaseSummaries", []):
                    kb_id = summary.get("knowledgeBaseId", "")
                    name = summary.get("name", kb_id)
                    status = summary.get("status", "")
                    created = summary.get("createdAt")
                    updated = summary.get("updatedAt")

                    # Enrich with GetKnowledgeBase details
                    embedding_model = None
                    storage_type = None
                    description = None
                    data_sources: list[KnowledgeBaseDataSource] = []

                    try:
                        detail = client.get_knowledge_base(knowledgeBaseId=kb_id)
                        kb_detail = detail.get("knowledgeBase", {})
                        description = kb_detail.get("description")

                        # Embedding model
                        kbc = kb_detail.get("knowledgeBaseConfiguration", {})
                        vec_cfg = kbc.get("vectorKnowledgeBaseConfiguration", {})
                        model_arn = vec_cfg.get("embeddingModelArn", "")
                        if model_arn:
                            # The local copy this replaced split an ARN on its LAST
                            # ':', so every versioned embedding model
                            # (…/amazon.titan-embed-text-v2:0) rendered as the bare
                            # string "0". canonical_model_id keeps the version.
                            embedding_model = canonical_model_id(model_arn)

                        # Storage type
                        storage = kb_detail.get("storageConfiguration", {})
                        storage_type = storage.get("type", "")

                        # Data sources
                        try:
                            ds_paginator = client.get_paginator("list_data_sources")
                            for ds_page in ds_paginator.paginate(
                                knowledgeBaseId=kb_id,
                                # MaxItems stays at 50 (the per-KB bound this surface
                                # applies); PageSize is the operation's documented maximum
                                # so those 50 arrive in ONE request instead of however
                                # many Bedrock chose.
                                PaginationConfig={
                                    "MaxItems": 50, "PageSize": _KB_PAGE_SIZE
                                },
                            ):
                                for ds_summary in ds_page.get("dataSourceSummaries", []):
                                    ds = KnowledgeBaseDataSource(
                                        data_source_id=ds_summary.get("dataSourceId", ""),
                                        name=ds_summary.get("name", ""),
                                        status=ds_summary.get("status", ""),
                                        type=ds_summary.get("type", "S3"),
                                        updated_at=ds_summary.get("updatedAt").isoformat() if ds_summary.get("updatedAt") else None,
                                    )
                                    data_sources.append(ds)
                        except (ClientError, BotoCoreError) as ds_err:
                            # WARNING, not debug, and COUNTED. At debug this was invisible
                            # in every deployed configuration, and the empty list it left
                            # behind became `data_source_count: 0` under a Live badge -
                            # indistinguishable from a KB that genuinely has none. The
                            # partial list is discarded for the same reason: a fragment of
                            # a walk is not a measurement of it.
                            ds_failures.append(kb_id)
                            failure_codes.add(_code(ds_err))
                            data_sources = []
                            logger.warning(
                                "bedrock-agent:ListDataSources for %s failed (%s): %s; "
                                "its data-source count is UNKNOWN, not zero.",
                                kb_id, _code(ds_err), mask_aws_error(str(ds_err)),
                            )

                    except (ClientError, BotoCoreError) as detail_err:
                        # WARNING, not debug, and COUNTED. Leaving storage_type and
                        # embedding_model as None removed this KB from both breakdowns
                        # instead of showing it as unknown, so the denominators shrank
                        # silently.
                        detail_failures.append(kb_id)
                        failure_codes.add(_code(detail_err))
                        logger.warning(
                            "bedrock-agent:GetKnowledgeBase %s failed (%s): %s; its "
                            "storage type and embedding model are UNMEASURED.",
                            kb_id, _code(detail_err), mask_aws_error(str(detail_err)),
                        )

                    # Track counts
                    if storage_type:
                        by_storage[storage_type] = by_storage.get(storage_type, 0) + 1
                    if embedding_model:
                        by_model[embedding_model] = by_model.get(embedding_model, 0) + 1
                    total_ds += len(data_sources)

                    kbs.append(
                        KnowledgeBaseSummary(
                            knowledge_base_id=kb_id,
                            name=name,
                            status=status,
                            description=description,
                            embedding_model_arn=embedding_model,
                            storage_type=storage_type,
                            created_at=created.isoformat() if created else None,
                            updated_at=updated.isoformat() if updated else None,
                            data_source_count=len(data_sources),
                            data_sources=data_sources,
                        )
                    )

            active = sum(1 for kb in kbs if kb.status == "ACTIVE")

            attempted = len(kbs)
            # A KB is fully measured only when BOTH enrichment legs answered. The two
            # failure lists can overlap (a denial usually hits both), so the union is what
            # the partition is built on rather than the sum.
            unmeasured_ids = set(detail_failures) | set(ds_failures)
            n_unmeasured = len(unmeasured_ids)
            # Counted off the rows, NOT as `attempted - n_unmeasured`. Subtracting would
            # make the assert below restate its own inputs: it could never fail, which is
            # worse than no assert because it reads like a guard. Derived independently,
            # it catches a failure recorded for an id that never made it into `kbs`.
            n_measured = sum(
                1 for kb in kbs if kb.knowledge_base_id not in unmeasured_ids
            )
            # Three buckets, never two, and asserted rather than assumed: a future branch
            # that records a failure without adding its id here would otherwise shrink the
            # denominator and make the surface read fully measured.
            assert n_measured + n_unmeasured == attempted, (
                f"knowledge-base buckets do not partition: {n_measured} measured + "
                f"{n_unmeasured} unmeasured != {attempted} attempted"
            )

            notes: list[str] = []
            codes = f" ({', '.join(sorted(failure_codes))})" if failure_codes else ""
            if ds_failures:
                notes.append(
                    f"Data sources could not be listed for {len(ds_failures)} of "
                    f"{attempted} knowledge base(s){codes}; those show a data-source count "
                    f"of 0 because the count is UNKNOWN, not because they have none, so "
                    f"total_data_sources ({total_ds}) is a FLOOR."
                )
            if detail_failures:
                notes.append(
                    f"GetKnowledgeBase was refused for {len(detail_failures)} of "
                    f"{attempted} knowledge base(s){codes}; their storage type and "
                    f"embedding model are unmeasured, so those KBs are EXCLUDED from the "
                    f"by_storage_type and by_embedding_model breakdowns rather than "
                    f"counted as unknown."
                )
            if not kbs:
                notes.append(
                    f"Bedrock answered for {self.region} but the account holds no "
                    "knowledge bases; that is a measured zero, not a failed read."
                )

            return KnowledgeBasesResponse(
                knowledge_bases=kbs,
                total=len(kbs),
                active=active,
                by_storage_type=by_storage,
                by_embedding_model=by_model,
                total_data_sources=total_ds,
                # A FLOOR. `live=True` was unconditional, which is what let a KB appear in
                # the returned rows AND in a silently-failed enrichment at the same time -
                # the same shape that let the Service Quotas defect publish a 0.4% sample
                # as a complete posture. An account with genuinely zero KBs still comes
                # back live=True, so that measured empty inventory is still cacheable.
                live=n_unmeasured == 0,
                source="bedrock-agent:ListKnowledgeBases + GetKnowledgeBase + ListDataSources",
                note=" ".join(notes) or None,
            )

        except (ClientError, BotoCoreError) as err:
            code = getattr(err, "response", {}).get("Error", {}).get("Code", "")
            logger.warning(
                "Bedrock Knowledge Bases call failed (%s): %s",
                code, mask_aws_error(str(err)),
            )
            return KnowledgeBasesResponse(
                live=False,
                source="bedrock-agent:ListKnowledgeBases",
                note=f"API call failed: {code or type(err).__name__}",
            )

    def get_knowledge_bases(self, max_kbs: int = 100) -> KnowledgeBasesResponse:
        """Return cached or freshly loaded knowledge bases inventory."""
        cache_key = f"govern:knowledge-bases:{self.region}:{max_kbs}"
        result, _ = get_or_load(
            cache_key, _KB_TTL, lambda: self._load_knowledge_bases(max_kbs),
            # The ClientError/BotoCoreError path returns live=False with an empty
            # inventory; caching it hid every knowledge base for the full TTL after one
            # transient failure. An account that genuinely has zero KBs comes back
            # live=True, so that measured empty inventory is still cached.
            should_cache=lambda r: r.live,
        )
        return result
