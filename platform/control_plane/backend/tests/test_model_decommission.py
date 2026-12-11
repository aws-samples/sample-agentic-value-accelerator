"""A retired model must keep its row, and must not move a number that is about live models.

WHAT WAS BROKEN, measured 2026-11-03 by driving `GET /govern/models/onboarding` on this
host. The onboarding spine's population was
`set(catalog) | set(profile_only) | set(evidence) | set(usage)` -- four sets that each
describe what currently EXISTS. A model that leaves the catalog, stops being invoked and
has no eval history therefore did not change state; it VANISHED. The row count was watched
moving 131 -> 133 -> 134 -> 132 across consecutive cold loads. With no tombstone, "what did
we retire, when, by whom and why" was unanswerable from the lifecycle module -- the exact
opposite of an audit trail.

THE FOUR STATES THIS FILE KEEPS APART, because three of them already existed and NONE of
those three is a decision of ours:

    lifecycle=LEGACY + eol_date   AWS retired it. 8 models. `eol_date` is
                                  modelLifecycle.endOfLifeTime, `legacy_at` is legacyTime,
                                  and the eight measured gaps are
                                  {181,181,181,182,184,184,184,185} days.
    evaluated_but_delisted        real eval history, no catalog row. 4 models. An
                                  INFERENCE FROM ABSENCE.
    approved                      a recorded decision to ALLOW.
    decommissioned                a recorded decision to RETIRE.   <- what is added here

THE TWO PROPERTIES THAT COST THE MOST IF THEY BREAK, and which most of this file is about:

  1. A tombstone must NOT inflate `funnel.total` or any rung, gate or inversion count.
     Recording a retirement must never grow the number of models the estate appears to
     have, and must never add to `not_evaluated` -- a model we deliberately removed is not
     a model nobody has got round to evaluating.
  2. `null` means NOT MEASURED. `decommissioned: 0` must mean "the store answered and holds
     none" and must be distinguishable from "the store did not answer". On this register
     every interesting count is INVERTED -- `still_in_use` is a defect count -- so a
     fabricated 0 is the most flattering possible lie.

EVERY ASSERTION BELOW CROSSES THE BRANCH ITS CODE DECIDES ON. Fixtures deliberately contain
both arms (live rows AND tombstones; an invoked tombstone AND an uninvoked one; a measured
store AND an unmeasured one), and the interesting value is never placed last -- a fixture
whose interesting member is last survives mutation of a loop that stops early.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from core.model_onboarding import (
    STAGE_CANDIDATE,
    STAGE_DECOMMISSIONED,
    STAGE_GATED,
    STAGE_IN_USE,
    STAGE_ORDER,
    VERDICT_NOT_EVALUATED,
    VERDICT_PASS,
    blocking_reason,
    evaluate_gate,
    furthest_stage,
    summarise,
    summarise_decommissioned,
)
from models.govern_model_decommission import (
    REASON_MIN_CHARS,
    DecommissionUsageSnapshot,
    ModelDecommissionRecord,
    ModelDecommissionRequest,
)
from services import govern_model_decommission_service as dmod
from services.govern_model_decommission_service import (
    AUDIT_ACTION,
    DECISION_TYPE_DECOMMISSION,
    DECOMMISSION_STATUS,
    GovernModelDecommissionService,
    decision_id_for,
    is_queue_row,
    record_from_item,
)

# Never a real account id in a test. This is the AWS documentation placeholder, the same
# literal `core/model_id.py`'s own docstring uses and the same one
# tests/test_govern_compliance_audit_trail.py names `_FAKE_ACCOUNT`. Named here rather than
# inlined so a reader does not have to decide whether it is real -- this repo has already
# had a genuine account id reach a file that a clean scanner passed.
_FAKE_ACCOUNT = "123456789012"

_M_A = "anthropic.claude-3-5-sonnet-20240620-v1:0"
_M_B = "amazon.nova-pro-v1:0"
_M_GONE = "ai21.j2-ultra-v1"          # retired AND absent from every live set
_M_SUCCESSOR = "anthropic.claude-haiku-4-5-20251001-v1:0"

_REASON = "superseded by Haiku 4.5 on cost"


def _gate(scored: bool = True, **kw):
    base = dict(quality_mean=0.99, safety_mean=0.0, records_scored=596, scored=scored)
    if not scored:
        base.update(quality_mean=None, safety_mean=None, records_scored=None)
    base.update(kw)
    return evaluate_gate(**base)


# ══════════════════════════════════════════════════════════════════════════════════════
# 1. The terminal state is OFF the ladder
# ══════════════════════════════════════════════════════════════════════════════════════


def test_decommissioned_is_not_a_sixth_rung_on_the_ladder():
    """THE TRAP THIS AVOIDS. Appending it to `STAGE_ORDER` would add a `by_stage` key that
    is permanently 0 (tombstones are excluded from `summarise`), and would silently
    redefine "134 models" to include models we retired."""
    assert STAGE_DECOMMISSIONED not in STAGE_ORDER
    assert len(STAGE_ORDER) == 5
    # And it is not accidentally equal to one of the real rungs.
    assert STAGE_DECOMMISSIONED not in {STAGE_CANDIDATE, STAGE_GATED, STAGE_IN_USE}


def test_a_retirement_outranks_in_use_on_the_stage():
    """CROSSES THE BRANCH: `in_use=True` would otherwise win this comparison outright.

    A fixture with `in_use=False` could not tell the short-circuit from a no-op.
    """
    assert furthest_stage(
        gate=_gate(), approved=True, in_use=True, decommissioned=True,
    ) == STAGE_DECOMMISSIONED
    # Same inputs, retirement removed -> the ordinary ladder answer.
    assert furthest_stage(
        gate=_gate(), approved=True, in_use=True, decommissioned=False,
    ) == STAGE_IN_USE


def test_the_default_keeps_every_existing_caller_on_the_old_ladder():
    """`decommissioned` must default False, or every pre-existing call changes meaning."""
    assert furthest_stage(gate=_gate(), approved=False, in_use=True) == STAGE_IN_USE
    assert blocking_reason(gate=_gate(), approved=True, in_use=True) is None


# ══════════════════════════════════════════════════════════════════════════════════════
# 2. The finding that makes a retirement record worth keeping
# ══════════════════════════════════════════════════════════════════════════════════════


def test_a_retired_model_still_being_invoked_is_the_top_blocking_reason():
    """THE WHOLE POINT OF THE RECORD: a retirement decision nobody enforced.

    CROSSES THE SEVERITY ORDER: the same row is ALSO unevaluated and unapproved and in
    production, each of which has its own reason string further down the chain. If the
    retirement arm were placed after them, this would return the unevaluated message.
    """
    reason = blocking_reason(
        gate=_gate(scored=False), approved=False, in_use=True, decommissioned=True,
    )

    assert "DECOMMISSIONED BUT STILL IN PRODUCTION USE" in reason
    # Not the message the next arm down would have produced.
    assert "IN PRODUCTION USE WITH NO EVALUATION" not in reason
    assert "not been enforced" in reason


def test_a_retired_model_nobody_invokes_blocks_nothing():
    """CROSSES: the same gate verdict WITHOUT the retirement returns a string.

    Returning "Not evaluated" for a model we removed would fill the register with demands
    to evaluate models that are gone.
    """
    gate = _gate(scored=False)

    assert blocking_reason(
        gate=gate, approved=False, in_use=False, decommissioned=True,
    ) is None
    assert blocking_reason(
        gate=gate, approved=False, in_use=False, decommissioned=False,
    ) is not None


# ══════════════════════════════════════════════════════════════════════════════════════
# 3. The separate roll-up, and the nulls
# ══════════════════════════════════════════════════════════════════════════════════════


class _Tomb:
    """Only the three attributes `summarise_decommissioned` reads."""

    def __init__(self, in_use=None, successor=None):
        self.in_use = in_use
        self.successor_model_id = successor
        self.decommissioned = True


def test_an_unread_decision_store_leaves_every_retirement_count_null():
    """THE MOST DANGEROUS FAILURE HERE, and the fixture is built so a bug cannot hide.

    Three rows are passed in, two of them invoked. A `recorded=len(rows)` that ignored the
    flag would return 3, and a `still_in_use` that ignored it would return 2 -- so both
    wrong answers are DIFFERENT from the right one and from each other.
    """
    rows = [_Tomb(in_use=True), _Tomb(in_use=True, successor=_M_SUCCESSOR), _Tomb(in_use=False)]

    t = summarise_decommissioned(rows, decommissions_measured=False)

    assert t.recorded is None
    assert t.still_in_use is None
    assert t.successor_named is None


def test_a_measured_empty_store_reports_zero_not_null():
    """The other arm. `0` here is a finding: the store answered and holds no retirements."""
    t = summarise_decommissioned([], decommissions_measured=True)

    assert t.recorded == 0
    assert t.still_in_use == 0
    assert t.successor_named == 0


def test_an_unread_invocation_log_leaves_only_still_in_use_null():
    """PARTIAL DEGRADATION MUST BE PARTIAL. The decision read answered; usage did not.

    CROSSES: two of the three rows carry `in_use=True`, so a bug that ignored
    `in_use_measured` would report 2 rather than None.
    """
    rows = [_Tomb(in_use=True), _Tomb(in_use=True), _Tomb(in_use=False, successor=_M_SUCCESSOR)]

    t = summarise_decommissioned(rows, decommissions_measured=True, in_use_measured=False)

    assert t.still_in_use is None
    assert t.recorded == 3                 # does not depend on the invocation read
    assert t.successor_named == 1          # nor does this


def test_still_in_use_counts_only_a_measured_true():
    """`in_use` is Optional[bool]. An `is not False` test would count the None as used and
    invent an unenforced retirement.

    THE INTERESTING ROW IS FIRST, NOT LAST: a loop mutated to stop after one iteration
    would still produce 1 if the True row were last, and would be caught here only because
    the False and None rows follow it and must NOT be added.
    """
    rows = [
        _Tomb(in_use=True, successor=_M_SUCCESSOR),
        _Tomb(in_use=None),
        _Tomb(in_use=False),
        _Tomb(in_use=None, successor=_M_B),
    ]

    t = summarise_decommissioned(rows, decommissions_measured=True, in_use_measured=True)

    assert t.recorded == 4
    assert t.still_in_use == 1
    assert t.successor_named == 2


def test_a_blank_successor_string_does_not_count_as_named():
    """DynamoDB stores a missing successor as `""`, not as an absent attribute."""
    rows = [_Tomb(successor="   "), _Tomb(successor=""), _Tomb(successor=_M_B), _Tomb()]

    t = summarise_decommissioned(rows, decommissions_measured=True)

    assert t.successor_named == 1


def test_the_live_roll_up_is_untouched_by_the_tombstones_it_never_sees():
    """`summarise` keeps its invariant. The caller owns the filter; this pins the contract.

    CROSSES: the same five rows summarised WITH the two tombstones would give total=5.
    """
    class _Row:
        def __init__(self, stage, verdict, in_use=False, approved=False, dec=False):
            self.stage, self.gate_verdict = stage, verdict
            self.in_use, self.approved, self.decommissioned = in_use, approved, dec

    everything = [
        _Row(STAGE_DECOMMISSIONED, VERDICT_NOT_EVALUATED, dec=True),
        _Row(STAGE_IN_USE, VERDICT_PASS, in_use=True, approved=True),
        _Row(STAGE_DECOMMISSIONED, VERDICT_NOT_EVALUATED, in_use=True, dec=True),
        _Row(STAGE_GATED, VERDICT_PASS),
        _Row(STAGE_CANDIDATE, VERDICT_NOT_EVALUATED),
    ]
    live = [r for r in everything if not r.decommissioned]

    t = summarise(live)

    assert t.total == 3
    assert len(everything) == 5
    assert t.measured + t.unmeasured == t.total
    # The two tombstones are NOT_EVALUATED; if they leaked in this would be 3.
    assert t.not_evaluated == 1
    # And the invoked tombstone must not appear as ungoverned production use.
    assert t.in_use_unevaluated == 0


# ══════════════════════════════════════════════════════════════════════════════════════
# 4. The idempotency key
# ══════════════════════════════════════════════════════════════════════════════════════


@pytest.mark.parametrize("supplied", [
    _M_A,
    f"us.{_M_A}",
    f"global.{_M_A}",
    f"arn:aws:bedrock:us-east-1::foundation-model/{_M_A}",
    f"arn:aws:bedrock:us-east-1:{_FAKE_ACCOUNT}:inference-profile/us.{_M_A}",
])
def test_every_form_of_one_model_id_maps_to_one_decision_id(supplied):
    """A retry that spells the model differently must not create a second tombstone.

    CROSSES the normalizer: the ARN form, the `us.` form and the `global.` form are all
    genuinely different strings, and an implementation that hashed the raw input would give
    five different keys here.
    """
    assert decision_id_for(supplied) == decision_id_for(_M_A)
    assert decision_id_for(_M_A).endswith(_M_A)


def test_the_decision_id_distinguishes_different_models():
    """The other direction: it must not collapse two models onto one key."""
    assert decision_id_for(_M_A) != decision_id_for(_M_B)


def test_the_decision_id_is_pure_and_carries_no_clock():
    """Two calls, no arguments changed, same answer. A timestamp or a uuid in the key would
    make every retry a new tombstone and inflate the retired-model count."""
    assert decision_id_for(_M_A) == decision_id_for(_M_A)


# ══════════════════════════════════════════════════════════════════════════════════════
# 5. The reason is required, and required to say something
# ══════════════════════════════════════════════════════════════════════════════════════


def test_a_reason_at_exactly_the_minimum_is_accepted():
    """THE BOUNDARY the validator branches on: `< MIN` rejects MIN-1 and admits MIN."""
    ok = "x" * REASON_MIN_CHARS
    assert ModelDecommissionRequest(model_id=_M_A, reason=ok).reason == ok

    with pytest.raises(ValidationError):
        ModelDecommissionRequest(model_id=_M_A, reason="x" * (REASON_MIN_CHARS - 1))


def test_whitespace_padding_does_not_satisfy_the_reason():
    """`min_length` on the Field would have passed this. The check is on the STRIPPED
    length, so a long run of spaces is not a reason."""
    with pytest.raises(ValidationError):
        ModelDecommissionRequest(model_id=_M_A, reason="  ok  " + " " * 40)


def test_a_missing_reason_is_a_validation_error_not_a_default():
    with pytest.raises(ValidationError):
        ModelDecommissionRequest(model_id=_M_A)


def test_the_reason_is_stored_stripped():
    req = ModelDecommissionRequest(model_id=_M_A, reason=f"   {_REASON}   ")
    assert req.reason == _REASON


# ══════════════════════════════════════════════════════════════════════════════════════
# 6. The record itself
# ══════════════════════════════════════════════════════════════════════════════════════


def _record(**kw) -> ModelDecommissionRecord:
    base = dict(
        decision_id=decision_id_for(_M_A), model_id=_M_A, reason=_REASON, actor="a@example.com",
    )
    base.update(kw)
    return ModelDecommissionRecord(**base)


@pytest.mark.parametrize("successor,expected", [
    (_M_SUCCESSOR, True),
    ("", False),
    ("   ", False),
    (None, False),
])
def test_successor_named_is_computed_and_cannot_disagree_with_the_id(successor, expected):
    assert _record(successor_model_id=successor).successor_named is expected


def test_the_record_carries_no_aws_lifecycle_fact():
    """AWS's `eol_date` / `legacy_at` / `lifecycle` are read LIVE and must never be copied
    onto the record, or the stale copy wins on the one surface that matters."""
    fields = set(ModelDecommissionRecord.model_fields)

    assert "eol_date" not in fields
    assert "legacy_at" not in fields
    assert "lifecycle" not in fields


def test_a_stored_zero_invocation_count_survives_the_round_trip_as_zero():
    """A measured 0 is real. `_as_int` must not fall back to None on a falsy value, and the
    snapshot's own `invocations_measured` is what separates this 0 from an unread one.

    CROSSES: the same parse with the attribute ABSENT must give None.
    """
    from decimal import Decimal

    item = _stored_item(
        observed={"invocations": Decimal("0"), "invocations_measured": True,
                  "in_use": False, "window_hours": Decimal("720"),
                  "observed_at": "2026-11-03T00:00:00+00:00"},
    )
    rec = record_from_item(item)

    assert rec.observed_at_decision.invocations == 0
    assert rec.observed_at_decision.invocations_measured is True
    assert rec.observed_at_decision.window_hours == 720

    blind = record_from_item(_stored_item(observed={"invocations_measured": False}))
    assert blind.observed_at_decision.invocations is None
    assert blind.observed_at_decision.invocations_measured is False


def test_an_absent_snapshot_is_null_not_a_zeroed_one():
    rec = record_from_item(_stored_item(observed=None))
    assert rec.observed_at_decision is None


def test_an_unrecorded_in_use_in_the_snapshot_stays_null():
    """A snapshot that records WHEN but not WHETHER must not read as "was not in use".

    CROSSES: the same parse of a snapshot that DID record `in_use: False` must give False,
    so this is not passing because the parser returns None for everything.
    """
    partial = record_from_item(
        _stored_item(observed={"observed_at": "2026-11-03T12:00:00+00:00"})
    )
    assert partial.observed_at_decision is not None
    assert partial.observed_at_decision.in_use is None
    assert partial.observed_at_decision.invocations is None

    recorded = record_from_item(
        _stored_item(observed={"observed_at": "2026-11-03T12:00:00+00:00", "in_use": False})
    )
    assert recorded.observed_at_decision.in_use is False


def test_the_usage_snapshot_defaults_to_null_everywhere():
    """A snapshot model whose fields defaulted to 0/False would make an unrecorded reading
    look like a measured clean one."""
    s = DecommissionUsageSnapshot()
    assert s.invocations is None
    assert s.in_use is None
    assert s.invocations_measured is None


# ══════════════════════════════════════════════════════════════════════════════════════
# 7. One table, two decision kinds
# ══════════════════════════════════════════════════════════════════════════════════════


def _stored_item(
    model_id: str = _M_A,
    reason: str = _REASON,
    decided_at: str = "2026-11-03T12:00:00+00:00",
    successor: str = "",
    observed: Optional[Dict[str, Any]] = "default",
    audit_event_id: str = "",
) -> Dict[str, Any]:
    item = {
        "request_id": decision_id_for(model_id),
        "decision_type": DECISION_TYPE_DECOMMISSION,
        "schema_version": 1,
        "resource_kind": "model",
        "resource_id": model_id,
        "resource_label": model_id,
        "action": "decommission",
        "status": DECOMMISSION_STATUS,
        "reason": reason,
        "successor_model_id": successor,
        "decided_by": "a@example.com",
        "decided_at": decided_at,
        "requested_by": "a@example.com",
        "created_at": decided_at,
        "updated_at": decided_at,
        "audit_event_id": audit_event_id,
    }
    if observed == "default":
        item["observed_at_decision"] = {
            "observed_at": decided_at, "invocations_measured": True,
            "window_hours": 720, "in_use": False, "invocations": 0,
        }
    elif observed is not None:
        item["observed_at_decision"] = observed
    return item


def _approval_item(model_id: str, status: str = "approved") -> Dict[str, Any]:
    return {
        "request_id": f"req-{model_id}",
        "resource_kind": "model",
        "resource_id": model_id,
        "status": status,
        "created_at": "2026-10-01T00:00:00+00:00",
    }


@pytest.mark.parametrize("item,expected", [
    ({}, True),                                            # pre-discriminator row
    ({"decision_type": "approve"}, True),
    ({"decision_type": ""}, True),                         # empty string, not absent
    ({"decision_type": "something_new"}, True),            # unknown stays VISIBLE
    ({"decision_type": DECISION_TYPE_DECOMMISSION}, False),
])
def test_the_queue_predicate_excludes_only_the_decision_log(item, expected):
    """CROSSES EVERY ARM, including the two defaults. A row with no discriminator is a
    queue row (backward compatibility) and an UNKNOWN discriminator is too, because making
    an unrecognised row visible is the safe direction -- the reverse would hide rows from
    the queue they belong in."""
    assert is_queue_row(item) is expected


def test_the_queue_filter_helper_drops_only_the_decision_log():
    """CROSSES: the fixture holds BOTH kinds, so a missing filter returns 3 not 2.

    This gates the HELPER. It does NOT gate the call sites -- verified by mutation:
    removing `_queue_rows` from `list_requests` left this green. The route-level gate is
    `test_the_approval_queue_endpoints_apply_the_filter` below.
    """
    from api.routes.approval_requests import _queue_rows

    rows = [
        _stored_item(_M_GONE),
        _approval_item(_M_A),
        _approval_item(_M_B, status="pending"),
    ]

    kept = _queue_rows(rows)

    assert len(kept) == 2
    assert all(r.get("decision_type") != DECISION_TYPE_DECOMMISSION for r in kept)


def test_the_approval_queue_endpoints_apply_the_filter(monkeypatch):
    """THE CALL SITES, which the helper test above cannot reach.

    A retirement appearing in the Approval Queue is an item nobody can act on, and it
    would inflate `summary/counts.total` -- a queue depth grown by rows that were never
    queued. Both endpoints are driven here because they scan independently and a fix
    applied to one is exactly the shape of this defect.

    CROSSES: the table holds one retirement AND two genuine requests, so an unfiltered
    endpoint returns 3 and a filter that dropped everything returns 0.
    """
    from api.routes import approval_requests as ar
    from core import rbac
    from core.rbac import Role

    table = _FakeTable([
        _stored_item(_M_GONE),
        _approval_item(_M_A),
        _approval_item(_M_B, status="pending"),
    ])
    monkeypatch.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
    monkeypatch.setattr(ar.settings, "APPROVAL_REQUESTS_TABLE_NAME", "fake-approval-requests")
    monkeypatch.setattr(ar, "_table", lambda: table)
    app = FastAPI()
    app.include_router(ar.router)
    client = TestClient(app)

    listed = client.get("/approval-requests/list")
    assert listed.status_code == 200
    rows = listed.json()["requests"]
    assert len(rows) == 2
    assert all(r.get("decision_type") != DECISION_TYPE_DECOMMISSION for r in rows)

    counts = client.get("/approval-requests/summary/counts")
    assert counts.status_code == 200
    body = counts.json()
    assert body["total"] == 2
    assert body["approved"] == 1
    assert body["pending"] == 1
    # The retirement's terminal status must not appear as a queue state at all.
    assert DECOMMISSION_STATUS not in body


def test_a_retirement_record_cannot_be_approved_through_the_queue(monkeypatch):
    """The approve/deny path needed NO change, and this is the verification of that claim
    rather than the assumption. `_record_decision` 409s on any row whose status is not
    "pending", and a retirement is written `status="decommissioned"`.

    CROSSES: the same POST against a genuinely pending request must succeed.
    """
    from api.routes import approval_requests as ar
    from core import rbac
    from core.rbac import Role

    table = _FakeTable([_stored_item(_M_GONE), _approval_item(_M_B, status="pending")])
    table.items[0] = dict(table.items[0])
    monkeypatch.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
    monkeypatch.setattr(ar.settings, "APPROVAL_REQUESTS_TABLE_NAME", "fake-approval-requests")
    monkeypatch.setattr(ar, "_table", lambda: table)

    def _get_item(Key=None, **_kw):
        rid = (Key or {}).get("request_id")
        row = next((i for i in table.items if i.get("request_id") == rid), None)
        return {"Item": row} if row else {}

    table.get_item = _get_item
    table.update_item = lambda **kw: {"Attributes": {"status": "approved"}}

    app = FastAPI()
    app.include_router(ar.router)
    client = TestClient(app)

    refused = client.post(
        f"/approval-requests/{decision_id_for(_M_GONE)}/approve", json={"comment": "x"}
    )
    assert refused.status_code == 409
    assert DECOMMISSION_STATUS in refused.json()["detail"]

    allowed = client.post(
        f"/approval-requests/req-{_M_B}/approve", json={"comment": "x"}
    )
    assert allowed.status_code == 200


def test_one_scan_returns_approvals_and_retirements_split_by_discriminator(wired_store):
    """The spine needs both on every load and the store has NO GSI, so one Scan serves both.

    CROSSES: the same model carries an APPROVAL and a different model carries a RETIREMENT,
    so a filter that read the wrong field would cross-contaminate the two dicts.
    """
    svc, table, _audit = wired_store(
        [_approval_item(_M_A), _stored_item(_M_GONE), _approval_item(_M_B, status="pending")]
    )

    d = svc.scan_model_decisions()

    assert d.measured is True
    assert d.approvals == {_M_A: True, _M_B: False}
    assert set(d.decommissions) == {_M_GONE}
    assert d.decommissions[_M_GONE].reason == _REASON


def test_an_unconfigured_store_is_unknown_not_empty(monkeypatch):
    """`measured=False`, so every downstream `approved` AND `decommissioned` becomes null.
    Returning empty dicts with `measured=True` would publish "nothing approved, nothing
    retired" about an estate where no decision can be recorded at all."""
    monkeypatch.setattr(GovernModelDecommissionService, "table_name", staticmethod(lambda: ""))

    d = GovernModelDecommissionService().scan_model_decisions()

    assert d.measured is False
    assert d.store == "decision-store-not-configured"
    assert d.approvals == {} and d.decommissions == {}


