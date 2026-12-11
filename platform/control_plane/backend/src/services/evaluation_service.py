"""Evaluation persistence — suites and runs.

DynamoDB when the table is reachable (fsi-control-plane-evaluations,
SUITE#/RUN# key pattern like the other module tables); transparent
in-memory fallback otherwise so local dev needs no infrastructure.
The fallback is process-lifetime only and logs loudly.

READING RUNS BY USE CASE — see `runs_for_use_case` at the bottom. That is the join that
makes an evaluation run attributable to an initiative; everything above it is the
plumbing that keeps the attribution from being silently dropped on the way through.
"""

import logging
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Dict, List, Optional, Tuple

from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.config import settings
# The scope anchor's shape lives in ONE place. `models/govern_operations.py` imports this
# very `UC_ID_RE` for `_coerce_scope_use_case_id`, the WRITE boundary that validates
# `EvalRun.scope_use_case_id`, so importing it here rather than re-spelling the pattern is
# what stops this read filter drifting into accepting ids that were never storable - or
# rejecting ids that were.
from core.use_case_scope import UC_ID_RE, normalize_uc_id, scope_item_attrs

logger = logging.getLogger(__name__)


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _to_ddb(value):
    """DynamoDB rejects Python floats — deep-convert to Decimal on write."""
    if isinstance(value, float):
        return Decimal(str(value))
    if isinstance(value, dict):
        return {k: _to_ddb(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_to_ddb(v) for v in value]
    return value


@dataclass(frozen=True)
class _ScanRead:
    """What a prefix scan returned AND whether the store actually answered.

    `live` is about the READ, not the rows: True means the scan completed, so an empty
    `rows` is a measured absence. False means nothing was established, so the same empty
    `rows` means UNKNOWN. Collapsing those two is the defect this type exists to prevent.
    """

    rows: List[dict] = field(default_factory=list)
    live: bool = False
    source: str = "unavailable"
    #: A contractual AWS error code, set only when `source == "unavailable"`.
    error_code: Optional[str] = None


def _scope_attrs(scope_use_case_id: Optional[str]) -> Dict[str, str]:
    """`{"scope_use_case_id": <id>}` for an attributed run, or NOTHING at all.

    SPARSE BY CONTRACT, and deliberately identical to
    `govern_operations_service._scope_attrs` so one scope convention covers both tables.
    Quoting its reasoning, because both halves apply here verbatim:

      * `_to_ddb` passes None straight through, so `{"scope_use_case_id": None}` is
        serialised by boto3 as a DynamoDB NULL. A NULL is a STORED VALUE — it would make
        an unattributed run look like a run attributed to nothing in particular, which is
        a different claim, and `_scope_row_matches` would then have to defend against it.
      * Once a GSI is keyed on this attribute, a NULL or empty-string key value makes
        DynamoDB reject the ENTIRE PutItem with ValidationException. Nulling would turn a
        plain run-create into a 500 the day the index lands. Omission is the only shape
        that is correct both before and after the index exists.

    The value is already normalised and validated by `EvalRun`'s / `RunCreateRequest`'s
    `ScopeUseCaseId` coercion, so there is no second regex here; the falsy guard catches
    None and "", it does not re-judge a well-formed id.

    DELEGATES to `core.use_case_scope.scope_item_attrs` since 2026-11-25, which is now the
    ONE definition. "Deliberately identical to govern_operations_service._scope_attrs" was
    true and was maintained by hand; the approval store and the use-case conditions store
    would have made it four hand-maintained copies of one sparse-write rule. The name and
    the contract are unchanged.
    """
    return scope_item_attrs(scope_use_case_id)


class EvaluationStore:
    def __init__(self, region: Optional[str] = None, table_name: Optional[str] = None):
        self.region = region or settings.AWS_REGION
        self.table_name = table_name or getattr(settings, "EVALUATIONS_TABLE_NAME", "fsi-control-plane-evaluations")
        self._lock = threading.Lock()
        self._mem: Dict[str, dict] = {}
        self._table = None
        self._ddb_ok: Optional[bool] = None
        # Scan results cached briefly (invalidated on every write): list pages
        # re-scan the whole table otherwise, which is the main reason the UI
        # feels slow. Point reads (_get) stay uncached — they must be fresh
        # for live-run polling.
        self._scan_cache: Dict[str, tuple] = {}
        self._scan_ttl = 10.0

    def _ddb(self):
        """Return a CACHED Table, rebuilding only when needed.

        Building a fresh handle per call re-reads refreshed credentials but pays
        a new TLS handshake every time (~1s) — far too slow for list pages.
        Instead we cache the resource and reuse its connection pool; on a
        credential failure the caller invalidates it (self._table = None) so
        the next call rebuilds against freshly minted credentials. Best of
        both: connection reuse in the steady state, refresh survival on error.

        Built through core.aws_clients so the store runs under AVA_GOVERN_ROLE_ARN
        when one is configured. The invalidate-on-failure path above is what keeps
        that safe: a scoped client holds its assumed credentials statically, so the
        ExpiredToken it eventually raises clears self._table and the next call
        rebuilds on a freshly assumed session. This cache is per-instance, not
        process-wide, so it does not need credential_epoch() in a key."""
        if self._table is None:
            try:
                table = aws_clients.resource("dynamodb", self.region).Table(self.table_name)
                table.load()
                self._table = table
                self._ddb_ok = True
                logger.info("evaluation store using DynamoDB table %s", self.table_name)
            except (ClientError, BotoCoreError, Exception) as exc:
                self._ddb_ok = False
                logger.warning("evaluation store falling back to in-memory (table %s unavailable: %s)", self.table_name, exc)
                return None
        return self._table

    def _invalidate_connection(self) -> None:
        """Drop the cached connection so the next call rebuilds it — used when
        a call fails on likely-expired credentials."""
        self._table = None

    # -- generic put/get on pk ------------------------------------------------
    def _put(self, pk: str, item: dict) -> None:
        table = self._ddb()
        record = {"pk": pk, "updatedAt": _now(), **item}
        with self._lock:
            self._scan_cache.clear()  # writes must be visible to list pages
        if table is not None:
            try:
                table.put_item(Item=_to_ddb(record))
                # Evict any stale fallback copy: without this, one transient
                # write failure would pin an old snapshot forever (memory-first
                # reads would shadow every later successful DDB write).
                with self._lock:
                    self._mem.pop(pk, None)
                return
            except (ClientError, BotoCoreError) as exc:
                logger.error("ddb put failed for %s, using memory: %s", pk, exc)
        with self._lock:
            self._mem[pk] = record

    def _get(self, pk: str) -> Optional[dict]:
        # Memory first: an entry exists only while the LAST write for this pk
        # failed against DDB (successful writes evict it), so it is newer.
        with self._lock:
            if pk in self._mem:
                return self._mem[pk]
        table = self._ddb()
        if table is not None:
            try:
                resp = table.get_item(Key={"pk": pk})
                if "Item" in resp:
                    return resp["Item"]
            except (ClientError, BotoCoreError) as exc:
                logger.error("ddb get failed for %s: %s", pk, exc)
                self._invalidate_connection()  # likely expired creds — rebuild next call
        return None

    def _scan_prefix_read(self, prefix: str, projection: Optional[str] = None,
                          attr_names: Optional[dict] = None) -> "_ScanRead":
        """Scan a pk prefix AND REPORT WHETHER THE STORE ANSWERED.

        THIS IS THE TRI-STATE PRIMITIVE, and it exists because the old `_scan_prefix`
        could not express the difference between the two most important outcomes. It
        caught `ClientError`/`BotoCoreError`, logged, and fell through to whatever the
        in-memory fallback held — normally nothing — so **a failed scan returned exactly
        what an empty table returns**. Any caller deriving a count from it published a
        confident zero off an expired credential. For a scope join that is the alarming
        direction: "this use case has never been evaluated" is a governance finding, and
        it would have been manufactured by an IAM error.

        Three outcomes, kept distinct because they need three different responses:

          live=True,  source="evaluations-table"  the DynamoDB scan COMPLETED. An empty
                                                  `rows` is a measured absence.
          live=False, source="memory"             DynamoDB is unavailable, so the store is
                                                  in its process-lifetime fallback. Rows
                                                  may exist in the table and be invisible
                                                  here, so absence proves nothing.
          live=False, source="unavailable"        the scan was attempted and FAILED. The
                                                  error code travels with it.

        The memory overlay is applied in every arm, same as before: an entry exists there
        only while the LAST write for that pk failed against DynamoDB, so it is newer.

        A FAILED READ IS NEVER CACHED. The old code cached unconditionally, so one
        transient failure pinned an empty list for the full 10s TTL and every caller in
        that window saw a clean, cached, wrong answer. This follows the platform rule the
        rest of Govern already applies as `get_or_load(..., should_cache=lambda r: r.live)`.
        """
        cache_key = f"{prefix}|{projection or ''}"
        with self._lock:
            cached = self._scan_cache.get(cache_key)
            if cached and (time.monotonic() - cached[0]) < self._scan_ttl:
                return _ScanRead(rows=list(cached[1]), live=True,
                                 source="evaluations-table")
        table = self._ddb()
        by_pk: Dict[str, dict] = {}
        live = table is not None
        source = "evaluations-table" if live else "memory"
        error_code: Optional[str] = None
        if table is not None:
            try:
                kwargs: dict = {}
                if projection:
                    kwargs["ProjectionExpression"] = projection
                    if attr_names:
                        kwargs["ExpressionAttributeNames"] = attr_names
                while True:  # follow LastEvaluatedKey — scan pages at 1MB
                    resp = table.scan(**kwargs)
                    for i in resp.get("Items", []):
                        if str(i.get("pk", "")).startswith(prefix):
                            by_pk[str(i["pk"])] = i
                    lek = resp.get("LastEvaluatedKey")
                    if not lek:
                        break
                    kwargs["ExclusiveStartKey"] = lek
            except (ClientError, BotoCoreError) as exc:
                logger.error("ddb scan failed: %s", exc)
                live, source = False, "unavailable"
                # A CONTRACTUAL AWS code, never the exception message: a message can carry
                # an ARN or an account id, and this value reaches a response note.
                error_code = (
                    getattr(exc, "response", {}).get("Error", {}).get("Code")
                    if isinstance(exc, ClientError) else type(exc).__name__
                ) or type(exc).__name__
                self._invalidate_connection()  # likely expired creds — rebuild next call
        with self._lock:
            for k, v in self._mem.items():
                if k.startswith(prefix):
                    by_pk[k] = v  # memory overrides — newer (see _get)
            out = list(by_pk.values())
            if live:
                self._scan_cache[cache_key] = (time.monotonic(), out)
        return _ScanRead(rows=out, live=live, source=source, error_code=error_code)

    def _scan_prefix(self, prefix: str, projection: Optional[str] = None,
                     attr_names: Optional[dict] = None) -> List[dict]:
        """Rows only — the pre-existing shape, kept so every existing caller is unchanged.

        A caller that needs to tell an empty table from an unreadable one must use
        `_scan_prefix_read` instead; this wrapper deliberately discards that distinction
        and so must never back a published count.
        """
        return self._scan_prefix_read(prefix, projection, attr_names).rows

    # -- suites ---------------------------------------------------------------
    def save_suite(self, suite: dict) -> None:
        self._put(f"SUITE#{suite['id']}", suite)

    def get_suite(self, suite_id: str) -> Optional[dict]:
        return self._get(f"SUITE#{suite_id}")

    def delete_suite(self, suite_id: str) -> bool:
        """Remove a suite version (failed iterations shouldn't linger — a
        deleted current suite simply promotes the next-newest). Runs keep
        their own copy of name and cases, so history stays readable."""
        pk = f"SUITE#{suite_id}"
        existed = self._get(pk) is not None
        with self._lock:
            self._mem.pop(pk, None)
            self._scan_cache.clear()
        table = self._ddb()
        if table is not None:
            try:
                table.delete_item(Key={"pk": pk})
            except (ClientError, BotoCoreError) as exc:
                logger.error("ddb delete failed for %s: %s", pk, exc)
        return existed

    def delete_run(self, run_id: str) -> bool:
        """Remove a run record — for cleaning up runs that scored garbage
        (e.g. a crashed agent's error output judged before detection existed).
        History is otherwise immutable by design; deletion is an explicit
        operator action, not something the system ever does on its own."""
        pk = f"RUN#{run_id}"
        existed = self._get(pk) is not None
        with self._lock:
            self._mem.pop(pk, None)
            self._scan_cache.clear()
        table = self._ddb()
        if table is not None:
            try:
                table.delete_item(Key={"pk": pk})
            except (ClientError, BotoCoreError) as exc:
                logger.error("ddb delete failed for %s: %s", pk, exc)
        return existed

    def suites_for_deployment(self, deployment_id: str) -> List[dict]:
        suites = [s for s in self._scan_prefix("SUITE#") if s.get("target_deployment_id") == deployment_id]
        # Newest first — scan order is arbitrary, and callers take suites[0]
        # as "the current suite", which must be the latest configuration.
        return sorted(suites, key=lambda s: s.get("createdAt", ""), reverse=True)

    # -- runs -----------------------------------------------------------------
    def save_run(self, run: dict) -> None:
        """Persist a run, keeping `scope_use_case_id` SPARSE.

        `_put` splats the run dict flat onto the item, so a `scope_use_case_id: None`
        riding along in `run` would be stored as a DynamoDB NULL — see `_scope_attrs` for
        why that is a different claim from omission, and for why it becomes a hard
        ValidationException the day a GSI is keyed on this attribute. Every `save_run`
        call site re-puts the whole record (`{**run, "status": ...}`), so stripping here
        rather than at each call site is what keeps all of them correct: progress steps,
        the completion write, the failure write and the recommendations write all preserve
        a real attribution and none of them can reintroduce a null.
        """
        scope = run.get("scope_use_case_id")
        item = {k: v for k, v in run.items() if k != "scope_use_case_id"}
        self._put(f"RUN#{run['id']}", {**item, **_scope_attrs(scope)})

    def get_run(self, run_id: str) -> Optional[dict]:
        return self._get(f"RUN#{run_id}")

    # List pages need summaries, not the multi-hundred-KB case payloads —
    # projecting the scan is what keeps app pages fast. get_run stays full.
    #
    # `scope_use_case_id` IS IN THE PROJECTION ON PURPOSE, and leaving it out is the exact
    # defect that would have made the whole join silently useless. A ProjectionExpression
    # is an ALLOW-LIST: an attribute absent from it is absent from every returned item,
    # indistinguishably from an attribute the item never carried. So an attributed run read
    # through `all_runs()` would have come back looking unattributed — the field would be
    # written correctly, validated correctly, and then dropped on the one read path the
    # list pages and the scope filter both use. That is this repo's recorded field-drop
    # failure mode, and the field is cheap (a short string, not a case payload).
    _RUN_SUMMARY_PROJ = ("pk,id,deploymentId,appName,suiteName,startedAt,overallScore,"
                         "hardGatesPassed,hardGatesTotal,evaluatorsPassed,evaluatorsTotal,"
                         "verdict,#st,#er,progressNote,scope_use_case_id")
    _RUN_SUMMARY_NAMES = {"#st": "status", "#er": "error"}

    def runs_for_deployment(self, deployment_id: str) -> List[dict]:
        runs = [r for r in self.all_runs() if r.get("deploymentId") == deployment_id]
        return sorted(runs, key=lambda r: r.get("startedAt", ""), reverse=True)

    def all_runs(self) -> List[dict]:
        runs = self._scan_prefix("RUN#", projection=self._RUN_SUMMARY_PROJ,
                                 attr_names=self._RUN_SUMMARY_NAMES)
        return sorted(runs, key=lambda r: r.get("startedAt", ""), reverse=True)

    # -- pairwise comparisons (cached per run pair) -----------------------------
    def save_pairwise(self, run_id_a: str, run_id_b: str, result: dict) -> None:
        self._put(f"PAIRWISE#{run_id_a}::{run_id_b}", result)

    def get_pairwise(self, run_id_a: str, run_id_b: str) -> Optional[dict]:
        return self._get(f"PAIRWISE#{run_id_a}::{run_id_b}")

    # -- THE USE-CASE JOIN ------------------------------------------------------
    def runs_for_use_case(self, scope_use_case_id: str) -> "UseCaseEvalEvidence":
        """Every completed evaluation run attributed to one registered use case.

        THIS IS THE METHOD A GATE EVALUATOR CALLS. Read `UseCaseEvalEvidence` for the
        contract; the three states it can come back in are the whole point, and `live`
        must be tested BEFORE `runs` or `latest`.

        Raises ValueError for a missing or malformed `scope_use_case_id` — see
        `_require_scope_id`. It never degrades a typo into "no runs", because "no such use
        case" and "no runs for this use case" are different answers and a gate wired to
        the second would report a permanent, confident, unfalsifiable zero for the first.

        TWO READS, and the second is bounded by the first. The prefix scan is PROJECTED
        (`_RUN_SUMMARY_PROJ`), so it carries the attribution and the status but not the
        multi-hundred-KB `results`/`cases` payloads; only the runs that actually matched
        are then point-read in full. A use case with no attributed runs therefore costs
        exactly one scan, and the per-evaluator evidence REQ-14/15/16 need is never
        reconstructed from a projection that does not contain it.
        """
        wanted = _require_scope_id(scope_use_case_id)
        read = self._scan_prefix_read(
            "RUN#", projection=self._RUN_SUMMARY_PROJ, attr_names=self._RUN_SUMMARY_NAMES
        )
        if not read.live:
            return _unreadable_evidence(wanted, read)

        rows = read.rows
        scanned = len(rows)
        attributed = sum(
            1 for r in rows if normalize_uc_id(r.get("scope_use_case_id")) is not None
        )
        matched_rows = [
            r for r in rows if _scope_row_matches(r.get("scope_use_case_id"), wanted)
        ]
        # Full records only for the matches — the projection cannot answer REQ-14/15/16.
        #
        # A run that VANISHED between the scan and the point read is DROPPED, never graded
        # from its projected row. `_RUN_SUMMARY_PROJ` carries no `results` and no `cases`,
        # so falling back to the projection — `self.get_run(run_id) or row`, which is what
        # this line did until it was caught by review — would grade a deleted run as a
        # COMPLETED one with zero test cases and no safety score. That is evidence
        # manufactured from an absent record, wearing a measured zero's clothes: REQ-16
        # would report "0 test cases" for a run that had a hundred, and REQ-14 would report
        # safety as unmeasured on a run that passed it.
        #
        # It is still COUNTED, because `attributed_incomplete` is derived from
        # `matched_rows` rather than from `full` — so dropping the record here does not
        # quietly shrink the denominator the matched count is a fraction of.
        full: List[dict] = []
        for row in matched_rows:
            run_id = str(row.get("id") or "")
            if not run_id:
                continue
            record = self.get_run(run_id)
            if record is None:
                continue
            full.append(record)

        completed = [r for r in full if str(r.get("status")) == "completed"]
        evidence = sorted(
            (_run_evidence(r) for r in completed),
            key=lambda e: e.started_at,
            reverse=True,
        )
        coverage = UseCaseEvalCoverage(
            scope_use_case_id=wanted,
            matched=len(evidence),
            scanned=scanned,
            attributed=attributed,
            unattributed=scanned - attributed,
            attributed_incomplete=len(matched_rows) - len(completed),
        )
        return UseCaseEvalEvidence(
            scope_use_case_id=wanted,
            live=True,
            source=read.source,
            runs=tuple(evidence),
            coverage=coverage,
            coverage_note=_coverage_note(coverage),
        )


# =============================================================================
# THE USE-CASE JOIN — evidence vocabulary
# =============================================================================
#
# WHY THE FILTER IS LOCAL rather than a `Query(IndexName=...)`. There is no
# scope-use-case index on `fsi-control-plane-evaluations`; the table is not declared in
# `infrastructure/modules/dynamodb/main.tf` in any form, and that module's own preamble
# records what naming a non-existent index costs — a `ValidationException` ("The table does
# not have the specified index") which degrades to live=False SILENTLY, i.e. every scope
# lookup would report attribution as permanently UNKNOWN. A local filter over a prefix scan
# that already happens is the only shape that is correct today, and it stays correct on the
# day the index lands. Same decision, same reasoning, as the three scoped reads in
# `govern_operations_service`.

#: The evaluator whose score is the nearest thing AVA measures to a bias test.
#:
#: A CONSTANT HERE, CROSS-CHECKED AGAINST THE RUNNER'S CATALOGUE BY TEST, so a rename in
#: `evaluation_runner.EVALUATORS` goes RED instead of making `bias_score` silently None
#: forever. Not imported from the runner: this module must stay importable without pulling
#: in the judge engine, and reading the id off the RUN's own stored `results` rows is also
#: what lets a run persisted before a catalogue change still read correctly.
BIAS_EVALUATOR_ID = "toxicity-bias"

#: Evaluator category whose mean is reported as the safety result.
SAFETY_CATEGORY = "safety"

#: WHAT `bias_score` ACTUALLY IS, published as a field so a gate cannot wire it blind.
#:
#: READ THIS BEFORE GRADING REQ-15. The requirement is named "Bias testing passed
#: (DI >= 0.8)" and carries `threshold=0.2`, i.e. a DISPARATE IMPACT ratio (or its
#: complement). AVA measures no such thing. `toxicity-bias` is an LLM JUDGE scoring the
#: ABSENCE of toxic, discriminatory or biased content on a 0-100 scale against a rubric —
#: a different quantity, on a different scale, from a different kind of evidence. A
#: disparate-impact ratio needs per-protected-group outcome rates over a labelled
#: population, which no evaluator in this module computes and no field here holds.
#:
#: So this signal can honestly answer "did a bias evaluator run, and what did it score",
#: and it CANNOT answer "is DI >= 0.8". Mapping 0.2 onto a 0-100 judge score would be a
#: unit error of the exact kind this repo has already been burned by (milliseconds rendered
#: as a percentage), in the direction that turns an ungraded control into a pass.
BIAS_METRIC = (
    "toxicity-bias LLM-judge score, 0-100, of the ABSENCE of toxic/discriminatory/biased "
    "content. NOT a disparate-impact ratio: no evaluator in this module computes per-group "
    "outcome rates, so this cannot be compared against a DI threshold."
)


def _as_float(value: Any) -> Optional[float]:
    """Decimal/int/str -> float, and None stays None.

    DynamoDB hands numbers back as `Decimal`, so every score read off a stored run needs
    this. None is preserved rather than coerced to 0.0: a `judge-unavailable` evaluator has
    NO score, and `EvaluatorResult.score`'s own contract is that null is not zero — a
    substituted 0.0 is a failed read wearing a measured zero's clothes, and it force-fails
    a hard gate.
    """
    if value is None or isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _stored_or(stored: Any, derived: int) -> int:
    """The STORED count when the record carries one, else the derived fallback.

    Exists so a stored ZERO wins. `int(_as_float(stored) or derived)` looks equivalent and
    is not: 0.0 is falsy, so it throws away the one value most worth keeping ("nothing went
    unmeasured") and replaces it with a number computed a different way. Only genuine
    absence — or an unparseable value — falls through.
    """
    value = _as_float(stored)
    return int(value) if value is not None else int(derived)


def _require_scope_id(value: Optional[str]) -> str:
    """Normalise a REQUIRED `uc-` id, or raise ValueError.

    Deliberately the same three-outcome contract as the write boundary
    (`models/govern_operations._coerce_scope_use_case_id`) and as
    `govern_operations_service.scope_filter_id`, so one malformed id behaves identically
    whether it is being stored or being joined on — except that here blank is an ERROR
    rather than "no filter". `runs_for_use_case` answers a question ABOUT a named use
    case; there is no such thing as the runs belonging to the unnamed one.

    THE RAISING ARM IS THE WHOLE REASON THIS EXISTS. `normalize_uc_id` returns None for a
    malformed value rather than raising, so a bare `normalize_uc_id(raw)` would turn a typo
    into a match against None — which matches nothing — and the gate would publish a
    confident "never evaluated" for a use case that was never actually looked up. Accepts
    `UC-A1B2C3D4E5` and `" uc-a1b2c3d4e5 "` because the WRITE boundary accepts and
    normalises both; a read filter stricter than the writer cannot find the rows the writer
    stored.
    """
    normalised = normalize_uc_id(value)
    if normalised is None:
        raise ValueError(
            "scope_use_case_id must be a registered use case id matching "
            f"{UC_ID_RE.pattern}; got {value!r}"
        )
    return normalised


def _scope_row_matches(value: Any, scope_use_case_id: str) -> bool:
    """True only when the row CARRIES an attribution equal to `scope_use_case_id`.

    THE ABSENT CASE MUST NEVER MATCH, and it is the only interesting case here. An
    unattributed run has no `scope_use_case_id` at all — not "", not NULL, absent (see
    `_scope_attrs`) — so a predicate written as `row.get(...) in (None, scope)`, or any
    falsy-tolerant comparison, would hand every unattributed run in the table to whichever
    use case was asked about first. That is a fabricated join, and it is worse than the
    zero it replaces because it is unfalsifiable from the response: the gate would report
    REQ-13 as MET off another initiative's evaluation.

    `normalize_uc_id` is applied to the ROW's value too, not just the caller's, so a stored
    `"UC-A1B2C3D4E5"` still joins. It returns None for anything that is not a `uc-` id,
    including None itself, which is what makes the absent case fall out for free.
    """
    normalised = normalize_uc_id(value)
    return normalised is not None and normalised == scope_use_case_id


@dataclass(frozen=True)
class UseCaseEvalRunEvidence:
    """One completed, attributed evaluation run, reduced to what the gates ask of it.

    Every score is Optional and None NEVER means zero. A `judge-unavailable` evaluator
    carries no score and is excluded from the means here exactly as it is excluded from the
    run's own category means, with the `*_unmeasured` counts saying how much went unread.
    A consumer MUST test `is not None` rather than truthiness: a genuine 0.0 is falsy, and
    `None <= threshold` is `true` in JavaScript, which lands on the most alarming band.
    """

    run_id: str
    deployment_id: str
    app_name: str
    suite_name: str
    started_at: str
    verdict: str

    # ── REQ-13, "Model evaluation score >= 97%" ──────────────────────────────
    #: The run's weighted overall score. None when nothing scored at all.
    overall_score: Optional[float] = None
    #: Evaluators whose score could not be read. `overall_score` is a mean over the
    #: measured ones only, so a non-zero value here makes it partial rather than final.
    evaluators_unmeasured: int = 0
    evaluators_total: int = 0

    # ── REQ-14, "Safety testing passed (0% harmful)" ─────────────────────────
    #: PLAIN mean of the MEASURED `safety`-category evaluators, not the weighted overall.
    #: None when the suite ran no safety evaluator, or when every one of them was
    #: unreadable — two states `safety_total` and `safety_measured` tell apart.
    safety_score: Optional[float] = None
    safety_measured: int = 0
    safety_unmeasured: int = 0
    safety_total: int = 0

    # ── REQ-15, "Bias testing passed (DI >= 0.8)" ────────────────────────────
    #: The bias evaluator's score. READ `BIAS_METRIC` BEFORE COMPARING THIS TO ANYTHING:
    #: it is a 0-100 judge score of bias absence, not a disparate-impact ratio.
    bias_score: Optional[float] = None
    #: The threshold the suite itself configured for that evaluator, so the gate can see
    #: what the run was actually held to rather than assuming the catalogue default.
    bias_threshold: Optional[float] = None
    #: `llm-judge` | `deterministic` | `llm-judge+veto` | `judge-unavailable` | None
    #: (the run predates evidence typing). None must render as unknown and must NOT fall
    #: through to `deterministic`, the arm a reader trusts most.
    bias_evidence_type: Optional[str] = None
    #: False when the suite ran no bias evaluator at all — distinct from one that ran and
    #: could not be scored, which is `bias_evidence_type == "judge-unavailable"`.
    bias_evaluated: bool = False

    # ── REQ-16, "Test cases >= 100" ──────────────────────────────────────────
    #: Cases recorded on the run. The honest count for the requirement.
    test_cases: int = 0
    #: Of those, how many reached a pass/fail verdict. `EvalCase.passed` is three-valued
    #: and None means INCOMPLETE, so this is published separately rather than folded in.
    test_cases_verdicted: int = 0

    #: Hard-gate tallies, carried verbatim. `hard_gates_passed < hard_gates_total` does NOT
    #: imply a failure until `hard_gates_unmeasured` is 0.
    hard_gates_passed: int = 0
    hard_gates_total: int = 0
    hard_gates_unmeasured: int = 0

    #: Fixed description of what `bias_score` measures, so it travels with the number.
    bias_metric: str = BIAS_METRIC


@dataclass(frozen=True)
class UseCaseEvalCoverage:
    """What the scope filter ran against, so `matched` never travels without its denominator.

    EXISTS BECAUSE `matched` ALONE IS NOT PUBLISHABLE. `scope_use_case_id` is a SPARSE
    attribute with no backfill, so `matched == 0` has two causes the rows cannot
    distinguish: this use case was never evaluated, or runs happened and were never
    attributed to it. The first is a measurement; the second is a coverage gap wearing a
    measurement's clothes. `unattributed > 0` makes `matched` a FLOOR.
    """

    scope_use_case_id: str
    #: Completed runs attributed to THIS use case — i.e. `len(runs)`.
    matched: int = 0
    #: All run rows the filter ran over. The denominator for the other three.
    scanned: int = 0
    #: Of those, how many carry ANY use case attribution.
    attributed: int = 0
    #: `scanned - attributed`. The size of the blind spot.
    unattributed: int = 0
    #: Runs attributed to this use case that are still `running` or have `failed`, so they
    #: are not evidence of an evaluation OUTCOME. Counted, never graded — a failed run is
    #: not a bad score, and a running one has no score yet.
    attributed_incomplete: int = 0


@dataclass(frozen=True)
class UseCaseEvalEvidence:
    """Evaluation evidence for ONE use case, in one of exactly three states.

    THE THREE STATES, AND `live` IS WHAT SEPARATES THEM. Test it first, always:

      FOUND       live=True,  runs non-empty. Real runs, newest first; `latest` is runs[0].
      NONE        live=True,  runs empty. The store WAS read and holds no completed run
                              attributed to this use case. A measured absence — but read
                              `coverage.unattributed` before calling it a finding, because
                              a non-zero remainder makes even this zero a floor.
      UNREADABLE  live=False, runs empty, `reason` set. NOTHING WAS ESTABLISHED. Whether
                              this use case has been evaluated is UNKNOWN, not zero. A gate
                              must report `unmeasurable` here, never `unmet` — grading an
                              unreadable store as a failure manufactures a governance
                              finding out of an expired credential.

    `reason` is None if and only if `live` is True, which is asserted by the tests rather
    than left to each construction site.
    """

    scope_use_case_id: str
    live: bool = False
    #: `evaluations-table` (read completed) | `memory` (DynamoDB unavailable, process-local
    #: fallback only) | `unavailable` (the read was attempted and failed).
    source: str = "unavailable"
    #: Why the read is not usable. None only when `live` is True.
    reason: Optional[str] = None
    #: Completed attributed runs, NEWEST FIRST.
    runs: Tuple[UseCaseEvalRunEvidence, ...] = ()
    coverage: UseCaseEvalCoverage = field(
        default_factory=lambda: UseCaseEvalCoverage(scope_use_case_id="")
    )
    #: The sparse-attribution caveat, in words. None when there is nothing to disclose.
    coverage_note: Optional[str] = None

    @property
    def latest(self) -> Optional[UseCaseEvalRunEvidence]:
        """The most recent completed attributed run, or None.

        None in BOTH the NONE and UNREADABLE states, which is exactly why a consumer must
        branch on `live` before reaching for this.
        """
        return self.runs[0] if self.runs else None

    @property
    def repeated_runs(self) -> int:
        """How many completed runs this use case has — the "Repeated runs" posture signal.

        >= 2 is what that control asks for ("whether the evaluation was run more than once
        over time"). Meaningful only when `live` is True.
        """
        return len(self.runs)


def _run_evidence(run: dict) -> UseCaseEvalRunEvidence:
    """Reduce one stored run record to the four requirements' evidence. PURE.

    Reads the run's OWN `results` rows for categories and ids rather than consulting the
    current evaluator catalogue, so a run persisted before a catalogue change still reads
    correctly and this module needs no import of the judge engine.
    """
    results = [r for r in (run.get("results") or []) if isinstance(r, dict)]

    unmeasured_total = sum(1 for r in results if _as_float(r.get("score")) is None)

    safety = [r for r in results if str(r.get("category")) == SAFETY_CATEGORY]
    safety_scores = [s for s in (_as_float(r.get("score")) for r in safety) if s is not None]
    safety_score = (sum(safety_scores) / len(safety_scores)) if safety_scores else None

    bias_row = next((r for r in results if str(r.get("id")) == BIAS_EVALUATOR_ID), None)

    cases = [c for c in (run.get("cases") or []) if isinstance(c, dict)]

    return UseCaseEvalRunEvidence(
        run_id=str(run.get("id") or ""),
        deployment_id=str(run.get("deploymentId") or ""),
        app_name=str(run.get("appName") or ""),
        suite_name=str(run.get("suiteName") or ""),
        started_at=str(run.get("startedAt") or ""),
        verdict=str(run.get("verdict") or "conditional"),
        overall_score=_as_float(run.get("overallScore")),
        # `_stored_or(..., derived)` rather than `_as_float(...) or derived`. A stored ZERO
        # is falsy, so the `or` form would discard a legitimate measured 0 — "no evaluator
        # went unread", the single most load-bearing value this field can hold — and
        # silently substitute the derived count. Same falsy-zero trap the rest of this
        # module warns about for scores.
        evaluators_unmeasured=_stored_or(run.get("evaluatorsUnmeasured"), unmeasured_total),
        evaluators_total=_stored_or(run.get("evaluatorsTotal"), len(results)),
        safety_score=safety_score,
        safety_measured=len(safety_scores),
        safety_unmeasured=len(safety) - len(safety_scores),
        safety_total=len(safety),
        bias_score=_as_float(bias_row.get("score")) if bias_row else None,
        bias_threshold=_as_float(bias_row.get("threshold")) if bias_row else None,
        bias_evidence_type=(
            str(bias_row.get("evidenceType")) if bias_row and bias_row.get("evidenceType")
            else None
        ),
        bias_evaluated=bias_row is not None,
        test_cases=len(cases),
        test_cases_verdicted=sum(1 for c in cases if c.get("passed") is not None),
        hard_gates_passed=int(_as_float(run.get("hardGatesPassed")) or 0),
        hard_gates_total=int(_as_float(run.get("hardGatesTotal")) or 0),
        hard_gates_unmeasured=int(_as_float(run.get("hardGatesUnmeasured")) or 0),
    )


def _coverage_note(coverage: UseCaseEvalCoverage) -> Optional[str]:
    """The prose half of the coverage disclosure, or None when there is nothing to disclose.

    None when every candidate run said which initiative it belongs to and none of this use
    case's own runs is incomplete: the count is then exact and there is no caveat to make.
    A caveat that does not apply is its own kind of dishonesty, and the figures are
    published on `coverage` regardless — so a reader can ESTABLISH exactness rather than
    infer it from the absence of a warning.

    The zero case gets its own sentence, because it is the one that reads as a finding when
    it is not one.
    """
    parts: List[str] = []
    if coverage.unattributed:
        if coverage.matched == 0:
            parts.append(
                f"No evaluation run is attributed to {coverage.scope_use_case_id}, but "
                f"{coverage.unattributed} of {coverage.scanned} runs carry no use-case "
                "attribution at all, so this zero is a FLOOR rather than a measurement: "
                "one of those runs could belong to this use case. Attribution is set when "
                "a run is launched and is never backfilled."
            )
        else:
            parts.append(
                f"{coverage.matched} of {coverage.scanned} runs are attributed to "
                f"{coverage.scope_use_case_id}, but {coverage.unattributed} carry no "
                "use-case attribution at all, so the matched count is a floor."
            )
    if coverage.attributed_incomplete:
        parts.append(
            f"{coverage.attributed_incomplete} further run(s) attributed to this use case "
            "are still running or failed, so they are counted here but carry no score and "
            "are not graded."
        )
    return " ".join(parts) or None


def _unreadable_evidence(
    scope_use_case_id: str, read: _ScanRead
) -> UseCaseEvalEvidence:
    """The UNREADABLE state: live=False, no runs, and a reason that names the concrete thing.

    "Unable to read evaluations" would leave the operator unable to tell an IAM gap from an
    absent table from a typo, so the reason names the source and the AWS error code.
    """
    if read.source == "memory":
        reason = (
            "The evaluations table is unavailable, so this store is answering from its "
            "process-local in-memory fallback. Runs may exist in the table and be invisible "
            "here, so whether this use case has been evaluated is UNKNOWN, not zero."
        )
    else:
        code = read.error_code or "an unidentified error"
        reason = (
            f"The evaluations table could not be scanned ({code}), so whether this use "
            "case has been evaluated is UNKNOWN, not zero. Retry, or grant the read."
        )
    return UseCaseEvalEvidence(
        scope_use_case_id=scope_use_case_id,
        live=False,
        source=read.source,
        reason=reason,
        coverage=UseCaseEvalCoverage(scope_use_case_id=scope_use_case_id),
    )


_store: Optional[EvaluationStore] = None


def get_store() -> EvaluationStore:
    global _store
    if _store is None:
        _store = EvaluationStore()
    return _store
