"""The AI-service census must never let an unmeasured service read as an empty one.

The census exists to make a POSITIVE claim — "no managed AI resource exists outside
Bedrock in this region" — and a positive claim from a partial read is the most
expensive kind of wrong. So the properties pinned here are the ones that make the
claim refusable:

  * a denied read is UNMEASURED (`resource_count is None`), never zero
  * a service that was never switched on is distinguishable from one that is
    switched on and empty
  * the five status buckets PARTITION the total, so a dropped leg cannot vanish
  * `bedrock_only_supportable` requires COMPLETENESS, not just a zero sum: nine
    zeros and one denial licenses "nine are empty and one is unknown"
  * `live` is a floor and the envelope carries a count, so no single boolean ever
    stands in for ten services
  * the cap and the deadline are disclosed in `note` when they bite

It also re-pins all thirteen result keys against the installed botocore service
model. A wrong result key CANNOT RAISE — `.get("Items", [])` on a response with no
`Items` member yields `[]` — so it degrades to a confident measured zero, which is
this surface's worst possible failure. `tests/test_govern_data_source_probe_keys.py`
covers PROBE_SPECS the same way but cannot reach this registry, because the census
is one probe row standing for thirteen operations.

Stubber validates fixtures against the real response shape, so a fixture missing a
required member fails the TEST with ParamValidationError — that reads like a code
bug and is not one. Account ids are always 123456789012, never a real one.
"""

import boto3
import pytest
from botocore.stub import Stubber

from services import govern_ai_service_census_service as census_mod
from services.govern_ai_service_census_service import (
    _CENSUS,
    GovernAiServiceCensusService,
    excluded_services,
)
from services.govern_assurance_reads import (
    READ_DENIED,
    READ_MEASURED,
    READ_NOT_ENABLED,
    READ_UNMEASURED,
)

ACCOUNT = "123456789012"
REGION = "us-east-1"

#: Empty page per census row, keyed by the row's result key. Built from the registry
#: itself so a new census row cannot be forgotten here.
_EMPTY = {spec.key: [] for spec in _CENSUS}


def _client(service):
    return boto3.client(
        service, region_name=REGION,
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )


class _Harness:
    """Stubs every census client. One Stubber per boto3 service, in registry order."""

    def __init__(self):
        self.svc = GovernAiServiceCensusService(region=REGION)
        self.stubbers: dict[str, Stubber] = {}
        for spec in _CENSUS:
            if spec.service not in self.stubbers:
                c = _client(spec.service)
                self.stubbers[spec.service] = Stubber(c)
                # Pre-seed the service's client pool so `_client` never calls boto3.
                self.svc._clients[spec.service] = c

    def empty_everything(self):
        for spec in _CENSUS:
            self.stubbers[spec.service].add_response(
                _op_name(spec), {spec.key: []}
            )
        return self

    def deny(self, service, code="AccessDeniedException"):
        """Replace this service's queued responses with a denial for each of its rows."""
        return self._replace(service, lambda st, spec: st.add_client_error(
            _op_name(spec), service_error_code=code,
        ))

    def _replace(self, service, action):
        st = Stubber(self.svc._clients[service])
        self.stubbers[service] = st
        for spec in _CENSUS:
            if spec.service == service:
                action(st, spec)
        return self

    def __enter__(self):
        for st in self.stubbers.values():
            st.__enter__()
        return self

    def __exit__(self, *a):
        for st in self.stubbers.values():
            st.__exit__(*a)
        return False


def _op_name(spec) -> str:
    """boto3 method name for a census row, e.g. 'comprehend:ListEndpoints' -> list_endpoints."""
    import re
    op = spec.api.split(":", 1)[1]
    return re.sub(r"(?<!^)(?=[A-Z])", "_", op).lower()


def _run(harness) -> object:
    """Call `_load` directly, bypassing the TTL cache — the same shape as the SCP test."""
    with harness:
        return harness.svc._load()


# --------------------------------------------------------------------------
# Result keys, pinned against the installed service model
# --------------------------------------------------------------------------


