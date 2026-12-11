"""Gates for the USE-CASE ANCHOR on the compliance-evidence store, and for what
"Evidence package complete" is allowed to mean.

WHAT THIS CLOSES, AND WHAT IT DELIBERATELY DOES NOT
---------------------------------------------------
`models/govern_use_case_gates.py` REQ-18 ("Evidence package complete") is `SIGNAL_NONE`
because, verbatim, "AVA's evidence store is control-scoped, not use-case-scoped:
`GovernComplianceEvidenceService` keys every item on (framework, control id) and carries no
use-case field". `models/govern_use_case_evidence.py` EV-ASR-06 records the SAME gap under
`static_gap_kind=NO_SIGNAL`. `EvidenceItem.scope_use_case_id` plus
`GovernComplianceEvidenceService.use_case_evidence` close the KEY half of both, and these
tests pin that. They also pin, as first-class properties rather than as footnotes, the two
halves the anchor does NOT close - no reachable collector produces measured evidence, and
the store is not durable - because a reader who sees "REQ-18 wired" will otherwise assume
both.

EVERY ASSERTION HERE DEFENDS ONE CLAIM, AND FOR EVERY ONE A CHEAPER WRONG ANSWER IS
AVAILABLE AND IS IMPLEMENTED SOMEWHERE IN THIS REPO OR IN THE PLATFORM IT WAS PORTED FROM:

  * `len(recorded) >= 5` as completeness - the source platform's own check, and the shape
    REQ-18's `threshold=5` carries. A count of what somebody happened to record has its own
    population as its denominator, so five of anything passes it.
  * `0 of 0 = 100%` for a use case that declared no framework - the empty-population pass,
    which `govern_use_case_gates` REQ-19 records in the source: "A use case with NO
    frameworks mapped therefore PASSES: the absence of the mapping is read as the absence of
    the obligation."
  * a denominator shrunk to the frameworks this store happens to cover, so a use case in
    scope of the EU AI Act gets a complete package off SOC 2 alone - a coverage ceiling
    published as completeness.
  * an unreadable store read as "no evidence recorded" - the exact shape of a DENIED tag
    read counted as an untagged agent, and a compliance finding manufactured out of an
    outage.
  * an illustrative worked example counted as evidence, which is what
    `EvidenceStatus.ILLUSTRATIVE` and `provenance` were added to this module to stop.
  * a `complete` verdict resting on a class-level process dict, contradicting
    `STORAGE_NOT_PERSISTED_NOTE` on the same payload that carries it.

NO AWS, AND THE REASON IS NO LONGER STRUCTURAL - IT IS NOW A PROPERTY THESE FIXTURES HAVE TO
EARN. This docstring used to say the service "constructs no boto3 client at all", which was
true until 2026-11-30 and is now false: the per-use-case rows are PUT to
`fsi-control-plane-govern-compliance`. So the old reasoning is recorded and superseded rather
than quietly deleted, because "this file cannot reach AWS" is exactly the kind of inherited
reassurance that stops being checked.

What keeps it hermetic now:

  * `table_name` DEFAULTS EMPTY, so a bare `GovernComplianceEvidenceService(region=...)`
    builds no client and reports `source="memory"`. Every memory-mode case relies on that
    and nothing else.
  * Every table-backed case assigns a `_FakeTable` to `_table`. **`_table` IS THE ATTRIBUTE
    `_get_table` ACTUALLY CONSULTS** - `if self._table is None and self.table_name` - read
    out of the source rather than guessed, and `test_the_patched_table_attribute_is_the_one_
    the_source_consults` asserts it by inspecting the method so a rename cannot leave these
    fixtures silently bypassed.
  * `test_no_fixture_here_builds_a_boto3_resource` patches `aws_clients.resource` to raise,
    so any case that would construct a real client fails loudly instead of being blocked at
    the socket.

That third gate is the one that matters, because `conftest._DynamoDBWriteBlocked` only fires
once a REQUEST is sent - it is a backstop, not a design. The standing failure in this repo is
a test patching a plausible accessor name (`_ddb`, `_dynamo`, `_approvals_table`), patching
NOTHING, reaching the real client and writing to a live table: a run once wrote 251 rows that
way. A patch against a name that does not exist is a no-op that READS AS A PRECAUTION, which
is why the attribute is named here and asserted below rather than assumed.
"""

from __future__ import annotations

import inspect

import pytest
from botocore.exceptions import ClientError

from core import aws_clients, ttl_cache
from core.use_case_declarations import DECLARED_NONE, REGULATORY_FRAMEWORKS
from models.govern_compliance_evidence import (
    ComplianceFramework,
    EvidenceItem,
    EvidencePackageBlocker,
    EvidencePackageVerdict,
    EvidenceType,
    STORAGE_NOT_PERSISTED_NOTE,
    UseCaseEvidenceVerdict,
)
from services.govern_compliance_evidence_service import (
    DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK,
    FRAMEWORK_MAPPINGS,
    UNDECLARABLE_EVIDENCE_FRAMEWORKS,
    GovernComplianceEvidenceService,
)

UC = "uc-0123456789"
OTHER_UC = "uc-abcdef0123"


class _FakeTable:
    """A stand-in for the boto3 Table. Serves back what was put, or fails on command.

    Serves rows rather than accepting writes and forgetting them, so the append-only
    property and the `_to_item` / `_from_item` round trip are exercised for real rather than
    asserted on the write alone - a write-only fake would pass a `_from_item` that cannot
    parse what `_to_item` produces.
    """

    def __init__(self, *, fail_query: bool = False, fail_put: bool = False) -> None:
        self.rows: dict = {}
        self.fail_query = fail_query
        self.fail_put = fail_put
        self.queries = 0
        self.puts = 0

    def put_item(self, Item):  # noqa: N803 - boto3's own parameter name
        self.puts += 1
        if self.fail_put:
            raise ClientError({"Error": {"Code": "AccessDeniedException"}}, "PutItem")
        self.rows[Item["sk"]] = Item

    def query(self, **kwargs):
        self.queries += 1
        if self.fail_query:
            raise ClientError({"Error": {"Code": "AccessDeniedException"}}, "Query")
        return {"Items": list(self.rows.values())}


@pytest.fixture(autouse=True)
def _no_real_aws(monkeypatch):
    """Any fixture here that would build a real boto3 resource fails LOUDLY.

    AUTOUSE AND IN THIS FILE RATHER THAN RELYING ON CONFTEST, because
    `conftest._DynamoDBWriteBlocked` hooks the HTTP transport - it fires once a request is
    sent, which is a backstop. This fires at CONSTRUCTION, so a case that forgot to set
    `_table` is a failure here rather than a near-miss caught one layer down.
    """

    def _refuse(*args, **kwargs):
        raise AssertionError(
            "A test in this file tried to build a real boto3 resource. Every table-backed "
            "case must assign a _FakeTable to `_table` (the attribute `_get_table` "
            "consults); every memory-mode case must leave `table_name` empty."
        )

    monkeypatch.setattr(aws_clients, "resource", _refuse)


@pytest.fixture
def service():
    """A MEMORY-MODE service: `table_name` empty, so no client is built and no table exists.

    Three pieces of shared state are reset, before and after. The account-scoped dict and
    the durable store's in-memory fallback are both class-level, so an earlier case's
    collection would otherwise decide an assertion here; and the TTL cache is keyed on the
    table name, so a snapshot cached by a table-backed case would be served to a
    memory-mode one.
    """
    ttl_cache.clear_all()
    GovernComplianceEvidenceService._evidence_store.clear()
    GovernComplianceEvidenceService._mem_use_case_evidence.clear()
    svc = GovernComplianceEvidenceService(region="us-east-1")
    yield svc
    ttl_cache.clear_all()
    GovernComplianceEvidenceService._evidence_store.clear()
    GovernComplianceEvidenceService._mem_use_case_evidence.clear()


