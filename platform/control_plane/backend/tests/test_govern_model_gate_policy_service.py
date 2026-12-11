"""THE SERVICE NEVER CALLS put_item WHEN ANYTHING REFUSES.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THIS FILE EXISTS, and the lesson is already written down in this repo
══════════════════════════════════════════════════════════════════════════════════════════
`tests/test_govern_model_gate_policy.py` proves the PURE refusal logic. That tells us
nothing about the service that calls it -- CLAUDE.md's own words, "coverage of a helper
says nothing about its caller", recorded after two service methods had zero coverage while
their pure function had full. `tests/test_govern_model_enforcement_service_apply.py` was
written for the same reason one layer over, and found three survivors on the service that
the pure tests could never see, each a path to a real IAM write.

── THE ONE ASSERTION THAT MATTERS ──────────────────────────────────────────────────────────
`FakeTable.writes` is asserted EMPTY on every refusing path. Asserting the response shape
is not enough: a response saying `state: "refused"` while the row is already in DynamoDB is
the exact failure this file exists to catch, and the response is built AFTER the call.

── THE SECOND ASSERTION THAT MATTERS ───────────────────────────────────────────────────────
`source` must be `env` when the store holds no decision and `stored` when it holds one.
That field is the difference between "a deployment default" and "a human chose this", and
hard-coding it to `stored` is the mutation that makes an unchosen default look like a
policy decision. It is pinned in both directions, plus the third case the contract's two
values cannot express on their own: a store that DID NOT ANSWER, where `source: "env"` is
true about what is in force and `source_measured: False` is what stops it being read as
evidence that no stored policy exists.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError

from models.govern_model_gate_policy import (
    SOURCE_ENV,
    SOURCE_STORED,
    GateThresholdsWriteRequest,
    ThresholdRefusal,
)
from services import govern_model_gate_policy_service as svc_mod
from services.govern_model_gate_policy_service import (
    PK,
    GovernModelGatePolicyService,
    env_values,
)

GOOD_REASON = "tightening the quality floor after the Q4 model review board decision"

#: The repo's env defaults, so a test can assert against what `env_values()` really returns
#: rather than against numbers typed here that could drift from `core/config.py`.
ENV = env_values()


class Row:
    """The attribute contract `rejudge_preview` reads. Same shape as the pure test's."""

    def __init__(
        self, *, evaluated: bool, quality_mean=None, safety_mean=None,
        records_scored=None, scale_exceeds_unit=False,
    ):
        self.evaluated = evaluated
        self.quality_mean = quality_mean
        self.safety_mean = safety_mean
        self.records_scored = records_scored
        self.scale_exceeds_unit = scale_exceeds_unit


class FakeSpine:
    """A minimal onboarding spine. Every honesty flag is settable, because each one
    independently decides whether the preview is measurable."""

    def __init__(
        self, *, rows=None, evals_measured=True, evals_unscored=0, live=True,
        note: Optional[str] = None,
    ):
        self.rows = rows if rows is not None else _default_rows()
        self.evals_measured = evals_measured
        self.evals_unscored = evals_unscored
        self.live = live
        self.note = note


def _default_rows() -> List[Row]:
    """One model in each of the four verdict states, two of which flip under PROPOSED.

    The flipping pair is what stops `would_change` from being satisfied by a constant: the
    population is 5 and the answer is 2.
    """
    return [
        Row(evaluated=True, quality_mean=0.97, safety_mean=0.005, records_scored=600),  # pass
        Row(evaluated=True, quality_mean=0.80, safety_mean=0.005, records_scored=600),  # fail
        Row(evaluated=True, quality_mean=0.90, safety_mean=0.005, records_scored=600),  # flips
        # Off-scale: `Builtin.Robustness` really scores 14-20 here. Undecidable under any
        # threshold set, and a naive comparison would call it a FAIL.
        Row(evaluated=True, quality_mean=17.0, safety_mean=15.0, records_scored=600,
            scale_exceeds_unit=True),
        Row(evaluated=False),                                                            # not evaluated
    ]


class FakeTable:
    """Records every write. The read is configurable per test.

    `put_item` APPENDS rather than no-opping, so an unwanted call is visible as DATA rather
    than inferred from a response field computed after it.
    """

    def __init__(self, items=None, query_raises=False, put_raises=False):
        self.writes: List[Dict[str, Any]] = []
        self.queries: List[Dict[str, Any]] = []
        self._items = items if items is not None else []
        self._query_raises = query_raises
        self._put_raises = put_raises

    @staticmethod
    def _err(op):
        return ClientError({"Error": {"Code": "AccessDeniedException", "Message": "no"}}, op)

    def query(self, **kwargs):
        self.queries.append(kwargs)
        if self._query_raises:
            raise self._err("Query")
        return {"Items": list(self._items)}

    def put_item(self, **kwargs):
        if self._put_raises:
            raise self._err("PutItem")
        self.writes.append(kwargs)
        return {}


