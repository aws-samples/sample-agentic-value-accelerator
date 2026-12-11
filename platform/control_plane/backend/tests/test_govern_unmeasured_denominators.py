"""An honest `None` must survive the ROUTE, not just the service.

Three service fields were made `Optional` so a refused AWS read stops looking like a
measured zero. Each one then hit a call site that would have raised on the null, which is
how a truthful service field turns into a 500 and gets reverted:

1. `DataDomain.table_count` — already `Optional[int]`, already on the wire as `null`,
   while `client.ts` still declared it `number`. A live type lie, not a latent one.
2. `VulnerabilitiesResponse.covered_resources` — `api/routes/govern_security.py` SUMS it
   across governed regions. `0 + None` raises TypeError.
3. `DataCatalogResponse.total_quality_rules` — `api/routes/govern_data_catalog.py` DIVIDES
   by it behind a `> 0` guard. `None > 0` raises TypeError, and the guard itself was the
   bug: a REFUSED read and a GENUINE ZERO took the same branch.

Every test here comes in a pair, and the second half is the load-bearing one. Making a
refusal unmeasured is worthless — worse than worthless — if it also deletes a real zero:
"this account has no scan coverage" and "this catalog has no quality rulesets" are real
findings a reader acts on. So for each field: a refusal is None AND a measured zero is 0.

The route functions are called directly rather than through TestClient. Nothing here
depends on RBAC or on FastAPI's dependency graph; the whole subject is the arithmetic a
null flows into.
"""

import boto3
import pytest
from botocore.stub import Stubber

import api.routes.govern_data_catalog as catalog_route
import api.routes.govern_security as security_route
from models.govern_security import VulnerabilitiesResponse
from services.govern_data_catalog_service import (
    DataCatalogResponse,
    DataDomain,
    QualityRule,
)

#: Never a real account id in a test.
ACCOUNT = "123456789012"


# ══════════════════════════════════════════════════════════════════════════════════════
# (2) covered_resources — the SUM
# ══════════════════════════════════════════════════════════════════════════════════════


def _inspector():
    return boto3.client(
        "inspector2", region_name="us-east-1",
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )


@pytest.fixture
def inspector_stub(monkeypatch):
    """(service, Stubber) with inspector2 pinned to a stub, via the scoped-role factory."""
    import services.govern_security_service as mod

    client = _inspector()
    real = mod.aws_clients.client

    def fake(service_name, region=None, **kw):
        if service_name == "inspector2":
            return client
        return real(service_name, region, **kw)

    monkeypatch.setattr(mod.aws_clients, "client", fake)
    s = Stubber(client)
    s.activate()
    try:
        yield mod.GovernSecurityService(region="us-east-1"), s
    finally:
        s.deactivate()


def _covered(i):
    return {
        "resourceId": f"i-{i:017x}",
        "resourceType": "AWS_EC2_INSTANCE",
        "scanType": "PACKAGE",
        "accountId": ACCOUNT,
    }


def test_a_refused_coverage_read_is_unmeasured_not_zero(inspector_stub):
    """The service half. `covered_resources` was 0 for a denied `inspector2:ListCoverage`,
    which is the reassuring direction of the ambiguity: "nothing is under scan" reads as a
    posture finding, and the only thing marking it as fiction was a clause in `note`."""
    svc, s = inspector_stub
    s.add_response("list_findings", {"findings": []})
    s.add_client_error("list_coverage", service_error_code="AccessDeniedException")

    result = svc._fetch_vulnerabilities(100)

    assert result.covered_resources is None
    assert result.coverage_reads_measured == 0
    assert result.coverage_reads_attempted == 1
    assert "unknown rather than zero" in result.note
    # The old sentence promised a 0 that no longer exists.
    assert "shows 0 rather than a measurement" not in result.note


def test_a_measured_zero_coverage_survives_as_zero(inspector_stub):
    """THE OTHER HALF. Both reads answered and both were empty, so "Inspector2 is not
    enabled or has nothing under scan" is the honest finding and 0 is the honest number.
    If this test ever reads `None`, the fix above deleted a real measurement."""
    svc, s = inspector_stub
    s.add_response("list_findings", {"findings": []})
    s.add_response("list_coverage", {"coveredResources": []})

    result = svc._fetch_vulnerabilities(100)

    assert result.covered_resources == 0
    assert result.coverage_reads_measured == 1
    assert result.coverage_reads_attempted == 1
    assert "not enabled or has no scan coverage" in result.note


