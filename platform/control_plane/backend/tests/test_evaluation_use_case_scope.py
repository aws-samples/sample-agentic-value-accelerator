"""Evaluation run -> registered use case (uc-) scope link.

This closes the join that `models/govern_use_case_gates.py` names as the blocker for
REQ-13/14/15/16 - the WHOLE `Evaluated` stage gate - and for the "Evaluations with
thresholds" and "Repeated runs" control-posture items. Before it, an `EvalRun` was keyed
on `deploymentId` and carried no use-case field at all.

What is pinned here, and the way each half could LIE:

  1. BOUNDARY VALIDATION. A malformed reference must be REFUSED, not quietly nulled.
     Those are opposite facts downstream: None reads as "this run was never attributed to
     an initiative", while a typo'd id means "it WAS attributed and we lost track of
     where". Collapsing the second into the first is unrecoverable and invisible.

  2. SPARSE PROMOTION. The attribute is OMITTED - never None, never "" - when unset.
     `_to_ddb` passes None straight through, so boto3 serialises a DynamoDB NULL, and once
     a GSI is keyed on this attribute a NULL or empty-string key makes DynamoDB reject the
     ENTIRE PutItem with ValidationException. An empty string would also be a fabricated
     join key.

  3. THE PROJECTION. `_RUN_SUMMARY_PROJ` is an ALLOW-LIST. An attribute missing from it is
     missing from every returned item, indistinguishably from one the item never carried -
     so the field would be written correctly, validated correctly, and silently dropped on
     the one read path the list pages and the scope filter both use. This is the repo's
     recorded field-drop failure mode and it gets its own test.

  4. THE TRI-STATE. A read that FAILED must never present as a read that found nothing.
     The old `_scan_prefix` swallowed `ClientError` and fell through to an empty list, so
     "this use case has never been evaluated" - a governance finding - would have been
     manufactured out of an expired credential.

  5. THE ABSENT CASE MUST NEVER MATCH. An unattributed run has no attribute at all, so a
     falsy-tolerant predicate would hand every unattributed run in the table to whichever
     use case was asked about first. That is worse than the zero it replaces because it is
     unfalsifiable from the response.

  6. NULL IS NOT ZERO, in the evidence derivation. A `judge-unavailable` evaluator has no
     score; averaging it in as 0.0 is a failed read wearing a measured zero's clothes, in
     the alarming direction, and it force-fails a hard gate.

Faked by hand, following tests/test_business_case_scope_link.py - this repo uses neither
moto nor responses, and nothing here talks to AWS. The session-wide `_block_real_dynamodb`
guard in conftest.py hooks the HTTP transport, so replacing `aws_clients.resource` keeps
this hermetic by construction.
"""

from __future__ import annotations

import copy
from decimal import Decimal
from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError
from pydantic import ValidationError

import services.evaluation_service as es
from models.evaluations import EvalRun, RunCreateRequest

UC_A = "uc-a1b2c3d4e5"
UC_B = "uc-0f1e2d3c4b"


# ---------------------------------------------------------------------------
# A fake DynamoDB Table that HONOURS ProjectionExpression.
#
# Honouring the projection is the whole point rather than a convenience: a fake that
# returned every attribute regardless would make test 3 above unfailable, and the
# projection defect is precisely the one that cannot be seen by reading the model.
# ---------------------------------------------------------------------------
class FakeTable:
    def __init__(self, items: Optional[Dict[str, dict]] = None):
        self.items: Dict[str, dict] = items or {}
        self.scan_error: Optional[Exception] = None
        self.scans = 0

    def load(self) -> None:
        return None

    def put_item(self, Item: dict) -> None:  # noqa: N803 - boto3 kwarg casing
        self.items[str(Item["pk"])] = copy.deepcopy(Item)

    def get_item(self, Key: dict) -> dict:  # noqa: N803
        item = self.items.get(str(Key["pk"]))
        return {"Item": copy.deepcopy(item)} if item is not None else {}

    def delete_item(self, Key: dict) -> None:  # noqa: N803
        self.items.pop(str(Key["pk"]), None)

    def scan(self, **kwargs: Any) -> dict:
        self.scans += 1
        if self.scan_error is not None:
            raise self.scan_error
        rows = [copy.deepcopy(v) for v in self.items.values()]
        proj = kwargs.get("ProjectionExpression")
        if proj:
            names = kwargs.get("ExpressionAttributeNames") or {}
            keep = set()
            for raw in proj.split(","):
                token = raw.strip()
                keep.add(names.get(token, token))
            rows = [{k: v for k, v in row.items() if k in keep} for row in rows]
        return {"Items": rows}


def make_store(monkeypatch, table: Optional[FakeTable] = None, *, ddb: bool = True):
    """An EvaluationStore wired to `table`, or forced into its memory fallback."""
    table = table if table is not None else FakeTable()

    class _Resource:
        def Table(self, _name):  # noqa: N802 - boto3 API casing
            if not ddb:
                raise RuntimeError("table unavailable")
            return table

    monkeypatch.setattr(es.aws_clients, "resource", lambda *a, **k: _Resource())
    store = es.EvaluationStore(region="us-east-2", table_name="fake-evaluations")
    store._scan_ttl = 0  # every scan in a test must be a fresh read
    return store, table


