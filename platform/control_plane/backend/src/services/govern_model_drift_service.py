"""Evaluation drift: joins the eval leaderboard into per-(model, metric-set, judge) series.

    OBSERVE    GovernEvalsService.get_leaderboard             -> S3-parsed scores + dates
    SERIES     core.model_drift.series_by_comparable_identity -> one series per
                                                                (metric set, judge)
    COMPARE    core.model_drift.drift_for_series              -> baseline vs latest, or None
    STALENESS  core.model_drift.staleness                     -> works with ONE job
    POPULATION GovernModelOnboardingService.get_onboarding    -> the never-evaluated tail

NOTHING HERE RE-PARSES S3 OR RE-LISTS EVALUATION JOBS. The leaderboard already owns the
hard parts -- per-metric-set grouping, the lower-is-better split, null-means-unmeasured --
and it already carries each job's `created_at` off `ListEvaluationJobs`, so no second
`get_jobs()` call is needed (verified live: 0 of 28 scored entries lack a timestamp).

THE JUDGE COMES OFF THAT SAME LIST RESPONSE AND COST NO NEW CALL EITHER. `EvaluationSummary`
carries `evaluatorModelIdentifiers`, so the model that SCORED a run is already in hand;
verified against the installed botocore service model and against 44 live summaries on
2026-11-11 (39 carry the key, 5 omit it entirely). A `GetEvaluationJob` per job to read the
same field would have turned one list call into N+1, which is precisely what the paragraph
above exists to prevent.

WHAT THIS SURFACE IS ACTUALLY FOR, measured by me 2026-11-02 in us-east-1. The user asked
to "move to more often evaluation to ensure we do not have drift". The measurement says
that today drift cannot be detected at all:

    28 completed ModelEvaluation jobs, all 28 scored, 4 metric sets
    24 (model, metric-set) series over 22 models; 21 series have ONE job
     3 series have >= 2 jobs -- the only place drift is even conceivable
     0 series are BOTH sample-comparable AND time-separated, so 0 are judgeable

and the three near-misses fail for two genuinely different reasons, which is why the
response distinguishes them instead of collapsing both into "no drift":

    nova-pro        12-metric set   50 vs 596 records over 2.9d   sample mismatch
    claude-3-7      12-metric set   50/170/596 records over 7.0d  sample mismatch
    nova-pro         3-metric set   27 vs 27 records, 0.69s apart no time separation

The second one is the subtle one: `agentcore-care-baseline-...` and
`agentcore-sim-baseline-...` were created within a second of each other over two
DIFFERENT datasets. Treating that as a time series would publish a -0.0116 quality
"drift" that is actually a dataset difference.

THE SAME HAZARD WAS OPEN FOR THE JUDGE UNTIL 2026-11-11, and the claude-3-7 row above is
where it was live. Those three runs span TWO judges -- the model graded itself once, then
nova-pro graded it twice -- so the published baseline-vs-latest crossed a judge change:

    published across judges (claude-3-7 -> nova-pro)   quality_delta  +0.0975
    the same metric set, judge held constant           quality_delta  -0.0027

The sign flips and the magnitude falls 36x, and the only caveat the surface printed named
the 50-vs-596 sample mismatch, so a reader was told the whole difference was sampling. The
series key is (metric set, JUDGE) now, `compare` refuses a cross-judge pair, and every row
publishes `judge_key` / `judge_models` / `series_identity`. The sample guard happened to
catch this pair; with equal samples the +0.0975 would have been published as a MEASURED
quality improvement produced entirely by changing who graded it.

STALENESS IS THE DELIVERABLE, NOT DRIFT, AND THAT IS A FINDING RATHER THAN A FALLBACK.
Days-since-last-evaluation needs one job, so it covers the whole population: 21 of the 22
models with any evaluation history were last evaluated more than 90 days ago, and 112 of
the 134 catalogued models have never been evaluated at all.

EVERY READ DEGRADES INDEPENDENTLY. If the leaderboard dies, every row is UNKNOWN and
`live` is false -- rows do not become "no drift". If the onboarding spine dies, the
population shrinks to models with evaluation history, `population_measured` goes false,
and `models_total` is published as a FLOOR; `in_use` becomes None, never False.
"""

