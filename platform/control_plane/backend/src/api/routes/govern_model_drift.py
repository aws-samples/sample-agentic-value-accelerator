"""Govern Model Drift — evaluation drift and staleness over the governed model population."""

import logging

from fastapi import APIRouter, Depends

from core import region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_model_drift import ModelDriftResponse
from services.govern_model_drift_service import (
    GovernModelDriftService,
    thresholds_from_settings,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/model-drift", tags=["govern-model-drift"])

# SINGLE-REGION on purpose. An evaluation job and its S3 results live in one region, and
# the comparison this surface makes is between two jobs. Fanning out and unioning would
# silently admit a cross-region pair into one series -- two jobs in different regions can
# share a model and a metric set, so nothing in the data would mark the comparison as
# cross-region, and a regional difference in the eval dataset would read as model drift.
# The onboarding spine this reuses is single-region for the same reason.
REGION_SCOPE = region_scope.declare(
    "govern_model_drift", region_scope.SINGLE_REGION, prefix="/govern/model-drift"
)


# SYNC ON PURPOSE — `def`, not `async def`. The body does blocking boto3 and S3 I/O via
# GovernEvalsService, which on the single uvicorn event loop starves every other request
# in the process. FastAPI runs a plain `def` handler in its threadpool.
# Regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("", response_model=ModelDriftResponse)
def get_model_drift(_=Depends(require_role(Role.VIEWER))):
    """Evaluation drift per (model, metric set), plus staleness for every model.

    THE PREREQUISITE IS THE FINDING. Drift needs at least two scored evaluations of the
    SAME model on the SAME metric set, and measured on the reference account 2026-11-02
    almost nothing qualifies: 28 completed jobs resolve to 24 (model, metric-set) series
    over 22 models, 21 of those series hold exactly ONE job, and of the three that hold
    two or more, NONE is both sample-comparable and separated in time. So
    `drift_measured` is 0 and the regression counts are NULL, not zero.

    A MODEL MEASURED ONCE HAS UNKNOWN DRIFT, NEVER ZERO DRIFT, and that is enforced in
    two places rather than observed by discipline: `drift_for_series` returns None below
    two observations so there is no object to hold a delta, and `DriftComparisonOut`
    constrains `observation_count` to `ge=2` and rejects a baseline equal to the latest,
    so the wire format cannot carry a one-point drift. A 0.0 for a model nobody
    re-evaluated would say "stable" about something never re-checked.

    COMPARISON IS KEYED ON THE METRIC SET AND NEVER CROSSES ONE. The account holds four
    metric sets over two scales -- `Builtin.Robustness` really scores 14-20 where the
    others sit in 0-1 -- so `compare` RAISES on a metric-set mismatch rather than
    returning a number. `nova-pro` and `claude-3-7-sonnet` each have four jobs split
    across two sets, which is exactly the pooling mistake this prevents.

    IT IS ALSO KEYED ON THE JUDGE, SINCE 2026-11-11, AND THAT CLOSED A LIVE DEFECT. An
    LLM-as-a-judge score is produced by a SECOND model -- named in
    `evaluatorModelIdentifiers`, already on the `ListEvaluationJobs` summary, so reading it
    costs no extra AWS call -- and swapping it moves every metric independently of the
    model under test. Measured by driving this endpoint and then re-reading the judges:
    `anthropic.claude-3-7-sonnet-20250219-v1:0` on metric set e8431d3f8f2b published
    `quality_delta +0.0975` from a baseline it graded ITSELF to a latest graded by
    `amazon.nova-pro-v1:0`; with the judge held constant the figure is -0.0027. So a row
    is one (model, metric set, JUDGE) series, `compare` raises on a judge mismatch too,
    `judge_key` / `judge_models` / `series_identity` are published on every row, and
    `totals.judge_split_groups` counts the groups that hold more than one judge (1 on this
    account). A row isolated by a judge split SAYS SO and names the other judges, so the
    fix does not trade a fabricated drift for a fabricated "never re-evaluated".

    TWO INDEPENDENT REASONS A PAIR IS UNDECIDABLE, both live on this account, and they
    are reported separately because the remediation differs:

      * SAMPLE MISMATCH. `claude-3-7-sonnet` has runs at 50, 170 and 596 records on one
        metric set. The +0.0975 quality difference between the 50- and 596-record runs is
        at least partly sampling noise, so calling it drift attributes noise to the model.
      * NO TIME SEPARATION. The only pair whose record counts match (`nova-pro`,
        3-metric set, 27 records each) was created 0.69 SECONDS apart over two different
        datasets. That is a parallel A/B, not change over time.

    An undecidable pair still publishes its arithmetic deltas -- real subtraction, with
    the caveat that rejected them -- but its regression verdicts are null.

    DIRECTION IS NOT UNIFORM: quality falling is drift, safety RISING is drift, because
    the safety metrics are inverted. The classification is imported from
    `models.govern_evals.LOWER_IS_BETTER_METRICS`, not re-derived, and a metric in
    neither family stays `unknown` and is reported without a verdict.

    STALENESS IS THE OTHER HALF AND IT IS THE ACTIONABLE ONE, because it needs only one
    job: 21 of the 22 models with any evaluation history were last evaluated more than 90
    days ago, and 112 of the 134 catalogued models have never been evaluated at all. A
    never-evaluated model reports `days_since_last_eval: null`, never 0 -- zero days would
    read as "evaluated today".

    EVERY THRESHOLD HERE IS POLICY, NOT MEASUREMENT (GOVERN_DRIFT_*). Nothing in AWS
    derives a tolerable quality drop or a re-evaluation cadence; an operator chose 0.05,
    0.01, 90 days, a 10% sample tolerance and a 24h minimum trend span. Every comparison
    echoes `thresholds_applied`.
    """
    svc = GovernModelDriftService(
        region=settings.GOVERN_AWS_REGION or settings.AWS_REGION,
        thresholds=thresholds_from_settings(),
    )
    return svc.get_drift()