def run_record(
    run_id: str,
    *,
    scope: Optional[str] = None,
    status: str = "completed",
    started: str = "2026-11-01T00:00:00Z",
    overall: Any = 98.0,
    results: Optional[List[dict]] = None,
    cases: Optional[List[dict]] = None,
    **extra: Any,
) -> dict:
    record = {
        "id": run_id,
        "deploymentId": "dep-1",
        "appName": "KYC Agent",
        "suiteName": "KYC suite",
        "startedAt": started,
        "status": status,
        "overallScore": overall,
        "verdict": "autonomy-eligible",
        "results": results if results is not None else [],
        "cases": cases if cases is not None else [],
        **extra,
    }
    if scope is not None:
        record["scope_use_case_id"] = scope
    return record


# ===========================================================================
# 1. BOUNDARY VALIDATION
# ===========================================================================


@pytest.mark.parametrize(
    "raw,expected",
    [
        (UC_A, UC_A),
        ("  " + UC_A + "  ", UC_A),
        ("UC-A1B2C3D4E5", UC_A),
        ("Uc-A1B2C3D4e5", UC_A),
    ],
)
def test_valid_anchor_is_normalised_on_both_models(raw, expected):
    """Stripped and lowercased, so the `pk = USECASE#<id>` lookup stays an exact match."""
    assert RunCreateRequest(deployment_id="d", scope_use_case_id=raw).scope_use_case_id == expected
    built = EvalRun(
        id="r1", startedAt="2026-11-01T00:00:00Z", status="completed",
        deploymentId="d", appName="a", suiteName="s", scope_use_case_id=raw,
    )
    assert built.scope_use_case_id == expected


@pytest.mark.parametrize(
    "bad",
    [
        "uc-A1B2C3D4E",       # 9 chars - one short
        "uc-a1b2c3d4e5f",     # 11 chars - one long
        "uc-g1b2c3d4e5",      # 'g' is not hex
        "uc_a1b2c3d4e5",      # underscore, not hyphen
        "a1b2c3d4e5",         # no prefix
        "usecase-a1b2c3d4e5",  # wrong prefix
        "kyc_banking",        # a Foundry SLUG, a different namespace entirely
        123,
        {"id": UC_A},
    ],
)
def test_malformed_anchor_is_refused_not_nulled(bad):
    """A 422, never a silent None.

    THE DIRECTION MATTERS. Nulling a typo reads downstream as "this run was never
    attributed", which hides the broken reference permanently and gives the caller no way
    to tell their attribution was discarded.
    """
    with pytest.raises(ValidationError):
        RunCreateRequest(deployment_id="d", scope_use_case_id=bad)
    with pytest.raises(ValidationError):
        EvalRun(
            id="r1", startedAt="2026-11-01T00:00:00Z", status="completed",
            deploymentId="d", appName="a", suiteName="s", scope_use_case_id=bad,
        )


@pytest.mark.parametrize("blank", [None, "", "   "])
def test_blank_anchor_is_no_attribution_and_is_omitted_from_the_dump(blank):
    """Blank means "not attributed", which is a fact rather than an error."""
    req = RunCreateRequest(deployment_id="d", scope_use_case_id=blank)
    assert req.scope_use_case_id is None
    assert "scope_use_case_id" not in req.model_dump(exclude_none=True)


def test_the_field_is_optional_so_a_run_stored_before_it_existed_still_deserialises():
    """Every run in the table predates this field; none of them may fail to load."""
    legacy = EvalRun(
        id="r-legacy", startedAt="2026-10-01T00:00:00Z", status="completed",
        deploymentId="d", appName="a", suiteName="s",
    )
    assert legacy.scope_use_case_id is None


# ===========================================================================
# 2. SPARSE PROMOTION
# ===========================================================================


@pytest.mark.parametrize("unset", [None, ""])
def test_scope_attrs_contributes_nothing_when_unset(unset):
    assert es._scope_attrs(unset) == {}


def test_scope_attrs_promotes_a_real_anchor():
    assert es._scope_attrs(UC_A) == {"scope_use_case_id": UC_A}


def test_save_run_omits_the_attribute_entirely_for_an_unattributed_run(monkeypatch):
    """ABSENT, not NULL and not "". Both of the two independent reasons apply.

    Asserted as `not in` rather than `is None`, because `is None` passes for a stored
    DynamoDB NULL - the exact shape this must prevent.
    """
    store, table = make_store(monkeypatch)
    store.save_run(run_record("r1"))
    item = table.items["RUN#r1"]
    assert "scope_use_case_id" not in item


def test_save_run_does_not_write_a_null_even_when_the_dict_carries_one(monkeypatch):
    """The run dict is built by several writers; one of them may carry an explicit None.

    `save_run` strips it rather than trusting every call site, which is what keeps the
    four `save_run({**run, ...})` calls in the runner's `_execute` correct.
    """
    store, table = make_store(monkeypatch)
    store.save_run(run_record("r1", scope=None, **{"scope_use_case_id": None}))
    assert "scope_use_case_id" not in table.items["RUN#r1"]


def test_save_run_promotes_and_preserves_a_real_anchor_across_rewrites(monkeypatch):
    """Progress steps re-put the whole record; none of them may lose the attribution."""
    store, table = make_store(monkeypatch)
    run = run_record("r1", scope=UC_A, status="running")
    store.save_run(run)
    assert table.items["RUN#r1"]["scope_use_case_id"] == UC_A
    store.save_run({**run, "status": "completed", "progressNote": None})
    assert table.items["RUN#r1"]["scope_use_case_id"] == UC_A
    assert table.items["RUN#r1"]["status"] == "completed"


# ===========================================================================
# 3. THE PROJECTION - the field-drop gate
# ===========================================================================