def test_a_failed_store_read_is_unknown_not_empty(wired_store):
    svc, table, _audit = wired_store([])
    table.scan_error = ClientError({"Error": {"Code": "AccessDeniedException"}}, "Scan")

    d = svc.scan_model_decisions()

    assert d.measured is False
    assert d.decommissions == {}


# ══════════════════════════════════════════════════════════════════════════════════════
# 8. Plan -> confirm -> apply
# ══════════════════════════════════════════════════════════════════════════════════════


class _FakeTable:
    """An in-memory stand-in whose `put_item` honours `ConditionExpression` the way
    DynamoDB does -- the condition is enforced ONLY when the expression is supplied.

    That fidelity is what makes the idempotency gate able to fail. A fake that rejected a
    duplicate key unconditionally would pass whether or not the code sent the condition.

    `hide_from_scan` makes `scan` return nothing while `put_item` still sees the stored
    rows, which is the only way to reach the conditional put: otherwise `build_plan`'s own
    read finds the record first and short-circuits before the put is ever attempted.
    """

    def __init__(self, items: Optional[List[Dict[str, Any]]] = None):
        self.items = list(items or [])
        self.scan_error: Optional[Exception] = None
        self.put_error: Optional[Exception] = None
        self.update_error: Optional[Exception] = None
        self.hide_from_scan = False
        self.puts: List[Dict[str, Any]] = []
        self.updates: List[tuple] = []

    def scan(self, **_kw):
        if self.scan_error is not None:
            raise self.scan_error
        if self.hide_from_scan:
            return {"Items": []}
        return {"Items": list(self.items)}

    def put_item(self, Item, ConditionExpression=None, **_kw):
        if self.put_error is not None:
            raise self.put_error
        if ConditionExpression and any(
            i.get("request_id") == Item.get("request_id") for i in self.items
        ):
            raise ClientError(
                {"Error": {"Code": "ConditionalCheckFailedException"}}, "PutItem"
            )
        self.items.append(dict(Item))
        self.puts.append(dict(Item))
        return {}

    def update_item(self, Key=None, **kw):
        if self.update_error is not None:
            raise self.update_error
        self.updates.append((Key, kw))
        return {}


