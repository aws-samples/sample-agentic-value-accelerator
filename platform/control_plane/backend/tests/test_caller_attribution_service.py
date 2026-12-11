"""The attribution endpoint must apportion real reads, and refuse when a read is missing.

`test_caller_attribution.py` proves the MATH on pure functions. This proves the SERVICE
wires those functions to three real reads and degrades correctly when any of them fails --
which is the half a pure-function suite cannot see, and the half I got wrong earlier today
when a hand-built response object made a cost gate score 3/10 on mutation.

THE THREE READS, each degrading independently:
  1. Cost Explorer by USAGE_TYPE *and REGION* -> per-model-per-region cost. The base.
  2. The Bedrock invocation log IN EVERY REGION WITH SPEND -> (identity, model, tokens).
  3. The model catalog -> the modelId/name join table.

THE FIXTURE IS A TWO-REGION ESTATE ON PURPOSE. A single-region fixture passed while the
service read one region and reported the other region's spend -- 96.8% of the reference
account's bill -- as unattributable. A fixture that cannot see the defect is not a gate.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core import aws_clients  # noqa: E402
from core.caller_attribution import (  # noqa: E402
    MAP_MATCHED,
    MAP_UNMAPPED,
    MAP_UNREADABLE,
    TIER_DERIVED,
)
from services.govern_cost_service import GovernCostService  # noqa: E402

ROLE = "arn:aws:sts::123456789012:assumed-role/ai-trust-platform-api-lambda-role"
PROD = f"{ROLE}/ai-trust-production-workload"
EVAL_ID = "arn:aws:sts::123456789012:assumed-role/AVAGovernModelEvalRole/creds-for-bedrock-client"

SONNET_ID = "anthropic.claude-sonnet-4-5-20250929-v1:0"
NOVA_ID = "amazon.nova-pro-v1:0"

#: USAGE_TYPE keys COPIED FROM A LIVE `ce:GetCostAndUsage` on the reference account,
#: 2026-11-17, not invented -- and that distinction already caught this file out once.
#:
#: An earlier version of this fixture used `USE1-amazon.nova-pro-v1-mantle-input-tokens-
#: standard`, reasoning by analogy from the real Claude key
#: (`USW2-anthropic.claude-opus-5-mantle-...`). That string is not a shape AWS emits for
#: Nova, so `_model_from_usage_type` returned the raw SKU `amazon.nova-pro-v1-mantle`
#: instead of `Nova Pro`, it joined to nothing on the log side, and the Nova row
#: apportioned to $0.00. The test was RIGHT and the fixture was WRONG -- which is the
#: failure mode worth pinning: a plausible-looking fake makes a join test prove nothing,
#: because both sides agree on a key that production never produces.
#:
#: Verified against the real parser the same day:
#:   USE1-NovaPro-input-tokens                              -> 'Nova Pro'
#:   USE1-Claude4.5Sonnet-input-tokens-cross-region-global   -> 'Claude Sonnet 4.5'
#:   USE1-TitanEmbedText-input-tokens-standard               -> 'TitanEmbedText'
#: Note the two genuinely different shapes: a display-name SKU (`Claude4.5Sonnet`,
#: `NovaPro`) and a model-id SKU (`anthropic.claude-opus-5-mantle`). Both reach the parser
#: on this account, so both belong in a fixture that claims to exercise the join.
SONNET_USAGE = "USE1-Claude4.5Sonnet-input-tokens-cross-region-global"
NOVA_USAGE = "USE1-NovaPro-input-tokens"
TITAN_USAGE = "USE1-TitanEmbedText-input-tokens-standard"

EAST, WEST = "us-east-1", "us-west-2"


class FakeCE:
    """Bedrock cost grouped by USAGE_TYPE *and REGION*, in the real two-format shape."""

    def __init__(self, groups=None, fail=False):
        self.fail = fail
        #: (usage_type, region, amount)
        self.groups = groups if groups is not None else [
            (SONNET_USAGE, EAST, "80.0"),
            (NOVA_USAGE, WEST, "20.0"),
        ]

    def get_cost_and_usage(self, **kw):
        if self.fail:
            from botocore.exceptions import ClientError
            raise ClientError({"Error": {"Code": "AccessDeniedException", "Message": "no ce"}}, "GetCostAndUsage")
        # TWO GroupBy KEYS, matching the real call: USAGE_TYPE then REGION. Asserted here
        # because the region half of the key space is only exercised if the fake supplies
        # it in the same shape and ORDER the real API does -- `Keys[1]` is the region.
        assert [g["Key"] for g in kw.get("GroupBy", [])] == ["USAGE_TYPE", "REGION"], (
            "the fixture must mirror the real GroupBy, or the region half is untested"
        )
        return {"ResultsByTime": [{
            "TimePeriod": {"Start": "2026-10-18", "End": "2026-11-17"},
            "Groups": [
                {"Keys": [u, reg], "Metrics": {"UnblendedCost": {"Amount": v, "Unit": "USD"}}}
                for u, reg, v in self.groups
            ],
            "Total": {"UnblendedCost": {"Amount": "100.0", "Unit": "USD"}},
        }]}

    def __getattr__(self, name):
        def _empty(*a, **k):
            return {"ResultsByTime": [], "Total": {"UnblendedCost": {"Amount": "0", "Unit": "USD"}}}
        return _empty


class FakeLogsFleet:
    """A Logs Insights estate: different rows per region, and per-region failure.

    `aws_clients.client("logs", region)` is called once per region with spend, so the fake
    has to be region-aware too. A single shared fake would answer identically everywhere
    and the multi-region read would look correct while being untested.
    """

    def __init__(self, rows_by_region=None, fail_regions=(), status="Complete"):
        self.rows_by_region = rows_by_region if rows_by_region is not None else {
            EAST: [(PROD, SONNET_ID, "4000", "8971")],
            WEST: [(EVAL_ID, NOVA_ID, "1000", "7802")],
        }
        self.fail_regions = set(fail_regions)
        self.status = status
        self.queried: list = []

    def for_region(self, region):
        return _FakeLogsRegion(self, region)


class _FakeLogsRegion:
    def __init__(self, fleet, region):
        self.fleet, self.region = fleet, region

    def start_query(self, **kw):
        self.fleet.queried.append(self.region)
        if self.region in self.fleet.fail_regions:
            from botocore.exceptions import ClientError
            raise ClientError(
                {"Error": {"Code": "ResourceNotFoundException", "Message": "no log group"}},
                "StartQuery",
            )
        return {"queryId": f"q-{self.region}"}

    def get_query_results(self, **kw):
        return {"status": self.fleet.status, "results": [
            [{"field": "who", "value": w}, {"field": "model", "value": m},
             {"field": "tokens", "value": t}, {"field": "calls", "value": c}]
            for w, m, t, c in self.fleet.rows_by_region.get(self.region, [])
        ]}

    def __getattr__(self, name):
        def _empty(*a, **k):
            return {}
        return _empty


class FakeBedrock:
    def __init__(self, names=None):
        self.names = names if names is not None else ["ava-prod_checkout-us-amazon-nova-pro-v1-0"]

    def list_inference_profiles(self, **kw):
        return {"inferenceProfileSummaries": [{"inferenceProfileName": n} for n in self.names]}

    def __getattr__(self, name):
        def _empty(*a, **k):
            return {}
        return _empty


class FakeRuleTable:
    """The caller-rule DynamoDB table.

    DEFAULTS TO `ResourceNotFoundException`, which is the live state: the table is created
    by Terraform and has not been applied. `caller_rule_store` maps exactly that one
    exception to the EMPTY rule set, because a feature that was never provisioned has no
    rules -- which is a measurement, not a failed read.
    """

    def __init__(self, items=None, missing=True, denied=False):
        self.items, self.missing, self.denied = items or [], missing, denied
        self.queries = 0

    def query(self, **kw):
        from botocore.exceptions import ClientError
        self.queries += 1
        if self.denied:
            raise ClientError(
                {"Error": {"Code": "AccessDeniedException", "Message": "no"}}, "Query")
        if self.missing:
            raise ClientError(
                {"Error": {"Code": "ResourceNotFoundException", "Message": "no table"}},
                "Query")
        return {"Items": self.items}


class FakeDynamoResource:
    def __init__(self, table):
        self._table = table

    def Table(self, name):  # noqa: N802 - boto3's own casing
        return self._table


def _wire(monkeypatch, ce, fleet, bedrock, rule_table=None):
    def fake_client(name, region=None, *a, **k):
        if name == "logs":
            return fleet.for_region(region)
        if name == "ce":
            return ce
        if name == "bedrock":
            return bedrock
        return FakeBedrock()

    monkeypatch.setattr(aws_clients, "client", fake_client)
    # PATCH WHAT THE SOURCE DOES: `caller_rule_store` calls
    # `aws_clients.resource("dynamodb", ...).Table(...)`, so patching `.client` alone left
    # a REAL DynamoDB request going out of the suite. `conftest._DynamoDBWriteBlocked`
    # caught it immediately and named the 251-row incident that guard exists for.
    table = rule_table if rule_table is not None else FakeRuleTable()
    monkeypatch.setattr(
        aws_clients, "resource",
        lambda name, region=None, *a, **k: FakeDynamoResource(table),
    )
    return table


@pytest.fixture
def svc(monkeypatch):
    ce, fleet, bedrock = FakeCE(), FakeLogsFleet(), FakeBedrock()
    _wire(monkeypatch, ce, fleet, bedrock)
    s = GovernCostService(region=EAST, govern_region=EAST)
    s._client = None
    # The catalog join table, stubbed at the service seam so the test does not depend on
    # another service's reachability.
    monkeypatch.setattr(
        s, "_model_name_for_log_id",
        lambda mid, cat: {SONNET_ID: "Claude Sonnet 4.5", NOVA_ID: "Nova Pro"}.get(mid, mid),
    )
    return s, ce, fleet, bedrock


@pytest.fixture
def raw_svc(monkeypatch):
    """A service with `_model_name_for_log_id` NOT stubbed.

    The `svc` fixture stubs that method at the seam so the apportionment tests do not
    depend on the model catalog's reachability. That stub returns its input unchanged for
    an unknown id -- so a test of the JOIN ITSELF written against `svc` asserts the stub
    and not the method, which is exactly what happened on first write here: eight tests
    failed reporting the full ARN back, because the lambda handed it straight through.

    Patching the thing under test is a silent way to prove nothing. This fixture exists so
    the join tests reach real code.
    """
    ce, fleet, bedrock = FakeCE(), FakeLogsFleet(), FakeBedrock()
    _wire(monkeypatch, ce, fleet, bedrock)
    s = GovernCostService(region=EAST, govern_region=EAST)
    s._client = None
    return s


def test_THE_FIXTURE_ITSELF_parses_to_the_names_the_log_side_joins_on(svc):
    """A JOIN TEST WHOSE TWO SIDES ARE BOTH FAKE PROVES NOTHING. Pin the fake.

    This is the gate for the defect described on `SONNET_USAGE` above: an invented
    usage-type string made every apportionment assertion in this file pass or fail for a
    reason unrelated to the code under test. A fake CE key is only legitimate if the REAL
    parser turns it into the same model name the log-side stub emits -- otherwise the join
    is being tested against a key space production never emits.
    """
    s, _, fleet, _ = svc
    parsed = {u: s._model_from_usage_type(u) for u in (SONNET_USAGE, NOVA_USAGE, TITAN_USAGE)}
    assert parsed[SONNET_USAGE] == "Claude Sonnet 4.5"
    assert parsed[NOVA_USAGE] == "Nova Pro"
    assert parsed[TITAN_USAGE] == "TitanEmbedText"

    log_side = {
        s._model_name_for_log_id(mid, {})
        for rows in fleet.rows_by_region.values() for _, mid, _, _ in rows
    }
    assert log_side == {parsed[SONNET_USAGE], parsed[NOVA_USAGE]}, (
        "the two key spaces must meet; if this fails the fixture is wrong, not the parser"
    )


def test_it_apportions_per_model_across_real_callers(svc):
    """The end-to-end shape, with the reference account's own caller names.

    Claude Sonnet 4.5 costs $80 in us-east-1 and only the prod workload used it; Nova Pro
    costs $20 in us-west-2 and only the eval role used it. The REAL check is that each
    row's cost comes only from the model/region scopes it used -- asserted per row.
    """
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)
    assert r.live is True
    by_id = {row.identity: row for row in r.rows}
    assert "ai-trust-platform-api-lambda-role/ai-trust-production-workload" in by_id
    prod = by_id["ai-trust-platform-api-lambda-role/ai-trust-production-workload"]
    assert prod.tokens_by_model == {f"Claude Sonnet 4.5 ({EAST})": 4000}
    assert prod.cost_usd == pytest.approx(80.0), "only the scope it actually used"
    ev = by_id["AVAGovernModelEvalRole/creds-for-bedrock-client"]
    assert ev.tokens_by_model == {f"Nova Pro ({WEST})": 1000}
    assert ev.cost_usd == pytest.approx(20.0)


# ─────────────────── the region is part of the key, not just the loop ───────────────────


def test_EVERY_REGION_WITH_SPEND_is_queried_not_just_the_govern_region(svc):
    """THE DEFECT, DIRECTLY. Measured on the reference account 2026-11-17: 96.8% of
    Bedrock spend was in us-west-2 while this read only `govern_region` (us-east-1), and
    97% of the money came back "unapportionable" with a note blaming absent logging -- when
    a 46 MB invocation log group in us-west-2 held exactly those records.

    The service is constructed with `govern_region=us-east-1`, so a single-region read
    would query only us-east-1 and leave the Nova spend stranded.
    """
    s, _, fleet, _ = svc
    r = s._fetch_caller_attribution(days=30)
    assert sorted(fleet.queried) == [EAST, WEST], "both spend regions must be queried"
    assert r.regions_with_spend == [EAST, WEST]
    assert r.regions_read == [EAST, WEST]
    assert r.regions_unread == []
    assert r.unapportionable_usd == pytest.approx(0.0), "nothing stranded by region"


def test_the_SAME_model_in_two_regions_does_not_pool_its_bill(svc):
    """THE ARITHMETIC DISCRIMINATOR for putting the region IN THE KEY.

    One model, two regions, priced very differently; one caller in each, with EQUAL tokens:

        Claude Sonnet 4.5 in us-east-1   $90   <- prod caller, 1000 tokens
        Claude Sonnet 4.5 in us-west-2   $10   <- eval caller, 1000 tokens

    Region-scoped (correct):  prod = $90, eval = $10.
    Region-POOLED (the bug):  $100 x 1000/2000 = $50 each.

    Equal token counts are the point -- they make the pooled answer differ from the scoped
    one, so this cannot pass if someone keys apportionment on the bare model name again.
    """
    s, ce, fleet, _ = svc
    ce.groups = [(SONNET_USAGE, EAST, "90.0"), (SONNET_USAGE, WEST, "10.0")]
    fleet.rows_by_region = {
        EAST: [(PROD, SONNET_ID, "1000", "10")],
        WEST: [(EVAL_ID, SONNET_ID, "1000", "10")],
    }
    r = s._fetch_caller_attribution(days=30)
    by_id = {row.identity: row for row in r.rows}
    prod = by_id["ai-trust-platform-api-lambda-role/ai-trust-production-workload"]
    ev = by_id["AVAGovernModelEvalRole/creds-for-bedrock-client"]
    assert prod.cost_usd == pytest.approx(90.0)
    assert ev.cost_usd == pytest.approx(10.0)
    assert prod.cost_usd != pytest.approx(50.0, abs=0.01), "pooled across regions"
    assert r.reconciles is True


def test_a_region_whose_LOG_cannot_be_read_is_NAMED_and_its_spend_is_not_attributed(svc):
    """A PARTIAL READ MUST SAY WHICH PART. Coverage, not a failed input.

    us-west-2 has $20 of spend and no readable log group. The us-east-1 answer stays
    valid, the us-west-2 money becomes unapportionable, and the REASON is published --
    otherwise a customer reads "unattributable" and goes looking for a pricing problem.
    """
    s, _, fleet, _ = svc
    fleet.fail_regions = {WEST}
    r = s._fetch_caller_attribution(days=30)
    assert r.live is True, "us-east-1 answered; this is a coverage bound, not a dead read"
    assert r.regions_read == [EAST]
    assert r.regions_unread == [WEST]
    assert r.apportioned_usd == pytest.approx(80.0)
    assert r.unapportionable_usd == pytest.approx(20.0)
    assert r.reconciles is True, "80 + 20 == 100"
    assert WEST in (r.note or "")
    assert "invocation log could not be read" in (r.note or "")


def test_when_NO_region_answers_the_read_is_dead_not_a_zero(svc):
    s, _, fleet, _ = svc
    fleet.fail_regions = {EAST, WEST}
    r = s._fetch_caller_attribution(days=30)
    assert r.live is False
    assert r.rows == []
    assert r.regions_read == []
    assert "not a finding of zero spend per caller" in (r.note or "")


def test_a_CE_group_with_no_region_keeps_its_money_in_the_total(svc):
    """Credits and some global line items come back with no usable region. That money
    cannot be attributed, and dropping it is the $27,613-renders-as-$0 defect."""
    s, ce, _, _ = svc
    ce.groups = [(SONNET_USAGE, EAST, "80.0"), (NOVA_USAGE, "NoRegion", "20.0")]
    r = s._fetch_caller_attribution(days=30)
    assert r.measured_usd == pytest.approx(100.0)
    assert r.unapportionable_usd == pytest.approx(20.0)
    assert r.reconciles is True
    assert r.regions_with_spend == [EAST], "NoRegion is not a region to go querying"


# ─────────────────────────── the accounting identity ───────────────────────────


def test_the_accounting_identity_is_published_and_balances(svc):
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)
    assert r.measured_usd == pytest.approx(100.0)
    assert r.apportioned_usd == pytest.approx(100.0)
    assert r.unapportionable_usd == pytest.approx(0.0)
    assert r.reconciles is True
    assert "measured" in r.reconcile_statement


def test_note_does_NOT_restate_the_two_fields_that_already_carry_themselves(svc):
    """A DUPLICATED CAVEAT READS AS TWO CAVEATS, and I shipped this for an hour.

    `note` used to begin `[TOKEN_BASIS_NOTE, statement]`. Both are dedicated response
    fields, so the built surface -- which renders `token_basis_note`,
    `reconcile_statement` AND `note` in its method footer -- printed the same 60-word
    paragraph twice. Found by driving the page, not by reading the code.

    Both directions are asserted: the dedicated fields must still be POPULATED (deleting
    them is the opposite defect), and `note` must not repeat them.
    """
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)

    # The dedicated fields still carry the content.
    assert "not a measurement of one caller's bill" in r.token_basis_note
    assert "measured" in r.reconcile_statement and "apportioned" in r.reconcile_statement

    # And `note` does not restate either of them.
    assert r.token_basis_note not in (r.note or "")
    assert r.reconcile_statement not in (r.note or "")
    # The default fixture has NO rule table provisioned, which is worth one line because it
    # explains why no use case is claimed. That is new information, not a restatement.
    assert r.note == "no caller-rule store is provisioned, so no custom rules exist"


def test_note_is_None_when_every_read_was_clean_and_nothing_needs_saying(svc, monkeypatch):
    """A note that always speaks is a note nobody reads.

    With a PROVISIONED rule store holding a usable rule, there is no degrade, no coverage
    gap and no unapportionable money -- so the response says nothing rather than restating
    the token-basis field and the reconcile statement, which have their own fields. An
    earlier version emitted "N custom caller rule(s) loaded" on every clean read.
    """
    s, ce, fleet, bedrock = svc
    table = FakeRuleTable(
        items=[{"pattern": "ai-trust-production-workload", "use_case_id": "checkout",
                "specificity": 5, "label": "prod checkout"}],
        missing=False,
    )
    _wire(monkeypatch, ce, fleet, bedrock, rule_table=table)
    s._client = None
    r = s._fetch_caller_attribution(days=30)
    assert r.note is None, f"expected silence, got {r.note!r}"
    # And the stored rule actually took effect, so this is not silence from doing nothing.
    by_id = {row.identity: row for row in r.rows}
    assert by_id["ai-trust-platform-api-lambda-role/ai-trust-production-workload"].use_case_id == "checkout"


def test_note_still_carries_what_NO_other_field_carries(svc):
    """The other half: emptying `note` must not become a way to hide a degrade.

    Crosses the branch -- an unread region is reported ONLY in `note` prose (the structured
    `regions_unread` list carries the names, but not what the operator should do), so this
    is the case that proves the field is still load-bearing.
    """
    s, _, fleet, _ = svc
    fleet.fail_regions = {WEST}
    r = s._fetch_caller_attribution(days=30)
    assert r.note, "a degraded read must still say something"
    assert "invocation log could not be read" in r.note
    assert "logs:StartQuery" in r.note, "and must name the operator's fix"


def test_cost_for_a_model_the_LOG_NEVER_SAW_is_named_not_dropped(svc):
    """The $27,613-renders-as-$0 defect, at the service level.

    Cost Explorer charges for a third model that no invocation mentions. Nobody can be
    charged for it, and it must not silently leave the total.
    """
    s, ce, _, _ = svc
    ce.groups = [
        (SONNET_USAGE, EAST, "80.0"),
        (NOVA_USAGE, WEST, "20.0"),
        (TITAN_USAGE, EAST, "15.0"),
    ]
    r = s._fetch_caller_attribution(days=30)
    assert r.measured_usd == pytest.approx(115.0)
    assert r.apportioned_usd == pytest.approx(100.0)
    assert r.unapportionable_usd == pytest.approx(15.0)
    assert r.reconciles is True, "100 + 15 == 115"
    assert "no invocation record matched" in (r.note or "")


# ─────────────────────────── degrade paths ───────────────────────────


def test_a_FAILED_cost_read_is_not_live_and_not_a_zero(svc, monkeypatch):
    """No measured total means nothing to apportion. That is not $0.00 per caller."""
    s, _, fleet, bedrock = svc
    _wire(monkeypatch, FakeCE(fail=True), fleet, bedrock)
    s._client = None
    r = s._fetch_caller_attribution(days=30)
    assert r.live is False
    assert "Cost Explorer did not answer" in (r.note or "")


def test_an_INCOMPLETE_query_is_a_failed_read_not_an_empty_estate(svc, monkeypatch):
    """A Logs Insights query that times out must not read as "no callers"."""
    s, ce, _, bedrock = svc
    _wire(monkeypatch, ce, FakeLogsFleet(status="Timeout"), bedrock)
    s._client = None
    r = s._fetch_caller_attribution(days=30)
    assert r.live is False
    assert r.rows == []


def test_a_TRUNCATED_identity_read_publishes_its_counts_as_a_FLOOR(svc, monkeypatch):
    """Crossing the record ceiling, which no fixture could reach before.

    `len(rows) >= limit` survived being mutated to `False` because the limit was a
    hardcoded 10,000 and the fixture had 1 row per region -- the branch was never crossed.
    The limit is a module constant now, so this patches it down and asserts BOTH
    directions: at the ceiling the counts are a floor, below it they are not.
    """
    import services.govern_cost_service as mod

    s, _, _, _ = svc
    assert s._fetch_caller_attribution(days=30).total_is_floor is False, "below the ceiling"

    monkeypatch.setattr(mod, "CALLER_SPLIT_RECORD_LIMIT", 1)
    r = s._fetch_caller_attribution(days=30)
    assert r.total_is_floor is True
    assert "FLOOR" in (r.note or "")


# ─────────────────────────── the window and the tier ───────────────────────────


def test_the_window_travels_with_the_figures(svc):
    """A figure without its window is not quotable -- $2,199 over 30 days and over 6
    months are different facts. This is the field I deleted by accident earlier today."""
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)
    assert r.window_days == 30
    assert r.period_start and r.period_end
    assert r.period_start.count("-") == 2


def test_every_row_declares_the_DERIVED_tier(svc):
    """A derived figure must never render where a reader expects metered dollars."""
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)
    assert r.tier == TIER_DERIVED
    assert r.rows and all(row.tier == TIER_DERIVED for row in r.rows)
    assert "not a measurement of one caller's bill" in r.token_basis_note


# ─────────────────────────── mapping ───────────────────────────


def test_profile_names_bootstrap_the_rules_and_an_unclaimed_caller_is_UNMAPPED(svc):
    """Zero-config attribution: the profile name `ava-prod_checkout-...` claims the caller
    whose session mentions it, and the eval role -- which no profile names -- comes back
    `no-rule-matched` with its cost still counted."""
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)
    by_id = {row.identity: row for row in r.rows}
    ev = by_id["AVAGovernModelEvalRole/creds-for-bedrock-client"]
    assert ev.map_source == MAP_UNMAPPED
    assert ev.use_case_id is None
    assert ev.cost_usd == pytest.approx(20.0), "unmapped money is still counted"
    assert r.unmapped_count >= 1


def test_a_claimed_caller_is_attributed_to_its_use_case(svc):
    """Crosses the branch: a profile whose id appears in the session name claims it."""
    s, _, _, bedrock = svc
    bedrock.names = ["ava-ai-trust-production-workload-us-amazon-nova-pro-v1-0"]
    r = s._fetch_caller_attribution(days=30)
    by_id = {row.identity: row for row in r.rows}
    prod = by_id["ai-trust-platform-api-lambda-role/ai-trust-production-workload"]
    assert prod.map_source == MAP_MATCHED
    assert prod.use_case_id == "ai-trust-production-workload"
    assert r.attributed_count >= 1


def test_the_census_partitions_the_rows(svc):
    """attributed + unmapped + unknown == len(rows), AND EACH BUCKET IS ASSERTED.

    THE IDENTITY ALONE IS NOT A GATE -- found by mutation 2026-11-17. With a fixture whose
    callers are all unmapped, `unmapped = len(callers) - attributed - unknown` and
    `unmapped = len(callers)` give the SAME answer, and so does `unknown = 0`. Both
    mutations survived. The identity is only load-bearing when the buckets are
    simultaneously non-trivial, so this asserts the values, not just their sum.
    """
    s, _, _, bedrock = svc
    bedrock.names = ["ava-ai-trust-production-workload-us-amazon-nova-pro-v1-0"]
    r = s._fetch_caller_attribution(days=30)
    assert len(r.rows) == 2
    assert r.attributed_count == 1
    assert r.unmapped_count == 1
    assert r.unknown_count == 0
    assert r.attributed_count + r.unmapped_count + r.unknown_count == len(r.rows)


def test_an_UNREADABLE_rule_SOURCE_makes_every_caller_UNKNOWN_not_unattributed(svc, monkeypatch):
    """THE DEFECT MUTATION FOUND, and it was real rather than a missing test.

    `_ava_profile_names` returned `[]` when the `list_inference_profiles` call FAILED, so
    `classify_caller` never saw `rules is None`, `MAP_UNREADABLE` was unreachable from the
    service, and a failed rule read was published as an estate where nobody claims anything.

    That is the same error as a DENIED tag read counted as an untagged agent -- unknown
    rendered as absent -- which is precisely what `core/caller_attribution`'s MEASURED /
    UNMEASURED split exists to prevent. The pure module was right and the seam discarded it.

    The costs stay measured and `live` stays True: both AWS reads succeeded. It is the
    MAPPING that is unknown, and those are separable claims.
    """
    s, ce, fleet, _ = svc

    class Exploding:
        def list_inference_profiles(self, **kw):
            raise RuntimeError("list_inference_profiles denied")

        def __getattr__(self, name):
            return lambda *a, **k: {}

    _wire(monkeypatch, ce, fleet, Exploding())
    s._client = None
    r = s._fetch_caller_attribution(days=30)
    assert r.unknown_count == len(r.rows) == 2, "unreadable rules => UNKNOWN, not unmapped"
    assert r.unmapped_count == 0
    assert r.attributed_count == 0
    assert all(row.map_source == MAP_UNREADABLE for row in r.rows)
    assert r.live is True, "both AWS reads succeeded; only the mapping is unknown"
    assert r.apportioned_usd == pytest.approx(100.0), "cost is still measured and split"
    assert "UNKNOWN rather than unattributed" in (r.note or "")


# ──────────────── the modelId join: the other half of the 97% defect ────────────────
#
# These drive `_model_name_for_log_id` with an EMPTY catalog on purpose, so they exercise
# the fallback path rather than the lookup. The catalog is the primary join and is stubbed
# everywhere else in this file; the fallback is what was broken.


@pytest.mark.parametrize("profile_id,expected", [
    # THE DEFECT: `global.` was absent from the routing-prefix set. Measured 2026-11-17,
    # us-west-2's invocation log reports this id for 19,100 calls / 10.8M tokens -- the
    # records behind $2,127 of spend, i.e. 96.8% of the account's Bedrock bill. Fixing the
    # multi-region read alone still attributed only 3.0%; with this it is 99.8%.
    ("global.anthropic.claude-opus-5", "Claude Opus 5"),
    # Versions must stay DISTINCT through the canonicaliser, or two models merge into one
    # row and each is charged for the other's tokens.
    ("global.anthropic.claude-sonnet-5-5", "Claude Sonnet 5.5"),
    ("us.anthropic.claude-sonnet-5", "Claude Sonnet 5"),
    # A dated version suffix is trimmed.
    ("us.anthropic.claude-haiku-4-5-20251001-v1:0", "Claude Haiku 4.5"),
    ("anthropic.claude-sonnet-4-5-20250929-v1:0", "Claude Sonnet 4.5"),
])
def test_a_cross_region_profile_id_canonicalises_to_the_SAME_name_cost_explorer_uses(
    raw_svc, profile_id, expected
):
    """The join is a STRUCTURAL match, not a similarity guess, and this pins both ends.

    Cost Explorer's dotted SKU and the log's profile id carry the same
    `<vendor>.<family>-<tier>-<version>` stem; CE appends `-mantle`, the log prepends a
    routing prefix. Asserting only the log side would let the canonicaliser drift away from
    CE and silently stop joining, so the CE side is asserted in the same test.
    """
    s = raw_svc
    arn = f"arn:aws:bedrock:us-west-2:123456789012:inference-profile/{profile_id}"
    assert s._model_name_for_log_id(arn, {}) == expected
    assert s._model_name_for_log_id(profile_id, {}) == expected, "ARN or bare id, same answer"

    # The CE end of the same join, so the two cannot diverge unnoticed.
    stem = profile_id.split(".", 1)[1] if profile_id.split(".", 1)[0] in {"us", "global"} else profile_id
    import re as _re
    stem = _re.sub(r"-\d{8}-v\d+(?::\d+)?$", "", stem)
    ce_name = s._model_from_usage_type(f"USW2-{stem}-mantle-output-tokens-global-standard")
    assert ce_name == expected, f"CE side gives {ce_name!r}, log side gives {expected!r}"


def test_the_profile_ARN_s_account_id_never_reaches_tokens_by_model(raw_svc):
    """`tokens_by_model` IS A PUBLISHED FIELD and the log's modelId is a full ARN.

    `arn:aws:bedrock:<region>:<account>:inference-profile/<id>` carries a 12-digit account
    id, which this repo treats as a leak in any payload. The scope key is built from this
    function's RETURN, so a fall-through that returned the input unchanged would publish
    one. Asserted on an id the canonicaliser deliberately declines, which is the only path
    that returns the input.
    """
    s = raw_svc
    arn = "arn:aws:bedrock:us-west-2:123456789012:inference-profile/vendor.unrecognised-thing"
    out = s._model_name_for_log_id(arn, {})
    assert "123456789012" not in out
    assert out == "vendor.unrecognised-thing", "declined, but with the ARN prefix stripped"


def test_an_unrecognised_model_id_is_returned_UNCHANGED_rather_than_guessed(raw_svc):
    """Declining is the honest answer: an unmatched scope sends its spend to
    `unapportionable_usd` where it is named, whereas a guess charges a caller for a model
    they never called."""
    s = raw_svc
    assert s._model_name_for_log_id("some-future-model-v9", {}) == "some-future-model-v9"


def test_the_catalog_WINS_over_the_canonicaliser(raw_svc):
    """The catalog is the join table; the canonicaliser is the fallback. A catalog entry
    must not be overridden by a derived name."""
    s = raw_svc
    cat = {"global.anthropic.claude-opus-5": "Catalog Name Wins"}
    assert s._model_name_for_log_id("global.anthropic.claude-opus-5", cat) == "Catalog Name Wins"


def test_an_invocation_with_NO_model_id_is_named_not_blank(raw_svc):
    """An empty string would render as the scope " (us-west-2)" and read as a model called
    nothing."""
    s = raw_svc
    assert s._model_name_for_log_id("", {}) == "(unknown model)"
    assert s._model_name_for_log_id(None, {}) == "(unknown model)"  # type: ignore[arg-type]


# ──────────────── spend by KIND of principal, at the service level ────────────────


def test_the_response_groups_spend_by_PRINCIPAL_KIND_and_it_reconciles(svc):
    """The primary breakdown, because the use-case one is near-empty on a real estate.

    Measured 2026-11-18: 97.3% of this account's Bedrock spend came from a human IAM user,
    AVA's own eval tooling and the Bedrock console -- none of which a business use case
    should claim. `by_kind` is what makes that visible without any configuration.

    THE ROLLUP MUST AGREE WITH THE ROWS. A summary that can disagree with the table beneath
    it is how one screen shows two different totals.
    """
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)
    assert r.by_kind, "the breakdown must be published"
    assert sum(k["cost_usd"] for k in r.by_kind) == pytest.approx(r.apportioned_usd)
    assert sum(k["callers"] for k in r.by_kind) == len(r.rows)


def test_each_row_carries_its_kind_AND_the_basis_that_verdict_rests_on(svc):
    """The kind is INFERRED; the cost and tokens beside it are MEASURED. The basis is what
    keeps those apart on one row, so a reader is never shown an inference wearing a
    measurement's confidence."""
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)
    assert r.rows
    for row in r.rows:
        assert row.principal_kind, row.identity
        assert row.kind_basis in {"arn-structure", "naming-convention", "unclassified"}
        assert row.kind_detail, "every classification says why"