@pytest.mark.parametrize("spec", _CENSUS, ids=lambda s: s.api)
def test_every_census_row_reads_a_key_its_operation_returns(spec):
    """The `_p_agentcore_policies` bug, in the census registry.

    That probe read `items` where ListPolicyEngines returns `policyEngines`, so one
    ACTIVE Cedar engine rendered as empty. Nothing raised, because a missing key
    yields []. These thirteen keys are checked against botocore rather than against a
    hand-written fixture, which would just restate whatever the code already reads.
    """
    c = _client(spec.service)
    operation = spec.api.split(":", 1)[1]
    model = c.meta.service_model.operation_model(operation)
    members = set(model.output_shape.members)
    assert spec.key in members, (
        f"{spec.api} reads '{spec.key}', which is not a member of its output shape "
        f"{sorted(members)}. A wrong key does NOT raise — it publishes a measured zero."
    )


@pytest.mark.parametrize("spec", _CENSUS, ids=lambda s: s.api)
def test_every_census_operation_exists(spec):
    """`rekognition:ListProjects` DOES NOT EXIST — the live trap this catches.

    Rekognition Custom Labels projects come from `DescribeProjects`. A `list_projects`
    call raises, which the census would report as `failed` — an unmeasured service
    blamed on the account.
    """
    c = _client(spec.service)
    c.meta.service_model.operation_model(spec.api.split(":", 1)[1])  # raises if absent


def test_polly_list_lexicons_is_not_passed_a_max_results():
    """ListLexicons' ONLY input member is NextToken. A cap raises ParamValidationError,
    which again reads as the account's fault rather than ours."""
    c = _client("polly")
    model = c.meta.service_model.operation_model("ListLexicons")
    assert "MaxResults" not in model.input_shape.members
    import inspect
    src = inspect.getsource(census_mod)
    assert "c.list_lexicons()" in src, "polly:ListLexicons must be called with no arguments"


# --------------------------------------------------------------------------
# None versus zero
# --------------------------------------------------------------------------


def test_a_measured_zero_is_zero_and_not_none():
    """The baseline. Every service answered and every one is empty."""
    result = _run(_Harness().empty_everything())

    assert result.services_measured == result.services_total
    assert all(e.status == READ_MEASURED for e in result.entries)
    # 0, not None — these reads HAPPENED.
    assert all(e.resource_count == 0 for e in result.entries)
    assert result.resources_found == 0
    assert result.live is True


def test_a_denied_read_is_unmeasured_not_zero():
    """A denial must leave `resource_count` at None. A 0 here would assert that a
    service we were refused access to holds nothing."""
    h = _Harness().empty_everything().deny("kendra")
    result = _run(h)

    kendra = [e for e in result.entries if e.service == "kendra"]
    assert kendra, "kendra is no longer in the census registry"
    for e in kendra:
        assert e.status == READ_DENIED
        assert e.resource_count is None       # NOT 0
        assert "AccessDenied" in (e.note or "")
    assert result.services_denied == len(kendra)


def test_a_denial_cannot_support_a_bedrock_only_claim():
    """THE LOAD-BEARING ASSERTION. Twelve zeros and one denial is not "Bedrock-only".

    An unmeasured service cannot be reported as empty, so completeness is required
    even though the measured sum is 0.
    """
    result = _run(_Harness().empty_everything().deny("kendra"))

    assert result.resources_found == 0          # the measured ones really are all zero
    assert result.services_measured < result.services_total
    assert result.bedrock_only_supportable is False
    assert any("unmeasured service cannot be reported as empty" in s
               for s in result.does_not_establish)


def test_a_complete_zero_census_does_support_the_claim():
    """The other side: with every service measured and every one empty, the positive
    claim is licensed and stated."""
    result = _run(_Harness().empty_everything())

    assert result.bedrock_only_supportable is True
    assert any("MEASURED for these services rather than assumed" in s
               for s in result.establishes)


def test_a_nonzero_service_also_refuses_the_claim():
    """Completeness is necessary, not sufficient. One Kendra index and the estate is
    measurably NOT Bedrock-only."""
    # CreatedAt / UpdatedAt / Status are REQUIRED members of IndexConfigurationSummary,
    # and `Id` has a minimum length of 36 (it is a UUID). Stubber validates the fixture
    # against the real shape, so getting either wrong fails the TEST with
    # ParamValidationError — which reads like a code bug and is not one.
    #
    # Worth noting what this proves in passing: botocore DOES enforce string lengths
    # client-side. It does NOT enforce integer ranges, which is why
    # controltower:ListLandingZones(maxResults=5) reached the service and came back as
    # a 400 rather than being caught locally.
    import datetime
    now = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)
    index_id = "11111111-2222-3333-4444-555555555555"   # 36 chars
    h = _Harness()
    for spec in _CENSUS:
        payload = (
            {spec.key: [{"Id": index_id, "Name": "n", "Status": "ACTIVE",
                         "CreatedAt": now, "UpdatedAt": now}]}
            if spec.api == "kendra:ListIndices" else {spec.key: []}
        )
        h.stubbers[spec.service].add_response(_op_name(spec), payload)
    result = _run(h)

    assert result.services_measured == result.services_total
    assert result.resources_found == 1
    assert result.bedrock_only_supportable is False
    assert any("Measured resources outside Bedrock" in s for s in result.establishes)


