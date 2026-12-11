"""FinOps honesty gates: a failed AWS read must never arrive as a measured zero.

Four separate defects, all of the shape "a value the code cannot express is substituted
rather than withheld", each of which published an answer indistinguishable from a healthy
measurement:

  1. `/govern/cost/dashboard-summary` returned `live=True` with EVERY read failed. Seven
     sub-fetchers caught bare `Exception` and returned 0.0/0, the futures loop substituted
     the same zeros on timeout, one of them converted an honest `live=False` into a zero,
     and the return then set `live=True` / `source="cost-explorer+budgets+agentcore"` /
     `note=None` unconditionally. So the one reachable answer for an account with no Cost
     Explorer grant was a green all-clear: $0 spend, 0 budgets, **0 budgets over 100%** -
     over a live budget breach. No path through the method yielded `live=False`, and
     `should_cache=lambda r: r.live` pinned exactly that answer for 120 seconds.

  2. A budget with no `BudgetLimit` became a limit of $0.00 and a `pct_used` of 0.0 -
     green, 0% of its limit - while its real spend was still summed into the
     actual-versus-limit headline. The row subtracted from the denominator and added to
     the numerator at the same time, and the `if limit > 0` guard meant it could never
     raise the over-80%/over-100% counts that make the headline a warning.

  3. Per-resource cost pagination broke at 10 pages, DISCARDED the surviving
     `NextPageToken`, and published `total` / `resource_count` / `live=true` / `note=None`
     - byte-identical to a complete enumeration.

  4. `_fetch_agentcore_service_spend` had no failure sentinel, so a swallowed exception and
     a genuine $0.00 both took the rate-estimate arm and the note said Cost Explorer "was
     unavailable" for both - a claim about AVA's access made on behalf of an account that
     had simply spent nothing.

Every test here asserts a VALUE, and each is mutation-proven against the original code.
A test that only drives the happy path would pass against all four defects.
"""

from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError

from core import ttl_cache
from services.govern_cost_service import (
    _DASHBOARD_READ_LABELS,
    _dashboard_summary_liveness,
    _split_budget_rows,
    GovernCostService,
)
from services.govern_cost_resource_service import _MAX_PAGES, GovernCostResourceService

REGION = "us-east-1"


@pytest.fixture(autouse=True)
def _clean_cache():
    """The TTL cache is process-global and these keys embed the region."""
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def _denied(op: str) -> ClientError:
    return ClientError(
        {"Error": {"Code": "AccessDeniedException", "Message": f"not authorized to {op}"}}, op
    )


def _svc() -> GovernCostService:
    return GovernCostService(region=REGION, govern_region=REGION)


# ───────────────────────── 1. dashboard-summary liveness ─────────────────────────


def test_liveness_is_live_only_when_nothing_failed():
    live, note = _dashboard_summary_liveness([])
    assert live is True
    assert note is None


def test_liveness_is_false_when_any_read_failed_and_names_it():
    live, note = _dashboard_summary_liveness(["budgets"])
    assert live is False
    assert note is not None
    # The GRANT is named, because "something failed" is not actionable.
    assert "budgets:DescribeBudgets" in note
    # And the note says the figures are not a measurement of zero, which is the whole
    # point - a reader looking at `budgets_over_100_pct: 0` must not read it as "no
    # budget is breached".
    assert "NOT a measurement of zero" in note


def test_liveness_publishes_the_denominator():
    live, note = _dashboard_summary_liveness(["mtd", "budgets"])
    assert live is False
    assert f"2 of {len(_DASHBOARD_READ_LABELS)}" in note


@pytest.mark.parametrize("failed", [[k] for k in sorted(_DASHBOARD_READ_LABELS)])
def test_liveness_no_single_failure_can_be_live(failed):
    """Every one of the seven, individually. `all(ok)` is the rule, not "any read worked"."""
    live, _ = _dashboard_summary_liveness(failed)
    assert live is False


