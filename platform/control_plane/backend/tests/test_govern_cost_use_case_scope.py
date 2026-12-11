"""The Foundry-slug -> `uc-` anchor join, and what it must never quietly do.

Three unrelated things in this codebase are called a "use case". The FinOps spend store
is keyed on the Foundry SLUG (`kyc_banking`), the scope anchor every module is meant to
filter by is the registered `uc-<10hex>` id, and nothing joined them. These tests pin the
join AND the four ways it is allowed to fail, because every one of those failures has a
plausible-looking wrong answer available:

  * a slug nobody claims could be DROPPED from the response - the total silently shrinks
  * a slug nobody claims could be GUESSED onto the nearest use case - spend lands on the
    wrong initiative's dashboard with no error anywhere
  * an UNREADABLE mapping could be reported as "no use case claims this" - an IAM gap
    rendered as a measured fact
  * a CONFLICT could be resolved by picking the first claimant - same failure as guessing,
    but reachable through ordinary data entry

Each of those is asserted in both directions. A test that only checks the denial case
passes against a resolver hardwired to `live=False`, which would be a different bug.
"""

from datetime import datetime, timedelta, timezone
from decimal import Decimal
from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError

from core import ttl_cache
from core.use_case_scope import normalize_foundry_slug, normalize_uc_id
from services import govern_cost_service as cost_mod
from services.govern_cost_service import GovernCostService
from services.spend_aggregator import (
    AGGREGATION_PERIODS,
    UNATTRIBUTED_USE_CASE,
    AggregatedSpend,
    AggregatedSpendRecord,
    FinOpsDataStoreWriter,
    _get_period_key,
)
from services.use_case_scope_resolver import (
    SOURCE_INVALID_INPUT,
    SOURCE_TABLE,
    SOURCE_UNAVAILABLE,
    UseCaseScopeResolver,
)

TABLE = "fsi-control-plane-prioritization"
REGION = "us-east-2"


@pytest.fixture(autouse=True)
def _clean_cache():
    """The TTL cache is process-global and every key here embeds the table name.

    Without this, test order (which pytest-randomly deliberately varies) decides whether
    a resolver sees its own fixture or the previous test's.
    """
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


class _FakeTable:
    """Stands in for a boto3 Table. Counts scans so 'one read per batch' is testable."""

    def __init__(self, items, error=None, pages=None):
        self.items = items
        self.error = error
        self.pages = pages
        self.scan_calls = []

    def scan(self, **kwargs):
        self.scan_calls.append(kwargs)
        if self.error is not None:
            raise self.error
        if self.pages is not None:
            index = len(self.scan_calls) - 1
            return self.pages[index]
        return {"Items": self.items}


def _resolver(items=None, error=None, pages=None) -> UseCaseScopeResolver:
    r = UseCaseScopeResolver(table_name=TABLE, region=REGION)
    r.table = _FakeTable(items or [], error=error, pages=pages)
    return r


def _denied(op="Scan") -> ClientError:
    return ClientError(
        {"Error": {"Code": "AccessDeniedException", "Message": f"not authorized to {op}"}}, op
    )


# ───────────────────────── the pure primitives ─────────────────────────


def test_normalizers_converge_template_id_and_metadata_forms():
    # `template_id="foundry-kyc_banking"` and metadata["use_case"]="kyc_banking" must
    # land on ONE token, or the deployment side and the spend side never join.
    assert normalize_foundry_slug("foundry-kyc_banking") == "kyc_banking"
    assert normalize_foundry_slug("  KYC_Banking ") == "kyc_banking"
    assert normalize_foundry_slug("foundry-") is None
    assert normalize_foundry_slug(None) is None
    assert normalize_foundry_slug(Decimal("5")) is None

    assert normalize_uc_id(" UC-A1B2C3D4E5 ") == "uc-a1b2c3d4e5"
    assert normalize_uc_id("uc-a1b2c3d4") is None        # too short
    assert normalize_uc_id("uc-a1b2c3d4e5f") is None     # too long
    assert normalize_uc_id("uc-a1b2c3d4eZ") is None      # not hex


# ───────────────────────── resolver: the four outcomes ─────────────────────────


def test_mapped_slug_resolves_to_its_anchor():
    r = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    res = r.resolve_slug("kyc_banking")
    assert res.use_case_id == "uc-a1b2c3d4e5"
    assert res.live is True
    assert res.source == SOURCE_TABLE
    assert res.note == ""


def test_mapped_slug_accepts_the_foundry_prefixed_form():
    r = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    assert r.resolve_slug("foundry-kyc_banking").use_case_id == "uc-a1b2c3d4e5"


def test_unmapped_slug_is_measured_absence_not_a_failed_read():
    """live=True is load-bearing here: the table WAS read and nobody claims the slug."""
    r = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "trade_surveillance"}])
    res = r.resolve_slug("kyc_banking")
    assert res.use_case_id is None
    assert res.live is True
    assert res.source == SOURCE_TABLE
    assert "kyc_banking" in res.note
    assert "unattributed, not unscoped" in res.note


def test_conflicting_claims_refuse_to_pick_one():
    r = _resolver([
        {"use_case_id": "uc-f6a7b8c9d0", "foundry_slug": "kyc_banking"},
        {"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"},
    ])
    res = r.resolve_slug("kyc_banking")
    assert res.use_case_id is None, "picking a claimant moves spend onto the wrong initiative"
    assert res.live is True
    assert "claimed by 2 use cases" in res.note
    # Both ids named, so the operator can go fix the duplicate.
    assert "uc-a1b2c3d4e5" in res.note and "uc-f6a7b8c9d0" in res.note


def test_unreadable_mapping_is_unknown_not_absent():
    r = _resolver(error=_denied())
    res = r.resolve_slug("kyc_banking")
    assert res.use_case_id is None
    assert res.live is False, "a denied read must never publish as measured absence"
    assert res.source == SOURCE_UNAVAILABLE
    # The note has to let an operator tell an IAM gap from an empty table from a typo.
    assert TABLE in res.note
    assert REGION in res.note
    assert "AccessDeniedException" in res.note
    assert "UNKNOWN, not absent" in res.note


def test_missing_table_and_transport_failure_are_also_unavailable():
    not_found = ClientError(
        {"Error": {"Code": "ResourceNotFoundException", "Message": "no table"}}, "Scan"
    )
    res = _resolver(error=not_found).resolve_slug("kyc_banking")
    assert res.live is False and "ResourceNotFoundException" in res.note

    # A BotoCoreError carries no structured code, so the class name is the token.
    boto_err = EndpointConnectionError(endpoint_url="https://dynamodb.us-east-2.amazonaws.com")
    res = _resolver(error=boto_err).resolve_slug("kyc_banking")
    assert res.live is False and "EndpointConnectionError" in res.note


def test_empty_input_never_touches_dynamodb():
    r = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    for value in (None, "", "   ", "Not A Slug!"):
        res = r.resolve_slug(value)
        assert res.source == SOURCE_INVALID_INPUT
        assert res.slug == ""
        assert res.live is False
        assert res.note == "No Foundry slug supplied."
    assert r.table.scan_calls == [], "an invalid input must not cost a table read"


def test_unreadable_mapping_is_not_cached_so_a_fixed_grant_takes_effect():
    r = _resolver(error=_denied())
    assert r.resolve_slug("kyc_banking").live is False
    # Grant appears. Without should_cache the denial would be frozen in for 60s.
    r.table.error = None
    r.table.items = [{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}]
    assert r.resolve_slug("kyc_banking").use_case_id == "uc-a1b2c3d4e5"


def test_a_successful_mapping_is_cached_and_reused():
    r = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    r.resolve_slug("kyc_banking")
    r.resolve_slug("other_slug")
    assert len(r.table.scan_calls) == 1
    r.invalidate()
    r.resolve_slug("kyc_banking")
    assert len(r.table.scan_calls) == 2


def test_resolve_slug_never_mutates_the_cached_snapshot():
    r = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    first = r.resolve_slug("kyc_banking")
    first.note = "mutated by a caller"
    mapping, _live, note = r.slug_map()
    assert mapping == {"kyc_banking": ["uc-a1b2c3d4e5"]}
    assert note == ""
    assert r.resolve_slug("kyc_banking").note == "", "a per-hit note edit leaked into the cache"


def test_slug_map_reads_only_promoted_attributes_and_pages():
    pages = [
        {"Items": [{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}],
         "LastEvaluatedKey": {"pk": "USECASE#uc-a1b2c3d4e5"}},
        {"Items": [{"use_case_id": "uc-f6a7b8c9d0", "foundry_slug": "trade_surveillance"}]},
    ]
    r = _resolver(pages=pages)
    mapping, live, _note = r.slug_map()
    assert live is True
    assert mapping == {"kyc_banking": ["uc-a1b2c3d4e5"],
                       "trade_surveillance": ["uc-f6a7b8c9d0"]}
    # Promoted top-level attrs only - never the `data` JSON blob, which is what keeps
    # this module out of the models.prioritization import cycle.
    assert r.table.scan_calls[0]["ProjectionExpression"] == "use_case_id, foundry_slug"
    assert len(r.table.scan_calls) == 2


def test_records_with_no_slug_are_skipped_not_mapped_to_empty():
    r = _resolver([
        {"use_case_id": "uc-a1b2c3d4e5"},                       # registered, no slug yet
        {"use_case_id": "uc-f6a7b8c9d0", "foundry_slug": ""},   # empty is not a slug
        {"foundry_slug": "orphan_slug"},                        # no anchor to map to
    ])
    mapping, live, _note = r.slug_map()
    assert live is True
    assert mapping == {}, "an empty slug must not become a mapping key"


# ───────────────────────── resolver: batch ─────────────────────────


def test_resolve_slugs_does_one_read_and_drops_no_input():
    r = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    out = r.resolve_slugs(["foundry-kyc_banking", "KYC_BANKING", "unclaimed", None, ""])
    # Normalized keys, one entry per distinct normalized input, invalid keyed by "".
    assert set(out) == {"kyc_banking", "unclaimed", ""}
    assert out["kyc_banking"].use_case_id == "uc-a1b2c3d4e5"
    assert out["unclaimed"].use_case_id is None and out["unclaimed"].live is True
    assert out[""].source == SOURCE_INVALID_INPUT
    assert len(r.table.scan_calls) == 1, "one slug_map() call for the whole batch"


def test_resolve_slugs_with_nothing_resolvable_skips_the_read():
    r = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    out = r.resolve_slugs([None, "", "  "])
    assert set(out) == {""}
    assert r.table.scan_calls == []


def test_resolve_slugs_reports_every_slug_as_unknown_when_the_table_is_unreadable():
    r = _resolver(error=_denied())
    out = r.resolve_slugs(["kyc_banking", "trade_surveillance"])
    assert set(out) == {"kyc_banking", "trade_surveillance"}
    assert all(v.live is False and v.source == SOURCE_UNAVAILABLE for v in out.values())


# ───────────────────────── /govern/cost/by-use-case ─────────────────────────