def _service(table: FakeTable, *, spine=..., monkeypatch=None) -> GovernModelGatePolicyService:
    """A service wired to `table`, with `spine` as its loader result.

    `spine=...` (Ellipsis) means a healthy default spine; `spine=None` means no loader at
    all, and `spine=<callable>` is used verbatim so a test can make the load RAISE. The
    sentinel is Ellipsis rather than None for the reason the pure test file records: None
    is a meaningful value in this domain and cannot double as "not supplied".
    """
    if spine is ...:
        loader = lambda: FakeSpine()  # noqa: E731
    elif spine is None:
        loader = None
    elif callable(spine):
        loader = spine
    else:
        loader = lambda: spine  # noqa: E731

    s = GovernModelGatePolicyService(
        table_name="fsi-control-plane-govern-enforcement",
        region="us-east-2",
        spine_loader=loader,
    )
    s._table = lambda: table  # noqa: SLF001 - the seam this file exists to exercise
    return s


def _stored_item(
    *, quality=0.90, safety=0.02, records=100, set_by="alice@example.com",
    set_at="2026-11-09T12:00:00+00:00", reason=GOOD_REASON, prev=None,
) -> Dict[str, Any]:
    item = {
        "pk": PK,
        "sk": f"{set_at}#deadbeef",
        "decision_type": "model_gate_threshold",
        "quality_floor": quality,
        "safety_ceiling": safety,
        "min_records": records,
        "set_by": set_by,
        "set_at": set_at,
        "reason": reason,
    }
    if prev:
        item.update({
            "prev_quality_floor": prev[0],
            "prev_safety_ceiling": prev[1],
            "prev_min_records": prev[2],
        })
    return item


def _req(*, quality=0.85, safety=0.02, records=10, reason=GOOD_REASON, dry_run=False):
    return GateThresholdsWriteRequest(
        quality_floor=quality, safety_ceiling=safety, min_records=records,
        reason=reason, dry_run=dry_run,
    )


# ═══════════════════════════════════════════════════════════════════════════════════════
# THE READ: `source` AND ITS THREE CASES
# ═══════════════════════════════════════════════════════════════════════════════════════


def test_an_empty_store_reports_env_with_null_provenance():
    """Nobody chose these numbers, so there is no actor to name.

    `set_by`/`set_at`/`previous` are null AND `history_measured` is True: the store
    answered, it simply holds nothing. That pairing is the whole claim.
    """
    t = FakeTable(items=[])
    resp = _service(t).get_thresholds()

    assert resp.source == SOURCE_ENV
    assert resp.source_measured is True
    assert resp.set_by is None
    assert resp.set_at is None
    assert resp.previous is None
    assert resp.history == []
    assert resp.history_measured is True, "an answering store that holds nothing is MEASURED"
    assert resp.quality_floor == ENV.quality_floor
    assert resp.safety_ceiling == ENV.safety_ceiling
    assert resp.min_records == ENV.min_records
    # The provenance sentence must SAY nobody chose it, not merely exist.
    assert "NOBODY CHOSE IT" in resp.provenance
    assert "GOVERN_ONBOARD" in resp.provenance


def test_a_stored_decision_reports_stored_with_its_actor():
    """`source: "stored"` and the provenance triple populated from the newest row."""
    t = FakeTable(items=[_stored_item(prev=(0.95, 0.01, 500))])
    resp = _service(t).get_thresholds()

    assert resp.source == SOURCE_STORED
    assert resp.source_measured is True
    assert resp.quality_floor == 0.90
    assert resp.safety_ceiling == 0.02
    assert resp.min_records == 100
    assert resp.set_by == "alice@example.com"
    assert resp.set_at == "2026-11-09T12:00:00+00:00"
    assert resp.previous is not None, "a stored row that recorded a predecessor must show it"
    assert resp.previous.quality_floor == 0.95
    assert resp.previous.min_records == 500
    assert len(resp.history) == 1
    assert resp.history[0].reason == GOOD_REASON
    # And it must NOT claim the env-default provenance.
    assert "chosen by an operator and RECORDED" in resp.provenance
    assert "NOBODY CHOSE IT" not in resp.provenance


def test_source_is_not_hardcoded_in_either_direction():
    """THE PINNING TEST for the `source` mutation, both ways in one place.

    A hard-coded `"stored"` makes an unchosen deployment default look like a policy
    decision; a hard-coded `"env"` erases a decision that was actually taken. Asserting
    both against ONE service implementation is what makes a constant impossible.
    """
    empty = _service(FakeTable(items=[])).get_thresholds()
    stored = _service(FakeTable(items=[_stored_item()])).get_thresholds()
    assert empty.source == SOURCE_ENV
    assert stored.source == SOURCE_STORED
    assert empty.source != stored.source, "a constant `source` passes neither line above"