def test_dashboard_summary_all_reads_denied_is_not_live(monkeypatch):
    """THE HEADLINE DEFECT. Everything denied used to return live=True with zeros."""
    svc = _svc()
    ce = MagicMock()
    ce.get_cost_and_usage.side_effect = _denied("GetCostAndUsage")
    ce.get_anomalies.side_effect = _denied("GetAnomalies")
    monkeypatch.setattr(svc, "_ce", lambda: ce)
    monkeypatch.setattr(
        "core.aws_clients.client",
        lambda *a, **k: (_ for _ in ()).throw(_denied("GetCallerIdentity")),
    )
    monkeypatch.setattr(
        svc, "_fetch_agentcore_costs",
        lambda **k: (_ for _ in ()).throw(_denied("GetMetricData")),
    )

    out = svc._fetch_dashboard_summary()

    assert out.live is False, "every AWS read failed and the response claimed to be live"
    assert out.source != "cost-explorer+budgets+agentcore"
    assert out.note and "NOT MEASURED" in out.note
    # The zeros are still on the wire (the model's fields are non-Optional), so the
    # `live` flag is the ONLY thing standing between them and a reader. Assert both:
    # the zero AND the flag that disqualifies it.
    assert out.budgets_over_100_pct == 0
    assert out.total_mtd == 0.0


def test_dashboard_summary_one_failed_read_is_not_live(monkeypatch):
    """A PARTIAL failure is not live either, and the note names which half is missing.

    Six good numbers beside one substituted zero is the dangerous case, not the safe one:
    the row reads as one coherent statement about the account.
    """
    svc = _svc()
    ce = MagicMock()
    ce.get_cost_and_usage.return_value = {
        "ResultsByTime": [{"Total": {"UnblendedCost": {"Amount": "100.0"}}}]
    }
    ce.get_anomalies.return_value = {"Anomalies": []}
    monkeypatch.setattr(svc, "_ce", lambda: ce)
    # Budgets is the one that fails.
    monkeypatch.setattr(
        "core.aws_clients.client",
        lambda *a, **k: (_ for _ in ()).throw(_denied("DescribeBudgets")),
    )
    monkeypatch.setattr(
        svc, "_fetch_agentcore_costs",
        lambda **k: MagicMock(live=True, by_agent=[], total=0.0),
    )

    out = svc._fetch_dashboard_summary()

    assert out.live is False
    assert "budgets:DescribeBudgets" in (out.note or "")
    # The spend DID read, so it is on the wire - this is not a test that a failure blanks
    # everything, it is a test that the flag is honest.
    assert out.total_mtd == 100.0


def test_dashboard_summary_all_reads_ok_is_live(monkeypatch):
    """The counter-test. Without it, a method hardwired to live=False would pass above."""
    svc = _svc()
    ce = MagicMock()
    ce.get_cost_and_usage.return_value = {
        "ResultsByTime": [{"Total": {"UnblendedCost": {"Amount": "250.5"}}}]
    }
    ce.get_anomalies.return_value = {"Anomalies": [{"AnomalyId": "a"}]}
    monkeypatch.setattr(svc, "_ce", lambda: ce)

    budgets = MagicMock()
    budgets.describe_budgets.return_value = {
        "Budgets": [{
            "BudgetName": "ai-spend",
            "BudgetLimit": {"Amount": "100"},
            "CalculatedSpend": {"ActualSpend": {"Amount": "150"}},
            "TimeUnit": "MONTHLY",
        }]
    }
    sts = MagicMock()
    sts.get_caller_identity.return_value = {"Account": "000000000000"}

    def _client(service, *a, **k):
        return sts if service == "sts" else budgets

    monkeypatch.setattr("core.aws_clients.client", _client)
    monkeypatch.setattr(
        svc, "_fetch_agentcore_costs",
        lambda **k: MagicMock(live=True, by_agent=["x"], total=12.0),
    )

    out = svc._fetch_dashboard_summary()

    assert out.live is True
    assert out.note is None
    assert out.source == "cost-explorer+budgets+agentcore"
    # And the breach is reported, which is what the all-zero answer was hiding.
    assert out.budgets_over_100_pct == 1