#: A spend date that is inside the trailing window BY CONSTRUCTION.
#:
#: This was an absolute literal ("2026-09-20"), which made every assertion below a time
#: bomb: `_fetch_by_use_case` excludes rows older than `now - days`, so the whole fixture
#: sat inside the default 30-day window when it was written and silently fell out of it a
#: fortnight later. Every row then vanished, `by_use_case` came back empty, and ten tests
#: failed reading exactly like the product bug they exist to catch - rows dropped, the
#: total shrunk to zero, nothing left to index. The window filter itself is correct and is
#: asserted on its own with explicit out-of-window dates further down, so the dates that
#: must NOT move are only the ones that are the point of their test.
#:
#: Computed from UTC, the same clock `_fetch_by_use_case` builds its cutoff from, and set a
#: day back so a UTC midnight landing between module import and the cutoff computation
#: cannot push it to the boundary.
_IN_WINDOW_DATE = (datetime.now(timezone.utc).date() - timedelta(days=1)).isoformat()


def _spend_item(
    slug, cost, model="anthropic.claude-sonnet", date=_IN_WINDOW_DATE,
    period=cost_mod.REPORTED_PERIOD_GRAIN, **extra,
):
    """One spend row in the shape BOTH live writers actually produce.

    `period` defaults to the reported grain because that is what the store holds: both
    write paths stamp it unconditionally (`FinOpsDataStoreWriter._to_dynamo_item` and
    `spend_aggregator_handler._write_to_dynamodb_idempotent`), and the only writer that
    runs passes `periods=["daily"]`. A fixture WITHOUT the attribute - which is what these
    rows used to be - was testing a row shape no writer emits, and it is now tested
    explicitly where that is the point rather than implicitly everywhere.
    """
    item = {
        "pk": f"SPEND#{slug}#{date}",
        "sk": f"MODEL#{model}",
        "use_case_id": slug,
        "model_id": model,
        "period": period,
        "date": date,
        "total_cost_usd": Decimal(str(cost)),
        "input_tokens": 1000,
        "output_tokens": 500,
        "request_count": 10,
    }
    item.update(extra)
    return item


def _cost_service(spend_items, resolver):
    svc = GovernCostService(
        region="us-east-1", spend_table_name="fsi-control-plane-finops-spend",
        spend_table_region=REGION, scope_resolver=resolver,
    )
    svc._spend_table = _FakeTable(spend_items)
    return svc


def test_unmapped_slug_keeps_its_row_and_its_dollars():
    """The whole point: an unattributable row stays visible and stays in the total."""
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"), _spend_item("trade_surveillance", "8.00")],
        resolver,
    )
    resp = svc.get_by_use_case(days=30)

    slugs = {r.foundry_slug for r in resp.by_use_case}
    assert slugs == {"kyc_banking", "trade_surveillance"}, "no row may be dropped"

    mapped = next(r for r in resp.by_use_case if r.foundry_slug == "kyc_banking")
    unmapped = next(r for r in resp.by_use_case if r.foundry_slug == "trade_surveillance")

    assert mapped.scope_use_case_id == "uc-a1b2c3d4e5"
    assert mapped.scope_note is None
    assert unmapped.scope_use_case_id is None, "an unclaimed slug must not be guessed"
    assert unmapped.scope_source == SOURCE_TABLE
    assert "trade_surveillance" in unmapped.scope_note

    # Both rows still carry the slug under the ORIGINAL field name, so Chargeback.tsx,
    # UnitEconomics.tsx and FinOps.tsx keep reading what they always read.
    assert mapped.use_case_id == "kyc_banking"

    assert resp.total_cost_usd == 20.00
    assert resp.attributed_cost_usd == 12.00
    assert resp.unattributed_cost_usd == 8.00
    assert resp.attribution_unknown_cost_usd == 0.0
    assert resp.attributed_count == 1 and resp.unattributed_count == 1
    assert resp.live is True and resp.scope_live is True
    assert "unattributed" in resp.note


def test_total_equals_the_sum_over_every_row_including_unattributed():
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    svc = _cost_service(
        [
            _spend_item("kyc_banking", "12.50"),
            _spend_item("trade_surveillance", "8.25"),
            _spend_item(UNATTRIBUTED_USE_CASE, "1.25"),
        ],
        resolver,
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.total_cost_usd == round(sum(r.total_cost_usd for r in resp.by_use_case), 2)
    assert resp.total_cost_usd == 22.00
    buckets = (resp.attributed_cost_usd + resp.unattributed_cost_usd
               + resp.attribution_unknown_cost_usd)
    assert round(buckets, 2) == resp.total_cost_usd


def test_the_unknown_placeholder_is_never_joined_to_a_use_case():
    """`unknown` is a well-formed slug by shape. Resolving it would sweep every
    unattributable dollar in the account onto whichever initiative claimed it."""
    resolver = _resolver([
        {"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": UNATTRIBUTED_USE_CASE},
    ])
    svc = _cost_service([_spend_item(UNATTRIBUTED_USE_CASE, "9.00")], resolver)
    resp = svc.get_by_use_case(days=30)
    row = resp.by_use_case[0]
    assert row.scope_use_case_id is None
    assert row.scope_source == cost_mod.SCOPE_SOURCE_NO_SLUG
    assert "no use_case metadata" in row.scope_note
    assert resp.unattributed_count == 1
    assert resp.unattributed_cost_usd == 9.00


def test_a_malformed_stored_token_is_its_own_fact_not_a_missing_slug():
    """`use_case_name` is an unvalidated str that reaches the spend store verbatim.

    Deploy from Git with use_case_name="KYC Banking" and the row's stored token is
    "KYC Banking" - not a placeholder, not a slug. The row must not claim that no slug was
    supplied (it visibly supplies one), must not blank the token, and must not report the
    fact as unmeasured: nothing can claim a malformed token, because UseCase.foundry_slug is
    normalised at its own boundary, so the absence is certain without reading anything.
    """
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    svc = _cost_service([_spend_item("KYC Banking", "5.00")], resolver)
    resp = svc.get_by_use_case(days=30)

    row = resp.by_use_case[0]
    assert row.use_case_id == "KYC Banking"
    assert row.foundry_slug == "KYC Banking", "the token the money was recorded under was erased"
    assert row.scope_use_case_id is None
    assert row.scope_source == cost_mod.SCOPE_SOURCE_MALFORMED_SLUG
    assert row.scope_source != SOURCE_INVALID_INPUT, (
        "invalid-input is not in this endpoint's documented scope_source set"
    )
    # The note has to name the actual value, or the operator cannot tell a typo from an
    # unclaimed slug from an IAM gap.
    assert "KYC Banking" in row.scope_note
    assert "No Foundry slug supplied" not in row.scope_note
    assert "well-formed Foundry slug" in row.scope_note

    # Measured absence, so the unattributed bucket - and the dollars are untouched.
    assert resp.unattributed_count == 1 and resp.attribution_unknown_count == 0
    assert resp.unattributed_cost_usd == 5.00
    assert resp.total_cost_usd == 5.00
    assert resp.live is True and resp.scope_live is True
    assert "not a well-formed Foundry slug" in resp.note


def test_a_malformed_token_is_still_measured_absence_when_the_mapping_is_unreadable():
    """A malformed token cannot be claimed whether or not the mapping was read.

    The mapping only ever holds normalised slugs, so this row's absence of attribution is
    certain either way - it must not be swept into attribution_unknown, which would claim
    the opposite (that a readable mapping might have attributed it).
    """
    svc = _cost_service(
        [_spend_item("KYC Banking", "5.00"), _spend_item("kyc_banking", "7.00")],
        _resolver(error=_denied()),
    )
    resp = svc.get_by_use_case(days=30)

    malformed = next(r for r in resp.by_use_case if r.foundry_slug == "KYC Banking")
    unknown = next(r for r in resp.by_use_case if r.foundry_slug == "kyc_banking")
    assert malformed.scope_source == cost_mod.SCOPE_SOURCE_MALFORMED_SLUG
    assert unknown.scope_source == SOURCE_UNAVAILABLE
    assert resp.unattributed_count == 1 and resp.unattributed_cost_usd == 5.00
    assert resp.attribution_unknown_count == 1 and resp.attribution_unknown_cost_usd == 7.00
    assert resp.total_cost_usd == 12.00
    assert resp.live is False, "the aggregate degrades: one slug's attribution is unknown"


def test_a_blank_stored_token_is_no_slug_not_a_malformed_one():
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    svc = _cost_service([_spend_item("   ", "4.00")], resolver)
    row = svc.get_by_use_case(days=30).by_use_case[0]
    assert row.scope_source == cost_mod.SCOPE_SOURCE_NO_SLUG
    assert row.foundry_slug == ""
    assert "no use_case_id at all" in row.scope_note


def test_a_double_prefixed_token_is_normalised_exactly_once():
    """`resolve_slug_in` normalises internally, so this must not pre-normalise and strip
    a second `foundry-`, which would join `foundry-foundry-kyc` to `kyc`."""
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc"}])
    svc = _cost_service([_spend_item("foundry-foundry-kyc", "3.00")], resolver)
    row = svc.get_by_use_case(days=30).by_use_case[0]
    assert row.foundry_slug == "foundry-kyc"
    assert row.scope_use_case_id is None, "one strip only - this token is not 'kyc'"
    assert row.scope_source == SOURCE_TABLE


def test_unreadable_mapping_degrades_the_aggregate_not_the_dollars():
    resolver = _resolver(error=_denied())
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"), _spend_item("trade_surveillance", "8.00")],
        resolver,
    )
    resp = svc.get_by_use_case(days=30)

    assert resp.total_cost_usd == 20.00, "the dollars were measured and must not vanish"
    assert len(resp.by_use_case) == 2
    assert resp.live is False, "a scoped aggregate built on an unread mapping is not measured"
    assert resp.scope_live is False
    assert resp.scope_source == SOURCE_UNAVAILABLE
    assert resp.attribution_unknown_count == 2
    assert resp.unattributed_count == 0, "unknown must not be reported as measured absence"
    assert resp.attribution_unknown_cost_usd == 20.00
    assert "2 of 2 row(s) could not be attributed" in resp.note
    assert all(r.scope_source == SOURCE_UNAVAILABLE for r in resp.by_use_case)
    assert all(r.scope_use_case_id is None for r in resp.by_use_case)


def test_empty_store_still_degrades_with_its_original_note():
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    svc = _cost_service([], resolver)
    resp = svc.get_by_use_case(days=30)
    assert resp.by_use_case == []
    assert resp.total_cost_usd == 0.0
    assert resp.live is False
    assert resp.source == "finops-spend-store"
    assert "No per-use-case spend recorded yet" in resp.note


def test_unconfigured_store_still_reports_not_configured():
    svc = GovernCostService(region="us-east-1", spend_table_name="",
                            scope_resolver=_resolver([]))
    resp = svc.get_by_use_case(days=30)
    assert resp.live is False and resp.source == "not-configured"
    assert "FINOPS_SPEND_TABLE_NAME" in resp.note


def test_spend_store_failure_still_reports_the_table_and_region():
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    svc = _cost_service([], resolver)
    svc._spend_table = _FakeTable([], error=_denied())
    resp = svc.get_by_use_case(days=30)
    assert resp.live is False and resp.source == "unavailable-fallback"
    assert "fsi-control-plane-finops-spend" in resp.note and REGION in resp.note
    # The two stores fail independently; the scope side is reported separately.
    assert resp.scope_live is True


