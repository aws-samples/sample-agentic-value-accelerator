"""The deprecated-model join: what AWS has retired against what this account invokes.

THE REASON THIS TEST FILE MATTERS MORE THAN MOST. The production subject set is EMPTY.
Measured 2026-10-31 in us-east-1: 124 foundation models, 8 LEGACY, 5 distinct ModelId
dimensions invoked, and the intersection is 0. So every assertion driven from real state
would pass against a planner that returns `[]` unconditionally - which is exactly the
unfailable-gate shape CLAUDE.md records five instances of, all of them "a fixture that
does not cross the branch the code branches on".

So the fixtures here deliberately DO cross it. `TestTheExposureArm` builds a world where a
LEGACY model IS invoked and asserts the plan is non-empty, the subject is right, and the
dimension value is the metric one rather than the resolved catalog id. The empty arm is
tested too, as the thing production currently measures - but it is tested alongside a
non-empty arm, never alone.
"""

from __future__ import annotations

import pytest

from core.ceiling_alarms import (
    AlarmBand,
    AlarmKind,
    eol_model_invocation_alarm_specs,
    is_ava_govern_alarm,
)
from core.model_lifecycle import (
    RESOLVED_ARN_TAIL,
    RESOLVED_ARN_TAIL_GEO,
    RESOLVED_EXACT,
    RESOLVED_GEO_PREFIX,
    UNRESOLVED,
    CatalogModel,
    LifecycleExposure,
    join_usage_to_lifecycle,
    resolve_invoked_model,
)

# The five ModelId dimensions this account really publishes, verbatim from
# cloudwatch.list_metrics(Namespace="AWS/Bedrock") on 2026-10-31. Kept exact because the
# three different SHAPES are the thing resolution has to cope with.
LIVE_DIMENSIONS = [
    "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0",
    "us.amazon.nova-pro-v1:0",
    "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    "us.anthropic.claude-opus-4-8",
    "us.anthropic.claude-sonnet-5",
]

# The real catalog rows those five resolve to, plus two of the eight genuinely LEGACY ones.
LIVE_CATALOG = [
    CatalogModel("amazon.titan-embed-text-v2:0", "ACTIVE"),
    CatalogModel("amazon.nova-pro-v1:0", "ACTIVE"),
    CatalogModel("anthropic.claude-haiku-4-5-20251001-v1:0", "ACTIVE"),
    CatalogModel("anthropic.claude-opus-4-8", "ACTIVE"),
    CatalogModel("anthropic.claude-sonnet-5", "ACTIVE"),
    CatalogModel("anthropic.claude-sonnet-4-5-20250929-v1:0", "LEGACY"),
    CatalogModel("anthropic.claude-opus-4-1-20250805-v1:0", "LEGACY"),
]