@pytest.fixture
def table():
    return _FakeTable()


@pytest.fixture
def durable_service(service, table):
    """A service whose reads and writes reach a fake DynamoDB table.

    `table_name` and `table_region` are set on the instance rather than through `__init__`
    so the constructor's own two-region refusal stays testable separately - see
    `test_a_table_without_its_own_region_is_refused`. `_table` is assigned directly, which
    is what `_get_table` short-circuits on.
    """
    service.table_name = "test-compliance-table"
    service.table_region = "us-east-2"
    service._table = table
    return service


def _measured_item(
    service: GovernComplianceEvidenceService,
    framework: ComplianceFramework,
    control_id: str,
    use_case_id: str = UC,
) -> EvidenceItem:
    """A measured, anchored item for one control.

    CONSTRUCTED DIRECTLY rather than collected, and that is deliberate: no collector
    reachable from any control mapping returns `provenance="measured"` (see
    `test_no_reachable_collector_can_satisfy_a_control`), so the satisfied and `complete`
    arms are unreachable through `collect_evidence` today. Building the item here is what
    makes those arms testable at all - and the fact that it HAS to be built here is itself
    the finding.
    """
    return EvidenceItem(
        control_mapping_id=service._control_key(framework, control_id),
        evidence_type=EvidenceType.POLICY_CONFIG,
        source="test-fixture",
        provenance="measured",
        scope_use_case_id=use_case_id,
    )


def _put_measured(
    service: GovernComplianceEvidenceService,
    framework: ComplianceFramework,
    control_id: str,
    use_case_id: str = UC,
    *,
    table: "_FakeTable | None" = None,
) -> EvidenceItem:
    """One measured item, into the TABLE when there is one and into the fallback otherwise.

    Routing on the table rather than taking a flag is what lets the same helper build the
    `complete` case and the refused `memory` case from one call site, so the two differ in
    exactly one variable - which store answered - and nothing else."""
    item = _measured_item(service, framework, control_id, use_case_id)
    if table is not None:
        table.put_item(service._to_item(item))
    else:
        GovernComplianceEvidenceService._mem_use_case_evidence[item.evidence_id] = item
    ttl_cache.clear_all()
    return item


def _evidence_for_whole_framework(
    service: GovernComplianceEvidenceService,
    framework: ComplianceFramework,
    use_case_id: str = UC,
    *,
    table: "_FakeTable | None" = None,
) -> None:
    for mapping in FRAMEWORK_MAPPINGS[framework]:
        _put_measured(
            service, framework, mapping.control_id, use_case_id, table=table
        )


# ─────────────────── 1. The anchor exists, is sparse, and is validated ───────────────────


def test_the_item_carries_a_use_case_anchor_and_it_defaults_to_absent():
    """Sparse-OPTIONAL. Null is a FACT here - "collected for the account, not for one use
    case" - which is why the field is not required: making it required would have meant
    inventing an anchor for the whole pre-existing account-scoped corpus."""
    assert "scope_use_case_id" in EvidenceItem.model_fields

    unanchored = EvidenceItem(
        control_mapping_id="soc2#CC6.1",
        evidence_type=EvidenceType.POLICY_CONFIG,
        source="test",
    )
    assert unanchored.scope_use_case_id is None


@pytest.mark.parametrize(
    "raw, expected",
    [
        (UC, UC),
        ("  UC-0123456789  ", UC),  # stripped and lowercased by the shared coercion
        (None, None),
        ("", None),  # blank -> None, never a stored empty string
        ("   ", None),
    ],
)
def test_the_anchor_uses_the_shared_coercion(raw, expected):
    item = EvidenceItem(
        control_mapping_id="soc2#CC6.1",
        evidence_type=EvidenceType.POLICY_CONFIG,
        source="test",
        scope_use_case_id=raw,
    )
    assert item.scope_use_case_id == expected


@pytest.mark.parametrize("raw", ["uc-XYZ", "uc-123", "kyc_banking", "uc-0123456789a", 12345])
def test_a_malformed_anchor_is_refused_on_the_model_never_nulled(raw):
    """REFUSED, not collapsed to None. A nulled reference reads downstream as "no use case"
    and hides the broken pointer permanently, and the caller cannot tell it was dropped."""
    with pytest.raises(Exception) as excinfo:
        EvidenceItem(
            control_mapping_id="soc2#CC6.1",
            evidence_type=EvidenceType.POLICY_CONFIG,
            source="test",
            scope_use_case_id=raw,
        )
    assert "scope_use_case_id" in str(excinfo.value)


def test_the_write_path_refuses_a_malformed_anchor_rather_than_dropping_the_scope(service):
    """The dangerous alternative is falling back to the account-scoped store and returning
    200: the caller is told its use-case collection succeeded while the package stays
    empty, which is "stored, lost, and reported as a successful write"."""
    with pytest.raises(ValueError) as excinfo:
        service.collect_evidence(ComplianceFramework.SOC2, "CC6.1", use_case_id="uc-XYZ")

    assert "not a use-case anchor" in str(excinfo.value)
    # And nothing was written to ANY store: not the account dict, not the table, not the
    # durable store's fallback.
    assert not GovernComplianceEvidenceService._mem_use_case_evidence
    assert not GovernComplianceEvidenceService._evidence_store


def test_the_write_path_stamps_the_anchor_and_puts_one_row_per_item(durable_service, table):
    resp = durable_service.collect_evidence(
        ComplianceFramework.SOC2, "CC6.1", use_case_id=UC
    )

    assert resp.evidence_items
    assert {i.scope_use_case_id for i in resp.evidence_items} == {UC}
    # ONE ROW PER ITEM, keyed by `sort_key`, and the anchor LEADS so a `begins_with` on the
    # use case narrows without reading the partition.
    assert len(table.rows) == len(resp.evidence_items)
    for key in table.rows:
        assert key.startswith(f"{UC}#soc2#CC6.1#ev-")
    # `control_mapping_id` is the identity of the control MAPPING and the anchor does not
    # change it. The four-segment value is a STORE key and stays in the store.
    assert resp.control_mapping_id == "soc2#CC6.1"
    assert {i.control_mapping_id for i in resp.evidence_items} == {"soc2#CC6.1"}
    # Nothing landed in the fallback, because every put succeeded.
    assert not GovernComplianceEvidenceService._mem_use_case_evidence


def test_an_anchored_collection_does_not_touch_the_account_scoped_store(
    durable_service, table
):
    """The two populations must never be counted together. A per-use-case action moving an
    account coverage figure is the "one use case's package satisfied by another's
    artefacts" failure in reverse."""
    durable_service.collect_evidence(ComplianceFramework.SOC2, "CC6.1", use_case_id=UC)

    assert table.rows  # it went somewhere
    assert not GovernComplianceEvidenceService._evidence_store
    assert not durable_service.has_collected_evidence(ComplianceFramework.SOC2, "CC6.1")
    assert (
        durable_service.get_framework_coverage(ComplianceFramework.SOC2).covered_controls
        == 0
    )


def test_the_account_scoped_write_still_carries_no_anchor_and_stays_in_memory(
    durable_service, table
):
    """The existing two-positional-argument call must behave byte-identically, INCLUDING its
    non-durability. The account store is deliberately still process memory - see the
    service's module docstring for the three reasons - so a table being configured must not
    silently start persisting it."""
    resp = durable_service.collect_evidence(ComplianceFramework.SOC2, "CC6.1")

    assert resp.evidence_items
    assert {i.scope_use_case_id for i in resp.evidence_items} == {None}
    assert list(GovernComplianceEvidenceService._evidence_store) == ["soc2#CC6.1"]
    assert table.rows == {}
    assert table.puts == 0
    # And it still discloses itself as not persisted, with the note 13 other cases pin.
    assert resp.persisted is False
    assert resp.note == STORAGE_NOT_PERSISTED_NOTE