def test_rows_outside_the_window_are_excluded_and_the_window_still_resolves():
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    svc = _cost_service(
        [_spend_item("kyc_banking", "5.00", date="1999-01-01"),
         _spend_item("kyc_banking", "7.00", date="2999-01-01")],
        resolver,
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.total_cost_usd == 7.00
    assert resp.by_use_case[0].scope_use_case_id == "uc-a1b2c3d4e5"
    # A measured exclusion, which is not the same fact as an undetermined one.
    assert resp.rows_out_of_window == 1 and resp.rows_in_window == 1
    assert resp.window_undetermined_row_count == 0
    assert resp.total_is_floor is False, "both dates parsed; nothing is a floor here"


# ──────────── the window filter: in / out / UNDETERMINED, and the measured zero ────────────
#
# Three row-drops were probed live in `_fetch_by_use_case`, all three of which made the
# published dollar total wrong, and two of which were the SAME root cause failing in
# opposite directions:
#
#   `str(it.get("date", "")) < cutoff` put an UNDATED row below every cutoff, so it was
#   dropped from every window - $9.99 and 5 requests vanished and the endpoint published
#   $12.00 against a store holding $21.99. An absent read published as a confident
#   exclusion.
#
#   The same comparison put a GARBAGE date ("not-a-date") above every cutoff, so it was
#   counted in every window however old - published $19.77.
#
#   `round(cost, 2) <= 0` deleted a $0.00 row and a $0.004 row outright, and took their
#   request counts with them.
#
# Every test below asserts BOTH halves, because each defect has a plausible wrong fix that
# passes a one-sided test: "treat undated as out-of-window" fixes nothing (it is the bug),
# and "include everything unparseable" is defect 2 made permanent.

#: A spend date that is OUTSIDE the trailing window by construction. Relative, for the
#: reason documented on `_IN_WINDOW_DATE`: an absolute literal here is a time bomb that
#: fails reading exactly like the product bug.
_OUT_OF_WINDOW_DATE = (datetime.now(timezone.utc).date() - timedelta(days=400)).isoformat()

#: The weekly and monthly period keys `spend_aggregator._get_period_key` emits, for the
#: CURRENT period, so they are as close to in-window as a coarse bucket can be. Computed
#: with the same strftime formats the writer uses.
_WEEKLY_PERIOD_KEY = datetime.now(timezone.utc).strftime("%G-W%V")
_MONTHLY_PERIOD_KEY = datetime.now(timezone.utc).strftime("%Y-%m")


def _undated_item(slug, cost, **extra):
    """A spend row with NO `date` attribute at all - defect 1's exact shape."""
    item = _spend_item(slug, cost, **extra)
    item.pop("date")
    return item


def _mapped_resolver():
    return _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])


def test_an_undated_row_is_undetermined_rather_than_excluded():
    """Defect 1, both halves: the row is NOT dropped, and it is NOT counted either."""
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"),
         _undated_item("trade_surveillance", "9.99", request_count=5)],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)

    # HALF ONE: not dropped. The old code published 12.00 against a store holding 21.99.
    assert resp.window_undetermined_row_count == 1
    assert resp.window_undetermined_cost_usd == 9.99
    assert resp.window_undetermined_request_count == 5
    undetermined = resp.window_undetermined[0]
    assert undetermined.foundry_slug == "trade_surveillance"
    assert undetermined.total_cost_usd == 9.99
    assert undetermined.request_count == 5
    assert undetermined.window_source == cost_mod.WINDOW_UNDETERMINED_NO_DATE
    assert "no `date` attribute" in undetermined.window_note

    # HALF TWO: not counted. It is not in the window list and not in the window total, so
    # the fix is not "include everything", which would be defect 2.
    assert [r.foundry_slug for r in resp.by_use_case] == ["kyc_banking"]
    assert resp.total_cost_usd == 12.00

    # ...and the total says so, out loud, instead of reading as the whole.
    assert resp.total_is_floor is True
    assert "FLOOR" in resp.note and "$9.99" in resp.note

    # Three buckets, never two: in + out + undetermined == every row scanned.
    assert resp.rows_scanned == 2
    assert resp.rows_in_window == 1
    assert resp.rows_out_of_window == 0, "an absent date is NOT a measured exclusion"
    assert (resp.rows_in_window + resp.rows_out_of_window
            + resp.window_undetermined_row_count) == resp.rows_scanned


def test_an_unparseable_date_is_undetermined_rather_than_counted():
    """Defect 2, both halves: the row is NOT counted, and it is NOT dropped either."""
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"),
         _spend_item("trade_surveillance", "7.77", date="not-a-date")],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)

    # HALF ONE: not counted. The old lexicographic compare published 19.77.
    assert resp.total_cost_usd == 12.00
    assert [r.foundry_slug for r in resp.by_use_case] == ["kyc_banking"]

    # HALF TWO: not dropped. Its own bucket, its own reason, and the value is quoted or the
    # operator cannot tell a typo from a missing writer field.
    assert resp.window_undetermined_row_count == 1
    assert resp.window_undetermined_cost_usd == 7.77
    row = resp.window_undetermined[0]
    assert row.window_source == cost_mod.WINDOW_UNDETERMINED_UNREADABLE_DATE
    assert row.window_source != cost_mod.WINDOW_UNDETERMINED_NO_DATE, (
        "something WAS recorded here and it is wrong - a different operator fix from #1"
    )
    assert "not-a-date" in row.window_note
    assert "not-a-date" in resp.note
    assert resp.total_is_floor is True


def test_the_two_undetermined_reasons_are_never_merged_under_one_slug():
    """One slug with both failures keeps both facts, rather than picking a reason."""
    svc = _cost_service(
        [_undated_item("kyc_banking", "1.00"),
         _spend_item("kyc_banking", "2.00", date="not-a-date")],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    reasons = {r.window_source for r in resp.window_undetermined}
    assert reasons == {
        cost_mod.WINDOW_UNDETERMINED_NO_DATE,
        cost_mod.WINDOW_UNDETERMINED_UNREADABLE_DATE,
    }
    assert resp.window_undetermined_row_count == 2
    assert resp.window_undetermined_cost_usd == 3.00
    # Both causes are named, and only causes that actually occurred.
    assert "no `date` attribute" in resp.note
    assert "not a readable calendar date" in resp.note
    assert "weekly or monthly period bucket" not in resp.note


def test_a_measured_zero_row_survives_with_its_request_count():
    """Defect 3, first half: `$0.00` is a FACT. That use case ran and cost nothing."""
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"),
         _spend_item("zero_cost_uc", "0.00", request_count=3)],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)

    slugs = {r.foundry_slug for r in resp.by_use_case}
    assert "zero_cost_uc" in slugs, "`round(cost, 2) <= 0` deleted this measured zero"
    zero = next(r for r in resp.by_use_case if r.foundry_slug == "zero_cost_uc")
    assert zero.total_cost_usd == 0.0, "zero, because that is what was measured"
    assert zero.request_count == 3, "the requests were never zero"
    assert zero.input_tokens == 1000 and zero.output_tokens == 500
    # It is a WINDOW row, not an undetermined one: its date parsed fine.
    assert zero.window_source == cost_mod.WINDOW_IN
    assert zero.window_note is None
    assert resp.rows_in_window == 2 and resp.window_undetermined_row_count == 0
    assert resp.total_is_floor is False


def test_a_sub_cent_row_survives_with_its_request_count():
    """Defect 3, second half: rounded dollars of 0.00 is not a reason to delete 7 requests."""
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"),
         _spend_item("sub_cent_uc", "0.004", request_count=7)],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)

    sub_cent = next(r for r in resp.by_use_case if r.foundry_slug == "sub_cent_uc")
    assert sub_cent.request_count == 7
    assert sub_cent.total_cost_usd == 0.0, "cents are this surface's declared precision"
    assert resp.rows_in_window == 2


def test_a_store_of_nothing_but_measured_zeros_is_live_not_empty():
    """`live` keys off rows, so deleting the zero rows also published live=False."""
    svc = _cost_service(
        [_spend_item("kyc_banking", "0.00", request_count=4)], _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    assert len(resp.by_use_case) == 1
    assert resp.total_cost_usd == 0.0
    assert resp.live is True, "a measured zero is a measurement"
    assert "No per-use-case spend recorded yet" not in (resp.note or "")


def test_the_total_is_the_sum_over_every_row_with_the_undetermined_count_disclosed():
    """The headline total plus the disclosed bucket must account for the whole store."""
    svc = _cost_service(
        [
            _spend_item("kyc_banking", "12.50"),
            _spend_item("trade_surveillance", "8.25"),
            _spend_item(UNATTRIBUTED_USE_CASE, "1.25"),
            _spend_item("zero_cost_uc", "0.00", request_count=2),
            _undated_item("undated_uc", "9.99", request_count=5),
            _spend_item("garbage_uc", "0.76", date="not-a-date"),
            _spend_item("old_uc", "99.00", date=_OUT_OF_WINDOW_DATE),
        ],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)

    # The headline equals the sum over the rows it publishes - checkable by eye on screen.
    assert resp.total_cost_usd == round(sum(r.total_cost_usd for r in resp.by_use_case), 2)
    assert resp.total_cost_usd == 22.00

    # The attribution buckets still re-add to it (that invariant is unchanged).
    assert round(resp.attributed_cost_usd + resp.unattributed_cost_usd
                 + resp.attribution_unknown_cost_usd, 2) == resp.total_cost_usd

    # The excluded-but-disclosed bucket closes the gap to the store, so the reader can see
    # exactly how much the floor is below the whole.
    assert resp.window_undetermined_row_count == 2
    assert resp.window_undetermined_cost_usd == 10.75
    assert resp.window_undetermined_request_count == 15
    assert round(resp.total_cost_usd + resp.window_undetermined_cost_usd, 2) == 32.75

    # Row counts: 7 scanned, 4 in window, 1 measurably out, 2 undetermined.
    assert resp.rows_scanned == 7
    assert resp.rows_in_window == 4
    assert resp.rows_out_of_window == 1
    assert (resp.rows_in_window + resp.rows_out_of_window
            + resp.window_undetermined_row_count) == resp.rows_scanned
    assert resp.total_is_floor is True
    assert "2 of 7 scanned spend row(s)" in resp.note


def test_a_week_or_month_period_key_is_undetermined_not_a_single_day():
    """`date.fromisoformat("2026-W43")` SUCCEEDS on 3.11+ and returns that week's Monday.

    Parsing a seven-day bucket into one day would publish a week of spend as a day's fact,
    and a month key sorted BELOW a same-month cutoff so every monthly roll-up was silently
    dropped by the old string compare. Both are genuinely undetermined against a day-grain
    cutoff, and both are disclosed rather than guessed either way.
    """
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"),
         _spend_item("kyc_banking", "11.00", date=_WEEKLY_PERIOD_KEY),
         _spend_item("kyc_banking", "50.00", date=_MONTHLY_PERIOD_KEY)],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)

    assert resp.total_cost_usd == 12.00, "a coarse roll-up must not inflate a day-grain total"
    assert resp.window_undetermined_row_count == 2
    assert resp.window_undetermined_cost_usd == 61.00
    assert all(r.window_source == cost_mod.WINDOW_UNDETERMINED_COARSER_THAN_A_DAY
               for r in resp.window_undetermined)
    assert "weekly or monthly period bucket" in resp.note
    assert resp.total_is_floor is True


