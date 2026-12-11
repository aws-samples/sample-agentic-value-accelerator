"""Scope attribution on the AgentCore fleet: a denied tag read is NOT an absent tag.

The fleet inventory exposes no scope attribution at all, so the business initiative a
runtime's cost and incidents belong to is read from its `ava:use-case-id` resource tag.
`bedrock-agentcore:ListTagsForResource` is currently DENIED for the deployed principal
(verified live: AccessDeniedException), which makes the failure path the DEFAULT path and
these tests the only thing standing between it and a fabricated measurement.

The specific defect being blocked is agent_registry_client.py:332-336's
`except ClientError: tags = {}`. That collapses "we are not allowed to look" into "the
runtime carries no tag", which a dashboard then renders as 36 confidently unattributed
runtimes. Those are opposite facts: one is a clean, actionable measurement, the other is
an IAM gap. So every assertion below is about keeping them apart, plus the three that
follow from it - a tag failure must not touch the inventory's own `live` flag, a runtime
with no ARN must never be guessed at, and the counts must partition the fleet so a
scope-filtered figure cannot silently drop the runtimes it could not attribute.

Stubber rather than a fake client wherever a real API shape is load-bearing, matching
test_govern_agentcore_paging.py. Where ordering across parallel reads would otherwise be
nondeterministic, `_SCOPE_TAG_WORKERS` is monkeypatched to 1 so Stubber's strict response
order is well defined.
"""

import time
from datetime import datetime, timezone

import boto3
import pytest
from botocore.exceptions import ClientError
from botocore.stub import Stubber

import services.govern_agentcore_service as mod
from models.govern_agentcore import (
    SCOPE_TAG_KEY,
    SCOPE_TAGS_ABSENT,
    SCOPE_TAGS_CONFLICT,
    SCOPE_TAGS_DENIED,
    SCOPE_TAGS_ERROR,
    SCOPE_TAGS_INVALID,
    SCOPE_TAGS_NO_ARN,
    SCOPE_TAGS_NOT_FOUND,
    SCOPE_TAGS_NOT_READ,
    SCOPE_TAGS_PRESENT,
    SCOPE_TAGS_SOURCE_NOT_APPLICABLE,
    SCOPE_TAGS_SOURCE_NOT_READ,
    SCOPE_TAGS_SOURCE_READ,
)
from services.govern_agentcore_service import GovernAgentCoreService

NOW = datetime(2026, 9, 30, tzinfo=timezone.utc)
UC = "uc-a1b2c3d4e5"
OTHER_UC = "uc-f6a7b8c9d0"
# Same documentation-only account id the sibling paging test uses; the ARN pattern in the
# service model requires 12 digits.
_FAKE_ACCOUNT = "123456789012"


