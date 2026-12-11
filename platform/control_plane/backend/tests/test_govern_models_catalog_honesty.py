"""The model catalog must not fabricate a lifecycle, and must not rank silence as health.

THE DEFECT THIS FILE GATES, found 2026-10-31 while building `core/model_lifecycle.py`.
Two readers in the same service disagreed about what a MISSING `modelLifecycle` block
means:

    _continuity_substitutability   counted it as `lifecycle_unreported`, with the comment
                                   "AWS said nothing. Not folded into `active` - silence
                                   is not health." Correct.
    _fetch_catalog                 read `.get("status", "ACTIVE")`, fabricating a healthy
                                   lifecycle, and the next line counted that fabrication
                                   into `active` - a derived number published under
                                   live=True.

and the cross-region merge in the route had the string form of the same bug:
`(m.get("lifecycle") or "ACTIVE") != "ACTIVE"` ranked None EQUAL to ACTIVE, so a region
that reported nothing could not displace a region that reported ACTIVE.

LIVE IMPACT AT THE TIME OF THE FIX WAS ZERO, and that is recorded here so nobody later
re-tells this as a shipped bug: every model in us-east-1 (124), us-east-2 (97) and
us-west-2 (121) published a status when measured. The defect was latent. These tests
exist because the parse must not be capable of fabricating, not because it was observed
doing so - which is also why every fixture below supplies a model with NO lifecycle
block, a case the live API does not currently produce.
"""

from __future__ import annotations

import pytest

from api.routes.govern_models import _lifecycle_severity, _merge_catalog

REGION = "us-east-1"


def _model(model_id: str, lifecycle, **over) -> dict:
    row = {
        "model_id": model_id,
        "name": over.pop("name", model_id),
        "provider": over.pop("provider", "Anthropic"),
        "input_modalities": ["TEXT"],
        "output_modalities": ["TEXT"],
        "streaming": True,
        "inference_types": ["ON_DEMAND"],
        "lifecycle": lifecycle,
        "available_regions": [over.pop("region", REGION)],
    }
    row.update(over)
    return row


def _payload(*models, live=True) -> dict:
    return {
        "models": list(models),
        "total": len(models),
        "providers": ["Anthropic"],
        "active": 0,
        "live": live,
        "source": "bedrock-list-foundation-models",
    }


class TestLifecycleSeverityIsThreeRanksNotTwo:
    def test_active_is_the_best_rank(self):
        assert _lifecycle_severity("ACTIVE") == 0

    def test_silence_ranks_WORSE_than_active(self):
        """The whole fix. `None` must outrank ACTIVE so it can displace it in the merge;
        ranking them equal is what let a no-answer region read as a clean bill of health."""
        assert _lifecycle_severity(None) > _lifecycle_severity("ACTIVE")

    def test_legacy_ranks_worse_than_silence(self):
        """Known-deprecated is a stronger finding than unknown, and must win the merge."""
        assert _lifecycle_severity("LEGACY") > _lifecycle_severity(None)

    def test_an_unseen_future_status_ranks_worst_not_ignored(self):
        """If AWS adds a third state, treating it as fine is the dangerous default."""
        assert _lifecycle_severity("SUNSET") == _lifecycle_severity("LEGACY")

    @pytest.mark.parametrize("status", ["active", " ACTIVE ", "Active"])
    def test_case_and_whitespace_do_not_change_the_rank(self, status):
        assert _lifecycle_severity(status) == 0

    def test_the_ranks_are_strictly_ordered(self):
        assert (
            _lifecycle_severity("ACTIVE")
            < _lifecycle_severity(None)
            < _lifecycle_severity("LEGACY")
        )