def test_an_hourly_period_key_resolves_to_its_own_calendar_day():
    """Both halves: an hourly key inside the window is IN, and one outside it is OUT.

    `_get_period_key("hourly")` emits `%Y-%m-%dT%H:00:00Z`, which `date.fromisoformat`
    rejects on every version - so this must not fall through to "unreadable" and strand a
    real production shape in the undetermined bucket.
    """
    svc = _cost_service(
        [_spend_item("kyc_banking", "4.00", date=f"{_IN_WINDOW_DATE}T10:00:00Z"),
         _spend_item("kyc_banking", "5.00", date=f"{_OUT_OF_WINDOW_DATE}T10:00:00Z")],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.total_cost_usd == 4.00
    assert resp.rows_in_window == 1 and resp.rows_out_of_window == 1
    assert resp.window_undetermined_row_count == 0, "a timestamp IS a readable day"
    assert resp.total_is_floor is False


def test_an_undetermined_window_never_borrows_the_scope_flag_or_vice_versa():
    """The two splits are independent payloads and neither may flip the other's flag.

    An unreadable date on one row must not demote the measured dollars on another to a Demo
    badge, and an unreadable MAPPING must not be reported as a window problem.
    """
    # Window undetermined, scope fine: dollars stay live, the caveat rides on total_is_floor.
    resp = _cost_service(
        [_spend_item("kyc_banking", "12.00"), _undated_item("kyc_banking", "9.99")],
        _mapped_resolver(),
    ).get_by_use_case(days=30)
    assert resp.live is True and resp.scope_live is True
    assert resp.total_is_floor is True

    # Scope unreadable, dates fine: the scope side degrades and the window side does not.
    ttl_cache.clear_all()
    resp = _cost_service(
        [_spend_item("kyc_banking", "12.00")], _resolver(error=_denied()),
    ).get_by_use_case(days=30)
    assert resp.live is False and resp.scope_live is False
    assert resp.total_is_floor is False
    assert resp.window_undetermined_row_count == 0


def test_a_store_of_only_undetermined_rows_never_claims_the_store_is_empty():
    """`not rows` used to mean "nothing recorded yet", which here is a reassuring lie.

    There IS spend; every row of it just has a date nobody can place. Sending the operator
    to the gateway to deploy something would be the wrong fix named confidently.
    """
    svc = _cost_service(
        [_undated_item("kyc_banking", "9.99", request_count=5)], _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.by_use_case == []
    assert resp.total_cost_usd == 0.0
    assert "No per-use-case spend recorded yet" not in resp.note
    assert "store is NOT empty" in resp.note
    assert "writer defect" in resp.note
    assert resp.window_undetermined_row_count == 1
    assert resp.window_undetermined_cost_usd == 9.99
    assert resp.total_is_floor is True


def test_an_unattempted_scan_reports_null_census_not_zero():
    """A census of zero rows and never having counted are different facts.

    `window_undetermined_row_count=0` on an arm that never read the table would publish
    "the store holds no undetermined rows" as a measurement of a store nobody looked at.
    """
    unconfigured = GovernCostService(
        region="us-east-1", spend_table_name="", scope_resolver=_resolver([]),
    ).get_by_use_case(days=30)
    unreachable = _cost_service([], _mapped_resolver())
    unreachable._spend_table = _FakeTable([], error=_denied())
    unreachable = unreachable.get_by_use_case(days=30)

    for resp in (unconfigured, unreachable):
        assert resp.rows_scanned is None, "nothing was attempted, so there is no count"
        assert resp.rows_in_window is None
        assert resp.rows_out_of_window is None
        assert resp.window_undetermined_row_count is None
        assert resp.window_undetermined_cost_usd is None
        assert resp.window_undetermined_request_count is None
        assert resp.window_undetermined == []

    # And the contrast: a table that WAS read and was empty reports a measured zero.
    ttl_cache.clear_all()
    empty = _cost_service([], _mapped_resolver()).get_by_use_case(days=30)
    assert empty.rows_scanned == 0
    assert empty.window_undetermined_row_count == 0
    assert empty.window_undetermined_cost_usd == 0.0


def test_a_well_formed_row_carries_no_window_caveat():
    """The negative half of every test above: nothing is undetermined by default."""
    svc = _cost_service([_spend_item("kyc_banking", "12.00")], _mapped_resolver())
    resp = svc.get_by_use_case(days=30)
    row = resp.by_use_case[0]
    assert row.window_source == cost_mod.WINDOW_IN
    assert row.window_note is None
    assert resp.window_undetermined == []
    assert resp.total_is_floor is False
    assert "FLOOR" not in (resp.note or "")


def test_an_account_id_in_a_bad_date_value_is_masked_before_it_is_quoted():
    """The `date` attribute is free text off LiteLLM metadata; a note is not exempt."""
    svc = _cost_service(
        [_spend_item("kyc_banking", "3.00", date="arn:aws:iam::123456789012:role/spend")],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    row = resp.window_undetermined[0]
    assert "123456789012" not in row.window_note
    assert "123456789012" not in resp.note
    assert row.window_source == cost_mod.WINDOW_UNDETERMINED_UNREADABLE_DATE


@pytest.mark.parametrize(
    "raw, expected",
    [
        (None, cost_mod.WINDOW_UNDETERMINED_NO_DATE),
        ("", cost_mod.WINDOW_UNDETERMINED_NO_DATE),
        ("   ", cost_mod.WINDOW_UNDETERMINED_NO_DATE),
        ("not-a-date", cost_mod.WINDOW_UNDETERMINED_UNREADABLE_DATE),
        ("2026-13-45", cost_mod.WINDOW_UNDETERMINED_UNREADABLE_DATE),
        (_WEEKLY_PERIOD_KEY, cost_mod.WINDOW_UNDETERMINED_COARSER_THAN_A_DAY),
        (_MONTHLY_PERIOD_KEY, cost_mod.WINDOW_UNDETERMINED_COARSER_THAN_A_DAY),
        (_IN_WINDOW_DATE, cost_mod.WINDOW_IN),
        (_IN_WINDOW_DATE.replace("-", ""), cost_mod.WINDOW_IN),
        (f"{_IN_WINDOW_DATE}T10:00:00Z", cost_mod.WINDOW_IN),
        (f"{_IN_WINDOW_DATE} 10:00:00", cost_mod.WINDOW_IN),
        (_OUT_OF_WINDOW_DATE, cost_mod.WINDOW_OUT),
    ],
)
def test_the_date_classifier_is_not_a_string_comparison(raw, expected):
    """The unit under all of the above. Two assertions matter most:

    an undated value is NOT `out-of-window` (the old `"" < cutoff` answer), and an
    unreadable value is NOT `in-window` (the old `"n" > cutoff` answer).
    """
    cutoff = datetime.now(timezone.utc).date() - timedelta(days=30)
    window_source, _quoted = cost_mod._classify_spend_date(raw, cutoff)
    assert window_source == expected
    if expected in cost_mod.WINDOW_UNDETERMINED_SOURCES:
        assert window_source not in (cost_mod.WINDOW_IN, cost_mod.WINDOW_OUT)


def test_the_cutoff_boundary_day_itself_is_inside_the_window():
    """`days=30` means the 30 days ENDING now, so the cutoff day is in, not out."""
    cutoff = datetime.now(timezone.utc).date() - timedelta(days=30)
    assert cost_mod._classify_spend_date(cutoff.isoformat(), cutoff)[0] == cost_mod.WINDOW_IN
    assert cost_mod._classify_spend_date(
        (cutoff - timedelta(days=1)).isoformat(), cutoff
    )[0] == cost_mod.WINDOW_OUT


# ───── ONE GRAIN: the 4x overstatement, and the mixed store that must announce itself ─────
#
# `SpendAggregator.aggregate()` DEFAULTS to all four periods and `_get_period_key` gives
# each one its own `date`, so `pk="SPEND#<slug>#<date>"` / `sk="MODEL#<model>"` does not
# collide across grains: one run with the default argument writes the same dollars into this
# table four times. `_fetch_by_use_case` applied no grain filter and summed whatever it
# found, so the only thing between a customer-facing total and a 4x error was the one
# `periods=["daily"]` keyword at `spend_aggregator_handler.py:254`.
#
# The LIVE half of that was 2x rather than 4x and is worth stating because it is the half a
# reader would miss: the date classifier already sent `2026-W43` and `2026-10` to the
# undetermined bucket on their SHAPE, but an hourly key is a perfectly readable calendar
# day, so hourly rows were counted in-window right alongside the daily rows that roll them
# up. A shape check cannot catch that. Only the declared grain can.


def _four_grain_store(slug, cost):
    """The same spend written at all four grains, exactly as the writer would write it.

    Built with the WRITER'S OWN `_get_period_key` rather than hand-written literals, so the
    four shapes under test cannot drift from the four shapes that are actually emitted. Set
    a day back for the same reason `_IN_WINDOW_DATE` is: a UTC midnight landing mid-test
    must not push the daily row onto the cutoff boundary.
    """
    moment = datetime.now(timezone.utc) - timedelta(days=1)
    return [
        _spend_item(slug, cost, period=period, date=_get_period_key(moment, period))
        for period in AGGREGATION_PERIODS
    ]


def test_a_store_seeded_at_all_four_grains_counts_the_daily_dollars_exactly_once():
    """THE REGRESSION THIS WHOLE BLOCK EXISTS FOR: $10 in the store four times is $10.

    Four rows, one per grain, same dollars, four different `pk`s. A reader with no grain
    filter publishes $40.00 against a store that measured $10.00 of spend.
    """
    svc = _cost_service(_four_grain_store("kyc_banking", "10.00"), _mapped_resolver())
    resp = svc.get_by_use_case(days=30)

    assert resp.total_cost_usd == 10.00, "the same dollars must not be counted per grain"
    assert resp.reported_grain == "daily"
    assert len(resp.by_use_case) == 1
    assert resp.by_use_case[0].total_cost_usd == 10.00

    # The other three are EXCLUDED and DISCLOSED - not summed, and not dropped either.
    assert resp.window_undetermined_row_count == 3
    assert resp.window_undetermined_cost_usd == 30.00
    assert {r.window_source for r in resp.window_undetermined} == {
        cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN
    }
    assert resp.total_is_floor is True

    # The census identity holds across the new bucket: three buckets, never two.
    assert resp.rows_scanned == 4
    assert resp.rows_in_window == 1
    assert resp.rows_out_of_window == 0
    assert (resp.rows_in_window + resp.rows_out_of_window
            + resp.window_undetermined_row_count) == resp.rows_scanned

    # The measured dollars stay LIVE. An excluded row at another grain is a writer choice,
    # not a failed read, so there is nothing unmeasured to demote.
    assert resp.live is True and resp.scope_live is True

    # And the store announces that it is mixed, rather than being quietly filtered.
    assert resp.grains_observed == {"hourly": 1, "daily": 1, "weekly": 1, "monthly": 1}
    assert "MIXED-GRAIN STORE" in resp.note
    assert "daily" in resp.note


def test_a_single_grain_store_reports_one_grain_and_no_mixed_grain_warning():
    """The negative half. A healthy store must not carry a mixed-grain caveat."""
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"), _spend_item("trade_surveillance", "8.00")],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.grains_observed == {"daily": 2}
    assert resp.reported_grain == "daily"
    assert "MIXED-GRAIN" not in (resp.note or "")
    assert resp.total_is_floor is False
    assert resp.total_cost_usd == 20.00


def test_an_hourly_row_is_excluded_even_though_its_date_is_a_readable_day():
    """The LIVE half of the overstatement, which no date-shape check could catch.

    `_get_period_key(ts, "hourly")` is `%Y-%m-%dT%H:00:00Z`, which the date classifier
    resolves to a clean in-window calendar day - correctly, for a row that CLAIMS to be
    daily. What makes it wrong here is the DECLARED grain: 24 hourly rows and the one daily
    row above them are the same dollars twice.
    """
    moment = datetime.now(timezone.utc) - timedelta(days=1)
    svc = _cost_service(
        [_spend_item("kyc_banking", "4.00"),
         _spend_item("kyc_banking", "4.00", period="hourly",
                     date=_get_period_key(moment, "hourly"))],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.total_cost_usd == 4.00
    assert resp.rows_in_window == 1 and resp.rows_out_of_window == 0
    assert resp.window_undetermined_row_count == 1
    row = resp.window_undetermined[0]
    assert row.window_source == cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN
    # The note names the PERIOD attribute, not the date - the date is fine.
    assert "stored period: 'hourly'" in row.window_note
    assert "YYYY-MM-DD" not in row.window_note, "the date is not the thing to fix here"
    assert "periods=['daily']" in row.window_note


def test_a_row_declaring_no_grain_is_undetermined_not_silently_included():
    """Absent `period` is neither summed nor dropped.

    Both live writers stamp `period` unconditionally, so a row without it is a row no
    writer in this repo produces - which is exactly why it must not be waved through on the
    assumption that it is daily. There is no value to quote, so the note quotes none.
    """
    item = _spend_item("kyc_banking", "9.99", request_count=5)
    item.pop("period")
    svc = _cost_service([_spend_item("kyc_banking", "12.00"), item], _mapped_resolver())
    resp = svc.get_by_use_case(days=30)

    assert resp.total_cost_usd == 12.00
    assert resp.window_undetermined_row_count == 1
    assert resp.window_undetermined_cost_usd == 9.99
    assert resp.window_undetermined_request_count == 5
    row = resp.window_undetermined[0]
    assert row.window_source == cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN
    assert "stored period" not in row.window_note, "there was no value to quote"
    assert resp.total_is_floor is True

    # The census publishes it, so it is DETECTABLE...
    assert resp.grains_observed == {"daily": 1, cost_mod.GRAIN_ABSENT: 1}
    # ...but the mixed-grain clause does NOT fire, because it accuses the writer of having
    # been re-pointed at another grain and a row with no grain is no evidence of that. The
    # live aggregator writes one `SYNC_STATE#spend_aggregator` bookkeeping row into this
    # same table with no `period`, so counting that as a second grain would fire the
    # accusation at every healthy store.
    assert "MIXED-GRAIN" not in resp.note
    # The row is still named, by its own reason, with its own fix.
    assert "declare no grain at all" in resp.note


@pytest.mark.parametrize("blank", ["", "   "])
def test_a_blank_grain_joins_absent_rather_than_being_quoted_as_a_value(blank):
    """`(stored period: '')` would read as a bug in the note, so blank is absent."""
    svc = _cost_service([_spend_item("kyc_banking", "3.00", period=blank)], _mapped_resolver())
    resp = svc.get_by_use_case(days=30)
    assert resp.grains_observed == {cost_mod.GRAIN_ABSENT: 1}
    assert "stored period" not in resp.window_undetermined[0].window_note


def test_an_unrecognised_grain_is_excluded_and_quoted_by_its_own_token():
    """A `period` outside the writer's four is still measured absence, named exactly.

    Its census key is the token itself rather than one catch-all bucket: an operator
    chasing a mixed-grain store needs to see what the writer actually wrote.
    """
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"),
         _spend_item("kyc_banking", "7.00", period="quarterly")],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.total_cost_usd == 12.00
    assert resp.grains_observed == {"daily": 1, "quarterly": 1}
    assert "stored period: 'quarterly'" in resp.window_undetermined[0].window_note
    assert "e.g. period='quarterly'" in resp.note
    # A token outside AGGREGATION_PERIODS is not evidence that the writer was re-pointed at
    # one of its own other grains, so the mixed-grain accusation stays holstered.
    assert "MIXED-GRAIN" not in resp.note


def test_the_mixed_grain_alarm_needs_two_of_the_writers_own_grains():
    """Both halves of the gate, so it can neither over-fire nor under-fire.

    The gate's ORIGINAL justification was the two sync-cursor rows this table carries, which
    have no `period` and used to reach `grains_observed` as `(no period attribute)` - an
    ungated alarm therefore accused the writer of having been re-pointed on every healthy
    populated store. Those rows are now out of the spend census entirely (`_is_spend_row`),
    so that justification is gone and the gate rests on the EVIDENTIARY one: a second grain
    the writer can actually emit is the only thing that supports the accusation.

    It is not dead code. The under-fire half below is built from the two row shapes that are
    still reachable under `SPEND#` - a spend row with no `period` at all, and one carrying a
    token outside the writer's four - both real defects, neither evidence of a grain change.
    """
    moment = datetime.now(timezone.utc) - timedelta(days=1)
    # Under-fires: one writer grain plus two non-grain shapes is NOT a re-pointed writer.
    no_grain = _spend_item("kyc_banking", "1.00")
    no_grain.pop("period")
    quiet = _cost_service(
        [_spend_item("kyc_banking", "12.00"),
         no_grain,
         _spend_item("kyc_banking", "2.00", period="quarterly")],
        _mapped_resolver(),
    ).get_by_use_case(days=30)
    assert "MIXED-GRAIN" not in quiet.note
    assert len(quiet.grains_observed) == 3, "all three shapes are still published"

    # Fires: two grains the writer can actually emit, even with no daily row among them.
    ttl_cache.clear_all()
    loud = _cost_service(
        [_spend_item("kyc_banking", "5.00", period="weekly",
                     date=_get_period_key(moment, "weekly")),
         _spend_item("kyc_banking", "6.00", period="monthly",
                     date=_get_period_key(moment, "monthly"))],
        _mapped_resolver(),
    ).get_by_use_case(days=30)
    assert "MIXED-GRAIN STORE" in loud.note
    assert "changed the writer" in loud.note
    assert loud.total_cost_usd == 0.0, "neither grain is the reported one"


def test_a_case_variant_of_the_reported_grain_is_normalised_not_excluded():
    """`period` is a closed four-token vocabulary, so `Daily` means daily.

    Excluding it would be the READER inventing a distinction the writer never made, and it
    would silently delete real dollars from the total - the exact class of defect the
    undetermined bucket exists to prevent. One census key, not two.
    """
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00", period="Daily"),
         _spend_item("trade_surveillance", "8.00", period="  daily  ")],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.total_cost_usd == 20.00
    assert resp.window_undetermined_row_count == 0
    assert resp.grains_observed == {"daily": 2}
    assert "MIXED-GRAIN" not in (resp.note or "")


def test_a_row_claiming_daily_with_a_coarser_date_keeps_the_date_reason():
    """`undetermined-coarser-than-a-day` is NOT dead, and this is the row it now names.

    The grain check runs first, so a row that DECLARES `period="weekly"` is answered on its
    declaration. What reaches the date reason is the SELF-CONTRADICTING row - `daily` next
    to `2026-W43` - where the declaration and the key disagree. That is its own defect with
    its own fix (the date stamping), which is why the two reasons are two values.
    """
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"),
         _spend_item("kyc_banking", "11.00", date=_WEEKLY_PERIOD_KEY),
         _spend_item("kyc_banking", "50.00", date=_MONTHLY_PERIOD_KEY)],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.total_cost_usd == 12.00
    assert {r.window_source for r in resp.window_undetermined} == {
        cost_mod.WINDOW_UNDETERMINED_COARSER_THAN_A_DAY
    }
    # All three rows declare the reported grain, so the store is NOT mixed-grain: the
    # defect is in the `date`, and the note must not misdiagnose it as a writer re-point.
    assert resp.grains_observed == {"daily": 3}
    assert "MIXED-GRAIN" not in resp.note
    assert "stored date:" in resp.window_undetermined[0].window_note


def test_a_store_written_only_at_another_grain_never_claims_to_be_empty():
    """All four grains gone except weekly: there IS spend, and the diagnosis must be right.

    The old empty-state arm said every row "ha[d] a date that cannot be compared to the
    cutoff", which here would be a confidently wrong diagnosis - these dates are perfectly
    readable and the mismatch is the grain.
    """
    moment = datetime.now(timezone.utc) - timedelta(days=1)
    svc = _cost_service(
        [_spend_item("kyc_banking", "11.00", period="weekly",
                     date=_get_period_key(moment, "weekly"))],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.by_use_case == []
    assert resp.total_cost_usd == 0.0
    assert "No per-use-case spend recorded yet" not in resp.note
    assert "store is NOT empty" in resp.note
    assert "grain mismatch" in resp.note
    assert "cannot be compared to the cutoff" not in resp.note
    assert resp.window_undetermined_row_count == 1
    # One grain in the store, so no mixed-grain claim - but it is not the reported one.
    assert resp.grains_observed == {"weekly": 1}
    assert "MIXED-GRAIN" not in resp.note


def test_an_account_id_in_a_period_value_is_masked_before_it_is_quoted():
    """`period` is as untrusted as `date`: it reaches a note AND a `grains_observed` KEY.

    A census key is a response field like any other, so the mask has to run before the
    token becomes one - otherwise the one dimension nobody thought of leaks the account id.
    """
    svc = _cost_service(
        [_spend_item("kyc_banking", "3.00", period="arn:aws:iam::123456789012:role/spend")],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    row = resp.window_undetermined[0]
    assert "123456789012" not in row.window_note
    assert "123456789012" not in resp.note
    assert all("123456789012" not in k for k in resp.grains_observed)
    assert row.window_source == cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN


def test_the_grain_census_accumulates_across_scan_pages():
    """A paged scan must not reset the distribution, or a mixed store looks single-grain.

    `grains_observed` lives outside the `while True` paging loop for this reason. A store
    big enough to page is exactly the store most likely to have been written by more than
    one aggregator configuration, so a per-page census would miss it precisely when it
    mattered.
    """
    moment = datetime.now(timezone.utc) - timedelta(days=1)
    svc = _cost_service([], _mapped_resolver())
    svc._spend_table = _FakeTable(
        [],
        pages=[
            {"Items": [_spend_item("kyc_banking", "12.00")], "LastEvaluatedKey": {"pk": "p1"}},
            {"Items": [_spend_item("kyc_banking", "5.00", period="weekly",
                                   date=_get_period_key(moment, "weekly"))]},
        ],
    )
    resp = svc.get_by_use_case(days=30)
    assert len(svc._spend_table.scan_calls) == 2, "the fixture must actually have paged"
    assert resp.grains_observed == {"daily": 1, "weekly": 1}
    assert resp.rows_scanned == 2
    assert resp.total_cost_usd == 12.00
    assert "MIXED-GRAIN STORE" in resp.note


def test_the_grain_census_covers_out_of_window_rows_too():
    """`grains_observed` is a census of the STORE, not of the window.

    A distribution that only covered kept rows would answer a different question, and could
    report a single grain for a store holding four - which is precisely the writer change it
    exists to reveal.
    """
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"),
         _spend_item("old_uc", "99.00", date=_OUT_OF_WINDOW_DATE, period="monthly")],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.grains_observed == {"daily": 1, "monthly": 1}
    assert "MIXED-GRAIN STORE" in resp.note


def test_the_reported_grain_is_declared_even_when_nothing_was_scanned():
    """A declaration about this READER is true with no store at all; a census is not.

    `grains_observed` must be NULL, not `{}`, on the arms that attempted no scan - `{}`
    would publish "counted, and the store held one grain: none" about a store nobody read.
    """
    unconfigured = GovernCostService(
        region="us-east-1", spend_table_name="", scope_resolver=_resolver([]),
    ).get_by_use_case(days=30)
    unreachable = _cost_service([], _mapped_resolver())
    unreachable._spend_table = _FakeTable([], error=_denied())
    unreachable = unreachable.get_by_use_case(days=30)

    for resp in (unconfigured, unreachable):
        assert resp.reported_grain == "daily", "the reader's grain is not a measurement"
        assert resp.grains_observed is None, "nothing was counted, so there is no census"

    # The contrast: a table that WAS read and was empty reports a measured empty census.
    ttl_cache.clear_all()
    empty = _cost_service([], _mapped_resolver()).get_by_use_case(days=30)
    assert empty.grains_observed == {}
    assert empty.reported_grain == "daily"


@pytest.mark.parametrize(
    "raw, expected_source, expected_label",
    [
        ("daily", None, "daily"),
        ("DAILY", None, "daily"),
        (" daily ", None, "daily"),
        ("hourly", cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, "hourly"),
        ("weekly", cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, "weekly"),
        ("monthly", cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, "monthly"),
        ("Weekly", cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, "weekly"),
        (None, cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, cost_mod.GRAIN_ABSENT),
        ("", cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, cost_mod.GRAIN_ABSENT),
        ("   ", cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, cost_mod.GRAIN_ABSENT),
        ("quarterly", cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, "quarterly"),
    ],
)
def test_the_grain_classifier_answers_on_the_declaration(raw, expected_source, expected_label):
    """The unit under all of the above, including the trap it must NOT re-open.

    `date.fromisoformat("2026-W43")` SUCCEEDS on 3.11+ and returns that week's Monday, so a
    parse ahead of a shape check turns a seven-day bucket into one day. This classifier
    reads the `period` ATTRIBUTE and never parses anything, which is asserted below by
    handing it the week KEY: it is not a grain token, so it comes back unrecognised rather
    than as a date of any kind.
    """
    source, _quoted, label = cost_mod._classify_spend_grain(raw)
    assert source == expected_source
    assert label == expected_label
    if source is not None:
        assert source in cost_mod.WINDOW_UNDETERMINED_SOURCES


def test_the_grain_classifier_never_parses_a_period_key_as_a_date():
    """A week KEY in the `period` attribute is an unrecognised grain, never a date."""
    source, quoted, label = cost_mod._classify_spend_grain(_WEEKLY_PERIOD_KEY)
    assert source == cost_mod.WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN
    assert quoted == _WEEKLY_PERIOD_KEY and label == _WEEKLY_PERIOD_KEY


# ───── THE NON-SPEND ROW: a bookkeeping row is not undetermined spend ─────
#
# This table is NOT a pure spend table, and `_fetch_by_use_case` scans it with no filter.
# BOTH write paths keep a sync cursor in it as an ordinary item, with no `date`, no
# `period`, no `use_case_id` and no `total_cost_usd`:
#
#   `spend_aggregator_handler._save_last_sync_timestamp`
#       pk="SYNC_STATE#spend_aggregator" / sk="LAST_RUN"
#   `spend_aggregator.FinOpsDataStoreWriter.save_last_sync_timestamp`
#       pk="META#SPEND_AGGREGATOR"       / sk="LAST_SYNC"
#
# Both were classified as SPEND rows, and having no `period` both landed in the fourth
# bucket - so `total_is_floor` was True on EVERY healthy populated store, telling a customer
# the published total was a lower bound when it covered every spend row there was. The
# doctrine runs in both directions: a total that excludes rows declares itself a floor WITH
# the count, and a total that excludes NOTHING must not claim to be one.
#
# Every test below asserts both halves, because the obvious wrong fixes pass a one-sided
# test. "Drop anything without a `period`" deletes the undetermined buckets' only reachable
# inputs and hides real writer defects. "Match `pk == SYNC_STATE#spend_aggregator`" misses
# the second shape that already exists. "Require the attributes the reader needs" reclassifies
# every genuinely defective spend row as non-spend.

#: The two bookkeeping shapes, verbatim from the two writers. Built here rather than
#: imported so the test fails if a writer changes shape without this reader being told.
def _sync_state_row():
    """`spend_aggregator_handler._save_last_sync_timestamp`'s exact item."""
    now = datetime.now(timezone.utc).isoformat()
    return {
        "pk": "SYNC_STATE#spend_aggregator",
        "sk": "LAST_RUN",
        "last_sync_timestamp": now,
        "updated_at": now,
    }


def _meta_sync_row():
    """`FinOpsDataStoreWriter.save_last_sync_timestamp`'s exact item. A SECOND shape.

    This is why the fix cannot be a `pk` literal or a `SYNC_STATE#` prefix: a different
    class in a different module already writes a different bookkeeping key into the same
    table, and a one-shape fix would leave this one contaminating the census.
    """
    now = datetime.now(timezone.utc).isoformat()
    return {
        "pk": "META#SPEND_AGGREGATOR",
        "sk": "LAST_SYNC",
        "timestamp": now,
        "updated_at": now,
    }


def _identity_holds(resp) -> bool:
    """The published census identity, total over every row the scan saw.

    `in + out + undetermined + non_spend == rows_scanned`. `rows_scanned` keeps meaning
    "rows the scan actually saw" - a non-spend row is excluded from the SPEND census, not
    from the proof that the census is complete.
    """
    return (
        resp.rows_in_window
        + resp.rows_out_of_window
        + resp.window_undetermined_row_count
        + resp.non_spend_rows
    ) == resp.rows_scanned


def test_a_store_of_only_real_spend_rows_is_not_a_floor():
    """THE BUG, stated as the thing that must be true: nothing excluded, so no floor.

    This is the half that was failing in production. Every row in this store is a clean
    daily spend row, the total covers all of them, and claiming a lower bound over them
    would be a false caveat on a customer-facing figure.
    """
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"), _spend_item("trade_surveillance", "8.00")],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)

    assert resp.total_cost_usd == 20.00
    assert resp.total_is_floor is False
    assert "FLOOR" not in (resp.note or "")
    # A MEASURED ZERO, not an absent count: the scan ran and found no non-spend rows.
    assert resp.non_spend_rows == 0
    assert resp.non_spend_key_namespaces == {}
    assert resp.window_undetermined_row_count == 0
    assert resp.rows_scanned == 2 and resp.rows_in_window == 2
    assert _identity_holds(resp)
    # Nothing was skipped, so the disclosure stays silent rather than reporting a zero.
    assert "not spend records" not in (resp.note or "")


def test_the_bookkeeping_rows_are_not_undetermined_spend():
    """The defect, both halves AND both writer shapes.

    HALF ONE: the real total is published and is NOT a floor - the false caveat is gone.
    HALF TWO: the rows do not silently vanish - they are counted, named, and still inside
    `rows_scanned`, so a jump in them is visible.
    """
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"),
         _sync_state_row(),
         _spend_item("trade_surveillance", "8.00"),
         _meta_sync_row()],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)

    # HALF ONE: the real total, with no floor claim over it.
    assert resp.total_cost_usd == 20.00
    assert resp.total_is_floor is False, "a sync cursor holds no spend for a total to miss"
    assert resp.window_undetermined_row_count == 0
    assert resp.window_undetermined == []
    assert "FLOOR" not in resp.note
    # ...and they are not laundered into the spend rows either, under `unknown` or anything
    # else. Two spend rows in, two slug groups out.
    assert {r.foundry_slug for r in resp.by_use_case} == {"kyc_banking", "trade_surveillance"}
    assert UNATTRIBUTED_USE_CASE not in {r.use_case_id for r in resp.by_use_case}

    # HALF TWO: visibly counted, both shapes, with the namespace that caused each.
    assert resp.non_spend_rows == 2
    assert resp.non_spend_key_namespaces == {"SYNC_STATE": 1, "META": 1}
    assert "2 of 4 scanned row(s) are not spend records" in resp.note
    assert "SYNC_STATE 1" in resp.note and "META 1" in resp.note

    # `rows_scanned` still means "rows the scan actually saw" - that is the only figure
    # that proves the census is complete, so excluding a row from the SPEND census must not
    # remove it from here.
    assert resp.rows_scanned == 4
    assert resp.rows_in_window == 2
    assert resp.rows_out_of_window == 0
    assert _identity_holds(resp)

    # The grain census is a census of SPEND rows. `(no period attribute): 2` on a healthy
    # store is the same contaminant wearing a different hat.
    assert resp.grains_observed == {"daily": 2}
    assert "MIXED-GRAIN" not in resp.note