def test_dashboard_summary_honest_false_from_agent_costs_is_a_failed_read(monkeypatch):
    """An honest live=False from the agent-cost path is a FAILED READ, not zero agents.

    This sub-fetcher used to convert it to `{count: 0, total: 0.0}`, which is the sharpest
    instance of the defect: a downstream honest-degrade was laundered into a measurement.
    """
    svc = _svc()
    ce = MagicMock()
    ce.get_cost_and_usage.return_value = {"ResultsByTime": []}
    ce.get_anomalies.return_value = {"Anomalies": []}
    monkeypatch.setattr(svc, "_ce", lambda: ce)

    budgets = MagicMock()
    budgets.describe_budgets.return_value = {"Budgets": []}
    sts = MagicMock()
    sts.get_caller_identity.return_value = {"Account": "000000000000"}
    monkeypatch.setattr(
        "core.aws_clients.client",
        lambda service, *a, **k: sts if service == "sts" else budgets,
    )
    monkeypatch.setattr(
        svc, "_fetch_agentcore_costs",
        lambda **k: MagicMock(live=False, by_agent=[], total=0.0),
    )

    out = svc._fetch_dashboard_summary()

    assert out.live is False
    assert "per-agent AgentCore cost" in (out.note or "")


def test_dashboard_summary_mom_is_not_published_when_a_month_is_unread(monkeypatch):
    """An unread last month used to make mtd_change_pct 0.0 — "+0.0% MoM", a flat month."""
    svc = _svc()
    calls = {"n": 0}

    def _cau(**kwargs):
        calls["n"] += 1
        # The last-month total query is the second submitted; fail every query whose
        # window starts before this month by failing all but the first.
        if calls["n"] == 1:
            return {"ResultsByTime": [{"Total": {"UnblendedCost": {"Amount": "900.0"}}}]}
        raise _denied("GetCostAndUsage")

    ce = MagicMock()
    ce.get_cost_and_usage.side_effect = _cau
    ce.get_anomalies.return_value = {"Anomalies": []}
    monkeypatch.setattr(svc, "_ce", lambda: ce)
    monkeypatch.setattr(
        "core.aws_clients.client",
        lambda *a, **k: (_ for _ in ()).throw(_denied("DescribeBudgets")),
    )
    monkeypatch.setattr(svc, "_fetch_agentcore_costs", lambda **k: MagicMock(live=False))

    out = svc._fetch_dashboard_summary()

    assert out.live is False
    assert out.mtd_change_pct == 0.0  # withheld, and the flag says so


# ───────────────────────── 2. limitless budgets ─────────────────────────


def test_split_budget_rows_withholds_a_budget_with_no_limit():
    rows = [
        {"BudgetName": "with-limit", "BudgetLimit": {"Amount": "100"}},
        {"BudgetName": "ri-utilisation"},                       # BudgetLimit absent entirely
        {"BudgetName": "explicit-none", "BudgetLimit": None},   # present and null
        {"BudgetName": "zero", "BudgetLimit": {"Amount": "0"}},  # a $0 limit assesses nothing
        {"BudgetName": "junk", "BudgetLimit": {"Amount": "not-a-number"}},
    ]
    assessable, unassessable = _split_budget_rows(rows)
    assert [b["BudgetName"] for b in assessable] == ["with-limit"]
    assert sorted(b["BudgetName"] for b in unassessable) == [
        "explicit-none", "junk", "ri-utilisation", "zero",
    ]


def test_split_budget_rows_handles_empty_and_none():
    assert _split_budget_rows([]) == ([], [])
    assert _split_budget_rows(None) == ([], [])


def test_get_budgets_excludes_a_limitless_budget_from_the_totals(monkeypatch):
    """The arithmetic defect: the row subtracted from the denominator and added to the
    numerator, and could never raise the over-80%/over-100% counts."""
    svc = _svc()
    budgets = MagicMock()
    budgets.describe_budgets.return_value = {
        "Budgets": [
            {
                "BudgetName": "ai-spend", "BudgetLimit": {"Amount": "1000"},
                "CalculatedSpend": {"ActualSpend": {"Amount": "400"}},
                "TimeUnit": "MONTHLY",
            },
            {
                # A SAVINGS_PLANS_UTILIZATION budget: no BudgetLimit, real spend.
                "BudgetName": "sp-utilisation", "BudgetType": "SAVINGS_PLANS_UTILIZATION",
                "CalculatedSpend": {"ActualSpend": {"Amount": "7777"}},
                "TimeUnit": "MONTHLY",
            },
        ]
    }
    sts = MagicMock()
    sts.get_caller_identity.return_value = {"Account": "000000000000"}
    monkeypatch.setattr(
        "core.aws_clients.client",
        lambda service, *a, **k: sts if service == "sts" else budgets,
    )

    out = svc.get_budgets()

    assert len(out.budgets) == 1, "a budget with no limit must not be rendered at 0%"
    assert out.total_limit == 1000.0
    # The $7,777 is NOT in the numerator of a 1000-dollar denominator.
    assert out.total_actual == 400.0
    assert out.note and "1 budget(s) carry no spending limit" in out.note
    assert "1 of 2 budgets" in out.note
    # No row anywhere claims 0% of a $0 limit.
    assert all(b.limit > 0 for b in out.budgets)