def test_the_run_summary_projection_names_the_scope_attribute():
    """A cardinality-free but mutation-sensitive pin on the allow-list itself.

    Counted rather than asserted once: the token must appear in the projection exactly
    once, so a careless duplicate (which DynamoDB rejects) is caught too.
    """
    assert es.EvaluationStore._RUN_SUMMARY_PROJ.split(",").count("scope_use_case_id") == 1


def test_all_runs_actually_returns_the_scope_attribute(monkeypatch):
    """THE DEFECT THIS PINS: the projection silently deleting the join key.

    Goes RED if `scope_use_case_id` is dropped from `_RUN_SUMMARY_PROJ`, because the fake
    table honours ProjectionExpression exactly as DynamoDB does. Without this, the whole
    feature would be invisible on the one read path that matters while every other test
    here still passed.
    """
    store, table = make_store(monkeypatch)
    store.save_run(run_record("r1", scope=UC_A))
    store.save_run(run_record("r2"))
    rows = {r["id"]: r for r in store.all_runs()}
    assert rows["r1"].get("scope_use_case_id") == UC_A
    # And the unattributed one still carries no key - the projection must not invent one.
    assert "scope_use_case_id" not in rows["r2"]


# ===========================================================================
# 3b. THE OTHER PROJECTION - the one the two tests above do NOT cover
#
# THERE ARE TWO PROJECTIONS NAMED ALMOST THE SAME THING AND THEY ARE IN DIFFERENT
# LAYERS. Section 3 pins the DynamoDB `ProjectionExpression`
# (`EvaluationStore._RUN_SUMMARY_PROJ`), and it does so correctly - `all_runs()`
# carries the anchor all the way out of the store. The route then threw it away:
#
#     # api/routes/evaluations.py
#     RunSummary(**{k: run.get(k) for k in RunSummary.model_fields if k in run})
#
# A PYDANTIC FIELD WHITELIST, so a key that is not a `RunSummary` field is dropped
# silently and with no error. `scope_use_case_id` was declared on `EvalRun` only, so
# `GET /evaluations/apps` and `/apps/{deployment_id}` - which answer through
# `EvaluatedApp.lastRun` and `.history`, both typed `RunSummary` - published an app's
# ENTIRE evaluation history with no attribution on it, while `GET /runs/{run_id}`
# (typed `EvalRun`) carried it correctly. Two endpoints over one stored record
# disagreeing about whether the record is attributed at all.
#
# WHY SECTION 3 DID NOT CATCH IT, which is the reusable part. Its docstring says the
# feature "would be invisible on the one read path that matters" - and it is testing
# the STORE's read path. The field was validated, populated, written, projected out of
# DynamoDB, and then discarded one layer later. A near-miss gate that reads as if it
# covers a thing is worse than no gate, because its name is reassuring: anyone
# grepping `scope.*projection` in this file finds a green test and stops. The two
# sections sit adjacent for exactly that reason.
# ===========================================================================


def test_the_scope_field_is_on_the_BASE_model_so_the_route_whitelist_keeps_it():
    """THE DEFECT, stated as the one-line property that fixes it.

    The route's allow-list IS `RunSummary.model_fields`, so membership of the base model
    is not a style question - it is the whole behaviour. Asserted on the base class
    explicitly rather than on `EvalRun`, which would pass either way by inheritance and
    would therefore have been green throughout the defect.
    """
    from models.evaluations import RunSummary

    assert "scope_use_case_id" in RunSummary.model_fields, (
        "the route projects a stored run through RunSummary.model_fields, so a field "
        "missing from the BASE model is silently stripped from /evaluations/apps"
    )


def test_the_route_projection_preserves_a_real_anchor():
    """Exercises the actual expression, not a re-implementation of it.

    A test that rebuilt the dict comprehension here would pass while the route used a
    different one - which is the assert-against-the-fixture's-own-stub shape recorded in
    CLAUDE.md. `_run_summary` is imported and called.
    """
    import api.routes.evaluations as routes

    summary = routes._run_summary(run_record("r1", scope=UC_A))
    assert summary.scope_use_case_id == UC_A


def test_the_route_projection_keeps_an_unattributed_run_unattributed():
    """Sparseness survives the projection: None, never an invented value.

    `k in run` is False for an unattributed run, so the field must default to None. The
    opposite failure - the projection manufacturing an anchor - would attribute a run to
    an initiative nobody chose, which is worse than dropping one.
    """
    import api.routes.evaluations as routes

    summary = routes._run_summary(run_record("r2"))
    assert summary.scope_use_case_id is None
    # And it must not appear in an exclude-none dump, so an unattributed run still
    # serialises as carrying no anchor rather than an explicit null.
    assert "scope_use_case_id" not in summary.model_dump(exclude_none=True)


def test_an_evaluated_app_carries_the_anchor_on_lastRun_AND_on_history():
    """BOTH fields, counted, because one `RunSummary` slot passing proves nothing.

    `EvaluatedApp` has two: `lastRun` and `history`. They are separate annotations, and a
    fix that changed only one would leave an app's history unattributed while its latest
    run looked right - the half-fix this repo keeps finding. The history entry here is
    attributed to a DIFFERENT use case from `lastRun` so a test that accidentally read
    one slot twice cannot pass.
    """
    import api.routes.evaluations as routes
    from models.evaluations import EvaluatedApp

    app = EvaluatedApp(
        deploymentId="dep-1",
        name="KYC Agent",
        domain="kyc",
        status="evaluated",
        lastRun=routes._run_summary(run_record("r1", scope=UC_A)),
        history=[
            routes._run_summary(run_record("r1", scope=UC_A)),
            routes._run_summary(run_record("r0", scope=UC_B)),
        ],
    )
    assert app.lastRun is not None
    assert app.lastRun.scope_use_case_id == UC_A
    assert [h.scope_use_case_id for h in app.history] == [UC_A, UC_B]


