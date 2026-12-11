"""A change log must say WHO DECIDED, and must never claim a successor it did not check.

WHAT WAS MISSING. `GET /govern/models/onboarding` answers "what exists now" -- its
population is `set(catalog) | set(profile_only) | set(evidence) | set(usage)`, four sets in
the present tense. `POST /govern/models/decommission` added OUR retirement decision, one row
per model. Neither records a CHANGE, and in particular neither records a SWAP: "on date X we
moved use case Y from model A to model B" had no home anywhere in the backend. That absence
is why the surface that once claimed to show model migrations was pure fabrication -- 8
invented change records, 3 invented freeze windows, a hardcoded 2.3-day lead time -- and had
to be deleted.

THE THREE PROPERTIES MOST OF THIS FILE IS ABOUT, each earned by a defect:

  1. AN AWS DECISION AND OURS MUST NEVER RENDER IDENTICALLY. `lifecycle=LEGACY` + `eol_date`
     is AWS's call (8 models; `eol_date` is `endOfLifeTime`, `legacy_at` is `legacyTime`, and
     the eight measured gaps are {181,181,181,182,184,184,184,185} days -- "183" and "six
     months" are both wrong). An elective migration is ours. `decided_by` is COMPUTED from
     the change type, so no row can carry a type and a party that disagree.
  2. A NAMED SUCCESSOR MUST BE VERIFIED, AND `UNKNOWN` IS NOT `FAIL`. The defect already
     shipped: the deleted surface recommended `sonnet-4-5` as the target for `sonnet-4-0`
     AFTER AWS had marked sonnet-4-5 LEGACY. Measured by me 2026-11-04 via
     `bedrock:ListFoundationModels` in us-east-1 (124 summaries, 8 LEGACY):
     `anthropic.claude-sonnet-4-5-20250929-v1:0` has `status=LEGACY`,
     `legacyTime=2026-10-08T08:00Z`, `endOfLifeTime=2027-04-08T08:00Z`. Its 161 invocations
     over a 720h log read are the repo's existing figure at
     `api/routes/govern_models.py:824`, not my measurement.
  3. A CHANGE ROW MUST NOT CONTAMINATE THE SURFACES THAT SHARE ITS TABLE. One table holds
     approval-queue rows, retirement tombstones and change rows. There is one tombstone per
     MODEL but one change row per EVENT, so a filter that was merely tidy before is
     load-bearing now: without it the change log would BE the approval queue.

EVERY ASSERTION BELOW CROSSES THE BRANCH ITS CODE DECIDES ON. Fixtures deliberately contain
both arms (a passing successor AND a LEGACY one; a measured store AND an unmeasured one; a
retrospective snapshot AND a timely one), and the interesting value is never placed last --
a fixture whose interesting member is last survives mutation of a loop that stops early.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from core.model_decision_store import (
    DECISION_TYPE_APPROVE,
    DECISION_TYPE_DECOMMISSION,
    DECISION_TYPE_MODEL_CHANGE,
    NON_QUEUE_DECISION_TYPES,
    is_queue_row,
)
from models.govern_model_change import (
    AUTO_WRITTEN_CHANGE_TYPES,
    CHANGE_TYPE_DECIDED_BY,
    MANUALLY_RECORDABLE_CHANGE_TYPES,
    REASON_MIN_CHARS,
    ChangeDecider,
    ModelChangeRecord,
    ModelChangeRequest,
    ModelChangeType,
    ModelStateSnapshot,
    SnapshotBasis,
    SuccessorCheck,
    SuccessorVerdict,
    SuccessorVerification,
)
from models.govern_model_onboarding import (
    ModelOnboardingResponse,
    ModelOnboardingRow,
    OnboardingThresholds,
)
from models.govern_operations import (
    OPS_CHANGE_TYPES_WRITABLE_HERE,
    ChangeRecord,
    ChangeRecordCreate,
    ChangeStatus,
    OpsChangeType,
)
from services import govern_model_change_service as cmod
from services.govern_model_change_service import (
    AUDIT_ACTION,
    CHANGE_ID_PREFIX,
    CHANGE_STATUS,
    DECOMMISSION_AUDIT_ACTION,
    GovernModelChangeService,
    change_id_for,
    compose_after,
    project_to_ops_changes,
    record_from_item,
    snapshot_from_spine,
    verify_successor,
)
from services.govern_model_decommission_service import (
    GovernModelDecommissionService,
    decision_id_for,
)

# Never a real account id in a test. The AWS documentation placeholder, the same literal
# tests/test_model_decommission.py names `_FAKE_ACCOUNT`.
_FAKE_ACCOUNT = "123456789012"

_M_A = "anthropic.claude-3-5-sonnet-20240620-v1:0"
_M_OK = "anthropic.claude-haiku-4-5-20251001-v1:0"
#: The real shape of the shipped defect: LEGACY, in production, a plausible target.
_M_LEGACY = "anthropic.claude-sonnet-4-5-20250929-v1:0"
_M_PROFILE_ONLY = "amazon.nova-premier-v1:0"

_REASON = "superseded by Haiku 4.5 on cost"
_AT = "2026-11-04T12:00:00+00:00"


# ══════════════════════════════════════════════════════════════════════════════════════
# Fixtures: a real spine, not a stub
# ══════════════════════════════════════════════════════════════════════════════════════
#
# Built from the REAL `ModelOnboardingRow` / `ModelOnboardingResponse` rather than a local
# stub. A stub would keep passing after a field on the spine was renamed, which is exactly
# the join this module depends on.


def _row(model_id: str, **kw: Any) -> ModelOnboardingRow:
    base: Dict[str, Any] = dict(
        model_id=model_id,
        display_name=model_id.split(".")[-1],
        in_catalog=True,
        lifecycle="ACTIVE",
        # A MEASURED not-retired, not a null. The real spine sets this to False when the
        # decision store answered, and a None here would make the before/after composition
        # gate assert nothing (None vs True is not the branch under test).
        decommissioned=False,
        evaluated=True,
        eval_job_count=3,
        best_job_name="job-alpha",
        quality_mean=0.97,
        safety_mean=0.0,
        records_scored=596,
        gate_verdict="pass",
        approved=True,
        in_use=True,
        invocations=161,
        stage="in_use",
    )
    base.update(kw)
    return ModelOnboardingRow(**base)


def _spine(rows: Optional[List[ModelOnboardingRow]] = None, **kw: Any) -> ModelOnboardingResponse:
    base: Dict[str, Any] = dict(
        rows=list(rows if rows is not None else [_row(_M_A), _row(_M_OK)]),
        thresholds=OnboardingThresholds(
            quality_floor=0.95,
            safety_ceiling=0.1,
            min_records=100,
            provenance="operator choice, not a measurement",
            describe="quality >= 0.95, safety <= 0.1, >= 100 records",
        ),
        catalog_measured=True,
        evals_measured=True,
        evals_unscored=0,
        evals_completed_total=34,
        invocations_measured=True,
        invocation_window_hours=720,
        approvals_measured=True,
        decommissions_measured=True,
        live=True,
        source="test",
    )
    base.update(kw)
    return ModelOnboardingResponse(**base)


class _FakeTable:
    """An in-memory stand-in whose `put_item` honours `ConditionExpression` the way DynamoDB
    does -- the condition is enforced ONLY when the expression is supplied.

    That fidelity is what makes the idempotency gate able to fail. A fake that rejected a
    duplicate key unconditionally would pass whether or not the code sent the condition.

    `hide_from_scan` makes `scan` return nothing while `put_item` still sees the stored rows,
    which is the only way to reach the conditional put: otherwise the plan's own read finds
    the record first and short-circuits before the put is ever attempted.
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
        """Applies the `SET a = :x` values and honours `ReturnValues="ALL_NEW"`.

        The fidelity matters: `_record_decision` reads `resp["Attributes"]` and the approval
        auto-write hook is handed a row. A fake returning `{}` would make that hook see an
        empty dict, skip on a missing `resource_kind`, and the auto-write gate would pass
        while asserting nothing -- which is exactly how it first failed here.
        """
        if self.update_error is not None:
            raise self.update_error
        self.updates.append((Key, kw))
        target = next(
            (i for i in self.items if i.get("request_id") == (Key or {}).get("request_id")),
            None,
        )
        if target is not None:
            names = kw.get("ExpressionAttributeNames") or {}
            values = kw.get("ExpressionAttributeValues") or {}
            expr = kw.get("UpdateExpression") or ""
            for clause in expr.replace("SET", "", 1).split(","):
                if "=" not in clause:
                    continue
                lhs, rhs = (p.strip() for p in clause.split("=", 1))
                attr = names.get(lhs, lhs)
                if rhs in values:
                    target[attr] = values[rhs]
        if kw.get("ReturnValues") == "ALL_NEW" and target is not None:
            return {"Attributes": dict(target)}
        return {}

    def get_item(self, Key=None, **_kw):
        for i in self.items:
            if i.get("request_id") == (Key or {}).get("request_id"):
                return {"Item": dict(i)}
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
        #: Extra events the reconciliation will see, on top of the appended ones.
        self.extra: List[Any] = []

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
        if self.query_error is not None:
            raise self.query_error
        self.queried.append(kw)

        class _Ev:
            def __init__(self, action, evidence):
                self.action, self.evidence = action, evidence

        return list(self.extra) + [_Ev(r[0].action, r[0].evidence) for r in self.events]


def _change_item(
    change_id: str,
    model_id: str,
    change_type: ModelChangeType,
    **kw: Any,
) -> Dict[str, Any]:
    """A raw stored change row, built the way the writer builds one."""
    item: Dict[str, Any] = {
        "request_id": change_id,
        "decision_type": DECISION_TYPE_MODEL_CHANGE,
        "schema_version": 1,
        "resource_kind": "model",
        "resource_id": model_id,
        "resource_label": model_id,
        "action": "model-change",
        "status": CHANGE_STATUS,
        "change_type": change_type.value,
        "occurred_at": _AT,
        "recorded_at": _AT,
        "reason": _REASON,
        "successor_model_id": "",
        "rollback_to": "",
        "justified_by_job": "",
        "approval_decision_id": "",
        "state_capture_note": "",
        "decided_by": "alice@example.com",
        "requested_by": "alice@example.com",
        "created_at": _AT,
        "updated_at": _AT,
        "audit_event_id": "",
    }
    item.update(kw)
    return item


def _approval_row(model_id: str, request_id: str = "req-approved") -> Dict[str, Any]:
    """An approval-queue row recording that a model is ALLOWED.

    Needed in the write-path fixtures because the `approved` verification leg reads the
    service's OWN scan of the decision store, not the spine -- which is what lets it report
    a MEASURED negative ("the store answered and holds no approval for X") rather than an
    unknown. A fixture with no approval row therefore makes every successor FAIL that leg,
    which is correct behaviour and was caught by a gate here rather than by inspection.
    """
    return {
        "request_id": request_id,
        "decision_type": DECISION_TYPE_APPROVE,
        "resource_kind": "model",
        "resource_id": model_id,
        "status": "approved",
        "created_at": _AT,
    }


@pytest.fixture
def wired(monkeypatch):
    """A change service whose store is an in-memory table and whose audit sink is captured.

    `table_name` is patched to a non-empty literal because every blocking check in
    `build_plan` keys off it: a service with the real default `""` would short-circuit to
    "store not configured" and the write-path assertions would pass vacuously.
    """

    def _wire(items=None, audit: Optional[_FakeAudit] = None):
        table = _FakeTable(items)
        aud = audit or _FakeAudit()
        monkeypatch.setattr(
            GovernModelChangeService,
            "table_name",
            staticmethod(lambda: "fsi-control-plane-approval-requests"),
        )
        monkeypatch.setattr(
            GovernModelChangeService, "table_region", staticmethod(lambda: "us-east-2")
        )
        monkeypatch.setattr(GovernModelChangeService, "_table", lambda _self: table)
        monkeypatch.setattr(
            GovernModelChangeService, "_audit_service", staticmethod(lambda: aud)
        )
        return GovernModelChangeService(region="us-east-1"), table, aud

    return _wire


# ══════════════════════════════════════════════════════════════════════════════════════
# 1. The closed enum, and WHO DECIDED
# ══════════════════════════════════════════════════════════════════════════════════════


def test_every_change_type_is_classified_by_decider():
    """THE TRAP THIS AVOIDS: a new member defaulting to "governance".

    A `.get(type, GOVERNANCE)` lookup would attribute a future AWS-forced event to us, which
    is the one direction that matters -- it would make an AWS decision look like a choice
    somebody made and could have made differently. Asserted in BOTH directions so neither a
    missing mapping nor a stale extra key survives.
    """
    assert set(CHANGE_TYPE_DECIDED_BY) == set(ModelChangeType), (
        "CHANGE_TYPE_DECIDED_BY does not cover ModelChangeType exactly. Classify the new "
        "member rather than letting it default."
    )
    # And the record's computed field must resolve for every member, with no default.
    for t in ModelChangeType:
        rec = ModelChangeRecord(
            change_id="x", model_id=_M_A, change_type=t, actor="a", reason=_REASON
        )
        assert rec.decided_by == CHANGE_TYPE_DECIDED_BY[t]


