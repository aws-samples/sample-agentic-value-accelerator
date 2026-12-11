"""THE DIVERGENCE PROBE'S VERDICT MUST BE DECIDABLE WITHOUT AWS, OR IT IS NOT A GATE.

WHY THIS EXISTS. `scripts/cross_region_divergence.py` decides whether a duplicated
control-plane estate is a finding, and the whole value of it is the exit code - a human or
a pipeline acts on that number without reading the report. A verdict nobody can test is a
verdict nobody can rely on, and this repo has the receipt: three probes in
`test_govern_data_source_probe_keys.py` were SKIPPED for a year of commits while the suite
announced "55 passed, 3 skipped" and checked nothing. So every assertion in this file takes
plain dicts, and there is no credential-shaped, network-shaped or region-shaped reason for
any of it to skip. It does not import boto3 and it cannot reach AWS.

WHAT IS AND IS NOT COVERED, stated so this is not oversold. `compare_estates`,
`_classify`, `_check_operation_allowed` and `TableFinding.spread` are pure and are covered
here. `enumerate_region`, `_client` and `_count` talk to DynamoDB and are NOT covered - a
unit test against a fake DynamoDB would only prove I can write a fake DynamoDB, which is
the thing this repo records as having patched a GUESSED accessor name and written 251 rows
to a live table. Those three are exercised by running the probe against a live account.

THE FOUR CASES THE BRIEF NAMED are the first four sections below (identical estates; a
name in one region only; a name in both with equal counts; a name in both with different
counts; and the empty case). The sections after them cover the three traps that make this
probe worth having rather than merely correct: an unreadable REGION must not read as a
clean estate, an unreadable COUNT must not read as agreement, and a positive finding must
not be buried behind an incomplete measurement.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

# IMPORTED BY PATH, following `test_census_drift_watch.py`: `scripts/` is not a package and
# adding an `__init__.py` would change how the ten existing operational scripts beside it
# resolve their own imports. The spec machinery is the documented way to load a module from
# a file.
#
# THE `sys.modules` ASSIGNMENT IS REQUIRED, NOT TIDINESS, and leaving it out fails at
# COLLECTION with an error that names neither this file's cause nor its fix:
#
#     dataclasses.py:749 in _is_type
#     ns = sys.modules.get(cls.__module__).__dict__
#     AttributeError: 'NoneType' object has no attribute '__dict__'
#
# `@dataclass` resolves string annotations by looking its own class's `__module__` up in
# `sys.modules`, so a module executed by `exec_module` without being registered there has
# no entry and the lookup returns None. `census_drift.py` defines no dataclass, which is
# the only reason the sibling loader above it gets away without this line. Registering
# first is the documented recipe in the importlib docs for importing a source file
# directly - and it must happen BEFORE `exec_module`, not after.
_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "cross_region_divergence.py"
_spec = importlib.util.spec_from_file_location("cross_region_divergence", _SCRIPT)
assert _spec and _spec.loader, f"could not load {_SCRIPT}"
crd = importlib.util.module_from_spec(_spec)
sys.modules["cross_region_divergence"] = crd
_spec.loader.exec_module(crd)

compare_estates = crd.compare_estates
ALLOWED_OPERATIONS = crd.ALLOWED_OPERATIONS
ReadOnlyViolation = crd.ReadOnlyViolation

E1 = "us-east-1"
E2 = "us-east-2"
W2 = "us-west-2"


# ===================== the identical-estate case =====================


def test_two_identical_estates_are_reported_as_duplicated_and_not_as_diverged():
    """THE CASE THE BRIEF CALLS "identical estates", AND THE ANSWER IS NOT "CLEAN".

    Two regions holding the same three table names with the same counts is the shape that
    tempts a probe into reporting health: nothing disagrees. But these are read-WRITE
    control-plane tables, so two copies have no defined winner no matter what their counts
    say, and a reader pointed at the wrong one gets plausible self-consistent data rather
    than an error. DUPLICATED, exit 3, non-zero.
    """
    estate = {"t-alpha": 5, "t-beta": 5, "t-gamma": 0}
    cmp_ = compare_estates({E1: dict(estate), E2: dict(estate)})
    assert cmp_.verdict == "DUPLICATED"
    assert cmp_.exit_code == 3
    assert cmp_.exit_code != 0, "an identical duplicate estate must not exit 0"
    assert cmp_.diverged == ()
    assert sorted(cmp_.duplicated) == ["t-alpha", "t-beta", "t-gamma"]
    assert {f.name for f in cmp_.matched} == {"t-alpha", "t-beta", "t-gamma"}
    assert cmp_.only_in == {E1: (), E2: ()}


def test_an_estate_where_every_name_lives_in_exactly_one_region_is_CLEAN():
    """The healthy shape, and the ONLY one that earns exit 0."""
    cmp_ = compare_estates({E1: {"t-alpha": 5}, E2: {"t-beta": 3}})
    assert cmp_.verdict == "CLEAN"
    assert cmp_.exit_code == 0
    assert cmp_.duplicated == ()
    assert cmp_.only_in == {E1: ("t-alpha",), E2: ("t-beta",)}
    assert cmp_.total_names == 2


# ===================== a name in ONE region only =====================


def test_a_name_present_in_only_one_region_is_not_duplicated_and_not_diverged():
    """A table with one home is the correct state for a read-write control-plane table.

    Asserted on BOTH halves - it lands in `only_in` under its own region AND it is absent
    from every finding list - because a name silently dropped from both would also satisfy
    a test that only checked `diverged == ()`.
    """
    cmp_ = compare_estates({E1: {"t-shared": 5, "t-solo": 9}, E2: {"t-shared": 5}})
    assert cmp_.only_in[E1] == ("t-solo",)
    assert cmp_.only_in[E2] == ()
    assert "t-solo" not in cmp_.duplicated
    assert all(f.name != "t-solo" for f in cmp_.diverged + cmp_.matched + cmp_.unknown)
    # ...and the SHARED name is still caught, so the solo table did not mask it.
    assert cmp_.duplicated == ("t-shared",)


def test_a_name_in_a_third_region_only_is_still_single_region():
    """Three regions, and the probe is not hardcoded to two."""
    cmp_ = compare_estates({E1: {"a": 1}, E2: {"b": 2}, W2: {"c": 3}})
    assert cmp_.verdict == "CLEAN"
    assert cmp_.regions == (E1, E2, W2)
    assert cmp_.only_in == {E1: ("a",), E2: ("b",), W2: ("c",)}


# ===================== a name in BOTH with EQUAL counts =====================


def test_a_name_in_both_regions_with_equal_counts_is_matched_but_still_non_zero():
    """Equal counts are NOT evidence of equal CONTENTS, and the verdict must not imply it.

    This probe compares names and numbers, never items. Two regions holding 14 items each
    can hold 14 different items - so `matched` means "no count difference observed", which
    is a far weaker statement than "the copies agree", and the exit code stays non-zero.
    """
    cmp_ = compare_estates({E1: {"t-equal": 14}, E2: {"t-equal": 14}})
    assert cmp_.verdict == "DUPLICATED"
    assert cmp_.exit_code == 3
    assert [f.name for f in cmp_.matched] == ["t-equal"]
    assert cmp_.diverged == ()
    assert cmp_.matched[0].spread == 0
    assert cmp_.matched[0].counts == {E1: 14, E2: 14}


def test_equal_counts_of_zero_are_matched_rather_than_treated_as_absence():
    """Two empty copies of a table are two copies. 0 is a count, not a missing table."""
    cmp_ = compare_estates({E1: {"t-empty": 0}, E2: {"t-empty": 0}})
    assert cmp_.duplicated == ("t-empty",)
    assert [f.name for f in cmp_.matched] == ["t-empty"]
    assert cmp_.exit_code == 3


# ===================== a name in BOTH with DIFFERENT counts =====================


def test_a_name_in_both_regions_with_different_counts_is_DIVERGED_and_exits_1():
    """THE MEASURED CASE, and the reason the probe exists.

    The counts here are the ones recorded on 2026-12-07 for
    `fsi-control-plane-govern-operations` (51 against 31). Both counts must appear in the
    finding: a report that says "govern-operations diverged" without the pair gives an
    operator nothing to act on and cannot say which copy is the fuller one.
    """
    cmp_ = compare_estates(
        {
            E1: {"t-operations": 51, "t-business-cases": 14, "t-agreed": 7},
            E2: {"t-operations": 31, "t-business-cases": 8, "t-agreed": 7},
        }
    )
    assert cmp_.verdict == "DIVERGED"
    assert cmp_.exit_code == 1
    found = {f.name: f.counts for f in cmp_.diverged}
    assert found == {
        "t-operations": {E1: 51, E2: 31},
        "t-business-cases": {E1: 14, E2: 8},
    }
    # The table that AGREES is not swept into the finding.
    assert [f.name for f in cmp_.matched] == ["t-agreed"]


def test_the_spread_is_reported_so_a_one_item_delta_is_distinguishable_from_a_twenty():
    """ItemCount is stale by up to six hours, so SIZE is what separates lag from real drift.

    A spread of 1 may be two copies caught at different points in their own refresh
    cycles; a spread of 20 is not. A probe that reported only "diverged" would make those
    indistinguishable and force a re-run to learn which it was.
    """
    cmp_ = compare_estates(
        {E1: {"t-big": 51, "t-small": 11}, E2: {"t-big": 31, "t-small": 10}}
    )
    spreads = {f.name: f.spread for f in cmp_.diverged}
    assert spreads == {"t-big": 20, "t-small": 1}


def test_a_non_authoritative_region_holding_MORE_is_flagged_as_shadow_surplus():
    """THE "WRITES LANDED IN THE WRONG REGION" SIGNATURE, which is the actionable row.

    The deployed control plane reads us-east-1. A us-east-2 copy holding MORE items than
    us-east-1 means rows exist that the deployed app cannot see - which is exactly the
    incident this probe was commissioned after. Divergence alone does not say which way
    round it points; this does.
    """
    cmp_ = compare_estates(
        {E1: {"t-shadowed": 31, "t-ahead": 51}, E2: {"t-shadowed": 51, "t-ahead": 31}},
        authoritative_region=E1,
    )
    assert [f.name for f in cmp_.shadow_surplus] == ["t-shadowed"]
    assert cmp_.exit_code == 1, "surplus must not change the verdict - divergence is it"


def test_the_direction_is_reported_when_the_authority_holds_the_fullest_copy():
    """THE DIRECTIONAL ANSWER, which is a different question from "did anything diverge".

    These are the counts measured in the demo account on 2026-12-08: us-east-1, the region
    the deployed app reads, is AHEAD on all three diverged tables. So the divergence is a
    reconciliation backlog rather than rows the app cannot see - the opposite conclusion
    from the same verdict, and an operator needs to know which.
    """
    cmp_ = compare_estates(
        {
            E1: {"t-operations": 51, "t-business-cases": 14, "t-prioritization": 11},
            E2: {"t-operations": 31, "t-business-cases": 8, "t-prioritization": 10},
        },
        authoritative_region=E1,
    )
    assert cmp_.authority_is_ahead_everywhere is True
    assert cmp_.shadow_surplus == ()
    assert cmp_.exit_code == 1, "being ahead is not an all-clear - it still diverged"


def test_the_direction_is_False_when_any_other_region_holds_more():
    cmp_ = compare_estates({E1: {"t": 31}, E2: {"t": 51}}, authoritative_region=E1)
    assert cmp_.authority_is_ahead_everywhere is False
    assert [f.name for f in cmp_.shadow_surplus] == ["t"]


@pytest.mark.parametrize(
    "observations,authority",
    [
        ({E1: {"t": 51}, E2: {"t": 51}}, E1),  # duplicated, nothing diverged
        ({E1: {"t": 51}, E2: {"t": 31}}, None),  # diverged, no authority declared
        ({E1: {"a": 1}, E2: {"b": 2}}, E1),  # clean
    ],
)
def test_the_direction_is_None_rather_than_True_when_there_is_nothing_to_direct(
    observations, authority
):
    """A DEFAULT OF TRUE WOULD READ AS AN ALL-CLEAR THAT WAS NEVER MEASURED.

    "The authority is ahead everywhere" is vacuously true over an empty set of diverged
    tables, and that is exactly the kind of technically-correct green this repo keeps
    getting burned by. None means "no direction to report".
    """
    cmp_ = compare_estates(observations, authoritative_region=authority)
    assert cmp_.authority_is_ahead_everywhere is None


def test_the_direction_survives_the_json_round_trip():
    """`asdict` cannot see a property, so a pipeline reading the JSON would lose it."""
    cmp_ = compare_estates({E1: {"t": 51}, E2: {"t": 31}}, authoritative_region=E1)
    assert cmp_.to_dict()["authority_is_ahead_everywhere"] is True


def test_shadow_surplus_is_empty_when_no_authority_is_declared():
    """Authority is a DECLARATION (limit 4). With none given, the probe must not invent one.

    Guards the test above from passing for the wrong reason: if surplus were computed
    against some default or against whichever region sorts first, this would be non-empty.
    """
    cmp_ = compare_estates({E1: {"t": 31}, E2: {"t": 51}})
    assert cmp_.shadow_surplus == ()
    assert cmp_.authoritative_region is None
    assert cmp_.verdict == "DIVERGED"


def test_a_declared_authority_that_is_not_one_of_the_compared_regions_flags_nothing():
    """A wrong declaration must not manufacture a surplus finding out of a KeyError."""
    cmp_ = compare_estates({E1: {"t": 31}, E2: {"t": 51}}, authoritative_region=W2)
    assert cmp_.shadow_surplus == ()
    assert cmp_.verdict == "DIVERGED"


# ===================== the EMPTY case =====================


def test_no_regions_at_all_is_INCONCLUSIVE_rather_than_a_clean_bill_of_health():
    """THE EMPTY CASE. Nothing in, and the answer must not be "no divergence found".

    An empty input compared cleanly would make the most degenerate possible run - zero
    regions, zero tables, zero AWS calls - the most reassuring one.
    """
    cmp_ = compare_estates({})
    assert cmp_.verdict == "INCONCLUSIVE"
    assert cmp_.exit_code == 2
    assert cmp_.exit_code != 0
    assert cmp_.total_names == 0
    assert cmp_.duplicated == ()


def test_regions_that_enumerate_to_zero_tables_are_INCONCLUSIVE_not_CLEAN():
    """A TYPO'D PREFIX LOOKS EXACTLY LIKE A HEALTHY ESTATE, and that is the trap.

    Both regions answered perfectly; the prefix matched nothing. Every name is trivially
    single-region because there are no names. Reporting CLEAN here would hand an operator a
    green gate for a probe that compared nothing at all.
    """
    cmp_ = compare_estates({E1: {}, E2: {}})
    assert cmp_.verdict == "INCONCLUSIVE"
    assert cmp_.exit_code == 2
    assert "ZERO tables matched" in cmp_.headline
    assert "prefix" in cmp_.headline.lower()
    # The regions WERE enumerated, so they are not blind - a different failure.
    assert cmp_.blind_regions == ()


def test_one_empty_region_beside_a_populated_one_is_CLEAN_because_that_IS_the_healthy_shape():
    """Distinguishes "found nothing anywhere" from "found everything in its one home".

    One region holding the whole estate and the other holding none of it is the state this
    estate is supposed to be in, so this must NOT be dragged to INCONCLUSIVE by the rule
    above - which keys off the TOTAL, not off any single region.
    """
    cmp_ = compare_estates({E1: {"t-alpha": 5, "t-beta": 3}, E2: {}})
    assert cmp_.verdict == "CLEAN"
    assert cmp_.exit_code == 0
    assert cmp_.only_in == {E1: ("t-alpha", "t-beta"), E2: ()}


# ============ an unreadable REGION must never read as a clean estate ============


def test_an_unenumerable_region_is_INCONCLUSIVE_and_never_an_empty_one():
    """RUN TODAY, WITH THE CREDENTIALS EXPIRED, THIS IS THE PATH THE PROBE TAKES.

    `None` means the region was not measured. Collapsing it into `{}` would make every
    name single-region, and the probe would return CLEAN while having looked at one region
    - the silence-reads-as-health failure, in the one tool whose job is to detect it.
    """
    cmp_ = compare_estates({E1: {"t-alpha": 5}, E2: None})
    assert cmp_.verdict == "INCONCLUSIVE"
    assert cmp_.exit_code == 2
    assert cmp_.blind_regions == (E2,)
    assert E2 not in cmp_.only_in, "a region that was never read must not be shown a count"
    assert "NOT 'no duplication found'" in cmp_.headline


def test_every_region_unreadable_is_INCONCLUSIVE_and_not_an_empty_estate():
    """The totally blind run. Zero readable regions is the strongest possible non-result."""
    cmp_ = compare_estates({E1: None, E2: None})
    assert cmp_.exit_code == 2
    assert cmp_.blind_regions == (E1, E2)
    assert cmp_.only_in == {}


def test_a_CONFIRMED_divergence_outranks_a_third_region_being_unreadable():
    """PRECEDENCE, AND IT IS THE LOAD-BEARING DECISION IN `_classify`.

    Two regions were readable and they disagree: the divergence is a FACT, not a
    suspicion. Returning INCONCLUSIVE because a third region was down would bury a
    confirmed finding behind an unrelated outage - and INCONCLUSIVE is the verdict people
    re-run rather than act on. The blind region must still be NAMED, so the result reads as
    a floor.
    """
    cmp_ = compare_estates({E1: {"t": 51}, E2: {"t": 31}, W2: None})
    assert cmp_.verdict == "DIVERGED"
    assert cmp_.exit_code == 1
    assert cmp_.blind_regions == (W2,)
    assert "FLOOR" in cmp_.headline
    assert W2 in cmp_.headline


def test_a_confirmed_duplication_also_outranks_an_unreadable_region():
    """Same precedence one rung down: DUPLICATED (3) beats INCONCLUSIVE (2)."""
    cmp_ = compare_estates({E1: {"t": 7}, E2: {"t": 7}, W2: None})
    assert cmp_.verdict == "DUPLICATED"
    assert cmp_.exit_code == 3
    assert "FLOOR" in cmp_.headline


# ============ an unreadable COUNT must never read as agreement ============


def test_a_name_in_both_regions_with_an_UNREADABLE_count_is_undecided_not_matched():
    """A FAILED `describe_table` IS NOT A ZERO AND IS NOT AN AGREEMENT.

    The name was enumerated in both regions, so the duplication is established; the count
    was not, so divergence is UNDECIDED. Filing it under `matched` would let one transient
    error silence a real divergence, and filing it under `diverged` would manufacture a
    finding out of `None != 51`. It gets its own bucket and the verdict stays non-zero.
    """
    cmp_ = compare_estates({E1: {"t-unknown": 51}, E2: {"t-unknown": None}})
    assert [f.name for f in cmp_.unknown] == ["t-unknown"]
    assert cmp_.diverged == ()
    assert cmp_.matched == ()
    assert cmp_.duplicated == ("t-unknown",)
    assert cmp_.exit_code == 3, "duplication is established even when the count is not"


def test_an_unreadable_count_on_one_table_does_not_hide_a_divergence_on_another():
    """One failed describe must not blind the probe to the tables it DID read."""
    cmp_ = compare_estates(
        {E1: {"t-unknown": None, "t-diverged": 51}, E2: {"t-unknown": 8, "t-diverged": 31}}
    )
    assert cmp_.verdict == "DIVERGED"
    assert cmp_.exit_code == 1
    assert [f.name for f in cmp_.diverged] == ["t-diverged"]
    assert [f.name for f in cmp_.unknown] == ["t-unknown"]


def test_spread_is_None_when_fewer_than_two_counts_are_known():
    """`max - min` over one number is 0, which would read as "the copies agree"."""
    cmp_ = compare_estates({E1: {"t": None}, E2: {"t": None}})
    assert cmp_.unknown[0].spread is None
    cmp2 = compare_estates({E1: {"t": 51}, E2: {"t": None}})
    assert cmp2.unknown[0].spread is None


# ===================== read-only by construction =====================


@pytest.mark.parametrize(
    "operation",
    [
        "PutItem",
        "UpdateItem",
        "DeleteItem",
        "BatchWriteItem",
        "TransactWriteItems",
        "CreateTable",
        "DeleteTable",
        "UpdateTable",
        "TagResource",
        "UntagResource",
        "UpdateTimeToLive",
        "UpdateContinuousBackups",
        "RestoreTableToPointInTime",
        "ExecuteStatement",
        "SomeOperationAwsHasNotShippedYet",
    ],
)
def test_every_mutating_operation_is_refused(operation: str):
    """THE ZERO-WRITES RULE, GATED RATHER THAN PROMISED.

    `ExecuteStatement` and the invented name are the two that matter. The first is a write
    that does not look like one - PartiQL reaches `INSERT`/`UPDATE`/`DELETE` through an
    operation whose name contains none of those words - and the second proves the guard is
    an ALLOWLIST, so an operation DynamoDB ships after this file was written defaults to
    refused instead of permitted. A denylist of write-sounding names would pass both of
    these tests' siblings and fail exactly these two.
    """
    with pytest.raises(ReadOnlyViolation):
        crd._check_operation_allowed(operation)


@pytest.mark.parametrize("operation", sorted(ALLOWED_OPERATIONS))
def test_the_three_permitted_reads_are_permitted(operation: str):
    """Parametrised over the constant, so a read removed from it cannot leave a dead test.

    Without this the guard could be satisfied by refusing EVERYTHING, which would make the
    probe fail closed in the most useless possible way.
    """
    crd._check_operation_allowed(operation)


def test_the_allowlist_holds_no_write_and_is_pinned_by_cardinality():
    """A CARDINALITY PIN, because there is no independent population to derive this from.

    Nothing in the repo can tell us which AWS operations are reads, so the only device
    left is to assert the exact membership - which makes WIDENING the allowlist show up as
    a red test and a deliberate diff, rather than as a one-word edit nobody reviews.
    """
    assert ALLOWED_OPERATIONS == frozenset(
        {"ListTables", "DescribeTable", "Scan", "GetCallerIdentity"}
    )
    assert len(ALLOWED_OPERATIONS) == 4


def test_the_module_declares_its_limits_as_output_and_not_only_as_comments():
    """THE FIVE THINGS THE PROBE CANNOT KNOW MUST REACH THE READER.

    A limit stated only in a docstring is not a disclosed limit - nobody running a probe
    reads its source. These are asserted as DATA (`DECLARED_LIMITS`, printed by
    `render_report`) so a future edit cannot quietly drop one.
    """
    limits = " ".join(crd.DECLARED_LIMITS).lower()
    assert len(crd.DECLARED_LIMITS) == 5
    # 1: deliberate multi-region vs accident
    assert "deliberate" in limits and "accident" in limits
    # 2: ItemCount staleness, with the interval
    assert "six hours" in limits and "itemcount" in limits
    # 3: names and counts, never contents
    assert "contents" in limits
    # 4: authority is declared, not discovered
    assert "authoritative" in limits
    # 5: the verdict is scoped to one account
    assert "account" in limits


# ===================== the account scope (limit 5) =====================
#
# FOUND BY RUNNING THE PROBE, NOT BY DESIGNING IT. On 2026-12-08 the default credential
# chain reached an account whose estate is genuinely CLEAN while `--profile ava-demo`
# reported three diverged tables on the identical regions and prefix. Both verdicts were
# honest; only one was about the estate in question. A probe that cannot say which account
# it measured can still hand back a confident wrong answer, which is the failure this
# whole file exists to make impossible.


def test_one_account_across_both_regions_is_accepted_and_names_the_account_masked():
    cmp_ok, line = crd.check_account_scope({E1: "123456789012", E2: "123456789012"})
    assert cmp_ok is True
    assert "****9012" in line
    assert "123456789012" not in line, "the full account id must never be emitted"


def test_regions_resolving_to_DIFFERENT_accounts_is_refused_rather_than_reported():
    """A table name shared between two ACCOUNTS is not divergence - it is normal.

    Each account is supposed to hold its own copy of the table family, so comparing across
    accounts yields a finding-shaped result with no meaning. Refusing beats reporting it
    with a caveat, because the caveat is what gets skimmed.
    """
    ok, line = crd.check_account_scope({E1: "123456789012", E2: "111122223333"})
    assert ok is False
    assert "DIFFERENT ACCOUNTS" in line
    assert "****9012" in line and "****3333" in line
    assert "123456789012" not in line and "111122223333" not in line


def test_an_account_that_is_not_the_expected_one_is_refused():
    """THE WRONG-ACCOUNT GREEN, which is the specific thing measured on 2026-12-08."""
    ok, line = crd.check_account_scope(
        {E1: "123456789012", E2: "123456789012"}, expect_account="111122223333"
    )
    assert ok is False
    assert "ACCOUNT MISMATCH" in line


def test_the_expected_account_matching_is_accepted_and_says_it_was_pinned():
    ok, line = crd.check_account_scope(
        {E1: "123456789012", E2: "123456789012"}, expect_account="123456789012"
    )
    assert ok is True
    assert "pinned" in line


def test_an_unknown_account_is_reported_as_unverified_rather_than_refused():
    """A blocked sts call must not throw away an otherwise sound table comparison.

    But it must also not read as a verified account, so the message says UNVERIFIED and
    repeats the scope limit.
    """
    ok, line = crd.check_account_scope({E1: None, E2: None})
    assert ok is True
    assert "UNVERIFIED" in line


def test_a_single_unreadable_account_beside_a_readable_one_is_not_a_mismatch():
    """Only two KNOWN and DIFFERENT accounts are a mismatch. `None` is not a third account."""
    ok, line = crd.check_account_scope({E1: "123456789012", E2: None})
    assert ok is True
    assert "****9012" in line


@pytest.mark.parametrize(
    "raw,expected",
    [("123456789012", "****9012"), (None, "<unknown>"), ("", "<unknown>"), ("12", "****")],
)
def test_mask_account_never_emits_more_than_the_last_four_digits(raw, expected):
    assert crd.mask_account(raw) == expected