def test_the_fixtures_two_callers_classify_as_WORKLOAD_and_PLATFORM_TOOLING(svc):
    """Crosses two different kinds with two different bases, so the wiring is exercised
    rather than merely present. The eval role is AVA's own tooling; the Lambda role is a
    real workload -- and only the second is a kind a use case may claim."""
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)
    by_id = {row.identity: row for row in r.rows}
    prod = by_id["ai-trust-platform-api-lambda-role/ai-trust-production-workload"]
    ev = by_id["AVAGovernModelEvalRole/creds-for-bedrock-client"]
    assert prod.principal_kind == "workload"
    assert ev.principal_kind == "platform-tooling"
    kinds = {k["kind"]: k for k in r.by_kind}
    assert kinds["workload"]["claimable"] is True
    assert kinds["platform-tooling"]["claimable"] is False, (
        "AVA's own tooling is real cost, but it belongs to running the platform"
    )


# ──────────────── the customer-editable rule store, at the service level ────────────────


def test_an_UNPROVISIONED_rule_table_is_no_rules_NOT_an_unreadable_read(svc):
    """THE DISTINCTION THE STORE EXISTS TO PROTECT.

    The table is created by Terraform and does not exist yet. That is a MEASUREMENT of an
    empty rule set -- the feature was never provisioned -- so callers come back
    `no-rule-matched` with their cost counted, not `rules-unreadable`. Mapping a missing
    table to UNKNOWN would turn "you have not configured this" into "we cannot tell you
    anything", on every estate that has not run Terraform.
    """
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)
    assert r.unknown_count == 0, "a missing table is not an unreadable rule set"
    assert r.unmapped_count >= 1
    assert r.live is True
    assert "no caller-rule store is provisioned" in (r.note or "")