def test_aws_end_of_life_is_the_only_type_aws_decided():
    """Pinned BY VALUE, because this classification is the whole point of the enum."""
    aws = {t for t, d in CHANGE_TYPE_DECIDED_BY.items() if d == ChangeDecider.AWS}
    assert aws == {ModelChangeType.AWS_END_OF_LIFE}, (
        f"expected exactly aws_end_of_life to be AWS-decided, got {sorted(t.value for t in aws)}"
    )
    gov = {t for t, d in CHANGE_TYPE_DECIDED_BY.items() if d == ChangeDecider.GOVERNANCE}
    assert gov == {
        ModelChangeType.APPROVED,
        ModelChangeType.DECOMMISSIONED,
        ModelChangeType.MIGRATED,
        ModelChangeType.ROUTING_CHANGED,
        ModelChangeType.THRESHOLD_CHANGED,
    }


def test_an_aws_end_of_life_and_an_elective_migration_do_not_render_identically():
    """THE REQUIREMENT, as a test. Two records identical in every stored field except the
    change type must differ on the field a renderer branches on.

    Both arms are in the fixture on purpose: asserting only that the AWS one says "aws"
    would pass against a hardcoded constant.
    """
    common = dict(
        change_id="c",
        model_id=_M_LEGACY,
        actor="alice@example.com",
        reason=_REASON,
        successor_model_id=_M_OK,
        occurred_at=_AT,
    )
    forced = ModelChangeRecord(change_type=ModelChangeType.AWS_END_OF_LIFE, **common)
    elective = ModelChangeRecord(change_type=ModelChangeType.MIGRATED, **common)

    assert forced.decided_by == ChangeDecider.AWS
    assert elective.decided_by == ChangeDecider.GOVERNANCE
    assert forced.decided_by != elective.decided_by
    # And the published JSON differs, not just the Python objects -- a computed field that
    # does not serialise is invisible to every consumer.
    assert forced.model_dump(mode="json")["decided_by"] == "aws"
    assert elective.model_dump(mode="json")["decided_by"] == "governance"


def test_the_auto_written_types_are_not_manually_recordable():
    """`approved` and `decommissioned` are records of decisions, so a hand-written one would
    be a claim that a decision was taken. The two sets must partition the enum."""
    assert MANUALLY_RECORDABLE_CHANGE_TYPES & AUTO_WRITTEN_CHANGE_TYPES == set()
    assert MANUALLY_RECORDABLE_CHANGE_TYPES | AUTO_WRITTEN_CHANGE_TYPES == set(ModelChangeType)
    assert AUTO_WRITTEN_CHANGE_TYPES == {
        ModelChangeType.APPROVED,
        ModelChangeType.DECOMMISSIONED,
    }


def test_the_change_type_enum_is_closed():
    """An unknown value is a validation error, not a row. The ops `change_type` was an
    unvalidated `str` for the life of that module; this one must not be."""
    with pytest.raises(ValidationError):
        ModelChangeRequest(model_id=_M_A, change_type="retired_somehow", reason=_REASON)


def test_a_reason_must_have_substance():
    """A change with no readable reason is an audit row nobody can use later, which is worse
    than no row because it occupies the space where the answer should be."""
    with pytest.raises(ValidationError):
        ModelChangeRequest(model_id=_M_A, change_type=ModelChangeType.MIGRATED, reason="cost")
    with pytest.raises(ValidationError):
        # Whitespace-only must not satisfy it: a blank reason is the same audit gap.
        ModelChangeRequest(
            model_id=_M_A, change_type=ModelChangeType.MIGRATED, reason=" " * 40
        )
    ok = ModelChangeRequest(
        model_id=_M_A, change_type=ModelChangeType.MIGRATED, reason=f"  {_REASON}  "
    )
    assert ok.reason == _REASON, "the reason must be stored stripped"
    assert len(_REASON) >= REASON_MIN_CHARS


# ══════════════════════════════════════════════════════════════════════════════════════
# 2. The deterministic id
# ══════════════════════════════════════════════════════════════════════════════════════


def test_change_id_is_pure_and_readable():
    first = change_id_for(_M_A, ModelChangeType.MIGRATED, reason=_REASON)
    second = change_id_for(_M_A, ModelChangeType.MIGRATED, reason=_REASON)
    assert first == second, "change_id_for must be pure -- no clock, no uuid"
    assert first.startswith(f"{CHANGE_ID_PREFIX}{ModelChangeType.MIGRATED.value}-")
    assert _M_A in first, "the model id stays readable for an examiner reading raw DynamoDB"
    assert len(first.rsplit("-", 1)[1]) == cmod._DIGEST_CHARS


def test_every_form_of_a_model_id_collapses_to_one_change_id():
    """Canonicalisation, or the same change recorded through an ARN and through a bare id
    would be two rows for one event."""
    arn = (
        f"arn:aws:bedrock:us-east-1:{_FAKE_ACCOUNT}:inference-profile/us.{_M_A}"
    )
    ids = {
        change_id_for(x, ModelChangeType.MIGRATED, reason=_REASON)
        for x in (_M_A, f"us.{_M_A}", f"global.{_M_A}", arn)
    }
    assert len(ids) == 1, f"four forms of one model produced {len(ids)} change ids: {ids}"
    assert _FAKE_ACCOUNT not in next(iter(ids)), "an account id must not reach a stored key"


def test_the_cause_arm_ignores_everything_except_the_cause():
    """IDEMPOTENCY ON THE DECISION. The approval auto-write composes its reason from a
    caller-supplied comment, so the reason CAN differ between a call and its retry. If the
    reason were in the key, a retry would land as a second change row for one approval.
    """
    a = change_id_for(_M_A, ModelChangeType.APPROVED, cause_id="req-1", reason="first text")
    b = change_id_for(
        _M_A, ModelChangeType.APPROVED, cause_id="req-1", reason="completely different"
    )
    assert a == b, "the cause arm must not depend on the reason"
    c = change_id_for(_M_A, ModelChangeType.APPROVED, cause_id="req-2", reason="first text")
    assert a != c, "two different approvals must not collide"
    # The two arms are distinguished by a domain tag in the pre-image.
    assert a != change_id_for(_M_A, ModelChangeType.APPROVED, reason="first text")


@pytest.mark.parametrize(
    "field,value",
    [
        ("occurred_at", "2026-01-01T00:00:00+00:00"),
        ("reason", "a completely different justification"),
        ("successor_model_id", _M_OK),
        ("rollback_to", _M_A),
        ("justified_by_job", "job-beta"),
    ],
)
def test_every_load_bearing_payload_field_changes_the_manual_change_id(field, value):
    """PARAMETRISED so that dropping ANY single field from the digest pre-image goes RED on
    exactly that parameter.

    A non-parametrised version asserting "two different payloads differ" would survive a
    mutation that dropped one field, because the other four would still separate them.
    """
    base: Dict[str, Any] = dict(
        occurred_at=_AT,
        reason=_REASON,
        successor_model_id=None,
        rollback_to=None,
        justified_by_job=None,
    )
    a = change_id_for(_M_A, ModelChangeType.MIGRATED, **base)
    variant = dict(base)
    variant[field] = value
    b = change_id_for(_M_A, ModelChangeType.MIGRATED, **variant)
    assert a != b, (
        f"changing '{field}' did not change the change id, so two different changes would "
        "collide into one row. That field is missing from the digest pre-image."
    )


def test_the_digest_separator_cannot_be_moved_across_fields():
    """THE DELIMITER COLLISION, which a printable separator does not survive.

    With `-` as the separator these two payloads produce the SAME pre-image:

        occurred_at='a',   reason='b-c'   ->  ...-a-b-c-...
        occurred_at='a-b', reason='c'     ->  ...-a-b-c-...

    Two genuinely different changes would then share one DynamoDB key and the second would
    be refused by the conditional put as a duplicate. A separator no legal field value can
    contain is what prevents it.
    """
    a = change_id_for(_M_A, ModelChangeType.MIGRATED, occurred_at="a", reason="b-c")
    b = change_id_for(_M_A, ModelChangeType.MIGRATED, occurred_at="a-b", reason="c")
    assert a != b, (
        "a field boundary moved across the separator and produced the same id. "
        "_DIGEST_SEP must be a character no field value can contain."
    )


# ══════════════════════════════════════════════════════════════════════════════════════
# 3. Successor verification -- three legs, each tri-state
# ══════════════════════════════════════════════════════════════════════════════════════


def _leg(v: SuccessorVerification, name: str) -> str:
    """The evidence line for ONE leg.

    Looked up by prefix rather than asserted with a substring over the whole blob, because a
    substring assertion over all three lines is satisfied by a SIBLING leg's identical
    wording -- one of the two trap shapes this repo has already been bitten by.
    """
    hits = [e for e in v.evidence if e.startswith(f"{name}=")]
    assert len(hits) == 1, f"expected exactly one '{name}=' evidence line, got {hits}"
    return hits[0]


def test_an_active_evaluated_approved_successor_verifies():
    v = verify_successor(
        _M_OK, spine=_spine(), approvals={_M_OK: True, _M_A: True}, at=_AT
    )
    assert (v.active, v.evaluated, v.approved) == (
        SuccessorCheck.PASS,
        SuccessorCheck.PASS,
        SuccessorCheck.PASS,
    )
    assert v.verdict == SuccessorVerdict.VERIFIED
    assert v.verified_at == _AT
    assert "ACTIVE" in _leg(v, "active")


def test_the_shipped_defect_a_legacy_successor_fails_the_active_leg_alone():
    """THE sonnet-4-5 CASE. The deleted surface recommended sonnet-4-5 as the migration
    target for sonnet-4-0 after AWS had already marked sonnet-4-5 LEGACY.

    The fixture makes the OTHER TWO LEGS PASS on purpose. A fixture where everything failed
    could not tell a working `active` check from a verification that simply refuses
    everything.
    """
    spine = _spine([_row(_M_A), _row(_M_LEGACY, lifecycle="LEGACY")])
    v = verify_successor(_M_LEGACY, spine=spine, approvals={_M_LEGACY: True}, at=_AT)

    assert v.active == SuccessorCheck.FAIL
    assert v.evaluated == SuccessorCheck.PASS, "the fixture must isolate the active leg"
    assert v.approved == SuccessorCheck.PASS, "the fixture must isolate the active leg"
    assert v.verdict == SuccessorVerdict.FAILED
    assert "LEGACY" in _leg(v, "active")


def test_an_unread_catalog_makes_active_unknown_not_failed():
    """`null` MEANS NOT MEASURED. A successor whose catalog read failed has not been shown
    to be retired, and a FAILED verdict there would refuse a legitimate migration on the
    strength of an outage."""
    spine = _spine([_row(_M_A), _row(_M_OK)], catalog_measured=False)
    v = verify_successor(_M_OK, spine=spine, approvals={_M_OK: True}, at=_AT)
    assert v.active == SuccessorCheck.UNKNOWN
    assert v.verdict == SuccessorVerdict.UNKNOWN, "unknown is not a failure"
    assert v.verdict != SuccessorVerdict.VERIFIED, "and unknown is not a pass"
    assert "did not answer" in _leg(v, "active")


def test_fail_dominates_unknown():
    """One definitive FAIL settles the verdict even beside an unknown leg. A successor AWS
    has marked LEGACY is unfit whether or not its approval read answered."""
    spine = _spine([_row(_M_A), _row(_M_LEGACY, lifecycle="LEGACY")])
    v = verify_successor(_M_LEGACY, spine=spine, approvals=None, at=_AT)
    assert v.active == SuccessorCheck.FAIL
    assert v.approved == SuccessorCheck.UNKNOWN
    assert v.verdict == SuccessorVerdict.FAILED, (
        "a FAIL beside an UNKNOWN must not soften to UNKNOWN"
    )


def test_a_profile_only_successor_is_unknown_not_failed():
    """7 models on this account are reachable only through an inference profile. They carry
    no catalog `modelLifecycle`, so ACTIVE is unverifiable -- which is not the same as
    retired. Calling it FAIL would refuse a real candidate."""
    spine = _spine(
        [_row(_M_A), _row(_M_PROFILE_ONLY, in_catalog=False, profile_only=True, lifecycle=None)]
    )
    v = verify_successor(_M_PROFILE_ONLY, spine=spine, approvals={_M_PROFILE_ONLY: True}, at=_AT)
    assert v.active == SuccessorCheck.UNKNOWN
    assert "inference profile" in _leg(v, "active")