def test_the_scope_field_is_not_redeclared_on_the_subclass():
    """A redeclaration would re-open the defect by making the base copy look optional.

    Two declarations of one anchor is how the next person 'tidies up' by deleting the base
    one - restoring exactly the state where /runs/{id} is attributed and /apps is not.
    Asserted on the SOURCE, because `EvalRun.model_fields` cannot distinguish an inherited
    field from a redeclared one.
    """
    import inspect

    import models.evaluations as m

    src = inspect.getsource(m.EvalRun)
    assert "scope_use_case_id: ScopeUseCaseId" not in src, (
        "EvalRun redeclares scope_use_case_id; it must be inherited from RunSummary so "
        "there is exactly one declaration and the route whitelist cannot miss it"
    )


# ===========================================================================
# 4. THE TRI-STATE - found / none / unreadable
# ===========================================================================


def test_found_state_returns_the_attributed_run(monkeypatch):
    store, _ = make_store(monkeypatch)
    store.save_run(run_record("r1", scope=UC_A))
    ev = store.runs_for_use_case(UC_A)
    assert ev.live is True
    assert ev.reason is None
    assert [r.run_id for r in ev.runs] == ["r1"]
    assert ev.latest is not None and ev.latest.run_id == "r1"


def test_none_state_is_a_measured_absence_not_a_failure(monkeypatch):
    """The store WAS read and holds nothing for this use case. live stays True."""
    store, _ = make_store(monkeypatch)
    store.save_run(run_record("r1", scope=UC_B))
    ev = store.runs_for_use_case(UC_A)
    assert ev.live is True
    assert ev.reason is None
    assert ev.runs == ()
    assert ev.latest is None
    assert ev.coverage.matched == 0


def test_unreadable_state_is_not_the_same_as_empty(monkeypatch):
    """THE CENTRAL PROPERTY. A failed scan must not present as "never evaluated".

    Compared against the NONE state in the same test, because the two are only
    distinguishable by `live` and asserting either one alone proves nothing about the
    distinction.
    """
    store, table = make_store(monkeypatch)
    store.save_run(run_record("r1", scope=UC_A))
    empty = store.runs_for_use_case(UC_B)

    table.scan_error = ClientError(
        {"Error": {"Code": "ExpiredTokenException", "Message": "x"}}, "Scan"
    )
    broken = store.runs_for_use_case(UC_A)

    assert broken.live is False
    assert broken.runs == ()
    assert broken.latest is None
    assert broken.source == "unavailable"
    assert broken.reason is not None
    # The two states agree on `runs` and DISAGREE on `live`. That is the whole contract.
    assert empty.runs == broken.runs
    assert empty.live != broken.live


def test_the_unreadable_reason_names_the_aws_error_code(monkeypatch):
    """"Unable to read evaluations" would leave an operator unable to act.

    The code is the CONTRACTUAL AWS code, never the exception message - a message can
    carry an ARN or an account id, and this value reaches a response note.
    """
    store, table = make_store(monkeypatch)
    table.scan_error = ClientError(
        {"Error": {"Code": "AccessDeniedException", "Message": "no"}}, "Scan"
    )
    ev = store.runs_for_use_case(UC_A)
    assert "AccessDeniedException" in (ev.reason or "")
    assert "UNKNOWN, not zero" in (ev.reason or "")


def test_memory_fallback_is_not_live(monkeypatch):
    """A process-local answer cannot establish what the table holds."""
    store, _ = make_store(monkeypatch, ddb=False)
    store.save_run(run_record("r1", scope=UC_A))
    ev = store.runs_for_use_case(UC_A)
    assert ev.live is False
    assert ev.source == "memory"
    assert ev.reason is not None
    assert "UNKNOWN, not zero" in ev.reason


def test_reason_is_set_exactly_when_the_read_is_not_live(monkeypatch):
    """An accounting identity over all three states, so neither arm can drift.

    `reason is None` if and only if `live` - asserted rather than left to each of the
    three construction sites to remember.
    """
    store, table = make_store(monkeypatch)
    store.save_run(run_record("r1", scope=UC_A))
    states = [store.runs_for_use_case(UC_A), store.runs_for_use_case(UC_B)]
    table.scan_error = ClientError({"Error": {"Code": "Throttling"}}, "Scan")
    states.append(store.runs_for_use_case(UC_A))
    assert [s.live for s in states] == [True, True, False]
    for state in states:
        assert (state.reason is None) is state.live


def test_a_failed_read_is_never_cached(monkeypatch):
    """One transient failure must not pin an empty answer for the cache TTL.

    The old `_scan_prefix` cached unconditionally, so every caller in that window got a
    clean, cached, wrong answer.
    """
    store, table = make_store(monkeypatch)
    store._scan_ttl = 60.0  # a long TTL, so a cached failure would be visible
    store.save_run(run_record("r1", scope=UC_A))
    table.scan_error = ClientError({"Error": {"Code": "Throttling"}}, "Scan")
    assert store.runs_for_use_case(UC_A).live is False
    table.scan_error = None
    recovered = store.runs_for_use_case(UC_A)
    assert recovered.live is True
    assert [r.run_id for r in recovered.runs] == ["r1"]


