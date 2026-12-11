"""Gates for the UNSIGNED tier PROPOSAL: the model, the store, and the two routes.

WHAT THIS FILE IS FOR, AND WHAT IT DELIBERATELY DOES NOT COVER
--------------------------------------------------------------
REQ-07 ("Risk tier assigned") was wired to `SIGNAL_PLAN_SCORES`, so it was satisfied by
moving sliders in the Plan workflow and never consulted the tier store at all - a use case
could report REQ-07 as MET with no factor scores, no approver and no date, which is exactly
the three-part artefact the operator's evidence taxonomy requires. REQ-07 is now wired to
the tier store with the strict reading (a SIGNED record AND all ten factors scored), and the
PROPOSAL exists to make that reachable: the Plan workflow proposes, Govern signs.

**REQ-07's GATE BEHAVIOUR IS NOT TESTED HERE.** It is covered by section 5 of
`tests/test_govern_use_case_gates.py` (`..._is_NOT_TIERED`, `..._PARTIAL_proposal...`,
`..._survives_an_UNREADABLE_proposal_store`, `..._says_VERSION_SKEW`, and the rest).
Duplicating it would produce two gates that can disagree about one verdict. This file owns
the three layers UNDERNEATH that verdict:

  1. `TierProposalRequest` / `UseCaseTierProposal` - the model boundary.
  2. `GovernUseCaseTieringService.propose_tier` / `all_proposals` / `get_proposal` and the
     `USECASE_TIER_PROPOSAL` partition - the store.
  3. `POST|GET /{use_case_id}/tier/proposal` - the routes, INCLUDING their status codes.

THE ONE STRUCTURAL CLAIM EVERYTHING ELSE RESTS ON
-------------------------------------------------
A proposal must never be readable as a signed record. The service's answer to that is not a
flag and not a type check at the read: proposals live on a SEPARATE DynamoDB PARTITION, so
the Query that loads records cannot see them at all. That claim is tested in BOTH directions
(section 4), and testing it required a fake table that actually honours the partition key -
see `_PartitionedFakeTable`, and the note there about why the fake in
`test_govern_use_case_tiering.py` cannot answer this question.

NO AWS. Every service here is built with `table_name=''` (the in-memory path) or has
`_table` assigned - which is the attribute `_get_table` actually consults, asserted by
reading the service's source rather than guessed. `tests/conftest.py` blocks real DynamoDB
traffic because a test run once wrote 251 rows into a live table after patching an accessor
name that did not exist; the guard fires AFTER the test has stopped testing anything, so
`_svc` checks the name instead of relying on it.

NEITHER moto NOR responses is used anywhere in this repository. The fakes are by hand, in
the shape of `tests/test_govern_operations_store_provenance.py`.
"""

from __future__ import annotations

import ast
import inspect
import json
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from core import rbac, ttl_cache
from core.rbac import Role, require_role
from models.govern_use_case_tiering import (
    CLIENT_SUPPLIED_TIER_KEYS,
    FACTOR_IDS,
    FACTOR_SET_FINGERPRINT,
    FACTOR_SET_STATUS,
    TIER_4_PREDICATE,
    TIER_LABELS,
    RiskTier,
    TierAssignmentRequest,
    TierProposalRequest,
    TierProposalStoreSnapshot,
    UseCaseTierProposal,
    UseCaseTierRecord,
    compute_tier,
)
from services.govern_use_case_tiering_service import GovernUseCaseTieringService

T = RiskTier
PREDICATE_IDS = tuple(c.factor_id for c in TIER_4_PREDICATE)
NON_PREDICATE_IDS = tuple(f for f in FACTOR_IDS if f not in PREDICATE_IDS)
APPROVER = "AI governance committee"
PROPOSER = "planner@example.test"
B = "/govern/use-case-portfolio"


# ───────────────────────────── fixtures and fakes ─────────────────────────────


@pytest.fixture(autouse=True)
def _clean_cache():
    """`core.ttl_cache` is process-global and keyed by table name.

    `all_proposals()` caches a `live` snapshot, and pytest-randomly varies order on
    purpose, so a leaked entry would make a later file's read answer out of this one's
    cache.
    """
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def _uc(n: int) -> str:
    """A well-formed anchor: `uc-` plus exactly 10 lowercase hex characters."""
    return f"uc-{n:010x}"


UC = _uc(1)
UC2 = _uc(2)


def _scores(**overrides: Optional[int]) -> Dict[str, Optional[int]]:
    """A full ten-factor map at a `base` score, with named overrides.

    The overrides are checked against `FACTOR_IDS`, so a typo in a test is an immediate
    assertion rather than a score that silently goes nowhere.
    """
    base = overrides.pop("base", None)
    out: Dict[str, Optional[int]] = {fid: base for fid in FACTOR_IDS}
    unknown = set(overrides) - set(FACTOR_IDS)
    assert not unknown, f"test used unknown factor id(s): {sorted(unknown)}"
    out.update(overrides)
    return out


def _req(**kwargs: Any) -> TierProposalRequest:
    kwargs.setdefault("actor", PROPOSER)
    return TierProposalRequest(**kwargs)


class _PartitionedFakeTable:
    """A fake boto3 Table that HONOURS the partition key in the KeyConditionExpression.

    THIS IS THE WHOLE REASON THIS CLASS EXISTS rather than reusing the fake in
    `test_govern_use_case_tiering.py`. That one returns every item it holds for every
    query, which is fine for a file that only ever stores one row type - but it would make
    "a record Query cannot see a proposal" pass by construction, which is the single most
    important claim about this artefact. A fake that cannot distinguish two partitions
    cannot test a two-partition design.

    `put_item` replaces on (pk, sk) exactly as DynamoDB does, so a proposal and a record
    for the SAME use case coexist (different pk) instead of one clobbering the other -
    which is itself a property under test.
    """

    def __init__(
        self,
        items: Optional[List[Dict[str, Any]]] = None,
        query_error: Optional[Exception] = None,
        put_error: Optional[Exception] = None,
        page_size: Optional[int] = None,
    ) -> None:
        self.items: List[Dict[str, Any]] = list(items or [])
        self.query_error = query_error
        self.put_error = put_error
        self.page_size = page_size
        self.query_calls: List[Dict[str, Any]] = []
        self.put_calls: List[Dict[str, Any]] = []

    # -- helpers the tests read ------------------------------------------------

    def queried_partitions(self) -> List[str]:
        return [q["ExpressionAttributeValues"][":pk"] for q in self.query_calls]

    def rows_on(self, pk: str) -> List[Dict[str, Any]]:
        return [i for i in self.items if i.get("pk") == pk]

    # -- the boto3 surface ----------------------------------------------------

    def query(self, **kwargs):
        self.query_calls.append(kwargs)
        if self.query_error is not None:
            raise self.query_error
        assert kwargs.get("KeyConditionExpression") == "pk = :pk", (
            "the service no longer queries by `pk = :pk`, so this fake's partition "
            "filter is not seeing the real condition - it would return EVERY row and "
            "the separation tests would pass vacuously"
        )
        matching = self.rows_on(kwargs["ExpressionAttributeValues"][":pk"])
        if self.page_size is None:
            return {"Items": list(matching)}
        start = kwargs.get("ExclusiveStartKey")
        offset = 0 if start is None else int(start["offset"])
        page = matching[offset : offset + self.page_size]
        out: Dict[str, Any] = {"Items": page}
        if offset + self.page_size < len(matching):
            out["LastEvaluatedKey"] = {"offset": offset + self.page_size}
        return out

    def put_item(self, **kwargs):
        self.put_calls.append(kwargs)
        if self.put_error is not None:
            raise self.put_error
        item = kwargs["Item"]
        key = (item.get("pk"), item.get("sk"))
        self.items = [i for i in self.items if (i.get("pk"), i.get("sk")) != key]
        self.items.append(item)
        return {}