def _vulns(covered, measured, attempted, note=None, live=True):
    return VulnerabilitiesResponse(
        total=0, covered_resources=covered,
        coverage_reads_measured=measured, coverage_reads_attempted=attempted,
        live=live, source="inspector2", note=note,
    )


def test_the_fleet_sum_skips_an_unmeasured_region_instead_of_raising():
    """The route half, and the reason the previous pass stopped here: `covered += None`
    raises TypeError, so this endpoint would have 500'd on the honest value."""
    results = [
        ("us-east-1", _vulns(10, 1, 1)),
        ("us-west-2", _vulns(None, 0, 1, note="coverage refused")),
    ]

    merged = security_route._merge_vulns(results, 100)

    assert merged.covered_resources == 10          # the refusal contributes nothing
    assert merged.coverage_reads_measured == 1
    assert merged.coverage_reads_attempted == 2
    # measured + unmeasured == attempted, said out loud next to the number.
    assert "1 of 2 coverage read(s)" in merged.note
    assert "floor" in merged.note


def test_a_measured_zero_region_contributes_zero_and_counts_as_measured():
    """THE OTHER HALF at route scope. The skip is keyed on `is None`, never on falsiness —
    `if region_covered:` would have dropped this region and called the total a floor."""
    results = [
        ("us-east-1", _vulns(7, 1, 1)),
        ("us-west-2", _vulns(0, 1, 1)),
    ]

    merged = security_route._merge_vulns(results, 100)

    assert merged.covered_resources == 7
    assert merged.coverage_reads_measured == 2
    assert merged.coverage_reads_attempted == 2
    assert "coverage read(s)" not in (merged.note or "")   # nothing was excluded


def test_a_fleet_wide_coverage_refusal_is_null_not_zero():
    """No region measured it, so the aggregate is unmeasured. Summing to 0 here would be
    the single-region defect reassembled one level up."""
    results = [
        ("us-east-1", _vulns(None, 0, 1)),
        ("us-west-2", _vulns(None, 0, 1)),
    ]

    merged = security_route._merge_vulns(results, 100)

    assert merged.covered_resources is None
    assert merged.coverage_reads_measured == 0
    assert merged.coverage_reads_attempted == 2
    assert "not measured at all" in merged.note


def test_a_region_that_never_ran_the_coverage_walk_is_not_counted_as_attempted():
    """The outer-except fallback never reaches ListCoverage, so it attempts 0 — a region
    that could not even try must not inflate the denominator of the disclosure."""
    results = [
        ("us-east-1", _vulns(5, 1, 1)),
        ("us-west-2", _vulns(None, 0, 0, live=False)),
    ]

    merged = security_route._merge_vulns(results, 100)

    assert merged.covered_resources == 5
    assert merged.coverage_reads_measured == 1
    assert merged.coverage_reads_attempted == 1
    assert "coverage read(s)" not in (merged.note or "")


# ══════════════════════════════════════════════════════════════════════════════════════
# (3) total_quality_rules — the DIVISION
# ══════════════════════════════════════════════════════════════════════════════════════


@pytest.fixture
def stub_catalog(monkeypatch):
    """`stub_catalog(response)` — pin the data-catalog route's service to one payload."""
    def pin(response: DataCatalogResponse):
        class _Svc:
            def __init__(self, region):
                self.region = region

            def get_catalog_summary(self):
                return response

        monkeypatch.setattr(catalog_route, "GovernDataCatalogService", _Svc)

    return pin


def _rule(name, status):
    return QualityRule(rule_name=name, dataset="db.tbl", status=status, dimension="overall")


def test_a_refused_ruleset_walk_divides_nothing_and_offers_no_setup_advice(stub_catalog):
    """The pre-fix shape: `total_quality_rules: 0`, `pass_rate: null`, and a setup guide
    telling the reader to create rulesets — a recommendation assembled out of an
    AccessDenied, with the real cause sitting in `catalog.note` one object away."""
    stub_catalog(DataCatalogResponse(
        live=True, source="glue-catalog",
        note=("1 databases, 0 tables; data quality rules could not be read "
              "(AccessDeniedException on glue:ListDataQualityRulesets), so the rule count "
              "is unknown rather than zero"),
        domains=[DataDomain(name="db", description="Database: db", table_count=0)],
        total_databases=1, total_tables=0,
        total_quality_rules=None, quality_rules_passing=None,
        degraded=True,
    ))

    out = catalog_route.get_data_quality(_=None)

    assert out["total_rules"] is None
    assert out["passing"] is None
    assert out["total_rules_measured"] is False
    assert out["pass_rate"] is None
    # No advice, because nothing was measured to advise about.
    assert out["setup_guidance"] is None
    assert "unknown rather than zero" in out["note"]
    assert "AccessDeniedException" in out["note"]
    # The fabricated finding this used to publish.
    assert "No data quality rules configured" not in out["note"]