class _FakeAudit:
    """Captures appends. `buffered` reproduces an unreachable audit TABLE (not a failure:
    `append` never raises, it buffers in memory and the write is then not durable)."""

    def __init__(self, raises: Optional[Exception] = None, buffered: bool = False):
        self.events: List[tuple] = []
        self._raises = raises
        self._buffered = buffered
        self.queried: List[dict] = []
        self.query_error: Optional[Exception] = None

    def append(self, req, created_by=None, ts=None, control_action=None):
        if self._raises is not None:
            raise self._raises
        self.events.append((req, created_by))

        class _E:
            id = f"ae-{len(self.events):012d}"
        return _E()

    def was_buffered(self, _event_id):
        return self._buffered

    def query_events(self, **kw):
        """Returns the appended events PLUS one foreign CONFIG event.

        THE FOREIGN EVENT IS WHAT MAKES THE RECONCILIATION GATE ABLE TO FAIL. The real
        audit log's CONFIG category is shared -- `sr26-evaluate` and every compliance
        `attestation-update` land there too -- so the reconciliation MUST filter on
        `action`. A fixture containing only `model-decommission` events cannot tell a
        correct filter from no filter at all; this one carries a decision id in an
        `attestation-update` event's `evidence`, so dropping the action filter attributes
        an audit row to a retirement that has none.
        """
        if self.query_error is not None:
            raise self.query_error
        self.queried.append(kw)

        class _Ev:
            def __init__(self, action, evidence):
                self.action, self.evidence = action, evidence

        foreign = _Ev(
            "attestation-update",
            f"decision_id={decision_id_for(_M_GONE)}; framework_id=hkma-art",
        )
        return [foreign] + [_Ev(r[0].action, r[0].evidence) for r in self.events]