def _client_error(code: str = "ProvisionedThroughputExceededException") -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": "x"}}, "Query")


def _svc(
    table: Optional[_PartitionedFakeTable] = None, name: str = "tbl"
) -> GovernUseCaseTieringService:
    """A tiering service with no boto3 anywhere.

    `_table` is assigned because that is the attribute `_get_table` consults - and the
    assertion below reads the service's own source to prove it, so a rename makes this
    fixture fail loudly instead of patching nothing and reaching a live table. (For
    contrast, `PrioritizationService` uses `self.table`; patching a plausible-but-wrong
    name is the single most repeated mistake in this repo and reads as a precaution while
    testing nothing.)

    `name` IS NOT COSMETIC. `core.ttl_cache` is process-global and `_cache_key` includes
    the table name, so TWO services built with the same name in one test SHARE a cache
    entry - which is how an assertion about an `unavailable` read silently got served a
    healthy snapshot the sibling service had just cached. Any test building two services
    must give them different names.
    """
    svc = GovernUseCaseTieringService(table_name=name if table is not None else "")
    assert "self._table" in inspect.getsource(
        GovernUseCaseTieringService._get_table
    ), "_get_table no longer consults `_table`; this fixture would be patching nothing"
    assert "self._mem_proposals" in inspect.getsource(
        GovernUseCaseTieringService._load_all_proposals
    ), "the proposal fallback is no longer `_mem_proposals`; the fallback tests below lie"
    if table is not None:
        svc._table = table
    return svc


def _proposal(
    uc_id: str = UC,
    tier: Optional[RiskTier] = T.TIER_3_HIGH,
    scores: Optional[Dict[str, Optional[int]]] = None,
    proposed_at: Optional[datetime] = None,
    proposed_by: str = PROPOSER,
) -> UseCaseTierProposal:
    return UseCaseTierProposal(
        use_case_id=uc_id,
        tier=tier,
        tier_label=TIER_LABELS[tier] if tier is not None else None,
        factor_scores=scores
        if scores is not None
        else _scores(base=None, data_sensitivity=3),
        proposed_at=proposed_at or datetime(2026, 12, 1, 9, 0, 0),
        proposed_by=proposed_by,
        determined_by="max-of-factors",
        provisional=True,
        unscored_factors=[f for f in FACTOR_IDS if f != "data_sensitivity"],
        factor_set_fingerprint=FACTOR_SET_FINGERPRINT,
        factor_set_status=FACTOR_SET_STATUS,
    )


def _record(
    uc_id: str = UC,
    tier: Optional[RiskTier] = T.TIER_3_HIGH,
    recorded_at: Optional[datetime] = None,
) -> UseCaseTierRecord:
    return UseCaseTierRecord(
        use_case_id=uc_id,
        tier=tier,
        tier_label=TIER_LABELS[tier] if tier is not None else None,
        factor_scores=_scores(base=None, data_sensitivity=3),
        approver=APPROVER,
        recorded_at=recorded_at or datetime(2026, 12, 1, 10, 0, 0),
        recorded_by="signer@example.test",
        determined_by="max-of-factors",
        provisional=True,
        unscored_factors=[f for f in FACTOR_IDS if f != "data_sensitivity"],
        factor_set_fingerprint=FACTOR_SET_FINGERPRINT,
        factor_set_status=FACTOR_SET_STATUS,
    )


# ═════════ 1. the request model: no approver, no tier, no server-derived field ═════════


def test_a_proposal_request_refuses_an_approver_by_name():
    """NOT merely by `extra="forbid"`. The message has to say where to go instead.

    An uninterpretable 422 gets worked around rather than fixed, and the work-around
    available here is the dangerous one: send the approver to the SIGNING route and the
    unsigned artefact becomes evidence of an approval.
    """
    with pytest.raises(ValidationError) as exc:
        TierProposalRequest(approver=APPROVER, factor_scores={"data_sensitivity": 3})
    message = str(exc.value)
    assert "a proposal has no approver" in message
    assert "/{use_case_id}/tier" in message, (
        "the refusal must name the route that DOES take an approver, or a caller cannot "
        "act on it"
    )
    assert "Extra inputs are not permitted" not in message, (
        "the named refusal must run BEFORE pydantic's generic extra-field message, or the "
        "explanation never reaches the caller"
    )


@pytest.mark.parametrize("key", list(CLIENT_SUPPLIED_TIER_KEYS))
def test_a_proposal_request_refuses_every_client_supplied_tier_key(key):
    """A proposal naming its own tier hands the approver a conclusion, not an assessment.

    Parametrized over the constant rather than over a hand-typed list, so a sixth key
    added to `CLIENT_SUPPLIED_TIER_KEYS` is covered the moment it exists.
    """
    with pytest.raises(ValidationError) as exc:
        TierProposalRequest(**{key: 1, "factor_scores": {}})
    message = str(exc.value)
    assert "DERIVED from the ten factor scores" in message
    assert repr(key) in message or key in message, (
        "the refusal must name the offending key; a caller sending three cannot otherwise "
        "tell which one was the problem"
    )


def test_the_refused_tier_keys_are_exactly_the_five_the_assignment_refuses():
    """A CARDINALITY PIN. There is no independent population for this list - it is a set of
    names a caller must not be able to send - so the only device that makes shrinking it
    visible is asserting the exact membership and length.

    Pinned against `TierAssignmentRequest` too: the proposal and the assignment must refuse
    the SAME set, because the reason survives the approver's removal intact (the tier
    determines the control set and the revalidation cadence, not just who signs).
    """
    assert CLIENT_SUPPLIED_TIER_KEYS == (
        "tier",
        "risk_tier",
        "tier_label",
        "computed_tier",
        "recorded_tier",
    )
    assert len(CLIENT_SUPPLIED_TIER_KEYS) == 5
    for key in CLIENT_SUPPLIED_TIER_KEYS:
        with pytest.raises(ValidationError):
            TierAssignmentRequest(**{key: 1, "approver": APPROVER})
        with pytest.raises(ValidationError):
            TierProposalRequest(**{key: 1})