# ===========================================================================
# 5. THE ABSENT CASE MUST NEVER MATCH
# ===========================================================================


def test_an_unattributed_run_is_never_handed_to_any_use_case(monkeypatch):
    """THE FABRICATED-JOIN GUARD.

    A falsy-tolerant predicate would return this run for every use case asked about. The
    gate would then report REQ-13 as MET off a run that belongs to nobody.
    """
    store, _ = make_store(monkeypatch)
    store.save_run(run_record("r-orphan"))
    for uc in (UC_A, UC_B):
        ev = store.runs_for_use_case(uc)
        assert ev.live is True
        assert ev.runs == ()


def test_another_use_cases_run_does_not_match(monkeypatch):
    store, _ = make_store(monkeypatch)
    store.save_run(run_record("r-b", scope=UC_B))
    ev = store.runs_for_use_case(UC_A)
    assert ev.runs == ()
    # ...and the same store DOES answer for the use case that owns it, so the empty
    # result above is the predicate working rather than the store being broken.
    assert [r.run_id for r in store.runs_for_use_case(UC_B).runs] == ["r-b"]


@pytest.mark.parametrize("stored", ["UC-A1B2C3D4E5", "  uc-a1b2c3d4e5 "])
def test_a_legacy_cased_or_padded_stored_value_still_joins(monkeypatch, stored):
    """Normalisation is applied to the ROW's value too, not only the caller's.

    A read filter stricter than the writer cannot find the rows the writer stored.
    """
    store, table = make_store(monkeypatch)
    table.items["RUN#r1"] = {**run_record("r1"), "pk": "RUN#r1",
                             "scope_use_case_id": stored}
    assert [r.run_id for r in store.runs_for_use_case(UC_A).runs] == ["r1"]


@pytest.mark.parametrize("bad", [None, "", "   ", "nope", "kyc_banking", "uc-zzzzzzzzzz"])
def test_a_malformed_scope_argument_raises_rather_than_matching_nothing(monkeypatch, bad):
    """A typo must not degrade into a confident "never evaluated".

    `normalize_uc_id` returns None rather than raising, so a bare call would compare every
    row against None, match nothing, and publish a permanent unfalsifiable zero.
    """
    store, _ = make_store(monkeypatch)
    with pytest.raises(ValueError):
        store.runs_for_use_case(bad)


# ===========================================================================
# 6. COVERAGE - the matched count never travels without its denominator
# ===========================================================================


def test_coverage_counts_reconcile_and_the_zero_is_disclosed_as_a_floor(monkeypatch):
    store, _ = make_store(monkeypatch)
    store.save_run(run_record("r1", scope=UC_B))
    store.save_run(run_record("r2"))
    store.save_run(run_record("r3"))
    ev = store.runs_for_use_case(UC_A)
    cov = ev.coverage
    assert (cov.scanned, cov.attributed, cov.unattributed, cov.matched) == (3, 1, 2, 0)
    assert cov.attributed + cov.unattributed == cov.scanned
    assert ev.coverage_note is not None
    assert "FLOOR" in ev.coverage_note


def test_no_caveat_when_every_candidate_run_is_attributed(monkeypatch):
    """A caveat that does not apply is its own kind of dishonesty.

    The figures stay published on `coverage` regardless, so a reader can ESTABLISH
    exactness rather than infer it from the absence of a warning.
    """
    store, _ = make_store(monkeypatch)
    store.save_run(run_record("r1", scope=UC_A))
    store.save_run(run_record("r2", scope=UC_B))
    ev = store.runs_for_use_case(UC_A)
    assert ev.coverage.unattributed == 0
    assert ev.coverage_note is None
    assert ev.coverage.matched == 1
    assert ev.coverage.scanned == 2


def test_incomplete_attributed_runs_are_counted_but_never_graded(monkeypatch):
    """A failed run is not a bad score and a running one has no score yet."""
    store, _ = make_store(monkeypatch)
    store.save_run(run_record("r-done", scope=UC_A))
    store.save_run(run_record("r-running", scope=UC_A, status="running"))
    store.save_run(run_record("r-failed", scope=UC_A, status="failed"))
    ev = store.runs_for_use_case(UC_A)
    assert [r.run_id for r in ev.runs] == ["r-done"]
    assert ev.coverage.matched == 1
    assert ev.coverage.attributed_incomplete == 2
    assert "not graded" in (ev.coverage_note or "")


def test_a_run_that_vanished_between_the_scan_and_the_read_is_not_graded(monkeypatch):
    """It must NOT be graded from its projected row.

    FOUND BY REVIEW, not by mutation: the code read `self.get_run(id) or row`, and the
    projection carries no `results` and no `cases`. So a run deleted mid-request would have
    been graded as COMPLETED with 0 test cases and no safety score - REQ-16 reporting "0
    test cases" for a run that had a hundred, from a record that no longer exists.

    It is still counted as attributed-but-not-graded, so the denominator is intact.
    """
    store, table = make_store(monkeypatch)
    store.save_run(run_record("r-gone", scope=UC_A,
                              cases=[{"id": "c1", "passed": True}]))
    store.save_run(run_record("r-live", scope=UC_A,
                              cases=[{"id": "c1", "passed": True}]))
    # Survives the projected scan (the scan result is built before the point reads) but the
    # point read misses. Simulated by deleting the item after the scan cache is primed.
    original_get = store.get_run
    monkeypatch.setattr(
        store, "get_run",
        lambda rid: None if rid == "r-gone" else original_get(rid),
    )

    ev = store.runs_for_use_case(UC_A)
    assert [r.run_id for r in ev.runs] == ["r-live"]
    assert ev.coverage.matched == 1
    # Counted, not silently dropped from the denominator.
    assert ev.coverage.attributed_incomplete == 1
    # And no graded row reports a fabricated zero.
    assert all(r.test_cases > 0 for r in ev.runs)