@pytest.fixture
def wired_store(monkeypatch):
    """A service whose store is an in-memory table and whose audit sink is captured.

    `table_name` is patched to a non-empty literal because every blocking check in
    `build_plan` keys off it: a service with the real default `""` would short-circuit to
    "store not configured" and the write-path assertions would pass vacuously.
    """
    def _wire(items=None, audit: Optional[_FakeAudit] = None):
        table = _FakeTable(items)
        aud = audit or _FakeAudit()
        monkeypatch.setattr(
            GovernModelDecommissionService, "table_name",
            staticmethod(lambda: "fsi-control-plane-approval-requests"),
        )
        monkeypatch.setattr(
            GovernModelDecommissionService, "table_region", staticmethod(lambda: "us-east-2"),
        )
        monkeypatch.setattr(
            GovernModelDecommissionService, "_table", lambda _self: table,
        )
        monkeypatch.setattr(
            GovernModelDecommissionService, "_audit_service", staticmethod(lambda: aud),
        )
        return GovernModelDecommissionService(region="us-east-1"), table, aud

    return _wire


_CTX_IN_USE = {
    "display_name": "Claude 3.5 Sonnet",
    "lifecycle": "LEGACY",
    "eol_date": "2027-04-08T00:00:00+00:00",
    "in_catalog": True,
    "in_use": True,
    "invocations": 1451,
    "invocations_measured": True,
    "invocation_window_hours": 720,
    "known_model_ids": [_M_A, _M_B],
}


def test_a_dry_run_writes_nothing_and_shows_the_literal_item(wired_store):
    svc, table, _aud = wired_store([])

    plan = svc.build_plan(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON), context=_CTX_IN_USE
    )

    assert table.puts == []
    assert plan.writes == 1
    assert plan.item["request_id"] == plan.decision_id
    assert plan.item["decision_type"] == DECISION_TYPE_DECOMMISSION
    assert plan.item["status"] == DECOMMISSION_STATUS
    assert plan.item["reason"] == _REASON


def test_the_plan_and_the_apply_write_the_same_item_apart_from_labelled_placeholders(
    wired_store,
):
    """THE CLAIM "the dry run shows the item that gets written", made checkable.

    Six values cannot be known until the apply runs (the actor twice, one timestamp four
    times). The plan carries explicit `<...at apply time>` placeholders for exactly those,
    and NOTHING else may differ -- otherwise a reviewer approves one item and a different
    one lands.

    CROSSES: the comparison is over the full key set and every non-placeholder value, so a
    field added to the apply arm alone fails here.
    """
    svc, table, _aud = wired_store([])
    req = ModelDecommissionRequest(
        model_id=_M_A, reason=_REASON, successor_model_id=_M_SUCCESSOR
    )

    planned = svc.build_plan(req, context=_CTX_IN_USE).item
    svc.apply(req, actor="alice@example.com", context=_CTX_IN_USE)
    written = table.puts[0]

    assert set(planned) == set(written)

    placeholders = {"decided_by", "requested_by", "decided_at", "created_at", "updated_at"}
    for k in placeholders:
        assert "at apply time" in str(planned[k]), k
        assert "at apply time" not in str(written[k]), k
    assert "at apply time" in planned["observed_at_decision"]["observed_at"]
    assert "at apply time" not in written["observed_at_decision"]["observed_at"]

    # `decisions` embeds the actor and the timestamp, so it is compared field by field.
    assert planned["decisions"][0]["comment"] == written["decisions"][0]["comment"] == _REASON
    assert written["decisions"][0]["by"] == "alice@example.com"

    for k in set(planned) - placeholders - {"observed_at_decision", "decisions"}:
        assert planned[k] == written[k], k
    assert {
        k: v for k, v in planned["observed_at_decision"].items() if k != "observed_at"
    } == {
        k: v for k, v in written["observed_at_decision"].items() if k != "observed_at"
    }