class TestResolutionIsByCatalogHitNeverByAssumption:
    def test_a_bare_catalog_id_resolves_exactly(self):
        cat = {"amazon.nova-pro-v1:0": CatalogModel("amazon.nova-pro-v1:0", "ACTIVE")}
        row = resolve_invoked_model("amazon.nova-pro-v1:0", cat)
        assert row.resolution == RESOLVED_EXACT
        assert row.catalog_model_id == "amazon.nova-pro-v1:0"

    def test_a_geo_prefixed_profile_id_resolves_by_stripping(self):
        """`us.anthropic.claude-sonnet-5` is a cross-region profile id, not a catalog id."""
        cat = {"anthropic.claude-sonnet-5": CatalogModel("anthropic.claude-sonnet-5", "ACTIVE")}
        row = resolve_invoked_model("us.anthropic.claude-sonnet-5", cat)
        assert row.resolution == RESOLVED_GEO_PREFIX
        assert row.catalog_model_id == "anthropic.claude-sonnet-5"

    def test_an_arn_resolves_by_its_tail(self):
        mid = "amazon.titan-embed-text-v2:0"
        cat = {mid: CatalogModel(mid, "ACTIVE")}
        row = resolve_invoked_model(
            f"arn:aws:bedrock:us-east-1::foundation-model/{mid}", cat
        )
        assert row.resolution == RESOLVED_ARN_TAIL
        assert row.catalog_model_id == mid

    def test_an_arn_whose_tail_is_geo_prefixed_resolves_by_both_rules(self):
        """The combined form, and the only one that needs two rules applied."""
        cat = {"anthropic.claude-sonnet-5": CatalogModel("anthropic.claude-sonnet-5", "ACTIVE")}
        row = resolve_invoked_model(
            "arn:aws:bedrock:us-east-1::inference-profile/us.anthropic.claude-sonnet-5", cat
        )
        assert row.resolution == RESOLVED_ARN_TAIL_GEO
        assert row.catalog_model_id == "anthropic.claude-sonnet-5"

    def test_the_unmodified_value_wins_over_any_rewrite(self):
        """Resolution order is the honesty-relevant part: a dimension that IS a catalog id
        must never be rewritten by a later rule into a DIFFERENT model's row."""
        cat = {
            "us.anthropic.claude-sonnet-5": CatalogModel("us.anthropic.claude-sonnet-5", "LEGACY"),
            "anthropic.claude-sonnet-5": CatalogModel("anthropic.claude-sonnet-5", "ACTIVE"),
        }
        row = resolve_invoked_model("us.anthropic.claude-sonnet-5", cat)
        assert row.resolution == RESOLVED_EXACT
        assert row.catalog.status == "LEGACY"

    def test_an_unknown_model_is_unresolved_NOT_assumed_active(self):
        """The defect this guards: defaulting an unresolvable dimension to ACTIVE turns
        "we could not tell" into "it is fine"."""
        row = resolve_invoked_model("some.vendor-model-v9:0", {"a": CatalogModel("a", "ACTIVE")})
        assert row.resolution == UNRESOLVED
        assert row.catalog_model_id is None
        assert row.catalog is None
        assert row.is_resolved is False

    @pytest.mark.parametrize("empty", ["", "   ", None])
    def test_an_empty_dimension_is_unresolved(self, empty):
        assert resolve_invoked_model(empty, {"a": CatalogModel("a", "ACTIVE")}).resolution == UNRESOLVED

    def test_a_geo_prefix_is_only_stripped_when_the_remainder_hits(self):
        """Stripping must not invent a model. `us.nope` has no catalog row either way."""
        row = resolve_invoked_model("us.nope", {"anthropic.claude-sonnet-5": CatalogModel("x", "ACTIVE")})
        assert row.resolution == UNRESOLVED

    @pytest.mark.parametrize("geo", ["us", "eu", "apac", "us-gov"])
    def test_every_documented_geo_prefix_is_handled(self, geo):
        cat = {"anthropic.m": CatalogModel("anthropic.m", "ACTIVE")}
        assert resolve_invoked_model(f"{geo}.anthropic.m", cat).catalog_model_id == "anthropic.m"

    def test_a_bare_geo_prefix_with_no_remainder_is_not_stripped(self):
        """`us.` alone would strip to "" and an empty-string catalog lookup is nonsense."""
        assert resolve_invoked_model("us.", {"": CatalogModel("", "ACTIVE")}).resolution == UNRESOLVED


class TestAtRiskIsAwsWordNotOurs:
    def test_active_is_not_at_risk(self):
        assert CatalogModel("m", "ACTIVE").is_at_risk is False

    def test_legacy_is_at_risk(self):
        assert CatalogModel("m", "LEGACY").is_at_risk is True

    def test_a_missing_status_is_NEITHER_at_risk_nor_safe(self):
        """`None` is unknown. Folding it into ACTIVE would under-report the exposure and
        folding it into LEGACY would cry wolf, so it gets its own bucket in the join."""
        assert CatalogModel("m", None).is_at_risk is False

    @pytest.mark.parametrize("status", ["legacy", " LEGACY ", "Legacy"])
    def test_the_comparison_tolerates_case_and_whitespace(self, status):
        assert CatalogModel("m", status).is_at_risk is True

    def test_an_unrecognised_future_status_counts_as_at_risk(self):
        """If AWS introduces a third value, "not ACTIVE" is the safe reading - the
        alternative is silently treating a new deprecation state as healthy."""
        assert CatalogModel("m", "SUNSET").is_at_risk is True