def test_a_successor_absent_from_an_answered_catalog_fails():
    """The measured negative. The catalog read ANSWERED and the model is not in it, which is
    a finding -- distinct from the unread-catalog arm above."""
    spine = _spine([_row(_M_A)])
    v = verify_successor(_M_OK, spine=spine, approvals={_M_OK: True}, at=_AT)
    assert v.active == SuccessorCheck.FAIL
    assert "no catalog row" in _leg(v, "active")


def test_a_catalogued_successor_with_no_lifecycle_string_is_unknown():
    spine = _spine([_row(_M_A), _row(_M_OK, lifecycle=None)])
    v = verify_successor(_M_OK, spine=spine, approvals={_M_OK: True}, at=_AT)
    assert v.active == SuccessorCheck.UNKNOWN
    assert "no modelLifecycle.status" in _leg(v, "active")


def test_an_unscored_evaluation_backlog_downgrades_a_negative_to_unknown():
    """THE FLOOR. Observed 2026-11-03: 3 then 8 of 34 completed jobs unscored, moving the
    evaluated count 25 -> 22 with every measured flag still True. While that is true a model
    that looks unevaluated may simply be unread.

    BOTH ARMS, over the SAME row, so the branch is crossed rather than assumed.
    """
    rows = [_row(_M_A), _row(_M_OK, evaluated=False, eval_job_count=0)]

    strict = verify_successor(
        _M_OK, spine=_spine(rows, evals_unscored=0), approvals={_M_OK: True}, at=_AT
    )
    assert strict.evaluated == SuccessorCheck.FAIL
    assert "has none" in _leg(strict, "evaluated")

    floored = verify_successor(
        _M_OK, spine=_spine(rows, evals_unscored=8), approvals={_M_OK: True}, at=_AT
    )
    assert floored.evaluated == SuccessorCheck.UNKNOWN
    assert "8 of 34" in _leg(floored, "evaluated"), (
        "the unscored count must travel with its denominator"
    )


def test_an_unscored_backlog_does_not_downgrade_a_positive():
    """A POSITIVE is unaffected by the floor: the model has completed, scored jobs. Checked
    separately because the obvious implementation tests `unscored > 0` first and would
    suppress a genuine pass."""
    v = verify_successor(
        _M_OK,
        spine=_spine([_row(_M_A), _row(_M_OK)], evals_unscored=8),
        approvals={_M_OK: True},
        at=_AT,
    )
    assert v.evaluated == SuccessorCheck.PASS
    assert "3 completed evaluation job(s) of 34" in _leg(v, "evaluated")


def test_an_unread_leaderboard_makes_evaluated_unknown():
    v = verify_successor(
        _M_OK,
        spine=_spine([_row(_M_A), _row(_M_OK)], evals_measured=False),
        approvals={_M_OK: True},
        at=_AT,
    )
    assert v.evaluated == SuccessorCheck.UNKNOWN
    assert "unread, not empty" in _leg(v, "evaluated")


def test_the_approval_leg_has_three_distinct_arms():
    """`approvals=None` (store unread), `{}` (store answered, no approval) and `{cid: True}`
    must produce three different answers. Collapsing the first two is how "we have not
    approved this model" gets published off an outage."""
    spine = _spine([_row(_M_A), _row(_M_OK)])

    unread = verify_successor(_M_OK, spine=spine, approvals=None, at=_AT)
    assert unread.approved == SuccessorCheck.UNKNOWN
    assert unread.verdict == SuccessorVerdict.UNKNOWN

    measured_negative = verify_successor(_M_OK, spine=spine, approvals={}, at=_AT)
    assert measured_negative.approved == SuccessorCheck.FAIL
    assert measured_negative.verdict == SuccessorVerdict.FAILED
    assert "holds NO approval" in _leg(measured_negative, "approved")

    positive = verify_successor(_M_OK, spine=spine, approvals={_M_OK: True}, at=_AT)
    assert positive.approved == SuccessorCheck.PASS


def test_a_denied_approval_row_is_a_measured_negative_not_a_pass():
    """`approvals` carries False for a model with a pending or denied row. That must FAIL the
    leg, not pass it on the strength of the key being present."""
    v = verify_successor(
        _M_OK, spine=_spine([_row(_M_A), _row(_M_OK)]), approvals={_M_OK: False}, at=_AT
    )
    assert v.approved == SuccessorCheck.FAIL


def test_no_successor_is_a_fourth_state_not_an_unverified_one():
    v = verify_successor(None, spine=_spine(), approvals={}, at=_AT)
    assert v.verdict == SuccessorVerdict.NO_SUCCESSOR
    assert v.successor_model_id is None


@pytest.mark.parametrize(
    "verdict,expected",
    [
        (SuccessorVerdict.VERIFIED, True),
        (SuccessorVerdict.FAILED, False),
        (SuccessorVerdict.UNKNOWN, None),
        (SuccessorVerdict.NO_SUCCESSOR, None),
    ],
)
def test_successor_verified_is_tri_state(verdict, expected):
    rec = ModelChangeRecord(
        change_id="c",
        model_id=_M_A,
        change_type=ModelChangeType.MIGRATED,
        actor="a",
        reason=_REASON,
        successor_model_id=_M_OK,
        successor_verification=SuccessorVerification(
            successor_model_id=_M_OK, verdict=verdict
        ),
    )
    assert rec.successor_verified is expected


def test_named_but_unverified_is_distinguishable_from_no_successor():
    """Both leave `successor_verified` None, so `has_successor` is the disambiguator -- and
    it must be COMPUTED from the id so it cannot disagree with it."""
    named = ModelChangeRecord(
        change_id="c",
        model_id=_M_A,
        change_type=ModelChangeType.MIGRATED,
        actor="a",
        reason=_REASON,
        successor_model_id=_M_OK,
    )
    unnamed = ModelChangeRecord(
        change_id="c",
        model_id=_M_A,
        change_type=ModelChangeType.MIGRATED,
        actor="a",
        reason=_REASON,
    )
    assert (named.successor_verified, named.has_successor) == (None, True)
    assert (unnamed.successor_verified, unnamed.has_successor) == (None, False)
    # Whitespace is not a successor.
    blank = named.model_copy(update={"successor_model_id": "   "})
    assert blank.has_successor is False


def test_an_unreadable_verification_leg_defaults_to_unknown_never_pass():
    """A corrupt stored leg must not manufacture a clean verification."""
    assert cmod._check("nonsense") == SuccessorCheck.UNKNOWN
    assert cmod._check(None) == SuccessorCheck.UNKNOWN
    assert cmod._check("pass") == SuccessorCheck.PASS


# ══════════════════════════════════════════════════════════════════════════════════════
# 4. Before / after capture
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_snapshot_carries_no_aws_lifecycle_facts():
    """THE DELIBERATE EXCLUSION. `lifecycle`, `eol_date`, `legacy_at` and `in_catalog` are
    read live from `list_foundation_models` on every spine load. A copy here would be a
    second source for a date AWS can move, and the stale copy would win on the one surface
    that matters. The retirement record set the precedent; this asserts it."""
    snap = snapshot_from_spine(_spine(), _M_A, at=_AT)
    dumped = snap.model_dump(mode="json")
    for forbidden in ("lifecycle", "eol_date", "legacy_at", "in_catalog", "legacy_time"):
        assert forbidden not in dumped, (
            f"'{forbidden}' is an AWS fact read live and must never be copied onto a change "
            "record"
        )
    # And what it DOES carry is ours: our verdict, our decisions, our measurements, our
    # thresholds.
    for ours in ("stage", "gate_verdict", "approved", "in_use", "quality_floor"):
        assert ours in dumped


def test_each_snapshot_field_is_gated_on_its_own_measured_flag():
    """BOTH ARMS over the SAME model. A model absent from an ANSWERED read is a measured
    negative; the same absence from a FAILED read is unknown."""
    rows = [_row(_M_OK)]  # _M_A is deliberately absent from the population

    answered = snapshot_from_spine(_spine(rows), _M_A, at=_AT)
    assert answered.measured is True
    assert answered.approved is False, "an answered approval read makes absence a False"
    assert answered.in_use is False
    assert answered.invocations == 0

    unread = snapshot_from_spine(
        _spine(rows, approvals_measured=False, invocations_measured=False),
        _M_A,
        at=_AT,
    )
    assert unread.approved is None, "an unread approval read must be null, NOT False"
    assert unread.in_use is None
    assert unread.invocations is None, "null means not measured, never 0"


def test_a_spine_whose_every_read_failed_is_not_a_measurement():
    """THE TRAP: a wall of nulls published as `measured=True` reads as "not approved, not
    evaluated, not in use" -- the reassuring reading of a model nobody managed to look up.

    Both arms, and the `measured=True` arm turns on a SINGLE flag so the disjunction is
    exercised rather than the all-true fixture.
    """
    dead = _spine(
        [],
        catalog_measured=False,
        evals_measured=False,
        approvals_measured=False,
        invocations_measured=False,
        decommissions_measured=False,
        live=False,
    )
    snap = snapshot_from_spine(dead, _M_A, at=_AT)
    assert snap.measured is False
    assert (snap.stage, snap.approved, snap.in_use, snap.quality_floor) == (
        None,
        None,
        None,
        None,
    )

    one_read = _spine(
        [_row(_M_A)],
        catalog_measured=False,
        evals_measured=False,
        approvals_measured=False,
        invocations_measured=True,
    )
    assert snapshot_from_spine(one_read, _M_A, at=_AT).measured is True


def test_compose_after_moves_only_the_decided_field_and_says_it_is_composed():
    before = snapshot_from_spine(_spine(), _M_A, at=_AT)
    after = compose_after(before, at="2026-11-04T13:00:00+00:00", decommissioned=True)

    assert after is not None
    assert after.basis == SnapshotBasis.COMPOSED, (
        "a composed snapshot must not claim to be an observation"
    )
    assert before.basis == SnapshotBasis.OBSERVED, "and the source must stay an observation"
    assert after.decommissioned is True
    assert after.captured_at != before.captured_at
    # Everything else is untouched. Compared field-by-field rather than by eyeballing a
    # couple: a mutation that reset an unrelated field would otherwise survive.
    moved = {"basis", "captured_at", "decommissioned"}
    b, a = before.model_dump(), after.model_dump()
    assert {k: v for k, v in a.items() if k not in moved} == {
        k: v for k, v in b.items() if k not in moved
    }


def test_compose_after_of_nothing_is_nothing():
    """An "after" with no "before" is a snapshot of nothing, and inventing one is the
    fabrication this module replaced."""
    assert compose_after(None, at=_AT, decommissioned=True) is None


@pytest.mark.parametrize(
    "captured,occurred,expected",
    [
        ("2026-11-04T11:00:00+00:00", "2026-11-04T12:00:00+00:00", True),
        ("2026-11-04T12:00:00+00:00", "2026-11-04T12:00:00+00:00", True),
        # THE RETROSPECTIVE CASE: the snapshot was taken AFTER the change it labels "before",
        # so it describes the post-change world.
        ("2026-11-04T13:00:00+00:00", "2026-11-04T12:00:00+00:00", False),
        (None, "2026-11-04T12:00:00+00:00", None),
        ("2026-11-04T13:00:00+00:00", None, None),
    ],
)
def test_before_precedes_change_is_computed_and_tri_state(captured, occurred, expected):
    rec = ModelChangeRecord(
        change_id="c",
        model_id=_M_A,
        change_type=ModelChangeType.MIGRATED,
        actor="a",
        reason=_REASON,
        occurred_at=occurred,
        before=ModelStateSnapshot(captured_at=captured, measured=True),
    )
    assert rec.before_precedes_change is expected


def test_a_record_with_no_before_snapshot_cannot_claim_the_snapshot_precedes_anything():
    rec = ModelChangeRecord(
        change_id="c",
        model_id=_M_A,
        change_type=ModelChangeType.MIGRATED,
        actor="a",
        reason=_REASON,
        occurred_at=_AT,
    )
    assert rec.before_precedes_change is None