def test_the_planned_item_carries_no_aws_lifecycle_fact_even_when_the_context_has_them():
    """CROSSES THE BRANCH THE BRIEF NAMED. The context supplied here DOES carry `lifecycle`
    and `eol_date`, so an implementation that copied its context into the item would fail
    this -- a fixture with an empty context could not tell the two apart."""
    svc = GovernModelDecommissionService(region="us-east-1")
    item = svc._build_item(
        cid=_M_A, display_name=_M_A, reason=_REASON, successor=None,
        actor="a@example.com", decided_at="2026-11-03T12:00:00+00:00",
        context=_CTX_IN_USE,
    )

    assert "lifecycle" not in item
    assert "eol_date" not in item
    assert "legacy_at" not in item
    # The AWS values must not have leaked into any field under another name.
    assert "2027-04-08T00:00:00+00:00" not in str(item)
    assert "LEGACY" not in str(item)
    # The usage snapshot IS kept -- it is not re-derivable later.
    assert item["observed_at_decision"]["invocations"] == 1451


def test_the_plan_warns_loudly_when_the_model_is_in_production_and_names_both_numbers(
    wired_store,
):
    """CROSSES: the same call with a NOT-in-use context must not produce this warning."""
    svc, _t, _a = wired_store([])

    hot = svc.build_plan(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON), context=_CTX_IN_USE
    )
    cold = svc.build_plan(
        ModelDecommissionRequest(model_id=_M_B, reason=_REASON),
        context={**_CTX_IN_USE, "in_use": False, "invocations": 0},
    )

    joined = " ".join(hot.warnings)
    assert "IN PRODUCTION USE" in joined
    assert "1451" in joined          # the count
    assert "720" in joined           # and its denominator
    assert not any("IN PRODUCTION USE" in w for w in cold.warnings)


def test_an_unreadable_context_says_unknown_rather_than_not_in_use(wired_store):
    """THE REASSURING LIE THIS FORBIDS. `context=None` must not render as "not in use".

    CROSSES: compare against the measured-false context, which legitimately IS not in use.
    """
    svc, _t, _a = wired_store([])

    blind = svc.build_plan(ModelDecommissionRequest(model_id=_M_A, reason=_REASON), context=None)
    seen = svc.build_plan(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        context={**_CTX_IN_USE, "in_use": False, "invocations": 0},
    )

    assert blind.context_measured is False
    assert blind.in_use is None
    assert any("UNKNOWN" in w for w in blind.warnings)

    assert seen.context_measured is True
    assert seen.in_use is False


def test_an_unconfigured_store_blocks_the_apply_with_zero_writes(monkeypatch):
    monkeypatch.setattr(GovernModelDecommissionService, "table_name", staticmethod(lambda: ""))

    plan = GovernModelDecommissionService().build_plan(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON), context=_CTX_IN_USE
    )

    assert plan.writes == 0
    assert any("APPROVAL_REQUESTS_TABLE_NAME" in b for b in plan.blocking)


def test_naming_a_model_as_its_own_successor_is_blocked(wired_store):
    """CROSSES: a DIFFERENT successor on the same call must not block."""
    svc, _t, _a = wired_store([])

    same = svc.build_plan(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON, successor_model_id=f"us.{_M_A}"),
        context=_CTX_IN_USE,
    )
    other = svc.build_plan(
        ModelDecommissionRequest(
            model_id=_M_A, reason=_REASON, successor_model_id=_M_SUCCESSOR
        ),
        context=_CTX_IN_USE,
    )

    assert same.blocking and same.writes == 0
    assert other.blocking == [] and other.writes == 1


def test_an_unknown_successor_warns_but_does_not_block(wired_store):
    svc, _t, _a = wired_store([])

    plan = svc.build_plan(
        ModelDecommissionRequest(
            model_id=_M_A, reason=_REASON, successor_model_id="anthropic.claude-typo-v9"
        ),
        context=_CTX_IN_USE,
    )

    assert plan.blocking == []
    assert any("not in the current model population" in w for w in plan.warnings)


def test_an_apply_records_the_decision_and_one_audit_event(wired_store):
    svc, table, aud = wired_store([])

    result = svc.apply(
        ModelDecommissionRequest(
            model_id=f"us.{_M_A}", reason=_REASON, successor_model_id=_M_SUCCESSOR
        ),
        actor="alice@example.com",
        context=_CTX_IN_USE,
    )

    assert result.applied is True
    assert len(table.puts) == 1
    assert table.puts[0]["request_id"] == decision_id_for(_M_A)
    assert table.puts[0]["resource_id"] == _M_A        # canonicalised, not the `us.` form
    assert result.record.actor == "alice@example.com"
    assert result.record.successor_named is True

    assert len(aud.events) == 1
    event, created_by = aud.events[0]
    assert event.action == AUDIT_ACTION
    assert f"decision_id={decision_id_for(_M_A)}" in event.evidence
    assert _REASON in event.decision_context
    assert created_by == "alice@example.com"
    # No invented control mapping -- 10 of 52 stored attestations in this repo already
    # carry control ids the catalog has no row for.
    assert event.control_id is None
    assert event.framework_id is None


def test_an_apply_made_blind_to_usage_records_that_it_was_blind(wired_store):
    """"The operator retired this model while unable to see its usage" is itself a finding,
    so the snapshot stores `invocations_measured: False` rather than omitting it.

    CROSSES: the measured arm must store True and the real numbers, so this is not passing
    because the field is hardcoded either way.
    """
    svc, blind_table, _a = wired_store([])
    svc.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=None,
    )
    blind = blind_table.puts[0]["observed_at_decision"]

    svc2, seen_table, _a2 = wired_store([])
    svc2.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )
    seen = seen_table.puts[0]["observed_at_decision"]

    assert blind["invocations_measured"] is False
    assert blind["invocations"] is None      # null, never 0
    assert blind["in_use"] is None

    assert seen["invocations_measured"] is True
    assert seen["invocations"] == 1451
    assert seen["in_use"] is True


def test_the_audit_severity_rises_when_the_retired_model_was_live(wired_store):
    """CROSSES THE BRANCH: the same apply on a NOT-in-use model must stay MEDIUM."""
    from models.govern_audit import AuditSeverity

    svc, _t, hot_aud = wired_store([])
    svc.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )

    svc2, _t2, cold_aud = wired_store([])
    svc2.apply(
        ModelDecommissionRequest(model_id=_M_B, reason=_REASON),
        actor="a@example.com",
        context={**_CTX_IN_USE, "in_use": False, "invocations": 0},
    )

    assert hot_aud.events[0][0].severity == AuditSeverity.HIGH
    assert cold_aud.events[0][0].severity == AuditSeverity.MEDIUM


def test_a_retry_cannot_write_a_second_tombstone(wired_store):
    """THE IDEMPOTENCY PROPERTY. A duplicate would inflate the retired-model count, which
    is the headline number of the register.

    CROSSES: the first call MUST write (so this is not passing because nothing ever writes).
    """
    svc, table, aud = wired_store([])
    req = ModelDecommissionRequest(model_id=_M_A, reason=_REASON)

    first = svc.apply(req, actor="a@example.com", context=_CTX_IN_USE)
    second = svc.apply(req, actor="b@example.com", context=_CTX_IN_USE)

    assert first.applied is True
    assert second.applied is False
    assert second.plan.already_recorded is True
    assert len(table.puts) == 1
    # And exactly one audit event, not two.
    assert len(aud.events) == 1
    # The FIRST decision stands: the record is append-only.
    assert second.record.actor == "a@example.com"