class TestTheExposureArm:
    """The branch production cannot currently reach. Everything here is the non-empty case."""

    def _world(self):
        catalog = LIVE_CATALOG + [
            CatalogModel("writer.palmyra-x5-v1:0", "LEGACY", end_of_life_date="2026-12-31"),
        ]
        invoked = LIVE_DIMENSIONS + [
            "us.anthropic.claude-sonnet-4-5-20250929-v1:0",  # LEGACY and invoked
            "writer.palmyra-x5-v1:0",                        # LEGACY, invoked, has an EOL date
        ]
        return join_usage_to_lifecycle(catalog=catalog, invoked_metric_model_ids=invoked)

    def test_a_legacy_model_in_use_is_the_finding(self):
        exp = self._world()
        assert exp.exposure_count == 2
        assert [r.metric_model_id for r in exp.at_risk_in_use] == [
            "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
            "writer.palmyra-x5-v1:0",
        ]

    def test_the_five_live_models_stay_out_of_the_exposure(self):
        exp = self._world()
        assert {r.metric_model_id for r in exp.active_in_use} == set(LIVE_DIMENSIONS)

    def test_a_legacy_model_nobody_calls_is_context_not_exposure(self):
        """Conflating the two is how "8 deprecated models" becomes an alarm about nothing."""
        exp = self._world()
        assert [m.model_id for m in exp.at_risk_available] == [
            "anthropic.claude-opus-4-1-20250805-v1:0"
        ]

    def test_the_planner_produces_one_alarm_per_exposed_model(self):
        """THE assertion that a hardcoded `return []` would fail."""
        exp = self._world()
        specs = eol_model_invocation_alarm_specs(
            [(r.metric_model_id, r.catalog.end_of_life_date) for r in exp.at_risk_in_use]
        )
        assert len(specs) == 2
        assert all(s.kind is AlarmKind.EOL_MODEL_INVOCATION for s in specs)
        assert all(s.band is AlarmBand.CRITICAL for s in specs)

    def test_the_alarm_watches_the_METRIC_id_not_the_catalog_id(self):
        """The bug this exists for: an alarm on `anthropic.claude-sonnet-4-5-...` matches
        NO series, because CloudWatch publishes the geo-prefixed form and matches
        dimension values exactly. A plausible alarm that can never fire is worse than none.
        """
        exp = self._world()
        row = next(r for r in exp.at_risk_in_use if r.metric_model_id.startswith("us."))
        assert row.catalog_model_id != row.metric_model_id  # resolution really happened
        spec = eol_model_invocation_alarm_specs([(row.metric_model_id, None)])[0]
        assert spec.dimensions == [
            {"Name": "ModelId", "Value": "us.anthropic.claude-sonnet-4-5-20250929-v1:0"}
        ]


class TestTheEmptyArmIsProductionsCurrentState:
    def test_no_legacy_model_in_use_means_no_exposure_and_no_alarms(self):
        exp = join_usage_to_lifecycle(
            catalog=LIVE_CATALOG, invoked_metric_model_ids=LIVE_DIMENSIONS
        )
        assert exp.exposure_count == 0
        assert eol_model_invocation_alarm_specs([]) == []

    def test_an_empty_exposure_still_reports_both_denominators(self):
        """So "0 exposed" cannot be read as "not checked"."""
        exp = join_usage_to_lifecycle(
            catalog=LIVE_CATALOG, invoked_metric_model_ids=LIVE_DIMENSIONS
        )
        assert exp.catalog_total == 7
        assert exp.invoked_total == 5
        assert len(exp.at_risk_available) == 2
        assert "0 of 5" in exp.note and "2 further deprecated" in exp.note

    def test_an_empty_catalog_is_NOT_a_clean_bill_of_health(self):
        """A failed lifecycle read must degrade, not publish 0 exposed."""
        exp = join_usage_to_lifecycle(catalog=[], invoked_metric_model_ids=LIVE_DIMENSIONS)
        assert exp.is_measured is False
        assert "could not be established" in exp.note
        assert "no exposure claim is made" in exp.note

    def test_an_empty_invoked_set_IS_a_measurement(self):
        """Different from an empty catalog: nothing called Bedrock, so 0 exposed is true."""
        exp = join_usage_to_lifecycle(catalog=LIVE_CATALOG, invoked_metric_model_ids=[])
        assert exp.is_measured is True
        assert exp.exposure_count == 0
        assert exp.invoked_total == 0