def test_the_stored_item_contains_no_float_anywhere(wired):
    """THE DynamoDB RESOURCE-API TRAP. `put_item` raises
    `TypeError: Float types are not supported. Use Decimal types instead.` -- and this item
    carries four floats (quality_mean, safety_mean, quality_floor, safety_ceiling). The
    retirement tombstone has none, so the precedent this module follows never exercises the
    path and a float would have surfaced only as a 500 on the first real apply.

    Walked RECURSIVELY, because the floats are nested two levels deep inside `before`.
    """
    from decimal import Decimal

    svc, _table, _aud = wired([])
    plan = svc.build_plan(
        ModelChangeRequest(
            model_id=_M_A, change_type=ModelChangeType.MIGRATED, reason=_REASON
        ),
        spine=_spine(),
    )
    assert plan.item is not None

    floats: List[str] = []
    decimals: List[str] = []

    def walk(node: Any, path: str) -> None:
        if isinstance(node, float):
            floats.append(path)
        elif isinstance(node, Decimal):
            decimals.append(path)
        elif isinstance(node, dict):
            for k, v in node.items():
                walk(v, f"{path}.{k}")
        elif isinstance(node, (list, tuple)):
            for i, v in enumerate(node):
                walk(v, f"{path}[{i}]")

    walk(plan.item, "item")
    assert floats == [], f"these fields are floats and will be rejected by DynamoDB: {floats}"
    # And the floats were actually PRESENT and converted -- an item with no numbers at all
    # would satisfy the assertion above vacuously.
    assert decimals, (
        "no Decimal was found, so this fixture does not exercise the conversion at all"
    )
    assert any("quality_mean" in d for d in decimals)


# ══════════════════════════════════════════════════════════════════════════════════════
# 5. Plan -> confirm -> apply
# ══════════════════════════════════════════════════════════════════════════════════════


def _req(**kw: Any) -> ModelChangeRequest:
    base: Dict[str, Any] = dict(
        model_id=_M_A, change_type=ModelChangeType.MIGRATED, reason=_REASON
    )
    base.update(kw)
    return ModelChangeRequest(**base)


def test_the_dry_run_item_is_the_item_that_gets_written(wired):
    """THE POINT OF A DRY RUN: a reviewer reads the bytes, not a description of them. The
    plan and the apply build the item through ONE function, so these must differ only in the
    values that cannot be known until apply time.

    The allowlist is EXPLICIT. A test that compared only a couple of fields would survive a
    second code path that quietly differed elsewhere.
    """
    svc, table, _aud = wired([])
    spine = _spine()
    plan = svc.build_plan(_req(successor_model_id=_M_OK), spine=spine)
    result = svc.apply(_req(successor_model_id=_M_OK), actor="alice@example.com", spine=spine)

    assert result.applied is True
    assert len(table.puts) == 1
    written = table.puts[0]

    deferred = {
        "occurred_at",
        "recorded_at",
        "created_at",
        "updated_at",
        "decided_by",
        "requested_by",
        "decisions",
        # The verification is re-taken at apply time with the apply's own clock.
        "successor_verification",
        "before",
    }
    assert set(plan.item or {}) == set(written), "the two arms built different field sets"
    for key in set(written) - deferred:
        assert (plan.item or {})[key] == written[key], (
            f"field '{key}' differs between the dry run and the write, so a reviewer who "
            "read the plan did not read the write"
        )
    # The deferred ones are PLACEHOLDERS in the plan, so they read as placeholders rather
    # than as plausible values a reviewer might take for real.
    assert (plan.item or {})["decided_by"] == "<resolved at apply time>"
    assert (plan.item or {})["recorded_at"] == "<stamped at apply time>"
    # ... and real in the write.
    assert written["decided_by"] == "alice@example.com"
    assert written["recorded_at"] != "<stamped at apply time>"
    # The verdict itself is identical; only its timestamp moves.
    assert (
        (plan.item or {})["successor_verification"]["verdict"]
        == written["successor_verification"]["verdict"]
    )


def test_a_dry_run_writes_nothing(wired):
    svc, table, aud = wired([])
    plan = svc.build_plan(_req(), spine=_spine())
    assert plan.writes == 1, "the plan must say it WOULD write exactly one row"
    assert table.puts == [], "a plan must not write"
    assert aud.events == [], "a plan must not append an audit event"


def test_an_identical_retry_writes_nothing_and_says_so(wired):
    svc, table, _aud = wired([])
    spine = _spine()
    first = svc.apply(_req(), actor="alice@example.com", spine=spine)
    second = svc.apply(_req(), actor="alice@example.com", spine=spine)

    assert first.applied is True
    assert second.applied is False, "a retry must never claim to have written"
    assert second.plan.already_recorded is True
    assert second.plan.writes == 0
    assert len(table.puts) == 1, f"a retry wrote a second row: {len(table.puts)} puts"
    assert "already recorded" in (second.note or "")


def test_the_conditional_put_is_what_stops_a_concurrent_double_write(wired):
    """`hide_from_scan` is the only way to REACH the put on a retry: otherwise the plan's own
    read finds the row and short-circuits. The fake honours `ConditionExpression` only when
    it is supplied, so removing the condition from the writer makes this go RED with two
    rows."""
    svc, table, _aud = wired([])
    spine = _spine()
    svc.apply(_req(), actor="alice@example.com", spine=spine)
    table.hide_from_scan = True

    second = svc.apply(_req(), actor="alice@example.com", spine=spine)
    assert second.applied is False
    assert "concurrently" in (second.note or "")
    assert len(table.puts) == 1, (
        "the second put was not refused, so no ConditionExpression reached DynamoDB"
    )


def test_a_failed_successor_verification_is_recorded_and_flagged_never_refused(wired):
    """RECORDABLE BUT FLAGGED. Refusing would lose the record of a migration that happened
    anyway; accepting silently is the defect. So: the write lands, the verdict is stored,
    the plan warns, and the result's note names it."""
    svc, table, aud = wired([])
    spine = _spine([_row(_M_A), _row(_M_LEGACY, lifecycle="LEGACY")])
    req = _req(successor_model_id=_M_LEGACY)

    plan = svc.build_plan(req, spine=spine)
    assert plan.blocking == [], "a failed verification must NOT block"
    assert any("FAILED VERIFICATION" in w for w in plan.warnings)
    assert plan.successor_verification is not None
    assert plan.successor_verification.verdict == SuccessorVerdict.FAILED

    result = svc.apply(req, actor="alice@example.com", spine=spine)
    assert result.applied is True, "a flagged change must still be recordable"
    assert result.record is not None
    assert result.record.successor_verified is False
    assert "FAILED VERIFICATION" in (result.note or "")
    assert table.puts[0]["successor_verification"]["verdict"] == "failed"
    assert table.puts[0]["successor_verification"]["active"] == "fail"
    # And the examiner-facing event is escalated, because filtering on severity must surface
    # exactly these.
    assert aud.events[0][0].severity.value == "high"


def test_a_verified_successor_does_not_escalate_the_audit_severity(wired):
    """The other arm of the severity branch. Without it, a constant HIGH would pass the test
    above."""
    svc, _table, aud = wired([_approval_row(_M_OK)])
    result = svc.apply(
        _req(successor_model_id=_M_OK),
        actor="alice@example.com",
        spine=_spine([_row(_M_A), _row(_M_OK)]),
    )
    assert result.record is not None
    assert result.record.successor_verified is True, (
        "the fixture must produce a VERIFIED successor, or this asserts nothing about the "
        "severity branch"
    )
    assert aud.events[0][0].severity.value == "medium"


def test_a_model_cannot_be_its_own_successor(wired):
    svc, table, _aud = wired([])
    req = _req(successor_model_id=f"us.{_M_A}")  # same model, prefixed form
    plan = svc.build_plan(req, spine=_spine())
    assert any("its own replacement" in b for b in plan.blocking)
    result = svc.apply(req, actor="alice@example.com", spine=_spine())
    assert result.applied is False
    assert table.puts == []


def test_an_unconfigured_store_blocks_the_apply(monkeypatch):
    monkeypatch.setattr(GovernModelChangeService, "table_name", staticmethod(lambda: ""))
    svc = GovernModelChangeService(region="us-east-1")
    plan = svc.build_plan(_req(), spine=_spine())
    assert any("APPROVAL_REQUESTS_TABLE_NAME" in b for b in plan.blocking)
    assert plan.writes == 0
    assert plan.item is None, "no item can be shown for a store that cannot hold one"


def test_an_auto_written_type_is_blocked_at_the_service_too(wired):
    """DEFENCE IN DEPTH. The route answers 400 first, but an in-process caller that builds
    the request directly must not be able to forge an approval either."""
    svc, table, _aud = wired([])
    for t in AUTO_WRITTEN_CHANGE_TYPES:
        plan = svc.build_plan(_req(change_type=t), spine=_spine())
        assert any("never by hand" in b for b in plan.blocking), (
            f"{t.value} was not blocked at the service layer"
        )
        assert svc.apply(_req(change_type=t), actor="a", spine=_spine()).applied is False
    assert table.puts == []


def test_a_change_recorded_without_a_spine_says_its_state_is_uncaptured(wired):
    """A null snapshot with a stated reason is a finding. A null snapshot with no reason is a
    hole."""
    svc, table, _aud = wired([])
    result = svc.apply(_req(), actor="alice@example.com", spine=None)
    assert result.applied is True
    assert result.record is not None
    assert result.record.before is None
    assert "no pre-change state was captured" in (result.record.state_capture_note or "")
    assert result.plan.context_measured is False
    assert any("not reversible" in w for w in result.plan.warnings)


def test_a_manual_change_never_composes_an_after_state(wired):
    """A server that has not observed the outcome inventing one is the fabrication this
    module replaced."""
    svc, table, _aud = wired([])
    result = svc.apply(_req(), actor="alice@example.com", spine=_spine())
    assert result.record is not None
    assert result.record.after is None
    assert "no post-change state was captured" in (result.record.state_capture_note or "")
    assert "after" not in table.puts[0]


def test_an_uncorroborated_justification_job_warns_with_both_arms(wired):
    """A job cited for a model the leaderboard says has NO completed jobs is what a typo
    looks like. Both arms, because a constant warning would pass a one-sided test."""
    svc, _table, _aud = wired([])

    contradicted = svc.build_plan(
        _req(justified_by_job="job-ghost"),
        spine=_spine([_row(_M_A, evaluated=False, eval_job_count=0), _row(_M_OK)]),
    )
    assert any("mistyped job name" in w for w in contradicted.warnings)

    corroborated = svc.build_plan(_req(justified_by_job="job-alpha"), spine=_spine())
    assert not any("mistyped" in w for w in corroborated.warnings)

    # And the unscored backlog silences the contradiction, because it would be an artefact.
    floored = svc.build_plan(
        _req(justified_by_job="job-ghost"),
        spine=_spine(
            [_row(_M_A, evaluated=False, eval_job_count=0), _row(_M_OK)], evals_unscored=8
        ),
    )
    assert any("artefact of the read" in w for w in floored.warnings)
    assert not any("mistyped job name" in w for w in floored.warnings)


def test_a_future_occurred_at_warns_but_does_not_block(wired):
    svc, _table, _aud = wired([])
    plan = svc.build_plan(_req(occurred_at="2099-01-01T00:00:00+00:00"), spine=_spine())
    assert plan.blocking == []
    assert any("FUTURE" in w for w in plan.warnings)


def test_a_store_that_rejects_the_write_reports_nothing_recorded(wired):
    svc, table, _aud = wired([])
    table.put_error = ClientError(
        {"Error": {"Code": "ProvisionedThroughputExceededException"}}, "PutItem"
    )
    result = svc.apply(_req(), actor="alice@example.com", spine=_spine())
    assert result.applied is False
    assert result.record is None
    assert "nothing was recorded" in (result.note or "")


# ══════════════════════════════════════════════════════════════════════════════════════
# 6. Auto-write: the decommission hook
# ══════════════════════════════════════════════════════════════════════════════════════


@pytest.fixture
def wired_decommission(monkeypatch):
    """One in-memory table shared by the retirement writer and the change writer -- which is
    the real topology: both write `fsi-control-plane-approval-requests`.

    A fixture with two separate tables would hide the contamination this file's section 8 is
    about.
    """

    def _wire(items=None, audit: Optional[_FakeAudit] = None):
        table = _FakeTable(items)
        aud = audit or _FakeAudit()
        for cls in (GovernModelDecommissionService, GovernModelChangeService):
            monkeypatch.setattr(
                cls, "table_name", staticmethod(lambda: "fsi-control-plane-approval-requests")
            )
            monkeypatch.setattr(cls, "table_region", staticmethod(lambda: "us-east-2"))
            monkeypatch.setattr(cls, "_table", lambda _self, _t=table: _t)
            monkeypatch.setattr(cls, "_audit_service", staticmethod(lambda _a=aud: _a))
        return GovernModelDecommissionService(region="us-east-1"), table, aud

    return _wire


def _dreq(**kw: Any):
    from models.govern_model_decommission import ModelDecommissionRequest

    base: Dict[str, Any] = dict(model_id=_M_A, reason=_REASON)
    base.update(kw)
    return ModelDecommissionRequest(**base)