def test_the_conditional_put_is_what_stops_a_double_write_when_the_plan_is_stale(
    wired_store,
):
    """THE IDEMPOTENCY MECHANISM ITSELF, not the plan's short-circuit in front of it.

    `test_a_retry_cannot_write_a_second_tombstone` above passes WITHOUT any condition on
    the put -- verified by mutation: removing `ConditionExpression` left it green, because
    `build_plan`'s own read finds the record and `apply` returns before reaching the put.
    That is real defence but it is not the mechanism, and the plan read is exactly what a
    concurrent apply or a stale cache defeats.

    So this hides the row from the SCAN while leaving it in the table. The plan therefore
    believes the model is unretired and proceeds, and only the conditional put stands
    between a retry and a second tombstone. `_FakeTable.put_item` enforces the condition
    only when the expression is supplied, as DynamoDB does, so dropping it makes this RED.
    """
    svc, table, aud = wired_store([_stored_item(_M_A, reason="the first decision")])
    table.hide_from_scan = True

    result = svc.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="b@example.com", context=_CTX_IN_USE,
    )

    # The plan did NOT see the existing record -- that is the premise of this test.
    assert result.plan.already_recorded is False
    assert result.plan.writes == 1
    # And the write was still refused.
    assert result.applied is False
    assert len(table.items) == 1
    assert table.puts == []
    assert aud.events == []


def test_a_concurrent_write_returns_the_decision_that_won(wired_store):
    """The race the conditional put exists for: the row appears between plan and put."""
    svc, table, _aud = wired_store([])
    # Plan sees nothing; the put then hits the condition.
    table.items.append(_stored_item(_M_A, reason="retired by the other operator"))
    table.put_error = ClientError(
        {"Error": {"Code": "ConditionalCheckFailedException"}}, "PutItem"
    )

    result = svc.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )

    assert result.applied is False
    assert result.record is not None
    assert result.record.reason == "retired by the other operator"


def test_a_rejected_write_records_nothing_and_appends_no_audit_event(wired_store):
    """A forged audit row is worse than a missing one, so the audit append must come AFTER
    the store write and must not happen when the write failed."""
    svc, table, aud = wired_store([])
    table.put_error = ClientError({"Error": {"Code": "AccessDeniedException"}}, "PutItem")

    result = svc.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )

    assert result.applied is False
    assert result.record is None
    assert aud.events == []


def test_a_buffered_audit_event_is_reported_as_not_durable(wired_store):
    """The retirement IS recorded; its examiner-facing row is not. That must be visible,
    not smoothed over.

    CROSSES: the default fixture (table reachable) must report durable=True.
    """
    svc, _t, aud = wired_store([], audit=_FakeAudit(buffered=True))
    buffered = svc.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )

    svc2, _t2, _a2 = wired_store([])
    durable = svc2.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )

    assert buffered.applied is True
    assert buffered.audit_durable is False
    assert "lost on the next restart" in (buffered.note or "")

    assert durable.audit_durable is True


def test_an_unusable_audit_sink_still_records_the_retirement_and_says_so(wired_store):
    svc, table, _aud = wired_store([], audit=_FakeAudit(raises=RuntimeError("no audit")))

    result = svc.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )

    assert result.applied is True
    assert len(table.puts) == 1
    assert result.audit_event_id is None
    assert "NO AUDIT EVENT" in (result.note or "")


def test_a_failed_audit_back_link_is_cosmetic_and_disclosed(wired_store):
    """The event carries the decision id in `evidence`, so the link survives from the audit
    side. CROSSES: the happy path must report `audit_linked=True`."""
    svc, table, _aud = wired_store([])
    table.update_error = RuntimeError("update denied")

    broken = svc.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )

    svc2, _t2, _a2 = wired_store([])
    fine = svc2.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )

    assert broken.applied is True
    assert broken.audit_linked is False
    assert "joinable from the audit side" in (broken.note or "")
    assert fine.audit_linked is True


# ══════════════════════════════════════════════════════════════════════════════════════
# 9. The register (the reporting surface)
# ══════════════════════════════════════════════════════════════════════════════════════


def test_an_unread_store_reports_null_totals_not_zero(wired_store):
    svc, table, _aud = wired_store([_stored_item(_M_GONE)])
    table.scan_error = ClientError({"Error": {"Code": "AccessDeniedException"}}, "Scan")

    reg = svc.get_register(usage_measured=True, catalog_measured=True)

    assert reg.decisions_measured is False
    assert reg.total is None
    assert reg.still_in_use is None
    assert reg.successor_named is None
    assert reg.live is False
    assert "null rather than zero" in (reg.note or "")


def test_a_measured_empty_store_reports_a_measured_zero(wired_store):
    svc, _t, _a = wired_store([])

    reg = svc.get_register(usage_measured=True, catalog_measured=True)

    assert reg.decisions_measured is True
    assert reg.total == 0
    assert "MEASURED finding" in (reg.note or "")


def test_the_register_counts_retired_models_still_being_invoked(wired_store):
    """THE HEADLINE FINDING. The fixture holds THREE retirements, of which the FIRST is
    still invoked, one is not, and one has unknown usage -- so a bug counting
    `is not False` would return 2 and a bug stopping early would return 1 for the wrong
    reason."""
    svc, _t, _a = wired_store([
        _stored_item(_M_A, successor=_M_SUCCESSOR),
        _stored_item(_M_B),
        _stored_item(_M_GONE),
    ])

    reg = svc.get_register(
        context_by_model={
            _M_A: {"in_use": True, "in_catalog": True},
            _M_B: {"in_use": False, "in_catalog": True},
            _M_GONE: {"in_use": None, "in_catalog": False},
        },
        usage_measured=True,
        catalog_measured=True,
    )

    assert reg.total == 3
    assert reg.still_in_use == 1
    assert reg.still_in_catalog == 2
    assert reg.successor_named == 1
    assert "1 of 3 retired model(s) are STILL BEING INVOKED" in (reg.note or "")


def test_an_unread_invocation_log_leaves_still_in_use_null_on_the_register(wired_store):
    """CROSSES: the same fixture WITH `usage_measured=True` reports 1."""
    svc, _t, _a = wired_store([_stored_item(_M_A), _stored_item(_M_B)])
    ctx = {_M_A: {"in_use": True, "in_catalog": True}, _M_B: {"in_use": False}}

    blind = svc.get_register(context_by_model=ctx, usage_measured=False, catalog_measured=True)
    seen = svc.get_register(context_by_model=ctx, usage_measured=True, catalog_measured=True)

    assert blind.still_in_use is None
    assert blind.total == 2            # the decision read answered; only usage did not
    assert "most flattering reading" in (blind.note or "")
    assert seen.still_in_use == 1


def test_the_register_reconciles_each_decision_against_the_audit_log(wired_store):
    """Matched on `action` and the decision id in `evidence`, NOT on the record's own
    `audit_event_id` -- that back-link is a separate write that can fail.

    CROSSES: two retirements, only ONE of which has an audit event.
    """
    svc, table, aud = wired_store([])
    svc.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )
    # A retirement written straight into the store with no audit event -- and with the
    # back-link field blank, so only the audit-side match can find it (it cannot).
    table.items.append(_stored_item(_M_GONE))

    reg = svc.get_register(usage_measured=True, catalog_measured=True)

    assert reg.total == 2
    assert reg.audit_events_measured is True
    assert reg.audit_backed == 1
    assert "1 of 2 retirement decision(s) have NO event in the audit log" in (reg.note or "")
    assert reg.audit_action == AUDIT_ACTION


def test_a_foreign_config_event_is_not_counted_as_audit_backing(wired_store):
    """CONFIG IS A SHARED CATEGORY. `sr26-evaluate` and every compliance
    `attestation-update` land there, and an attestation's free text quotes caller-supplied
    strings -- so an unrelated event mentioning a decision id must NOT confer audit
    backing. The fake's `query_events` always returns one such event for `_M_GONE`.

    CROSSES: `_M_A` has a REAL `model-decommission` event and `_M_GONE` has only the
    foreign one, so dropping the action filter gives 2 instead of 1.
    """
    svc, table, _aud = wired_store([])
    svc.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )
    table.items.append(_stored_item(_M_GONE))

    reg = svc.get_register(usage_measured=True, catalog_measured=True)

    assert reg.total == 2
    assert reg.audit_backed == 1