def test_the_use_case_id_cannot_be_passed_positionally(service):
    """Keyword-only, so a use case id can never slide into the `control_id` slot - which
    would collect for a control that does not exist and return a GAP."""
    with pytest.raises(TypeError):
        service.collect_evidence(ComplianceFramework.SOC2, "CC6.1", UC)


# ─────────────────── 2. The read is THREE-VALUED about the READ ───────────────────


def test_a_populated_read_reports_recorded(durable_service):
    durable_service.collect_evidence(ComplianceFramework.SOC2, "CC6.1", use_case_id=UC)

    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert pkg.read_verdict is UseCaseEvidenceVerdict.RECORDED
    assert pkg.anchored_item_count == 3
    assert pkg.live is True
    assert pkg.source == "dynamodb"
    assert pkg.durable is True
    assert str(pkg.anchored_item_count) in pkg.observed


def test_an_empty_but_successful_read_is_a_MEASURED_absence(durable_service):
    """`absent`, not `unknown`: the store answered. This is the arm that makes REQ-18
    reportable as a real UNMET rather than as an open question."""
    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert pkg.read_verdict is UseCaseEvidenceVerdict.ABSENT
    assert pkg.anchored_item_count == 0
    assert pkg.live is True
    assert pkg.source == "dynamodb"
    assert "was read and holds no item" in pkg.observed


def test_a_failed_read_is_UNKNOWN_and_never_a_zero(durable_service, table):
    """THE MOST IMPORTANT PROPERTY ON THIS SURFACE, and making the store durable made it
    MORE important rather than less: there is now a network call that can fail where before
    there was a dict that could not. A zero-state here would tell an MRM committee that a
    use case whose evidence was collected last week has none - a compliance finding
    manufactured out of a failed read.

    The failure is injected at `table.query`, which is what `_load_all` calls on the object
    `_get_table` returns. That is the real code path, not a stubbed accessor."""
    table.fail_query = True

    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert table.queries == 1  # it really tried
    assert pkg.read_verdict is UseCaseEvidenceVerdict.UNKNOWN
    assert pkg.package_verdict is EvidencePackageVerdict.INDETERMINATE
    assert pkg.blockers == [EvidencePackageBlocker.READ_FAILED]
    assert pkg.live is False
    assert pkg.source == "unavailable"
    assert pkg.durable is False
    # NULL, not 0: there was nothing to divide by and nothing was measured.
    assert pkg.required_count is None
    assert "UNKNOWN" in pkg.observed
    assert "unreadable store and an empty one are different facts" in pkg.does_not_claim


def test_the_three_read_verdicts_are_three_different_answers(durable_service, table):
    """Pinned side by side, because the whole design is that these are not interchangeable.

    An earlier shape of this surface would have produced `absent` for all three."""
    empty = durable_service.use_case_evidence(
        UC, in_scope_frameworks=["soc2"]
    ).read_verdict
    durable_service.collect_evidence(ComplianceFramework.SOC2, "CC6.1", use_case_id=UC)
    populated = durable_service.use_case_evidence(
        UC, in_scope_frameworks=["soc2"]
    ).read_verdict
    # The table starts refusing AND the fallback is empty (every put above succeeded), so
    # there is nothing to serve and the arm is reached.
    table.fail_query = True
    ttl_cache.clear_all()
    failed = durable_service.use_case_evidence(
        UC, in_scope_frameworks=["soc2"]
    ).read_verdict

    assert [populated, empty, failed] == [
        UseCaseEvidenceVerdict.RECORDED,
        UseCaseEvidenceVerdict.ABSENT,
        UseCaseEvidenceVerdict.UNKNOWN,
    ]
    assert len({populated, empty, failed}) == 3


@pytest.mark.parametrize("raw", ["uc-XYZ", "kyc_banking", "", "uc-123"])
def test_a_malformed_anchor_on_the_read_answers_without_a_lookup(service, raw):
    """`unknown` and `source="invalid-id"`, never `absent`: no lookup was attempted, so
    this is not a statement about whether the use case has any evidence."""
    pkg = service.use_case_evidence(raw, in_scope_frameworks=["soc2"])

    assert pkg.read_verdict is UseCaseEvidenceVerdict.UNKNOWN
    assert pkg.package_verdict is EvidencePackageVerdict.INDETERMINATE
    assert pkg.source == "invalid-id"
    assert pkg.live is False
    assert pkg.required_count is None
    assert "no evidence lookup was attempted" in pkg.observed


def test_one_use_cases_evidence_never_satisfies_another(service):
    """The failure REQ-18's blocker names in its last sentence: "Counting the account's
    whole evidence corpus against a per-use-case threshold would let one use case's package
    be satisfied by another's artefacts"."""
    _evidence_for_whole_framework(service, ComplianceFramework.ISO_42001, use_case_id=UC)

    mine = service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"])
    theirs = service.use_case_evidence(OTHER_UC, in_scope_frameworks=["iso-42001"])

    assert mine.satisfied_count == mine.required_count
    assert theirs.read_verdict is UseCaseEvidenceVerdict.ABSENT
    assert theirs.anchored_item_count == 0
    assert theirs.satisfied_count == 0
    # Same denominator, different numerators. The denominator is NOT the recorded items.
    assert theirs.required_count == mine.required_count


def test_an_unanchored_item_is_invisible_to_every_use_case(service):
    """An item collected for the ACCOUNT must not drift into a use case's package just
    because it exists in the same process."""
    service.collect_evidence(ComplianceFramework.SOC2, "CC6.1")

    pkg = service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert pkg.anchored_item_count == 0
    assert pkg.read_verdict is UseCaseEvidenceVerdict.ABSENT


# ─────────────────── 3. "Complete" has a denominator, or there is no verdict ──────────────
#
# A MUTATION RESULT IS RECORDED HERE ON PURPOSE, because a future reader re-running a
# mutation sweep over this section WILL see survivors and must not read them as holes.
#
# The property "an empty population never reaches a verdict" is guarded at THREE points in
# `use_case_evidence` / `_resolve_scope`, and they are mutually redundant:
#
#   1. `_resolve_scope` routes a crosswalked framework with NO control mappings to
#      `unmappable` (`if framework is None or not FRAMEWORK_MAPPINGS.get(framework)`), so an
#      empty `in_scope` always comes back with a blocker;
#   2. `has_denominator = not blockers and bool(required)` - the `bool(required)` term;
#   3. the `if not blockers and not required` backstop that names the blocker.
#
# Measured 2026-11-30 over 24 single-point mutations plus 5 combined ones: removing any ONE
# of the three leaves this file GREEN, removing any TWO still leaves it green, and removing
# ALL THREE goes RED on `test_an_unmapped_framework_is_treated_as_not_in_the_store`. Adding
# a durable read to that triple produces the full empty-population pass - `0 of 0` published
# as `complete` - and goes red on FOUR cases. (The durability arm was a `STORE_IS_DURABLE`
# constant when that sweep was run and is now derived from the store source, so re-running it
# means switching the fixture to `durable_service` rather than setting a flag.)
#
# So there is no single point whose removal opens the hole, which is exactly what defence in
# depth on a compliance verdict is for. NONE OF THE THREE WAS DELETED TO IMPROVE A MUTATION
# SCORE: deleting a correct guard so a sweep reads better is how a surface loses the
# redundancy that was protecting it. The combined mutation is the proof that the gate fires.