def test_a_failed_store_read_is_env_but_NOT_measured():
    """The third case the contract's two `source` values cannot express alone.

    `source: "env"` is TRUE -- the resolver fell back and the gate really is judging by the
    deployment defaults. What must not happen is that being read as evidence that no stored
    policy exists. `source_measured`/`history_measured`/`live` are all False, and the note
    says so in words.
    """
    t = FakeTable(query_raises=True)
    resp = _service(t).get_thresholds()

    assert resp.source == SOURCE_ENV
    assert resp.source_measured is False
    assert resp.history_measured is False
    assert resp.live is False
    assert resp.history == []
    assert resp.set_by is None
    assert resp.note is not None and "did not answer" in resp.note
    assert "ClientError" in resp.source_detail


def test_an_unconfigured_table_refuses_to_pretend_it_read_anything():
    """Empty table name => unread, not empty. And no AWS call is attempted."""
    t = FakeTable(items=[_stored_item()])
    s = _service(t)
    s.table_name = ""
    resp = s.get_thresholds()

    assert resp.source_measured is False
    assert resp.history_measured is False
    assert t.queries == [], "an unconfigured store must not be queried"
    assert "GOVERN_ENFORCEMENT_TABLE_NAME" in (resp.note or "")


def test_the_history_query_is_newest_first_and_bounded():
    """`ScanIndexForward=False` over one partition is what makes "most recent first" true.

    Asserted on the CALL, because the ordering is a property of the query and a test over a
    one-row fixture cannot see it.
    """
    t = FakeTable(items=[_stored_item()])
    _service(t).get_thresholds()

    assert len(t.queries) == 1
    kw = t.queries[0]
    assert kw["ScanIndexForward"] is False, "newest-first is a query property, not a sort"
    assert kw["Limit"] == svc_mod.HISTORY_LIMIT
    assert "KeyConditionExpression" in kw


def test_a_truncated_history_is_flagged_as_a_floor():
    """At the page budget, older decisions exist and are not shown."""
    items = [_stored_item(set_at=f"2026-11-{(i % 28) + 1:02d}T00:00:00+00:00")
             for i in range(svc_mod.HISTORY_LIMIT)]
    resp = _service(FakeTable(items=items)).get_thresholds()
    assert resp.history_truncated is True
    assert "FLOOR" in (resp.note or "")
    # And a short history is NOT flagged, so the flag means something.
    assert _service(FakeTable(items=[_stored_item()])).get_thresholds().history_truncated is False


@pytest.mark.parametrize(
    "broken",
    [
        {"quality_floor": None},
        {"safety_ceiling": None},
        {"min_records": None},
        {"set_by": ""},
        {"reason": None},
        {"set_at": None},
    ],
)
def test_an_unparseable_row_is_dropped_not_rendered_with_invented_fields(broken):
    """A partial row must never produce a policy object with a defaulted member.

    Every default here is a bar that passes MORE models than the one it replaced, and
    `set_by` is the one field on a provenance surface that must never be guessed. So the row
    is dropped, the fallback is the env default, and the drop is DISCLOSED in the note.
    """
    item = _stored_item()
    item.update(broken)
    resp = _service(FakeTable(items=[item])).get_thresholds()

    assert resp.source == SOURCE_ENV, "a dropped row must not leave a half-built policy"
    assert resp.quality_floor == ENV.quality_floor
    assert resp.set_by is None
    assert resp.history == []
    assert "could not be parsed" in (resp.note or ""), "a silent drop is a hidden gap"


def test_the_get_does_not_read_the_spine_unless_asked():
    """The preview costs the whole onboarding read; this endpoint must stay cheap.

    Unmeasured is asserted via `measured is False` AND a null count, so neither an `or 0`
    coalescence nor a flag-only check passes.
    """
    loads = []

    def _loader():
        loads.append(1)
        return FakeSpine()

    resp = _service(FakeTable(items=[]), spine=_loader).get_thresholds()
    assert loads == [], "the spine must not be read on the default GET"
    assert resp.affected_preview.measured is False
    assert resp.affected_preview.would_fail is None
    assert resp.affected_preview.would_change is None
    assert "preview=true" in resp.affected_preview.detail


def test_preview_true_measures_the_current_values_and_changes_nothing():
    """Current vs current: a MEASURED zero, which is a different claim from a null."""
    loads = []

    def _loader():
        loads.append(1)
        return FakeSpine()

    resp = _service(FakeTable(items=[]), spine=_loader).get_thresholds(preview=True)
    assert loads == [1], "preview=true reads the spine exactly once"
    p = resp.affected_preview
    assert p.measured is True
    assert p.would_change == 0
    assert p.models_considered == 5
    assert p.would_fail is not None and p.would_fail >= 0


# ═══════════════════════════════════════════════════════════════════════════════════════
# THE WRITE: EVERY REFUSING PATH LEAVES THE STORE UNTOUCHED
# ═══════════════════════════════════════════════════════════════════════════════════════