from __future__ import annotations

import logging
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple

from core.model_drift import (
    STATUS_MEASURED,
    STATUS_NEVER_EVALUATED,
    STATUS_SINGLE_OBSERVATION,
    DriftComparison,
    DriftThresholds,
    Observation,
    drift_for_series,
    judge_label,
    normalise_judges,
    series_by_comparable_identity,
    series_identity_label,
    short_metric_name,
    staleness,
    summarise,
)
from core.model_id import canonical_model_id
from core.ttl_cache import get_or_load, invalidate_prefix
from models.govern_model_drift import (
    DriftComparisonOut,
    DriftThresholdsOut,
    DriftTotalsOut,
    EvalObservationOut,
    MetricDriftOut,
    ModelDriftResponse,
    ModelDriftRow,
    StalenessOut,
)

logger = logging.getLogger(__name__)

#: 10 min, matching the onboarding spine. The leaderboard's own 15-min cache does the
#: expensive S3 fan-out, so a miss here is cheap once that one is warm.
#:
#: IT IS NOT A FRESHNESS GUARANTEE. A write that moves this surface's POPULATION -- today
#: that is a recorded retirement, and only that -- is invisible here for up to the full 600
#: seconds unless the key is dropped. The fix is NOT a shorter TTL: this response is stamped
#: with its own age (see `get_drift`) and the write invalidates the key, so a cheap read
#: stays cheap and a stale one says how stale it is.
_DRIFT_TTL = 600

#: EVERY drift cache key starts with this, and the invalidator below drops exactly this
#: prefix. Key and prefix come from ONE constant on purpose: the key embeds the region AND
#: all FIVE drift thresholds (`model-drift:us-east-1:0.05:0.01:90:0.1:24`), none of which a
#: writer of a retirement knows -- a retirement is recorded in us-east-2 by a route that
#: holds no drift policy at all. A writer therefore cannot name the key, and `invalidate()`
#: matches EXACTLY, so passing the bare stem there is the silent no-op
#: `core/ttl_cache.py` documents. Hard-coding the prefix in a second place would let a
#: key-format change leave the invalidation matching nothing, with no symptom other than
#: the stale read returning.
_DRIFT_CACHE_PREFIX = "model-drift:"


def invalidate_drift_cache() -> int:
    """Drop every cached drift response. Returns how many keys went.

    CALL THIS AFTER ANY WRITE THAT CHANGES WHAT THIS SURFACE READS, and call it AFTER the
    write has landed, never before: a pre-write invalidation makes the next read expensive
    and still leaves it wrong if the write then failed.

    THE READS ARE THE WHOLE TEST OF WHETHER A WRITE QUALIFIES, and this surface reads
    FEWER spine fields than `/govern/models/onboarding` does, so the two have different
    answers. `_fetch_population` takes `display_name`, `lifecycle`, `in_use`,
    `invocations` and the `decommissioned` EXCLUSION, and nothing else.

    The one write that qualifies, verified against that reader rather than assumed:

      * a recorded RETIREMENT. `decommissioned is True` drops the model out of the
        POPULATION half of the join. What that moves depends on whether the model has
        evaluation history, and the two cases are different enough to state separately --
        both are measured in tests/test_govern_model_drift_cache.py:
          - NO eval history: `ids` is `set(by_model) | set(population)`, so the row
            disappears outright and `rows`, `totals.models_total`,
            `totals.drift_never_evaluated` and the staleness roll-up all move together.
          - WITH eval history: the row SURVIVES (the eval-history half of the union still
            holds it) and its metadata goes null instead -- `display_name`, `lifecycle`,
            `in_use` and `invocations` are all read from the population that no longer has
            an entry. `models_total` does not change in this case.
        Four published fields in one case and four counts in the other; either way the
        cached response is wrong until the key is dropped.

    Three writes that do NOT qualify, stated so none is added back as an obvious omission.
    Each was checked against `_fetch_population` above, not inferred from the onboarding
    spine needing it:

      * an APPROVAL-QUEUE decision (approve / deny / cancel, single or batch) and the
        opening of a queue request. These move the spine's `approved`, `stage`,
        `blocking_reason` and three funnel counts -- and this surface publishes none of
        them. Queue rows are also absent from the spine's population union
        (`catalog | profile_only | evidence | usage | tombstones`), so a decision cannot
        add or remove a drift row either. Invalidating here would make every queue
        decision pay for a cold leaderboard fan-out plus a ~33s spine read for data it
        cannot have changed.
      * a GATE-THRESHOLD change. It re-judges `gate_verdict` and `stage`, neither of which
        is published here. Independently: `_fetch_population` builds the spine with
        DEFAULT `GateThresholds()` rather than `effective_gate_thresholds()`, so a stored
        policy does not reach this surface at all.
      * a MODEL CHANGE LOG entry. `decision_type="model_change"` is rejected by both of
        the spine's decision parsers -- `is_queue_row` excludes it and the tombstone parser
        tests the discriminator POSITIVELY -- so a change row cannot move any spine field,
        let alone one of the five this surface reads.

    Returning the count is what lets a test assert the drop happened rather than assert
    that the call exists; a source assertion here would be satisfied by this docstring.
    """
    dropped = invalidate_prefix(_DRIFT_CACHE_PREFIX)
    if dropped:
        logger.info("Model drift cache invalidated: %d key(s) dropped", dropped)
    return dropped