def test_a_genuinely_undetermined_spend_row_still_declares_a_floor():
    """The other half of the doctrine, and the proof the fix did not swallow it.

    A spend row with no `date` is EXACTLY what the fourth bucket is for. The non-spend test
    must not reach it - if it did, the obvious wrong fix ("drop rows with no date/period")
    would pass the two tests above while deleting the defect reporting this file exists for.
    """
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"),
         _sync_state_row(),
         _undated_item("trade_surveillance", "9.99", request_count=5)],
        _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)

    # The undated SPEND row is still a spend row, still undetermined, still a floor.
    assert resp.total_cost_usd == 12.00
    assert resp.total_is_floor is True
    assert resp.window_undetermined_row_count == 1
    assert resp.window_undetermined_cost_usd == 9.99
    assert resp.window_undetermined_request_count == 5
    row = resp.window_undetermined[0]
    assert row.foundry_slug == "trade_surveillance"
    assert row.window_source == cost_mod.WINDOW_UNDETERMINED_NO_DATE
    assert "FLOOR" in resp.note and "$9.99" in resp.note

    # The bookkeeping row is still separated out, and the two facts are reported apart:
    # one row is a defect to fix, the other is normal operation.
    assert resp.non_spend_rows == 1
    assert resp.non_spend_key_namespaces == {"SYNC_STATE": 1}
    # The floor sentence counts against SPEND rows, not against the raw scan: "1 of 3"
    # would call a sync cursor a spend row in the very note that excludes it.
    assert "1 of 2 scanned spend row(s)" in resp.note

    assert resp.rows_scanned == 3 and resp.rows_in_window == 1
    assert _identity_holds(resp)