def test_the_denominator_is_the_in_scope_framework_control_set(service):
    """Established from FRAMEWORK_MAPPINGS - code - and the caller's declared scope. NEVER
    from the recorded items: a denominator derived from its own numerator is meaningless."""
    pkg = service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"])

    assert pkg.required_count == len(FRAMEWORK_MAPPINGS[ComplianceFramework.ISO_42001])
    assert pkg.in_scope_frameworks == ["iso-42001"]
    assert len(pkg.required_controls) == pkg.required_count
    # And it does not move when items are recorded.
    service.collect_evidence(ComplianceFramework.ISO_42001, pkg.required_controls[0].control_id, use_case_id=UC)
    assert service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"]).required_count == pkg.required_count


def test_two_frameworks_in_scope_sum_their_control_sets(service):
    pkg = service.use_case_evidence(UC, in_scope_frameworks=["soc2", "iso-42001"])

    assert pkg.required_count == (
        len(FRAMEWORK_MAPPINGS[ComplianceFramework.SOC2])
        + len(FRAMEWORK_MAPPINGS[ComplianceFramework.ISO_42001])
    )


def test_a_duplicated_declaration_does_not_double_the_denominator(service):
    once = service.use_case_evidence(UC, in_scope_frameworks=["soc2"])
    twice = service.use_case_evidence(UC, in_scope_frameworks=["soc2", "SOC2", " soc2 "])

    assert twice.required_count == once.required_count


def test_no_scope_supplied_is_INDETERMINATE_with_a_null_denominator(service):
    """Not `incomplete`. This is a statement about the CALL, not about the use case."""
    pkg = service.use_case_evidence(UC)

    assert pkg.package_verdict is EvidencePackageVerdict.INDETERMINATE
    assert pkg.blockers == [EvidencePackageBlocker.SCOPE_NOT_SUPPLIED]
    assert pkg.required_count is None
    assert pkg.required_controls == []
    assert "no denominator" in pkg.observed


@pytest.mark.parametrize("scope", [[DECLARED_NONE], [], ["none-apply", "  "]])
def test_assessed_none_apply_is_INDETERMINATE_and_emphatically_not_complete(service, scope):
    """THE EMPTY-POPULATION PASS, REFUSED. `0 of 0` is an ABSENT denominator, not a
    satisfied one. `govern_use_case_gates` REQ-19 records this exact defect in the source
    platform: "A use case with NO frameworks mapped therefore PASSES: the absence of the
    mapping is read as the absence of the obligation"."""
    pkg = service.use_case_evidence(UC, in_scope_frameworks=scope)

    assert pkg.package_verdict is EvidencePackageVerdict.INDETERMINATE
    assert pkg.package_verdict is not EvidencePackageVerdict.COMPLETE
    assert pkg.blockers == [EvidencePackageBlocker.NO_FRAMEWORK_IN_SCOPE]
    assert pkg.required_count is None
    assert pkg.satisfied_count == 0


def test_none_apply_is_not_reported_as_a_framework_this_store_cannot_evidence(service):
    """It is a declaration vocabulary member meaning "assessed: none apply", not a
    framework. Listing it as unmappable would send somebody to author control mappings
    for it."""
    pkg = service.use_case_evidence(UC, in_scope_frameworks=[DECLARED_NONE])

    assert pkg.unmappable_frameworks == []
    assert EvidencePackageBlocker.FRAMEWORK_NOT_IN_STORE not in pkg.blockers


def test_a_framework_this_store_cannot_evidence_refuses_the_whole_denominator(service):
    """DOES NOT SHRINK to the frameworks that happen to be mapped. Shrinking it would
    report a use case in scope of the EU AI Act as having a complete package on the
    strength of SOC 2 alone - a coverage ceiling published as completeness."""
    _evidence_for_whole_framework(service, ComplianceFramework.SOC2, use_case_id=UC)

    pkg = service.use_case_evidence(UC, in_scope_frameworks=["soc2", "eu-ai-act"])

    assert pkg.package_verdict is EvidencePackageVerdict.INDETERMINATE
    assert EvidencePackageBlocker.FRAMEWORK_NOT_IN_STORE in pkg.blockers
    assert pkg.unmappable_frameworks == ["eu-ai-act"]
    assert pkg.required_count is None
    # AND the enumeration is empty too, so `len(required_controls)` cannot be read back as
    # the shrunk denominator this test exists to refuse.
    assert pkg.required_controls == []
    assert pkg.satisfied_count == 0
    assert "eu-ai-act" in pkg.observed


def test_an_unmapped_framework_is_treated_as_not_in_the_store(service, monkeypatch):
    """A framework that IS crosswalked but holds no control mappings (the declared state
    `UNMAPPED_FRAMEWORKS` exists for) would otherwise contribute 0 controls and silently
    vanish from the denominator."""
    monkeypatch.setitem(FRAMEWORK_MAPPINGS, ComplianceFramework.ISO_42001, [])

    pkg = service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"])

    assert pkg.package_verdict is EvidencePackageVerdict.INDETERMINATE
    assert pkg.blockers == [EvidencePackageBlocker.FRAMEWORK_NOT_IN_STORE]
    assert pkg.required_count is None


# ─────────────────── 4. The completeness verdict in every state ───────────────────


def test_nothing_recorded_against_a_real_denominator_is_INCOMPLETE(service):
    """A MEASURED shortfall - the store answered and the denominator is established - so
    REQ-18 can report UNMET from real evidence rather than staying unmeasurable."""
    pkg = service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"])

    assert pkg.package_verdict is EvidencePackageVerdict.INCOMPLETE
    assert pkg.blockers == [EvidencePackageBlocker.EVIDENCE_NOT_RECORDED]
    assert pkg.satisfied_count == 0
    assert pkg.required_count == len(FRAMEWORK_MAPPINGS[ComplianceFramework.ISO_42001])


def test_a_partial_package_is_INCOMPLETE_and_publishes_which_controls(
    durable_service, table
):
    framework = ComplianceFramework.ISO_42001
    first = FRAMEWORK_MAPPINGS[framework][0]
    _put_measured(durable_service, framework, first.control_id, table=table)

    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"])

    assert pkg.package_verdict is EvidencePackageVerdict.INCOMPLETE
    assert pkg.satisfied_count == 1
    assert pkg.required_count == len(FRAMEWORK_MAPPINGS[framework])
    satisfied_rows = [row for row in pkg.required_controls if row.satisfied]
    assert [row.control_id for row in satisfied_rows] == [first.control_id]


def test_illustrative_evidence_never_satisfies_a_control(service):
    """A worked example filed under a use case evidences nothing. Counting it would
    reproduce the defect `EvidenceStatus.ILLUSTRATIVE` and `provenance` were added to
    remove, where 11 hardcoded collectors reported SOC 2 controls as evidenced."""
    service.collect_evidence(ComplianceFramework.SOC2, "CC6.1", use_case_id=UC)

    pkg = service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert pkg.anchored_item_count == 3
    assert pkg.measured_item_count == 0
    assert pkg.illustrative_item_count == 3
    assert pkg.satisfied_count == 0
    assert pkg.package_verdict is EvidencePackageVerdict.INCOMPLETE
    assert EvidencePackageBlocker.EVIDENCE_ILLUSTRATIVE_ONLY in pkg.blockers
    row = next(r for r in pkg.required_controls if r.control_id == "CC6.1")
    assert row.satisfied is False
    assert row.illustrative_item_count == 3
    assert row.measured_item_count == 0


def test_an_expired_measured_item_does_not_satisfy_a_control(durable_service, table):
    """Evidence that WAS evidence. Counted separately from illustrative, because the fix is
    a re-collection rather than a better collector.

    Written through `_to_item` and read back through `_from_item`, so this also proves the
    expiry survives the round trip - `validity_period_days` has to come back off `data` or a
    stale row would silently re-qualify as current."""
    framework = ComplianceFramework.ISO_42001
    first = FRAMEWORK_MAPPINGS[framework][0]
    stale = _measured_item(durable_service, framework, first.control_id)
    stale = stale.model_copy(update={"validity_period_days": -1})
    table.put_item(durable_service._to_item(stale))
    ttl_cache.clear_all()

    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"])

    assert pkg.anchored_item_count == 1
    assert pkg.expired_item_count == 1
    assert pkg.measured_item_count == 0
    assert pkg.satisfied_count == 0
    assert pkg.package_verdict is EvidencePackageVerdict.INCOMPLETE