class TestUnknownIsItsOwnBucket:
    def test_an_unresolvable_dimension_lands_in_unresolved(self):
        exp = join_usage_to_lifecycle(
            catalog=LIVE_CATALOG, invoked_metric_model_ids=["some.vendor-v9:0"]
        )
        assert [r.metric_model_id for r in exp.unresolved_in_use] == ["some.vendor-v9:0"]
        assert exp.at_risk_in_use == [] and exp.active_in_use == []

    def test_a_resolved_model_with_no_published_lifecycle_is_also_unknown(self):
        exp = join_usage_to_lifecycle(
            catalog=[CatalogModel("vendor.m", None)], invoked_metric_model_ids=["vendor.m"]
        )
        assert [r.metric_model_id for r in exp.lifecycle_unreported_in_use] == ["vendor.m"]
        assert exp.at_risk_in_use == [] and exp.active_in_use == []

    def test_the_note_says_unknown_is_not_a_clean_bill_of_health(self):
        exp = join_usage_to_lifecycle(
            catalog=LIVE_CATALOG,
            invoked_metric_model_ids=["some.vendor-v9:0", "us.amazon.nova-pro-v1:0"],
        )
        assert "UNKNOWN lifecycle" in exp.note
        assert "unknown is not a clean bill of health" in exp.note

    def test_the_unknown_clause_is_absent_when_there_is_nothing_unknown(self):
        """Crossing the other side of that branch - the clause must not always appear."""
        exp = join_usage_to_lifecycle(
            catalog=LIVE_CATALOG, invoked_metric_model_ids=["us.amazon.nova-pro-v1:0"]
        )
        assert "UNKNOWN lifecycle" not in exp.note

    def test_an_unreported_model_is_not_listed_as_available_either(self):
        """It is in use, so it must not also appear in the not-in-use context bucket."""
        exp = join_usage_to_lifecycle(
            catalog=[CatalogModel("vendor.m", None), CatalogModel("x.y", "LEGACY")],
            invoked_metric_model_ids=["vendor.m"],
        )
        assert [m.model_id for m in exp.at_risk_available] == ["x.y"]


class TestCountingIsOverTheRESPONSENotTheCatalog:
    def test_repeated_dimensions_collapse(self):
        """CloudWatch lists one metric per (MetricName, ModelId), so the same model arrives
        once per metric name - six times for the six metrics this account publishes.
        Summing them reports six invoked models where one was called."""
        exp = join_usage_to_lifecycle(
            catalog=LIVE_CATALOG, invoked_metric_model_ids=["us.amazon.nova-pro-v1:0"] * 6
        )
        assert exp.invoked_total == 1
        assert len(exp.active_in_use) == 1

    def test_blank_dimensions_are_not_counted(self):
        exp = join_usage_to_lifecycle(
            catalog=LIVE_CATALOG,
            invoked_metric_model_ids=["", "  ", "us.amazon.nova-pro-v1:0"],
        )
        assert exp.invoked_total == 1

    def test_a_catalog_row_with_no_id_is_ignored(self):
        exp = join_usage_to_lifecycle(
            catalog=[CatalogModel("", "LEGACY"), CatalogModel("a", "ACTIVE")],
            invoked_metric_model_ids=[],
        )
        assert exp.catalog_total == 1

    def test_duplicate_catalog_ids_count_once(self):
        exp = join_usage_to_lifecycle(
            catalog=[CatalogModel("a", "ACTIVE"), CatalogModel("a", "LEGACY")],
            invoked_metric_model_ids=[],
        )
        assert exp.catalog_total == 1

    def test_the_order_is_deterministic(self):
        """A reviewable plan requires the same input to yield the same order."""
        a = join_usage_to_lifecycle(catalog=LIVE_CATALOG, invoked_metric_model_ids=LIVE_DIMENSIONS)
        b = join_usage_to_lifecycle(
            catalog=list(reversed(LIVE_CATALOG)),
            invoked_metric_model_ids=list(reversed(LIVE_DIMENSIONS)),
        )
        assert [r.metric_model_id for r in a.active_in_use] == [
            r.metric_model_id for r in b.active_in_use
        ]
        assert [m.model_id for m in a.at_risk_available] == [
            m.model_id for m in b.at_risk_available
        ]