# --------------------------------------------------------------------------
# Not-enabled versus enabled-and-empty
# --------------------------------------------------------------------------


def test_not_enabled_is_distinguishable_from_enabled_and_empty():
    """Both are non-green and neither is a resource count, but they carry different
    remediations: one is a customer enablement step, the other is nothing to do."""
    enabled_empty = _run(_Harness().empty_everything())
    not_enabled = _run(
        _Harness().empty_everything().deny("qbusiness", code="SubscriptionRequiredException")
    )

    q_empty = [e for e in enabled_empty.entries if e.service == "qbusiness"][0]
    q_off = [e for e in not_enabled.entries if e.service == "qbusiness"][0]

    assert q_empty.status == READ_MEASURED and q_empty.resource_count == 0
    assert q_off.status == READ_NOT_ENABLED and q_off.resource_count is None
    assert q_empty.status != q_off.status
    assert not_enabled.services_not_enabled >= 1
    assert not_enabled.services_measured < enabled_empty.services_measured


def test_an_enablement_gap_wearing_a_denial_code_is_demoted_not_reported_as_iam():
    """Firewall Manager's live shape: AccessDeniedException whose message is actually
    "No default admin could be found". Classifying that as our IAM gap sends an
    operator to fix a policy that is fine.

    Demotion is one-way — DENIED -> NOT_ENABLED — so a false match can only ever cost
    a remediation hint and can never manufacture a measurement.
    """
    from services.govern_assurance_reads import classify_read_error
    from botocore.exceptions import ClientError

    exc = ClientError(
        {"Error": {"Code": "AccessDeniedException",
                   "Message": f"No default admin could be found for account {ACCOUNT} "
                              f"in Region us-east-1"}},
        "ListPolicies",
    )
    status, note = classify_read_error(exc)
    assert status == READ_NOT_ENABLED
    assert status != READ_DENIED
    # And the account id never leaves the backend.
    assert ACCOUNT not in note


def test_a_wrong_result_key_is_reported_failed_rather_than_as_a_zero():
    """The whole point of the module, forced. A response that carries no list member
    under the expected key must be UNMEASURED, not a confident 0."""
    h = _Harness()
    for spec in _CENSUS:
        # Answer every row with a valid-but-empty body that omits the key entirely.
        h.stubbers[spec.service].add_response(_op_name(spec), {})
    result = _run(h)

    assert result.services_measured == 0
    assert result.services_failed == result.services_total
    assert all(e.resource_count is None for e in result.entries)
    assert result.resources_found is None     # None, NOT 0 — nothing was measured
    assert result.live is False
    assert result.bedrock_only_supportable is False


# --------------------------------------------------------------------------
# The envelope: a count, never a boolean
# --------------------------------------------------------------------------


def test_the_status_buckets_partition_the_total():
    """A census whose buckets do not add up to its denominator is how a dropped leg
    disappears instead of being reported."""
    for result in (
        _run(_Harness().empty_everything()),
        _run(_Harness().empty_everything().deny("kendra")),
        _run(_Harness().empty_everything().deny("forecast", code="OptInRequiredException")),
    ):
        total = (
            result.services_measured
            + result.services_denied
            + result.services_not_enabled
            + result.services_failed
            + result.services_unmeasured
        )
        assert total == result.services_total == len(result.entries)


def test_live_is_a_floor_and_never_stands_in_for_the_count():
    """ConnectorCensus's lesson: one working leg must not badge ten services live.

    `live` is True with a single measured service, so the envelope has to carry the
    split — and the note has to say the counts are floors.
    """
    h = _Harness()
    for spec in _CENSUS:
        if spec.service == "kendra":
            h.stubbers[spec.service].add_response(_op_name(spec), {spec.key: []})
        else:
            h.stubbers[spec.service].add_client_error(
                _op_name(spec), service_error_code="AccessDeniedException"
            )
    result = _run(h)

    assert result.live is True                       # the floor
    assert result.services_measured == 1             # the truth
    assert result.services_measured < result.services_total
    assert "FLOOR" in result.note
    assert f"1 of {result.services_total}" in result.note
    assert result.bedrock_only_supportable is False