def test_a_row_outside_the_spend_namespace_that_carries_spend_stays_in_the_census():
    """The GUARD on the exclusion, and why the `pk` test does not stand alone.

    If someone adds a second SPEND-row shape under a different `pk` namespace, a pure key
    test would drop its dollars out of the census in silence - the opposite defect, and a
    worse one, because measured money would disappear with no caveat anywhere. A row that
    makes a claim about spend is therefore classified as spend whatever its key looks like.
    """
    foreign = _spend_item("kyc_banking", "7.50")
    foreign["pk"] = "SPEND_V2#kyc_banking#whatever"
    svc = _cost_service([_spend_item("trade_surveillance", "2.50"), foreign], _mapped_resolver())
    resp = svc.get_by_use_case(days=30)

    assert resp.non_spend_rows == 0, "it carries dollars, tokens and a date - that is spend"
    assert resp.total_cost_usd == 10.00, "the dollars must not vanish"
    assert resp.rows_in_window == 2
    assert resp.total_is_floor is False
    assert _identity_holds(resp)


def test_a_measured_zero_spend_row_is_still_a_spend_row():
    """Every spend marker on this row is FALSY, and it is still a measurement.

    `total_cost_usd=Decimal("0")`, `request_count=0`, `input_tokens=0`, `output_tokens=0`.
    A presence test written with truthiness instead of `is not None` would call this
    bookkeeping and delete a real $0.00 row - the measured zero this file already protects
    once, re-broken from a new direction.
    """
    zero = _spend_item("zero_cost_uc", "0.00", request_count=0, input_tokens=0, output_tokens=0)
    # Outside the SPEND# namespace too, so only the marker test can save it.
    zero["pk"] = "LEGACY#zero_cost_uc"
    svc = _cost_service([zero], _mapped_resolver())
    resp = svc.get_by_use_case(days=30)

    assert resp.non_spend_rows == 0
    assert resp.rows_in_window == 1
    assert len(resp.by_use_case) == 1
    assert resp.by_use_case[0].total_cost_usd == 0.0
    assert resp.total_is_floor is False
    assert _identity_holds(resp)