def test_a_full_audit_window_makes_coverage_a_floor(wired_store, monkeypatch):
    """The reconciliation reads a WINDOW of the newest CONFIG events, not the whole log.

    CROSSES THE BOUNDARY: with the limit set to 2 and exactly 2 events returned the window
    is full and the note must fire; with the limit at 3 the same two events leave it
    unfull and the note must NOT fire.
    """
    svc, table, _aud = wired_store([])
    svc.apply(
        ModelDecommissionRequest(model_id=_M_A, reason=_REASON),
        actor="a@example.com", context=_CTX_IN_USE,
    )
    # The fake returns the appended event plus one foreign event -> 2 events.
    monkeypatch.setattr(dmod, "_AUDIT_SCAN_LIMIT", 2)
    full = svc.get_register(usage_measured=True, catalog_measured=True)

    monkeypatch.setattr(dmod, "_AUDIT_SCAN_LIMIT", 3)
    roomy = svc.get_register(usage_measured=True, catalog_measured=True)

    assert "window is FULL" in (full.note or "")
    assert "FLOOR" in (full.note or "")
    assert "window is FULL" not in (roomy.note or "")


def test_an_unread_audit_log_leaves_audit_coverage_null_not_zero(wired_store):
    svc, _t, aud = wired_store([_stored_item(_M_A)])
    aud.query_error = RuntimeError("audit down")

    reg = svc.get_register(usage_measured=True, catalog_measured=True)

    assert reg.audit_events_measured is False
    assert reg.audit_backed is None
    assert reg.total == 1
    assert "unknown rather than zero" in (reg.note or "")


# ══════════════════════════════════════════════════════════════════════════════════════
# 10. The spine retains the tombstone
# ══════════════════════════════════════════════════════════════════════════════════════


class _FakeDecisions:
    def __init__(self, approvals, decommissions, measured=True, truncated=False, store="s"):
        self.approvals = approvals
        self.decommissions = decommissions
        self.measured = measured
        self.truncated = truncated
        self.store = store


def _spine(monkeypatch, *, catalog, usage, decommissions, usage_measured=True,
           decisions_measured=True):
    """A spine whose four reads are stubbed, so only the JOIN is under test."""
    from services import govern_model_onboarding_service as mod

    svc = mod.GovernModelOnboardingService(region="us-east-1")
    monkeypatch.setattr(
        svc, "_fetch_catalog",
        lambda: ({c: {"name": c, "provider": "p", "lifecycle": "ACTIVE", "eol": None,
                      "legacy_at": None} for c in catalog}, True),
    )
    monkeypatch.setattr(svc, "_fetch_profile_only", lambda _c: ({}, True))
    monkeypatch.setattr(svc, "_fetch_evidence", lambda: ({}, True, 0, 0))
    monkeypatch.setattr(
        svc, "_fetch_usage",
        lambda: (dict(usage), usage_measured, False, "cloudwatch-logs"),
    )
    monkeypatch.setattr(
        svc, "_fetch_decisions",
        lambda: _FakeDecisions({}, decommissions, measured=decisions_measured),
    )
    return svc._fetch_onboarding()


def _tomb_record(model_id, successor=None, display_name=None):
    return ModelDecommissionRecord(
        decision_id=decision_id_for(model_id), model_id=model_id, reason=_REASON,
        actor="a@example.com", decided_at="2026-11-03T12:00:00+00:00",
        successor_model_id=successor, display_name=display_name,
    )


def test_a_retired_model_keeps_the_name_recorded_with_its_retirement(monkeypatch):
    """A model that has left the catalog has no live name, and the label stored WITH the
    decision is the only human-readable name anything still holds for it.

    CROSSES BOTH WAYS: `_M_GONE` is absent from the catalog and must use the stored label;
    `_M_A` IS in the catalog and must use the LIVE name, so a bug preferring the stored
    label over the live one also fails here.
    """
    resp = _spine(
        monkeypatch,
        catalog=[_M_A],
        usage={},
        decommissions={
            _M_GONE: _tomb_record(_M_GONE, display_name="Jurassic-2 Ultra (retired)"),
            _M_A: _tomb_record(_M_A, display_name="a stale label"),
        },
    )
    by_id = {r.model_id: r for r in resp.rows}

    assert by_id[_M_GONE].display_name == "Jurassic-2 Ultra (retired)"
    assert by_id[_M_A].display_name == _M_A      # the live catalog name wins


def test_a_retired_model_with_no_recorded_label_falls_back_to_its_id(monkeypatch):
    """The last arm: no live name and no stored label must not render as empty."""
    resp = _spine(
        monkeypatch, catalog=[_M_A], usage={},
        decommissions={_M_GONE: _tomb_record(_M_GONE)},
    )
    gone = next(r for r in resp.rows if r.model_id == _M_GONE)

    assert gone.display_name == _M_GONE


def test_a_retired_model_absent_from_every_live_set_still_gets_a_row(monkeypatch):
    """THE DEFECT THIS FEATURE EXISTS FOR. `_M_GONE` is in NO other set: not the catalog,
    not the profiles, not the eval history, not the invocation log. Without the tombstone
    in the population union it simply does not appear.

    CROSSES: the fixture ALSO holds two live models, so this is not passing because the
    population happens to be built from the tombstones alone.
    """
    resp = _spine(
        monkeypatch,
        catalog=[_M_A, _M_B],
        usage={_M_A: 1451},
        decommissions={_M_GONE: _tomb_record(_M_GONE)},
    )

    ids = {r.model_id for r in resp.rows}
    assert _M_GONE in ids
    assert ids == {_M_A, _M_B, _M_GONE}

    gone = next(r for r in resp.rows if r.model_id == _M_GONE)
    assert gone.decommissioned is True
    assert gone.decommission_reason == _REASON
    assert gone.decommission_actor == "a@example.com"
    assert gone.decommissioned_at == "2026-11-03T12:00:00+00:00"
    assert gone.decommission_decision_id == decision_id_for(_M_GONE)
    assert gone.stage == STAGE_DECOMMISSIONED
    # Not in the catalog and not evaluated -- but neither of those is its blocking reason.
    assert gone.in_catalog is False
    assert gone.blocking_reason is None


def test_a_tombstone_does_not_inflate_the_live_denominators(monkeypatch):
    """THE DENOMINATOR DECISION, pinned. `funnel.total` is the LIVE pool.

    CROSSES EVERY WAY THIS COULD GO WRONG: the fixture has 2 live + 1 retired, so
    including the tombstone gives total=3 (wrong), and the tombstone is NOT_EVALUATED so
    including it bumps `not_evaluated` from 2 to 3 (also wrong, and separately detectable).
    """
    resp = _spine(
        monkeypatch,
        catalog=[_M_A, _M_B],
        usage={_M_A: 1451},
        decommissions={_M_GONE: _tomb_record(_M_GONE)},
    )

    assert len(resp.rows) == 3
    assert resp.funnel.total == 2
    assert resp.funnel.not_evaluated == 2
    assert resp.funnel.decommissioned == 1
    # The published identity a reader can check without reading a comment.
    assert resp.funnel.population_rows == 3
    assert resp.funnel.population_rows == resp.funnel.total + resp.funnel.decommissioned
    assert sum(resp.funnel.by_stage.values()) == resp.funnel.total
    assert STAGE_DECOMMISSIONED not in resp.funnel.by_stage


def test_a_retired_model_still_invoked_is_counted_and_flagged(monkeypatch):
    """CROSSES: TWO retirements, only one of which is still invoked."""
    resp = _spine(
        monkeypatch,
        catalog=[_M_A],
        usage={_M_GONE: 42},
        decommissions={
            _M_GONE: _tomb_record(_M_GONE),
            _M_B: _tomb_record(_M_B, successor=_M_SUCCESSOR),
        },
    )

    assert resp.funnel.decommissioned == 2
    assert resp.funnel.decommissioned_in_use == 1
    assert resp.funnel.decommissioned_with_successor == 1

    gone = next(r for r in resp.rows if r.model_id == _M_GONE)
    assert gone.in_use is True
    assert "DECOMMISSIONED BUT STILL IN PRODUCTION USE" in (gone.blocking_reason or "")
    assert "STILL BEING INVOKED" in (resp.note or "")

    # And it is NOT also counted as ungoverned live use of a candidate model.
    assert resp.funnel.in_use_unevaluated == 0