def test_a_measured_zero_still_says_no_rules_and_still_offers_setup(stub_catalog):
    """THE OTHER HALF. Glue answered: this catalog has no rulesets. That IS the finding,
    `total_rules` is a real 0, and the setup guide is earned here and only here."""
    stub_catalog(DataCatalogResponse(
        live=True, source="glue-catalog", note="1 databases, 3 tables",
        domains=[DataDomain(name="db", description="Database: db", table_count=3)],
        total_databases=1, total_tables=3,
        total_quality_rules=0, quality_rules_passing=0,
    ))

    out = catalog_route.get_data_quality(_=None)

    assert out["total_rules"] == 0            # not None: a measured zero survives
    assert out["passing"] == 0
    assert out["total_rules_measured"] is True
    # A ratio over no rules is undefined. Not 0%, not 100%.
    assert out["pass_rate"] is None
    assert out["setup_guidance"] is not None
    assert out["note"] == "No data quality rules configured"


def test_a_measured_denominator_still_divides(stub_catalog):
    """The negative test that keeps the guard falsifiable: a real denominator must still
    produce a real rate, or the fix traded a false zero for a permanent blank."""
    stub_catalog(DataCatalogResponse(
        live=True, source="glue-catalog", note="1 databases, 3 tables",
        domains=[DataDomain(name="db", description="Database: db", table_count=3)],
        quality_rules=[_rule("a", "pass"), _rule("b", "pass"), _rule("c", "fail"),
                       _rule("d", "fail")],
        total_databases=1, total_tables=3,
        total_quality_rules=4, quality_rules_passing=2,
    ))

    out = catalog_route.get_data_quality(_=None)

    assert out["total_rules"] == 4
    assert out["total_rules_measured"] is True
    assert out["pass_rate"] == pytest.approx(50.0)
    assert out["note"] == "4 rules"


def test_a_measured_zero_pass_rate_is_zero_and_not_unmeasured(stub_catalog):
    """`0.0` is a legitimate pass rate and the worst one. It must not be collapsed into the
    unmeasured arm by a truthiness test on the numerator."""
    stub_catalog(DataCatalogResponse(
        live=True, source="glue-catalog", note="1 databases, 1 tables",
        domains=[DataDomain(name="db", description="Database: db", table_count=1)],
        quality_rules=[_rule("a", "fail"), _rule("b", "fail")],
        total_databases=1, total_tables=1,
        total_quality_rules=2, quality_rules_passing=0,
    ))

    out = catalog_route.get_data_quality(_=None)

    assert out["passing"] == 0
    assert out["total_rules_measured"] is True
    assert out["pass_rate"] == pytest.approx(0.0)
    assert out["pass_rate"] is not None