class TestTheMergeTakesTheWorstLifecycleSeen:
    def test_legacy_in_one_region_surfaces_as_legacy(self):
        merged = _merge_catalog([
            (REGION, _payload(_model("m", "ACTIVE"))),
            ("us-east-2", _payload(_model("m", "LEGACY", region="us-east-2"))),
        ])
        assert merged.models[0].lifecycle == "LEGACY"
        assert merged.active == 0

    def test_silence_in_one_region_is_not_masked_by_active_in_another(self):
        """`active` is documented as the count that is safe EVERYWHERE, so a model whose
        lifecycle one governed region did not report cannot be counted as active."""
        merged = _merge_catalog([
            (REGION, _payload(_model("m", "ACTIVE"))),
            ("us-east-2", _payload(_model("m", None, region="us-east-2"))),
        ])
        assert merged.models[0].lifecycle is None
        assert merged.active == 0
        assert merged.lifecycle_unreported == 1

    def test_the_order_regions_arrive_in_does_not_change_the_verdict(self):
        """A merge that depends on arrival order is a merge that reports differently on a
        retry. Both directions must land on the worse value."""
        a = _merge_catalog([
            (REGION, _payload(_model("m", "ACTIVE"))),
            ("us-east-2", _payload(_model("m", "LEGACY", region="us-east-2"))),
        ])
        b = _merge_catalog([
            (REGION, _payload(_model("m", "LEGACY"))),
            ("us-east-2", _payload(_model("m", "ACTIVE", region="us-east-2"))),
        ])
        assert a.models[0].lifecycle == b.models[0].lifecycle == "LEGACY"

    def test_active_everywhere_stays_active(self):
        """The control: the merge must not simply pessimise everything."""
        merged = _merge_catalog([
            (REGION, _payload(_model("m", "ACTIVE"))),
            ("us-east-2", _payload(_model("m", "ACTIVE", region="us-east-2"))),
        ])
        assert merged.models[0].lifecycle == "ACTIVE"
        assert merged.active == 1
        assert merged.lifecycle_unreported == 0

    def test_the_three_buckets_sum_to_the_total(self):
        """`active + legacy + lifecycle_unreported == total`, the same structural property
        the compliance split relies on, so no model can fall between the buckets."""
        merged = _merge_catalog([(REGION, _payload(
            _model("a", "ACTIVE"), _model("b", "LEGACY"), _model("c", None),
            _model("d", "SUNSET"),
        ))])
        legacy = sum(
            1 for m in merged.models
            if m.lifecycle is not None and m.lifecycle.upper() != "ACTIVE"
        )
        assert merged.active == 1
        assert merged.lifecycle_unreported == 1
        assert legacy == 2
        assert merged.active + legacy + merged.lifecycle_unreported == merged.total == 4

    def test_capability_fields_still_union_while_lifecycle_does_not(self):
        """Lifecycle is the deliberate exception to the union rule; the union must survive
        the change that made it an exception."""
        merged = _merge_catalog([
            (REGION, _payload(_model("m", "ACTIVE", input_modalities=["TEXT"]))),
            ("us-east-2", _payload(_model(
                "m", "LEGACY", region="us-east-2", input_modalities=["IMAGE"]
            ))),
        ])
        assert set(merged.models[0].input_modalities) == {"TEXT", "IMAGE"}
        assert set(merged.models[0].available_regions) == {REGION, "us-east-2"}
        assert merged.models[0].lifecycle == "LEGACY"


class TestTheServiceParseDoesNotFabricate:
    def _service(self, summaries, monkeypatch):
        from services.govern_models_service import GovernModelsService

        svc = GovernModelsService(region=REGION)

        class _Fake:
            def list_foundation_models(self_inner):
                return {"modelSummaries": summaries}

        monkeypatch.setattr(svc, "_bedrock_client", lambda: _Fake())
        return svc

    def test_a_missing_lifecycle_block_becomes_None_not_ACTIVE(self, monkeypatch):
        """THE regression. `.get("status", "ACTIVE")` is what this forbids."""
        svc = self._service([{"modelId": "m", "providerName": "P"}], monkeypatch)
        cat = svc._fetch_catalog()
        assert cat.models[0].lifecycle is None
        assert cat.active == 0
        assert cat.lifecycle_unreported == 1

    def test_an_empty_status_string_is_also_None(self, monkeypatch):
        svc = self._service(
            [{"modelId": "m", "providerName": "P", "modelLifecycle": {"status": ""}}],
            monkeypatch,
        )
        assert svc._fetch_catalog().models[0].lifecycle is None

    def test_a_reported_status_is_passed_through_verbatim(self, monkeypatch):
        svc = self._service(
            [
                {"modelId": "a", "providerName": "P", "modelLifecycle": {"status": "ACTIVE"}},
                {"modelId": "b", "providerName": "P", "modelLifecycle": {"status": "LEGACY"}},
            ],
            monkeypatch,
        )
        cat = svc._fetch_catalog()
        assert {m.model_id: m.lifecycle for m in cat.models} == {"a": "ACTIVE", "b": "LEGACY"}
        assert cat.active == 1
        assert cat.lifecycle_unreported == 0

    def test_a_fabricated_active_would_change_the_active_count(self, monkeypatch):
        """Pins WHY the default mattered: the fabricated value was not inert, it was
        counted into a figure published under live=True."""
        svc = self._service(
            [{"modelId": f"m{i}", "providerName": "P"} for i in range(5)], monkeypatch
        )
        cat = svc._fetch_catalog()
        assert cat.total == 5
        assert cat.active == 0, "silence must not be counted as active"
        assert cat.lifecycle_unreported == 5