def test_a_decommission_auto_writes_exactly_one_change_record(wired_decommission):
    svc, table, aud = wired_decommission([])
    spine = _spine()
    before = snapshot_from_spine(spine, _M_A, at=_AT)

    result = svc.apply(
        _dreq(), actor="alice@example.com", context={}, spine=spine, before=before
    )

    assert result.applied is True
    assert result.change_recorded is True
    assert len(table.puts) == 2, (
        f"expected a tombstone AND a change record, got {len(table.puts)} put(s)"
    )
    tombstone, change = table.puts[0], table.puts[1]
    assert tombstone["decision_type"] == DECISION_TYPE_DECOMMISSION
    assert change["decision_type"] == DECISION_TYPE_MODEL_CHANGE
    assert change["change_type"] == ModelChangeType.DECOMMISSIONED.value
    assert change["decided_by_party"] == ChangeDecider.GOVERNANCE.value
    assert change["approval_decision_id"] == decision_id_for(_M_A)
    assert change["request_id"] == result.change_record_id
    assert result.change_record_id == change_id_for(
        _M_A, ModelChangeType.DECOMMISSIONED, cause_id=decision_id_for(_M_A)
    ), "the change id must be derivable from the decision id, so it is checkable"


def test_the_decommission_change_record_back_links_rather_than_appending_a_second_event(
    wired_decommission,
):
    """ONE DECISION, ONE EXAMINER-FACING EVENT. Appending a second would double-count the
    retirement in every audit-coverage number that counts CONFIG events."""
    svc, table, aud = wired_decommission([])
    result = svc.apply(
        _dreq(), actor="alice@example.com", context={}, spine=_spine(), before=None
    )

    assert len(aud.events) == 1, (
        f"expected exactly one audit event for one retirement, got {len(aud.events)}: "
        f"{[e[0].action for e in aud.events]}"
    )
    assert aud.events[0][0].action == DECOMMISSION_AUDIT_ACTION
    change = table.puts[1]
    assert change["audit_event_id"] == result.audit_event_id
    assert change["audit_event_id"], "the change record must carry the cause's event id"


def test_the_decommission_change_record_composes_the_after_state(wired_decommission):
    svc, table, _aud = wired_decommission([])
    spine = _spine()
    before = snapshot_from_spine(spine, _M_A, at=_AT)
    svc.apply(_dreq(), actor="alice@example.com", context={}, spine=spine, before=before)

    change = table.puts[1]
    assert change["before"]["basis"] == SnapshotBasis.OBSERVED.value
    assert change["after"]["basis"] == SnapshotBasis.COMPOSED.value
    assert change["after"]["decommissioned"] is True
    assert change["before"]["decommissioned"] is False, (
        "the before state must be the pre-retirement reading, not the composed one"
    )
    assert change["after"]["stage"] == "decommissioned"
    # Nothing else moved.
    assert change["after"]["in_use"] == change["before"]["in_use"]


def test_a_retried_decommission_writes_no_second_change_record(wired_decommission):
    svc, table, _aud = wired_decommission([])
    spine = _spine()
    svc.apply(_dreq(), actor="alice@example.com", context={}, spine=spine, before=None)
    second = svc.apply(_dreq(), actor="alice@example.com", context={}, spine=spine, before=None)

    assert second.applied is False
    assert len(table.puts) == 2, (
        f"a retried retirement wrote {len(table.puts) - 2} extra row(s)"
    )


def test_a_decommission_with_a_legacy_successor_records_the_failed_verdict(
    wired_decommission,
):
    """THE PATH MOST LIKELY TO PRODUCE THE SHIPPED DEFECT. A retirement that names a
    successor IS a migration recommendation, so leaving it unverified here would put the gap
    back exactly where it was."""
    svc, table, _aud = wired_decommission([])
    spine = _spine([_row(_M_A), _row(_M_LEGACY, lifecycle="LEGACY")])
    result = svc.apply(
        _dreq(successor_model_id=_M_LEGACY),
        actor="alice@example.com",
        context={},
        spine=spine,
        before=None,
    )
    assert result.applied is True
    change = table.puts[1]
    assert change["successor_model_id"] == _M_LEGACY
    assert change["successor_verification"]["verdict"] == SuccessorVerdict.FAILED.value
    assert "FAILED verification" in (result.note or "")


def test_a_broken_change_log_does_not_undo_a_retirement(wired_decommission, monkeypatch):
    """The retirement has already landed in DynamoDB. A change-log row that cannot be written
    must not 500 the caller, must not undo the decision, and must not be silent."""
    svc, table, _aud = wired_decommission([])
    monkeypatch.setattr(
        GovernModelChangeService,
        "auto_record_decommission",
        lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("boom")),
    )
    result = svc.apply(
        _dreq(), actor="alice@example.com", context={}, spine=_spine(), before=None
    )
    assert result.applied is True, "the retirement must stand"
    assert result.change_recorded is False
    assert "NO change-log entry" in (result.note or "")
    assert len(table.puts) == 1, "only the tombstone was written"


# ══════════════════════════════════════════════════════════════════════════════════════
# 7. Auto-write: the approval hook
# ══════════════════════════════════════════════════════════════════════════════════════


@pytest.fixture
def approval_client(monkeypatch):
    """`POST /approval-requests/{id}/approve` over the real router, one shared fake table."""
    from api.routes import approval_requests as ar
    from core import rbac
    from core.rbac import Role

    def _wire(items, audit: Optional[_FakeAudit] = None, role=Role.ADMIN):
        table = _FakeTable(items)
        aud = audit or _FakeAudit()
        monkeypatch.setattr(rbac, "_extract_role", lambda _request: role)
        monkeypatch.setattr(ar.settings, "APPROVAL_REQUESTS_TABLE_NAME", "fake-approvals")
        monkeypatch.setattr(ar, "_table", lambda: table)
        monkeypatch.setattr(
            GovernModelChangeService,
            "table_name",
            staticmethod(lambda: "fake-approvals"),
        )
        monkeypatch.setattr(
            GovernModelChangeService, "table_region", staticmethod(lambda: "us-east-2")
        )
        monkeypatch.setattr(GovernModelChangeService, "_table", lambda _self: table)
        monkeypatch.setattr(
            GovernModelChangeService, "_audit_service", staticmethod(lambda: aud)
        )
        app = FastAPI()
        app.include_router(ar.router)
        return TestClient(app), table, aud

    return _wire


def _pending(request_id: str, resource_kind: str, resource_id: str) -> Dict[str, Any]:
    return {
        "request_id": request_id,
        "resource_kind": resource_kind,
        "resource_id": resource_id,
        "resource_label": "Claude 3.5 Sonnet",
        "action": "invoke",
        "status": "pending",
        "decisions": [],
        "created_at": _AT,
        "updated_at": _AT,
    }


def test_approving_a_model_auto_writes_an_approved_change_record(approval_client):
    client, table, aud = approval_client([_pending("req-1", "model", f"us.{_M_A}")])

    resp = client.post("/approval-requests/req-1/approve", json={"comment": "fit for use"})
    assert resp.status_code == 200, resp.text

    changes = [p for p in table.puts if p.get("decision_type") == DECISION_TYPE_MODEL_CHANGE]
    assert len(changes) == 1, f"expected one change record, got {len(changes)}"
    change = changes[0]
    assert change["change_type"] == ModelChangeType.APPROVED.value
    assert change["resource_id"] == _M_A, "the stored key must be canonical"
    assert change["approval_decision_id"] == "req-1"
    assert change["request_id"] == change_id_for(
        _M_A, ModelChangeType.APPROVED, cause_id="req-1"
    )
    assert "fit for use" in change["reason"]
    assert "req-1" in change["reason"]
    assert change["resource_label"] == "Claude 3.5 Sonnet"


def test_the_approval_change_record_appends_its_own_audit_event(approval_client):
    """BECAUSE ITS CAUSE APPENDS NONE. Measured by reading
    `api/routes/approval_requests.py`: it writes the queue row and the AWS registry status
    and never touches GovernAuditService, so an approval has had NO examiner-facing event.
    This closes that gap for model approvals; the other resource kinds remain open."""
    client, _table, aud = approval_client([_pending("req-1", "model", _M_A)])
    client.post("/approval-requests/req-1/approve", json={"comment": ""})

    assert len(aud.events) == 1, (
        f"expected exactly one audit event, got {[e[0].action for e in aud.events]}"
    )
    assert aud.events[0][0].action == AUDIT_ACTION
    assert "change_id=" in (aud.events[0][0].evidence or "")
    assert aud.events[0][0].control_id is None, (
        "no catalog control exists for model change management; 10 of 52 stored attestations "
        "already carry control ids the catalog has no row for"
    )
    assert aud.events[0][0].framework_id is None


def test_the_approval_change_record_discloses_that_it_captured_no_state(approval_client):
    """`before=None` is the normal case here and it is NOT an oversight: capturing it would
    put a 33s cold spine load on an approval write."""
    client, table, _aud = approval_client([_pending("req-1", "model", _M_A)])
    client.post("/approval-requests/req-1/approve", json={"comment": ""})

    change = [p for p in table.puts if p.get("decision_type") == DECISION_TYPE_MODEL_CHANGE][0]
    assert "before" not in change
    assert "no pre-change state was captured" in change["state_capture_note"]


def test_approving_a_non_model_resource_writes_no_change_record(approval_client):
    """CROSSES THE BRANCH. Without this arm a hook that ignored `resource_kind` entirely
    would pass the test above."""
    client, table, aud = approval_client([_pending("req-1", "harness", "harness-abc")])
    resp = client.post("/approval-requests/req-1/approve", json={"comment": "ok"})
    assert resp.status_code == 200

    assert [p for p in table.puts if p.get("decision_type") == DECISION_TYPE_MODEL_CHANGE] == []
    assert aud.events == [], "a non-model approval must not reach the model change log"


def test_denying_a_model_writes_no_change_record(approval_client):
    """CROSSES THE OUTCOME BRANCH. A denial is not an approval, and a change record saying
    `approved` for a denied request would be a forged decision."""
    client, table, _aud = approval_client([_pending("req-1", "model", _M_A)])
    resp = client.post("/approval-requests/req-1/deny", json={"comment": "not evaluated"})
    assert resp.status_code == 200

    assert [p for p in table.puts if p.get("decision_type") == DECISION_TYPE_MODEL_CHANGE] == []


def test_a_broken_change_log_does_not_fail_the_approval(approval_client, monkeypatch):
    client, table, _aud = approval_client([_pending("req-1", "model", _M_A)])
    monkeypatch.setattr(
        GovernModelChangeService,
        "auto_record_approval",
        lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("boom")),
    )
    resp = client.post("/approval-requests/req-1/approve", json={"comment": "ok"})
    assert resp.status_code == 200, "the approval itself must stand"
    assert resp.json()["status"] == "approved"


def test_re_approving_the_same_request_is_already_refused_upstream(approval_client):
    """The first lock. `_record_decision` 409s on any row whose status is not `pending`, so
    one request cannot be approved twice -- verified rather than assumed, because the
    change-log idempotency key leans on it."""
    client, table, _aud = approval_client([_pending("req-1", "model", _M_A)])
    assert client.post("/approval-requests/req-1/approve", json={}).status_code == 200
    assert table.items[0]["status"] == "approved", "the first approval must have landed"
    second = client.post("/approval-requests/req-1/approve", json={})
    assert second.status_code == 409
    # And no second change record from the refused call.
    assert (
        len([p for p in table.puts if p.get("decision_type") == DECISION_TYPE_MODEL_CHANGE])
        == 1
    )


# ══════════════════════════════════════════════════════════════════════════════════════
# 8. The contamination property: three row kinds, one table
# ══════════════════════════════════════════════════════════════════════════════════════


def test_is_queue_row_excludes_every_non_queue_decision_type():
    """A SET, not a single `!=`. The one-value form -- `(decision_type or "approve") !=
    "decommission"` -- is what would have classed every change row as a queue row."""
    assert NON_QUEUE_DECISION_TYPES == {
        DECISION_TYPE_DECOMMISSION,
        DECISION_TYPE_MODEL_CHANGE,
    }
    assert is_queue_row({"decision_type": DECISION_TYPE_APPROVE}) is True
    assert is_queue_row({}) is True, "a missing discriminator is a queue row, so it is VISIBLE"
    assert is_queue_row({"decision_type": None}) is True
    assert is_queue_row({"decision_type": DECISION_TYPE_DECOMMISSION}) is False
    assert is_queue_row({"decision_type": DECISION_TYPE_MODEL_CHANGE}) is False
    # Case and whitespace normalised: a hand-written row must not reach the queue on a case
    # difference, because the queue is a list of things somebody is expected to vote on.
    assert is_queue_row({"decision_type": " Model_Change "}) is False
    assert is_queue_row({"decision_type": "DECOMMISSION"}) is False