def test_the_proposal_request_declares_exactly_three_fields():
    """THE SHAPE IS THE CONTROL. A proposal body is ten scores, a rationale and an actor.

    Asserted as an exact set rather than with `in` checks: adding `approver`,
    `proposed_at` or `tier` as a real FIELD would sail past the before-validator (which
    only refuses them as supplied keys on a dict) and is precisely the regression this
    pins.
    """
    assert set(TierProposalRequest.model_fields) == {
        "factor_scores",
        "rationale",
        "actor",
    }
    assert "approver" not in TierProposalRequest.model_fields
    assert TierProposalRequest.model_config.get("extra") == "forbid"


@pytest.mark.parametrize(
    "field",
    [
        "proposed_at",
        "proposed_by",
        "determined_by",
        "provisional",
        "unscored_factors",
        "factor_set_fingerprint",
        "factor_set_status",
        "proposed_from",
        "use_case_id",
        "is_complete",
    ],
)
def test_no_server_derived_field_can_be_supplied_by_a_caller(field):
    """Every field on the stored proposal that the SERVER decides is refused on the body.

    `proposed_at` is the sharp one: a caller-supplied date on a governance artefact is a
    caller-supplied audit trail, and it is the half of "scores and a date" that a reader
    has no other way to check.
    """
    with pytest.raises(ValidationError):
        TierProposalRequest(**{field: "x", "factor_scores": {}})


@pytest.mark.parametrize("bad", [0, 4, -1, 99])
def test_an_out_of_range_factor_score_is_refused_at_the_model_boundary(bad):
    """A 422 at the boundary, NOT a 400 from the service.

    The same `_normalise_scores` the derive uses, so there is exactly one definition of a
    valid score set. A proposal with an out-of-range score would become a signed record the
    moment somebody approved it, which would move the refusal to the worst possible moment.
    """
    with pytest.raises(ValidationError) as exc:
        TierProposalRequest(factor_scores={"data_sensitivity": bad})
    assert "outside the 1-3 scale" in str(exc.value)


def test_an_unknown_factor_id_is_refused_rather_than_dropped():
    """A dropped score is an unscored factor presented as a scored one."""
    with pytest.raises(ValidationError) as exc:
        TierProposalRequest(factor_scores={"data_sensitivy": 3})
    message = str(exc.value)
    assert "unknown factor id" in message
    assert "data_sensitivy" in message


def test_an_omitted_factor_and_an_explicit_null_are_both_accepted_as_unscored():
    omitted = TierProposalRequest(factor_scores={"data_sensitivity": 3})
    explicit = TierProposalRequest(
        factor_scores={"data_sensitivity": 3, "hard_to_undo": None}
    )
    assert compute_tier(omitted.factor_scores).unscored_factors == compute_tier(
        explicit.factor_scores
    ).unscored_factors


def test_a_rationale_past_the_cap_is_refused_and_one_at_the_cap_is_not():
    """CROSSES THE BOUNDARY IN BOTH DIRECTIONS, because a one-sided test of a cap passes
    against a cap that is off by any amount."""
    assert TierProposalRequest(rationale="x" * 4000).rationale == "x" * 4000
    with pytest.raises(ValidationError):
        TierProposalRequest(rationale="x" * 4001)


# ═════════ 2. the stored proposal: `is_complete`, and what it is NOT ═════════


def test_is_complete_is_true_only_when_every_one_of_the_ten_carries_a_score():
    assert _proposal(scores=_scores(base=2)).is_complete is True
    assert _proposal(scores=_scores(base=None)).is_complete is False


@pytest.mark.parametrize("fid", FACTOR_IDS)
def test_is_complete_is_false_when_any_single_factor_is_null(fid):
    """Ten parametrizations rather than one, because a `sum`/`len` implementation or a
    check over only the three predicate factors would pass a single-factor test."""
    proposal = _proposal(scores=_scores(base=2, **{fid: None}))
    assert proposal.is_complete is False, f"{fid} unscored still read as complete"


@pytest.mark.parametrize("fid", FACTOR_IDS)
def test_is_complete_is_false_when_a_factor_key_is_absent_entirely(fid):
    """ABSENCE AND NULL ARE THE SAME FACT and `is_complete` must read them the same way.

    `UseCaseTierProposal` has no `_carries_every_factor` validator (the record does), so a
    row rehydrated from storage CAN arrive short a key. `is_complete` uses `.get(fid)`
    rather than iterating the dict it was handed, which is what makes that safe - and an
    implementation that iterated `factor_scores.values()` would report a nine-key proposal
    as complete.
    """
    scores = _scores(base=2)
    scores.pop(fid)
    assert _proposal(scores=scores).is_complete is False


def test_is_complete_is_derived_and_a_stored_copy_cannot_disagree_with_it():
    """A PROPERTY, not a field. Supplying one is ignored rather than honoured."""
    assert "is_complete" not in UseCaseTierProposal.model_fields
    assert isinstance(
        inspect.getattr_static(UseCaseTierProposal, "is_complete"), property
    )
    lying = UseCaseTierProposal(
        **{**_proposal(scores=_scores(base=None)).model_dump(), "is_complete": True}
    )
    assert lying.is_complete is False, (
        "a supplied is_complete overrode the derive, so a stored copy can contradict the "
        "scores it is supposed to be a function of"
    )


def test_a_proposal_carries_no_approver_and_cannot_be_rehydrated_as_a_record():
    """THE TYPE IS THE DISTINCTION. A proposal is missing exactly the third of the three
    parts the evidence taxonomy requires, and the record model refuses to be built without
    it - so the asymmetry cannot be bridged by a `**dump`."""
    assert "approver" not in UseCaseTierProposal.model_fields
    with pytest.raises(ValidationError):
        UseCaseTierRecord(**_proposal().model_dump())


def test_proposed_at_and_proposed_by_are_required_with_no_default():
    """A server-defaulted date is a date nobody observed; the service stamps it explicitly."""
    fields = UseCaseTierProposal.model_fields
    for name in ("proposed_at", "proposed_by", "tier", "factor_scores"):
        assert fields[name].is_required(), f"{name} acquired a default"


def test_proposed_from_records_the_surface_and_defaults_to_the_plan_score_step():
    assert _proposal().proposed_from == "plan-score-step"


# ═════════ 3. the write: the server derives the tier and stamps the date ═════════


def test_propose_tier_derives_the_tier_by_the_max_rule_and_not_by_a_mean():
    """Nine factors at 1 and one at 3 is Tier 3. The mean of those ten scores is 1.2."""
    svc = _svc()
    proposal = svc.propose_tier(UC, _req(factor_scores=_scores(base=1, data_sensitivity=3)))
    assert proposal.tier is T.TIER_3_HIGH
    assert proposal.tier_label == "Tier 3 High"
    assert proposal.determined_by == "max-of-factors"