class TestTheCrossRegionExposureMerge:
    """`_merge_lifecycle_exposure` - dedupe by metric dimension, worst lifecycle wins.

    The merge is where a multi-region read usually goes wrong in this codebase, and
    `_merge_continuity` says so two hundred lines above in the same route file: counts must
    be recomputed from DEDUPED rows, never concatenated. The same model is invoked in
    several regions, so concatenating turns 5 invoked models into 15.
    """

    @staticmethod
    def _row(dim, status, catalog_id=None, resolution="geo-prefix-stripped", eol=None):
        return {
            "metric_model_id": dim,
            "catalog_model_id": catalog_id if catalog_id is not None else dim,
            "resolution": resolution,
            "status": status,
            "end_of_life_date": eol,
        }

    def _payload(self, *, at_risk=(), active=(), unresolved=(), unreported=(),
                 available=(), catalog_total=124, live=True,
                 usage_predicate=None, usage_window_hours=None, usage_source=None,
                 usage_truncated=False, unattributed_invocations=None):
        # The five method fields default to their ABSENT values so the pre-existing tests
        # above are unchanged. They are parameters at all because this helper omitting them
        # is the exact reason the merge could drop all five for months with 86 tests green
        # -- a fixture that never carries a field cannot notice the field disappearing.
        return {
            "at_risk_in_use": list(at_risk),
            "active_in_use": list(active),
            "unresolved_in_use": list(unresolved),
            "lifecycle_unreported_in_use": list(unreported),
            "at_risk_available": list(available),
            "exposure_count": len(at_risk),
            "catalog_total": catalog_total,
            "invoked_total": (
                len(at_risk) + len(active) + len(unresolved) + len(unreported)
            ),
            "live": live,
            "source": "x",
            "usage_predicate": usage_predicate,
            "usage_window_hours": usage_window_hours,
            "usage_source": usage_source,
            "usage_truncated": usage_truncated,
            "unattributed_invocations": unattributed_invocations,
        }

    def test_the_same_model_in_two_regions_counts_once(self):
        from api.routes.govern_models import _merge_lifecycle_exposure

        row = self._row("us.amazon.nova-pro-v1:0", "ACTIVE", "amazon.nova-pro-v1:0")
        merged = _merge_lifecycle_exposure([
            (REGION, self._payload(active=[row])),
            ("us-east-2", self._payload(active=[row])),
        ])
        assert merged.invoked_total == 1
        assert len(merged.active_in_use) == 1

    def test_legacy_in_one_region_promotes_the_row_to_exposed(self):
        """A model ACTIVE in us-east-1 and LEGACY in us-east-2 is EXPOSED, not active."""
        from api.routes.govern_models import _merge_lifecycle_exposure

        dim = "us.anthropic.claude-sonnet-4-5-20250929-v1:0"
        merged = _merge_lifecycle_exposure([
            (REGION, self._payload(active=[self._row(dim, "ACTIVE")])),
            ("us-east-2", self._payload(
                at_risk=[self._row(dim, "LEGACY", eol="2026-12-31")]
            )),
        ])
        assert merged.exposure_count == 1
        assert merged.active_in_use == []
        assert merged.at_risk_in_use[0].metric_model_id == dim
        assert merged.at_risk_in_use[0].end_of_life_date == "2026-12-31"

    def test_the_region_arrival_order_does_not_change_the_verdict(self):
        from api.routes.govern_models import _merge_lifecycle_exposure

        dim = "us.m"
        a = _merge_lifecycle_exposure([
            (REGION, self._payload(active=[self._row(dim, "ACTIVE")])),
            ("us-east-2", self._payload(at_risk=[self._row(dim, "LEGACY")])),
        ])
        b = _merge_lifecycle_exposure([
            (REGION, self._payload(at_risk=[self._row(dim, "LEGACY")])),
            ("us-east-2", self._payload(active=[self._row(dim, "ACTIVE")])),
        ])
        assert a.exposure_count == b.exposure_count == 1

    def test_an_unreported_lifecycle_displaces_an_active_one(self):
        """Silence outranks ACTIVE, matching `_lifecycle_severity` and `_merge_catalog`."""
        from api.routes.govern_models import _merge_lifecycle_exposure

        dim = "us.m"
        merged = _merge_lifecycle_exposure([
            (REGION, self._payload(active=[self._row(dim, "ACTIVE")])),
            ("us-east-2", self._payload(unreported=[self._row(dim, None)])),
        ])
        assert merged.active_in_use == []
        assert len(merged.lifecycle_unreported_in_use) == 1
        assert merged.exposure_count == 0

    def test_catalog_total_takes_the_max_not_the_sum(self):
        """Summing region catalogs triples a population that is deduped by id."""
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([
            (REGION, self._payload(catalog_total=124)),
            ("us-east-2", self._payload(catalog_total=97)),
        ])
        assert merged.catalog_total == 124

    def test_a_model_invoked_in_any_region_is_not_listed_as_unused(self):
        """`at_risk_available` is the NOT-in-use bucket; in use anywhere means in use."""
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([
            (REGION, self._payload(
                at_risk=[self._row("us.x", "LEGACY", "x")],
                available=[{"model_id": "y", "status": "LEGACY", "end_of_life_date": None}],
            )),
            ("us-east-2", self._payload(
                available=[
                    {"model_id": "x", "status": "LEGACY", "end_of_life_date": None},
                    {"model_id": "y", "status": "LEGACY", "end_of_life_date": None},
                ],
            )),
        ])
        assert [m.model_id for m in merged.at_risk_available] == ["y"]
        assert merged.exposure_count == 1

    def test_a_dead_region_does_not_zero_the_merge(self):
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([
            (REGION, self._payload(at_risk=[self._row("us.x", "LEGACY", "x")])),
            ("us-east-2", None),
        ])
        assert merged.exposure_count == 1
        assert merged.live is True

    def test_all_regions_dead_is_not_live_and_claims_no_exposure(self):
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([(REGION, None), ("us-east-2", None)])
        assert merged.live is False
        assert merged.exposure_count == 0
        assert merged.catalog_total == 0

    def test_a_region_reporting_live_false_does_not_make_the_merge_live(self):
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([(REGION, self._payload(live=False))])
        assert merged.live is False

    def test_rows_without_a_dimension_are_dropped(self):
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([
            (REGION, self._payload(
                active=[self._row("", "ACTIVE"), self._row("us.m", "ACTIVE")]
            )),
        ])
        assert merged.invoked_total == 1

    def test_an_unresolved_row_stays_unresolved_not_active(self):
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([
            (REGION, self._payload(unresolved=[
                self._row("some.vendor-v9:0", None, catalog_id=None,
                          resolution="unresolved")
            ])),
        ])
        assert len(merged.unresolved_in_use) == 1
        assert merged.active_in_use == []
        assert merged.lifecycle_unreported_in_use == []

    def test_the_buckets_sum_to_invoked_total(self):
        """Structural: no invoked model may fall between the four buckets."""
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([(REGION, self._payload(
            at_risk=[self._row("us.a", "LEGACY", "a")],
            active=[self._row("us.b", "ACTIVE", "b")],
            unresolved=[self._row("c", None, catalog_id=None, resolution="unresolved")],
            unreported=[self._row("us.d", None, "d")],
        ))])
        total = (
            len(merged.at_risk_in_use) + len(merged.active_in_use)
            + len(merged.unresolved_in_use) + len(merged.lifecycle_unreported_in_use)
        )
        assert total == merged.invoked_total == 4