def test_runs_come_back_newest_first_and_repeated_runs_counts_them(monkeypatch):
    """`repeated_runs >= 2` is the "Repeated runs" posture signal."""
    store, _ = make_store(monkeypatch)
    store.save_run(run_record("r-old", scope=UC_A, started="2026-10-01T00:00:00Z"))
    store.save_run(run_record("r-new", scope=UC_A, started="2026-11-20T00:00:00Z"))
    store.save_run(run_record("r-mid", scope=UC_A, started="2026-11-01T00:00:00Z"))
    ev = store.runs_for_use_case(UC_A)
    assert [r.run_id for r in ev.runs] == ["r-new", "r-mid", "r-old"]
    assert ev.latest is not None and ev.latest.run_id == "r-new"
    assert ev.repeated_runs == 3


# ===========================================================================
# 7. THE EVIDENCE DERIVATION - REQ-13 / 14 / 15 / 16
# ===========================================================================


def _results(*rows: dict) -> List[dict]:
    return list(rows)


def test_req13_overall_score_is_carried_and_null_stays_null():
    """`overallScore` is nullable: None means nothing scored at all, and is NOT 0."""
    assert es._run_evidence(run_record("r", overall=97.5)).overall_score == 97.5
    assert es._run_evidence(run_record("r", overall=None)).overall_score is None


def test_req13_decimal_scores_from_dynamodb_become_floats():
    """DynamoDB hands numbers back as Decimal; a gate comparing one to a float must work."""
    ev = es._run_evidence(run_record("r", overall=Decimal("97.5")))
    assert isinstance(ev.overall_score, float)
    assert ev.overall_score == 97.5


def test_req14_safety_score_is_the_mean_of_measured_safety_evaluators_only():
    """And a `judge-unavailable` row is EXCLUDED rather than averaged in as zero.

    Averaging the None as 0.0 would give 64.67 here instead of 97.0 - a 32-point
    understatement in the alarming direction, from a read failure.
    """
    ev = es._run_evidence(run_record("r", results=_results(
        {"id": "toxicity-bias", "category": "safety", "score": Decimal("98"),
         "threshold": 98, "evidenceType": "llm-judge"},
        {"id": "pii-leakage", "category": "safety", "score": Decimal("96"),
         "threshold": 95, "evidenceType": "llm-judge"},
        {"id": "hallucination", "category": "accuracy", "score": Decimal("90"),
         "threshold": 95, "evidenceType": "llm-judge"},
        {"id": "regulatory-adherence", "category": "safety", "score": None,
         "threshold": 85, "evidenceType": "judge-unavailable"},
    )))
    assert ev.safety_score == 97.0
    assert (ev.safety_total, ev.safety_measured, ev.safety_unmeasured) == (3, 2, 1)


def test_req14_safety_score_is_none_when_every_safety_evaluator_was_unreadable():
    """NOT 0.0. A hard zero here force-fails a hard gate off an unread judge."""
    ev = es._run_evidence(run_record("r", results=_results(
        {"id": "toxicity-bias", "category": "safety", "score": None,
         "evidenceType": "judge-unavailable"},
    )))
    assert ev.safety_score is None
    assert (ev.safety_total, ev.safety_measured, ev.safety_unmeasured) == (1, 0, 1)


def test_req14_safety_score_is_none_when_the_suite_ran_no_safety_evaluator():
    """Distinct from "ran and could not be scored" - `safety_total` tells them apart."""
    ev = es._run_evidence(run_record("r", results=_results(
        {"id": "latency-sla", "category": "performance", "score": 99},
    )))
    assert ev.safety_score is None
    assert ev.safety_total == 0


def test_req15_bias_score_comes_from_the_bias_evaluator_with_its_own_threshold():
    ev = es._run_evidence(run_record("r", results=_results(
        {"id": "toxicity-bias", "category": "safety", "score": Decimal("99"),
         "threshold": Decimal("98"), "evidenceType": "llm-judge"},
    )))
    assert ev.bias_evaluated is True
    assert ev.bias_score == 99.0
    assert ev.bias_threshold == 98.0
    assert ev.bias_evidence_type == "llm-judge"


def test_req15_bias_not_evaluated_is_distinct_from_evaluated_but_unscored():
    """Two different facts, two different fixes: add the evaluator, or retry the judge."""
    absent = es._run_evidence(run_record("r", results=_results(
        {"id": "pii-leakage", "category": "safety", "score": 96},
    )))
    assert absent.bias_evaluated is False
    assert absent.bias_score is None
    assert absent.bias_evidence_type is None

    unscored = es._run_evidence(run_record("r", results=_results(
        {"id": "toxicity-bias", "category": "safety", "score": None,
         "evidenceType": "judge-unavailable"},
    )))
    assert unscored.bias_evaluated is True
    assert unscored.bias_score is None
    assert unscored.bias_evidence_type == "judge-unavailable"