def test_every_control_satisfied_in_MEMORY_is_still_not_COMPLETE(service):
    """THE REFUSAL, AND IT SURVIVED THE STORE BECOMING DURABLE - which is the point of
    keeping it. `STORAGE_NOT_PERSISTED_NOTE` ends "Do not treat this as a durable or
    auditable record"; letting REQ-18 report MET off a class-level process dict would
    contradict that sentence on the same payload that carries it. A governance verdict that
    differs between two workers and evaporates on restart is worse than an honest
    UNMEASURABLE.

    `service` is the MEMORY-MODE fixture: no table is configured, so these rows are in
    `_mem_use_case_evidence` and the snapshot's source is `memory`. Identical evidence, one
    variable changed from the `complete` case below."""
    _evidence_for_whole_framework(service, ComplianceFramework.ISO_42001)

    pkg = service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"])

    assert pkg.satisfied_count == pkg.required_count
    assert pkg.source == "memory"
    assert pkg.durable is False
    assert pkg.persisted is False
    assert pkg.live is False
    assert pkg.package_verdict is EvidencePackageVerdict.INDETERMINATE
    assert pkg.package_verdict is not EvidencePackageVerdict.COMPLETE
    assert pkg.blockers == [EvidencePackageBlocker.STORE_NOT_DURABLE]
    # And it says WHICH of the two non-durable causes applies, because they need different
    # fixes: an absent setting is not an outage.
    assert "no compliance table is configured" in pkg.note.lower()


def test_the_same_evidence_from_the_TABLE_is_COMPLETE(durable_service, table):
    """THE OTHER SIDE OF THE REFUSAL, and the one variable that differs from the case above
    is WHICH STORE ANSWERED. Nothing about the evidence changes - same framework, same
    controls, same measured items, built by the same helper.

    This is what the durability work bought: `complete` is now reachable, so REQ-18 is
    wirable the day a collector can produce measured evidence. `durable` is derived from
    `source`, not from a constant somebody can flip."""
    _evidence_for_whole_framework(
        durable_service, ComplianceFramework.ISO_42001, table=table
    )

    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"])

    assert pkg.package_verdict is EvidencePackageVerdict.COMPLETE
    assert pkg.blockers == []
    assert pkg.source == "dynamodb"
    assert pkg.durable is True
    assert pkg.persisted is True
    assert pkg.live is True
    assert pkg.satisfied_count == pkg.required_count
    # The durable note, NOT the not-persisted one - emitting the latter beside a table read
    # would be a false disclosure.
    assert "durable compliance table" in pkg.note
    assert STORAGE_NOT_PERSISTED_NOTE not in pkg.note
    # And it still concedes what durability does NOT buy.
    assert "no hash chain" in pkg.note


def test_an_unavailable_read_with_fallback_rows_is_served_and_refused(
    durable_service, table
):
    """THREE STORE STATES, NOT TWO, and this is the third. A configured table that REFUSED
    the write leaves rows this process can see: they are REAL and NOT DURABLE, which are
    two true things where collapsing them would be one false one.

    `source` stays `unavailable` rather than being relabelled `memory`. That is the one
    thing deliberately NOT copied from `GovernUseCaseArtefactService._signal_from`, which
    does collapse it - reporting `memory` for a table that was configured and failed
    conflates an absent SETTING with an OUTAGE, and the two need different fixes."""
    table.fail_put = True
    resp = durable_service.collect_evidence(
        ComplianceFramework.SOC2, "CC6.1", use_case_id=UC
    )
    table.fail_query = True
    ttl_cache.clear_all()

    assert resp.persisted is False
    assert "NOT PERSISTED" in resp.note
    assert "did not accept 3 of 3" in resp.note

    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    # The rows are SERVED - this process can see what it just wrote.
    assert pkg.read_verdict is UseCaseEvidenceVerdict.RECORDED
    assert pkg.anchored_item_count == 3
    # ...and they are not durable, so the package cannot be complete.
    assert pkg.source == "unavailable"
    assert pkg.durable is False
    assert pkg.persisted is False
    assert pkg.live is False
    assert pkg.package_verdict is not EvidencePackageVerdict.COMPLETE


def test_a_write_the_process_made_is_visible_to_its_very_next_read(durable_service, table):
    """The property the union merge exists for, stated as its own case because it is the
    defect `GovernUseCaseArtefactService._load_all` records at length: without it a POST
    returns an item and the immediate GET denies it, and the two responses contradict each
    other inside one request cycle."""
    table.fail_put = True
    durable_service.collect_evidence(ComplianceFramework.SOC2, "CC6.1", use_case_id=UC)
    # The table can be READ fine; only the write failed. The fallback rows must still show.
    ttl_cache.clear_all()

    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert pkg.anchored_item_count == 3
    assert pkg.read_verdict is UseCaseEvidenceVerdict.RECORDED
    # Read from the table, which answered - but the rows came from the fallback, so this is
    # a `dynamodb` source holding non-durable rows. The package still cannot be complete
    # because no control is satisfied (every item is illustrative), which is why this case
    # asserts visibility rather than the verdict.
    assert pkg.source == "dynamodb"


def test_completeness_is_not_a_count_of_recorded_items(durable_service, table):
    """REQ-18 carries `threshold=5` from the source platform, whose check was a bare count
    of recorded artefacts. Nine measured items for ONE control of seven must not read as a
    complete package."""
    for _ in range(9):
        _put_measured(
            durable_service, ComplianceFramework.SOC2, "CC6.1", table=table
        )

    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert pkg.anchored_item_count >= 5
    assert pkg.measured_item_count >= 5
    assert pkg.satisfied_count == 1  # nine items, ONE control
    assert pkg.package_verdict is EvidencePackageVerdict.INCOMPLETE


@pytest.mark.parametrize(
    "scope",
    [
        None,
        [],
        [DECLARED_NONE],
        ["soc2"],
        ["soc2", "eu-ai-act"],
        ["eu-ai-act"],
        ["ffiec"],
        ["iso-42001", "nist-ai-rmf"],
        ["not-a-framework-at-all"],
    ],
)
@pytest.mark.parametrize("durable", [False, True])
def test_complete_implies_a_real_denominator_fully_satisfied(
    service, table, scope, durable
):
    """AN ACCOUNTING IDENTITY over every scope shape, rather than one example each.

    `complete` is allowed ONLY when there is a non-null, non-zero denominator, every control
    in it is satisfied, and the store is durable. Written as an implication so a new arm
    added to `use_case_evidence` cannot reach `complete` by a route nobody tested - which is
    how a `0 of 0` pass gets in.

    `durable` is varied by SWITCHING STORES rather than by setting a flag, which is what the
    constant becoming a property of the read means in practice: the only way to get a
    durable answer is for the table to have answered."""
    if durable:
        service.table_name = "test-compliance-table"
        service.table_region = "us-east-2"
        service._table = table
    _evidence_for_whole_framework(
        service, ComplianceFramework.SOC2, table=table if durable else None
    )

    pkg = service.use_case_evidence(UC, in_scope_frameworks=scope)

    if pkg.package_verdict is EvidencePackageVerdict.COMPLETE:
        assert pkg.required_count is not None
        assert pkg.required_count > 0
        assert pkg.satisfied_count == pkg.required_count
        assert pkg.durable is True
        assert pkg.blockers == []
        assert pkg.unmappable_frameworks == []
    else:
        assert pkg.blockers != []
    # And a null denominator can NEVER be a complete package, whatever else is true.
    if pkg.required_count is None:
        assert pkg.package_verdict is not EvidencePackageVerdict.COMPLETE
        assert pkg.required_controls == []