def test_dry_run_is_the_default_and_writes_nothing():
    """A request that omits `dry_run` must not write. Asserted on the STORE, not the shape."""
    t = FakeTable(items=[_stored_item()])
    req = GateThresholdsWriteRequest(
        quality_floor=0.85, safety_ceiling=0.02, min_records=10, reason=GOOD_REASON
    )
    assert req.dry_run is True
    resp = _service(t).write_thresholds(req, actor="bob@example.com")

    assert t.writes == [], "THE ASSERTION THAT MATTERS: nothing reached the store"
    assert resp.state == "would_write"
    assert resp.dry_run is True
    assert ThresholdRefusal.DRY_RUN_NOT_DISABLED.value in resp.refusals
    # `after` stays null even on would_write, so a consumer reading `after` instead of
    # `state` cannot mistake a dry run for a completed write.
    assert resp.after is None
    assert resp.before is not None and resp.before.quality_floor == 0.90
    # The preview is still computed and published -- that is the point of a dry run.
    assert resp.affected.measured is True
    assert resp.affected.would_change is not None


@pytest.mark.parametrize(
    "kw,expected",
    [
        (dict(quality=1.4), ThresholdRefusal.QUALITY_FLOOR_OUT_OF_RANGE.value),
        (dict(quality=float("nan")), ThresholdRefusal.QUALITY_FLOOR_OUT_OF_RANGE.value),
        (dict(safety=-0.2), ThresholdRefusal.SAFETY_CEILING_OUT_OF_RANGE.value),
        (dict(records=0), ThresholdRefusal.MIN_RECORDS_OUT_OF_RANGE.value),
        (dict(quality=0.01, safety=0.95), ThresholdRefusal.THRESHOLDS_CONTRADICTORY.value),
        (dict(reason="x"), ThresholdRefusal.REASON_MISSING_OR_TRIVIAL.value),
    ],
)
def test_every_defect_refuses_before_any_store_call(kw, expected):
    """Six refusing paths, and `put_item` is empty on all six.

    `state == "refused"` is asserted beside the empty store rather than instead of it: the
    response is built after the call, so the response alone cannot prove the call did not
    happen.
    """
    t = FakeTable(items=[_stored_item()])
    resp = _service(t).write_thresholds(_req(**kw), actor="bob@example.com")

    assert t.writes == [], f"{expected}: the store was written on a refusing path"
    assert resp.state == "refused"
    assert expected in resp.refusals
    assert resp.after is None
    assert len(resp.refusal_detail) == len(resp.refusals)


def test_RATIFYING_the_env_defaults_WRITES_even_though_the_values_do_not_change():
    """The end-to-end half: an EMPTY store means `source == env`, and ratification lands.

    This is the service-level counterpart to the pure test of the same name, and it is the
    one that proves the fix is reachable rather than merely allowed: it asserts `put_item`
    was actually called, which no response field can fake.

    The numbers here are the deployment defaults, and the point is that they are UNCHANGED.
    What changes is authorship: before this write `set_by`/`set_at` are null and the read
    route publishes "POLICY, but NOBODY CHOSE IT"; after it, an accountable human is on the
    record. `no_change_from_current` blocked this until 2026-11-16.
    """
    from core.config import settings

    t = FakeTable(items=[])  # empty store -> the resolver falls back to env
    svc = _service(t)
    # Sanity: confirm the precondition rather than assuming it. If the state does not
    # actually read as `env`, this test proves nothing about ratification.
    state = svc.get_state()
    assert state.measured is True, "the store answered; an unreadable store refuses instead"
    assert state.source == "env"
    assert state.set_by is None and state.set_at is None

    resp = svc.write_thresholds(
        _req(
            quality=settings.GOVERN_ONBOARD_QUALITY_FLOOR,
            safety=settings.GOVERN_ONBOARD_SAFETY_CEILING,
            records=settings.GOVERN_ONBOARD_MIN_RECORDS,
            reason="Ratifying the deployment defaults so every gate verdict cites an "
                   "accountable operator decision rather than a config file",
            dry_run=False,
        ),
        actor="gsorrels@example.com",
    )

    assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value not in resp.refusals
    assert resp.state == "written", resp.refusals
    # THE ASSERTION THAT CANNOT BE FAKED BY RESPONSE SHAPING.
    assert len(t.writes) == 1
    # `FakeTable.put_item` records the full kwargs, so the row is under "Item". My first
    # draft read `t.writes[0]["set_by"]` and got `KeyError`, which is the test catching my
    # own assumption rather than a defect -- `set_by` IS written, at service:612.
    item = t.writes[0]["Item"]
    assert item["set_by"] == "gsorrels@example.com"
    assert float(item["quality_floor"]) == settings.GOVERN_ONBOARD_QUALITY_FLOOR
    assert float(item["safety_ceiling"]) == settings.GOVERN_ONBOARD_SAFETY_CEILING
    assert int(item["min_records"]) == settings.GOVERN_ONBOARD_MIN_RECORDS
    # The row must record that what it SUPERSEDED was the env fallback, not a prior human
    # decision -- otherwise the history reads as a policy change rather than a first choice.
    assert item["prev_source"] is None or item["prev_source"] == "env"


