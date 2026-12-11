"""`live` on an agent-cost response means THE READ SUCCEEDED, not THE LIST IS NON-EMPTY.

══════════════════════════════════════════════════════════════════════════════════════════
THE DEFECT: ONE CONFLATED FLAG BLANKED THE WHOLE FINOPS DASHBOARD SUMMARY
══════════════════════════════════════════════════════════════════════════════════════════

Both agent-cost paths set `live = len(agents) > 0`. On this account nothing carries the
`agent` cost-allocation tag, so zero rows are produced -- which made a SUCCESSFUL read of a
fully-untagged estate indistinguishable from a permissions failure.

`_fetch_dashboard_summary` then treats a not-live agent read as FAILED (correctly, given
what it was told) and degrades the ENTIRE card, because a dashboard summary is read as one
coherent statement. The rendered result was:

    NOT MEASURED: 1 of 7 dashboard reads failed - per-agent AgentCore cost
    (cloudwatch + ce:GetCostAndUsage). The figures on this card are NOT a measurement of
    zero: nothing was read. Grant the named actions, or check the region and credentials.

EVERY CLAUSE OF THAT IS FALSE, and it is this repo's usual defect RUNNING BACKWARDS -- a
measured zero published as an unread. Verified from inside the container 2026-11-17:
`ce:GetCostAndUsage` returned real Bedrock spend, and `cloudwatch:GetMetricData` returned
`StatusCode: Complete` with 0 datapoints for `Operation=InvokeAgentRuntime`.

So it sent an operator after an IAM problem that does not exist -- and because `live` is
`all(ok)`, the other six reads were suppressed with it. After the fix the same card returns
`agent_total_cost_30d: 2199.36`, `total_mtd: 3988.32`, `ai_mtd: 1899.84`,
`anomaly_count_30d: 22`, all previously hidden behind one row count.

SECOND, SEPARATE DEFECT. In `get_agent_costs`, `total_bedrock` was
`sum(a.bedrock_cost for a in agents)` over a CE query grouped by `TAG agent`, and every
untagged group was `continue`d -- so the money left the response entirely and the surface
published **$0.00 against $27,613.24 of measured spend**.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THIS FILE DRIVES THE REAL FUNCTIONS, AND WHAT MY FIRST VERSION GOT WRONG
══════════════════════════════════════════════════════════════════════════════════════════

My first attempt hand-constructed `AgentCostResponse(live=True, ...)` objects and asserted
on them. It passed 9/9 and scored **3 of 10 on mutation** -- every mutation to the actual
service logic SURVIVED, including restoring `live = len(agents) > 0` in both functions.

Of course it did: asserting that a response I built with `live=True` has `live=True` is a
tautology. It tested pydantic, not the fix. This is the failure this repo records as fatal
to a gate ("asserting against a local COPY of the logic under test"), and it was my third
instance of it in one session.

So every test below stubs `aws_clients.client` and drives the shipped functions.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core import aws_clients  # noqa: E402
from services import govern_cost_service as mod  # noqa: E402
from services.govern_cost_service import (  # noqa: E402
    _DASHBOARD_READ_LABELS,
    _dashboard_summary_liveness,
    GovernCostService,
)


# ───────────────────────────── stubs ─────────────────────────────


class _EmptyPaginator:
    """boto3 paginators are objects with `.paginate()`, not dicts. A `__getattr__` that
    returns a dict for everything satisfies `get_paginator(...)` and then explodes on
    `.paginate()` -- which is how a stub can fail in a way that looks like a code bug."""

    def paginate(self, *a, **kw):
        return iter([{"Metrics": [], "ResultsByTime": [], "DimensionValues": []}])


class FakeCE:
    """Cost Explorer that answers with ONE untagged Bedrock group -- this account's shape.

    `$27,613.24, all untagged` is the measured reality: no resource carries the `agent`
    tag, so CE returns the spend under the `untagged` key.
    """

    def __init__(self, amount: float = 27613.24, tag_key: str = "untagged", fail: bool = False):
        self.amount, self.tag_key, self.fail = amount, tag_key, fail
        self.calls = 0

    def get_paginator(self, name):
        return _EmptyPaginator()

    def get_cost_and_usage(self, **kw):
        self.calls += 1
        if self.fail:
            from botocore.exceptions import ClientError
            raise ClientError(
                {"Error": {"Code": "AccessDeniedException", "Message": "no ce:GetCostAndUsage"}},
                "GetCostAndUsage",
            )
        return {"ResultsByTime": [{
            "TimePeriod": {"Start": "2026-06-01", "End": "2026-07-01"},
            "Groups": [{
                "Keys": [f"agent${self.tag_key}"],
                "Metrics": {"UnblendedCost": {"Amount": str(self.amount), "Unit": "USD"}},
            }],
            # `Total` MUST carry UnblendedCost: `_fetch_agentcore_costs` reads
            # `period["Total"]["UnblendedCost"]["Amount"]` for its un-grouped total, and an
            # empty dict there raises KeyError -> the except arm -> `unavailable-fallback`.
            # Worth noting what that proved: the gate's FAILURE arm is real, since an
            # incomplete stub produced exactly the not-live verdict a broken read should.
            "Total": {"UnblendedCost": {"Amount": str(self.amount), "Unit": "USD"}},
        }]}

    def __getattr__(self, name):
        # Any other CE call this path makes returns an empty-but-valid shape, so the test
        # exercises the branch under study rather than an unrelated AttributeError.
        def _empty(*a, **kw):
            return {"ResultsByTime": [], "Metrics": [], "DimensionValues": [],
                    "Total": {"UnblendedCost": {"Amount": "0", "Unit": "USD"}}}
        return _empty


class FakeCW:
    """CloudWatch with NO `InvokeAgentRuntime` series -- the measured state of this account.

    `list_metrics` succeeding with an empty `Metrics` list is the whole point: the call
    WORKS and there is nothing to find.
    """

    def __init__(self, metrics=None):
        self.metrics = metrics or []

    def get_paginator(self, name):
        return _EmptyPaginator()

    def list_metrics(self, **kw):
        return {"Metrics": self.metrics}

    def get_metric_data(self, **kw):
        return {"MetricDataResults": [], "Messages": []}

    def __getattr__(self, name):
        def _empty(*a, **kw):
            return {"Metrics": [], "MetricDataResults": [], "Datapoints": []}
        return _empty


@pytest.fixture
def svc(monkeypatch):
    """A service whose AWS clients are stubs. Returns (service, ce, cw) so a test can
    assert on what was CALLED as well as what came back."""
    ce, cw = FakeCE(), FakeCW()

    def fake_client(name, region=None, *a, **k):
        if name == "ce":
            return ce
        if name == "cloudwatch":
            return cw
        return FakeCW()

    monkeypatch.setattr(aws_clients, "client", fake_client)
    monkeypatch.setattr(mod.aws_clients, "client", fake_client, raising=False)
    s = GovernCostService(region="us-east-1")
    # `_ce()` memoises into `_client`; clear it so the stub is picked up.
    s._client = None
    return s, ce, cw


# ───────────── the fix, driven through the real functions ─────────────


def test_get_agent_costs_is_LIVE_when_the_read_works_and_nothing_is_tagged(svc):
    """THE REGRESSION TEST FOR THE WHOLE INCIDENT.

    Zero rows from a read that worked must be `live=True`. Anything else makes the
    dashboard summary call it a failed read and blank six other measurements.
    """
    s, ce, _ = svc
    r = s._fetch_agent_costs(6, None, 0)
    assert ce.calls > 0, "the test must actually reach Cost Explorer"
    assert r.by_agent == [], "nothing carries the tag, so there are no rows"
    assert r.live is True, "the READ succeeded -- that is what live means"


def test_get_agent_costs_is_NOT_live_when_the_read_actually_fails(svc, monkeypatch):
    """The other side of the branch, so `live=True` is not simply hardcoded."""
    s, _, _ = svc
    failing = FakeCE(fail=True)
    monkeypatch.setattr(aws_clients, "client",
                        lambda n, region=None, *a, **k: failing if n == "ce" else FakeCW())
    s._client = None
    r = s._fetch_agent_costs(6, None, 0)
    assert r.live is False, "an AccessDenied on CE is a failed read"


def test_the_measured_total_survives_when_NOTHING_is_attributable(svc):
    """The $0.00-over-$27,613.24 defect, driven rather than asserted.

    `total_bedrock` is the ATTRIBUTABLE sum and is legitimately 0.00. The measured total
    must still be published, or "none of this is attributable" renders as "there is no
    spend".
    """
    s, _, _ = svc
    r = s._fetch_agent_costs(6, None, 0)
    assert r.total_bedrock == 0.0, "nothing is attributable, which is true"
    assert r.bedrock_total_measured == pytest.approx(27613.24), "and the spend is real"
    assert r.bedrock_untagged == pytest.approx(27613.24), "all of it untagged"
    assert r.bedrock_total_measured != r.total_bedrock


def test_a_TAGGED_group_does_become_attributable(svc, monkeypatch):
    """Crosses the branch the other way: when a tag IS present, the row appears and the
    untagged share drops to zero. Without this, the untagged accounting could be a
    constant that happens to match."""
    s, _, _ = svc
    tagged = FakeCE(amount=500.0, tag_key="checkout-agent")
    monkeypatch.setattr(aws_clients, "client",
                        lambda n, region=None, *a, **k: tagged if n == "ce" else FakeCW())
    s._client = None
    r = s._fetch_agent_costs(6, None, 0)
    assert r.bedrock_total_measured == pytest.approx(500.0)
    assert r.bedrock_untagged == 0.0, "this group carries a tag"
    assert [a.agent_id for a in r.by_agent] == ["checkout-agent"]
    assert r.total_bedrock == pytest.approx(500.0), "and now it IS attributable"


def test_the_attribution_gap_is_STATED_not_left_to_inference(svc):
    """A reader seeing $0.00 must be told the money exists and why it is unattributable."""
    s, _, _ = svc
    note = s._fetch_agent_costs(6, None, 0).note or ""
    assert "27,613.24" in note, "the measured figure must appear"
    assert "NONE of it is attributable" in note
    assert "not a failed read" in note


def test_fetch_agentcore_costs_is_LIVE_on_a_successful_empty_read(svc):
    """The second path -- the one the DASHBOARD uses, which is where the false alarm came
    from. Its `total_bedrock` is the real CE total, so flagging it not-live threw away a
    correct figure as well as misreporting the cause."""
    s, _, _ = svc
    r = s._fetch_agentcore_costs(days=30)
    assert r.by_agent == []
    assert r.live is True
    assert r.source != "unavailable-fallback", "this is a success, not the fallback arm"


# ───────────── the dashboard rule itself, which was never wrong ─────────────


def test_an_empty_failure_list_is_the_only_live_verdict():
    assert _dashboard_summary_liveness([]) == (True, None)


def test_a_failed_read_names_its_grant_and_refuses_live():
    live, note = _dashboard_summary_liveness(["agents"])
    assert live is False
    assert _DASHBOARD_READ_LABELS["agents"] in note
    assert "NOT MEASURED" in note


def test_the_note_still_refuses_to_call_a_failure_a_zero():
    _, note = _dashboard_summary_liveness(["budgets"])
    assert "NOT a measurement of zero" in note
    assert "nothing was read" in note


def test_the_label_map_covers_every_read_so_a_new_one_cannot_be_unnamed():
    """`_dashboard_summary_liveness` divides by `len(_DASHBOARD_READ_LABELS)`, so a read
    added to the futures map without a label mis-states the denominator AND prints a bare
    key at an operator."""
    assert len(_DASHBOARD_READ_LABELS) == 7
    for key, label in _DASHBOARD_READ_LABELS.items():
        assert label and label != key, key
        assert "(" in label and ")" in label, key


def test_both_new_fields_default_to_NULL_because_zero_was_a_false_measurement():
    """REPLACES `test_both_new_fields_default_to_zero_so_older_callers_keep_working`, 2026-11-30.

    THAT TEST'S NAME CARRIED A RATIONALE ITS BODY NEVER SUBSTANTIATED. It was three lines with
    no docstring, asserting `== 0.0` "so older callers keep working" - and there are no older
    callers. Both fields were ADDED on 2026-11-17, the frontend was updated in the same change,
    and the entire consumer set is four files: this model, `govern_cost_service.py`,
    `client.ts` and `FinOps.tsx`. Grepped before changing it.

    WORSE, THE DEFAULT'S ONLY BENEFICIARY WAS A BUG. A `0.0` default helps a caller that does
    arithmetic without a null check - and that caller existed: `attributableBedrockUsd` in
    FinOps computed `Math.max(0, measured - untagged)` and would have reported
    "$0 attributable" for a read that measured nothing.

    WHY NULL IS CORRECT. Two routes share `AgentCostResponse`. `_fetch_agent_costs` computes
    both fields from Cost Explorer. `_fetch_agentcore_costs` constructs the response at TWO
    sites and omitted them at both, so every `/agentcore-costs` response published
    `bedrock_total_measured: 0.0` - indistinguishable from "Cost Explorer returned no Bedrock
    spend". CLAUDE.md recorded this as "DECLARED BUT NOT MEASURABLE ... Backend change needed"
    and was accurate.

    The model's own comment says a zero meaning "none of it is attributable" and a zero meaning
    "there is no spend" must not collapse. The `0.0` default collapsed a THIRD meaning into the
    same zero - "this path does not measure these" - inside the very fields that exist to stop
    exactly that.

    NO BACKEND ARITHMETIC BREAKS. The sums at `govern_cost_service.py:2958-2980` are on LOCAL
    floats initialised to 0.0 and passed in at construction; they are not these model fields.
    """
    from models.govern_cost import AgentCostResponse

    r = AgentCostResponse(period_start="a", period_end="b", live=False, source="s")
    assert r.bedrock_total_measured is None
    assert r.bedrock_untagged is None

    # AND A MEASURED ZERO MUST STILL BE REPRESENTABLE, which is the whole reason the absent
    # value had to be `None` rather than reusing 0: Cost Explorer genuinely returning no
    # Bedrock spend is a real measurement and must not read as a missing one.
    measured_zero = AgentCostResponse(
        period_start="a", period_end="b", live=True, source="s",
        bedrock_total_measured=0.0, bedrock_untagged=0.0,
    )
    assert measured_zero.bedrock_total_measured == 0.0
    assert measured_zero.bedrock_total_measured is not None


def test_the_agentcore_path_states_its_absence_rather_than_defaulting():
    """The explicit `None` at both `_fetch_agentcore_costs` construction sites.

    Asserted over the SOURCE because the alternative is a live AWS read. The point is that the
    absence is DECLARED: relying on the field default would leave a future author free to
    "fix" the missing value by computing a zero, which is the defect being removed. Two sites,
    counted, because one `in` check is satisfied by either copy - the success path and the
    `except` fallback.
    """
    import inspect

    import services.govern_cost_service as svc

    src = inspect.getsource(svc.GovernCostService._fetch_agentcore_costs)
    assert src.count("bedrock_total_measured=None") == 2, (
        "both AgentCostResponse construction sites in _fetch_agentcore_costs must state "
        "bedrock_total_measured=None explicitly - the success path AND the except fallback"
    )
    assert src.count("bedrock_untagged=None") == 2


# ───────────── the window, which I deleted by accident and nothing caught ─────────────


def test_the_WINDOW_fields_exist_on_the_model():
    """REGRESSION TEST FOR MY OWN MISTAKE, 2026-11-17.

    Adding `bedrock_total_measured` / `bedrock_untagged` I replaced this model's whole
    field block, and my replacement omitted `period_start` and `period_end`.

    NOTHING CAUGHT IT, for three compounding reasons:
      1. The service still passes both as kwargs, and pydantic v2 IGNORES unknown kwargs
         by default rather than raising -- so they were accepted and silently discarded on
         every single call, with no error anywhere.
      2. No test asserted the window, so the full backend suite stayed green at 7271.
      3. The frontend interpolated them in a template literal, which STRINGIFIES
         `undefined` rather than skipping it.

    The visible result: the FinOps "Total Bedrock Spend" card rendered the literal text
    "undefined to undefined" directly beneath a real $2,199 figure. Found by driving the
    page; no gate could have found it because none existed.

    A FIGURE WITHOUT ITS WINDOW IS NOT QUOTABLE -- that is the rule this defends. $2,199
    over 30 days and $2,199 over 6 months are different facts.
    """
    from models.govern_cost import AgentCostResponse
    f = AgentCostResponse.model_fields
    assert "period_start" in f, "the window is part of the measurement"
    assert "period_end" in f


def test_the_window_is_OPTIONAL_so_a_degraded_read_does_not_500():
    """Deliberately not required. `_fetch_agentcore_costs` has an `except` arm that builds
    this model without a window; making these mandatory would turn a failed read into a
    server error, trading a soft degrade for a hard one."""
    from models.govern_cost import AgentCostResponse
    r = AgentCostResponse(live=False, source="unavailable-fallback")
    assert r.period_start is None
    assert r.period_end is None


def test_a_successful_fetch_PUBLISHES_the_window(svc):
    """The end-to-end half: the service must actually set it, not merely be able to.

    Asserting only the model's field list would pass against a service that never passes
    the values -- which is exactly the state that shipped.
    """
    s, _, _ = svc
    r = s._fetch_agent_costs(6, None, 0)
    assert r.period_start, "a live read must state when the window starts"
    assert r.period_end, "and when it ends"
    # ISO-ish, because the frontend renders these verbatim.
    assert r.period_start.count("-") == 2, r.period_start
    assert r.period_end.count("-") == 2, r.period_end