def test_the_blockers_list_is_empty_exactly_when_the_verdict_is_complete(service, table):
    """An accounting property rather than two independent fields: a `complete` beside a
    blocker, or an `incomplete` with nothing named, are both unreadable."""
    _evidence_for_whole_framework(service, ComplianceFramework.ISO_42001)
    not_durable = service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"])

    # Same evidence, promoted into the table so the read becomes durable.
    for item in list(GovernComplianceEvidenceService._mem_use_case_evidence.values()):
        table.put_item(service._to_item(item))
    GovernComplianceEvidenceService._mem_use_case_evidence.clear()
    service.table_name = "test-compliance-table"
    service.table_region = "us-east-2"
    service._table = table
    ttl_cache.clear_all()
    durable = service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"])

    assert not_durable.package_verdict is not EvidencePackageVerdict.COMPLETE
    assert not_durable.blockers != []
    assert durable.package_verdict is EvidencePackageVerdict.COMPLETE
    assert durable.blockers == []


# ─────────────────── 5. The two blockers the anchor does NOT close ───────────────────


def test_no_reachable_collector_can_satisfy_a_control(service):
    """THE SECOND BLOCKER, DERIVED BY RUNNING THE COLLECTORS. The measured collectors and
    the mapped collectors are DISJOINT sets, so `collect_evidence` cannot satisfy any
    control today, whatever anchor it is given.

    THE FIRST VERSION OF THIS GATE WAS UNFAILABLE AND IT IS RECORDED HERE RATHER THAN
    TIDIED AWAY. It counted `provenance="measured"` over `inspect.getsource(...)` and
    asserted the count was 1 - which is 3, because the string also appears in
    `use_case_evidence`'s own docstring and in `_collect_killswitch_evidence`'s. That is the
    failure this repo has recorded three times: a source assertion satisfied by the COMMENT
    that describes the line. Deleting the only measured collector would have left the count
    at 2 and the test green on the wrong side.

    The population here is BEHAVIOURAL: every `EvidenceType` is put through the dispatcher
    and the provenance of what comes back is read. A collector cannot lie about that, and
    the day a measured collector is mapped this goes red - at which point this surface can
    satisfy controls and the docstring above is what has to change.

    No AWS: every collector reads an in-process AVA module or returns a literal stub, which
    is why this can be run at all (verified by `api/routes/govern_compliance_evidence`,
    which records that the service builds no boto3 client)."""
    any_mapping = FRAMEWORK_MAPPINGS[ComplianceFramework.SOC2][0]
    measured_types = set()
    for evidence_type in EvidenceType:
        item = service._collect_evidence_by_type(evidence_type, any_mapping)
        if item is not None and item.provenance == "measured":
            measured_types.add(evidence_type)

    mapped_types = {
        t
        for mappings in FRAMEWORK_MAPPINGS.values()
        for m in mappings
        for t in m.evidence_types
    }

    assert measured_types == {EvidenceType.KILLSWITCH_STATUS}, (
        "The set of EvidenceTypes with a `measured` collector changed. Re-derive whether "
        "any control mapping now reaches one; if so, this surface can satisfy controls and "
        "the blocker note in _BLOCKER_NOTES is stale."
    )
    assert not (measured_types & mapped_types), (
        f"A measured collector is now mapped: {sorted(t.value for t in measured_types & mapped_types)}. "
        "EVIDENCE_NOT_RECORDED's note claims collecting cannot satisfy a control, and that "
        "claim is now false."
    )


def test_a_collected_package_reports_the_platform_gap_rather_than_only_outstanding_work(
    service,
):
    """An operator told only "evidence not recorded" would collect it and get nowhere,
    because every reachable collector returns a worked example. The note names that so
    nobody is sent on an errand that cannot succeed, and it names the gate that keeps the
    fact true rather than asking the reader to trust the sentence."""
    pkg = service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert EvidencePackageBlocker.EVIDENCE_NOT_RECORDED in pkg.blockers
    assert "WILL NOT CURRENTLY SATISFY" in pkg.note
    assert "killswitch_status" in pkg.note
    assert "test_the_killswitch_collector_is_still_unreferenced_by_the_dispatcher" in pkg.note


def test_every_memory_mode_response_carries_the_not_persisted_caveat(service):
    """On EVERY memory-mode arm, as every other non-durable response in this module does -
    including the ones where nothing was read, which are the ones most likely to be quoted
    as "no evidence"."""
    for pkg in [
        service.use_case_evidence(UC, in_scope_frameworks=["soc2"]),
        service.use_case_evidence(UC),
        service.use_case_evidence(UC, in_scope_frameworks=[DECLARED_NONE]),
    ]:
        assert pkg.persisted is False
        assert pkg.durable is False
        assert STORAGE_NOT_PERSISTED_NOTE in (pkg.note or "")
        assert pkg.does_not_claim


def test_a_durable_response_does_NOT_carry_the_not_persisted_caveat(durable_service):
    """THE INVERSE, AND IT IS A FALSE-DISCLOSURE GATE RATHER THAN A COSMETIC ONE. Emitting
    "Evidence is held in PROCESS MEMORY only ... not in a database" beside a row that came
    out of DynamoDB is a false statement about this platform's own storage, published on an
    auditor-facing payload. The durable note is substituted, not appended."""
    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert pkg.source == "dynamodb"
    assert pkg.persisted is True
    assert STORAGE_NOT_PERSISTED_NOTE not in (pkg.note or "")
    assert "durable compliance table" in (pkg.note or "")


@pytest.mark.parametrize("raw", ["kyc_banking", "uc-XYZ"])
def test_a_no_lookup_arm_makes_no_storage_claim_in_either_direction(durable_service, raw):
    """A malformed anchor consults NO store, so neither storage note belongs on it. The
    not-persisted note would be false when a table is configured; the durable note would be
    very much worse, because it would attach the table's credibility to a refusal."""
    pkg = durable_service.use_case_evidence(raw, in_scope_frameworks=["soc2"])

    assert pkg.source == "invalid-id"
    assert pkg.durable is False
    assert pkg.persisted is False
    assert STORAGE_NOT_PERSISTED_NOTE not in (pkg.note or "")
    assert "durable compliance table" not in (pkg.note or "")
    assert "No store was consulted" in (pkg.note or "")


def test_the_does_not_claim_sentence_refuses_the_three_over_readings(service):
    """`does_not_claim` is a REQUIRED field, not an optional caveat: a verdict without it is
    the one that gets rendered as a passing control."""
    pkg = service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    text = pkg.does_not_claim
    assert "adequate" in text          # not a quality judgement
    assert "identical whichever use case" in text  # the anchor is not a use-case fact
    assert "process-memory dict" in text           # not durable


# ─────────────────── 6. The crosswalk is small, declarable and derived ──────────────


def test_every_crosswalk_key_is_a_declarable_framework_term():
    """A key no declaration could ever match would sit there looking like coverage and
    contribute nothing. Refused at import too; asserted here so the refusal is visible."""
    assert set(DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK) <= set(REGULATORY_FRAMEWORKS)
    assert DECLARED_NONE not in DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK


def test_no_two_declaration_terms_map_to_one_framework():
    """That framework's controls would enter a use case's denominator twice, which makes a
    package look LESS complete - so nobody would chase it."""
    values = list(DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK.values())
    assert len(set(values)) == len(values)