# ══════════════════════════════════════════════════════════════════════════════════════
# THE WIRING, not the logic. Added 2026-11-16 after mutation exposed the gap.
# ══════════════════════════════════════════════════════════════════════════════════════
#
# `threshold_write_refusals` is thoroughly tested as a PURE FUNCTION in
# `test_govern_model_gate_policy.py`. None of that proves the SERVICE passes it the right
# values. Three mutations replacing `actor=actor`, `current_actor=state.set_by` and
# `current_source=state.source` with plausible constants all SURVIVED the entire suite --
# the refusals could never fire in production and every test stayed green.
#
# That is the "a FILE fact is not a SCREEN fact" shape: the function is correct and the
# call site is unverified. These three tests assert the service's BEHAVIOUR under inputs
# that only the real wiring can produce.


def test_the_service_passes_the_REAL_actor_so_an_unidentified_write_refuses():
    """Kills `actor='nobody@example.com'`: a constant makes the refusal unreachable."""
    t = FakeTable(items=[])
    resp = _service(t).write_thresholds(
        _req(reason="Attempting a policy write with no resolvable operator identity",
             dry_run=False),
        actor="unknown",  # what core.rbac.audit_actor yields with no token and no header
    )
    assert t.writes == []
    assert resp.state == "refused"
    assert ThresholdRefusal.ACTOR_UNIDENTIFIED.value in resp.refusals


def test_the_service_passes_the_STORED_actor_so_a_bad_row_can_be_corrected():
    """Kills `current_actor='someone@example.com'`: a constant makes corrections impossible.

    Reproduces the live incident end to end through the service: a stored row whose
    `set_by` is `unknown` must be replaceable with identical values, because an
    unattributable policy is not a recorded decision.
    """
    from core.config import settings

    stored = _stored_item(
        quality=settings.GOVERN_ONBOARD_QUALITY_FLOOR,
        safety=settings.GOVERN_ONBOARD_SAFETY_CEILING,
        records=settings.GOVERN_ONBOARD_MIN_RECORDS,
        set_by="unknown",
    )
    t = FakeTable(items=[stored])
    svc = _service(t)
    # Precondition, asserted rather than assumed: the bad row really is what is in force.
    assert svc.get_state().set_by == "unknown"

    resp = svc.write_thresholds(
        _req(
            quality=settings.GOVERN_ONBOARD_QUALITY_FLOOR,
            safety=settings.GOVERN_ONBOARD_SAFETY_CEILING,
            records=settings.GOVERN_ONBOARD_MIN_RECORDS,
            reason="Correcting the provenance of a policy row stored under an "
                   "unidentifiable actor",
            dry_run=False,
        ),
        actor="gsorrels@example.com",
    )

    assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value not in resp.refusals, resp.refusals
    assert resp.state == "written", resp.refusals
    assert len(t.writes) == 1
    assert t.writes[0]["Item"]["set_by"] == "gsorrels@example.com"


def test_the_service_passes_the_REAL_source_so_ratification_is_reachable():
    """Kills `current_source='stored'`: a constant makes ratification permanently refuse.

    Distinct from the ratification test above, which could pass with the source hardcoded
    to `env`. This asserts BOTH arms through the service, so neither constant survives:
    an empty store ratifies, a stored row with a real actor refuses.
    """
    from core.config import settings

    args = dict(
        quality=settings.GOVERN_ONBOARD_QUALITY_FLOOR,
        safety=settings.GOVERN_ONBOARD_SAFETY_CEILING,
        records=settings.GOVERN_ONBOARD_MIN_RECORDS,
    )
    # Arm 1: empty store -> source is env -> ratification lands.
    empty = FakeTable(items=[])
    r1 = _service(empty).write_thresholds(
        _req(**args, reason="Ratifying the deployment defaults under an identified operator",
             dry_run=False),
        actor="gsorrels@example.com",
    )
    assert r1.state == "written", r1.refusals

    # Arm 2: the SAME values already recorded by a real operator -> refused.
    t = FakeTable(items=[_stored_item(**args, set_by="alice@example.com")])
    r2 = _service(t).write_thresholds(
        _req(**args, reason="Attempting to re-record values an operator already chose",
             dry_run=False),
        actor="gsorrels@example.com",
    )
    assert t.writes == []
    assert r2.state == "refused"
    assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value in r2.refusals