def test_a_DENIED_rule_read_makes_attribution_UNKNOWN(svc, monkeypatch):
    """Crosses the branch the test above does not: the table is there and we cannot read it.

    `AccessDeniedException` is a failure to look, so every caller's use case is UNKNOWN --
    and the cost stays measured, because the two AWS reads that produce dollars both
    succeeded. Those are separable claims.
    """
    s, ce, fleet, bedrock = svc
    _wire(monkeypatch, ce, fleet, bedrock,
          rule_table=FakeRuleTable(missing=False, denied=True))
    s._client = None
    r = s._fetch_caller_attribution(days=30)
    assert r.unknown_count == len(r.rows) == 2
    assert r.unmapped_count == 0
    assert r.live is True, "the cost and identity reads both answered"
    assert r.apportioned_usd == pytest.approx(100.0)
    assert "could not be read" in (r.note or "")


def test_a_STORED_rule_claims_a_caller_that_no_profile_names(svc, monkeypatch):
    """The point of the whole store: a customer names a caller AVA's convention cannot.

    The default profile set claims nothing here, so without the stored rule this caller is
    `no-rule-matched`. With it, the use case is named.
    """
    s, ce, fleet, bedrock = svc
    table = FakeRuleTable(
        # `claims_overhead` because AVAGovernModelEvalRole classifies as platform-tooling,
        # which KIND_META marks not claimable: "it belongs to running the governance
        # platform rather than to a use case". Charging that overhead to a governance cost
        # center is legitimate, so the rule states it. Before claimability was ENFORCED
        # (2026-11-23) this worked with no flag, because nothing checked.
        items=[{"pattern": "AVAGovernModelEvalRole", "use_case_id": "governance-evals",
                "specificity": 7, "claims_overhead": True}],
        missing=False,
    )
    _wire(monkeypatch, ce, fleet, bedrock, rule_table=table)
    s._client = None
    r = s._fetch_caller_attribution(days=30)
    by_id = {row.identity: row for row in r.rows}
    ev = by_id["AVAGovernModelEvalRole/creds-for-bedrock-client"]
    assert ev.use_case_id == "governance-evals"
    assert ev.map_source == MAP_MATCHED
    assert r.attributed_count >= 1