def test_propose_tier_reaches_tier_4_only_through_the_qualifying_predicate():
    """Both directions, because a score cutoff breaks this rule each way at once."""
    svc = _svc()
    qualifies = svc.propose_tier(
        UC, _req(factor_scores={fid: 3 for fid in PREDICATE_IDS})
    )
    assert qualifies.tier is T.TIER_4_CRITICAL
    assert qualifies.determined_by == "tier-4-predicate"

    everything_high = svc.propose_tier(
        UC2, _req(factor_scores=_scores(base=3, no_approval_per_action=1))
    )
    assert everything_high.tier is T.TIER_3_HIGH, (
        "a proposal at the top of nine factors reached Tier 4 without the predicate"
    )


def test_an_unscored_proposal_is_recorded_with_no_tier_and_is_never_tier_1():
    svc = _svc()
    proposal = svc.propose_tier(UC, _req(factor_scores={}))
    assert proposal.tier is None
    assert proposal.tier_label is None
    assert proposal.determined_by == "unscored"
    assert proposal.is_complete is False


def test_propose_tier_stamps_proposed_at_server_side_and_a_caller_cannot_influence_it():
    before = datetime.utcnow() - timedelta(seconds=1)
    svc = _svc()
    proposal = svc.propose_tier(UC, _req(factor_scores={"data_sensitivity": 2}))
    after = datetime.utcnow() + timedelta(seconds=1)
    assert before <= proposal.proposed_at <= after
    # And there is no field to supply - the body model declares three and forbids extras.
    assert "proposed_at" not in TierProposalRequest.model_fields


def test_the_stored_proposal_carries_all_ten_factor_ids_with_null_for_unscored():
    """ALL TEN KEYS, ALWAYS. Never omitted, and never 0 - a 0 would be a score on a scale
    whose minimum is 1, and an omitted key cannot be told apart from a factor the
    methodology never had."""
    svc = _svc()
    proposal = svc.propose_tier(
        UC, _req(factor_scores={"data_sensitivity": 3, "consumer_impact": 2})
    )
    assert set(proposal.factor_scores) == set(FACTOR_IDS)
    assert len(proposal.factor_scores) == 10
    assert proposal.factor_scores["data_sensitivity"] == 3
    assert proposal.factor_scores["consumer_impact"] == 2
    unscored = {k: v for k, v in proposal.factor_scores.items() if v is None}
    assert len(unscored) == 8
    assert 0 not in proposal.factor_scores.values()


def test_a_partial_proposal_is_recorded_rather_than_refused_and_names_what_is_missing():
    """Refusing would push an assessor towards filling the gaps with a plausible number."""
    svc = _svc()
    proposal = svc.propose_tier(UC, _req(factor_scores={"data_sensitivity": 3}))
    assert proposal.provisional is True
    assert proposal.is_complete is False
    assert sorted(proposal.unscored_factors) == sorted(
        f for f in FACTOR_IDS if f != "data_sensitivity"
    )
    assert len(proposal.unscored_factors) == 9
    assert proposal.tier is T.TIER_3_HIGH, "the provisional tier is a FLOOR, not absent"


def test_a_fully_scored_proposal_is_not_provisional_and_names_nothing_missing():
    svc = _svc()
    proposal = svc.propose_tier(UC, _req(factor_scores=_scores(base=2)))
    assert proposal.provisional is False
    assert proposal.unscored_factors == []
    assert proposal.is_complete is True
    assert proposal.tier is T.TIER_2_MODERATE


def test_propose_tier_stamps_the_factor_set_it_was_proposed_under():
    svc = _svc()
    proposal = svc.propose_tier(UC, _req(factor_scores={"data_sensitivity": 1}))
    assert proposal.factor_set_fingerprint == FACTOR_SET_FINGERPRINT
    assert proposal.factor_set_status == FACTOR_SET_STATUS
    assert "PROVISIONAL" in proposal.factor_set_status


def test_the_proposer_falls_back_to_the_unknown_placeholder_rather_than_being_refused():
    svc = _svc()
    proposal = svc.propose_tier(UC, TierProposalRequest(factor_scores={}))
    assert proposal.proposed_by == "unknown"


def test_propose_tier_normalises_the_anchor_before_storing_it():
    svc = _svc()
    proposal = svc.propose_tier(f"  {UC.upper()}  ", _req(factor_scores={}))
    assert proposal.use_case_id == UC
    assert svc.get_proposal(UC) is not None


@pytest.mark.parametrize(
    "bad", ["nope", "", "uc-", "uc-zzzzzzzzzz", "uc-00000000001", "uc-0000000", None, 7]
)
def test_a_malformed_anchor_raises_ValueError_and_writes_nothing(bad):
    """ValueError, which the route maps to 400. The refusal happens BEFORE the store is
    touched, so a bad id cannot leave a partial row behind."""
    table = _PartitionedFakeTable()
    svc = _svc(table)
    with pytest.raises(ValueError) as exc:
        svc.propose_tier(bad, _req(factor_scores={}))
    assert "not a use-case anchor" in str(exc.value)
    assert "No tier proposal was recorded" in str(exc.value)
    assert table.put_calls == []


# ═════════ 4. the separation: a proposal is on its own partition, both directions ═════════


def test_the_two_partition_keys_are_distinct_and_pinned():
    """Pinned to their literal values. If the two ever collapsed to one constant, every
    separation test below would still pass - they would simply be asserting that one
    partition equals itself."""
    assert GovernUseCaseTieringService.PK_USE_CASE_TIER == "USECASE_TIER"
    assert GovernUseCaseTieringService.PK_USE_CASE_TIER_PROPOSAL == (
        "USECASE_TIER_PROPOSAL"
    )
    assert (
        GovernUseCaseTieringService.PK_USE_CASE_TIER
        != GovernUseCaseTieringService.PK_USE_CASE_TIER_PROPOSAL
    )


def test_the_proposal_row_carries_the_proposal_partition_and_no_approver_attribute():
    """The promoted attributes are an exact set, so adding `approver` later goes red.

    `approver` is the one that matters: promoting an empty one would put the attribute on
    the row, and a filter for "rows with an approver" would start matching proposals.
    """
    svc = _svc(_PartitionedFakeTable())
    item = svc._to_proposal_item(_proposal())
    assert item["pk"] == GovernUseCaseTieringService.PK_USE_CASE_TIER_PROPOSAL
    assert item["sk"] == UC
    assert set(item) == {
        "pk",
        "sk",
        "use_case_id",
        "tier",
        "proposed_at",
        "factor_set_fingerprint",
        "data",
    }
    assert "approver" not in item
    assert "recorded_at" not in item
    assert json.loads(item["data"])["use_case_id"] == UC