def test_the_summary_route_carries_the_quality_gate(stub_catalog, monkeypatch):
    """`/summary` publishes the same two counts, so it needs the same gate — the frontend
    was reading `total_quality_rules > 0`, and `null > 0` is false in both languages."""
    class _Sens:
        live = False
        source = "macie"
        note = "Macie not enabled"
        # Nothing was read here (`live` False, `reads_measured` 0), so these are None
        # rather than 0 -- a fabricated 0 would be the very defect this module exists to
        # catch. `verdict_states_measured` is 0 for "no count at all"; it is 2 only when
        # GetBucketStatistics actually answered (see
        # govern_data_sensitivity_service.py:209-217, where a MEASURED empty estate does
        # travel as 0/0 with the gate at 2). This stub previously predated the Optional
        # change and omitted the gate field entirely, which made the summary route raise
        # AttributeError.
        buckets_analyzed = None
        buckets_with_sensitive = None
        verdict_states_measured = 0
        # ADDED 2026-11-02, and the reason is worth keeping: the summary route was widened
        # to publish the bounded findings sweep SEPARATELY from Macie's account-wide
        # verdict counts, because the two legitimately disagree (2 buckets with findings
        # inside an estate where Macie has reached a verdict on 46) and both used to be
        # printed under the trusted names. This hand-rolled duck-type stub did not grow
        # the new fields, so the route raised AttributeError here while production was
        # correct — a stale test double, not a defect.
        #
        # `None`, not 0: this stub is the NOTHING-WAS-READ case (`live` False,
        # `verdict_states_measured` 0), and a 0 bucket count would assert a measured empty
        # estate. `is_floor` is False because there is no count for it to qualify.
        buckets_with_findings = None
        buckets_with_findings_is_floor = False
        # The remaining fields the widened route reads. These are COUNTS OF OMISSIONS in
        # Macie's own output, not counts of the estate, so 0 is correct here and matches
        # the production defaults (`detections_unclassified: int = 0`,
        # `unclassified_types: list = []`, `detections_without_count: int = 0` in
        # govern_data_sensitivity_service.py:291-295): nothing was read, so nothing was
        # omitted. Unlike `buckets_with_findings` above, a 0 here asserts no absence
        # rather than a measured empty estate.
        detections_unclassified = 0
        unclassified_types: list = []
        detections_without_count = 0
        setup_guidance = None
        sensitivity_breakdown: list = []
        bucket_classifications: list = []
        top_sensitive_types: list = []
        coverage = None
        macie_status = None
        macie_enabled_since = None
        reads_measured = 0
        reads_attempted = 0
        setup_guidance = None

    class _SensSvc:
        def __init__(self, region):
            pass

        def get_sensitivity_summary(self):
            return _Sens()

    monkeypatch.setattr(catalog_route, "GovernDataSensitivityService", _SensSvc)
    stub_catalog(DataCatalogResponse(
        live=True, source="glue-catalog", note="refused",
        domains=[DataDomain(name="db", description="Database: db", table_count=None)],
        total_databases=1, total_tables=0,
        total_quality_rules=None, quality_rules_passing=None,
        degraded=True,
    ))

    out = catalog_route.get_data_catalog_summary(_=None)

    assert out["catalog"]["total_quality_rules"] is None
    assert out["catalog"]["quality_rules_measured"] is False
    assert out["catalog"]["domains_table_count_measured"] == 0
    assert out["catalog"]["domains_table_count_attempted"] == 1


# ══════════════════════════════════════════════════════════════════════════════════════
# (1) table_count — the per-row null the FRONTEND was mistyping
# ══════════════════════════════════════════════════════════════════════════════════════


def test_a_refused_table_listing_reaches_the_domains_payload_as_null(stub_catalog):
    """The urgent one. This null was ALREADY on the wire while `client.ts` declared
    `table_count: number`, so every consumer was reading a type lie. The route must keep
    sending it, and must say how many rows are numbers so `total_tables` is legible as a
    floor rather than a count."""
    stub_catalog(DataCatalogResponse(
        live=True, source="glue-catalog",
        note=("2 databases, at least 2 tables; table listing failed for 1 database(s) "
              "(AccessDeniedException on glue:GetTables): denied; those databases report "
              "an unknown table count, not zero, and the table total is an undercount"),
        domains=[
            DataDomain(name="readable", description="Database: readable", table_count=2),
            DataDomain(name="denied", description="Database: denied", table_count=None),
        ],
        total_databases=2, total_tables=2,
        degraded=True, complete=False,
    ))

    out = catalog_route.get_data_domains(_=None)

    rows = {d["name"]: d["table_count"] for d in out["domains"]}
    assert rows == {"readable": 2, "denied": None}
    assert out["domains_table_count_measured"] == 1
    assert out["domains_table_count_attempted"] == 2
    assert out["total_tables"] == 2          # the refused database adds nothing, not a 0
    assert "unknown table count, not zero" in out["note"]


def test_a_database_with_genuinely_no_tables_reaches_the_payload_as_zero(stub_catalog):
    """THE OTHER HALF. An empty Glue database is a measured 0 and must render as 0, not as
    "unknown" — the taxonomy chip and the catalog bar chart both branch on exactly this."""
    stub_catalog(DataCatalogResponse(
        live=True, source="glue-catalog", note="1 databases, 0 tables",
        domains=[DataDomain(name="empty", description="Database: empty", table_count=0)],
        total_databases=1, total_tables=0,
    ))

    out = catalog_route.get_data_domains(_=None)

    assert out["domains"][0]["table_count"] == 0
    assert out["domains"][0]["table_count"] is not None
    assert out["domains_table_count_measured"] == 1
    assert out["domains_table_count_attempted"] == 1


def test_the_two_route_handlers_are_sync(stub_catalog):
    """`tests/test_api_route_handlers_are_sync.py` enforces this repo-wide; pinned here too
    because the direct calls above would silently return a coroutine instead of a payload
    if either handler ever grew an `async`."""
    import inspect

    for fn in (catalog_route.get_data_quality, catalog_route.get_data_domains,
               catalog_route.get_data_catalog_summary,
               security_route.get_vulnerabilities):
        assert not inspect.iscoroutinefunction(fn), fn.__name__