def test_the_undeclarable_list_is_derived_from_the_enum_and_the_crosswalk():
    """A hand-kept list here would let a framework fall out of both and be invisible. The
    coverage limit this publishes is real: this store's per-use-case reach is strictly
    smaller than its account-wide reach."""
    crosswalked = set(DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK.values())

    assert set(UNDECLARABLE_EVIDENCE_FRAMEWORKS) == {
        f.value for f in ComplianceFramework if f not in crosswalked
    }
    # Exhaustive both ways: every framework is either declarable or named here, never both
    # and never neither.
    assert len(UNDECLARABLE_EVIDENCE_FRAMEWORKS) + len(crosswalked) == len(
        list(ComplianceFramework)
    )
    for value in UNDECLARABLE_EVIDENCE_FRAMEWORKS:
        assert value not in DECLARED_FRAMEWORK_TO_EVIDENCE_FRAMEWORK


def test_an_undeclarable_framework_cannot_enter_a_denominator(service):
    """Not by naming its own id as a declaration term, which is the plausible mistake: the
    crosswalk is keyed on the DECLARATION vocabulary, and `ffiec` is not in it."""
    for value in UNDECLARABLE_EVIDENCE_FRAMEWORKS:
        pkg = service.use_case_evidence(UC, in_scope_frameworks=[value])
        assert pkg.required_count is None
        assert pkg.package_verdict is EvidencePackageVerdict.INDETERMINATE
        assert pkg.unmappable_frameworks == [value]


def test_every_blocker_has_a_published_sentence(service):
    """TOTAL over the enum. A blocker with no sentence would publish a bare token on a
    compliance response, which is the shrug the three-state vocabulary exists to replace -
    and a `.get(..., "")` default would do it silently. Refused at import; asserted here
    because the import-time check cannot be seen from a test report."""
    from services import govern_compliance_evidence_service as svc_mod

    for blocker in EvidencePackageBlocker:
        assert blocker in svc_mod._BLOCKER_NOTES
        assert svc_mod._BLOCKER_NOTES[blocker].strip()


# ─────────────────── 7. The durable store itself ───────────────────


def test_a_table_without_its_own_region_is_refused():
    """THE SINGLE MOST DANGEROUS MISTAKE AVAILABLE HERE, refused at construction rather
    than defaulted.

    `region` is the GOVERNED fleet's region; the compliance table is CONTROL-PLANE
    infrastructure in a different one. Local compose sets those to us-east-1 and us-east-2,
    so defaulting one to the other reads a DIFFERENT REGION'S table of the same name - and a
    wrong-region DynamoDB read does not come back empty, it comes back with a plausible,
    self-consistent, completely wrong answer. This repo has already lost a whole pass to
    exactly that on this table family, where two regions held byte-identical item ids and a
    Scan of the wrong one returned rows that looked like the right answer.

    A silent fallback is what would make that happen without a symptom, so there is none."""
    with pytest.raises(ValueError) as excinfo:
        GovernComplianceEvidenceService(region="us-east-1", table_name="some-table")

    message = str(excinfo.value)
    assert "table_region" in message
    assert "wrong-region read" in message


def test_no_table_means_no_client_and_an_honest_memory_source(service):
    """`table_name` empty selects the in-memory path and says so, rather than pretending.

    The autouse `_no_real_aws` fixture would fail this case loudly if a client were built,
    which is what makes "no client" an assertion here rather than an assumption."""
    assert service.table_name == ""
    assert service._get_table() is None
    assert service._table is None

    pkg = service.use_case_evidence(UC, in_scope_frameworks=["soc2"])
    assert pkg.source == "memory"
    assert pkg.durable is False


def test_the_patched_table_attribute_is_the_one_the_source_consults():
    """THE GATE ON THE FIXTURES, and the reason it exists is a measured incident.

    Every table-backed case here assigns `_table`. If `_get_table` were renamed to consult
    something else, those assignments would become NO-OPS THAT READ AS PRECAUTIONS: the
    fixtures would look careful, a real client would be built, and `conftest`'s transport
    guard would be the only thing between this file and a live table - which is exactly how
    a run once wrote 251 rows into the live govern-audit table.

    So the attribute name is asserted against the source of the method that consults it,
    rather than trusted."""
    source = inspect.getsource(GovernComplianceEvidenceService._get_table)

    assert "self._table" in source
    assert "self.table_name" in source
    # Built against the TABLE region, never the governed one.
    assert "self.table_region" in source
    assert 'aws_clients.resource("dynamodb", self.region)' not in source


def test_no_fixture_here_builds_a_boto3_resource(durable_service, table):
    """Proves the autouse refusal is actually in force, rather than being a fixture nobody
    exercises. A guard that is never reached is indistinguishable from one that is wrong."""
    durable_service.collect_evidence(ComplianceFramework.SOC2, "CC6.1", use_case_id=UC)
    durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert table.puts == 3
    assert table.queries >= 1
    with pytest.raises(AssertionError, match="real boto3 resource"):
        aws_clients.resource("dynamodb", "us-east-2")


def test_the_sort_key_leads_with_the_anchor(durable_service):
    """So a `begins_with` Query can narrow to ONE USE CASE without reading the partition.

    Framework-first would have made the only cheap narrowing "one framework across every
    use case", which is the account-scoped question this partition does not exist to
    answer."""
    item = _measured_item(durable_service, ComplianceFramework.SOC2, "CC6.1")

    key = GovernComplianceEvidenceService.sort_key(item)

    assert key.startswith(f"{UC}#")
    assert key == f"{UC}#soc2#CC6.1#{item.evidence_id}"
    # Four segments, so two collections for one control are two rows rather than an
    # overwrite - which would be an unaudited deletion of evidence now rows are durable.
    assert len(key.split("#")) == 4


def test_the_row_carries_the_anchor_through_scope_item_attrs(durable_service):
    """The promoted attribute is named `scope_use_case_id` - the name the scope GSI is keyed
    on and the name every other scoped store writes - and it comes from the shared helper
    rather than a literal, so the sparse rule has one owner."""
    from core.use_case_scope import scope_item_attrs

    item = _measured_item(durable_service, ComplianceFramework.SOC2, "CC6.1")
    row = durable_service._to_item(item)

    assert row["pk"] == GovernComplianceEvidenceService.PK_USE_CASE_EVIDENCE
    assert row["scope_use_case_id"] == UC
    assert scope_item_attrs(UC) == {"scope_use_case_id": UC}
    assert scope_item_attrs(None) == {}
    assert scope_item_attrs("") == {}

    # SPARSENESS ASSERTED ON THE ROW `_to_item` ACTUALLY BUILDS, not just on the helper in
    # isolation - that is what makes a literal `{"scope_use_case_id": item.scope_use_case_id}`
    # in its place a FAILING change rather than an invisible one. An unanchored item must
    # produce a row with NO such key: boto3 serialises `None` as a DynamoDB NULL, which is a
    # STORED VALUE that makes an unattributed row look like one attributed to nothing in
    # particular, and which makes DynamoDB reject the entire PutItem once a GSI is keyed on
    # the attribute.
    unanchored = EvidenceItem(
        control_mapping_id="soc2#CC6.1",
        evidence_type=EvidenceType.POLICY_CONFIG,
        source="test-fixture",
    )
    assert "scope_use_case_id" not in durable_service._to_item(unanchored)


def test_the_partition_key_does_not_collide_with_the_attestation_store():
    """`GovernComplianceService` already owns `COMPLIANCE#<framework>` and
    `EVIDENCE#<framework>#<control>` on this SAME table, and its `framework_id` comes from
    the 15-framework compliance CATALOG - whose ids overlap in spelling with this module's
    `ComplianceFramework` for `nist-ai-rmf` and `iso-42001` while using a completely
    different control-id namespace.

    So `EVIDENCE#...` here would have been a collision, not a convention, and a subtle one:
    two writers, one partition prefix, two control vocabularies. That is the divergence
    `ComplianceFramework`'s own docstring records as having already produced three
    unresolvable stored attestations."""
    pk = GovernComplianceEvidenceService.PK_USE_CASE_EVIDENCE

    assert not pk.startswith("EVIDENCE")
    assert not pk.startswith("COMPLIANCE")
    assert "#" not in pk  # one literal partition, so no prefix can be shared by accident


