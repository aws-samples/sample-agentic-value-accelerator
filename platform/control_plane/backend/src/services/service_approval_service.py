"""Service layer for the Service Approval (Service Onboarding) pipeline.

Backed by DynamoDB (run metadata) + S3 (artifacts) + Step Functions (runner).
Falls back to an in-memory + filesystem simulator when AWS resources are not
configured, so the UI works in local dev without infra.
"""

from __future__ import annotations

import io
import json
import logging
import os
import re
import threading
import time
import zipfile
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError

from models.service_approval import (
    CANONICAL_APPROVAL_REPORT_PATH,
    GRANTING_REPORT_VERDICTS,
    PHASE_DEFINITIONS,
    REPORT_SOURCE_LOCAL,
    REPORT_SOURCE_NO_REPORT,
    REPORT_SOURCE_NOT_APPLICABLE,
    REPORT_SOURCE_NOT_ATTEMPTED,
    REPORT_SOURCE_S3,
    REPORT_SOURCE_UNPARSEABLE,
    REPORT_SOURCE_UNREADABLE,
    AttributedServiceApprovalRun,
    FileContent,
    FileEntry,
    FileGroup,
    FileTree,
    Framework,
    PhaseState,
    PhaseStatus,
    ReportVerdict,
    RunStatus,
    ServiceApprovalRun,
    ServiceApprovalRunCreate,
    ServiceApprovalVerdict,
    TestingMode,
    UseCaseServiceApprovalResponse,
    default_phases,
    parse_report_verdict,
    service_approval_verdict,
)
from core import aws_clients
from core.ttl_cache import get_or_load, invalidate
from core.use_case_scope import normalize_uc_id, scope_item_attrs

logger = logging.getLogger(__name__)

_SLUG_RE = re.compile(r"[^a-z0-9-]+")
_PARTITION_KEY = "GLOBAL"  # single-partition for chronological list

#: Matches `_TTL_APPROVALS` / `_TTL_CONDITIONS` / `_TTL_ARTEFACTS`. A run that has just been
#: created must become visible to the gate quickly - `approval_requests.py` carries a whole
#: helper written because a 600s cache made a real approval invisible to the loop that
#: enforces it, and the operator concluded the write had failed. The write invalidates the
#: key anyway; the TTL only bounds how stale a read can be when ANOTHER process wrote.
_TTL_SCOPE = 30

#: Query pages before the scope read is declared truncated. The partition holds one row per
#: run and the UI list caps at 50, so this is a ceiling rather than a working limit; it
#: exists because an unbounded Query on a partition that one day holds a million rows is a
#: request that never returns.
#:
#: TRUNCATION IS PUBLISHED, NOT ABSORBED, and for this signal it forces UNKNOWN rather than
#: a smaller number - an unread page can hold a newer run that supersedes a grant, so a
#: short read can get the verdict wrong in BOTH directions, not just downwards.
_MAX_SCOPE_QUERY_PAGES = 20

#: Approval reports fetched per use-case read. A use case has a handful of attributed
#: services, so this is a ceiling; a run past it is reported `not-attempted`, which is an
#: unmeasured outcome and therefore forces UNKNOWN rather than silently shrinking the
#: evidence the verdict rests on.
_MAX_REPORT_READS = 25

#: S3 error codes meaning the object is simply not there, as distinct from a read we were
#: not allowed or able to perform. Only these permit the measured `no-report` conclusion.
_S3_ABSENT_CODES = frozenset({"NoSuchKey", "NotFound", "404"})

SCOPE_SOURCE_DYNAMODB = "dynamodb"
SCOPE_SOURCE_MEMORY = "memory"
SCOPE_SOURCE_UNAVAILABLE = "unavailable"
SCOPE_SOURCE_INVALID_ID = "invalid-id"


@dataclass(frozen=True)
class ServiceApprovalScopeRead:
    """One read of the run store, grouped by the use case each run was attributed to.

    Frozen because it is shared by value between a portfolio sweep and the per-use-case
    responses built from it; a consumer must not be able to mutate the census another
    consumer is about to read.

    `live` IS ABOUT THE READ, NOT THE ROWS, and it is deliberately not the same question as
    `usable`. `live=True` with an empty `by_use_case` is a MEASURED absence - the store
    answered and nothing is attributed. `live=False` with `source="memory"` is also
    measurable, because when no table is configured this process's dict IS the store; it is
    `live=False` only because nothing about it is durable. `source="unavailable"` is the one
    that measures nothing. A consumer that tests `by_use_case` without testing `usable`
    first reports an unreadable table as a use case that was refused its approval.
    """

    #: uc-id -> the attributed runs, newest first.
    by_use_case: Dict[str, List[ServiceApprovalRun]] = field(default_factory=dict)
    #: Runs carrying NO attribution at all. Makes every per-use-case zero a floor.
    unattributed_total: int = 0
    #: Runs read store-wide. The denominator.
    store_total: int = 0
    #: Rows this code could not parse. Counted, never swallowed.
    unparseable: int = 0
    live: bool = False
    truncated: bool = False
    source: str = SCOPE_SOURCE_UNAVAILABLE
    #: Why the read is not usable, or what qualifies it. None only on a clean complete read.
    reason: Optional[str] = None

    @property
    def attributed_total(self) -> int:
        """Runs carrying an attribution. Derived, so it cannot disagree with the map."""
        return sum(len(runs) for runs in self.by_use_case.values())

    @property
    def usable(self) -> bool:
        """True when a verdict may be derived from this read at all.

        Requires the store to have ANSWERED (`dynamodb` or `memory`; `unavailable` has
        measured nothing), to have reached the end, and to have dropped no rows. Stricter
        than `live` on purpose: `live` is for a caller RENDERING what it got, `usable` is
        for a caller deciding a gate verdict, and an unparseable row lowers the attributed
        count - which reads as "no approval was granted", the false-UNMET direction.
        """
        return (
            self.source in (SCOPE_SOURCE_DYNAMODB, SCOPE_SOURCE_MEMORY)
            and not self.truncated
            and self.unparseable == 0
        )