def test_the_note_names_each_failure_bucket_that_is_non_empty():
    result = _run(_Harness().empty_everything().deny("kendra"))
    assert "denied (IAM)" in result.note
    assert "measured" in result.note


def test_the_single_region_scope_is_always_disclosed():
    """A one-region census can never be an account-wide claim, so it says so whether
    or not it succeeded."""
    result = _run(_Harness().empty_everything())
    assert "SINGLE region" in result.note
    assert REGION in result.note
    assert any("NOT an account-wide claim" in s for s in result.does_not_establish)


def test_resources_found_is_none_when_nothing_was_measured():
    """None means unmeasured; 0 means measured-and-zero. A total of 0 over zero
    measured services would assert an empty estate nobody looked at."""
    h = _Harness()
    for spec in _CENSUS:
        h.stubbers[spec.service].add_client_error(
            _op_name(spec), service_error_code="AccessDeniedException"
        )
    result = _run(h)

    assert result.services_measured == 0
    assert result.resources_found is None    # NOT 0
    assert result.live is False


# --------------------------------------------------------------------------
# The cap and the deadline
# --------------------------------------------------------------------------


def test_the_cap_leaves_the_untouched_services_unmeasured_and_discloses_itself():
    """A cap that bites and is not disclosed turns a floor into a total."""
    original = census_mod._MAX_READS
    census_mod._MAX_READS = 3
    try:
        h = _Harness()
        for spec in _CENSUS[:3]:
            h.stubbers[spec.service].add_response(_op_name(spec), {spec.key: []})
        result = _run(h)
    finally:
        census_mod._MAX_READS = original

    assert result.services_measured == 3
    assert result.services_unmeasured == result.services_total - 3
    # Unmeasured, NOT zero.
    unmeasured = [e for e in result.entries if e.status == READ_UNMEASURED]
    assert unmeasured and all(e.resource_count is None for e in unmeasured)
    assert result.truncated is True
    assert "3-read cap" in result.note
    assert "floor" in result.note
    # And a truncated census can never support the positive claim.
    assert result.bedrock_only_supportable is False


def test_an_untriggered_cap_says_nothing_about_itself():
    """The mirror of the above: a cap that did not bite must not emit a caveat, or
    every response carries a disclosure nobody can act on."""
    result = _run(_Harness().empty_everything())
    assert result.truncated is False
    assert "cap" not in result.note
    assert "floor" not in result.note


def test_the_deadline_is_a_separate_limb_from_the_cap():
    """They bound different failures — the cap bounds a LARGE account, the deadline a
    SLOW one — and a cap alone cannot see the second."""
    from services.govern_assurance_reads import ReadBudget

    budget = ReadBudget(max_items=100, deadline_seconds=-1.0)   # already past deadline
    assert budget.take() is False
    assert budget.deadline_hit is True
    assert budget.cap_hit is False
    assert "deadline" in budget.disclosure()


# --------------------------------------------------------------------------
# The cut
# --------------------------------------------------------------------------


def test_every_excluded_service_carries_a_reason():
    """An undocumented omission is indistinguishable from an oversight, and the next
    reader of a sixteen-name list will otherwise add them back."""
    excluded = excluded_services()
    assert excluded, "the cut must be recorded, not implied"
    for service, reason in excluded.items():
        assert len(reason) > 80, f"{service} has no real reason recorded"


def test_the_excluded_services_are_not_also_in_the_census():
    """A service cannot be both cut and wired."""
    wired = {spec.service for spec in _CENSUS}
    assert not (wired & set(excluded_services())), "a service is both censused and excluded"