def test_get_budgets_with_all_limits_present_has_no_exclusion_note(monkeypatch):
    """Counter-test: the note must not fire when there is nothing to disclose."""
    svc = _svc()
    budgets = MagicMock()
    budgets.describe_budgets.return_value = {
        "Budgets": [{
            "BudgetName": "ai-spend", "BudgetLimit": {"Amount": "1000"},
            "CalculatedSpend": {"ActualSpend": {"Amount": "400"}}, "TimeUnit": "MONTHLY",
        }]
    }
    sts = MagicMock()
    sts.get_caller_identity.return_value = {"Account": "000000000000"}
    monkeypatch.setattr(
        "core.aws_clients.client",
        lambda service, *a, **k: sts if service == "sts" else budgets,
    )

    out = svc.get_budgets()
    assert len(out.budgets) == 1
    assert out.note is None


def test_dashboard_budget_count_excludes_limitless_rows(monkeypatch):
    """`budget_count` renders under the label "active budgets" beside over-80/over-100.

    Counting a row that structurally cannot raise either of those read as one comfortably
    inside its limit.
    """
    svc = _svc()
    ce = MagicMock()
    ce.get_cost_and_usage.return_value = {"ResultsByTime": []}
    ce.get_anomalies.return_value = {"Anomalies": []}
    monkeypatch.setattr(svc, "_ce", lambda: ce)
    budgets = MagicMock()
    budgets.describe_budgets.return_value = {
        "Budgets": [
            {"BudgetName": "ri", "BudgetType": "RI_UTILIZATION"},
            {
                "BudgetName": "ai", "BudgetLimit": {"Amount": "10"},
                "CalculatedSpend": {"ActualSpend": {"Amount": "20"}},
            },
        ]
    }
    sts = MagicMock()
    sts.get_caller_identity.return_value = {"Account": "000000000000"}
    monkeypatch.setattr(
        "core.aws_clients.client",
        lambda service, *a, **k: sts if service == "sts" else budgets,
    )
    monkeypatch.setattr(
        svc, "_fetch_agentcore_costs",
        lambda **k: MagicMock(live=True, by_agent=[], total=0.0),
    )

    out = svc._fetch_dashboard_summary()

    assert out.budget_count == 1, "the limitless RI budget must not be counted"
    assert out.budgets_over_100_pct == 1
    assert out.note and "carry no BudgetLimit" in out.note


# ───────────────────────── 3. resource-cost truncation ─────────────────────────


class _PagedCe:
    """A `ce` stand-in returning `pages` pages, each with one distinct resource."""

    def __init__(self, pages: int):
        self.pages = pages
        self.calls = 0

    def get_cost_and_usage_with_resources(self, **kwargs):
        self.calls += 1
        body = {
            "ResultsByTime": [{
                "Groups": [{
                    "Keys": [f"arn:aws:bedrock:us-east-1:000000000000:inference-profile/p{self.calls}"],
                    "Metrics": {"UnblendedCost": {"Amount": "1.00"}},
                }]
            }]
        }
        if self.calls < self.pages:
            body["NextPageToken"] = f"tok{self.calls}"
        return body


def test_resource_costs_eleven_pages_is_published_as_a_floor(monkeypatch):
    """ELEVEN, not ten. A 10-page fixture never crosses the branch the cap sits on."""
    assert _MAX_PAGES == 10, "this fixture is sized to cross the cap by exactly one page"
    svc = GovernCostResourceService(region=REGION)
    ce = _PagedCe(pages=11)
    monkeypatch.setattr(svc, "_ce", lambda: ce)

    out = svc._fetch_by_resource(days=14)

    assert ce.calls == _MAX_PAGES, "pagination must still stop at the billable cap"
    assert out.truncated is True
    assert out.pages_read == _MAX_PAGES
    assert out.resource_count == _MAX_PAGES
    assert out.note and "FLOOR, NOT A TOTAL" in out.note
    assert "10-page" in out.note