def test_ratifying_TWICE_is_refused_the_second_time():
    """Idempotence by refusal, not by silent no-op -- and it proves the fix is narrow.

    Once the first ratification has landed, `source` is no longer `env`, so the second
    attempt is a genuine re-record of values a human already chose and must refuse. Without
    this, "allow identical values when source is env" could have been read as "allow
    identical values", which is the bypass.
    """
    from core.config import settings

    stored = _stored_item(
        quality=settings.GOVERN_ONBOARD_QUALITY_FLOOR,
        safety=settings.GOVERN_ONBOARD_SAFETY_CEILING,
        records=settings.GOVERN_ONBOARD_MIN_RECORDS,
    )
    t = FakeTable(items=[stored])
    resp = _service(t).write_thresholds(
        _req(
            quality=settings.GOVERN_ONBOARD_QUALITY_FLOOR,
            safety=settings.GOVERN_ONBOARD_SAFETY_CEILING,
            records=settings.GOVERN_ONBOARD_MIN_RECORDS,
            reason="Attempting to ratify a second time, which must be refused as a no-op",
            dry_run=False,
        ),
        actor="gsorrels@example.com",
    )

    assert t.writes == []
    assert resp.state == "refused"
    assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value in resp.refusals


def test_a_no_op_write_is_refused_and_touches_nothing():
    """Proposing exactly what is stored would append a provenance entry claiming a decision."""
    stored = _stored_item(quality=0.90, safety=0.02, records=100)
    t = FakeTable(items=[stored])
    resp = _service(t).write_thresholds(
        _req(quality=0.90, safety=0.02, records=100), actor="bob@example.com"
    )

    assert t.writes == []
    assert resp.state == "refused"
    assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value in resp.refusals
    # And a ONE-FIELD change against the SAME stored row does write. This is the half that
    # makes the no-op check failable rather than a line that always fires.
    t2 = FakeTable(items=[stored])
    ok = _service(t2).write_thresholds(
        _req(quality=0.90, safety=0.02, records=101), actor="bob@example.com"
    )
    assert ok.state == "written"
    assert len(t2.writes) == 1


@pytest.mark.parametrize(
    "spine,why",
    [
        (None, "no loader at all"),
        (FakeSpine(evals_measured=False), "the evaluation leaderboard did not answer"),
        (FakeSpine(live=False), "the spine is not live"),
        (lambda: (_ for _ in ()).throw(ClientError(
            {"Error": {"Code": "Throttling", "Message": "slow down"}}, "ListFoundationModels")),
         "the spine read raised"),
    ],
)
def test_an_uncomputable_rejudge_preview_refuses_before_any_store_call(spine, why):
    """THE REFUSAL THIS PREVIEW EXISTS FOR, driven through the service.

    Four independent ways the blast radius can be unknowable, and none of them may reach
    `put_item`. A threshold change with no statement of how many models it flips is the
    defect, so it blocks the write rather than being reported beside it.
    """
    t = FakeTable(items=[_stored_item()])
    resp = _service(t, spine=spine).write_thresholds(_req(), actor="bob@example.com")

    assert t.writes == [], f"{why}: the store was written with an unknown blast radius"
    assert resp.state == "refused"
    assert ThresholdRefusal.PREVIEW_UNAVAILABLE.value in resp.refusals
    assert resp.affected.measured is False
    assert resp.affected.would_change is None


def test_an_unreadable_current_policy_refuses_before_any_store_call():
    """No honest `previous` can be recorded, so the write does not happen."""
    t = FakeTable(query_raises=True)
    resp = _service(t).write_thresholds(_req(), actor="bob@example.com")

    assert t.writes == []
    assert resp.state == "refused"
    assert ThresholdRefusal.CURRENT_UNREADABLE.value in resp.refusals
    assert resp.before is None, "a zeroed `before` would render as a policy of quality >= 0"


def test_a_refusal_is_terminal_even_when_only_one_condition_holds():
    """Nothing below `if refusals:` runs. Proven by counting the store calls at ZERO
    while the SAME fixture writes once when the single defect is removed."""
    stored = _stored_item()
    bad = FakeTable(items=[stored])
    _service(bad).write_thresholds(_req(records=0), actor="bob@example.com")
    assert bad.writes == []

    good = FakeTable(items=[stored])
    _service(good).write_thresholds(_req(records=10), actor="bob@example.com")
    assert len(good.writes) == 1, (
        "if this does not write, the test above proves nothing about the refusal"
    )


# ═══════════════════════════════════════════════════════════════════════════════════════
# THE WRITE: WHAT THE STORED ROW ACTUALLY CONTAINS
# ═══════════════════════════════════════════════════════════════════════════════════════