def _slugify(service: str) -> str:
    base = _SLUG_RE.sub("-", service.lower()).strip("-") or "service"
    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    return f"{base}-{ts}"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _phase_dir_for(key: str) -> str:
    for p in PHASE_DEFINITIONS:
        if p["key"] == key:
            return p["phase_dir"]
    return key


def _phase_key_for(phase_dir: str) -> Optional[str]:
    for p in PHASE_DEFINITIONS:
        if p["phase_dir"] == phase_dir:
            return p["key"]
    return None


class ServiceApprovalService:
    def __init__(
        self,
        table_name: str,
        bucket_name: str,
        region: str,
        agent_runtime_arn: str,
        local_artifacts_root: Optional[str] = None,
    ) -> None:
        self.table_name = table_name
        self.bucket_name = bucket_name
        self.region = region
        self.agent_runtime_arn = agent_runtime_arn
        self.local_artifacts_root = Path(local_artifacts_root) if local_artifacts_root else None

        try:
            self._ddb = aws_clients.resource("dynamodb", region)
            self._table = self._ddb.Table(table_name) if table_name else None
        except Exception:  # pragma: no cover
            self._table = None

        try:
            self._s3 = aws_clients.client("s3", region)
        except Exception:  # pragma: no cover
            self._s3 = None

        try:
            # Data-plane client. Control-plane (bedrock-agentcore-control)
            # isn't needed from the backend — the v2 Terraform module owns
            # runtime config.
            self._agentcore = aws_clients.client("bedrock-agentcore", region)
        except Exception:  # pragma: no cover
            self._agentcore = None

        # local fallback caches
        self._local_runs: Dict[str, ServiceApprovalRun] = {}
        self._local_lock = threading.Lock()

    # -- mode helpers -------------------------------------------------------

    @property
    def _has_ddb(self) -> bool:
        return bool(self.table_name) and self._table is not None

    @property
    def _has_s3(self) -> bool:
        return bool(self.bucket_name) and self._s3 is not None

    @property
    def _has_agentcore(self) -> bool:
        return bool(self.agent_runtime_arn) and self._agentcore is not None

    # -- run CRUD -----------------------------------------------------------

    def create_run(self, req: ServiceApprovalRunCreate, created_by: Optional[str] = None) -> ServiceApprovalRun:
        slug = _slugify(req.service)
        now = _now()
        run = ServiceApprovalRun(
            slug=slug,
            service=req.service,
            framework=req.framework,
            testing_mode=req.testing_mode,
            status=RunStatus.PENDING,
            created_at=now,
            updated_at=now,
            created_by=created_by,
            phases=default_phases(),
            # Carried straight through from the request, already coerced by
            # `ScopeUseCaseId` at the API boundary: blank -> None, well-formed ->
            # lowercased, malformed -> 422 before this line runs. Nothing is inferred from
            # `service` or from `created_by` - guessing an initiative from a name is how
            # spend and governance verdicts land on the wrong dashboard.
            scope_use_case_id=req.scope_use_case_id,
        )
        self._save(run)
        if self._has_agentcore:
            self._invoke_agentcore(run, req)
        else:
            # Local simulator
            self._kick_local_simulation(run)
        return run

    def _invoke_agentcore(self, run: ServiceApprovalRun, req: ServiceApprovalRunCreate) -> None:
        """Invoke the v2 AgentCore runtime to start a pipeline.

        The agent's @app.entrypoint returns within ms (detached pattern:
        @app.entrypoint kicks off a background thread, returns immediately).
        We store the session ID as execution_arn so cancel/delete have a
        handle to identify the run later.

        runtimeSessionId regex requires at least 33 chars; the standard
        slug shape "<service>-<YYYYMMDDTHHMMSS>" is around 25-30 chars, so
        we append a deterministic suffix to clear the floor. Determinism
        matters because cancel_run needs to be able to re-derive the same
        ID later if it ever gains a stop-session API."""
        slug = run.slug
        session_id = f"{slug}-svc-approval-session"
        if len(session_id) < 33:
            session_id = session_id + "-padding-bytes"

        payload = json.dumps({
            "slug": slug,
            "service": req.service,
            "framework": req.framework.value,
            "testing_mode": req.testing_mode.value,
        }).encode()

        try:
            resp = self._agentcore.invoke_agent_runtime(
                agentRuntimeArn=self.agent_runtime_arn,
                qualifier="DEFAULT",
                runtimeSessionId=session_id,
                payload=payload,
                contentType="application/json",
                accept="application/json",
            )
            # Drain the streaming body — the agent returns a small JSON
            # ack synchronously, but we MUST iterate to release the conn.
            for _ in resp.get("response") or []:
                pass
            run.execution_arn = session_id
            run.status = RunStatus.RUNNING
            run.updated_at = _now()
            self._save(run)
            logger.info("AgentCore invoke accepted slug=%s session=%s", slug, session_id)
        except Exception as e:  # pragma: no cover
            logger.exception("AgentCore invoke failed for %s: %s", slug, e)
            run.status = RunStatus.FAILED
            run.error = f"Failed to start runner: {e}"
            run.updated_at = _now()
            self._save(run)

    def list_runs(self) -> List[ServiceApprovalRun]:
        if self._has_ddb:
            try:
                resp = self._table.query(
                    KeyConditionExpression=Key("pk").eq(_PARTITION_KEY),
                    ScanIndexForward=False,  # newest first
                    Limit=50,
                )
                items = resp.get("Items", [])
            except ClientError:
                logger.exception("Failed to query runs from DDB")
                return []
            # Parse each row independently. A single malformed item — e.g. a
            # row written by an earlier schema version, or by a script running
            # outside the backend — must not blank the whole list page.
            runs: List[ServiceApprovalRun] = []
            for item in items:
                try:
                    runs.append(self._from_item(item))
                except Exception:
                    logger.exception(
                        "Skipping unparsable run row sk=%s",
                        item.get("sk", "?"),
                    )
        else:
            with self._local_lock:
                runs = sorted(self._local_runs.values(), key=lambda r: r.created_at, reverse=True)
        return runs

    def get_run(self, slug: str) -> Optional[ServiceApprovalRun]:
        if self._has_ddb:
            try:
                resp = self._table.get_item(Key={"pk": _PARTITION_KEY, "sk": slug})
                item = resp.get("Item")
            except ClientError:
                logger.exception("Failed to fetch run %s", slug)
                return None
            if not item:
                return None
            try:
                run = self._from_item(item)
            except Exception:
                # Malformed row (e.g. earlier schema, out-of-band write) —
                # surface as missing rather than 500ing the detail page.
                logger.exception("Failed to parse run row sk=%s", slug)
                return None
        else:
            with self._local_lock:
                run = self._local_runs.get(slug)
                if run is None:
                    return None
                run = run.model_copy(deep=True)
        # refresh file counts from S3 / local fs (lightweight: HEAD-style listing)
        self._refresh_phase_counts(run)
        return run

    def cancel_run(self, slug: str) -> Optional[ServiceApprovalRun]:
        """Mark a run cancelled. AgentCore doesn't expose a synchronous
        cancel-this-running-invocation API, so the microVM continues until
        the pipeline finishes naturally or hits the idle timeout (~30 min
        after the last async task heartbeat). The DDB row reflects user
        intent immediately so observers know the run is no longer
        authoritative — same fire-and-forget pattern as delete_run."""
        run = self.get_run(slug)
        if not run:
            return None
        if run.status not in (RunStatus.PENDING, RunStatus.RUNNING):
            return run
        if run.execution_arn:
            logger.info("AgentCore session %s marked cancelled (microVM "
                        "completes naturally — no synchronous stop API)",
                        run.execution_arn)
        run.status = RunStatus.CANCELLED
        run.updated_at = _now()
        for p in run.phases:
            if p.status == PhaseStatus.RUNNING:
                p.status = PhaseStatus.PENDING
        self._save(run)
        return run

    def delete_run(self, slug: str) -> bool:
        """Drop S3 artifacts under the slug prefix and remove the DDB row.

        AgentCore doesn't expose a synchronous cancel API, so an in-flight
        pipeline keeps running in its microVM until it finishes naturally
        or hits the idle timeout. Any stray writes from the still-running
        pipeline land in an orphaned slug prefix that we just deleted —
        they become harmless garbage. Fire-and-forget by design."""
        run = self.get_run(slug)
        if not run:
            return False

        if run.status in (RunStatus.PENDING, RunStatus.RUNNING) and run.execution_arn:
            logger.info("AgentCore session %s — deleting DDB row + S3 "
                        "artifacts; microVM completes naturally",
                        run.execution_arn)

        # S3 — paginate and delete every object under <slug>/.
        if self._has_s3:
            try:
                paginator = self._s3.get_paginator("list_objects_v2")
                batch: List[dict] = []
                for page in paginator.paginate(Bucket=self.bucket_name, Prefix=f"{slug}/"):
                    for obj in page.get("Contents", []) or []:
                        batch.append({"Key": obj["Key"]})
                        if len(batch) == 1000:
                            self._s3.delete_objects(Bucket=self.bucket_name,
                                                    Delete={"Objects": batch})
                            batch = []
                if batch:
                    self._s3.delete_objects(Bucket=self.bucket_name,
                                            Delete={"Objects": batch})
            except ClientError:
                logger.exception("Failed to delete S3 artifacts for %s", slug)

        # Local fs fallback — wipe the slug directory.
        local = self._local_root(slug)
        if local.exists():
            import shutil
            shutil.rmtree(local, ignore_errors=True)

        # DDB — drop the row.
        if self._has_ddb:
            try:
                self._table.delete_item(Key={"pk": _PARTITION_KEY, "sk": slug})
            except ClientError:
                logger.exception("Failed to delete DDB row for %s", slug)
                return False
        else:
            with self._local_lock:
                self._local_runs.pop(slug, None)
        return True

    # -- file browsing ------------------------------------------------------

    def list_files(self, slug: str, phase_dir: str) -> FileTree:
        prefix = f"{slug}/{phase_dir}/"
        entries: List[Tuple[str, int, datetime]] = []  # path, size, mtime
        if self._has_s3:
            paginator = self._s3.get_paginator("list_objects_v2")
            for page in paginator.paginate(Bucket=self.bucket_name, Prefix=prefix):
                for obj in page.get("Contents", []) or []:
                    key = obj["Key"]
                    rel = key[len(f"{slug}/"):]
                    entries.append((rel, obj["Size"], obj["LastModified"]))
        else:
            root = self._local_root(slug) / phase_dir
            if root.exists():
                for f in sorted(root.rglob("*")):
                    if f.is_file():
                        rel = str(f.relative_to(self._local_root(slug)))
                        entries.append((rel, f.stat().st_size, datetime.fromtimestamp(f.stat().st_mtime, tz=timezone.utc)))

        groups_map: Dict[str, List[FileEntry]] = defaultdict(list)
        for rel, size, mtime in entries:
            sub = rel[len(f"{phase_dir}/"):]
            if "/" in sub:
                group, _ = sub.split("/", 1)
            else:
                group = ""
            groups_map[group].append(FileEntry(path=rel, size=size, modified_at=mtime))

        ordered_groups = sorted(groups_map.items(), key=lambda kv: (kv[0] == "", kv[0]))
        return FileTree(
            slug=slug,
            phase=phase_dir,
            groups=[FileGroup(name=name, files=sorted(files, key=lambda f: f.path)) for name, files in ordered_groups],
        )

    def get_file(self, slug: str, path: str) -> Optional[FileContent]:
        # path is relative to slug (e.g. 05-generate/preventive/foo.json)
        if ".." in path.split("/"):
            return None
        if self._has_s3:
            try:
                resp = self._s3.get_object(Bucket=self.bucket_name, Key=f"{slug}/{path}")
                body = resp["Body"].read()
                size = resp["ContentLength"]
            except ClientError:
                return None
        else:
            f = self._local_root(slug) / path
            if not f.exists() or not f.is_file():
                return None
            body = f.read_bytes()
            size = f.stat().st_size

        try:
            text = body.decode("utf-8")
            encoding = "utf-8"
        except UnicodeDecodeError:
            import base64
            text = base64.b64encode(body).decode("ascii")
            encoding = "base64"
        return FileContent(path=path, size=size, content=text, encoding=encoding)

    def get_file_bytes(self, slug: str, path: str) -> Optional[Tuple[bytes, str]]:
        """Return raw bytes + a content type for /file?download=1."""
        if ".." in path.split("/"):
            return None
        if self._has_s3:
            try:
                resp = self._s3.get_object(Bucket=self.bucket_name, Key=f"{slug}/{path}")
                return resp["Body"].read(), resp.get("ContentType") or "application/octet-stream"
            except ClientError:
                return None
        f = self._local_root(slug) / path
        if not f.exists() or not f.is_file():
            return None
        return f.read_bytes(), "application/octet-stream"

    def build_zip(self, slug: str, phase_dir: Optional[str] = None) -> Optional[bytes]:
        """Return an in-memory zip of either a single phase or the whole slug."""
        prefix = f"{slug}/" + (f"{phase_dir}/" if phase_dir else "")
        buf = io.BytesIO()
        wrote_any = False
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            if self._has_s3:
                paginator = self._s3.get_paginator("list_objects_v2")
                for page in paginator.paginate(Bucket=self.bucket_name, Prefix=prefix):
                    for obj in page.get("Contents", []) or []:
                        body = self._s3.get_object(Bucket=self.bucket_name, Key=obj["Key"])["Body"].read()
                        arc = obj["Key"][len(f"{slug}/"):]
                        zf.writestr(arc, body)
                        wrote_any = True
            else:
                root = self._local_root(slug)
                target = root / (phase_dir or "")
                if target.exists():
                    for f in target.rglob("*"):
                        if f.is_file():
                            zf.write(f, str(f.relative_to(root)))
                            wrote_any = True
        if not wrote_any:
            return None
        return buf.getvalue()

    # -- internal helpers ---------------------------------------------------

    def _local_root(self, slug: str) -> Path:
        base = self.local_artifacts_root or Path("/tmp/.service-approval")
        return base / slug

    def _save(self, run: ServiceApprovalRun) -> None:
        if self._has_ddb:
            try:
                self._table.put_item(Item=self._to_item(run))
                # The scope read is cached, so a run created or re-saved in this process
                # must not stay invisible to a gate for a TTL window. Invalidated here, in
                # the one place every write funnels through, rather than at each caller.
                invalidate(self._scope_cache_key())
                return
            except ClientError:
                logger.exception("Failed to save run %s to DDB", run.slug)
        with self._local_lock:
            self._local_runs[run.slug] = run.model_copy(deep=True)
        invalidate(self._scope_cache_key())

    def _to_item(self, run: ServiceApprovalRun) -> dict:
        """The run flattened onto the item, with the use-case anchor written SPARSELY.

        THE ANCHOR CANNOT RIDE ALONG IN `model_dump_json()` AND THAT IS THE WHOLE REASON
        THIS METHOD IS NO LONGER ONE LINE. `model_dump_json()` emits every field including
        the unset ones, so an unattributed run would serialise `"scope_use_case_id": null`
        and boto3 would store a DynamoDB NULL. Quoting
        `core.use_case_scope.scope_item_attrs`, whose docstring is the one definition of
        this rule for the whole platform:

          * a NULL is a STORED VALUE - "it makes an unattributed record look like a record
            attributed to nothing in particular, which is a different claim from 'not
            attributed'."
          * "Once a GSI is keyed on this attribute, a NULL or empty-string key value makes
            DynamoDB reject the ENTIRE PutItem with ValidationException." Nulling would
            turn a plain create into a 500 the day `scope-use-case-index` lands, for a
            reason that has nothing to do with the run.

        So the key is POPPED out of the dumped body and re-added only by the helper, which
        returns `{}` for a value that does not normalize. The attribute name is the platform
        spelling `scope_use_case_id` - the one `Incident`, `Change`, `SLATarget`, the
        approvals store and the artefact store all write, and the one the GSI is keyed on -
        so one index serves all of them. It is deliberately NOT the bare `use_case_id` that
        `govern_use_case_conditions_service._to_item` also writes beside it; that second
        spelling is a known defect there and is not reproduced here.
        """
        body = json.loads(run.model_dump_json())
        body.pop("scope_use_case_id", None)
        return {
            "pk": _PARTITION_KEY,
            "sk": run.slug,
            **body,
            **scope_item_attrs(run.scope_use_case_id),
        }

    def _from_item(self, item: dict) -> ServiceApprovalRun:
        clean = {k: v for k, v in item.items() if k not in ("pk", "sk")}
        return ServiceApprovalRun.model_validate(clean)

    def _refresh_phase_counts(self, run: ServiceApprovalRun) -> None:
        for p in run.phases:
            phase_dir = _phase_dir_for(p.key)
            count = self._count_files(run.slug, phase_dir)
            p.file_count = count
            # auto-promote phase status from PENDING → COMPLETE when files appear
            if count > 0 and p.status == PhaseStatus.PENDING:
                p.status = PhaseStatus.COMPLETE
        # surface approval report
        if not run.approval_report_path:
            cand = "07-summarize/APPROVAL-REPORT.md"
            if self._object_exists(run.slug, cand):
                run.approval_report_path = cand

    def _count_files(self, slug: str, phase_dir: str) -> int:
        prefix = f"{slug}/{phase_dir}/"
        if self._has_s3:
            try:
                resp = self._s3.list_objects_v2(Bucket=self.bucket_name, Prefix=prefix)
                return resp.get("KeyCount", 0) or 0
            except ClientError:
                return 0
        root = self._local_root(slug) / phase_dir
        if not root.exists():
            return 0
        return sum(1 for f in root.rglob("*") if f.is_file())

    def _object_exists(self, slug: str, rel_path: str) -> bool:
        if self._has_s3:
            try:
                self._s3.head_object(Bucket=self.bucket_name, Key=f"{slug}/{rel_path}")
                return True
            except ClientError:
                return False
        return (self._local_root(slug) / rel_path).exists()

    # -- the use-case join (REQ-22) -----------------------------------------
    #
    # READ BACK BY USE CASE, which is the half the anchor exists for. The write above gives
    # a run an owner; without the read, `models/govern_use_case_gates.py` REQ-22 is in the
    # same position `BusinessCase.scope_use_case_id` is - declared, validated, written, and
    # joined by nothing, which from a gate's point of view is indistinguishable from a field
    # that does not exist.

    def _scope_cache_key(self) -> str:
        # Keyed on the TABLE, matching every other Govern store. Two services pointed at two
        # tables must not serve each other's runs.
        return f"govern:svcapproval:scope:{self.table_name}"

    def _load_scope(self) -> ServiceApprovalScopeRead:
        """Every run on the partition, grouped by the use case it was attributed to.

        A Query on the partition rather than `list_runs`, and the difference is the point:
        `list_runs` caps at `Limit=50` and does not paginate, because it serves a UI page.
        A gate verdict read off a capped page would silently stop seeing the run it is
        grading the moment the store grew past 50 rows, and the response would look healthy.
        """
        if not self.table_name:
            # NO TABLE CONFIGURED means this process's dict IS the store, so this is a
            # MEASURED read of it - `usable` is True - and `live` is False only because
            # nothing here is durable. Same split `GovernUseCaseArtefactService._load_all`
            # draws between `memory` and `unavailable`.
            with self._local_lock:
                runs = [r.model_copy(deep=True) for r in self._local_runs.values()]
            grouped, unattributed = self._group_by_use_case(runs)
            return ServiceApprovalScopeRead(
                by_use_case=grouped,
                unattributed_total=unattributed,
                store_total=len(runs),
                live=False,
                source=SCOPE_SOURCE_MEMORY,
                reason=(
                    "Read from this process's in-memory run store because no service-"
                    "approval table is configured. Correct for this process and invisible "
                    "to every other one; it does not survive a restart, so nothing here is "
                    "durable evidence."
                ),
            )
        if self._table is None:
            return ServiceApprovalScopeRead(
                live=False,
                source=SCOPE_SOURCE_UNAVAILABLE,
                reason=(
                    "A service-approval table is configured but no handle to it could be "
                    "built, so whether any approval run is attributed to a use case is "
                    "UNKNOWN, not no."
                ),
            )

        runs: List[ServiceApprovalRun] = []
        unparseable = 0
        truncated = False
        try:
            kwargs: Dict[str, Any] = {
                "KeyConditionExpression": Key("pk").eq(_PARTITION_KEY),
                "ScanIndexForward": False,
            }
            for _page in range(_MAX_SCOPE_QUERY_PAGES):
                resp = self._table.query(**kwargs)
                for item in resp.get("Items", []) or []:
                    try:
                        runs.append(self._from_item(item))
                    except Exception:  # noqa: BLE001 - any parse failure is the same gap
                        # COUNTED, never swallowed. A dropped row lowers the attributed
                        # count, which a gate reads as "no approval was granted" - so this
                        # is published and makes the whole read unusable rather than
                        # quietly shrinking the evidence.
                        unparseable += 1
                        logger.warning(
                            "unparseable service-approval run row sk=%s",
                            item.get("sk", "?"),
                            exc_info=True,
                        )
                nxt = resp.get("LastEvaluatedKey")
                if not nxt:
                    break
                kwargs["ExclusiveStartKey"] = nxt
            else:
                # The loop exhausted its page budget WITHOUT breaking, i.e. a
                # LastEvaluatedKey is still outstanding. `for/else` rather than a flag
                # because the condition is exactly "the loop never broke".
                truncated = True
        except ClientError as exc:
            code = (
                exc.response.get("Error", {}).get("Code", "")
                if getattr(exc, "response", None)
                else ""
            )
            logger.warning("service-approval scope query failed", exc_info=True)
            # `code or "an AWS error"` is built OUTSIDE the f-string on purpose: an f-string
            # expression may not span lines before Python 3.12 (PEP 701) and the container
            # runs 3.11-slim, so an inline multi-line expression here imports fine in the
            # 3.12 venv and raises SyntaxError in the image that actually serves.
            detail = code or "an AWS error"
            return ServiceApprovalScopeRead(
                live=False,
                source=SCOPE_SOURCE_UNAVAILABLE,
                reason=(
                    f"The service-approval run store could not be read ({detail} on "
                    "dynamodb:Query), so whether an approval was granted for a use case is "
                    "UNKNOWN. An empty result here is the absence of a measurement, not the "
                    "absence of approvals."
                ),
            )

        grouped, unattributed = self._group_by_use_case(runs)
        reason = None
        if truncated:
            reason = (
                f"The run-store Query stopped after {_MAX_SCOPE_QUERY_PAGES} pages with "
                "rows outstanding, so no verdict can be derived: an unread page can hold "
                "both a run that grants and a NEWER run that supersedes one, so a short "
                "read is wrong in both directions rather than merely low."
            )
        elif unparseable:
            reason = (
                f"{unparseable} stored run row(s) could not be parsed and are missing from "
                "the counts, so no verdict can be derived. A dropped row lowers the "
                "attributed count, which reads as 'no approval was granted'."
            )
        return ServiceApprovalScopeRead(
            by_use_case=grouped,
            unattributed_total=unattributed,
            store_total=len(runs),
            unparseable=unparseable,
            live=True,
            truncated=truncated,
            source=SCOPE_SOURCE_DYNAMODB,
            reason=reason,
        )

    @staticmethod
    def _group_by_use_case(
        runs: List[ServiceApprovalRun],
    ) -> Tuple[Dict[str, List[ServiceApprovalRun]], int]:
        """`(uc-id -> runs newest first, unattributed count)`.

        An unattributed run is NEVER handed to the use case that happened to be asked
        about. That is a fabricated join, and it is worse than the zero it replaces because
        it is unfalsifiable from the response - so it is counted into the remainder the
        response publishes instead.

        The sort is `(created_at, slug)` descending. The slug tiebreak is load-bearing
        rather than tidy: two runs created inside the same second would otherwise order by
        whatever the Query returned, so "which run is current for this service" would differ
        between two reads of the same store and the verdict could flap.
        """
        grouped: Dict[str, List[ServiceApprovalRun]] = {}
        unattributed = 0
        for run in runs:
            uc_id = normalize_uc_id(run.scope_use_case_id)
            if uc_id is None:
                unattributed += 1
                continue
            grouped.setdefault(uc_id, []).append(run)
        for bucket in grouped.values():
            bucket.sort(key=lambda r: (r.created_at, r.slug), reverse=True)
        return grouped, unattributed

    def scope_read(self) -> ServiceApprovalScopeRead:
        """Cached `_load_scope`. Cached ONLY when the store answered completely.

        `should_cache=lambda r: r.usable` is the honesty hook every Govern store uses: an
        `unavailable` result is returned to this caller but never stored, so one transient
        failure cannot pin every use case to UNKNOWN for a TTL window. A TRUNCATED or
        row-dropping read is not cached either - caching one would freeze an unusable read
        in place as if it were a measurement.

        THIS IS THE METHOD A PORTFOLIO-WIDE GATE SWEEP SHOULD CALL. One Query serves every
        use case; `service_approval_state` then costs only the report reads for the one use
        case being graded.
        """
        result, _cached_at = get_or_load(
            self._scope_cache_key(),
            _TTL_SCOPE,
            self._load_scope,
            should_cache=lambda r: r.usable,
        )
        return result

    def _read_approval_report(self, run: ServiceApprovalRun) -> Tuple[Optional[str], str]:
        """`(report text, REPORT_SOURCE_*)` for one run. Never raises.

        THE THREE NEGATIVE OUTCOMES ARE KEPT APART BECAUSE ONLY ONE OF THEM IS A FACT ABOUT
        THE RUN. `no-report` means the object genuinely is not there, which is measurable;
        `unreadable` means we could not look, which is not. Collapsing them - which a bare
        `except ClientError: return None` does, and which `get_file` above already does for
        its own UI purpose - would publish an S3 denial as a use case that produced no
        approval report.

        The path falls back to `CANONICAL_APPROVAL_REPORT_PATH` when the row carries none,
        because `_refresh_phase_counts` discovers that path on a `get_run` and does not
        re-save it; trusting the stored field alone would report a real completed AgentCore
        run as having produced nothing.
        """
        path = run.approval_report_path or CANONICAL_APPROVAL_REPORT_PATH
        if self._has_s3:
            try:
                resp = self._s3.get_object(
                    Bucket=self.bucket_name, Key=f"{run.slug}/{path}"
                )
                return resp["Body"].read().decode("utf-8", errors="replace"), REPORT_SOURCE_S3
            except ClientError as exc:
                code = (
                    exc.response.get("Error", {}).get("Code", "")
                    if getattr(exc, "response", None)
                    else ""
                )
                if code in _S3_ABSENT_CODES:
                    return None, REPORT_SOURCE_NO_REPORT
                return None, REPORT_SOURCE_UNREADABLE
            except Exception:  # noqa: BLE001 - a decode or transport failure is still a gap
                logger.warning(
                    "approval report read failed slug=%s", run.slug, exc_info=True
                )
                return None, REPORT_SOURCE_UNREADABLE
        if self.local_artifacts_root is None:
            # NEITHER STORE EXISTS, so "there is no report" is not something we measured.
            # Without this arm the local path below would stat a default /tmp directory that
            # was never written to and report a confident `no-report`.
            return None, REPORT_SOURCE_UNREADABLE
        candidate = self._local_root(run.slug) / path
        try:
            if not candidate.is_file():
                return None, REPORT_SOURCE_NO_REPORT
            return candidate.read_text(encoding="utf-8", errors="replace"), REPORT_SOURCE_LOCAL
        except OSError:
            logger.warning(
                "approval report read failed slug=%s", run.slug, exc_info=True
            )
            return None, REPORT_SOURCE_UNREADABLE

    def _resolve_run(
        self, run: ServiceApprovalRun, *, budget_exhausted: bool
    ) -> AttributedServiceApprovalRun:
        """Adapt one attributed run, resolving its report verdict when there is one to read.

        A run that never COMPLETED is `not-applicable` and is NOT read: the pipeline did not
        finish, so there is no verdict to establish, and that is a measured outcome of the
        run rather than a gap in our reading. The report is read ONLY for a completed run,
        which is also what keeps the cost of this bounded.
        """
        base = dict(
            slug=run.slug,
            service=run.service,
            framework=run.framework,
            status=run.status,
            created_at=run.created_at,
            updated_at=run.updated_at,
        )
        if run.status is not RunStatus.COMPLETED:
            return AttributedServiceApprovalRun(
                **base,
                approval_report_path=run.approval_report_path,
                report_source=REPORT_SOURCE_NOT_APPLICABLE,
                report_note=(
                    f"The run is {run.status.value}, so the pipeline produced no approval "
                    "verdict. That is a measured outcome of the run, not a failed read."
                ),
            )
        if budget_exhausted:
            return AttributedServiceApprovalRun(
                **base,
                approval_report_path=run.approval_report_path,
                report_source=REPORT_SOURCE_NOT_ATTEMPTED,
                report_note=(
                    f"More than {_MAX_REPORT_READS} completed runs are attributed to this "
                    "use case, so this run's approval report was not fetched. Its outcome "
                    "is UNKNOWN, which is why it forces the verdict to unknown rather than "
                    "being dropped from the evidence."
                ),
            )

        path = run.approval_report_path or CANONICAL_APPROVAL_REPORT_PATH
        text, source = self._read_approval_report(run)
        verdict = parse_report_verdict(text) if text is not None else None
        note: Optional[str] = None
        if source == REPORT_SOURCE_NO_REPORT:
            note = (
                f"The run completed and no approval report exists at {path!r}, so the "
                "pipeline recorded no verdict. A MEASURED absence of a report."
            )
        elif source == REPORT_SOURCE_UNREADABLE:
            note = (
                f"The approval report at {path!r} could not be read, so this run's verdict "
                "is UNKNOWN. An unreadable report is not a withheld approval."
            )
        elif text is not None and verdict is None:
            # Bytes arrived and carried no verdict line this code recognises. UNPARSEABLE
            # rather than not-granted: a template that was never filled in, a truncated
            # report, or a reworded verdict line are all formatting problems, and reporting
            # any of them as a refused approval invents a governance finding.
            source = REPORT_SOURCE_UNPARSEABLE
            note = (
                f"The approval report at {path!r} was read and carries no verdict line this "
                "code recognises (expected 'Verdict: APPROVED | APPROVED WITH EXCEPTIONS | "
                "REQUIRES REMEDIATION'), so the run's outcome is UNKNOWN rather than "
                "not-granted."
            )
        return AttributedServiceApprovalRun(
            **base,
            approval_report_path=path,
            report_verdict=verdict,
            report_source=source,
            report_note=note,
        )

    def service_approval_state(self, use_case_id: str) -> UseCaseServiceApprovalResponse:
        """What the service-approval store can say about ONE use case. REQ-22's read half.

        Returns a response in EVERY state; it never raises and never returns None. The
        verdict is three-valued (`granted` / `not-granted` / `unknown`) precisely so there
        is nothing a caller has to represent with an exception.

        THE CURRENT RUN PER SERVICE is what the verdict reads, not every attributed run.
        Same rule `govern_use_case_artefacts` applies to its supersession chain and for the
        same reason: a service approved last year and re-assessed this year as REQUIRES
        REMEDIATION must not stay granted on the older run, and a service re-approved three
        times is not three times as approved. Superseded runs are counted, not listed.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return UseCaseServiceApprovalResponse(
                use_case_id=str(use_case_id),
                verdict=ServiceApprovalVerdict.UNKNOWN,
                live=False,
                source=SCOPE_SOURCE_INVALID_ID,
                claim="Nothing. No lookup was attempted.",
                does_not_claim=(
                    "That no service approval was granted, and not that the use case does "
                    "not exist. Neither question was asked."
                ),
                note=(
                    f"{str(use_case_id)!r} is not a use-case anchor. An anchor is 'uc-' "
                    "followed by exactly 10 lowercase hex characters."
                ),
            )

        read = self.scope_read()
        attributed = list(read.by_use_case.get(uc_id) or [])

        # Newest run per SERVICE. `attributed` is already sorted newest-first with a total
        # order, so the first occurrence of a service is its current run.
        current_rows: List[ServiceApprovalRun] = []
        seen_services: set[str] = set()
        for run in attributed:
            key = run.service.strip().lower()
            if key in seen_services:
                continue
            seen_services.add(key)
            current_rows.append(run)
        superseded_count = len(attributed) - len(current_rows)

        resolved: List[AttributedServiceApprovalRun] = []
        completed_reads = 0
        for run in current_rows:
            budget_exhausted = completed_reads >= _MAX_REPORT_READS
            if run.status is RunStatus.COMPLETED and not budget_exhausted:
                completed_reads += 1
            resolved.append(self._resolve_run(run, budget_exhausted=budget_exhausted))

        verdict = service_approval_verdict(resolved, read_usable=read.usable)
        granted = [r for r in resolved if r.granted]
        with_exceptions = sum(
            1
            for r in granted
            if r.report_verdict is ReportVerdict.APPROVED_WITH_EXCEPTIONS
        )
        unmeasured = sum(1 for r in resolved if not r.outcome_measured)

        notes: List[str] = []
        if read.reason:
            notes.append(read.reason)
        for row in resolved:
            if row.report_note and not row.granted:
                notes.append(f"{row.service}: {row.report_note}")
        if read.usable and not attributed:
            notes.append(
                "The run store was read and NO service-approval run is attributed to this "
                "use case. A measured absence of attribution - which is a different finding "
                "from an approval having been refused."
            )
        if read.usable and read.unattributed_total:
            notes.append(
                f"STORE-WIDE, {read.unattributed_total} of {read.store_total} run(s) carry "
                "no use-case attribution at all - the attribute is omitted rather than "
                "nulled when a run is unattributed - so any of them could be about this use "
                "case. Every zero above is a FLOOR, not a measurement. Attribute a run by "
                "passing `scope_use_case_id` when it is created."
            )

        return UseCaseServiceApprovalResponse(
            use_case_id=uc_id,
            verdict=verdict,
            runs=resolved,
            superseded_count=superseded_count,
            attributed_total=len(attributed),
            granted_total=len(granted),
            approved_with_exceptions_total=with_exceptions,
            not_granted_total=sum(
                1 for r in resolved if r.outcome_measured and not r.granted
            ),
            unmeasured_total=unmeasured,
            unattributed_total=read.unattributed_total,
            store_total=read.store_total,
            unparseable=read.unparseable,
            truncated=read.truncated,
            live=read.live,
            source=read.source,
            claim=(
                "That a service-approval pipeline run attributed to this use case completed "
                "and its own approval report states an approving verdict."
                if verdict is ServiceApprovalVerdict.GRANTED
                else (
                    "That the run store was read and no run attributed to this use case "
                    "carries an approving verdict in its approval report. A MEASURED "
                    "absence."
                    if verdict is ServiceApprovalVerdict.NOT_GRANTED
                    else "Nothing. No usable read completed, so this is not a measurement "
                    "of this use case."
                )
            ),
            does_not_claim=(
                "That every AWS service this use case depends on is approved. A service "
                "approval is SERVICE-scoped and this anchor records only which use case a "
                "run was requested for; nothing in AVA enumerates the services a use case "
                "uses, so no coverage statement is possible. It also does not claim the "
                "approval report is correct, that a human read it, or that the controls it "
                "describes are deployed - the verdict line was read, not audited."
            ),
            note=(" ".join(notes) if notes else None),
        )

    # -- local simulator ----------------------------------------------------

    def _kick_local_simulation(self, run: ServiceApprovalRun) -> None:
        """Simulate the pipeline by writing realistic per-phase fixtures to the
        local artifacts root over a short interval. Lets the UI render
        end-to-end without a real Step Functions execution."""
        thread = threading.Thread(target=self._run_local_simulation, args=(run.slug,), daemon=True)
        thread.start()

    def _run_local_simulation(self, slug: str) -> None:
        try:
            run = self.get_run(slug)
            if not run:
                return
            run.status = RunStatus.RUNNING
            run.updated_at = _now()
            self._save(run)

            root = self._local_root(slug)
            root.mkdir(parents=True, exist_ok=True)

            for idx, phase_def in enumerate(PHASE_DEFINITIONS):
                # mark running
                fresh = self.get_run(slug)
                if not fresh or fresh.status == RunStatus.CANCELLED:
                    return
                for p in fresh.phases:
                    if p.key == phase_def["key"]:
                        p.status = PhaseStatus.RUNNING
                        p.started_at = _now()
                fresh.updated_at = _now()
                self._save(fresh)

                phase_dir = root / phase_def["phase_dir"]
                phase_dir.mkdir(parents=True, exist_ok=True)
                self._write_phase_fixtures(slug, phase_def["key"], phase_dir, run.service)

                time.sleep(1.5)

                fresh = self.get_run(slug)
                if not fresh or fresh.status == RunStatus.CANCELLED:
                    return
                for p in fresh.phases:
                    if p.key == phase_def["key"]:
                        p.status = PhaseStatus.COMPLETE
                        p.completed_at = _now()
                fresh.updated_at = _now()
                self._save(fresh)

            done = self.get_run(slug)
            if done and done.status != RunStatus.CANCELLED:
                done.status = RunStatus.COMPLETED
                done.updated_at = _now()
                done.approval_report_path = "07-summarize/APPROVAL-REPORT.md"
                self._save(done)
        except Exception:  # pragma: no cover
            logger.exception("Local simulation failed for %s", slug)
            run = self.get_run(slug)
            if run:
                run.status = RunStatus.FAILED
                run.error = "Local simulation crashed; see backend logs."
                run.updated_at = _now()
                self._save(run)

    def _write_phase_fixtures(self, slug: str, phase_key: str, out_dir: Path, service: str) -> None:
        """Deterministic, illustrative fixtures so the UI renders something
        reasonable per phase. Replace with real artifacts when the runner is
        wired into Bedrock + the plugin's SKILL.md files."""
        ts = _now().isoformat()
        if phase_key == "assess":
            (out_dir / "sar-facts.json").write_text(json.dumps({
                "service": service, "generated_at": ts,
                "facts": {"data_plane_apis": True, "iam_condition_keys": ["aws:RequestedRegion"]},
            }, indent=2), encoding="utf-8")
            (out_dir / "checkpoint-results.json").write_text(json.dumps({"checkpoints": [{"id": "C1", "passed": True}]}, indent=2), encoding="utf-8")
            (out_dir / "assessment-summary.md").write_text(f"# Assessment Summary — {service}\n\nFive-domain CAF posture for `{service}`.\n", encoding="utf-8")
            (out_dir / "iac-support.json").write_text(json.dumps({"cdk": True, "terraform": True, "cloudformation": True}, indent=2), encoding="utf-8")
        elif phase_key == "research":
            (out_dir / "research.json").write_text(json.dumps({
                "service": service, "version": "3.0",
                "capabilities": [{"name": "encryption-at-rest", "verified": True}],
                "api_surface": [{"operation": "Create*", "control_plane": True}],
            }, indent=2), encoding="utf-8")
        elif phase_key == "validate":
            (out_dir / "validated.json").write_text(json.dumps({
                "service": service, "validated_at": ts,
                "items": [{"id": "V1", "verification_note": f"Verified via aws-documentation MCP for {service}"}],
            }, indent=2), encoding="utf-8")
        elif phase_key == "map":
            (out_dir / "mapping-results.json").write_text(json.dumps({
                "service": service,
                "controls": [{"id": "CTRL-ORG-PRV-001", "category": "preventive"}],
                "framework": "ccmv4",
                "coverage_pct": 56,
            }, indent=2), encoding="utf-8")
            (out_dir / "controls-catalog.md").write_text("# Controls Catalog\n\n- CTRL-ORG-PRV-001 — preventive\n- CTRL-ORG-DET-001 — detective\n", encoding="utf-8")
            (out_dir / "framework-mapping.md").write_text("# Framework Mapping (CCMv4)\n\n71 mapped / 126 N/A out of 197 objectives.\n", encoding="utf-8")
        elif phase_key == "generate":
            (out_dir / "preventive").mkdir(exist_ok=True)
            (out_dir / "preventive" / "CTRL-ORG-PRV-001.json").write_text(json.dumps({
                "Version": "2012-10-17",
                "Statement": [{"Effect": "Deny", "Action": [f"{service}:Delete*"], "Resource": "*"}],
            }, indent=2), encoding="utf-8")
            (out_dir / "proactive").mkdir(exist_ok=True)
            (out_dir / "proactive" / "guard.guard").write_text(f'rule no_unencrypted_{service.replace("-", "_")} {{\n  Properties.Encrypted == true\n}}\n', encoding="utf-8")
            (out_dir / "detective").mkdir(exist_ok=True)
            (out_dir / "detective" / "config-rule.json").write_text(json.dumps({"ConfigRuleName": f"{service}-encrypted"}, indent=2), encoding="utf-8")
            (out_dir / "iac").mkdir(exist_ok=True)
            (out_dir / "iac" / "main.tf").write_text(f'# Compliant {service} module\nvariable "name" {{ type = string }}\n', encoding="utf-8")
        elif phase_key == "test":
            (out_dir / "test-results.json").write_text(json.dumps({"mode": "skip", "deployed_resources": []}, indent=2), encoding="utf-8")
        elif phase_key == "summarize":
            (out_dir / "APPROVAL-REPORT.md").write_text(
                f"# Approval Report — {service}\n\n**Verdict:** APPROVED\n\n## Coverage\n- Framework: CCMv4 (56%)\n- Mitigations: 37\n- Controls: 60\n\n## Generated artifacts\nSee `05-generate/` for the full set of preventive, proactive, detective, responsive, and IaC outputs.\n",
                encoding="utf-8",
            )
            (out_dir / "ARTIFACT-FLOW-MATRIX.md").write_text("# Artifact Flow Matrix\n\nSee README for the full per-artifact dependency table.\n", encoding="utf-8")
        elif phase_key == "evidence":
            (out_dir / "attestation-report.md").write_text(f"# Attestation Report — {service}\n\nAll mapped controls verified via runtime CLI probes.\n", encoding="utf-8")
            (out_dir / "attestation-results.json").write_text(json.dumps({"controls_verified": 60}, indent=2), encoding="utf-8")