def test_a_spend_namespace_row_is_spend_however_broken_its_attributes_are():
    """IDENTITY IS NOT VALIDITY. A row under `SPEND#` is a spend row, full stop.

    Strip every spend attribute off a `SPEND#` row and it is still a spend record that the
    writer produced wrongly - which is a defect to REPORT, not a row to reclassify. This is
    the direction the attribute-completeness fix gets wrong, and it is asserted because that
    fix passes every other test in this section.
    """
    broken = {"pk": "SPEND#kyc_banking#whenever", "sk": "MODEL#anthropic.claude-sonnet"}
    svc = _cost_service([_spend_item("kyc_banking", "12.00"), broken], _mapped_resolver())
    resp = svc.get_by_use_case(days=30)

    assert resp.non_spend_rows == 0, "its key says it is spend; its attributes say it is broken"
    assert resp.window_undetermined_row_count == 1
    assert resp.total_is_floor is True, "a broken spend row IS a gap in the total"
    assert resp.grains_observed == {"daily": 1, cost_mod.GRAIN_ABSENT: 1}
    assert _identity_holds(resp)


def test_a_write_stamp_alone_is_not_a_claim_about_spend():
    """Both bookkeeping rows carry a timestamp, so a timestamp cannot be a spend marker.

    `updated_at` / `last_updated` / `timestamp` / `last_sync_timestamp` say WHEN a row was
    written, not WHAT was spent. Admitting any of them to the marker set would defeat the
    test against the exact rows it exists to catch.
    """
    stamps = {
        "pk": "CURSOR#something_new",
        "sk": "STATE",
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "last_updated": datetime.now(timezone.utc).isoformat(),
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    svc = _cost_service([_spend_item("kyc_banking", "12.00"), stamps], _mapped_resolver())
    resp = svc.get_by_use_case(days=30)
    assert resp.non_spend_rows == 1
    assert resp.non_spend_key_namespaces == {"CURSOR": 1}
    assert resp.total_is_floor is False
    assert _identity_holds(resp)
    assert not (cost_mod.SPEND_ROW_MARKER_ATTRIBUTES & {
        "updated_at", "last_updated", "timestamp", "last_sync_timestamp",
    })


def test_the_non_spend_census_survives_a_paged_scan():
    """Same reason as the grain census: a big store is the one most likely to be odd.

    Both counters live outside the `while True` paging loop. A per-page reset would report
    only the last page's non-spend rows and break the identity on every paged store.
    """
    svc = _cost_service([], _mapped_resolver())
    svc._spend_table = _FakeTable(
        [],
        pages=[
            {"Items": [_spend_item("kyc_banking", "12.00"), _sync_state_row()],
             "LastEvaluatedKey": {"pk": "p1"}},
            {"Items": [_spend_item("trade_surveillance", "8.00"), _meta_sync_row()]},
        ],
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.non_spend_rows == 2
    assert resp.non_spend_key_namespaces == {"SYNC_STATE": 1, "META": 1}
    assert resp.rows_scanned == 4 and resp.total_cost_usd == 20.00
    assert resp.total_is_floor is False
    assert _identity_holds(resp)


def test_an_account_id_in_a_pk_namespace_is_masked_before_it_becomes_a_census_key():
    """`pk` is as untrusted as `date` and `period`, and this one becomes a dict KEY.

    Same rule the `grains_observed` keys already follow: a census key is a response field,
    so the mask has to run before the token becomes one. `mask_arn_in_text` first, then
    `mask_account_id`, then truncate.
    """
    leaky = {
        "pk": "arn:aws:iam::123456789012:role/cursor#STATE",
        "sk": "LAST_RUN",
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    svc = _cost_service([_spend_item("kyc_banking", "3.00"), leaky], _mapped_resolver())
    resp = svc.get_by_use_case(days=30)
    assert resp.non_spend_rows == 1
    assert all("123456789012" not in k for k in resp.non_spend_key_namespaces)
    assert "123456789012" not in resp.note
    assert _identity_holds(resp)


def test_the_namespace_census_is_capped_so_the_response_body_stays_bounded():
    """A store of hand-written `#`-free keys must not grow an unbounded response.

    The count stays exact and the identity still holds; only the per-namespace breakdown
    collapses, into a named overflow bucket rather than by dropping keys on the floor.
    """
    strays = [
        {"pk": f"stray_namespace_{i}", "sk": "S", "updated_at": "x"}
        for i in range(cost_mod._NON_SPEND_NAMESPACE_CAP + 7)
    ]
    svc = _cost_service([_spend_item("kyc_banking", "3.00"), *strays], _mapped_resolver())
    resp = svc.get_by_use_case(days=30)

    assert resp.non_spend_rows == len(strays), "the COUNT is never collapsed"
    assert len(resp.non_spend_key_namespaces) <= cost_mod._NON_SPEND_NAMESPACE_CAP + 1
    assert cost_mod.NON_SPEND_NAMESPACE_OVERFLOW in resp.non_spend_key_namespaces
    assert sum(resp.non_spend_key_namespaces.values()) == resp.non_spend_rows
    assert resp.total_is_floor is False
    assert _identity_holds(resp)


def test_a_store_holding_only_bookkeeping_rows_is_an_honest_empty_store():
    """No spend was recorded, and that is the note - not a floor over a $0.00 total.

    The pre-fix response claimed a FLOOR here, over a total of zero, naming two rows of
    excluded spend that contained none.
    """
    svc = _cost_service([_sync_state_row(), _meta_sync_row()], _mapped_resolver())
    resp = svc.get_by_use_case(days=30)
    assert resp.by_use_case == []
    assert resp.total_cost_usd == 0.0
    assert resp.total_is_floor is False
    assert "No per-use-case spend recorded yet" in resp.note
    assert resp.non_spend_rows == 2
    assert resp.rows_scanned == 2 and resp.grains_observed == {}
    assert _identity_holds(resp)


def test_the_two_new_census_fields_are_null_where_nothing_was_scanned():
    """`0` and `{}` here would be measurements of a store nobody read.

    Same rule as the six census fields beside them: `None` means "not counted", `0` means
    "counted, and it was none". A `non_spend_rows=0` on an unreachable table asserts that
    every row in it is a spend row.
    """
    unconfigured = GovernCostService(
        region="us-east-1", spend_table_name="", scope_resolver=_resolver([]),
    ).get_by_use_case(days=30)

    ttl_cache.clear_all()
    unreachable_svc = _cost_service([], _mapped_resolver())
    unreachable_svc._spend_table = _FakeTable([], error=_denied())
    unreachable = unreachable_svc.get_by_use_case(days=30)

    for resp in (unconfigured, unreachable):
        assert resp.rows_scanned is None
        assert resp.non_spend_rows is None, "nothing was attempted, so there is no count"
        assert resp.non_spend_key_namespaces is None
        # The declaration about the READER is still made, with no store to measure.
        assert resp.reported_grain == cost_mod.REPORTED_PERIOD_GRAIN


def test_the_spend_row_test_is_structural_not_a_hardcoded_key():
    """The unit, over both known shapes and the ones nobody has written yet.

    A `pk` literal or a `SYNC_STATE#` prefix match would pass on the first row below and
    fail on the second, which is not hypothetical - the second already exists in this
    codebase, written by a different class in a different module.
    """
    assert cost_mod._is_spend_row(_sync_state_row()) is False
    assert cost_mod._is_spend_row(_meta_sync_row()) is False
    # The next bookkeeping row someone adds, under a namespace nothing here knows about.
    assert cost_mod._is_spend_row(
        {"pk": "WATERMARK#litellm", "sk": "V1", "offset": 42}
    ) is False
    # And the positive direction, which is what makes it a test for what a spend row IS.
    assert cost_mod._is_spend_row(_spend_item("kyc_banking", "1.00")) is True
    assert cost_mod._is_spend_row({"pk": "SPEND#x#y", "sk": "MODEL#m"}) is True
    assert cost_mod._is_spend_row({"total_cost_usd": Decimal("0")}) is True, "a measured zero"
    assert cost_mod._is_spend_row({"request_count": 0}) is True
    # A row with neither a key nor a spend fact has nothing to place it in the census.
    assert cost_mod._is_spend_row({}) is False
    assert cost_mod._non_spend_namespace({}) == cost_mod.NON_SPEND_NAMESPACE_ABSENT
    assert cost_mod._non_spend_namespace({"pk": "   "}) == cost_mod.NON_SPEND_NAMESPACE_ABSENT


def test_the_census_identity_is_a_named_check_and_not_an_inline_coincidence():
    """The identity itself, as the unit, in all three directions.

    `rows_scanned` exists to PROVE the census covers every row the scan returned, and a
    proof nobody evaluates is a claim. The four counters are mutually exclusive branches of
    one loop, so the live path reconciles by construction - which is exactly why the check
    needs its own test rather than riding on a response that could never fail it.
    """
    # Holds: four buckets accounting for every scanned row.
    assert cost_mod._census_shortfall(10, 4, 3, 2, 1) == 0
    # A row that landed in no bucket - rows LOST from the census.
    assert cost_mod._census_shortfall(10, 4, 3, 2, 0) == 1
    # A row counted twice - rows DOUBLED in the census. Negative, not absolute, because
    # over- and under-counting are different defects and the note names which occurred.
    assert cost_mod._census_shortfall(10, 4, 3, 2, 2) == -1
    # The empty store: a measured zero reconciles.
    assert cost_mod._census_shortfall(0, 0, 0, 0, 0) == 0


def test_a_non_reconciling_census_fails_safe_toward_the_floor():
    """What the response does when the identity breaks, and what it must NOT do.

    It must not raise: a `ValueError` would be swallowed by `_fetch_by_use_case`'s own
    `except` and published as an unreachable table - an outage reported about a table that
    was read perfectly - and an `AssertionError` would 500 a customer-facing endpoint and
    be stripped under `python -O` anyway. It fails SAFE instead, in the direction doctrine
    requires: log it, say it in the note, and declare the total a FLOOR, because a census
    that does not add up cannot show which rows the total covers.

    Driven by patching the identity check itself, which is the only seam: the live loop
    cannot be made to disagree with itself through any input.
    """
    svc = _cost_service(
        [_spend_item("kyc_banking", "12.00"), _sync_state_row()], _mapped_resolver(),
    )
    resp = svc.get_by_use_case(days=30)
    assert resp.total_is_floor is False, "the real loop reconciles, so no floor"
    assert "CENSUS DOES NOT RECONCILE" not in (resp.note or "")

    ttl_cache.clear_all()
    broken = _cost_service(
        [_spend_item("kyc_banking", "12.00"), _sync_state_row()], _mapped_resolver(),
    )
    original = cost_mod._census_shortfall
    try:
        cost_mod._census_shortfall = lambda *a, **k: 3
        degraded = broken.get_by_use_case(days=30)
    finally:
        cost_mod._census_shortfall = original

    # No exception, and the measured dollars are still published - they were measured.
    assert degraded.total_cost_usd == 12.00
    assert degraded.source == "finops-spend-store", "the table WAS read; this is not an outage"
    # ...but the total no longer claims to be complete, and says why and by how much.
    assert degraded.total_is_floor is True
    assert "CENSUS DOES NOT RECONCILE" in degraded.note
    assert "3 row(s) are unaccounted for" in degraded.note

    # The other direction of the same break names the other defect.
    ttl_cache.clear_all()
    try:
        cost_mod._census_shortfall = lambda *a, **k: -2
        doubled = _cost_service(
            [_spend_item("kyc_banking", "12.00")], _mapped_resolver(),
        ).get_by_use_case(days=30)
    finally:
        cost_mod._census_shortfall = original
    assert doubled.total_is_floor is True
    assert "2 row(s) are counted twice" in doubled.note


# ───────────────────────── the cache key ─────────────────────────


def _capture_keys(monkeypatch):
    seen = []
    real = cost_mod.get_or_load

    def spy(key, ttl, loader, should_cache=None):
        seen.append(key)
        return real(key, ttl, loader, should_cache=should_cache)

    monkeypatch.setattr(cost_mod, "get_or_load", spy)
    return seen


def test_cache_key_changes_when_the_resolution_changes(monkeypatch):
    """Identical spend data + a different mapping = a different response, so it must
    not be served from the same cache entry."""
    seen = _capture_keys(monkeypatch)
    items = [_spend_item("kyc_banking", "12.00")]

    before_resolver = _resolver([])
    before = _cost_service(items, before_resolver)
    assert before.get_by_use_case(days=30).by_use_case[0].scope_use_case_id is None

    # A use case now claims the slug. The mapping itself is cached for 60s under one key
    # per table, so a change is picked up when that entry expires - invalidated here
    # rather than slept through.
    before_resolver.invalidate()
    after = _cost_service(
        items, _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}]),
    )
    assert after.get_by_use_case(days=30).by_use_case[0].scope_use_case_id == "uc-a1b2c3d4e5"

    assert len(seen) == 2 and seen[0] != seen[1]
    assert all(f"scope={TABLE}@{REGION}" in k for k in seen)