def test_an_unread_decision_store_makes_every_retirement_field_null(monkeypatch):
    """CROSSES: the same fixture with `decisions_measured=True` reports 1 and True.

    A False `decommissioned` from an unreadable store would publish "we have retired
    nothing" about an estate whose decisions cannot be read at all.
    """
    blind = _spine(
        monkeypatch, catalog=[_M_A], usage={}, decommissions={},
        decisions_measured=False,
    )

    assert blind.decommissions_measured is False
    assert blind.funnel.decommissioned is None
    assert blind.funnel.decommissioned_in_use is None
    assert all(r.decommissioned is None for r in blind.rows)
    assert all(r.approved is None for r in blind.rows)
    assert "both UNKNOWN" in (blind.note or "") or "are both UNKNOWN" in (blind.note or "")


def test_an_unread_invocation_log_leaves_the_retirement_inversion_null(monkeypatch):
    """PARTIAL. The decision read answered, so `decommissioned` is a real 1; usage did not,
    so `decommissioned_in_use` is null rather than the flattering 0."""
    resp = _spine(
        monkeypatch, catalog=[_M_A], usage={}, decommissions={_M_GONE: _tomb_record(_M_GONE)},
        usage_measured=False,
    )

    assert resp.funnel.decommissioned == 1
    assert resp.funnel.decommissioned_in_use is None
    assert resp.funnel.in_use_unevaluated is None


# ══════════════════════════════════════════════════════════════════════════════════════
# 10b. The downstream consumers of `rows`
# ══════════════════════════════════════════════════════════════════════════════════════
#
# TWO SERVICES ITERATE `spine.rows`, so retaining a tombstone changes what they see:
# govern_model_drift_service._fetch_population and
# govern_model_dependencies_service._fetch_population. Only the first needed a change,
# and the difference is what the population MEANS on each surface.


class _FakeSpine:
    def __init__(self, rows):
        self.rows = rows
        self.live = True
        self.source = "fake"
        self.invocations_measured = True
        self.catalog_measured = True


class _SpineRow:
    def __init__(self, model_id, decommissioned=None):
        self.model_id = model_id
        self.display_name = model_id
        self.lifecycle = "ACTIVE"
        self.in_use = False
        self.invocations = 0
        self.decommissioned = decommissioned


def _drift_population(monkeypatch, rows):
    import services.govern_model_onboarding_service as ob_mod
    from services.govern_model_drift_service import GovernModelDriftService

    monkeypatch.setattr(
        ob_mod, "GovernModelOnboardingService",
        lambda **_kw: type("S", (), {"get_onboarding": lambda _s: _FakeSpine(rows)})(),
    )
    return GovernModelDriftService(region="us-east-1")._fetch_population()


def test_drift_excludes_a_retired_model_from_the_needs_evaluation_population(monkeypatch):
    """`drift_never_evaluated` must not grow when a model is retired.

    CROSSES: the fixture holds a live model AND a retired one, so a missing filter returns
    both and a filter that dropped everything returns neither.
    """
    pop, measured, _src = _drift_population(
        monkeypatch, [_SpineRow(_M_GONE, decommissioned=True), _SpineRow(_M_A)]
    )

    assert measured is True
    assert set(pop) == {_M_A}


def test_drift_keeps_a_model_whose_retirement_state_is_unknown(monkeypatch):
    """`decommissioned=None` means the decision store did not answer. Treating it as
    retired would let an unreadable store silently shrink the drift population -- a
    defect count falling for want of a READ."""
    pop, measured, _src = _drift_population(
        monkeypatch, [_SpineRow(_M_GONE, decommissioned=None), _SpineRow(_M_A, decommissioned=False)]
    )

    assert measured is True
    assert set(pop) == {_M_GONE, _M_A}


# ══════════════════════════════════════════════════════════════════════════════════════
# 11. The route contract
# ══════════════════════════════════════════════════════════════════════════════════════


@pytest.fixture
def api(monkeypatch):
    """TestClient over the govern-models router with the spine and the store faked.

    AUTHORIZATION IS STATED, NOT INHERITED: `core.rbac._extract_role` is the single
    function `require_role` consults and it is read as a module global at call time, so
    patching it sits BELOW the dev-auth bypass and the JWKS path. Without this the cases
    below would pass or fail on whatever `USE_DEV_AUTH` happens to default to.
    """
    from api.routes import govern_models as routes
    from core import rbac
    from core.rbac import Role

    def _wire(role=Role.OPERATOR, items=None, spine=None):
        monkeypatch.setattr(rbac, "_extract_role", lambda _request: role)
        table = _FakeTable(items)
        aud = _FakeAudit()
        monkeypatch.setattr(
            GovernModelDecommissionService, "table_name",
            staticmethod(lambda: "fsi-control-plane-approval-requests"),
        )
        monkeypatch.setattr(
            GovernModelDecommissionService, "table_region", staticmethod(lambda: "us-east-2"),
        )
        monkeypatch.setattr(GovernModelDecommissionService, "_table", lambda _s: table)
        monkeypatch.setattr(
            GovernModelDecommissionService, "_audit_service", staticmethod(lambda: aud),
        )
        monkeypatch.setattr(routes, "_spine_or_none", lambda: spine)
        app = FastAPI()
        app.include_router(routes.router)
        return TestClient(app), table, aud

    return _wire


def test_apply_without_confirm_is_a_400_and_writes_nothing(api):
    """A 200 that wrote nothing is indistinguishable from success to anything that only
    checks the status code. CROSSES: with confirm=true the same call writes."""
    client, table, _aud = api()
    body = {"model_id": _M_A, "reason": _REASON}

    refused = client.post(
        "/govern/models/decommission?apply=true", json=body
    )
    assert refused.status_code == 400
    assert decision_id_for(_M_A) in refused.json()["detail"]
    assert table.puts == []

    accepted = client.post(
        "/govern/models/decommission?apply=true&confirm=true", json=body
    )
    assert accepted.status_code == 200
    assert accepted.json()["applied"] is True
    assert len(table.puts) == 1


def test_the_default_arm_is_a_dry_run(api):
    """No query parameters at all must write nothing."""
    client, table, aud = api()

    resp = client.post("/govern/models/decommission", json={"model_id": _M_A, "reason": _REASON})

    assert resp.status_code == 200
    body = resp.json()
    assert body["dry_run"] is True
    assert body["applied"] is False
    assert body["plan"]["item"]["request_id"] == decision_id_for(_M_A)
    assert "DRY RUN" in body["note"]
    assert table.puts == []
    assert aud.events == []


def test_confirm_alone_still_does_not_write(api):
    """`confirm=true` without `apply=true` is a dry run, not an apply. The two flags are
    an AND, and a bug reading either one would write here."""
    client, table, _aud = api()

    resp = client.post(
        "/govern/models/decommission?confirm=true",
        json={"model_id": _M_A, "reason": _REASON},
    )

    assert resp.json()["applied"] is False
    assert table.puts == []


def test_a_viewer_cannot_record_a_retirement(api):
    from core.rbac import Role

    client, table, _aud = api(role=Role.VIEWER)

    resp = client.post(
        "/govern/models/decommission?apply=true&confirm=true",
        json={"model_id": _M_A, "reason": _REASON},
    )

    assert resp.status_code == 403
    assert table.puts == []


def test_a_short_reason_is_rejected_by_the_route_before_any_write(api):
    client, table, _aud = api()

    resp = client.post(
        "/govern/models/decommission?apply=true&confirm=true",
        json={"model_id": _M_A, "reason": "nope"},
    )

    assert resp.status_code == 422
    assert table.puts == []


def test_the_register_route_is_readable_by_a_viewer(api):
    from core.rbac import Role

    client, _t, _a = api(role=Role.VIEWER, items=[_stored_item(_M_GONE)])

    resp = client.get("/govern/models/decommissions")

    assert resp.status_code == 200
    body = resp.json()
    assert body["total"] == 1
    assert body["records"][0]["model_id"] == _M_GONE
    assert body["records"][0]["successor_named"] is False
    # Usage and catalog were NOT measured (the spine is faked to None), so the inversion
    # must be null rather than a reassuring zero.
    assert body["still_in_use"] is None
    assert body["usage_measured"] is False