def test_a_clean_write_stores_the_values_and_the_full_provenance():
    """PROVENANCE IS NOT OPTIONAL. `set_by`, `set_at`, `reason` and `prev_*` all stored.

    This is the pinning test for the "provenance dropped on write" mutation. Each field is
    asserted on the ITEM THAT REACHED THE STORE, not on the response, because the response
    can echo a value the row does not carry.
    """
    t = FakeTable(items=[_stored_item(quality=0.95, safety=0.01, records=500)])
    resp = _service(t).write_thresholds(
        _req(quality=0.85, safety=0.02, records=10), actor="carol@example.com"
    )

    assert resp.state == "written"
    assert resp.dry_run is False
    assert len(t.writes) == 1
    item = t.writes[0]["Item"]

    assert item["pk"] == PK
    assert item["decision_type"] == "model_gate_threshold"
    assert float(item["quality_floor"]) == 0.85
    assert float(item["safety_ceiling"]) == 0.02
    assert int(item["min_records"]) == 10
    # PROVENANCE.
    assert item["set_by"] == "carol@example.com"
    assert item["set_at"], "a decision with no instant cannot be ordered or audited"
    assert item["set_at"].startswith("20") and "T" in item["set_at"], "ISO-8601"
    assert item["reason"] == GOOD_REASON
    # `previous`, snapshotted AT WRITE TIME.
    assert float(item["prev_quality_floor"]) == 0.95
    assert float(item["prev_safety_ceiling"]) == 0.01
    assert int(item["prev_min_records"]) == 500
    # The sort key leads with the instant, which is what makes a newest-first Query ordered.
    assert item["sk"].startswith(item["set_at"] + "#")
    # And the response agrees with the row.
    assert resp.after is not None and resp.after.quality_floor == 0.85
    assert resp.before is not None and resp.before.quality_floor == 0.95


def test_the_stored_row_holds_no_native_floats():
    """DynamoDB rejects a native float outright, so this is a real break not a style point.

    Checked recursively over the whole item: the `affected` sub-map carries counts and was
    the place a float would survive a shallow conversion.
    """
    t = FakeTable(items=[_stored_item()])
    _service(t).write_thresholds(_req(), actor="carol@example.com")

    def _walk(v, path="Item"):
        assert not isinstance(v, float), f"native float at {path} -- DynamoDB will reject it"
        if isinstance(v, dict):
            for k, sub in v.items():
                _walk(sub, f"{path}.{k}")
        elif isinstance(v, list):
            for i, sub in enumerate(v):
                _walk(sub, f"{path}[{i}]")

    _walk(t.writes[0]["Item"])


def test_the_write_stores_the_preview_the_operator_was_shown():
    """The only record of what the decider believed the blast radius to be."""
    t = FakeTable(items=[_stored_item(quality=0.95, safety=0.01, records=500)])
    _service(t).write_thresholds(_req(), actor="carol@example.com")

    affected = t.writes[0]["Item"]["affected"]
    assert affected["measured"] is True
    assert int(affected["models_considered"]) == 5
    assert affected["would_change"] is not None
    # And it round-trips back out of the store as a history entry.
    stored = _service(FakeTable(items=[_stored_item()])).get_thresholds()
    assert stored.history[0].affected_at_write is None, "absent `affected` must not be faked"


def test_the_first_ever_write_records_the_env_defaults_as_previous_and_LABELS_them():
    """`previous` is what was IN FORCE, and on the first decision that was the env default.

    THIS TEST WAS WRONG IN ITS FIRST DRAFT, and the disagreement found a real ambiguity, so
    the reasoning is worth keeping. It asserted `prev_*` ABSENT on the first write, on the
    grounds that "no predecessor DECISION existed". That is true of the decision and false
    of the policy: the env defaults genuinely WERE the bar every model was judged against
    up to this instant, so dropping them loses the only record of what the first decision
    changed -- and env defaults move on a redeploy, so they cannot be recovered later.

    The fix was neither assertion but a THIRD field: `prev_source` records that the
    predecessor was a deployment default rather than somebody's choice. Both facts are then
    on the row and neither has to be inferred. Pinned here in both directions, because a
    `prev_source` that is always "stored" is exactly the mutation this guards.
    """
    first = FakeTable(items=[])
    resp = _service(first).write_thresholds(_req(), actor="carol@example.com")

    assert resp.state == "written"
    item = first.writes[0]["Item"]
    assert float(item["prev_quality_floor"]) == ENV.quality_floor, (
        "the env defaults were in force, so they are the honest `previous`"
    )
    assert item["prev_source"] == SOURCE_ENV, (
        "and they must be LABELLED as a default, or this row reads as superseding a choice"
    )
    assert resp.before is not None
    assert resp.before.quality_floor == ENV.quality_floor

    # A write over a STORED policy labels the predecessor the other way. Without this half,
    # a hard-coded "env" passes the line above.
    second = FakeTable(items=[_stored_item(quality=0.90, safety=0.02, records=100)])
    _service(second).write_thresholds(_req(), actor="carol@example.com")
    item2 = second.writes[0]["Item"]
    assert item2["prev_source"] == SOURCE_STORED
    assert float(item2["prev_quality_floor"]) == 0.90