def test_cache_key_is_stable_for_an_unchanged_mapping(monkeypatch):
    seen = _capture_keys(monkeypatch)
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    svc = _cost_service([_spend_item("kyc_banking", "12.00")], resolver)
    svc.get_by_use_case(days=30)
    svc.get_by_use_case(days=30)
    assert seen[0] == seen[1]
    # Second call served from cache: the spend table was scanned once.
    assert len(svc._spend_table.scan_calls) == 1


def test_the_prewarm_row_populates_the_key_the_route_reads(monkeypatch):
    """THE govern/audit/posture PRECEDENT, checked rather than assumed.

    That row sat in `_WARM_PLAN` for weeks warming an entry nobody read, because its key
    carried a table-name set the pre-warmer could not reproduce - and the UI paid a 56.8s
    cold read the whole time. The only caller-supplied component of THIS key is `days`, so
    the sweep's `?days=30` and the route's default must land on one key. Asserted, because
    the failure is silent in both directions: the sweep still returns 200 and the endpoint
    is still correct, just never warm.
    """
    from urllib.parse import parse_qs, urlparse

    from core import cache_prewarm

    row = next(e for e in cache_prewarm._WARM_PLAN
               if e.path.startswith("govern/cost/by-use-case"))
    # The TTL the row DECLARES must be the TTL the service actually uses, or the race
    # arithmetic in _protected_floor is reasoning about a number nothing enforces.
    assert row.ttl_s == cost_mod._COST_TTL

    swept_days = int(parse_qs(urlparse(f"/{row.path}").query)["days"][0])

    seen = _capture_keys(monkeypatch)
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    svc = _cost_service([_spend_item("kyc_banking", "12.00")], resolver)

    # What the sweep's URL resolves to...
    svc.get_by_use_case(days=swept_days)
    # ...and what the route computes from its own default, which is what the UI asks for.
    route_default = GovernCostService.get_by_use_case.__defaults__[0]
    ttl_cache.clear_all()
    svc._spend_table = _FakeTable([_spend_item("kyc_banking", "12.00")])
    svc.get_by_use_case(days=route_default)

    assert seen[0] == seen[1], (
        "the pre-warm sweep must populate the entry the route reads, not a neighbour of it"
    )
    assert f":{swept_days}:" in seen[0], "`days` is in the key, so it must be spelled out"


def test_an_unresolved_response_can_never_share_a_key_with_a_resolved_one(monkeypatch):
    seen = _capture_keys(monkeypatch)
    items = [_spend_item("kyc_banking", "12.00")]

    _cost_service(items, _resolver(error=_denied())).get_by_use_case(days=30)
    assert seen[-1].endswith(":unavailable")

    _cost_service(
        items, _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}]),
    ).get_by_use_case(days=30)
    assert not seen[-1].endswith(":unavailable")
    assert seen[0] != seen[1]


def test_a_scope_unavailable_response_is_not_cached(monkeypatch):
    resolver = _resolver(error=_denied())
    svc = _cost_service([_spend_item("kyc_banking", "12.00")], resolver)
    svc.get_by_use_case(days=30)
    svc.get_by_use_case(days=30)
    # Both the mapping read and the spend scan are retried, because neither result was
    # cacheable - live=False on the response, and should_cache=r[1] on the mapping.
    assert len(svc._spend_table.scan_calls) == 2


# ───────────────────────── the write path ─────────────────────────


def _agg_record(slug, cost="1.5"):
    return AggregatedSpendRecord(
        use_case=slug, team="fsi-compliance", model="anthropic.claude-sonnet",
        period="daily", date="2026-09-20", total_cost_usd=float(cost),
        input_tokens=100, output_tokens=50, request_count=1, avg_latency_ms=120.0,
        last_updated="2026-09-20T00:00:00+00:00",
    )


class _CapturingResource:
    def __init__(self):
        self.written = []
        self.table = MagicMock()
        self.table.meta.client.batch_write_item.side_effect = self._batch_write

    def Table(self, _name):
        return self.table

    def _batch_write(self, RequestItems):
        for _t, reqs in RequestItems.items():
            self.written.extend(r["PutRequest"]["Item"] for r in reqs)
        return {"UnprocessedItems": {}}


def _writer(resolver):
    return FinOpsDataStoreWriter(
        table_name="fsi-control-plane-finops-spend", region=REGION,
        dynamodb_resource=_CapturingResource(), cloudwatch_client=MagicMock(),
        scope_resolver=resolver,
    )


def test_write_promotes_the_anchor_only_for_a_resolved_slug():
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    w = _writer(resolver)
    written = w.write_to_finops(AggregatedSpend(records=[
        _agg_record("kyc_banking"),
        _agg_record("trade_surveillance"),
        _agg_record(UNATTRIBUTED_USE_CASE),
    ]))
    assert written == 3
    items = {i["use_case_id"]: i for i in w._dynamodb.written}

    assert items["kyc_banking"]["scope_use_case_id"] == "uc-a1b2c3d4e5"
    # OMITTED, not null and not "". Once a GSI is keyed on the attribute a null or empty
    # value makes DynamoDB reject the whole PutItem, turning a spend sync into a 500.
    assert "scope_use_case_id" not in items["trade_surveillance"]
    assert "scope_use_case_id" not in items[UNATTRIBUTED_USE_CASE]
    # `use_case_id` keeps holding the SLUG - litellm.py filters on it.
    assert items["kyc_banking"]["pk"] == "SPEND#kyc_banking#2026-09-20"


def test_write_never_attributes_a_conflicted_slug():
    resolver = _resolver([
        {"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"},
        {"use_case_id": "uc-f6a7b8c9d0", "foundry_slug": "kyc_banking"},
    ])
    w = _writer(resolver)
    w.write_to_finops(AggregatedSpend(records=[_agg_record("kyc_banking")]))
    assert "scope_use_case_id" not in w._dynamodb.written[0]


def test_an_unreadable_mapping_never_blocks_a_spend_write():
    """Dollars are the record of record. Attribution is enrichment, and a run that
    writes nothing loses the window for good."""
    w = _writer(_resolver(error=_denied()))
    written = w.write_to_finops(AggregatedSpend(records=[_agg_record("kyc_banking")]))
    assert written == 1
    assert "scope_use_case_id" not in w._dynamodb.written[0]


def test_a_broken_resolver_never_blocks_a_spend_write():
    exploding = MagicMock()
    exploding.resolve_slugs.side_effect = RuntimeError("resolver misconfigured")
    w = _writer(exploding)
    assert w.write_to_finops(AggregatedSpend(records=[_agg_record("kyc_banking")])) == 1
    assert "scope_use_case_id" not in w._dynamodb.written[0]


def test_write_resolves_the_whole_run_with_one_mapping_read():
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    w = _writer(resolver)
    w.write_to_finops(AggregatedSpend(records=[_agg_record("kyc_banking") for _ in range(30)]))
    assert len(resolver.table.scan_calls) == 1


def test_a_run_with_no_real_slugs_never_reads_the_mapping():
    resolver = _resolver([{"use_case_id": "uc-a1b2c3d4e5", "foundry_slug": "kyc_banking"}])
    w = _writer(resolver)
    w.write_to_finops(AggregatedSpend(records=[_agg_record(UNATTRIBUTED_USE_CASE)]))
    assert resolver.table.scan_calls == []


def test_to_dynamo_item_still_works_with_no_scope_map():
    """Back-compat: the mapper's scope argument is optional, and an absent map means
    an absent attribute, never a null one."""
    w = _writer(_resolver([]))
    item = w._to_dynamo_item(_agg_record("kyc_banking"))
    assert "scope_use_case_id" not in item
    assert item["use_case_id"] == "kyc_banking"
    assert item["total_cost_usd"] == Decimal("1.5")