def test_a_MALFORMED_stored_rule_is_NAMED_and_the_others_still_load(svc, monkeypatch):
    """One typo must not take the whole rule set down, AND must not vanish silently.

    A row an operator believes is in force but which cannot compile is the dangerous case:
    they will think a caller is attributed when it is not. So the bad row is excluded and
    counted in the note, while the good row still claims its caller.
    """
    s, ce, fleet, bedrock = svc
    table = FakeRuleTable(
        items=[
            {"pattern": "([unclosed", "use_case_id": "broken", "specificity": 9},
            {"pattern": "AVAGovernModelEvalRole", "use_case_id": "governance-evals",
             "claims_overhead": True,
             "specificity": 7},
        ],
        missing=False,
    )
    _wire(monkeypatch, ce, fleet, bedrock, rule_table=table)
    s._client = None
    r = s._fetch_caller_attribution(days=30)
    assert "malformed" in (r.note or "")
    assert "NOT in force" in (r.note or "")
    by_id = {row.identity: row for row in r.rows}
    assert by_id["AVAGovernModelEvalRole/creds-for-bedrock-client"].use_case_id == "governance-evals"


def test_a_STORED_rule_OUTRANKS_a_derived_one_by_specificity(svc, monkeypatch):
    """Derived rules are a convention-based guess at specificity 0, so an explicit customer
    rule must win. Measured here by having BOTH claim the same caller with different ids."""
    s, ce, fleet, bedrock = svc
    bedrock.names = ["ava-ai-trust-production-workload-us-amazon-nova-pro-v1-0"]
    table = FakeRuleTable(
        items=[{"pattern": "ai-trust-production-workload",
                "use_case_id": "customer-decided", "specificity": 1}],
        missing=False,
    )
    _wire(monkeypatch, ce, fleet, bedrock, rule_table=table)
    s._client = None
    r = s._fetch_caller_attribution(days=30)
    by_id = {row.identity: row for row in r.rows}
    prod = by_id["ai-trust-platform-api-lambda-role/ai-trust-production-workload"]
    assert prod.use_case_id == "customer-decided", "the customer's rule beats the convention"