class TestTheExposureMergeCarriesItsMethod:
    """The five method fields must survive `_merge_lifecycle_exposure`.

    WHY THIS CLASS EXISTS. Until 2026-11-03 the merge rebuilt `LifecycleExposureResponse`
    without `usage_predicate`, `usage_window_hours`, `usage_source`, `usage_truncated` or
    `unattributed_invocations`, so all five arrived on the wire as their pydantic defaults
    while `govern_models_service.py:1209-1213` set every one of them. Verified against the
    live endpoint before the fix: four nulls and a confident `usage_truncated: False`, on a
    response whose own `note` prose read "1 invocation(s) carried no usable modelId".

    `models/govern_models.py:813` is explicit that `usage_predicate` is how a reader tells
    "exposure 0 means nothing deprecated was invoked" from "exposure 0 means we did not
    look". Dropping it makes `exposure_count: 0` unreadable in the flattering direction --
    and on this account the predicate is load-bearing for a second reason: it records that
    reads moved OFF `cloudwatch:ListMetrics`, whose ~14-day horizon reported 0 exposed when
    the 720h log read finds 1 (`claude-sonnet-4-5`, LEGACY, 161 invocations).

    EVERY FIXTURE HERE CROSSES THE BRANCH ON PURPOSE. The two regions disagree on every
    field, so a merge that returns region 1 wholesale, or drops a field, or coerces a null
    to a zero, fails. Equal values across regions is the unfailable shape this repo keeps
    producing, and it is what the helper above did by never setting these at all.
    """

    def _p(self, **kw):
        return TestTheCrossRegionExposureMerge()._payload(**kw)

    def test_the_predicate_and_window_survive_and_skip_a_region_that_has_none(self):
        """First NON-NONE wins, which is not the same as "first"."""
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([
            # Region 1 answered without a predicate. Taking "the first" would publish None
            # and lose a method that region 2 did report.
            (REGION, self._p()),
            ("us-east-2", self._p(usage_predicate="modelId of /aws/bedrock/...",
                                  usage_window_hours=720)),
        ])
        assert merged.usage_predicate == "modelId of /aws/bedrock/..."
        assert merged.usage_window_hours == 720

    def test_two_different_sources_are_both_named(self):
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([
            (REGION, self._p(usage_source="cloudwatch-logs-insights:/aws/bedrock/x")),
            ("us-east-2", self._p(usage_source="cloudwatch-logs-insights:/aws/bedrock/y")),
        ])
        assert merged.usage_source is not None
        assert "/aws/bedrock/x" in merged.usage_source
        assert "/aws/bedrock/y" in merged.usage_source
        # And the top-level `source` is DERIVED from it rather than naming a detector the
        # response did not use. It said "cloudwatch-list-metrics" until 2026-11-03 while
        # `usage_source` on the same object said logs-insights.
        assert "cloudwatch-list-metrics" not in merged.source
        assert "logs-insights" in merged.source

    def test_a_single_truncated_region_truncates_the_merge(self):
        """ANY region truncated => True. A partial read must not publish as complete.

        BOTH ORDERS ARE ASSERTED, and that is not belt-and-braces. The first version of
        this test put the truncated region LAST only, and a `usage_truncated =
        bool(d.get(...))` mutation -- last-region-wins -- SURVIVED it, because the last
        region was the truncated one and the answer came out True either way. The
        clean-region-last case is the one that distinguishes ANY from LAST, and it is the
        direction that matters: a clean region arriving after a truncated one is how a
        partial read gets published as complete.
        """
        from api.routes.govern_models import _merge_lifecycle_exposure

        truncated_last = _merge_lifecycle_exposure([
            (REGION, self._p(usage_truncated=False)),
            ("us-east-2", self._p(usage_truncated=True)),
        ])
        assert truncated_last.usage_truncated is True

        clean_last = _merge_lifecycle_exposure([
            (REGION, self._p(usage_truncated=True)),
            ("us-east-2", self._p(usage_truncated=False)),
        ])
        assert clean_last.usage_truncated is True, (
            "a clean region after a truncated one must not clear the flag"
        )

        # And the all-clean case still reports False, so the flag is not simply pinned.
        both_clean = _merge_lifecycle_exposure([
            (REGION, self._p(usage_truncated=False)),
            ("us-east-2", self._p(usage_truncated=False)),
        ])
        assert both_clean.usage_truncated is False

    def test_unattributed_invocations_are_summed_per_region(self):
        from api.routes.govern_models import _merge_lifecycle_exposure

        # 2 and 3, not 2 and 2: equal values would let a "take the first" bug pass.
        merged = _merge_lifecycle_exposure([
            (REGION, self._p(unattributed_invocations=2)),
            ("us-east-2", self._p(unattributed_invocations=3)),
        ])
        assert merged.unattributed_invocations == 5

    def test_a_measured_zero_unattributed_is_kept_as_zero(self):
        """`or 0` and `is not None` differ here, and only one of them is honest."""
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([
            (REGION, self._p(unattributed_invocations=0)),
        ])
        assert merged.unattributed_invocations == 0

    def test_unattributed_stays_none_when_no_region_measured_it(self):
        """The floor caveat must be ABSENT, never fabricated as a reassuring 0.

        This is the arm that separates "every invocation was attributed" from "nobody
        counted". A 0 here would claim the former on the evidence of neither.
        """
        from api.routes.govern_models import _merge_lifecycle_exposure

        merged = _merge_lifecycle_exposure([
            (REGION, self._p()),
            ("us-east-2", self._p()),
        ])
        assert merged.unattributed_invocations is None
        assert merged.usage_predicate is None
        assert merged.usage_source is None