def thresholds_from_settings() -> DriftThresholds:
    """Build the policy from GOVERN_DRIFT_* settings, falling back to the dataclass defaults.

    Read with `getattr` defaults rather than declared fields on `Settings` because
    `core/config.py` is a shared file this change does not own. The override path is
    therefore live the moment those fields are declared, and the documented defaults hold
    until then -- see `left_undone` in the change report.
    """
    from core.config import settings

    base = DriftThresholds()
    return DriftThresholds(
        quality_drop=float(getattr(settings, "GOVERN_DRIFT_QUALITY_DROP", base.quality_drop)),
        safety_rise=float(getattr(settings, "GOVERN_DRIFT_SAFETY_RISE", base.safety_rise)),
        staleness_days=int(getattr(settings, "GOVERN_DRIFT_STALENESS_DAYS", base.staleness_days)),
        record_ratio_tolerance=float(
            getattr(settings, "GOVERN_DRIFT_RECORD_RATIO_TOLERANCE", base.record_ratio_tolerance)
        ),
        min_span_hours=int(getattr(settings, "GOVERN_DRIFT_MIN_SPAN_HOURS", base.min_span_hours)),
    )


class GovernModelDriftService:
    def __init__(self, region: str = "us-east-1", thresholds: Optional[DriftThresholds] = None):
        self.region = region
        self.thresholds = thresholds or DriftThresholds()

    # ------------------------------------------------------------------
    # Public, cached
    # ------------------------------------------------------------------

    def get_drift(self) -> ModelDriftResponse:
        """The join, cached for `_DRIFT_TTL` and stamped with its own age.

        The key is built from `_DRIFT_CACHE_PREFIX` rather than a literal so that the read
        and `invalidate_drift_cache` cannot drift apart: a prefix typed twice is a prefix
        that can stop matching, and the only symptom would be the stale read coming back.

        The thresholds are in the key because they re-judge every series: a policy change
        must not be answered out of an entry compared against the previous tolerance. The
        region is in the key because an evaluation job and its S3 results are regional.
        """
        th = self.thresholds
        key = (
            f"{_DRIFT_CACHE_PREFIX}{self.region}:{th.quality_drop}:{th.safety_rise}:"
            f"{th.staleness_days}:{th.record_ratio_tolerance}:{th.min_span_hours}"
        )
        result, cached_at = get_or_load(
            key, _DRIFT_TTL, self._fetch_drift, should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    # ------------------------------------------------------------------
    # OBSERVE
    # ------------------------------------------------------------------

    @staticmethod
    def _parse_ts(raw) -> Optional[datetime]:
        """ISO8601 -> aware datetime, or None.

        None on any unparseable value, never `now`: substituting the current time would
        make an undated job look freshly evaluated, which is the staleness equivalent of
        a fabricated zero.
        """
        if not raw:
            return None
        if isinstance(raw, datetime):
            return raw if raw.tzinfo else raw.replace(tzinfo=timezone.utc)
        try:
            dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        except (TypeError, ValueError):
            return None
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)

    def _fetch_observations(self) -> Tuple[Dict[str, List[Observation]], bool, Optional[str]]:
        """{canonical_model_id: [Observation]}, measured flag, underlying note.

        Only SCORED entries become observations. An unscored job is not a data point: its
        metrics are unknown, and admitting it with null means would let a series of two
        nulls masquerade as a comparable pair.
        """
        out: Dict[str, List[Observation]] = {}
        try:
            from services.govern_evals_service import GovernEvalsService
            lb = GovernEvalsService(region=self.region).get_leaderboard()
        except Exception as e:  # noqa: BLE001 - a broken read must degrade, not 500
            logger.warning("Drift: leaderboard read failed: %s", type(e).__name__)
            return out, False, None

        if not lb.live:
            return out, False, lb.note

        for e in lb.entries:
            if not e.scored:
                continue
            obs = Observation(
                job_name=e.job_name,
                metric_set_key=e.metric_set_key or "",
                # Half the series identity. Already on the leaderboard entry, harvested
                # from `evaluatorModelIdentifiers` on the SAME ListEvaluationJobs response
                # the entry's `created_at` comes from, so this adds no AWS call -- which is
                # the whole reason it can live here rather than behind a GetEvaluationJob.
                # Re-normalised rather than trusted: this service must not depend on the
                # leaderboard's ordering of a list AWS does not promise to order.
                judge_models=normalise_judges(e.judge_models),
                created_at=self._parse_ts(e.created_at),
                records_scored=e.records_scored,
                quality_mean=e.quality_mean,
                safety_mean=e.safety_mean,
                per_metric={
                    short_metric_name(m.metric): m.mean_score for m in (e.metrics or [])
                },
                scale_exceeds_unit=bool(e.scale_exceeds_unit),
            )
            for raw in (e.models or []):
                cid = canonical_model_id(raw)
                if not cid:
                    continue
                out.setdefault(cid, []).append(obs)
        return out, True, lb.note

    # ------------------------------------------------------------------
    # POPULATION
    # ------------------------------------------------------------------

    def _fetch_population(self) -> Tuple[Dict[str, dict], bool, Optional[str]]:
        """{canonical_model_id: {display_name, lifecycle, in_use, invocations}}, measured, source.

        Reuses the onboarding spine rather than re-reading the catalog, so there is ONE
        model population in this module and not a sixth. Without it the drift surface
        would silently exclude the 112 models that have never been evaluated -- which are
        precisely the ones most in need of a first evaluation -- and would have no way to
        say which stale models are in production.

        DECOMMISSIONED MODELS ARE EXCLUDED, added 2026-11-03 when the spine began retaining
        them. The spine's `rows` now keeps a row for every model WE decided to retire, so
        that a completed lifecycle is a state rather than a disappearance. Those rows must
        not reach this surface: `drift_never_evaluated` and the staleness denominator both
        read "this model needs an evaluation", and a model we deliberately removed does not.
        Including them would grow a defect count by retiring a model, which is backwards.
        `is True` rather than truthiness -- `decommissioned` is Optional[bool] and a None
        (the decision store did not answer) must NOT be read as retired, or an unreadable
        store would silently shrink this population.

        THIS EXCLUSION IS WHY A RETIREMENT MUST DROP THIS SERVICE'S OWN CACHE, which it did
        not until 2026-11-12. The spine's cache was invalidated by the retirement write
        (`invalidate_onboarding_cache`) and this one was not, so the spine told the truth
        while `/govern/model-drift` went on publishing the retired model as a live row
        needing an evaluation -- for up to `_DRIFT_TTL`. A second cache in front of a fixed
        one reinstates the defect it fixed. See `invalidate_drift_cache`.

        THE FIVE FIELDS BELOW ARE THE WHOLE DEPENDENCY, and that is load-bearing rather
        than incidental: `invalidate_drift_cache`'s list of qualifying writes is derived
        from exactly this function, so adding a field here can add a write that must
        invalidate. `approved`, `stage` and `gate_verdict` are deliberately NOT read.
        """
        out: Dict[str, dict] = {}
        try:
            from services.govern_model_onboarding_service import GovernModelOnboardingService
            ob = GovernModelOnboardingService(region=self.region).get_onboarding()
        except Exception as e:  # noqa: BLE001
            logger.warning("Drift: onboarding population read failed: %s", type(e).__name__)
            return out, False, None

        if not ob.live:
            return out, False, getattr(ob, "source", None)

        for r in ob.rows:
            if getattr(r, "decommissioned", None) is True:
                continue
            out[r.model_id] = {
                "display_name": r.display_name,
                "lifecycle": r.lifecycle,
                # Passed through as-is: None from the spine means the invocation read did
                # not answer and MUST NOT become False here.
                "in_use": r.in_use,
                "invocations": r.invocations,
            }
        return out, True, "govern-model-onboarding-spine"

    # ------------------------------------------------------------------
    # Serialisation
    # ------------------------------------------------------------------

    @staticmethod
    def _obs_out(o: Observation) -> EvalObservationOut:
        return EvalObservationOut(
            job_name=o.job_name,
            created_at=o.created_at.isoformat() if o.created_at else None,
            records_scored=o.records_scored,
            quality_mean=o.quality_mean,
            safety_mean=o.safety_mean,
            scale_exceeds_unit=o.scale_exceeds_unit,
        )

    @classmethod
    def _drift_out(cls, d: DriftComparison) -> DriftComparisonOut:
        return DriftComparisonOut(
            baseline=cls._obs_out(d.baseline),
            latest=cls._obs_out(d.latest),
            observation_count=d.observation_count,
            span_hours=d.span_hours,
            span_days=d.span_days,
            quality_delta=d.quality_delta,
            safety_delta=d.safety_delta,
            quality_regressed=d.quality_regressed,
            safety_regressed=d.safety_regressed,
            per_metric=[
                MetricDriftOut(
                    metric=m.metric, direction=m.direction,
                    baseline_mean=m.baseline_mean, latest_mean=m.latest_mean,
                    delta=m.delta, regressed=m.regressed,
                    threshold_applied=m.threshold_applied, note=m.note,
                )
                for m in d.per_metric
            ],
            records_comparable=d.records_comparable,
            record_counts=d.record_counts,
            time_separated=d.time_separated,
            scale_exceeds_unit=d.scale_exceeds_unit,
            caveats=d.caveats,
            thresholds_applied=d.thresholds_applied,
            judge_models=list(d.judge_models),
        )

    # ------------------------------------------------------------------
    # The join
    # ------------------------------------------------------------------

    def _fetch_drift(self) -> ModelDriftResponse:
        th = self.thresholds
        now = datetime.now(timezone.utc)
        by_model, evals_measured, evals_note = self._fetch_observations()
        population, population_measured, population_source = self._fetch_population()

        th_out = DriftThresholdsOut(
            quality_drop=th.quality_drop, safety_rise=th.safety_rise,
            staleness_days=th.staleness_days,
            record_ratio_tolerance=th.record_ratio_tolerance,
            min_span_hours=th.min_span_hours,
            provenance=th.provenance, describe=th.describe(),
        )

        if not evals_measured:
            # Every row would be "not evaluated" for want of a READ rather than for want
            # of an evaluation, which is a different and much more flattering claim. Say
            # so and publish nothing.
            return ModelDriftResponse(
                rows=[],
                totals=DriftTotalsOut(models_total=0, series_total=0),
                thresholds=th_out,
                evals_measured=False,
                population_measured=population_measured,
                population_source=population_source or "",
                evaluated_at=now.isoformat(),
                live=False,
                source="unavailable-fallback",
                note=(
                    "The evaluation leaderboard could not be read, so drift and staleness "
                    "are UNKNOWN for every model rather than clean. No row is published, "
                    "because a row saying 'never evaluated' here would blame the estate "
                    f"for a failed read. Underlying note: {evals_note or 'none'}"
                ),
            )

        # The population is the union: every model anything knows about. A model with eval
        # history but no catalog row still gets a row (4 such models exist), and a
        # catalogued model with no evaluation gets one too -- those 112 are the rows that
        # answer "where is evaluation needed".
        ids = sorted(set(by_model) | set(population))

        rows: List[ModelDriftRow] = []
        for cid in ids:
            meta = population.get(cid) or {}
            observations = by_model.get(cid, [])
            stale = staleness(observations, now=now, thresholds=th)
            stale_out = StalenessOut(
                status=stale.status,
                days_since_last_eval=stale.days_since_last_eval,
                last_eval_at=stale.last_eval_at,
                last_eval_job=stale.last_eval_job,
                horizon_days=stale.horizon_days,
                needs_evaluation=stale.needs_evaluation,
                note=stale.note,
            )
            common = dict(
                model_id=cid,
                display_name=meta.get("display_name"),
                in_use=meta.get("in_use"),
                invocations=meta.get("invocations"),
                lifecycle=meta.get("lifecycle"),
                staleness=stale_out,
            )

            if not observations:
                rows.append(ModelDriftRow(
                    **common,
                    metric_set_key=None, judge_key=None, judge_models=[],
                    series_identity=None,
                    metric_names=[], observation_count=0,
                    observations=[],
                    drift_status=STATUS_NEVER_EVALUATED,
                    drift_status_reason=(
                        "No completed, scored evaluation job exists for this model, so "
                        "there is no baseline to drift from. Drift is UNKNOWN, not zero."
                    ),
                    drift=None,
                ))
                continue

            # One row per (metric set, JUDGE). Keyed on both, never pooled -- see
            # series_by_comparable_identity.
            grouped = series_by_comparable_identity(observations)

            # THE JUDGE SPLIT MUST NOT HIDE ITSELF. A series isolated by a judge change
            # reads "only one scored evaluation exists ... on this metric set", which is
            # true of the SERIES and false of the metric set -- so without this
            # cross-reference the fix would trade a fabricated drift for a fabricated
            # "never re-evaluated". Collected over the metric set, keyed by judge, so each
            # row can name the OTHER judges that cover the same metrics.
            judges_by_set: Dict[str, Dict[str, List[str]]] = {}
            for (mkey, jkey), ser in grouped.items():
                judges_by_set.setdefault(mkey, {})[jkey] = [o.job_name for o in ser]

            for (key, jkey), series in sorted(grouped.items()):
                judges = normalise_judges(series[0].judge_models)
                d = drift_for_series(series, thresholds=th)
                if d is None:
                    status = STATUS_SINGLE_OBSERVATION
                    reason = (
                        f"Only one scored evaluation exists for this model on this metric "
                        f"set scored by {judge_label(judges)} ('{series[0].job_name}'), so "
                        "there is nothing to compare it to. Drift is UNKNOWN, not zero: "
                        "one point is not a trend, and a 0.0 here would say 'stable' "
                        "about something never re-evaluated."
                    )
                    drift_out = None
                else:
                    status = d.status
                    drift_out = self._drift_out(d)
                    if status == STATUS_MEASURED:
                        reason = (
                            f"{d.observation_count} scored evaluations of the same metric "
                            f"set, all scored by {judge_label(judges)}, {d.span_days}d "
                            "apart, over comparable samples "
                            f"({', '.join(str(c) for c in d.record_counts)} records)."
                        )
                    else:
                        reason = (
                            f"{d.observation_count} scored evaluations exist but cannot be "
                            "compared, so the deltas below are arithmetic without a "
                            "verdict: " + " ".join(d.caveats)
                        )

                others = {
                    k: v for k, v in judges_by_set.get(key, {}).items() if k != jkey
                }
                if others:
                    named = "; ".join(
                        f"{jk} ({len(jobs)} run(s): {', '.join(sorted(jobs))})"
                        for jk, jobs in sorted(others.items())
                    )
                    reason += (
                        f" This metric set was ALSO evaluated under {len(others)} other "
                        f"judge key(s) -- {named} -- and those runs are a SEPARATE series "
                        "rather than earlier points in this one. An LLM-as-a-judge score "
                        "is produced by a second model, so a judge change moves every "
                        "metric independently of the model under test; pooling them would "
                        "publish the judge change as model drift."
                    )

                rows.append(ModelDriftRow(
                    **common,
                    metric_set_key=key,
                    judge_key=jkey,
                    judge_models=list(judges),
                    series_identity=series_identity_label(key, judges),
                    metric_names=sorted({
                        name for o in series for name in o.per_metric
                    }),
                    observation_count=len(series),
                    observations=[self._obs_out(o) for o in series],
                    drift_status=status,
                    drift_status_reason=reason,
                    drift=drift_out,
                ))

        totals = summarise(rows)
        totals_out = DriftTotalsOut(
            models_total=totals.models_total,
            series_total=totals.series_total,
            drift_measured=totals.drift_measured,
            drift_undecidable=totals.drift_undecidable,
            drift_single_observation=totals.drift_single_observation,
            drift_never_evaluated=totals.drift_never_evaluated,
            quality_regressions=totals.quality_regressions,
            safety_regressions=totals.safety_regressions,
            models_fresh=totals.models_fresh,
            models_stale=totals.models_stale,
            models_never_evaluated=totals.models_never_evaluated,
            models_staleness_unknown=totals.models_staleness_unknown,
            judge_split_groups=totals.judge_split_groups,
        )

        notes: List[str] = []
        notes.append(
            f"{totals.series_total} (model, metric-set, judge) series over "
            f"{totals.models_total} model(s)"
        )
        # The identity is published, not implied. A reader who does not know the series is
        # judge-scoped will read two rows for one metric set as a duplicate or a bug.
        if totals.judge_split_groups:
            notes.append(
                f"{totals.judge_split_groups} (model, metric-set) group(s) were scored by "
                "MORE THAN ONE judge, so they are more than one series: an "
                "LLM-as-a-judge score is produced by a second model and a judge change "
                "moves every metric independently of the model under test, so pooling "
                "them would publish a judge change as model drift. Each affected row "
                "names the other judges"
            )
        else:
            notes.append(
                "every (model, metric-set) group was scored by a single judge, so no "
                "series was split by a judge change; the identity is judge-scoped "
                "regardless, which is why a future judge swap cannot pool"
            )
        if not population_measured:
            notes.append(
                "the model population could not be read, so these rows cover only models "
                "that already have evaluation history and models_total is a FLOOR, not a "
                "count; models never evaluated at all are MISSING rather than absent"
            )
        if totals.drift_measured == 0:
            notes.append(
                f"NO series is judgeable: {totals.drift_single_observation} have a single "
                f"observation and {totals.drift_undecidable} have two or more that cannot "
                "be compared, so the regression counts are NULL rather than zero -- a 0 "
                "there would publish an all-clear over zero measurements"
            )
        else:
            notes.append(
                f"{totals.drift_measured} of {totals.series_total} series are judgeable; "
                f"{totals.quality_regressions} quality and {totals.safety_regressions} "
                "safety regression(s) found"
            )
        if totals.drift_never_evaluated:
            notes.append(
                f"{totals.drift_never_evaluated} model(s) have no evaluation at all, so "
                "drift for them is unknown by construction and a first evaluation is what "
                "is needed, not a re-evaluation"
            )
        stale_denom = totals.models_total - totals.models_never_evaluated
        if stale_denom > 0:
            notes.append(
                f"{totals.models_stale} of {stale_denom} model(s) with evaluation history "
                f"are past the {th.staleness_days}d re-evaluation horizon"
            )
        notes.append(
            f"drift and staleness thresholds are POLICY, not measurement: {th.describe()}"
        )

        return ModelDriftResponse(
            rows=rows,
            totals=totals_out,
            thresholds=th_out,
            evals_measured=True,
            population_measured=population_measured,
            population_source=population_source or "",
            evaluated_at=now.isoformat(),
            live=True,
            # RENDERED STRING. Before this it read
            # "bedrock-eval-s3 + govern-model-onboarding-spine" and reached the drift
            # panel's badge as `Live (bedrock-eval-s3 + govern-model-onboarding-spine)` --
            # `spine` is in the model module's own `JARGON_WORDS`. Route paths are
            # jargon-free and checkable in a network tab, the convention used by
            # `ModelRegistry.tsx` and the SCP panel. Fourth `source=` fix of this shape
            # this week; the lesson is that any badge-destined string must be a reader
            # value.
            source="/govern/evals/leaderboard + /govern/models/onboarding",
            note="; ".join(notes),
        )