def test_change_rows_do_not_reach_the_approval_queue(approval_client):
    """THE QUEUE-DEPTH DEFECT. There is one tombstone per MODEL but one change row per
    EVENT, so without the filter the change log would BE the queue."""
    items = [
        _pending("req-1", "model", _M_A),
        _change_item("mchg-1", _M_A, ModelChangeType.MIGRATED),
        _change_item("mchg-2", _M_OK, ModelChangeType.ROUTING_CHANGED),
        {
            "request_id": decision_id_for(_M_OK),
            "decision_type": DECISION_TYPE_DECOMMISSION,
            "resource_kind": "model",
            "resource_id": _M_OK,
            "status": "decommissioned",
            "reason": _REASON,
            "created_at": _AT,
        },
    ]
    client, _table, _aud = approval_client(items)

    listed = client.get("/approval-requests/list")
    assert listed.status_code == 200, listed.text
    ids = [r["request_id"] for r in listed.json()["requests"]]
    assert ids == ["req-1"], f"non-queue rows reached the Approval Queue: {ids}"

    counts = client.get("/approval-requests/summary/counts")
    assert counts.status_code == 200, counts.text
    assert counts.json()["total"] == 1, (
        f"queue depth inflated by decision-log rows: {counts.json()}"
    )


def test_the_retirement_register_does_not_count_change_rows_as_retirements(
    wired_decommission,
):
    """THE DEFECT THE POSITIVE DISCRIMINATOR TEST PREVENTS. `record_from_item` used to be
    `if is_queue_row(item): return None`, which was sound while "not a queue row" and "a
    retirement" meant the same thing. A change row is not a queue row either, so the
    negation alone would parse every change-log entry AS A RETIREMENT."""
    svc, _table, _aud = wired_decommission(
        [
            _change_item("mchg-1", _M_A, ModelChangeType.MIGRATED),
            {
                "request_id": decision_id_for(_M_OK),
                "decision_type": DECISION_TYPE_DECOMMISSION,
                "resource_kind": "model",
                "resource_id": _M_OK,
                "status": "decommissioned",
                "reason": _REASON,
                "decided_at": _AT,
            },
            _change_item("mchg-2", _M_OK, ModelChangeType.ROUTING_CHANGED),
        ]
    )
    decisions = svc.scan_model_decisions()
    assert decisions.measured is True
    assert sorted(decisions.decommissions) == [_M_OK], (
        f"change rows were parsed as retirements: {sorted(decisions.decommissions)}"
    )
    register = svc.get_register(reconcile_audit=False)
    assert register.total == 1, f"the register counted change rows: total={register.total}"


def test_the_change_log_does_not_count_tombstones_or_approvals(wired):
    """The mirror property. The interesting rows are NOT last in the fixture."""
    svc, _table, _aud = wired(
        [
            _change_item("mchg-1", _M_A, ModelChangeType.MIGRATED),
            {
                "request_id": decision_id_for(_M_OK),
                "decision_type": DECISION_TYPE_DECOMMISSION,
                "resource_kind": "model",
                "resource_id": _M_OK,
                "status": "decommissioned",
                "reason": _REASON,
                "decided_at": _AT,
            },
            {
                "request_id": "req-9",
                "decision_type": DECISION_TYPE_APPROVE,
                "resource_kind": "model",
                "resource_id": _M_OK,
                "status": "approved",
                "created_at": _AT,
            },
            _change_item("mchg-2", _M_OK, ModelChangeType.ROUTING_CHANGED),
        ]
    )
    scan = svc.scan_changes()
    assert sorted(r.change_id for r in scan.records) == ["mchg-1", "mchg-2"]
    # And the SAME pass produced the approval set the successor leg needs.
    assert scan.approvals == {_M_OK: True}


def test_a_change_row_for_a_non_model_resource_kind_is_ignored(wired):
    svc, _table, _aud = wired(
        [
            dict(
                _change_item("mchg-1", _M_A, ModelChangeType.MIGRATED),
                resource_kind="harness",
            ),
            _change_item("mchg-2", _M_OK, ModelChangeType.MIGRATED),
        ]
    )
    assert [r.change_id for r in svc.scan_changes().records] == ["mchg-2"]


def test_a_stored_row_with_an_out_of_enum_change_type_is_skipped_and_counted(wired):
    """It must not be admitted (no renderer branches on it) and must not be invisible (it is
    a data defect). So: skipped, counted, and named in the note."""
    svc, _table, _aud = wired(
        [
            dict(_change_item("mchg-bad", _M_A, ModelChangeType.MIGRATED), change_type="wat"),
            _change_item("mchg-ok", _M_OK, ModelChangeType.MIGRATED),
        ]
    )
    scan = svc.scan_changes()
    assert [r.change_id for r in scan.records] == ["mchg-ok"]
    assert scan.skipped == 1
    log = svc.get_log(reconcile_audit=False)
    assert "outside the closed enum" in (log.note or "")


def test_record_from_item_refuses_rows_that_are_not_change_rows():
    assert record_from_item({"decision_type": DECISION_TYPE_APPROVE}) is None
    assert record_from_item({"decision_type": DECISION_TYPE_DECOMMISSION}) is None
    assert (
        record_from_item(
            dict(_change_item("m", _M_A, ModelChangeType.MIGRATED), resource_id="")
        )
        is None
    )
    good = record_from_item(_change_item("m", f"us.{_M_A}", ModelChangeType.MIGRATED))
    assert good is not None and good.model_id == _M_A


def test_a_stored_row_with_no_reason_names_the_defect_rather_than_rendering_blank():
    rec = record_from_item(dict(_change_item("m", _M_A, ModelChangeType.MIGRATED), reason=""))
    assert rec is not None
    assert "no reason recorded" in rec.reason


# ══════════════════════════════════════════════════════════════════════════════════════
# 9. The log's counts
# ══════════════════════════════════════════════════════════════════════════════════════


def test_an_unread_store_makes_every_count_null_not_zero(monkeypatch):
    monkeypatch.setattr(GovernModelChangeService, "table_name", staticmethod(lambda: ""))
    log = GovernModelChangeService(region="us-east-1").get_log()
    assert log.changes_measured is False
    assert log.live is False
    for field in (
        "total",
        "stored_total",
        "by_change_type",
        "with_successor",
        "successor_verified",
        "successor_failed",
        "successor_unknown",
        "justified",
        "reversible",
        "aws_decided",
        "with_before_state",
        "retrospective",
        "audit_backed",
    ):
        assert getattr(log, field) is None, f"{field} must be null for an unread store"
    assert "NOT a statement that no model has changed" in (log.note or "")
    assert "APPROVAL_REQUESTS_TABLE_NAME is unset" in (log.note or "")


def test_a_store_read_that_fails_is_unknown_not_empty(wired):
    svc, table, _aud = wired([])
    table.scan_error = ClientError({"Error": {"Code": "AccessDeniedException"}}, "Scan")
    log = svc.get_log()
    assert log.changes_measured is False
    assert log.total is None
    assert log.records == []


def test_a_measured_empty_store_says_zero_is_a_finding(wired):
    svc, _table, _aud = wired([])
    log = svc.get_log(reconcile_audit=False)
    assert log.changes_measured is True
    assert (log.total, log.stored_total) == (0, 0)
    assert "MEASURED finding" in (log.note or "")


def test_a_filtered_zero_is_about_the_filter_not_the_estate(wired):
    svc, _table, _aud = wired(
        [
            _change_item("mchg-1", _M_A, ModelChangeType.MIGRATED),
            _change_item("mchg-2", _M_OK, ModelChangeType.MIGRATED),
        ]
    )
    log = svc.get_log(model_id="amazon.titan-text-express-v1", reconcile_audit=False)
    assert log.total == 0
    assert log.stored_total == 2, "the unfiltered denominator must travel with the count"
    assert "about the filter, not about the estate" in (log.note or "")
    assert log.filtered_by_model_id == "amazon.titan-text-express-v1"


def test_the_model_filter_accepts_any_form_of_the_id(wired):
    svc, _table, _aud = wired(
        [
            _change_item("mchg-1", _M_A, ModelChangeType.MIGRATED),
            _change_item("mchg-2", _M_OK, ModelChangeType.MIGRATED),
        ]
    )
    for form in (_M_A, f"us.{_M_A}", f"arn:aws:bedrock:us-east-1::foundation-model/{_M_A}"):
        log = svc.get_log(model_id=form, reconcile_audit=False)
        assert [r.change_id for r in log.records] == ["mchg-1"], f"form {form} did not match"


def test_by_change_type_carries_every_key_even_at_zero(wired):
    svc, _table, _aud = wired([_change_item("mchg-1", _M_A, ModelChangeType.MIGRATED)])
    log = svc.get_log(reconcile_audit=False)
    assert log.by_change_type is not None
    assert set(log.by_change_type) == {t.value for t in ModelChangeType}, (
        "a missing key makes a consumer guess whether the type is absent or unmeasured"
    )
    assert log.by_change_type["migrated"] == 1
    assert log.by_change_type["aws_end_of_life"] == 0


def test_the_successor_counts_partition_the_successor_rows(wired):
    """Three verdicts over three rows, PLUS a row with no successor at all, so the
    denominator (`with_successor`) is exercised rather than equal to `total`."""

    def ver(verdict: SuccessorVerdict) -> Dict[str, Any]:
        return SuccessorVerification(
            successor_model_id=_M_OK, verdict=verdict, verified_at=_AT
        ).model_dump(mode="json")

    svc, _table, _aud = wired(
        [
            _change_item(
                "mchg-fail",
                _M_A,
                ModelChangeType.MIGRATED,
                successor_model_id=_M_LEGACY,
                successor_verification=ver(SuccessorVerdict.FAILED),
            ),
            _change_item("mchg-none", _M_A, ModelChangeType.THRESHOLD_CHANGED),
            _change_item(
                "mchg-unknown",
                _M_A,
                ModelChangeType.MIGRATED,
                successor_model_id=_M_OK,
                successor_verification=ver(SuccessorVerdict.UNKNOWN),
            ),
            _change_item(
                "mchg-ok",
                _M_A,
                ModelChangeType.MIGRATED,
                successor_model_id=_M_OK,
                successor_verification=ver(SuccessorVerdict.VERIFIED),
            ),
        ]
    )
    log = svc.get_log(reconcile_audit=False)
    assert log.total == 4
    assert log.with_successor == 3, "a row with no successor must not join the denominator"
    assert (log.successor_verified, log.successor_failed, log.successor_unknown) == (1, 1, 1)
    assert (
        log.successor_verified + log.successor_failed + log.successor_unknown
        == log.with_successor
    )
    assert "1 of 3" in (log.note or ""), "the defect count must carry its denominator"
    assert "sonnet-4-5" in (log.note or "")
    assert "unknown is not a pass" in (log.note or "")


def test_retrospective_snapshots_are_counted_separately(wired):
    """The retrospective row is NOT last in the fixture: a fixture whose interesting member
    is last survives mutation of a loop that stops early."""
    svc, _table, _aud = wired(
        [
            _change_item(
                "mchg-retro",
                _M_A,
                ModelChangeType.MIGRATED,
                occurred_at="2026-10-01T00:00:00+00:00",
                before=ModelStateSnapshot(captured_at=_AT, measured=True).model_dump(
                    mode="json"
                ),
            ),
            _change_item(
                "mchg-timely",
                _M_OK,
                ModelChangeType.MIGRATED,
                occurred_at=_AT,
                before=ModelStateSnapshot(
                    captured_at="2026-11-04T11:00:00+00:00", measured=True
                ).model_dump(mode="json"),
            ),
            _change_item("mchg-nostate", _M_OK, ModelChangeType.ROUTING_CHANGED),
        ]
    )
    log = svc.get_log(reconcile_audit=False)
    assert log.with_before_state == 2
    assert log.retrospective == 1
    assert "readings of the post-change world" in (log.note or "")
    assert "2 of 3" in (log.note or "")


def test_aws_decided_changes_are_counted_apart_from_ours(wired):
    svc, _table, _aud = wired(
        [
            _change_item("mchg-aws", _M_LEGACY, ModelChangeType.AWS_END_OF_LIFE),
            _change_item("mchg-ours", _M_A, ModelChangeType.MIGRATED),
            _change_item("mchg-ours-2", _M_OK, ModelChangeType.ROUTING_CHANGED),
        ]
    )
    log = svc.get_log(reconcile_audit=False)
    assert log.aws_decided == 1
    assert log.total == 3


def test_justified_and_reversible_count_only_the_rows_that_state_them(wired):
    svc, _table, _aud = wired(
        [
            _change_item(
                "mchg-full",
                _M_A,
                ModelChangeType.MIGRATED,
                justified_by_job="job-alpha",
                rollback_to=_M_A,
            ),
            _change_item("mchg-bare", _M_OK, ModelChangeType.MIGRATED),
        ]
    )
    log = svc.get_log(reconcile_audit=False)
    assert (log.justified, log.reversible, log.total) == (1, 1, 2)