# ─────────────────────────── hygiene ───────────────────────────


def test_no_account_id_reaches_the_response(svc):
    """Every caller ARN carries one, and this repo treats a 12-digit account id in a
    payload as a leak."""
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)
    blob = r.model_dump_json()
    assert "123456789012" not in blob


def test_rows_are_ordered_by_cost_so_the_biggest_spender_is_first(svc):
    s, _, _, _ = svc
    r = s._fetch_caller_attribution(days=30)
    costs = [row.cost_usd or 0.0 for row in r.rows]
    assert costs == sorted(costs, reverse=True)


# A Kubernetes caller for the sub-rollup test. Two identities under ONE namespace and
# service account, with different CloudFormation role suffixes, so the rollup has to
# aggregate them rather than key on the identity.
_EKS_A = ("arn:aws:sts::123456789012:assumed-role/"
          "eksctl-prod-addon-iamsa-payments-api-sa-Role1-AAA/botocore-session-1")
_EKS_B = ("arn:aws:sts::123456789012:assumed-role/"
          "eksctl-prod-addon-iamsa-payments-api-sa-Role1-BBB/botocore-session-2")


def test_the_kubernetes_sub_rollup_reaches_the_response_and_does_not_double_count(
    svc, monkeypatch
):
    """rollup_kubernetes_by_workload had ZERO consumers when it was written.

    It was correct, tested and computed by nothing -- the same unreachable-capability
    defect this module keeps finding, committed in my own work. This pins the wiring.

    IT IS A SUB-ROLLUP, NOT A PEER. The list re-splits by_kind's single `kubernetes` row by
    namespace/service account, so the two must agree on that row's total and must never be
    summed together. A consumer that added them would double-count every EKS dollar.
    """
    s_, ce, fleet, bedrock = svc
    # THE FIXTURE MUST CONTAIN AN EKS CALLER OR THIS GATE CANNOT FAIL. A first version used
    # the default estate, which has none, so the test took its own "no kubernetes" branch
    # and asserted `== []` -- which passes identically whether the rollup is wired or
    # hardcoded empty. Mutation caught it: replacing the call with `[]` SURVIVED. Two
    # identities, one namespace/service account, differing only by CFN role suffix.
    fleet.rows_by_region = {
        EAST: [(_EKS_A, SONNET_ID, "4000", "100"), (_EKS_B, SONNET_ID, "2000", "50")],
    }
    _wire(monkeypatch, ce, fleet, bedrock)
    s_._client = None
    r = s_._fetch_caller_attribution(days=30)

    k8s_row = next((row for row in r.by_kind if row.get("kind") == "kubernetes"), None)
    assert k8s_row is not None, (
        f"the fixture must produce a kubernetes caller or this test proves nothing; "
        f"by_kind held {[row.get('kind') for row in r.by_kind]}"
    )

    assert r.kubernetes_by_workload, (
        "the sub-rollup must reach the response -- computing it and discarding it is the "
        "unreachable-capability defect this test exists for"
    )
    # ONE row, because both identities share a namespace and service account.
    assert len(r.kubernetes_by_workload) == 1, (
        f"two pods under one service account are one chargeback line: "
        f"{[row['workload'] for row in r.kubernetes_by_workload]}"
    )
    assert r.kubernetes_by_workload[0]["workload"] == "payments/api-sa"
    assert r.kubernetes_by_workload[0]["callers"] == 2

    # AND IT RECONCILES against the single by_kind row it re-splits. Summing the two
    # together would double-count every EKS dollar.
    sub_total = sum(float(row["cost_usd"] or 0.0) for row in r.kubernetes_by_workload)
    assert sub_total == pytest.approx(float(k8s_row["cost_usd"] or 0.0)), (
        f"the namespace split ({sub_total}) must equal the kubernetes row "
        f"({k8s_row['cost_usd']}) it re-splits, or one screen shows two totals"
    )