def test_the_promoted_tier_is_a_string_and_is_the_literal_none_when_unscored():
    """A numeric attribute comes back from DynamoDB as a `Decimal`, and a Decimal tier
    compared against an int tier is the silent mismatch that makes a filter return
    nothing."""
    svc = _svc(_PartitionedFakeTable())
    assert svc._to_proposal_item(_proposal(tier=T.TIER_4_CRITICAL))["tier"] == "4"
    assert svc._to_proposal_item(_proposal(tier=None))["tier"] == "none"


def test_the_record_query_cannot_see_a_proposal():
    """DIRECTION ONE. A proposal is written, and the signed-record read is still empty."""
    table = _PartitionedFakeTable()
    svc = _svc(table)
    svc.propose_tier(UC, _req(factor_scores=_scores(base=3)))

    records = svc.all_tier_records()
    assert records.source == "dynamodb" and records.live is True
    assert records.records == {}, (
        "a record read saw a proposal, so an unsigned artefact can be rendered as an "
        "approval"
    )
    # The record read asked ONLY its own partition. Asserted because the emptiness above
    # would also be produced by a read that queried the right partition and then dropped
    # every row, and the two are different bugs.
    assert table.queried_partitions() == [GovernUseCaseTieringService.PK_USE_CASE_TIER]
    # The row IS on the table - so the empty read is a partition boundary, not a lost write.
    assert len(table.rows_on(GovernUseCaseTieringService.PK_USE_CASE_TIER_PROPOSAL)) == 1
    assert svc.all_proposals().proposals[UC].use_case_id == UC
    assert table.queried_partitions()[-1] == (
        GovernUseCaseTieringService.PK_USE_CASE_TIER_PROPOSAL
    )


def test_the_proposal_query_cannot_see_a_signed_record():
    """DIRECTION TWO, and it is not symmetric with the first: this is what stops a signed
    record being double-counted as its own proposal and reported as still unsigned."""
    table = _PartitionedFakeTable()
    svc = _svc(table)
    svc.record_tier(UC, TierAssignmentRequest(approver=APPROVER, factor_scores=_scores(base=3)))

    proposals = svc.all_proposals()
    assert proposals.source == "dynamodb" and proposals.live is True
    assert proposals.proposals == {}
    assert svc.get_proposal(UC) is None


def test_a_proposal_and_a_record_for_the_same_use_case_coexist_as_two_rows():
    """Same sort key, different partition key - so neither write clobbers the other."""
    table = _PartitionedFakeTable()
    svc = _svc(table)
    svc.propose_tier(UC, _req(factor_scores=_scores(base=2)))
    # base=3 on all ten would MEET the Tier 4 predicate, so the record is deliberately one
    # predicate factor short of it - the two artefacts must be distinguishable by tier.
    svc.record_tier(
        UC,
        TierAssignmentRequest(
            approver=APPROVER, factor_scores=_scores(base=3, no_approval_per_action=1)
        ),
    )

    assert len(table.items) == 2
    assert len(table.rows_on(GovernUseCaseTieringService.PK_USE_CASE_TIER)) == 1
    assert len(table.rows_on(GovernUseCaseTieringService.PK_USE_CASE_TIER_PROPOSAL)) == 1

    assert svc.all_proposals().proposals[UC].tier is T.TIER_2_MODERATE
    assert svc.all_tier_records().records[UC].tier is T.TIER_3_HIGH


def test_signing_a_tier_does_not_delete_the_proposal_that_preceded_it():
    """The proposal is the PROVENANCE of the signature: "assessed by A, signed by B" is a
    materially better audit trail than a record that appears to have sprung from its
    approver."""
    svc = _svc(_PartitionedFakeTable())
    svc.propose_tier(UC, _req(factor_scores=_scores(base=2)))
    svc.record_tier(UC, TierAssignmentRequest(approver=APPROVER, factor_scores=_scores(base=2)))

    surviving = svc.get_proposal(UC)
    assert surviving is not None
    assert surviving.proposed_by == PROPOSER
    assert svc.all_tier_records().records[UC].approver == APPROVER


def test_a_proposal_row_does_not_parse_as_a_record_and_a_record_row_does_not_parse_as_one():
    """BELT AND BRACES BEHIND THE PARTITION. Even if the two partitions were ever merged,
    neither rehydrator would accept the other's row - the record needs an approver the
    proposal has not got, and the proposal needs a proposed_at/proposed_by the record has
    not got. Both answer None rather than raising."""
    svc = _svc(_PartitionedFakeTable())
    proposal_row = svc._to_proposal_item(_proposal())
    record_row = svc._to_item(_record())

    assert GovernUseCaseTieringService._from_item(proposal_row) is None
    assert GovernUseCaseTieringService._from_proposal_item(record_row) is None
    # ... and each one DOES parse its own row, so the two assertions above are not just
    # "every row is unparseable".
    assert GovernUseCaseTieringService._from_item(record_row) is not None
    assert GovernUseCaseTieringService._from_proposal_item(proposal_row) is not None


def test_the_record_and_proposal_snapshots_do_not_share_a_ttl_cache_key():
    """A shared key would make the SECOND read return the FIRST read's type, so
    `all_proposals().proposals` would raise AttributeError on a `TierStoreSnapshot` - or
    worse, a record snapshot would be served where a proposal snapshot is expected."""
    svc = _svc(_PartitionedFakeTable())
    assert svc._cache_key("all") != svc._cache_key("proposals")

    records = svc.all_tier_records()
    proposals = svc.all_proposals()
    assert type(records).__name__ == "TierStoreSnapshot"
    assert isinstance(proposals, TierProposalStoreSnapshot)
    assert hasattr(proposals, "proposals") and not hasattr(proposals, "records")


def test_a_proposal_write_invalidates_the_proposal_cache_and_leaves_the_record_cache():
    table = _PartitionedFakeTable()
    svc = _svc(table)
    svc.all_tier_records()
    svc.all_proposals()
    assert len(table.query_calls) == 2

    svc.propose_tier(UC, _req(factor_scores={"data_sensitivity": 3}))

    # The proposal read goes back to the table and sees the new row.
    assert svc.all_proposals().proposals[UC].tier is T.TIER_3_HIGH
    # The record read is still served from its own cache: no third record-partition query.
    svc.all_tier_records()
    assert (
        table.queried_partitions().count(GovernUseCaseTieringService.PK_USE_CASE_TIER)
        == 1
    )


# ═════════ 5. the read: tri-state source, unparseable rows, paging, fallback ═════════


