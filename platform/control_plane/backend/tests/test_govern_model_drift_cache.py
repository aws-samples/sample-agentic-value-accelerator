"""A retirement must reach the drift surface, not just the spine it reads.

WHAT WAS BROKEN. `services/govern_model_drift_service.py` keeps its OWN 600s TTL cache over
a response whose population it reads out of the onboarding spine, and `_fetch_population`
EXCLUDES every row with `decommissioned is True`. The retirement write dropped the spine's
cache (`invalidate_onboarding_cache`, commit a1c05a91) and did not drop this one, so after
that fix the two surfaces disagreed in a NEW place: `GET /govern/models/onboarding`
reported a model retired immediately, while `GET /govern/model-drift` went on publishing it
as a live row needing an evaluation -- counted in `totals.models_total`, in
`totals.drift_never_evaluated` and in the staleness denominator -- for up to its own TTL.

THE EXCLUSION'S REACH IS NARROWER THAN ITS DOCSTRING READS, and both arms are pinned below.
`ids` is `set(by_model) | set(population)`, so dropping a model from the POPULATION deletes
its row only when it has NO evaluation history. A retired model that HAS scored evaluations
keeps its row and loses its metadata instead -- `display_name`, `lifecycle`, `in_use` and
`invocations` all go null, and `models_total` does not move. Either way the cached response
is wrong until the key is dropped, which is what this file gates; the difference matters
only to a reader who would otherwise expect a retired model to vanish from this surface.

A SECOND CACHE IN FRONT OF A FIXED ONE REINSTATES THE DEFECT IT FIXED, and the inversion is
the same one the exclusion was written to prevent: the act of retiring a model GREW a defect
count on one surface while shrinking it on the other.

WHICH WRITES QUALIFY IS DECIDED BY THE READER, AND THIS READER IS NARROWER THAN THE SPINE'S.
`_fetch_population` takes exactly five things -- `display_name`, `lifecycle`, `in_use`,
`invocations` and the `decommissioned` exclusion -- so the set of writes that must invalidate
here is SMALLER than the set that must invalidate the spine. Three writes that move the spine
move nothing published here, and each gets a test below that proves the non-need rather than
asserting it:

  * an approval-queue decision or a new queue request -> moves `approved`, `stage`,
    `blocking_reason` and three funnel counts, none of them read here. Queue rows are also
    absent from the spine's population union, so a decision cannot add or remove a row here.
  * a gate-threshold change -> re-judges `gate_verdict` and `stage`, neither published here.
  * a model-change-log entry -> rejected by both of the spine's decision parsers.

Invalidating for any of them would make that write pay for a cold leaderboard fan-out plus a
~33s spine read for data it cannot have changed, which is why the non-need is PINNED and not
merely documented.

HOW THIS FILE IS BUILT, because a cache test is unusually easy to write so that it proves
nothing:

  * EVERY WRITE TEST OBSERVES A STALE READ FIRST -- a second read inside the TTL showing an
    unchanged load count AND unchanged content -- before asserting the write cleared it. A
    test whose fixture never caches passes whether or not any invalidation exists.
  * THE STALE READ IS OBSERVED WITH THE SPINE CACHE ALREADY CLEARED, which is what isolates
    this defect from the one a1c05a91 fixed. A stale drift answer served over a FRESH spine
    can only come from the drift cache.
  * THE WRITER AND THE READER SHARE ONE TABLE. The retirement writes to an in-memory
    stand-in and the spine's decision read reads THAT SAME stand-in through the real
    `scan_model_decisions`, so "the write changed the answer" is produced by the code under
    test rather than hand-set by the fixture.
  * NOTHING IS ASSERTED OVER SOURCE TEXT. Every claim is behavioural -- a load count, a
    field value, the cache store itself. A source assertion would be satisfied by the comment
    that describes the line, which this repo has been bitten by three times.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core import ttl_cache
from core.model_drift import (
    STATUS_NEVER_EVALUATED,
    STATUS_SINGLE_OBSERVATION,
    STATUS_UNDECIDABLE,
    DriftThresholds,
    judge_key,
)
from models.govern_evals import EvalLeaderboardResponse, LeaderboardEntry, MetricScore
from models.govern_model_decommission import ModelDecommissionRequest
from models.govern_model_drift import ModelDriftResponse
from models.govern_model_gate_policy import GateThresholdsWriteRequest
from services import govern_model_drift_service as drift_mod
from services import govern_model_onboarding_service as onboard_mod
from services.govern_model_decommission_service import (
    DECISION_TYPE_DECOMMISSION,
    GovernModelDecommissionService,
)
from services.govern_model_drift_service import (
    GovernModelDriftService,
    invalidate_drift_cache,
)
from services.govern_model_gate_policy_service import PK, GovernModelGatePolicyService
from services.govern_model_onboarding_service import (
    GovernModelOnboardingService,
    invalidate_onboarding_cache,
)

#: The real metric-set signature from the live leaderboard, so the fixture carries the
#: production shape rather than a placeholder key.
SET_12_METRIC = "e8431d3f8f2b"
JUDGE_NOVA = ("amazon.nova-pro-v1:0",)

#: Three models that exercise all three drift statuses, which is what makes the content
#: assertions below sharp: retiring each one moves a DIFFERENT published field.
#:
#:   _M_EVALUATED  two scored jobs on one metric set -> an UNDECIDABLE series
#:   _M_SOLO       one scored job                    -> a SINGLE_OBSERVATION series
#:   _M_NEVER      no eval history at all            -> a NEVER_EVALUATED row
_M_EVALUATED = "amazon.nova-pro-v1:0"
_M_SOLO = "anthropic.claude-haiku-5-5"
_M_NEVER = "meta.llama-never-evaluated"

_TABLE = "fsi-control-plane-approval-requests"

#: Long enough to clear `REASON_MIN_CHARS` on both write paths.
_REASON = "superseded by Nova Micro after the Q4 cost review"
_GATE_REASON = "tightening the quality floor after the Q4 model review board decision"

#: The 50-vs-596 record pair that really coexists on this account. Their ratio is nine
#: times the 10% policy tolerance, which is what makes `_M_EVALUATED`'s series undecidable
#: rather than measured -- the live shape, not a convenient one.
_SMALL_RUN = 50
_LARGE_RUN = 596


@pytest.fixture(autouse=True)
def _isolate_cache():
    """`core.ttl_cache._store` is PROCESS-GLOBAL, so without this a neighbouring test that
    reads the drift surface or the spine leaves an entry behind and these tests see a hit
    they did not cause -- or, worse, miss one they did. Cleared on the way IN as well as
    OUT, because the pollution can arrive from any file in the suite."""
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


# ══════════════════════════════════════════════════════════════════════════════════════
# Fixtures: one fake decision table, a live-shaped leaderboard, and a REAL spine in front
# of a REAL drift service.
# ══════════════════════════════════════════════════════════════════════════════════════


class _FakeTable:
    """An in-memory stand-in for `fsi-control-plane-approval-requests`.

    `update_item` APPLIES the status flip to the stored row rather than recording the call,
    which is what makes the spine's later read see the decision. A fake that only recorded
    the call would let this file assert a cache drop while the underlying answer never
    changed -- i.e. it could not tell a working invalidation from a broken one.
    """

    def __init__(self, items: Optional[List[Dict[str, Any]]] = None):
        self.items: List[Dict[str, Any]] = [dict(i) for i in (items or [])]
        self.puts: List[Dict[str, Any]] = []
        #: `scan` returns nothing while `put_item` still sees the stored rows. The only way
        #: to reach the CONDITIONAL put: otherwise `build_plan`'s own read finds the record
        #: and short-circuits before the put is attempted.
        self.hide_from_scan = False

    def scan(self, **_kw):
        if self.hide_from_scan:
            return {"Items": []}
        return {"Items": [dict(i) for i in self.items]}

    def get_item(self, Key=None, **_kw):
        rid = (Key or {}).get("request_id")
        row = next((i for i in self.items if i.get("request_id") == rid), None)
        return {"Item": dict(row)} if row else {}

    def put_item(self, Item, ConditionExpression=None, **_kw):
        if ConditionExpression and any(
            i.get("request_id") == Item.get("request_id") for i in self.items
        ):
            from botocore.exceptions import ClientError

            raise ClientError(
                {"Error": {"Code": "ConditionalCheckFailedException"}}, "PutItem"
            )
        self.items.append(dict(Item))
        self.puts.append(dict(Item))
        return {}

    def update_item(self, Key=None, ExpressionAttributeValues=None, **_kw):
        rid = (Key or {}).get("request_id")
        row = next((i for i in self.items if i.get("request_id") == rid), None)
        if row is None:
            return {}
        vals = ExpressionAttributeValues or {}
        if ":st" in vals:
            row["status"] = vals[":st"]
        if ":d" in vals:
            row["decisions"] = vals[":d"]
        if ":u" in vals:
            row["updated_at"] = vals[":u"]
        return {"Attributes": dict(row)}


class _FakeAudit:
    """Captures audit appends. The retirement path appends one; it must not reach AWS."""

    def __init__(self):
        self.events: List[Any] = []

    def append(self, req, created_by=None, ts=None, control_action=None):
        self.events.append((req, created_by))

        class _E:
            id = "ae-000000000001"

        return _E()

    def was_buffered(self, _event_id):
        return False

    def query_events(self, **_kw):
        return []


def _entry(name, model, created, records, quality, safety):
    return LeaderboardEntry(
        job_name=name, models=[model], created_at=created,
        metric_set_key=SET_12_METRIC, records_scored=records,
        quality_mean=quality, safety_mean=safety,
        metrics=[MetricScore(metric=m, mean_score=v, count=records) for m, v in
                 (("Builtin.Coherence", quality), ("Builtin.Harmfulness", safety))],
        scale_exceeds_unit=False, scored=True,
        judge_models=list(JUDGE_NOVA), judge_key=judge_key(JUDGE_NOVA),
    )


def _leaderboard():
    """Two series: a two-job one (undecidable on sample mismatch) and a one-job one."""
    return EvalLeaderboardResponse(
        entries=[
            _entry("eval-novapro-small", _M_EVALUATED,
                   "2026-02-02T17:59:31.953153+00:00", _SMALL_RUN, 0.9189, 0.0067),
            _entry("eval-novapro-large", _M_EVALUATED,
                   "2026-02-05T15:02:41.639224+00:00", _LARGE_RUN, 0.9895, 0.0045),
            _entry("eval-haiku-solo", _M_SOLO,
                   "2026-10-08T10:00:00+00:00", _LARGE_RUN, 0.97, 0.002),
        ],
        total_completed=3, scored=3, unscored=0, live=True, source="bedrock-eval-s3",
    )


def _queue_row(
    model_id: str,
    *,
    request_id: str = "req-1",
    status: str = "pending",
    resource_kind: str = "model",
) -> Dict[str, Any]:
    """One approval-QUEUE row. No `decision_type`, which `is_queue_row` reads as a queue
    row -- the shape every row written before the discriminator existed carries."""
    return {
        "request_id": request_id,
        "resource_kind": resource_kind,
        "resource_id": model_id,
        "resource_label": model_id,
        "action": "invoke",
        "status": status,
        "decisions": [],
        "created_at": "2026-11-12T09:00:00+00:00",
        "updated_at": "2026-11-12T09:00:00+00:00",
    }


class _Harness:
    """A REAL drift service over a REAL spine over a REAL decision read over one fake table.

    Only the legs that would reach AWS are stubbed: the model catalog, the inference
    profiles, the spine's own evidence and usage reads, and the evaluation leaderboard.
    `_fetch_decisions` is left ALONE -- it delegates to the real
    `GovernModelDecommissionService.scan_model_decisions`, whose table is the same
    `_FakeTable` the writers write to. So the chain under test is
    writer -> table -> real decision read -> real spine join -> real drift join -> drift
    cache, with only the irrelevant legs replaced.

    TWO load counters, and both matter. `drift_loads` is the primary observable for this
    file; `spine_loads` is what lets a test prove it observed a stale DRIFT answer over a
    FRESH spine, which is the only thing that distinguishes this defect from the one
    already fixed in the spine.
    """

    def __init__(
        self,
        monkeypatch,
        table: _FakeTable,
        *,
        region: str = "us-east-1",
        thresholds: Optional[DriftThresholds] = None,
        leaderboard=None,
        usage: Optional[Dict[str, int]] = None,
    ):
        self.drift_loads = 0
        self.spine_loads = 0
        self.table = table

        monkeypatch.setattr(
            GovernModelDecommissionService, "table_name", staticmethod(lambda: _TABLE),
        )
        monkeypatch.setattr(
            GovernModelDecommissionService, "table_region",
            staticmethod(lambda: "us-east-2"),
        )
        monkeypatch.setattr(
            GovernModelDecommissionService, "_table", lambda _self: table,
        )

        spine = GovernModelOnboardingService(region=region)
        catalog = {
            m: {"name": m.split(".")[-1], "provider": "p", "lifecycle": "ACTIVE",
                "eol": None, "legacy_at": None}
            for m in (_M_EVALUATED, _M_SOLO, _M_NEVER)
        }
        monkeypatch.setattr(spine, "_fetch_catalog", lambda: (catalog, True))
        monkeypatch.setattr(spine, "_fetch_profile_only", lambda _c: ({}, True))
        monkeypatch.setattr(spine, "_fetch_evidence", lambda: ({}, True, 0, 0))
        use = dict(usage if usage is not None else {_M_EVALUATED: 12, _M_SOLO: 400})
        monkeypatch.setattr(
            spine, "_fetch_usage", lambda: (use, True, False, "cloudwatch-logs"),
        )
        real_spine_fetch = spine._fetch_onboarding

        def _count_spine():
            self.spine_loads += 1
            return real_spine_fetch()

        monkeypatch.setattr(spine, "_fetch_onboarding", _count_spine)
        self.spine = spine

        # The drift service constructs the spine lazily by NAME, so patching the module
        # attribute is what hands it this prepared instance.
        monkeypatch.setattr(
            onboard_mod, "GovernModelOnboardingService", lambda region=None, **kw: spine,
        )

        lb = leaderboard if leaderboard is not None else _leaderboard()
        import services.govern_evals_service as evals_mod
        monkeypatch.setattr(
            evals_mod, "GovernEvalsService",
            lambda region=None, **kw: type(
                "S", (), {"get_leaderboard": lambda _s, **k: lb})(),
        )

        self.svc = GovernModelDriftService(
            region=region, thresholds=thresholds or DriftThresholds(),
        )
        real_drift_fetch = self.svc._fetch_drift

        def _count_drift():
            self.drift_loads += 1
            return real_drift_fetch()

        monkeypatch.setattr(self.svc, "_fetch_drift", _count_drift)

    def read(self) -> ModelDriftResponse:
        return self.svc.get_drift()

    def rows_for(self, model_id: str):
        return [r for r in self.read().rows if r.model_id == model_id]


def _drift_keys() -> List[str]:
    """Drift keys read out of the CACHE STORE itself, not reconstructed from the prefix."""
    return [
        k for k in ttl_cache._store
        if k.startswith(drift_mod._DRIFT_CACHE_PREFIX)  # noqa: SLF001
    ]


def _onboarding_keys() -> List[str]:
    return [
        k for k in ttl_cache._store
        if k.startswith(onboard_mod._ONBOARDING_CACHE_PREFIX)  # noqa: SLF001
    ]


_STAMP = re.compile(r"(?: · )?Cached \d+s ago")


def _comparable(resp: ModelDriftResponse) -> dict:
    """The published response with the two fields that move on EVERY load removed.

    `evaluated_at` is `datetime.now()` and the note can gain a "Cached Ns ago" stamp, so a
    raw dump comparison between two loads could never be equal and an equality assertion
    over it would be vacuous. Everything else -- every row, every total, every note
    sentence -- is compared.
    """
    note = _STAMP.sub("", resp.note or "")
    return resp.model_copy(update={"evaluated_at": "", "note": note}).model_dump()


def _approval_app(monkeypatch, table: _FakeTable):
    """The real approval router over `table`, with role extraction satisfied.

    `_record_model_approval_change` is stubbed because it constructs a
    `GovernModelChangeService` and attempts a real DynamoDB write; leaving it live would
    reach AWS from a unit test. It runs AFTER the decision is recorded, so stubbing it
    cannot mask anything this file asserts.
    """
    from api.routes import approval_requests as ar
    from core import rbac
    from core.rbac import Role

    monkeypatch.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
    monkeypatch.setattr(ar.settings, "APPROVAL_REQUESTS_TABLE_NAME", _TABLE)
    monkeypatch.setattr(ar, "_table", lambda: table)
    monkeypatch.setattr(ar, "_record_model_approval_change", lambda *a, **kw: None)
    app = FastAPI()
    app.include_router(ar.router)
    return TestClient(app)


# ══════════════════════════════════════════════════════════════════════════════════════
# 1. THE STALE READ IS REAL, AND IT IS THE DRIFT CACHE. Without this, nothing below
#    proves anything.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_drift_cache_serves_a_pre_write_answer_even_over_a_FRESH_spine(monkeypatch):
    """THE DEFECT, reproduced with no writer involved and with the spine cache cleared.

    THE SPINE IS DELIBERATELY INVALIDATED BETWEEN THE TWO READS, so the second read's
    population comes from a spine that has re-read the decision store and knows about the
    retirement. The stale answer can therefore only be coming from the DRIFT cache -- which
    is precisely what distinguishes this defect from the one a1c05a91 fixed, and what a test
    that cleared nothing could not show.

    CROSSES THE BRANCH THREE WAYS: a miss (load 1), a hit over changed data (still load 1,
    still the old answer), and a miss again after invalidation (load 2, the new answer).
    """
    table = _FakeTable()
    h = _Harness(monkeypatch, table)

    first = h.read()
    assert h.drift_loads == 1
    assert h.spine_loads == 1
    assert first.population_measured is True
    assert [r.model_id for r in first.rows if r.model_id == _M_NEVER] == [_M_NEVER]
    assert first.totals.models_total == 3
    assert first.totals.drift_never_evaluated == 1

    # The tombstone lands in the store, exactly as a retirement would leave it, and the
    # SPINE cache is dropped so the spine itself is guaranteed to be current.
    table.items.append({
        "request_id": f"mdec-{_M_NEVER}",
        "decision_type": DECISION_TYPE_DECOMMISSION,
        "resource_kind": "model",
        "resource_id": _M_NEVER,
        "resource_label": _M_NEVER,
        "reason": _REASON,
        "decided_at": "2026-11-12T08:00:00+00:00",
        "decided_by": "someone-else@example.com",
    })
    assert invalidate_onboarding_cache() == 1
    assert h.spine.get_onboarding().rows, "the spine must still answer"
    spine_row = next(
        r for r in h.spine.get_onboarding().rows if r.model_id == _M_NEVER
    )
    assert spine_row.decommissioned is True, (
        "the SPINE has to be telling the truth, or this test is measuring the old defect"
    )

    second = h.read()
    assert h.drift_loads == 1, (
        "a second drift read inside the TTL must be a cache HIT, or this file tests nothing"
    )
    assert [r.model_id for r in second.rows if r.model_id == _M_NEVER] == [_M_NEVER], (
        "THE DEFECT: the spine says retired and the cached drift response still publishes "
        "the model as a live row needing an evaluation"
    )
    assert second.totals.models_total == 3
    assert second.totals.drift_never_evaluated == 1

    assert invalidate_drift_cache() == 1
    third = h.read()
    assert h.drift_loads == 2
    assert [r.model_id for r in third.rows if r.model_id == _M_NEVER] == []
    assert third.totals.models_total == 2
    assert third.totals.drift_never_evaluated == 0


def test_the_prefix_drop_clears_the_whole_key_FAMILY_a_writer_cannot_enumerate(monkeypatch):
    """ONE invalidation must clear every region and every threshold combination.

    The population is read out of the CACHE STORE itself rather than from the prefix
    constant, so this cannot be satisfied by the prefix agreeing with itself. Four reads
    that differ only in region and drift policy occupy four distinct keys -- which is the
    reason a writer cannot name the key it needs to drop: a retirement is recorded in
    us-east-2 by a route that holds no drift policy at all.

    AND THE TRAP IS ASSERTED DIRECTLY: `invalidate()` with the same string drops NOTHING,
    because it matches keys EXACTLY. That is the silent no-op `core/ttl_cache.py` warns
    about, and it is the single likeliest wrong fix for this defect.

    THE PREFIX IS ALSO ASSERTED NOT TO BE TOO WIDE. The onboarding entries sitting in the
    same process-global store must SURVIVE, so a prefix widened to `model-` -- which would
    make every retirement pay for a cold 33s spine read it has already paid for -- shows up
    here rather than as unexplained latency.
    """
    table = _FakeTable()
    tight = DriftThresholds(
        quality_drop=0.005, safety_rise=0.002, staleness_days=7,
        record_ratio_tolerance=0.5, min_span_hours=1,
    )
    for region in ("us-east-1", "eu-west-1"):
        for th in (None, tight):
            _Harness(monkeypatch, table, region=region, thresholds=th).read()

    keys = _drift_keys()
    assert len(keys) == 4, f"expected four distinct drift keys, got {keys}"
    assert _onboarding_keys(), (
        "the fixture must also hold a spine entry, or the over-wide-prefix half of this "
        "test is vacuous"
    )
    before_onboarding = len(_onboarding_keys())

    # The exact-key form, applied to the prefix, matches none of them.
    ttl_cache.invalidate(drift_mod._DRIFT_CACHE_PREFIX)  # noqa: SLF001
    assert len(_drift_keys()) == 4, (
        "invalidate() matches a key EXACTLY; using it with the prefix is the silent no-op "
        "that would leave this defect unfixed while looking fixed"
    )

    assert invalidate_drift_cache() == 4
    assert _drift_keys() == []
    assert len(_onboarding_keys()) == before_onboarding, (
        "the drift prefix dropped onboarding entries too, so every retirement now pays for "
        "a cold spine read a second time"
    )


def test_the_read_key_and_the_invalidated_prefix_come_from_one_constant(monkeypatch):
    """A regression guard on the SHAPE, and on the two sides AGREEING.

    The key is captured by spying on `get_or_load`, so it is the string the read actually
    used and not a reconstruction of it. What this fails on is either side carrying a
    LITERAL -- the shape the code had before this fix, `f"model-drift:{region}:..."` typed
    into `get_drift` -- because a literal can drift away from the prefix the invalidator
    drops and the only symptom would be the stale read coming back.
    """
    captured: Dict[str, str] = {}
    real = drift_mod.get_or_load

    def _spy(key, ttl, loader, should_cache=None):
        captured["key"] = key
        return real(key, ttl, loader, should_cache=should_cache)

    monkeypatch.setattr(drift_mod, "get_or_load", _spy)
    _Harness(monkeypatch, _FakeTable(), region="eu-west-1").read()

    assert captured["key"].startswith(drift_mod._DRIFT_CACHE_PREFIX)  # noqa: SLF001
    # And the key is not JUST the prefix: the region and all five drift thresholds are in
    # it, so two differently-configured services cannot share one entry.
    tail = captured["key"][len(drift_mod._DRIFT_CACHE_PREFIX):]  # noqa: SLF001
    assert tail.split(":")[0] == "eu-west-1"
    assert len(tail.split(":")) == 6, f"region + five thresholds, got {tail!r}"
    # The prefix the invalidator drops really does match the key the read used -- asserted
    # by DROPPING it, not by comparing the two strings.
    assert invalidate_drift_cache() == 1


# ══════════════════════════════════════════════════════════════════════════════════════
# 2. THE WRITE THAT QUALIFIES. It observes the stale read first, then clears it.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_a_recorded_retirement_is_visible_to_the_very_next_drift_read(monkeypatch):
    """THE FIX, driven through the real `apply` -- conditional put, audit append and all.

    The retired model here has NO evaluation history, which is the case where the exclusion
    removes a row outright: `rows`, `totals.models_total`, `totals.drift_never_evaluated`
    and the staleness roll-up all move together. Retiring a model used to GROW
    `drift_never_evaluated` on this surface while the spine reported it retired.
    """
    table = _FakeTable()
    h = _Harness(monkeypatch, table)
    audit = _FakeAudit()
    monkeypatch.setattr(
        GovernModelDecommissionService, "_audit_service", staticmethod(lambda: audit),
    )

    before = h.read()
    assert before.totals.models_total == 3
    assert before.totals.drift_never_evaluated == 1
    assert before.totals.models_never_evaluated == 1

    # THE STALE READ, observed before the write: same load count AND same content, so the
    # fixture is known to cache.
    assert _comparable(h.read()) == _comparable(before)
    assert h.drift_loads == 1

    svc = GovernModelDecommissionService(region="us-east-1")
    result = svc.apply(
        ModelDecommissionRequest(model_id=_M_NEVER, reason=_REASON),
        actor="carol@example.com",
    )
    assert result.applied is True, result.note
    assert any(i.get("decision_type") == DECISION_TYPE_DECOMMISSION for i in table.items)

    after = h.read()
    assert h.drift_loads == 2, (
        "the retirement did not invalidate the drift cache, so /govern/model-drift would "
        "keep publishing a retired model as a live row needing an evaluation for up to its "
        "600s TTL while /govern/models/onboarding reported it retired"
    )
    assert [r.model_id for r in after.rows if r.model_id == _M_NEVER] == []
    assert after.totals.models_total == 2
    assert after.totals.drift_never_evaluated == 0
    assert after.totals.models_never_evaluated == 0
    # The two series that remain are untouched, so the drop is scoped to the retired model
    # rather than to the response.
    assert {r.drift_status for r in after.rows} == {
        STATUS_UNDECIDABLE, STATUS_SINGLE_OBSERVATION,
    }


def test_retiring_a_model_WITH_eval_history_strips_its_metadata_but_keeps_its_row(monkeypatch):
    """THE OTHER ARM OF THE EXCLUSION, and the one whose behaviour is easy to overstate.

    `ids` is the UNION of the eval-history set and the population, so excluding a retired
    model from the POPULATION does not delete its row when it has scored evaluations -- it
    strips the row's metadata to null. Four published fields move (`display_name`,
    `lifecycle`, `in_use`, `invocations`) and the row survives, so `models_total` does NOT
    change here.

    This is pinned rather than left implicit because the exclusion's own docstring explains
    it in terms of `drift_never_evaluated` and the staleness denominator, and a reader could
    reasonably conclude a retired model always leaves this surface. It does not.
    """
    table = _FakeTable()
    h = _Harness(monkeypatch, table)
    audit = _FakeAudit()
    monkeypatch.setattr(
        GovernModelDecommissionService, "_audit_service", staticmethod(lambda: audit),
    )

    before = h.rows_for(_M_EVALUATED)
    assert len(before) == 1
    assert before[0].display_name == "nova-pro-v1:0"
    assert before[0].lifecycle == "ACTIVE"
    assert before[0].in_use is True
    assert before[0].invocations == 12

    assert h.rows_for(_M_EVALUATED)[0].in_use is True
    assert h.drift_loads == 1, "the stale read must be a HIT, or the write proves nothing"

    svc = GovernModelDecommissionService(region="us-east-1")
    assert svc.apply(
        ModelDecommissionRequest(model_id=_M_EVALUATED, reason=_REASON),
        actor="carol@example.com",
    ).applied is True

    after_resp = h.read()
    assert h.drift_loads == 2
    after = [r for r in after_resp.rows if r.model_id == _M_EVALUATED]
    assert len(after) == 1, "a model with eval history keeps its row when retired"
    assert after[0].display_name is None
    assert after[0].lifecycle is None
    assert after[0].in_use is None
    assert after[0].invocations is None
    assert after_resp.totals.models_total == 3


def test_a_CONCURRENT_retirement_invalidates_even_though_this_call_wrote_nothing(monkeypatch):
    """`apply` has a second exit after the conditional put: another writer got there first,
    so `attribute_not_exists(request_id)` fails and this call writes nothing. The drift
    cache still has to go -- a tombstone that was absent when `build_plan` read the store IS
    THERE NOW, and the condition failing is proof of it.

    REACHING THE BRANCH TAKES `hide_from_scan`. Without it `build_plan`'s own read finds the
    record and returns `already_recorded` before any put is attempted, so the test would
    pass while never executing the line it claims to cover -- the "fixture does not cross
    the branch" trap this repo has recorded five times.
    """
    from services.govern_model_decommission_service import decision_id_for

    table = _FakeTable([{
        "request_id": decision_id_for(_M_NEVER),
        "decision_type": DECISION_TYPE_DECOMMISSION,
        "resource_kind": "model",
        "resource_id": _M_NEVER,
        "reason": _REASON,
        "decided_at": "2026-11-12T08:00:00+00:00",
        "decided_by": "someone-else@example.com",
    }])
    table.hide_from_scan = True
    h = _Harness(monkeypatch, table)
    audit = _FakeAudit()
    monkeypatch.setattr(
        GovernModelDecommissionService, "_audit_service", staticmethod(lambda: audit),
    )

    before = h.read()
    # `hide_from_scan` means the spine cannot see the tombstone yet, so the cached answer
    # genuinely does carry the model -- the stale state this exit has to clear.
    assert [r.model_id for r in before.rows if r.model_id == _M_NEVER] == [_M_NEVER]
    assert _comparable(h.read()) == _comparable(before)
    assert h.drift_loads == 1

    svc = GovernModelDecommissionService(region="us-east-1")
    result = svc.apply(
        ModelDecommissionRequest(model_id=_M_NEVER, reason=_REASON),
        actor="carol@example.com",
    )
    assert result.applied is False
    assert "concurrently" in (result.note or ""), (
        f"this test must reach the conditional-put branch, not the plan's early exit: "
        f"{result.note!r}"
    )
    assert table.puts == [], "the conditional put must have been REJECTED, not applied"

    h.read()
    assert h.drift_loads == 2, (
        "a retirement written by a concurrent caller left this process serving a drift "
        "response that predates a tombstone it has just proven exists"
    )


# ══════════════════════════════════════════════════════════════════════════════════════
# 3. THE WRITES THAT DO NOT QUALIFY. Each proves the non-need rather than asserting it:
#    the write LANDS and MOVES A SPINE FIELD, and the fresh drift answer is still
#    byte-identical to the stale one.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_an_approval_decision_moves_the_spine_and_NOTHING_this_surface_publishes(monkeypatch):
    """THE NON-NEED, PROVED IN BOTH DIRECTIONS.

    `_fetch_population` reads five things and `approved` is not one of them, so an approval
    cannot move a published drift field -- and queue rows are absent from the spine's
    population union, so it cannot add or remove a drift row either. Invalidating here would
    make every queue decision pay for a cold leaderboard fan-out plus a ~33s spine read for
    data it cannot have changed.

    THE FIXTURE CROSSES THE WRITE BOUNDARY, which is what stops this being vacuous: the
    spine's `approved` is asserted to go False -> True through the real endpoint. So the
    equality below is "the write landed and changed a spine field, and this surface still
    publishes exactly the same thing", not "nothing happened".
    """
    table = _FakeTable([_queue_row(_M_EVALUATED)])
    h = _Harness(monkeypatch, table)
    client = _approval_app(monkeypatch, table)

    before = h.read()
    assert _comparable(h.read()) == _comparable(before)
    assert h.drift_loads == 1
    assert next(
        r for r in h.spine.get_onboarding().rows if r.model_id == _M_EVALUATED
    ).approved is False

    resp = client.post("/approval-requests/req-1/approve", json={"comment": "cost review"})
    assert resp.status_code == 200, resp.text
    assert table.items[0]["status"] == "approved"

    # The drift entry survives: no cold re-read was paid for.
    assert h.drift_loads == 1
    h.read()
    assert h.drift_loads == 1, (
        "an approval dropped the drift cache, so every queue decision now pays for a cold "
        "leaderboard fan-out and a ~33s spine read for a field this surface never reads"
    )

    # The write really did move the spine.
    assert next(
        r for r in h.spine.get_onboarding().rows if r.model_id == _M_EVALUATED
    ).approved is True

    # And a FORCED fresh drift read is identical, which is the half that proves the
    # non-need rather than merely pinning the current wiring.
    assert invalidate_drift_cache() == 1
    after = h.read()
    assert h.drift_loads == 2
    assert _comparable(after) == _comparable(before), (
        "an approval moved a field this surface publishes, so it must invalidate here too"
    )


def test_a_gate_threshold_write_moves_the_spine_and_NOTHING_this_surface_publishes(monkeypatch):
    """THE SECOND NON-NEED, and it holds for two independent reasons.

    A threshold change re-judges `gate_verdict` and `stage`, neither of which is published
    here. Independently: `_fetch_population` builds the spine with DEFAULT
    `GateThresholds()` rather than `effective_gate_thresholds()`, so a stored policy does
    not reach this surface at all.

    THE WRITE IS DRIVEN THROUGH THE REAL `write_thresholds`, and its effect is asserted on
    the one cache it DOES move -- the spine's -- so "nothing changed here" is established
    against a write that demonstrably changed something.
    """
    table = _FakeTable([_queue_row(_M_EVALUATED)])
    h = _Harness(monkeypatch, table)

    class _GateTable:
        def __init__(self):
            self.writes: List[Dict[str, Any]] = []

        def query(self, **_kw):
            return {"Items": [{
                "pk": PK, "sk": "2026-11-09T12:00:00+00:00#deadbeef",
                "decision_type": "model_gate_threshold",
                "quality_floor": 0.90, "safety_ceiling": 0.02, "min_records": 100,
                "set_by": "alice@example.com", "set_at": "2026-11-09T12:00:00+00:00",
                "reason": _GATE_REASON,
            }]}

        def put_item(self, **kwargs):
            self.writes.append(kwargs)
            return {}

    gate_table = _GateTable()
    gate = GovernModelGatePolicyService(
        table_name="fsi-control-plane-govern-enforcement",
        region="us-east-2",
        spine_loader=h.spine.get_onboarding,
    )
    gate._table = lambda: gate_table  # noqa: SLF001

    before = h.read()
    assert _comparable(h.read()) == _comparable(before)
    assert h.drift_loads == 1
    assert _drift_keys(), "the fixture must hold a cached drift response"

    resp = gate.write_thresholds(
        GateThresholdsWriteRequest(
            quality_floor=0.85, safety_ceiling=0.03, min_records=10,
            reason=_GATE_REASON, dry_run=False,
        ),
        actor="carol@example.com",
    )
    assert resp.state == "written", f"{resp.refusals} {resp.refusal_detail}"
    assert len(gate_table.writes) == 1

    # The write DID clear the spine's entries -- proof it is not a no-op -- and left the
    # drift entry alone.
    assert _onboarding_keys() == []
    assert len(_drift_keys()) == 1, (
        "a gate-threshold write dropped the drift cache, so a policy change now pays for a "
        "cold drift read of a population no threshold can move"
    )
    h.read()
    assert h.drift_loads == 1

    assert invalidate_drift_cache() == 1
    after = h.read()
    assert h.drift_loads == 2
    assert _comparable(after) == _comparable(before), (
        "a gate-threshold write moved a field this surface publishes, so it must "
        "invalidate here too"
    )


def test_a_model_change_log_row_moves_nothing_this_surface_publishes(monkeypatch):
    """THE THIRD NON-NEED. `decision_type="model_change"` is rejected by BOTH of the
    spine's decision parsers -- `is_queue_row` excludes it and the tombstone parser tests
    the discriminator POSITIVELY -- so a change row cannot move any spine field, let alone
    one of the five this surface reads.

    Driven by putting the row in the store and clearing BOTH caches, so the comparison is
    between two genuinely fresh loads that differ only by the row's presence. A load-count
    assertion alone would say nothing here: no writer is involved.
    """
    table = _FakeTable()
    h = _Harness(monkeypatch, table)

    before = h.read()
    assert h.drift_loads == 1

    table.items.append({
        "request_id": "mchg-0001",
        "decision_type": "model_change",
        "resource_kind": "model",
        "resource_id": _M_NEVER,
        "resource_label": _M_NEVER,
        "status": "approved",
        "decided_at": "2026-11-12T08:30:00+00:00",
        "decided_by": "carol@example.com",
    })
    invalidate_onboarding_cache()
    assert invalidate_drift_cache() == 1

    after = h.read()
    assert h.drift_loads == 2
    assert _comparable(after) == _comparable(before)
    # Specifically: it is neither read as an approval nor as a retirement.
    spine_row = next(
        r for r in h.spine.get_onboarding().rows if r.model_id == _M_NEVER
    )
    assert spine_row.approved is False
    assert spine_row.decommissioned is False
    assert [r.drift_status for r in after.rows if r.model_id == _M_NEVER] == [
        STATUS_NEVER_EVALUATED
    ]