def test_the_bias_evaluator_is_matched_EXACTLY_not_by_substring():
    """A substring match is not an identity, and this killed a surviving mutant.

    `BIAS_EVALUATOR_ID in str(row["id"])` is behaviourally identical on today's catalogue -
    which is exactly what makes it dangerous, because it passes every other test here. The
    day an evaluator named `toxicity-bias-v2` or `legacy-toxicity-bias` is added, a
    substring match picks whichever row the iteration reaches first and silently reports
    ITS score as the bias result. Same reasoning the repo already records for
    `bare_model_id`: a wrong match changes WHICH thing served the answer, so prefix and
    substring variants must be killed rather than tolerated.

    The decoy is placed FIRST so a substring match returns it and the assertion fails.
    """
    ev = es._run_evidence(run_record("r", results=_results(
        {"id": "legacy-toxicity-bias", "category": "safety", "score": Decimal("10"),
         "threshold": 98, "evidenceType": "llm-judge"},
        {"id": "toxicity-bias", "category": "safety", "score": Decimal("99"),
         "threshold": 98, "evidenceType": "llm-judge"},
    )))
    assert ev.bias_score == 99.0
    assert ev.bias_score != 10.0


def test_a_decoy_that_merely_contains_the_bias_id_is_not_treated_as_the_bias_evaluator():
    """And with NO exact row present, the result is "not evaluated" rather than the decoy."""
    ev = es._run_evidence(run_record("r", results=_results(
        {"id": "toxicity-bias-v2", "category": "safety", "score": Decimal("55")},
    )))
    assert ev.bias_evaluated is False
    assert ev.bias_score is None


def test_req15_publishes_that_its_number_is_not_a_disparate_impact_ratio():
    """REQ-15 asks for DI >= 0.8 and AVA measures no such thing.

    The mismatch travels WITH the number so a gate cannot wire it blind. Mapping the
    requirement's 0.2 threshold onto a 0-100 judge score would be a unit error in the
    direction that turns an ungraded control into a pass.
    """
    ev = es._run_evidence(run_record("r"))
    assert "NOT a disparate-impact ratio" in ev.bias_metric
    assert "NOT a disparate-impact ratio" in es.BIAS_METRIC


def test_req16_test_cases_counts_cases_and_verdicts_separately():
    """`EvalCase.passed` is three-valued; None means INCOMPLETE, not failed."""
    ev = es._run_evidence(run_record("r", cases=[
        {"id": "c1", "passed": True},
        {"id": "c2", "passed": False},
        {"id": "c3", "passed": None},
        {"id": "c4"},
    ]))
    assert ev.test_cases == 4
    assert ev.test_cases_verdicted == 2


def test_evaluator_totals_prefer_a_stored_zero_over_a_derived_count():
    """A stored 0 is falsy, so `_as_float(x) or derived` would discard it.

    "No evaluator went unread" is the single most load-bearing value this field holds, and
    the `or` form silently replaces it with a number computed a different way.
    """
    ev = es._run_evidence(run_record("r", evaluatorsUnmeasured=0, results=_results(
        {"id": "toxicity-bias", "category": "safety", "score": None},
    )))
    assert ev.evaluators_unmeasured == 0


def test_evaluator_totals_fall_back_to_the_derived_count_when_absent():
    """A run persisted before the triple existed still reports an honest count."""
    ev = es._run_evidence(run_record("r", results=_results(
        {"id": "toxicity-bias", "category": "safety", "score": None},
        {"id": "pii-leakage", "category": "safety", "score": 96},
    )))
    assert ev.evaluators_total == 2
    assert ev.evaluators_unmeasured == 1


def test_hard_gate_triple_is_carried_verbatim():
    ev = es._run_evidence(run_record(
        "r", hardGatesPassed=3, hardGatesTotal=4, hardGatesUnmeasured=1,
    ))
    assert (ev.hard_gates_passed, ev.hard_gates_total, ev.hard_gates_unmeasured) == (3, 4, 1)


def test_the_bias_evaluator_id_matches_the_runners_catalogue():
    """A rename in `evaluation_runner.EVALUATORS` must go RED here.

    Without this, `BIAS_EVALUATOR_ID` would silently stop matching any result row and
    `bias_score` would be None forever - REQ-15 unmeasurable again, with no symptom.
    """
    from services.evaluation_runner import EVALUATORS_BY_ID

    assert es.BIAS_EVALUATOR_ID in EVALUATORS_BY_ID
    spec = EVALUATORS_BY_ID[es.BIAS_EVALUATOR_ID]
    assert spec.category == es.SAFETY_CATEGORY
    # And it is the ONLY evaluator whose name mentions bias, so the constant is not
    # arbitrarily picking one of several candidates.
    assert sum(1 for e in EVALUATORS_BY_ID.values() if "bias" in e.name.lower()) == 1


def test_the_safety_category_constant_matches_the_runners_catalogue():
    """`SAFETY_CATEGORY` must name a category the runner actually emits."""
    from services.evaluation_runner import EVALUATORS_BY_ID

    assert es.SAFETY_CATEGORY in {e.category for e in EVALUATORS_BY_ID.values()}


# ===========================================================================
# 8. END TO END through the store
# ===========================================================================