@pytest.mark.parametrize(
    "bad_data",
    [
        pytest.param(None, id="data-key-absent"),
        pytest.param("", id="data-empty"),
        pytest.param("not json at all", id="data-not-json"),
        pytest.param("[1, 2, 3]", id="data-is-a-list"),
        pytest.param('{"use_case_id": "uc-0000000001"}', id="data-missing-everything"),
        pytest.param(
            json.dumps(
                {
                    "use_case_id": UC,
                    "tier": 3,
                    "factor_scores": {},
                    "proposed_by": "x",
                    "determined_by": "max-of-factors",
                    "provisional": True,
                    "factor_set_fingerprint": "abc",
                    "factor_set_status": "s",
                }
            ),
            id="data-missing-proposed_at",
        ),
        pytest.param(
            json.dumps({"use_case_id": UC, "tier": 9, "factor_scores": {}}),
            id="data-tier-off-the-enum",
        ),
    ],
)
def test_from_proposal_item_returns_None_rather_than_raising(bad_data):
    """None, not an exception: one malformed row must not take out the whole read."""
    item: Dict[str, Any] = {"sk": UC}
    if bad_data is not None:
        item["data"] = bad_data
    assert GovernUseCaseTieringService._from_proposal_item(item) is None


def test_an_unparseable_proposal_row_is_counted_and_the_good_rows_still_load():
    """The count is the published signal. A corrupt row is a GAP, not an outage - and for
    an artefact that feeds a gate, an unparseable one is itself a finding."""
    svc = _svc(_PartitionedFakeTable())
    good = svc._to_proposal_item(_proposal(uc_id=UC))
    bad = {
        "pk": GovernUseCaseTieringService.PK_USE_CASE_TIER_PROPOSAL,
        "sk": UC2,
        "data": "{not json",
    }
    headless = {
        "pk": GovernUseCaseTieringService.PK_USE_CASE_TIER_PROPOSAL,
        "sk": _uc(3),
    }
    svc._table.items = [good, bad, headless]

    snapshot = svc.all_proposals()
    assert snapshot.unparseable == 2
    assert list(snapshot.proposals) == [UC]
    assert snapshot.proposals[UC].tier is T.TIER_3_HIGH
    assert snapshot.live is True


def test_the_proposal_query_pages_to_the_end():
    """`LastEvaluatedKey` must be followed, or the gate reads a truncated store as a
    partially-proposed portfolio."""
    svc = _svc(_PartitionedFakeTable(page_size=2))
    svc._table.items = [
        svc._to_proposal_item(_proposal(uc_id=_uc(n))) for n in range(1, 6)
    ]
    snapshot = svc.all_proposals()
    assert len(snapshot.proposals) == 5
    assert len(svc._table.query_calls) == 3
    assert sorted(snapshot.proposals) == [_uc(n) for n in range(1, 6)]


@pytest.mark.parametrize(
    "table_factory, source, live",
    [
        pytest.param(lambda: None, "memory", False, id="no-table-configured"),
        pytest.param(_PartitionedFakeTable, "dynamodb", True, id="table-answered"),
        pytest.param(
            lambda: _PartitionedFakeTable(query_error=_client_error()),
            "unavailable",
            False,
            id="table-failed",
        ),
    ],
)
def test_the_source_is_tri_state_and_live_is_true_only_for_dynamodb(
    table_factory, source, live
):
    """A BOOLEAN CANNOT CARRY THESE THREE. `memory` means no table is CONFIGURED, so this
    process's dict IS the store; `unavailable` means a table is configured and the call
    FAILED. Collapsing them reports an absent setting as an outage - and reports an outage
    as an absent setting, which is the direction that publishes a believable zero."""
    svc = _svc(table_factory())
    snapshot = svc.all_proposals()
    assert snapshot.source == source
    assert snapshot.live is live
    assert snapshot.live is (snapshot.source == "dynamodb")


def test_an_unreadable_proposal_store_never_reads_as_nobody_proposed_a_tier():
    """THE TWO READS BELOW RETURN AN IDENTICAL `proposals` DICT AND MEAN OPPOSITE THINGS.

    `{}` from a healthy table is a measured absence; `{}` from a failed Query is UNKNOWN.
    Only `source` and `live` separate them, which is why the gate reads the snapshot rather
    than calling `get_proposal` - and why `get_proposal` returning None is documented as
    ambiguous.
    """
    healthy = _svc(_PartitionedFakeTable(), name="healthy").all_proposals()
    broken = _svc(
        _PartitionedFakeTable(query_error=_client_error()), name="broken"
    ).all_proposals()

    assert healthy.proposals == broken.proposals == {}
    assert (healthy.source, healthy.live) == ("dynamodb", True)
    assert (broken.source, broken.live) == ("unavailable", False)


def test_an_unavailable_proposal_read_is_not_cached_and_a_live_one_is():
    """`should_cache=lambda r: r.live`. One transient failure must not pin the surface to
    unreadable for a whole TTL window."""
    broken = _svc(_PartitionedFakeTable(query_error=_client_error()), name="broken")
    broken.all_proposals()
    broken.all_proposals()
    assert len(broken._table.query_calls) == 2, "an unavailable snapshot was cached"

    healthy = _svc(_PartitionedFakeTable(), name="healthy")
    healthy.all_proposals()
    healthy.all_proposals()
    assert len(healthy._table.query_calls) == 1, "a live snapshot was not cached"


def test_a_failed_proposal_write_falls_back_to_memory_and_the_next_read_sees_it():
    """A rule of "whatever reached DynamoDB wins" makes a failed write invisible even to
    the process that made it, so the very next read contradicts the response just
    returned."""
    svc = _svc(_PartitionedFakeTable(put_error=_client_error("ValidationException")))
    proposal = svc.propose_tier(UC, _req(factor_scores={"consumer_impact": 3}))
    assert proposal.tier is T.TIER_3_HIGH
    assert svc._mem_proposals[UC].tier is T.TIER_3_HIGH
    assert svc._table_ok is False

    snapshot = svc.all_proposals()
    assert snapshot.proposals[UC].proposed_by == PROPOSER
    assert svc.get_proposal(UC) is not None


def test_the_in_memory_path_is_used_when_no_table_is_configured_at_all():
    svc = _svc()
    svc.propose_tier(UC, _req(factor_scores={"data_sensitivity": 2}))
    snapshot = svc.all_proposals()
    assert snapshot.source == "memory" and snapshot.live is False
    assert snapshot.proposals[UC].tier is T.TIER_2_MODERATE


def test_a_newer_stored_proposal_wins_over_an_older_fallback_and_the_reverse():
    """Merged by `proposed_at`, both directions, so neither copy is privileged by where it
    happens to live."""
    old = datetime(2026, 11, 1, 0, 0, 0)
    new = datetime(2026, 12, 1, 0, 0, 0)

    svc = _svc(_PartitionedFakeTable(), name="stored-newer")
    svc._table.items = [
        svc._to_proposal_item(_proposal(uc_id=UC, tier=T.TIER_1_LOW, proposed_at=new))
    ]
    svc._mem_proposals[UC] = _proposal(uc_id=UC, tier=T.TIER_4_CRITICAL, proposed_at=old)
    assert svc.all_proposals().proposals[UC].tier is T.TIER_1_LOW

    other = _svc(_PartitionedFakeTable(), name="fallback-newer")
    other._table.items = [
        other._to_proposal_item(_proposal(uc_id=UC, tier=T.TIER_1_LOW, proposed_at=old))
    ]
    other._mem_proposals[UC] = _proposal(
        uc_id=UC, tier=T.TIER_4_CRITICAL, proposed_at=new
    )
    assert other.all_proposals().proposals[UC].tier is T.TIER_4_CRITICAL