def _client(service):
    return boto3.client(
        service,
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _arn(i):
    return f"arn:aws:bedrock-agentcore:us-east-1:{_FAKE_ACCOUNT}:runtime/r{i}"


def _runtime(i):
    return {
        "agentRuntimeArn": _arn(i),
        "agentRuntimeId": f"RT{i}",
        "agentRuntimeVersion": "1",
        "agentRuntimeName": f"runtime-{i}",
        "description": f"runtime {i}",
        "lastUpdatedAt": NOW,
        "status": "READY",
    }


def _agent_summary(i):
    """A classic Bedrock Agent summary — note there is no ARN member at all."""
    return {
        "agentId": f"AG{i}",
        "agentName": f"agent-{i}",
        "agentStatus": "PREPARED",
        "updatedAt": NOW,
    }


def _service(bedrock=None, agentcore=None):
    svc = GovernAgentCoreService(region="us-east-1")
    if bedrock is not None:
        svc._bedrock_agent = lambda: bedrock
    if agentcore is not None:
        svc._agentcore = lambda: agentcore
    return svc


@pytest.fixture
def serial_tag_reads(monkeypatch):
    """One worker, so Stubber's strict response order matches sorted ARN order."""
    monkeypatch.setattr(mod, "_SCOPE_TAG_WORKERS", 1)


def _tags(arn, tags):
    return ({"tags": tags}, {"resourceArn": arn})


# --- the present tag: the only path allowed to write the join key ----------------------


def test_a_present_tag_attributes_the_runtime():
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_response("list_agents", {"agentSummaries": []})
    sac.add_response("list_agent_runtimes", {"agentRuntimes": [_runtime(1)]})
    sac.add_response("list_tags_for_resource", *_tags(_arn(1), {SCOPE_TAG_KEY: UC}))

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    agent = result.agents[0]
    assert agent.scope_use_case_id == UC
    assert agent.scope_source == SCOPE_TAGS_PRESENT
    assert agent.scope_live is True
    assert result.scope_tags_live is True
    assert result.scope_tags_source == SCOPE_TAGS_SOURCE_READ
    assert (result.scope_attributed, result.scope_unattributed, result.scope_indeterminate) == (1, 0, 0)
    # The inventory's own caveat field stays clean: an exact fleet count carries no note,
    # and nothing about tags is allowed to leak into it.
    assert result.note is None
    assert result.live is True
    sac.assert_no_pending_responses()


def test_a_uc_id_is_normalised_before_it_becomes_a_join_key():
    """`pk = USECASE#<id>` is an exact lookup, so the stored form has to be canonical."""
    reading = mod._classify_scope_tags({SCOPE_TAG_KEY: f"  {UC.upper()}  "})

    assert reading.use_case_id == UC
    assert reading.source == SCOPE_TAGS_PRESENT


def test_the_tag_key_is_matched_case_insensitively():
    reading = mod._classify_scope_tags({"AVA:Use-Case-Id": UC})

    assert reading.use_case_id == UC


# --- the missing tag: a measured absence, and never a guess ---------------------------


def test_a_missing_tag_is_a_measured_absence_not_a_guess():
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_response("list_agents", {"agentSummaries": []})
    sac.add_response("list_agent_runtimes", {"agentRuntimes": [_runtime(1)]})
    # Tagged, but with governance tags that say nothing about scope.
    sac.add_response("list_tags_for_resource", *_tags(_arn(1), {"agentcore:project-name": "kyc"}))

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    agent = result.agents[0]
    assert agent.scope_use_case_id is None
    assert agent.scope_source == SCOPE_TAGS_ABSENT
    # The read completed, so the absence itself is live data and may render as
    # "unattributed" rather than "unknown".
    assert agent.scope_live is True
    assert result.scope_tags_live is True
    assert (result.scope_attributed, result.scope_unattributed, result.scope_indeterminate) == (0, 1, 0)
    # Nothing may be inferred from the runtime's name, which is the one derivation that
    # would look plausible on a dashboard and be unfalsifiable.
    assert "runtime-1" not in (agent.scope_note or "")
    assert agent.scope_note and SCOPE_TAG_KEY in agent.scope_note


def test_an_empty_tag_value_is_not_an_attribution():
    """`ava:use-case-id=""` is a tag someone half-set, not a use case."""
    reading = mod._classify_scope_tags({SCOPE_TAG_KEY: ""})

    assert reading.use_case_id is None
    assert reading.source == SCOPE_TAGS_INVALID
    assert reading.live is True


def test_a_tag_value_that_is_not_a_uc_id_is_refused_not_coerced():
    """A Foundry slug is a different namespace; writing it into the uc- key invents a join."""
    reading = mod._classify_scope_tags({SCOPE_TAG_KEY: "kyc_banking"})

    assert reading.use_case_id is None
    assert reading.source == SCOPE_TAGS_INVALID
    assert reading.live is True
    assert "kyc_banking" in reading.note          # the operator has to see the typo
    assert "uc-" in reading.note                  # ...and what was expected instead


def test_conflicting_tag_spellings_refuse_to_pick_a_use_case():
    """AWS tag keys are case-sensitive, so two spellings can both be set and disagree.

    Preferring either one silently moves this runtime's spend onto one of two
    initiatives' dashboards, with nothing anywhere recording the coin flip.
    """
    reading = mod._classify_scope_tags({SCOPE_TAG_KEY: UC, "AVA:USE-CASE-ID": OTHER_UC})

    assert reading.use_case_id is None
    assert reading.source == SCOPE_TAGS_CONFLICT
    assert reading.live is True
    assert UC in reading.note and OTHER_UC in reading.note


def test_one_valid_and_one_unusable_spelling_still_refuses():
    reading = mod._classify_scope_tags({SCOPE_TAG_KEY: UC, "Ava:Use-Case-Id": "kyc_banking"})

    assert reading.use_case_id is None
    assert reading.source == SCOPE_TAGS_INVALID


# --- the denial: unknown, and it must stay out of every other bucket ------------------


def test_access_denied_is_unknown_and_is_never_reported_as_no_tags():
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_response("list_agents", {"agentSummaries": []})
    sac.add_response("list_agent_runtimes", {"agentRuntimes": [_runtime(1)]})
    sac.add_client_error("list_tags_for_resource", service_error_code="AccessDeniedException")

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    agent = result.agents[0]
    assert agent.scope_source == SCOPE_TAGS_DENIED
    assert agent.scope_live is False
    # Omission, never a sentinel: not "unknown", not "", nothing a sparse GSI could index.
    assert agent.scope_use_case_id is None
    assert "AccessDeniedException" in agent.scope_note
    assert "list_tags_for_resource" in agent.scope_note
    # The distinction under test, stated twice because both halves have been got wrong:
    assert result.scope_unattributed == 0        # a denial is NOT an absent tag
    assert result.scope_indeterminate == 1       # it is an unknown
    assert result.scope_tags_live is False
    assert SCOPE_TAGS_ABSENT not in (result.scope_tags_note or "")


def test_a_denied_tag_read_does_not_flip_the_inventory_live_flag():
    """The fleet list was genuinely measured. Only the tag dimension degrades."""
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_response("list_agents", {"agentSummaries": [_agent_summary(1)]})
    sac.add_response("list_agent_runtimes", {"agentRuntimes": [_runtime(1)]})
    sac.add_client_error("list_tags_for_resource", service_error_code="AccessDeniedException")

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    assert result.live is True
    assert result.total == 2
    assert result.bedrock_agents == 1 and result.agentcore_runtimes == 1
    assert result.source == "bedrock+agentcore"
    assert result.scope_tags_live is False
    # Two separate triples, two separate notes. The inventory's note must not acquire a
    # tag caveat, or a caller cannot tell which dimension degraded.
    assert "AccessDenied" not in (result.note or "")
    assert "AccessDeniedException" in result.scope_tags_note


def test_scope_notes_never_leak_an_account_id_or_an_arn():
    """These notes are viewer-visible; the ARN they describe names the account."""
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_response("list_agents", {"agentSummaries": []})
    sac.add_response("list_agent_runtimes", {"agentRuntimes": [_runtime(1)]})
    sac.add_client_error("list_tags_for_resource", service_error_code="AccessDeniedException")

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    for text in (result.agents[0].scope_note, result.scope_tags_note):
        assert _FAKE_ACCOUNT not in text
        assert "arn:aws" not in text


def test_a_deleted_runtime_is_its_own_fact_not_a_denial():
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_response("list_agents", {"agentSummaries": []})
    sac.add_response("list_agent_runtimes", {"agentRuntimes": [_runtime(1)]})
    sac.add_client_error("list_tags_for_resource", service_error_code="ResourceNotFoundException")

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    assert result.agents[0].scope_source == SCOPE_TAGS_NOT_FOUND
    assert result.agents[0].scope_live is False
    assert result.scope_indeterminate == 1


def test_a_throttle_is_an_error_not_an_absence():
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_response("list_agents", {"agentSummaries": []})
    sac.add_response("list_agent_runtimes", {"agentRuntimes": [_runtime(1)]})
    sac.add_client_error("list_tags_for_resource", service_error_code="ThrottlingException")

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    assert result.agents[0].scope_source == SCOPE_TAGS_ERROR
    assert result.agents[0].scope_live is False
    assert result.scope_unattributed == 0
    assert "ThrottlingException" in result.agents[0].scope_note


# --- no ARN to read tags on ----------------------------------------------------------


def test_a_bedrock_agent_with_no_arn_is_never_tag_read():
    """ListAgents summaries carry no ARN. That is unknown attribution, not absent."""
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_response("list_agents", {"agentSummaries": [_agent_summary(1)]})
    sac.add_response("list_agent_runtimes", {"agentRuntimes": []})

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    agent = result.agents[0]
    assert agent.arn is None
    # Had a tag read been attempted, the un-stubbed call would have surfaced as
    # tags-error; this value is the proof that nothing was attempted and nothing threw.
    assert agent.scope_source == SCOPE_TAGS_NO_ARN
    assert agent.scope_live is False
    assert agent.scope_use_case_id is None
    assert (result.scope_attributed, result.scope_unattributed, result.scope_indeterminate) == (0, 0, 1)
    assert result.scope_tags_source == SCOPE_TAGS_SOURCE_NOT_APPLICABLE
    assert result.scope_tags_live is False
    assert "no resource ARN" in result.scope_tags_note
    sac.assert_no_pending_responses()


# --- the counts have to partition the fleet ------------------------------------------


def test_counts_partition_the_fleet(serial_tag_reads):
    """attributed + unattributed + indeterminate == total, over all three outcomes at once.

    A scope filter publishes a count read from these buckets. If they do not partition the
    fleet, the difference is a set of runtimes that vanished from every total without
    anything saying so.
    """
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_response("list_agents", {"agentSummaries": [_agent_summary(1)]})
    sac.add_response(
        "list_agent_runtimes", {"agentRuntimes": [_runtime(1), _runtime(2), _runtime(3)]}
    )
    # Sorted ARN order with one worker, so r1 then r2 then r3. The denial goes last on
    # purpose: a denial abandons the rest of the batch, which is its own test below.
    sac.add_response("list_tags_for_resource", *_tags(_arn(1), {SCOPE_TAG_KEY: UC}))
    sac.add_response("list_tags_for_resource", *_tags(_arn(2), {}))
    sac.add_client_error("list_tags_for_resource", service_error_code="AccessDeniedException")

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    assert result.total == 4
    assert result.scope_attributed == 1
    assert result.scope_unattributed == 1
    assert result.scope_indeterminate == 2      # the denied runtime + the ARN-less agent
    assert (
        result.scope_attributed + result.scope_unattributed + result.scope_indeterminate
        == result.total
    )
    by_name = {a.name: a for a in result.agents}
    assert by_name["runtime-1"].scope_use_case_id == UC
    assert by_name["runtime-2"].scope_use_case_id is None
    assert by_name["runtime-3"].scope_use_case_id is None
    # A row that resolved keeps its attribution even though the aggregate degraded.
    assert result.scope_tags_live is False
    sac.assert_no_pending_responses()


def test_no_agent_is_left_on_the_unset_model_default():
    """Every agent must carry a decided `scope_source`; the bare default means nobody looked."""
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_response("list_agents", {"agentSummaries": [_agent_summary(1)]})
    sac.add_response("list_agent_runtimes", {"agentRuntimes": [_runtime(1)]})
    sac.add_response("list_tags_for_resource", *_tags(_arn(1), {SCOPE_TAG_KEY: UC}))

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    assert {a.scope_source for a in result.agents} == {SCOPE_TAGS_PRESENT, SCOPE_TAGS_NO_ARN}
    # An id may only ever accompany a completed read.
    assert all(a.scope_live for a in result.agents if a.scope_use_case_id)


# --- batch behaviour: bounded, abandoned on denial, never dropping a key --------------


class _FakeTagClient:
    """Counts calls and answers with a fixed outcome; no ordering assumptions."""

    def __init__(self, tags=None, error_code=None, delay=0.0):
        self.tags = tags or {}
        self.error_code = error_code
        self.delay = delay
        self.calls = 0

    def list_tags_for_resource(self, resourceArn):  # noqa: N803 — boto3 spelling
        self.calls += 1
        if self.delay:
            time.sleep(self.delay)
        if self.error_code:
            raise ClientError(
                {"Error": {"Code": self.error_code, "Message": "nope"}}, "ListTagsForResource"
            )
        return {"tags": self.tags}


def test_a_denial_abandons_the_rest_of_the_batch_as_not_read():
    """Denial is a property of our IAM, not of one runtime, so stop paying for it.

    Run at the SHIPPED worker count on purpose. An earlier version of this test pinned
    `_SCOPE_TAG_WORKERS` to 1 and asserted `calls < len(arns)`, which 28 of 29 satisfies:
    it passed while the abort it was guarding did nothing under the real configuration,
    because cancelling futures from the collecting thread loses the race against 8 workers
    draining a fast AccessDeniedException. The bound below is the one that has to hold -
    once any worker is refused, no worker starts another call, so only the calls already in
    flight (at most one per worker) go out.

    The honesty requirement is what makes the optimisation safe: the runtimes that were
    never queried report tags-not-read, a DIFFERENT value from the one that was actually
    refused, and every one of them still appears in the batch.
    """
    arns = [_arn(i) for i in range(30)]
    # A per-call delay long enough that all the workers are genuinely in flight together,
    # so this exercises the concurrent path rather than an accidentally serial one.
    fake = _FakeTagClient(error_code="AccessDeniedException", delay=0.01)
    svc = _service(agentcore=fake)

    batch = svc._scope_tag_batch(sorted(arns))

    assert set(batch.by_arn) == set(arns)              # not one runtime dropped
    assert fake.calls <= mod._SCOPE_TAG_WORKERS        # the point of the abort
    sources = {r.source for r in batch.by_arn.values()}
    assert sources <= {SCOPE_TAGS_DENIED, SCOPE_TAGS_NOT_READ}
    assert SCOPE_TAGS_NOT_READ in sources
    assert all(r.live is False for r in batch.by_arn.values())
    assert all(r.use_case_id is None for r in batch.by_arn.values())
    # Never "these runtimes have no tag".
    assert SCOPE_TAGS_ABSENT not in batch.note
    assert "AccessDeniedException" in batch.note


def test_a_fully_denied_batch_note_counts_no_tags_over_runtimes_it_never_read():
    """The aggregate note must not state a measurement in prose either.

    With the fleet's own denominator the note opened "0 of 29 agent(s) with a readable ARN
    carry a ava:use-case-id tag", which is a count of tagged runtimes asserted as fact over
    runtimes nothing looked at. The qualifying sentence that follows does not retract it,
    and a summary line or truncated tooltip may show only the first sentence - so the claim
    has to be absent from the string, not merely contradicted later in it.
    """
    arns = sorted(_arn(i) for i in range(30))
    fake = _FakeTagClient(error_code="AccessDeniedException", delay=0.01)

    batch = _service(agentcore=fake)._scope_tag_batch(arns)

    first_sentence = batch.note.split(". ")[0]
    assert "carry a" not in first_sentence
    assert f"of {len(arns)}" not in batch.note       # the fleet is never the denominator
    assert "no agent's ava:use-case-id attribution is known" in batch.note
    assert "AccessDeniedException" in batch.note
    assert SCOPE_TAGS_ABSENT not in batch.note


def test_the_batch_bound_is_disclosed_rather_than_half_attributing(monkeypatch):
    monkeypatch.setattr(mod, "_SCOPE_TAG_MAX_READS", 2)
    monkeypatch.setattr(mod, "_SCOPE_TAG_WORKERS", 1)
    arns = sorted(_arn(i) for i in range(5))
    fake = _FakeTagClient(tags={SCOPE_TAG_KEY: UC})
    svc = _service(agentcore=fake)

    batch = svc._scope_tag_batch(arns)

    assert fake.calls == 2
    assert set(batch.by_arn) == set(arns)
    read = [a for a in arns if batch.by_arn[a].source == SCOPE_TAGS_PRESENT]
    unread = [a for a in arns if batch.by_arn[a].source == SCOPE_TAGS_NOT_READ]
    assert len(read) == 2 and len(unread) == 3
    assert all(batch.by_arn[a].live is False for a in unread)
    assert "bounded at 2" in batch.note
    # The count is over the two that were read, not the five that were asked for: "2 of 5"
    # would assert that the three runtimes past the bound carry no tag.
    assert "2 of 2 agent(s) whose tags were read" in batch.note
    assert "of 5" not in batch.note


def test_an_empty_batch_says_not_applicable_rather_than_measured():
    batch = _service()._scope_tag_batch([])

    assert batch.by_arn == {}
    assert batch.source == SCOPE_TAGS_SOURCE_NOT_APPLICABLE
    assert "no tag read was attempted" in batch.note


# --- the tag path must not be able to break the inventory -----------------------------


def test_a_tag_path_defect_cannot_break_the_agents_endpoint(monkeypatch):
    def boom(self, arns):
        raise RuntimeError("regression in the tag path")

    monkeypatch.setattr(GovernAgentCoreService, "_scope_tag_batch", boom)
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_response("list_agents", {"agentSummaries": []})
    sac.add_response("list_agent_runtimes", {"agentRuntimes": [_runtime(1)]})

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    assert result.live is True and result.total == 1
    assert result.scope_tags_source == SCOPE_TAGS_SOURCE_NOT_READ
    assert result.agents[0].scope_source == SCOPE_TAGS_NOT_READ
    assert result.agents[0].scope_live is False
    assert result.scope_indeterminate == 1
    assert "RuntimeError" in result.scope_tags_note


def test_an_unreadable_inventory_does_not_claim_a_tag_read():
    ba, ac = _client("bedrock-agent"), _client("bedrock-agentcore-control")
    sba, sac = Stubber(ba), Stubber(ac)
    sba.add_client_error("list_agents", service_error_code="AccessDeniedException")
    sac.add_client_error("list_agent_runtimes", service_error_code="AccessDeniedException")

    with sba, sac:
        result = _service(ba, ac)._fetch_agents()

    assert result.live is False
    assert result.scope_tags_live is False
    assert result.scope_tags_source == SCOPE_TAGS_SOURCE_NOT_READ
    assert (result.scope_attributed, result.scope_unattributed, result.scope_indeterminate) == (0, 0, 0)
    assert "could not be read" in result.scope_tags_note