def test_the_log_is_newest_first_with_a_total_order(wired):
    # THE FIXTURE ORDER IS LOAD-BEARING. Python's sort is stable, so with the two tied rows
    # already in descending id order a missing tie-break would produce the right answer by
    # accident and this gate could not fail. They are therefore supplied ASCENDING ("a"
    # before "b"), which only the explicit tie-break can reverse.
    svc, _table, _aud = wired(
        [
            _change_item("mchg-a", _M_A, ModelChangeType.MIGRATED, occurred_at=_AT),
            _change_item(
                "mchg-old",
                _M_A,
                ModelChangeType.MIGRATED,
                occurred_at="2026-01-01T00:00:00+00:00",
            ),
            _change_item("mchg-b", _M_A, ModelChangeType.MIGRATED, occurred_at=_AT),
        ]
    )
    ids = [r.change_id for r in svc.scan_changes().records]
    assert ids == ["mchg-b", "mchg-a", "mchg-old"], (
        "the order must be newest-first and TOTAL -- a tie on the instant must break on the "
        "change id, or a paged reader's view is non-deterministic"
    )


def test_a_truncated_scan_makes_every_count_a_floor(wired, monkeypatch):
    svc, table, _aud = wired([_change_item("mchg-1", _M_A, ModelChangeType.MIGRATED)])
    monkeypatch.setattr(cmod, "_SCAN_MAX_PAGES", 1)
    monkeypatch.setattr(
        table, "scan", lambda **kw: {"Items": list(table.items), "LastEvaluatedKey": {"k": 1}}
    )
    log = svc.get_log(reconcile_audit=False)
    assert log.scan_truncated is True
    assert "FLOOR" in (log.note or "")
    assert "GSI on decision_type" in (log.note or "")


def test_audit_reconciliation_requires_the_action_filter(wired):
    """THE `action` FILTER IS LOAD-BEARING, not defensive. CONFIG is a SHARED category:
    `sr26-evaluate` and every compliance `attestation-update` land there too, and an
    attestation's `decision_context` quotes caller-supplied text. The fixture carries a
    FOREIGN event whose evidence contains a real change id, so dropping the filter
    attributes audit backing to a change that has none -- a false clean bill of health."""

    class _Ev:
        def __init__(self, action, evidence):
            self.action, self.evidence = action, evidence

    aud = _FakeAudit()
    aud.extra = [_Ev("attestation-update", "change_id=mchg-1; framework_id=hkma-art")]
    svc, _table, _aud = wired([_change_item("mchg-1", _M_A, ModelChangeType.MIGRATED)], aud)

    log = svc.get_log()
    assert log.audit_events_measured is True
    assert log.audit_backed == 0, (
        "a foreign attestation event was credited as audit backing for a model change"
    )
    assert "have NO event in the audit log" in (log.note or "")


def test_a_real_model_change_event_is_credited(wired):
    class _Ev:
        def __init__(self, action, evidence):
            self.action, self.evidence = action, evidence

    aud = _FakeAudit()
    aud.extra = [_Ev(AUDIT_ACTION, f"change_id=mchg-1; model_id={_M_A}")]
    svc, _table, _aud = wired([_change_item("mchg-1", _M_A, ModelChangeType.MIGRATED)], aud)
    assert svc.get_log().audit_backed == 1


def test_a_decommission_event_credits_the_change_record_it_caused(wired):
    """A `decommissioned` change record does NOT append its own event -- it back-links to the
    retirement's. So the reconciliation must match on the retirement's `decision_id`, or
    every auto-written retirement change would read as un-audited."""

    class _Ev:
        def __init__(self, action, evidence):
            self.action, self.evidence = action, evidence

    did = decision_id_for(_M_A)
    aud = _FakeAudit()
    aud.extra = [_Ev(DECOMMISSION_AUDIT_ACTION, f"decision_id={did}; model_id={_M_A}")]
    svc, _table, _aud = wired(
        [
            _change_item(
                "mchg-dec",
                _M_A,
                ModelChangeType.DECOMMISSIONED,
                approval_decision_id=did,
            )
        ],
        aud,
    )
    log = svc.get_log()
    assert log.audit_backed == 1
    assert "have NO event in the audit log" not in (log.note or "")


def test_a_blank_approval_decision_id_is_not_credited_by_an_empty_evidence_match(wired):
    """A row with no `approval_decision_id` must not be credited because `"" in set()` logic
    went wrong. Pinned because the empty string is the classic accidental match."""

    class _Ev:
        def __init__(self, action, evidence):
            self.action, self.evidence = action, evidence

    aud = _FakeAudit()
    aud.extra = [_Ev(DECOMMISSION_AUDIT_ACTION, "decision_id=; model_id=x")]
    svc, _table, _aud = wired([_change_item("mchg-1", _M_A, ModelChangeType.MIGRATED)], aud)
    assert svc.get_log().audit_backed == 0


def test_an_unread_audit_log_leaves_coverage_unknown_not_zero(wired):
    aud = _FakeAudit()
    aud.query_error = ClientError({"Error": {"Code": "AccessDeniedException"}}, "Query")
    svc, _table, _aud = wired([_change_item("mchg-1", _M_A, ModelChangeType.MIGRATED)], aud)
    log = svc.get_log()
    assert log.audit_events_measured is False
    assert log.audit_backed is None, "null, not 0"
    assert "unknown rather than zero" in (log.note or "")


def test_the_log_publishes_the_aws_lifecycle_rule_and_the_single_table_claim(wired):
    svc, _table, _aud = wired([])
    note = svc.get_log(reconcile_audit=False).note or ""
    assert "NEVER copied onto a change record" in note
    assert "ONE control-plane table" in note, (
        "these routes mount under a MULTI_REGION prefix, so a reader would otherwise believe "
        "the counts were a per-region fan-out"
    )
    assert svc.get_log(reconcile_audit=False).audit_action == AUDIT_ACTION


# ══════════════════════════════════════════════════════════════════════════════════════
# 10. The ops change log: a closed enum, and the merged timeline
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_ops_change_type_enum_is_closed_and_model_is_read_only():
    assert {t.value for t in OpsChangeType} == {
        "deployment",
        "config",
        "infrastructure",
        "policy",
        "model",
    }
    assert OpsChangeType.MODEL not in OPS_CHANGE_TYPES_WRITABLE_HERE
    assert OPS_CHANGE_TYPES_WRITABLE_HERE == {
        OpsChangeType.DEPLOYMENT,
        OpsChangeType.CONFIG,
        OpsChangeType.INFRASTRUCTURE,
        OpsChangeType.POLICY,
    }


def test_a_model_change_cannot_be_written_through_the_ops_payload():
    """A model change carries before/after state and a three-leg successor verification that
    this payload cannot express. Accepting it here would create a second, unverified way to
    claim a model changed -- the exact shape of the deleted fabrication."""
    with pytest.raises(ValidationError) as exc:
        ChangeRecordCreate(title="t", change_type="model", requested_by="me")
    assert "POST /govern/models/change" in str(exc.value)

    # The other arm: the four platform types still work.
    for t in OPS_CHANGE_TYPES_WRITABLE_HERE:
        ok = ChangeRecordCreate(title="t", change_type=t.value, requested_by="me")
        assert ok.change_type == t


def test_an_unknown_ops_change_type_is_now_refused():
    """It was accepted for the life of that module: `change_type` was an unvalidated `str`
    whose four legal values lived only in a Field description."""
    for bad in ("deploymnet", "", "DEPLOYMENT ", "anything"):
        with pytest.raises(ValidationError):
            ChangeRecordCreate(title="t", change_type=bad, requested_by="me")


def test_the_ops_read_model_still_parses_an_out_of_set_stored_row():
    """READ-TOLERANT ON PURPOSE. `_store_rows` parses every stored row in a bare list
    comprehension, so a strict read model would let ONE hand-written row 500 the whole
    timeline. One bad row taking down the change log is a worse failure than one odd value
    on it."""
    rec = ChangeRecord(
        title="legacy row", change_type="something_nobody_wrote_a_branch_for", requested_by="x"
    )
    assert rec.change_type == "something_nobody_wrote_a_branch_for"
    # And a round trip through the stored JSON shape survives.
    assert ChangeRecord.model_validate(rec.model_dump(mode="json")).change_type == (
        "something_nobody_wrote_a_branch_for"
    )


def test_a_created_ops_change_serialises_its_type_as_a_plain_string():
    """The enum must not leak into the stored blob as `OpsChangeType.DEPLOYMENT`, which no
    reader would match."""
    req = ChangeRecordCreate(title="t", change_type="deployment", requested_by="me")
    rec = ChangeRecord(**req.model_dump())
    assert rec.model_dump(mode="json")["change_type"] == "deployment"
    assert type(rec.change_type) is str


def test_the_projection_never_puts_a_model_change_in_the_approval_queue():
    """`GET /operations/changes/pending` renders PENDING rows as an approval queue, so a
    projected model change arriving there would be a fabricated approval request."""
    rec = ModelChangeRecord(
        change_id="mchg-1",
        model_id=_M_A,
        change_type=ModelChangeType.MIGRATED,
        actor="alice@example.com",
        reason=_REASON,
        occurred_at=_AT,
        recorded_at=_AT,
        successor_model_id=_M_OK,
    )
    [row] = project_to_ops_changes([rec])
    assert row.status == ChangeStatus.DEPLOYED
    assert row.status != ChangeStatus.PENDING
    assert row.change_type == OpsChangeType.MODEL.value
    assert row.id == "mchg-1"
    assert row.requested_by == "alice@example.com"
    assert row.requested_at.isoformat().startswith("2026-11-04T12:00:00")
    assert "GET /govern/models/changes" in row.notes


def test_the_projection_escalates_only_an_unfit_successor():
    """BOTH ARMS. A constant risk level would pass a one-sided assertion."""

    def rec(verdict: Optional[SuccessorVerdict]) -> ModelChangeRecord:
        return ModelChangeRecord(
            change_id="c",
            model_id=_M_A,
            change_type=ModelChangeType.MIGRATED,
            actor="a",
            reason=_REASON,
            occurred_at=_AT,
            successor_model_id=_M_OK,
            successor_verification=(
                None
                if verdict is None
                else SuccessorVerification(successor_model_id=_M_OK, verdict=verdict)
            ),
        )

    assert project_to_ops_changes([rec(SuccessorVerdict.FAILED)])[0].risk_level == "high"
    assert project_to_ops_changes([rec(SuccessorVerdict.VERIFIED)])[0].risk_level == "medium"
    assert project_to_ops_changes([rec(SuccessorVerdict.UNKNOWN)])[0].risk_level == "medium"
    assert project_to_ops_changes([rec(None)])[0].risk_level == "medium"
    assert "not-verified" in project_to_ops_changes([rec(None)])[0].description


def test_a_malformed_stored_timestamp_keeps_the_row_on_the_timeline():
    """Dropping it would UNDERCOUNT changes, which on a change log is the flattering
    direction. The epoch sorts it to the bottom, visibly, rather than inventing a plausible
    instant."""
    rec = ModelChangeRecord(
        change_id="c",
        model_id=_M_A,
        change_type=ModelChangeType.MIGRATED,
        actor="a",
        reason=_REASON,
        occurred_at="not-a-timestamp",
    )
    [row] = project_to_ops_changes([rec])
    assert row.requested_at.year == 1970


# ---- the merge, through the real operations service ----


@pytest.fixture
def ops_service(monkeypatch):
    """A `GovernOperationsService` whose own store is empty-but-answering, and whose model
    change store is the in-memory table."""
    from services.govern_operations_service import GovernOperationsService

    def _wire(change_items: List[Dict[str, Any]]):
        from core.ttl_cache import invalidate_prefix

        table = _FakeTable(change_items)
        monkeypatch.setattr(
            GovernModelChangeService,
            "table_name",
            staticmethod(lambda: "fsi-control-plane-approval-requests"),
        )
        monkeypatch.setattr(
            GovernModelChangeService, "table_region", staticmethod(lambda: "us-east-2")
        )
        monkeypatch.setattr(GovernModelChangeService, "_table", lambda _self: table)
        monkeypatch.setattr(
            GovernModelChangeService, "_audit_service", staticmethod(lambda: _FakeAudit())
        )

        svc = GovernOperationsService(table_name="", region="us-east-2")
        # An unconfigured ops table serves the in-memory list, which is empty: the platform
        # half of the timeline is deliberately empty so the merged rows are unambiguous.
        invalidate_prefix("ops:")
        return svc, table

    return _wire