def test_get_proposal_returns_None_for_a_malformed_anchor_without_touching_the_store():
    table = _PartitionedFakeTable()
    svc = _svc(table)
    assert svc.get_proposal("nope") is None
    assert svc.get_proposal(None) is None
    assert table.query_calls == [], "a malformed anchor still cost a Query"


def test_get_proposal_normalises_the_anchor_and_returns_the_real_proposal():
    """Asserts the REAL values rather than that *a* proposal came back."""
    svc = _svc(_PartitionedFakeTable())
    svc.propose_tier(
        UC, _req(factor_scores={"data_sensitivity": 3}, rationale="Drafts customer mail.")
    )
    found = svc.get_proposal(f" {UC.upper()} ")
    assert found is not None
    assert found.use_case_id == UC
    assert found.tier is T.TIER_3_HIGH
    assert found.rationale == "Drafts customer mail."
    assert found.proposed_by == PROPOSER
    assert found.factor_scores["data_sensitivity"] == 3
    assert found.factor_scores["hard_to_undo"] is None


def test_get_proposal_is_None_for_a_use_case_nobody_has_proposed_a_tier_for():
    svc = _svc(_PartitionedFakeTable())
    svc.propose_tier(UC, _req(factor_scores={}))
    assert svc.get_proposal(UC2) is None


# ═════════ 6. the routes ═════════


@pytest.fixture
def client(monkeypatch):
    """The REAL router on a bare app, with the tiering service replaced by a fake.

    The router is the shipped one, so route ORDER is the real order rather than a copy of
    it. `get_tiering_service` is patched with `raising=True`, so a rename fails this
    fixture loudly instead of silently reaching a live table.

    Every RBAC dependency is overridden with ADMIN here, which is why the role tests below
    use a DIFFERENT app: a fixture that grants ADMIN cannot observe a 403.
    """
    from api.routes import govern_use_case_portfolio as route_mod

    svc = _svc(_PartitionedFakeTable())
    monkeypatch.setattr(route_mod, "get_tiering_service", lambda: svc, raising=True)

    app = FastAPI()
    app.include_router(route_mod.router)
    for role in (Role.VIEWER, Role.OPERATOR, Role.ADMIN):
        app.dependency_overrides[require_role(role)] = lambda: Role.ADMIN
    for route in route_mod.router.routes:
        for dep in getattr(getattr(route, "dependant", None), "dependencies", []) or []:
            if dep.call is not None:
                app.dependency_overrides[dep.call] = lambda: Role.ADMIN
    with TestClient(app) as c:
        c.service = svc  # type: ignore[attr-defined]
        yield c


@pytest.fixture
def rbac_client(monkeypatch):
    """The real router with NO dependency overrides, so `require_role` actually runs.

    Returns a callable taking a `Role`: it patches `core.rbac._extract_role`, which is the
    single function `require_role`'s checker consults (looked up as a module global at call
    time, through `to_thread.run_sync`). That sits BELOW the dev-auth bypass, the Cognito
    JWKS path and the `x-user-role` header, so these tests state a role outright and do not
    depend on `USE_DEV_AUTH` or `ENVIRONMENT`.

    A SERVICE-LEVEL TEST CANNOT SEE A STATUS CODE, and a wrong code has survived a full
    service suite in this repo before - which is why the assertions below are on the
    response code at the route and not on a declared dependency.
    """
    from api.routes import govern_use_case_portfolio as route_mod

    svc = _svc(_PartitionedFakeTable())
    monkeypatch.setattr(route_mod, "get_tiering_service", lambda: svc, raising=True)

    app = FastAPI()
    app.include_router(route_mod.router)

    def _as(role: Role) -> TestClient:
        monkeypatch.setattr(rbac, "_extract_role", lambda _request: role)
        return TestClient(app)

    _as.service = svc  # type: ignore[attr-defined]
    return _as


def test_both_proposal_routes_are_reachable_and_not_shadowed(client):
    """`/{use_case_id}/tier/proposal` must not bind to `/{use_case_id}/tier`.

    The symptom of getting this wrong is a 200 from the SIGNED-record route for a request
    the caller believes went to the proposal route - which is the worst available failure
    on this surface, because the response shape is close enough to look right.
    """
    get_resp = client.get(f"{B}/{UC}/tier/proposal")
    assert get_resp.status_code == 200, get_resp.text
    assert get_resp.json() is None

    post_resp = client.post(
        f"{B}/{UC}/tier/proposal", json={"factor_scores": {"data_sensitivity": 3}}
    )
    assert post_resp.status_code == 200, post_resp.text
    body = post_resp.json()
    # A proposal response, NOT a UseCaseTierResponse: no `approved`, no `recorded`.
    assert set(body) >= {"proposed_at", "proposed_by", "factor_scores", "tier"}
    assert "approved" not in body and "recorded" not in body and "approver" not in body