def test_promoted_attributes_are_write_only_and_the_read_uses_data_alone(durable_service):
    """A promoted copy must never become a second, divergent source of truth.

    Proven by CORRUPTING the promoted columns and showing the rehydrated item ignores them -
    a shape assertion on `_to_item` alone would pass even if `_from_item` read the promoted
    copies."""
    item = _measured_item(durable_service, ComplianceFramework.SOC2, "CC6.1")
    row = durable_service._to_item(item)
    row["provenance"] = "illustrative"
    row["scope_use_case_id"] = OTHER_UC
    row["evidence_type"] = EvidenceType.ACCESS_LOG.value

    back = durable_service._from_item(row)

    assert back is not None
    assert back.provenance == "measured"
    assert back.scope_use_case_id == UC
    assert back.evidence_type is EvidenceType.POLICY_CONFIG


def test_an_unparseable_row_is_counted_and_does_not_take_out_the_read(
    durable_service, table
):
    """One bad row must not blank a compliance surface, and the count is PUBLISHED rather
    than swallowed - for an evidence store an unparseable record is itself a finding."""
    first_control = FRAMEWORK_MAPPINGS[ComplianceFramework.ISO_42001][0].control_id
    _put_measured(
        durable_service, ComplianceFramework.ISO_42001, first_control, table=table
    )
    table.rows[f"{UC}#iso-42001#X#ev-broken"] = {
        "pk": GovernComplianceEvidenceService.PK_USE_CASE_EVIDENCE,
        "sk": f"{UC}#iso-42001#X#ev-broken",
        "data": "{not valid json",
    }
    ttl_cache.clear_all()

    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["iso-42001"])

    assert pkg.unparseable == 1
    assert pkg.anchored_item_count == 1  # the good row still came through
    assert pkg.satisfied_count == 1
    assert pkg.source == "dynamodb"
    assert "could not be parsed" in (pkg.note or "")


def test_the_write_is_append_only(durable_service, table):
    """Re-collecting a control ADDS rows beside the existing ones.

    The process dict this replaced REPLACED the list at its key, which was tolerable while
    nothing survived a restart and is an unaudited deletion of evidence once rows are
    durable."""
    durable_service.collect_evidence(ComplianceFramework.SOC2, "CC6.1", use_case_id=UC)
    first = set(table.rows)
    durable_service.collect_evidence(ComplianceFramework.SOC2, "CC6.1", use_case_id=UC)

    assert len(table.rows) == 2 * len(first)
    assert first < set(table.rows)  # strict subset: nothing removed or overwritten


def test_a_failed_read_is_never_cached(durable_service, table):
    """`should_cache=lambda r: r.live` is the honesty hook. One transient DynamoDB failure
    must not pin the whole surface to "unreadable" for a TTL window."""
    table.fail_query = True
    durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])
    durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert table.queries == 2


def test_a_successful_read_IS_cached_within_the_ttl(durable_service, table):
    """The other side, so the test above is not satisfied by caching being broken
    altogether - which would pass it and cost a Query per gate evaluation."""
    durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])
    durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert table.queries == 1


def test_a_write_invalidates_the_cache_so_the_next_read_sees_it(durable_service, table):
    """Without this a just-collected item is invisible for up to the TTL, so a POST and the
    GET right after it contradict each other."""
    durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])  # warm the cache
    durable_service.collect_evidence(ComplianceFramework.SOC2, "CC6.1", use_case_id=UC)

    pkg = durable_service.use_case_evidence(UC, in_scope_frameworks=["soc2"])

    assert pkg.anchored_item_count == 3
    assert table.queries == 2


def test_the_route_does_not_memoise_the_service_past_a_credential_rotation():
    """A LATENT PRODUCTION DEFECT THIS WORK ACTUALLY INTRODUCED, pinned so it cannot return.

    `_get_service` memoised the service in a module-level `_service` global. That was correct
    while the service built no AWS client - this module's own comment said so - and became a
    production failure the moment the evidence rows went durable, because the service now
    retains `self._dynamodb` and a boto3 resource built from an assumed session holds those
    credentials STATICALLY. A process-lifetime memo keeps presenting the expired session and
    starts raising `ExpiredToken` about 50 minutes into a scoped-role deployment that worked
    perfectly for the first 50.

    IT PASSED EVERY TARGETED TEST AND WOULD HAVE PASSED EVERY DEMO: the ambient credential
    path has no expiry boundary, so nothing short of a long-running scoped deployment - or
    this static gate - can see it. It was caught by the FULL suite, by
    `tests/test_credential_lifetime_boundaries.py::
    test_no_process_wide_cache_of_a_client_holder_omits_the_credential_epoch`, which follows
    retention one level down. That file is the authority and this case is a local tripwire
    beside the code it guards, so the next person editing this builder sees it here.

    WHY A LOCAL TRIPWIRE IS WORTH HAVING BESIDE THAT GATE, AND A HYPOTHESIS THAT WAS TESTED
    AND REFUTED - recorded because the refutation is the useful part and it is easy to
    re-derive the wrong version. Measured 2026-11-30: reintroducing the module-global memo
    turns THIS case red and leaves the credential gate GREEN. The tempting explanation is
    that the gate skips any cache whose `body_src` contains `process_cached`, and `body_src`
    is `ast.unparse(node)`, which includes docstrings - so the docstring above would have
    disabled it permanently. That is mechanically coherent and it is WRONG: the gate was run
    against the reintroduced memo both with that substring present and with it broken, and
    it passed both times. The real reason is the limitation the gate states about itself -
    "Four cache shapes are recognised ... A fifth would pass" - and the reintroduced shape
    (construction inside a nested `_build`, assigned through it) is not one of the four.
    Which of the four it is not was NOT determined.

    So: the platform gate caught the real defect and is not broken. Do not file a bug
    against it on the strength of this case going red alone. This gate covers the shapes it
    cannot see; the two are complementary, not redundant.

    `_service` is still consulted FIRST as a test/override slot, because several fixtures
    patch that name and a patched name the source has stopped consulting is a no-op that
    reads as a precaution.

    ASSERTED OVER THE AST, NOT OVER THE SOURCE TEXT, and the first version of this gate was
    RED for exactly the reason this repo has recorded three times: a source assertion
    satisfied by the comment that describes the line. `assert "global _service" not in
    source` failed because the docstring above QUOTES `global _service` while explaining why
    it was removed - and a good correction has to quote what it supersedes. Parsing the tree
    cannot see comments or docstrings, so it tests the code and only the code."""
    import ast

    from api.routes import govern_compliance_evidence as routes

    tree = ast.parse(inspect.getsource(routes._get_service))

    # The old shape, by AST node: `global _service` is what made the memo outlive the
    # credentials, so a reintroduction is a failing change rather than a silent one.
    globals_declared = {
        name
        for node in ast.walk(tree)
        if isinstance(node, ast.Global)
        for name in node.names
    }
    assert "_service" not in globals_declared

    # The memo goes through the one helper that rebuilds on credential rotation.
    called = {
        ast.unparse(node.func)
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and not isinstance(node.func, ast.Name)
    }
    assert "aws_clients.process_cached" in called

    # And the override slot is still READ, so the fixtures that patch `_service` keep
    # working rather than silently patching a name nothing consults.
    read_names = {
        node.id
        for node in ast.walk(tree)
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)
    }
    assert "_service" in read_names


def test_the_cache_key_is_scoped_to_the_table(durable_service):
    """Two services pointed at two tables must not serve each other's evidence - on this
    surface that would mean one environment's compliance package answering for
    another's."""
    key = durable_service._cache_key()

    assert durable_service.table_name in key
    assert durable_service.table_region in key