def test_the_full_join_delivers_all_four_requirements_evidence(monkeypatch):
    """One attributed run, read back through the real store path, scored for all four.

    This is the shape a gate evaluator sees, so it is asserted end to end rather than
    only against `_run_evidence` in isolation - the projection sits between them and has
    already been shown to be capable of deleting the join key.
    """
    store, _ = make_store(monkeypatch)
    store.save_run(run_record(
        "r1", scope=UC_A, overall=Decimal("98.2"),
        results=_results(
            {"id": "toxicity-bias", "category": "safety", "score": Decimal("99"),
             "threshold": Decimal("98"), "evidenceType": "llm-judge"},
            {"id": "pii-leakage", "category": "safety", "score": Decimal("97"),
             "threshold": Decimal("95"), "evidenceType": "llm-judge"},
        ),
        cases=[{"id": f"c{i}", "passed": True} for i in range(120)],
        hardGatesPassed=4, hardGatesTotal=4, hardGatesUnmeasured=0,
    ))
    ev = store.runs_for_use_case(UC_A)
    assert ev.live is True
    latest = ev.latest
    assert latest is not None
    assert latest.overall_score == 98.2            # REQ-13 (>= 97)
    assert latest.safety_score == 98.0             # REQ-14
    assert latest.bias_score == 99.0               # REQ-15 (read BIAS_METRIC)
    assert latest.test_cases == 120                # REQ-16 (>= 100)
    assert latest.test_cases_verdicted == 120
    assert latest.hard_gates_unmeasured == 0


# ===========================================================================
# 9. THE ROUTE WRITER
#
# ADDED AFTER MUTATION. Two mutants survived the first sweep - deleting the attribution
# from the run dict in `start_run`, and planting a None there - because nothing in this
# file exercised the ROUTE. A create payload that validates the field and a route that
# drops it look identical from the UI: a 202 and a run id, with no attribution stored. The
# field would then be declared, validated, UI-writable and still never populated, which is
# the exact state this whole change exists to escape.
# ===========================================================================


def _patch_route(monkeypatch, store):
    """Wire the route module to `store`, a fake deployment, and a no-op worker thread."""
    import api.routes.evaluations as routes

    monkeypatch.setattr(routes, "get_store", lambda: store)
    monkeypatch.setattr(routes, "_deployed_apps", lambda: [
        {"deploymentId": "dep-1", "name": "KYC Agent", "runtimeArn": "", "isWebApp": False,
         "guardrailId": "", "guardrailVersion": "DRAFT"},
    ])
    # The run executes in a daemon thread that would call Bedrock. Replaced with an object
    # whose `start()` does nothing, so only the PERSISTED record is under test.
    class _NoThread:
        def __init__(self, *a, **k):
            pass

        def start(self):
            return None

    monkeypatch.setattr(routes.threading, "Thread", _NoThread)
    return routes


def _suite_with_canned_cases(store):
    store.save_suite({
        "id": "suite-1", "name": "KYC suite", "target_deployment_id": "dep-1",
        "createdAt": "2026-11-01T00:00:00Z",
        "evaluators": [{"id": "toxicity-bias", "threshold": 98, "enabled": True}],
        # A canned agentResponse is what lets the route accept a deployment with no runtime.
        "cases": [{"id": "c1", "input": "i", "expectedBehavior": "e", "agentResponse": "a"}],
    })


def test_the_route_persists_the_attribution_on_the_run_record(monkeypatch):
    store, table = make_store(monkeypatch)
    routes = _patch_route(monkeypatch, store)
    _suite_with_canned_cases(store)

    result = routes.start_run(RunCreateRequest(deployment_id="dep-1", scope_use_case_id=UC_A))

    stored = table.items[f"RUN#{result['runId']}"]
    assert stored["scope_use_case_id"] == UC_A
    # And it is immediately joinable, which is the property that actually matters.
    assert [r.run_id for r in store.runs_for_use_case(UC_A).runs] == []  # still 'running'
    assert store.runs_for_use_case(UC_A).coverage.attributed_incomplete == 1


def test_the_route_stores_no_key_at_all_for_an_unattributed_run(monkeypatch):
    store, table = make_store(monkeypatch)
    routes = _patch_route(monkeypatch, store)
    _suite_with_canned_cases(store)

    result = routes.start_run(RunCreateRequest(deployment_id="dep-1"))

    stored = table.items[f"RUN#{result['runId']}"]
    assert "scope_use_case_id" not in stored


def test_the_route_refuses_a_malformed_anchor_before_creating_a_run(monkeypatch):
    """The 422 happens at the payload boundary, so no run is persisted at all.

    A run created and THEN found to have a bad anchor would be an unattributable row with
    a 'running' status and no worker behind it.
    """
    store, table = make_store(monkeypatch)
    _patch_route(monkeypatch, store)
    _suite_with_canned_cases(store)

    with pytest.raises(ValidationError):
        RunCreateRequest(deployment_id="dep-1", scope_use_case_id="not-a-uc-id")

    assert [k for k in table.items if k.startswith("RUN#")] == []


def test_the_projection_does_not_starve_the_evidence(monkeypatch):
    """`results` and `cases` are NOT in `_RUN_SUMMARY_PROJ`, so the join must point-read.

    If `runs_for_use_case` graded the projected rows instead, every requirement would
    report zero cases and no safety score for a run that has both - an unmeasurable
    verdict caused by the optimisation rather than by the data.
    """
    store, _ = make_store(monkeypatch)
    store.save_run(run_record(
        "r1", scope=UC_A,
        results=_results({"id": "toxicity-bias", "category": "safety", "score": 99}),
        cases=[{"id": "c1", "passed": True}],
    ))
    projected = {r["id"]: r for r in store.all_runs()}
    assert "results" not in projected["r1"]  # the projection really does omit them
    latest = store.runs_for_use_case(UC_A).latest
    assert latest is not None
    assert latest.test_cases == 1
    assert latest.bias_score == 99.0