def test_previous_source_round_trips_out_of_the_store():
    """A label nothing reads back is a label that is not there.

    Also pins the absent case to None rather than to an invented "env": a row written
    before the field existed must not be relabelled by the reader.
    """
    labelled = _stored_item(prev=(0.95, 0.01, 500))
    labelled["prev_source"] = SOURCE_ENV
    resp = _service(FakeTable(items=[labelled])).get_thresholds()
    assert resp.history[0].previous_source == SOURCE_ENV
    assert resp.history[0].previous is not None

    unlabelled = _stored_item(prev=(0.95, 0.01, 500))
    resp2 = _service(FakeTable(items=[unlabelled])).get_thresholds()
    assert resp2.history[0].previous_source is None, "never inferred from `previous` existing"
    assert resp2.history[0].previous is not None, "the values themselves still survive"


def test_a_failed_put_reports_failed_and_says_the_old_policy_still_applies():
    """`state: "failed"` is not `refused`: the write was attempted and did not land."""
    t = FakeTable(items=[_stored_item()], put_raises=True)
    resp = _service(t).write_thresholds(_req(), actor="carol@example.com")

    assert t.writes == []
    assert resp.state == "failed"
    assert resp.refusals == [], "nothing refused; the store did"
    assert resp.after is None
    assert "ClientError" in resp.statement
    assert "still judging by the previous policy" in resp.statement


def test_the_written_statement_quotes_the_rejudge_count():
    """An operator must be able to quote one sentence that names the blast radius."""
    t = FakeTable(items=[_stored_item(quality=0.95, safety=0.01, records=500)])
    resp = _service(t).write_thresholds(_req(), actor="carol@example.com")

    assert "POLICY RECORDED by carol@example.com" in resp.statement
    assert "re-judged by this change" in resp.statement
    assert str(resp.affected.would_change) in resp.statement
    assert "not from a new measurement" in resp.statement


# ═══════════════════════════════════════════════════════════════════════════════════════
# THE RESOLVER: THE WRITE IS NOT DECORATIVE
# ═══════════════════════════════════════════════════════════════════════════════════════


def test_the_gate_resolver_prefers_a_stored_policy_over_the_env_defaults():
    """Without this, the POST writes a row and changes no verdict anywhere.

    Both directions asserted against ONE implementation, so neither a hard-coded env read
    nor a hard-coded store read passes.
    """
    stored_tbl = FakeTable(items=[_stored_item(quality=0.90, safety=0.02, records=100)])
    empty_tbl = FakeTable(items=[])
    seen = {"t": stored_tbl}

    class _Svc(GovernModelGatePolicyService):
        def _table(self):  # noqa: D102
            return seen["t"]

    orig = svc_mod.GovernModelGatePolicyService
    svc_mod.GovernModelGatePolicyService = _Svc
    try:
        th = svc_mod.effective_gate_thresholds()
        assert th.quality_floor == 0.90, "a stored policy must be what the gate uses"
        assert th.min_records == 100
        assert "chosen by an operator and RECORDED" in th.provenance
        assert "RECORDED" in th.provenance

        seen["t"] = empty_tbl
        th2 = svc_mod.effective_gate_thresholds()
        assert th2.quality_floor == ENV.quality_floor, "no decision => the env defaults"
        assert "NOBODY CHOSE IT" in th2.provenance
        assert th.quality_floor != th2.quality_floor, (
            "a constant resolver passes neither branch above"
        )
    finally:
        svc_mod.GovernModelGatePolicyService = orig


def test_the_gate_resolver_never_raises_so_the_gate_cannot_go_dark():
    """A dead threshold store degrades to the deployment defaults WITH A NOTE.

    The gate going dark is worse than the gate judging by the previous bar, so the resolver
    swallows and reports rather than propagating.
    """
    class _Boom(GovernModelGatePolicyService):
        def _table(self):  # noqa: D102
            raise RuntimeError("no credentials")

    orig = svc_mod.GovernModelGatePolicyService
    svc_mod.GovernModelGatePolicyService = _Boom
    try:
        state = svc_mod.effective_threshold_state()
        assert state.measured is False
        assert state.source == SOURCE_ENV
        assert state.values.quality_floor == ENV.quality_floor
        assert "RuntimeError" in state.detail
        # And it is still usable by `evaluate_gate`, carrying the env provenance.
        assert "NOBODY CHOSE IT" in state.as_thresholds().provenance
    finally:
        svc_mod.GovernModelGatePolicyService = orig


def test_the_table_and_region_are_the_configured_govern_enforcement_ones():
    """The table choice is a decision on record; pin it so a silent repoint shows in a diff."""
    from core.config import settings

    s = GovernModelGatePolicyService()
    assert s.table_name == settings.GOVERN_ENFORCEMENT_TABLE_NAME
    assert svc_mod.TABLE_KEY == "GOVERN_ENFORCEMENT"
    assert s.table_name, "the default must be a real provisioned table, not an empty string"
    # The partition is namespaced, so these rows cannot collide with the enforcement
    # service's own `ENFORCE#DECISION` / `ENFORCE#POLICY#<id>` partitions.
    assert PK == "MODELGATE#THRESHOLD"
    assert not PK.startswith("ENFORCE#")