class TestTheAlarmSpecItself:
    def _spec(self, eol=None, dim="us.writer.palmyra-x5-v1:0"):
        return eol_model_invocation_alarm_specs([(dim, eol)])[0]

    def test_the_threshold_is_structurally_zero_and_strictly_greater(self):
        """`>= 0` is true of every period including empty ones, so the alarm would sit
        permanently in ALARM and tell nobody anything."""
        spec = self._spec()
        assert spec.threshold == 0
        assert spec.comparison == "GreaterThanThreshold"
        assert spec.statistic == "Sum"

    def test_it_is_not_graduated(self):
        """One alarm per subject, unlike every sibling planner - there is no 80% of zero."""
        specs = eol_model_invocation_alarm_specs([("us.a.b", None)])
        assert len(specs) == 1

    def test_the_name_is_stable_and_owned(self):
        a = self._spec().name
        b = self._spec().name
        assert a == b
        assert is_ava_govern_alarm(a)

    def test_the_name_survives_the_characters_real_model_ids_carry(self):
        name = self._spec(dim="arn:aws:bedrock:us-east-1::foundation-model/a.b-v2:0").name
        for ch in ".:/ ":
            assert ch not in name
        assert "--" not in name and not name.endswith("-")

    def test_two_different_models_get_two_different_alarms(self):
        specs = eol_model_invocation_alarm_specs([("us.a.b", None), ("us.c.d", None)])
        assert len({s.name for s in specs}) == 2

    def test_a_published_eol_date_reaches_the_description(self):
        assert "2026-12-31" in self._spec(eol="2026-12-31").description

    def test_a_missing_eol_date_says_the_window_is_unknown(self):
        """Rather than omitting the sentence, which reads as "no deadline"."""
        desc = self._spec(eol=None).description
        assert "no end-of-life date" in desc and "unknown" in desc

    def test_the_limitation_names_what_the_alarm_cannot_say(self):
        lim = self._spec().limitation
        assert "not that anything broke" in lim
        assert "cannot say WHICH agent" in lim

    def test_a_blank_subject_is_skipped_not_turned_into_an_account_wide_alarm(self):
        assert eol_model_invocation_alarm_specs([("", None), (None, None)]) == []

    def test_actions_are_disabled_when_no_destination_is_supplied(self):
        """An alarm that fires into nothing makes a control look satisfied while no human
        is told."""
        assert self._spec().to_put_metric_alarm_kwargs()["ActionsEnabled"] is False
        kw = self._spec().to_put_metric_alarm_kwargs(actions=["arn:aws:sns:::t"])
        assert kw["ActionsEnabled"] is True and kw["AlarmActions"] == ["arn:aws:sns:::t"]

    def test_the_subject_set_is_built_from_observed_series_so_data_is_not_claimed_absent(self):
        assert self._spec().metric_has_no_data is False

    def test_the_kwargs_are_what_boto3_takes(self):
        kw = self._spec().to_put_metric_alarm_kwargs()
        assert kw["Namespace"] == "AWS/Bedrock"
        assert kw["MetricName"] == "Invocations"
        assert kw["TreatMissingData"] == "notBreaching"
        assert set(kw) >= {"AlarmName", "Dimensions", "Period", "EvaluationPeriods"}


class TestExposureDefaultsAreNotMisleading:
    def test_a_fresh_exposure_is_unmeasured(self):
        """The default must not read as "checked, nothing found"."""
        exp = LifecycleExposure()
        assert exp.is_measured is False
        assert exp.exposure_count == 0