def test_resource_costs_within_the_cap_is_not_truncated(monkeypatch):
    """Counter-test. Without it, `truncated=True` hardwired would pass above."""
    svc = GovernCostResourceService(region=REGION)
    ce = _PagedCe(pages=3)
    monkeypatch.setattr(svc, "_ce", lambda: ce)

    out = svc._fetch_by_resource(days=14)

    assert ce.calls == 3
    assert out.truncated is False
    assert out.pages_read == 3
    assert out.resource_count == 3
    assert out.note is None


def test_resource_costs_exactly_at_the_cap_with_no_token_is_complete(monkeypatch):
    """The boundary. Ten pages and no surviving token IS a complete enumeration, and
    flagging it would cry wolf on every account that happens to have exactly 10 pages."""
    svc = GovernCostResourceService(region=REGION)
    ce = _PagedCe(pages=_MAX_PAGES)
    monkeypatch.setattr(svc, "_ce", lambda: ce)

    out = svc._fetch_by_resource(days=14)

    assert ce.calls == _MAX_PAGES
    assert out.truncated is False
    assert out.note is None


# ───────────────────────── 4. AgentCore $0.00 vs unread ─────────────────────────

_USAGE = {"agent-a": {"cpu_hours": 1.0, "mem_hours": 10.0}}


def test_agentcore_compute_distinguishes_unread_from_measured_zero():
    alloc_unread, basis_unread = GovernCostService._allocate_agentcore_compute(_USAGE, None)
    alloc_zero, basis_zero = GovernCostService._allocate_agentcore_compute(_USAGE, 0.0)
    alloc_real, basis_real = GovernCostService._allocate_agentcore_compute(_USAGE, 50.0)

    assert basis_unread == "rate-estimate-unread"
    assert basis_zero == "rate-estimate-zero"
    assert basis_real == "allocated"
    # The two rate-estimate arms produce the SAME numbers, which is exactly why the basis
    # has to differ: the figures cannot tell a reader which happened.
    assert alloc_unread == alloc_zero
    assert sum(alloc_real.values()) == pytest.approx(50.0)


def test_agentcore_compute_notes_say_which_of_the_two_happened():
    note_unread = GovernCostService._agentcore_compute_note(
        {"agent-a": 0.1}, "rate-estimate-unread"
    )
    note_zero = GovernCostService._agentcore_compute_note(
        {"agent-a": 0.1}, "rate-estimate-zero"
    )

    assert note_unread != note_zero
    assert "could NOT BE READ" in note_unread
    # The zero case must NOT claim Cost Explorer was unavailable - that is a false
    # statement about AVA's access made on behalf of an account that spent nothing.
    assert "unavailable" not in note_zero.lower()
    assert "reports $0.00" in note_zero
    assert "a measurement, not a failure" in note_zero


def test_agentcore_compute_no_usage_is_its_own_state():
    alloc, basis = GovernCostService._allocate_agentcore_compute({}, None)
    assert (alloc, basis) == ({}, "no-usage")
    assert GovernCostService._agentcore_compute_note({}, "no-usage") is None


def test_agent_costs_note_carries_no_retracted_tag_advice(monkeypatch):
    """The /agent-costs note told the reader to "tag Bedrock resources with the agent
    name", which is the advice the service's own comment retracts at length: an
    InvokeModel call is not a tagged resource, so there is nothing to tag."""
    svc = _svc()
    ce = MagicMock()
    ce.get_cost_and_usage.return_value = {"ResultsByTime": []}
    monkeypatch.setattr(svc, "_ce", lambda: ce)
    monkeypatch.setattr(svc, "_fetch_agentcore_usage_hours", lambda *a, **k: {})

    out = svc._fetch_agent_costs(months=1)

    note = out.note or ""
    assert "tag Bedrock resources" not in note
    assert "PRO-RATA share" in note
    assert "attribution-readiness" in note
    # And no hand-typed profile count can live in a rendered string.
    assert "0 exist" not in note