def test_the_census_is_not_vacuous():
    """A refactor that empties the registry must fail loudly rather than reporting a
    green run over nothing — the same guard test_govern_data_source_probe_keys.py uses.

    THE FLOORS HERE WERE SLACK, and that was the hole. They read `>= 10` rows and `>= 8`
    services against a registry of 13 rows and 10 services, so THREE census rows could be
    deleted from the service module and every assertion in this file stayed green — while
    silently retiring three parametrized result-key checks, which is the one failure this
    whole file exists to prevent (a wrong or missing key publishes a confident measured
    zero rather than raising). CLAUDE.md's rule applies exactly: a floor can prove a
    breach but never compliance.

    Replaced with an exact pin. The floors are kept as the first two assertions because
    they produce the clearer message when the registry is genuinely gutted."""
    assert len(_CENSUS) >= 10
    assert len({spec.service for spec in _CENSUS}) >= 8
    # Measured 2026-11-09 against the module: 13 rows over 10 distinct services.
    assert len(_CENSUS) == 13, (
        f"the census registry has {len(_CENSUS)} rows, not the 13 this file pins. Each "
        f"row carries its own result-key check, so a removed row removes a test. If the "
        f"change is deliberate, update this pin and the 'thirteen' in the module "
        f"docstring in the same diff."
    )
    assert len({spec.service for spec in _CENSUS}) == 10
    # No duplicate rows: two rows with the same api would both be checked and the count
    # would still balance.
    assert len({spec.api for spec in _CENSUS}) == 13, "duplicate census api"


#: The ten AWS AI services the census actually reads, and the six considered and cut.
#: Pinned by NAME as well as by count, so a swap - one service dropped and another added -
#: is visible rather than netting out to the same total.
CENSUS_SERVICES = frozenset({
    "comprehend", "forecast", "kendra", "personalize", "polly",
    "qbusiness", "rekognition", "textract", "transcribe", "translate",
})
CUT_SERVICES = frozenset({
    "application-signals", "cleanrooms", "controltower", "datazone", "fms", "ram",
})


def test_every_considered_service_is_in_exactly_one_bucket():
    """THE ACCOUNTING IDENTITY: wired + cut == the sixteen services considered.

    This is the independent population the old floors lacked. `_EXCLUDED`'s own comment in
    the service module says "the next person to read a list of sixteen service names will
    otherwise add them" — that sixteen is 10 wired + 6 cut, so the two halves sum to a
    number the source states in prose. Deleting from EITHER bucket breaks the sum, which
    is what makes a deletion visible without anyone maintaining a third list.

    Mirrors the fix CLAUDE.md prescribes for the model module's prose ceiling: every item
    in exactly one list, nothing listed twice, nothing listed that does not exist.
    """
    wired = {spec.service for spec in _CENSUS}
    cut = set(excluded_services())

    assert wired == set(CENSUS_SERVICES), (
        f"the censused services changed: {sorted(wired ^ set(CENSUS_SERVICES))}"
    )
    assert cut == set(CUT_SERVICES), (
        f"the cut services changed: {sorted(cut ^ set(CUT_SERVICES))}"
    )
    # Disjoint (already asserted separately) AND summing to sixteen.
    assert not (wired & cut)
    assert len(wired | cut) == 16, (
        f"{len(wired | cut)} AWS AI services are accounted for, not the sixteen the "
        f"service module's _EXCLUDED comment claims. One was dropped from both buckets, "
        f"or added to neither."
    )


def test_the_module_still_states_the_sixteen_it_accounts_for():
    """The census-in-a-comment guard. That "sixteen" is a MEASUREMENT sitting in prose,
    and a measurement with no expiry date on it is how the 532-of-660 route census rotted
    through six files. Pinned so the number and the registry cannot drift apart."""
    import inspect

    source = inspect.getsource(census_mod)
    wired = {spec.service for spec in _CENSUS}
    total = len(wired | set(excluded_services()))

    assert total == 16
    assert "sixteen" in source, (
        "the _EXCLUDED comment no longer states how many services were considered. It is "
        "the only record that the cut was a decision over a known universe rather than an "
        "oversight — restate it, or point this test at whatever replaced it."
    )


def test_every_cut_service_is_a_real_aws_service_name():
    """A cut recorded under a misspelled service id protects nothing: the next reader
    greps for the real name, finds no reason, and wires it in.

    Checked against the installed botocore rather than a hand-written list, so this is a
    genuinely independent population — and it is the reason CUT_SERVICES above cannot be
    quietly padded with a name that does not exist."""
    import botocore.session

    session = botocore.session.get_session()
    available = set(session.get_available_services())

    unknown = sorted(set(excluded_services()) - available)
    assert unknown == [], (
        f"these cut services are not botocore service ids, so the recorded reason is "
        f"filed under a name nobody will find: {unknown}"
    )