def test_model_changes_are_merged_onto_the_platform_timeline(ops_service):
    svc, _table = ops_service(
        [
            _change_item("mchg-1", _M_A, ModelChangeType.MIGRATED),
            _change_item("mchg-2", _M_OK, ModelChangeType.AWS_END_OF_LIFE),
        ]
    )
    merged = svc._fetch_changes(days=3650, limit=50, page=1, include_model_changes=True)
    ids = {c.id for c in merged.changes}
    assert ids == {"mchg-1", "mchg-2"}, f"model changes did not reach the timeline: {ids}"
    assert all(c.change_type == "model" for c in merged.changes)
    assert "2 of these change records are MODEL changes" in (merged.note or "")
    assert "EXCLUDED from change_count_30d and cfr_pct" in (merged.note or "")

    # THE OTHER ARM, which is what the metrics path uses.
    unmerged = svc._fetch_changes(days=3650, limit=50, page=1, include_model_changes=False)
    assert unmerged.changes == []
    assert "MODEL changes" not in (unmerged.note or "")


def test_an_unread_model_change_store_is_disclosed_on_the_timeline(ops_service, monkeypatch):
    svc, table = ops_service([])
    table.scan_error = ClientError({"Error": {"Code": "AccessDeniedException"}}, "Scan")
    merged = svc._fetch_changes(days=3650, limit=50, page=1, include_model_changes=True)
    assert "could NOT be read" in (merged.note or "")
    assert "not an absence of model changes" in (merged.note or "").lower()


def test_an_unconfigured_model_change_store_adds_no_caveat(ops_service, monkeypatch):
    """THE OTHER ARM, and it is the one an existing gate caught me getting wrong.

    `tests/test_govern_operations_store_provenance.py::test_rows_returned_carry_no_caveat`
    asserts that a complete read has nothing to caveat. An UNCONFIGURED decision store means
    no model change can be RECORDED at all, so there is nothing to be missing from this
    timeline and a caveat saying rows might be hidden would be unfalsifiable -- the same
    reasoning the operations service's own `truncated` flag is built on. The configuration
    fact belongs on `GET /govern/models/changes`, where someone looking for model changes
    will read it, and that is asserted separately.

    CROSSES THE BRANCH against the test below it: a read FAILURE still caveats.
    """
    svc, _table = ops_service([])
    monkeypatch.setattr(GovernModelChangeService, "table_name", staticmethod(lambda: ""))
    merged = svc._fetch_changes(days=3650, limit=50, page=1, include_model_changes=True)
    assert "could NOT be read" not in (merged.note or ""), (
        "an unconfigured store cannot be hiding rows, so the caveat is unfalsifiable"
    )
    assert merged.changes == []
    # And the fact IS published where it matters.
    log = GovernModelChangeService(region="us-east-2").get_log()
    assert "APPROVAL_REQUESTS_TABLE_NAME is unset" in (log.note or "")


def test_a_broken_model_change_store_does_not_take_down_the_platform_timeline(ops_service):
    svc, table = ops_service([])
    table.scan_error = RuntimeError("boom")
    merged = svc._fetch_changes(days=3650, limit=50, page=1, include_model_changes=True)
    assert merged is not None
    assert "could NOT be read" in (merged.note or "")


def test_model_changes_do_not_move_the_change_failure_rate(ops_service, monkeypatch):
    """THE HONESTY GATE ON THE MERGE. A projected row is written with status=DEPLOYED and no
    route can ever move it to ROLLED_BACK (PATCH /operations/changes/{id} resolves ids out of
    the ops table's CHANGE partition, which the projection never writes to). So every
    projected row would join `cfr_pct`'s DENOMINATOR while being structurally incapable of
    joining its NUMERATOR -- diluting a published failure rate in the flattering direction.

    Measured BOTH WAYS over the same service: the summary must be byte-identical whether or
    not the model change store holds rows.
    """
    from core.ttl_cache import invalidate_prefix

    svc, table = ops_service([])
    monkeypatch.setattr(svc, "_fetch_fleet_status", lambda: _fleet_stub())
    monkeypatch.setattr(svc, "get_active_alerts", lambda: _alerts_stub())
    monkeypatch.setattr(svc, "_fetch_slas", lambda: _slas_stub())

    # Seed ONE platform change that IS rolled back, so cfr_pct is a non-trivial number the
    # dilution would visibly move. A fixture whose cfr is None could not show the effect.
    from models.govern_operations import ChangeRecord as OpsChangeRecord

    svc._mem_changes.append(
        OpsChangeRecord(
            title="rolled back deploy",
            change_type="deployment",
            status=ChangeStatus.ROLLED_BACK,
            requested_by="x",
        )
    )
    svc._mem_changes.append(
        OpsChangeRecord(
            title="good deploy",
            change_type="deployment",
            status=ChangeStatus.DEPLOYED,
            requested_by="x",
        )
    )

    invalidate_prefix("ops:")
    baseline = svc._compute_metrics_summary().summary
    assert baseline.cfr_pct == 50.0, (
        f"the fixture must produce a non-trivial cfr for the dilution to be visible, got "
        f"{baseline.cfr_pct}"
    )
    assert baseline.change_count_30d == 2

    table.items = [
        _change_item("mchg-1", _M_A, ModelChangeType.MIGRATED),
        _change_item("mchg-2", _M_OK, ModelChangeType.MIGRATED),
        _change_item("mchg-3", _M_OK, ModelChangeType.ROUTING_CHANGED),
    ]
    invalidate_prefix("ops:")
    after = svc._compute_metrics_summary().summary

    assert after.cfr_pct == baseline.cfr_pct, (
        f"three model changes moved the published change-failure rate from "
        f"{baseline.cfr_pct} to {after.cfr_pct}. A projected row can never be ROLLED_BACK, "
        "so it must not join the denominator."
    )
    assert after.change_count_30d == baseline.change_count_30d


def test_pending_changes_never_include_a_projected_model_change(ops_service):
    svc, _table = ops_service([_change_item("mchg-1", _M_A, ModelChangeType.MIGRATED)])
    pending = svc.get_pending_changes()
    assert [c.id for c in pending.changes] == []


def _fleet_stub():
    from models.govern_operations import FleetStatusResponse, FleetStatusSummary

    return FleetStatusResponse(
        summary=FleetStatusSummary(), agents=[], live=True, source="test"
    )


def _alerts_stub():
    from models.govern_operations import ActiveAlertsResponse

    return ActiveAlertsResponse(alerts=[], total=0, live=True, source="test")


def _slas_stub():
    from models.govern_operations import SLAListResponse

    return SLAListResponse(slas=[], total=0, live=True, source="test")


# ══════════════════════════════════════════════════════════════════════════════════════
# 11. The routes: plan -> confirm -> apply, and RBAC
# ══════════════════════════════════════════════════════════════════════════════════════


@pytest.fixture
def change_client(monkeypatch):
    def _wire(items=None, role=None, spine: Optional[ModelOnboardingResponse] = None):
        from api.routes import govern_models as routes
        from core import rbac
        from core.rbac import Role

        table = _FakeTable(items)
        aud = _FakeAudit()
        # `role if role is not None else ...`, NOT `role or ...`. `Role` is an IntEnum with
        # `VIEWER = 0`, so the `or` form silently promotes a VIEWER to OPERATOR and the RBAC
        # gate below becomes unfailable. Caught by that gate going green when it should have
        # been red -- the same `or 0` defect this repo has already measured at 165 backend
        # and 812 frontend sites, here in a test fixture where it would have disabled a
        # security assertion.
        resolved = role if role is not None else Role.OPERATOR
        monkeypatch.setattr(rbac, "_extract_role", lambda _request: resolved)
        monkeypatch.setattr(
            GovernModelChangeService,
            "table_name",
            staticmethod(lambda: "fsi-control-plane-approval-requests"),
        )
        monkeypatch.setattr(
            GovernModelChangeService, "table_region", staticmethod(lambda: "us-east-2")
        )
        monkeypatch.setattr(GovernModelChangeService, "_table", lambda _self: table)
        monkeypatch.setattr(
            GovernModelChangeService, "_audit_service", staticmethod(lambda: aud)
        )
        monkeypatch.setattr(routes, "_spine_or_none", lambda: spine)
        monkeypatch.setattr(routes, "_primary_region", lambda: "us-east-1")
        app = FastAPI()
        app.include_router(routes.router)
        return TestClient(app), table, aud

    return _wire


def test_apply_without_confirm_is_a_400_naming_the_change_id(change_client):
    client, table, _aud = change_client([], spine=_spine())
    resp = client.post(
        "/govern/models/change?apply=true",
        json={"model_id": _M_A, "change_type": "migrated", "reason": _REASON},
    )
    assert resp.status_code == 400, resp.text
    detail = resp.json()["detail"]
    expected = change_id_for(_M_A, ModelChangeType.MIGRATED, reason=_REASON)
    assert expected in detail, (
        "the 400 must name the deterministic change id so the caller knows what it is "
        "confirming"
    )
    assert "confirm=true" in detail
    assert table.puts == [], "a refused call must write nothing"
    assert table.items == [], "and must not even read-then-write"


def test_the_default_arm_is_a_dry_run(change_client):
    client, table, aud = change_client([], spine=_spine())
    resp = client.post(
        "/govern/models/change",
        json={"model_id": _M_A, "change_type": "migrated", "reason": _REASON},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["dry_run"] is True
    assert body["applied"] is False
    assert body["plan"]["item"] is not None, "the dry run must show the bytes"
    assert body["plan"]["writes"] == 1
    assert "DRY RUN: nothing was written" in body["note"]
    assert table.puts == []
    assert aud.events == []


def test_a_confirmed_apply_writes_and_reports_the_record(change_client):
    client, table, aud = change_client(
        [_approval_row(_M_OK)], spine=_spine([_row(_M_A), _row(_M_OK)])
    )
    resp = client.post(
        "/govern/models/change?apply=true&confirm=true",
        json={
            "model_id": f"us.{_M_A}",
            "change_type": "migrated",
            "reason": _REASON,
            "successor_model_id": _M_OK,
            "rollback_to": _M_A,
            "justified_by_job": "job-alpha",
        },
        headers={"x-user-email": "alice@example.com"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["applied"] is True
    assert body["dry_run"] is False
    assert len(table.puts) == 1
    rec = body["record"]
    assert rec["model_id"] == _M_A, "the stored key must be canonical"
    assert rec["actor"] == "alice@example.com"
    assert rec["decided_by"] == "governance"
    assert rec["has_successor"] is True
    assert rec["has_rollback_target"] is True
    assert rec["is_justified"] is True
    assert rec["successor_verified"] is True
    assert rec["before"] is not None
    assert rec["after"] is None, "a manual change must not compose an after state"
    assert len(aud.events) == 1


@pytest.mark.parametrize("change_type", ["approved", "decommissioned"])
def test_the_route_refuses_an_auto_written_type_naming_the_right_endpoint(
    change_client, change_type
):
    client, table, _aud = change_client([], spine=_spine())
    resp = client.post(
        f"/govern/models/change?apply=true&confirm=true",
        json={"model_id": _M_A, "change_type": change_type, "reason": _REASON},
    )
    assert resp.status_code == 400, resp.text
    detail = resp.json()["detail"]
    assert "never by hand" in detail
    if change_type == "decommissioned":
        assert "POST /govern/models/decommission" in detail
    else:
        assert "approval queue" in detail
    assert table.puts == []


def test_the_change_log_route_serves_the_log_and_its_filters(change_client):
    client, _table, _aud = change_client(
        [
            _change_item("mchg-1", _M_A, ModelChangeType.MIGRATED),
            _change_item("mchg-2", _M_OK, ModelChangeType.AWS_END_OF_LIFE),
        ],
        spine=_spine(),
    )
    whole = client.get("/govern/models/changes")
    assert whole.status_code == 200, whole.text
    assert whole.json()["total"] == 2
    assert whole.json()["aws_decided"] == 1

    filtered = client.get(f"/govern/models/changes?change_type=aws_end_of_life")
    assert filtered.status_code == 200
    assert [r["change_id"] for r in filtered.json()["records"]] == ["mchg-2"]
    assert filtered.json()["stored_total"] == 2

    by_model = client.get(f"/govern/models/changes?model_id=us.{_M_A}")
    assert [r["change_id"] for r in by_model.json()["records"]] == ["mchg-1"]

    bad = client.get("/govern/models/changes?change_type=not_a_type")
    assert bad.status_code == 422, "the query enum must be closed too"


def test_the_write_route_needs_operator_and_the_read_route_needs_viewer(change_client):
    from core.rbac import Role

    viewer, table, _aud = change_client([], role=Role.VIEWER, spine=_spine())
    denied = viewer.post(
        "/govern/models/change",
        json={"model_id": _M_A, "change_type": "migrated", "reason": _REASON},
    )
    assert denied.status_code == 403, (
        "a VIEWER must not be able to record a change, not even a dry run"
    )
    assert viewer.get("/govern/models/changes").status_code == 200

    operator, _t, _a = change_client([], role=Role.OPERATOR, spine=_spine())
    assert (
        operator.post(
            "/govern/models/change",
            json={"model_id": _M_A, "change_type": "migrated", "reason": _REASON},
        ).status_code
        == 200
    )