def test_the_post_route_proposes_and_the_get_route_reads_the_same_proposal_back(client):
    resp = client.post(
        f"{B}/{UC}/tier/proposal",
        json={
            "factor_scores": {"data_sensitivity": 3, "consumer_impact": 2},
            "rationale": "Reads customer PII; drafts messages a human sends.",
        },
        headers={"x-user-email": "greg@example.test"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["tier"] == 3
    assert body["tier_label"] == "Tier 3 High"
    assert body["determined_by"] == "max-of-factors"
    assert body["proposed_by"] == "greg@example.test"
    assert body["rationale"].startswith("Reads customer PII")
    assert len(body["factor_scores"]) == 10
    assert body["factor_scores"]["hard_to_undo"] is None
    assert body["provisional"] is True
    assert len(body["unscored_factors"]) == 8
    assert body["factor_set_fingerprint"] == FACTOR_SET_FINGERPRINT
    assert body["proposed_from"] == "plan-score-step"

    again = client.get(f"{B}/{UC}/tier/proposal").json()
    assert again["tier"] == 3
    assert again["proposed_at"] == body["proposed_at"]
    assert again["proposed_by"] == "greg@example.test"


def test_the_post_route_refuses_an_approver_with_422_and_writes_nothing(client):
    resp = client.post(
        f"{B}/{UC}/tier/proposal",
        json={"approver": APPROVER, "factor_scores": {"data_sensitivity": 3}},
    )
    assert resp.status_code == 422, resp.text
    assert "a proposal has no approver" in resp.text
    assert client.service.all_proposals().proposals == {}
    assert client.service.all_tier_records().records == {}


@pytest.mark.parametrize("key", list(CLIENT_SUPPLIED_TIER_KEYS))
def test_the_post_route_refuses_a_client_supplied_tier_with_422(client, key):
    resp = client.post(f"{B}/{UC}/tier/proposal", json={key: 1, "factor_scores": {}})
    assert resp.status_code == 422, resp.text
    assert "DERIVED" in resp.text
    assert client.service.all_proposals().proposals == {}


@pytest.mark.parametrize(
    "scores, fragment",
    [
        pytest.param({"made_up_factor": 2}, "unknown factor id", id="unknown-id"),
        pytest.param({"data_sensitivity": 4}, "outside the 1-3 scale", id="over-range"),
        pytest.param({"data_sensitivity": 0}, "outside the 1-3 scale", id="under-range"),
    ],
)
def test_a_bad_score_set_is_422_at_the_model_boundary_and_not_a_500(
    client, scores, fragment
):
    """422, not the service's 400 and certainly not a 500. The boundary refuses it with the
    same function the derive uses."""
    resp = client.post(f"{B}/{UC}/tier/proposal", json={"factor_scores": scores})
    assert resp.status_code == 422, resp.text
    assert fragment in resp.text


@pytest.mark.parametrize("bad", ["nope", "uc-zzzzzzzzzz", "uc-00000000001"])
def test_a_malformed_anchor_is_400_on_the_proposal_write(client, bad):
    """The service's ValueError becomes a 400 - not a 422 (the body is fine) and not a 500."""
    resp = client.post(f"{B}/{bad}/tier/proposal", json={"factor_scores": {}})
    assert resp.status_code == 400, resp.text
    assert "not a use-case anchor" in resp.json()["detail"]


@pytest.mark.parametrize("bad", ["nope", "uc-zzzzzzzzzz"])
def test_a_malformed_anchor_reads_back_as_null_rather_than_an_error(client, bad):
    """A read attempted no lookup, so there is nothing to report as an error - and null is
    the documented "nothing to pre-fill" answer the tier panel already handles."""
    resp = client.get(f"{B}/{bad}/tier/proposal")
    assert resp.status_code == 200, resp.text
    assert resp.json() is None


def test_the_proposer_is_the_header_then_the_body_then_the_unknown_placeholder(client):
    """`audit_actor` returns the literal "unknown", which is TRUTHY - so a bare
    `if actor` would overwrite a usable body actor with the placeholder, which is how a
    store fills up with rows authored by "unknown"."""
    with_header = client.post(
        f"{B}/{UC}/tier/proposal",
        json={"factor_scores": {}, "actor": "body@example.test"},
        headers={"x-user-email": "header@example.test"},
    ).json()
    assert with_header["proposed_by"] == "header@example.test"

    body_only = client.post(
        f"{B}/{UC2}/tier/proposal",
        json={"factor_scores": {}, "actor": "body@example.test"},
    ).json()
    assert body_only["proposed_by"] == "body@example.test", (
        "a caller-supplied actor was overwritten with the 'unknown' placeholder"
    )

    anonymous = client.post(f"{B}/{_uc(9)}/tier/proposal", json={"factor_scores": {}}).json()
    assert anonymous["proposed_by"] == "unknown"


def test_a_proposal_route_call_produces_no_tier_record_and_the_reverse(client):
    """THE SEPARATION, END TO END, BOTH DIRECTIONS.

    This is the same claim as the partition tests in section 4, asserted one layer up
    through the real routes - because the route is where a wiring mistake (both handlers
    calling the same service method) would land, and a service-level test cannot see it.
    """
    client.post(
        f"{B}/{UC}/tier/proposal", json={"factor_scores": _scores(base=3)}
    )
    tier_read = client.get(f"{B}/{UC}/tier").json()
    assert tier_read["approved"] is False, "a proposal satisfied the SIGNED tier read"
    assert tier_read["recorded"] is None
    assert tier_read["recorded_tier"] is None

    client.post(
        f"{B}/{UC2}/tier",
        json={"approver": APPROVER, "factor_scores": _scores(base=3)},
    )
    assert client.get(f"{B}/{UC2}/tier/proposal").json() is None, (
        "a signed record was read back as its own proposal"
    )


def test_the_propose_route_is_operator_gated_and_the_read_is_viewer_gated(rbac_client):
    """STATUS CODES AT THE ROUTE. `Role.VIEWER` is 0 and the check is
    `user_role < min_role`, so a mutating endpoint declared at VIEWER authorizes nothing -
    and the only way to see that is to drive the route with a VIEWER and read the code."""
    viewer = rbac_client(Role.VIEWER)
    refused = viewer.post(f"{B}/{UC}/tier/proposal", json={"factor_scores": {}})
    assert refused.status_code == 403, refused.text
    assert "operator" in refused.json()["detail"].lower()
    assert rbac_client.service.all_proposals().proposals == {}, (
        "a 403 still wrote a proposal"
    )

    # The READ is VIEWER, and the same VIEWER gets it.
    assert viewer.get(f"{B}/{UC}/tier/proposal").status_code == 200

    for role in (Role.OPERATOR, Role.ADMIN):
        allowed = rbac_client(role).post(
            f"{B}/{_uc(role.value + 20)}/tier/proposal", json={"factor_scores": {}}
        )
        assert allowed.status_code == 200, f"{role.name} was refused: {allowed.text}"


def test_the_declared_roles_are_read_off_the_route_source():
    """An AST walk over the SOURCE, not over the live dependency: the behaviour test above
    drives the real checker, and this pins the DECLARED level so a future refactor cannot
    satisfy one without the other."""
    from api.routes import govern_use_case_portfolio as route_mod

    tree = ast.parse(Path(inspect.getfile(route_mod)).read_text(encoding="utf-8"))
    roles: Dict[str, List[str]] = {}
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        found = []
        for call in ast.walk(node.args):
            if (
                isinstance(call, ast.Call)
                and isinstance(call.func, ast.Name)
                and call.func.id == "require_role"
                and call.args
                and isinstance(call.args[0], ast.Attribute)
            ):
                found.append(call.args[0].attr)
        if found:
            roles[node.name] = found

    assert roles["propose_tier"] == ["OPERATOR"], (
        "the proposal write must distinguish the platform's three roles; VIEWER draws no "
        "line"
    )
    assert roles["get_tier_proposal"] == ["VIEWER"]
    # The signing route is unchanged by this work, and must stay OPERATOR.
    assert roles["record_tier"] == ["OPERATOR"]


def test_the_two_proposal_handlers_are_plain_def():
    """Both do blocking DynamoDB, so both must run in the threadpool rather than on the
    event loop. `test_api_route_handlers_are_sync.py` is the module-wide gate; this pins
    the two added here at the point they were added."""
    from api.routes import govern_use_case_portfolio as route_mod

    for fn in (route_mod.propose_tier, route_mod.get_tier_proposal):
        assert not inspect.iscoroutinefunction(fn), f"{fn.__name__} must be a plain def"
