"""API routes for unified control evaluation."""


from fastapi import APIRouter, Depends

from core import aws_clients, region_scope
from core.config import settings
from core.guardrail_probe_scheduler import start_probe_scheduler
from core.rbac import Role, require_role
from core.security_utils import mask_account_id, mask_arn_in_text
from models.govern_controls import (
    AwsConfigRulesResponse,
    EvaluateControlsRequest,
    EvaluateControlsResponse,
)
from models.govern_guardrail_efficacy import GuardrailEfficacyResponse
from services.govern_controls_service import GovernControlsService
from services.govern_guardrail_efficacy_service import GovernGuardrailEfficacyService

router = APIRouter(prefix="/govern/controls", tags=["govern-controls"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_controls", region_scope.SINGLE_REGION, prefix="/govern/controls")

# GET /guardrail-efficacy lives on THIS router rather than in its own route module.
#
# Registering a new module means editing BOTH api/routes/__init__.py and main.py, the
# two files every concurrent Govern change touches, and `api/routes/govern_guardrails.py`
# - the obvious guardrail home - is owned by another change in flight. This router was
# chosen over the other uncontended candidates because the fit is exact rather than
# convenient: /govern/controls already answers "is this control satisfied" (its
# `bedrock-guardrails` evaluator reports guardrail EXISTENCE and is careful to call that
# `partial`, never `pass`), the efficacy probe answers the next question down -
# "does the control actually act" - and this module is already declared SINGLE_REGION,
# which is this surface's true scope. /govern/pii was rejected as too narrow (the probe
# asserts five dimensions, only one of them PII) and /govern/enforcement because it is
# declared CONTROL_PLANE while these are governed-fleet (tier 2) reads.
#
# A second declaration under the module's own key is the established pattern -
# govern_guardrails.py carries three.
GUARDRAIL_EFFICACY_REGION_SCOPE = region_scope.declare(
    "govern_guardrail_efficacy",
    region_scope.SINGLE_REGION,
    prefix="/govern/controls/guardrail-efficacy",
)

# Start the probe scheduler at import time, which is when route modules are imported
# and therefore the same point region_scope.declare() runs. It is a NO-OP unless
# GOVERN_GUARDRAIL_PROBE_INTERVAL is set to a positive value - the job is billable, so
# off is the default and a developer bringing the stack up spends nothing. Idempotent,
# so this cannot double-start. Done here rather than in main.py's startup hook purely
# to keep this change out of that shared file; the cost of the call when disabled is one
# env read and one log line.
start_probe_scheduler()

# Lazy singleton


def _get_service() -> GovernControlsService:
    def _build() -> GovernControlsService:
        # settings.GOVERN_AWS_REGION (tier 2), not a literal and not AWS_REGION. Every
        # source this service evaluates describes the CUSTOMER's estate, so all of them
        # are governed-fleet reads: cloudtrail, cloudwatch, bedrock (guardrails),
        # bedrock-agent, config, sagemaker and glue clients are all built from this one
        # region in GovernControlsService._get_client(). See core/region_config.py.
        #
        # The literal was invisible here because it happened to equal GOVERN_AWS_REGION in
        # the demo account, and a wrong region does not raise: the list call succeeds and
        # returns the other region's inventory. Measured read-only in the demo account -
        # us-east-1 holds 7 guardrails / 7 Bedrock agents / 10 Config rules / 1 SageMaker
        # endpoint, us-east-2 holds 0 / 1 / 3 / 0. Against a fleet governed outside
        # us-east-1 this silently evaluated controls as "no guardrails configured" and
        # reported it as live.
        return GovernControlsService(region=settings.GOVERN_AWS_REGION)

    return aws_clients.process_cached("govern_controls:get_service", _build)


# SYNC ON PURPOSE - do NOT restore `async def` below.
#
# GovernControlsService.evaluate_controls() is synchronous boto3 all the way down and
# awaits nothing - nine evaluators, each a blocking describe/list walk. Declared `async`
# and awaited here, that ran ON the single event loop and starved every other request in
# the process, which is the same defect fixed on /api/v1/agents/list in 3abadea3 and on
# GET /config-rules below.
#
# Measured 2026-10-23 against the governed region, ONE control with
# autoDetectSource=cloudtrail: this endpoint took 52.7s, and concurrently GET /ping went
# from ~15ms to 13.2s and then timed out twice at 15s. The backend runs a single uvicorn
# worker (verified: `uvicorn main:app --host 0.0.0.0 --port 8000`, no --workers), so one
# POST here took the entire API down for the length of the evaluation. The CloudTrail leg
# alone accounts for 38.9s because lookup_events_paged runs to its 40-page / 40s bound -
# this is a routine cost on this estate, not a pathological case.
#
# `def` is the whole fix: FastAPI runs a sync handler in a threadpool, where a slow boto3
# call blocks only its own worker. The per-client bound added in
# GovernControlsService._get_client (connect 3s / read 10s / 2 attempts) is belt and
# braces, because a threadpool that fills up is its own outage - without a
# botocore.config.Config the default is 60s connect / 60s read / 5 retries, roughly a
# ten-minute worst case on a single call.
@router.post("/evaluate", response_model=EvaluateControlsResponse)
def evaluate_controls(request: EvaluateControlsRequest, _=Depends(require_role(Role.OPERATOR))):
    """Evaluate multiple controls using their specified auto-detection sources.

    This endpoint accepts a batch of controls, each specifying an autoDetectSource,
    and returns evaluation results with evidence and confidence scores.

    Supported autoDetectSource values:
    - cloudtrail: Check for active trails and recent AI-service events
    - cloudwatch: Check for alarms and AI-related metrics
    - bedrock-guardrails: Guardrail existence in the account, JOINED to the fleet's
      per-agent guardrail attachment. Account-level existence alone is reported as
      `partial`, never `pass` - several of the controls that use this source are
      coverage controls, and existence does not answer a coverage question. See
      GovernControlsService._evaluate_bedrock_guardrails.
    - bedrock-agents: Check agent inventory and status
    - config / config-rules: Check AWS Config rule compliance
    - sagemaker: Check SageMaker model inventory and endpoints
    - iam: Check IAM policies and roles
    - glue: Check Glue Data Catalog databases and data quality
    - agent-inventory: The fleet's use-case tag census - which deployed agents are bound
      to a REGISTERED use case, across both classic Bedrock agents and AgentCore
      runtimes. Nominated instead of `bedrock-agents` by HKMA ART A.3, because agents
      existing is not an inventory.
    - audit-posture: The 21 measured non-repudiation controls, including whether the
      invocation-log records can be silently rewritten. Nominated instead of
      `cloudtrail` by HKMA ART R.4.4, because a trail being active is not an auditable
      record.
    - macie: Sensitive-data discovery over the estate's own S3 storage. Nominated
      instead of `glue` by HKMA ART R.5.1, because a Glue database existing is not data
      governance.

    The last three share one verdict derivation with POST /govern/compliance/auto-detect
    (core/hkma_art_verdicts.py), which PERSISTS its verdict as an attestation. Before they
    existed, the checklist tab ran the old existence probe for those controls and could
    render a `pass` beside the stored `fail`. None of the three can return `pass`: each
    control is conjunctive and at least one limb of each is a process, documentation or
    contractual fact that no AWS read returns.

    Returns:
        EvaluateControlsResponse with:
        - live: Whether all sources returned live data
        - evaluations: List of ControlEvaluation per control
        - sources: Status and latency of each data source used. `bedrock-guardrails`
          evaluations add a `fleet-guardrail-coverage` entry, which is live=False with an
          `error` when the per-agent half of the question could not be answered. Every
          `error` and every failure `evidence` string here is masked
          (GovernControlsService._safe_err) — a boto3 AccessDenied quotes the caller's own
          role ARN, and these fields are serialized to the browser.
    """
    service = _get_service()
    return service.evaluate_controls(request.controls)


# SYNC ON PURPOSE - do NOT restore `async def` below.
#
# GovernControlsService.get_config_rules() is synchronous boto3 all the way down and
# awaits nothing. Declared `async`, that blocking walk ran ON the single event loop and
# starved every other request in the process, which is the same defect fixed on
# /api/v1/agents/list in 3abadea3. It is not a theoretical cost here: measured 2026-10-22
# against the governed region, the cold read pages 29 times through DescribeConfigRules for
# 710 rules, and under contention that read hit the frontend's 60s axios timeout and the
# Compliance Center's CONFIG RULES tile never rendered a value at all within 180s.
#
# `def` is the whole fix: FastAPI runs a sync handler in a threadpool, where a slow boto3
# call blocks only its own worker. The bound added in _fetch_config_rules (see
# _CONFIG_RULES_BUDGET_S) is belt and braces, because a threadpool that fills up is its
# own outage.
#
# POST /evaluate above had the SAME defect and is now fixed the same way: its service
# method was `async def` with no `await` in it, so both it and the route are plain `def`
# and the two tests that drove it through `asyncio.run` call it directly.
@router.get("/config-rules", response_model=AwsConfigRulesResponse)
def get_config_rules(_=Depends(require_role(Role.VIEWER))):
    """AWS Config rules and their per-rule compliance status.

    Surfaces the AWS Config rule set that already backs internal control
    evaluation: rule name, description, source owner, ComplianceType, and (when
    available) the capped count of non-compliant resources per rule.

    Both underlying AWS walks are bounded by a wall-clock budget and an item cap, and
    both disclose it in STRUCTURED fields as well as in `note`. Truncation is detected
    from the paginator's own resume token, so a walk that returns exactly the cap is
    reported complete rather than acquiring a false caveat.

    Returns:
        AwsConfigRulesResponse with:
        - rules: per-rule compliance detail
        - total / compliant / noncompliant / not_applicable / insufficient_data counts
        - truncated: either walk was bounded, so nothing here is exact. Read
          `rules_truncated` / `compliance_truncated` for WHICH direction each count is
          bounded in - they point opposite ways. A short compliance join makes
          `insufficient_data` an UPPER bound (unread verdicts default into it) while
          `compliant` / `noncompliant` / `not_applicable` are FLOORS; a short rule
          enumeration makes `total` and `scanned` floors.
        - scanned / compliance_scanned: how far each walk actually got.
        - live: whether the data came from a live AWS Config call
        - source / note: honest data-source envelope. `note` carries the bound in words
          AND the cache-age stamp, so a non-None `note` is NOT by itself a truncation
          signal - that is what `truncated` is for.
    """
    service = _get_service()
    return service.get_config_rules()


def _safe(text):
    """Mask one free-text field on the way out. `None` stays `None`.

    `mask_arn_in_text` FIRST, then `mask_account_id`. The order is load-bearing and the
    reverse is a latent bug: `mask_account_id` would replace the 12-digit run INSIDE an
    ARN, leaving a half-masked ARN that the ARN pattern no longer matches, so the rest
    of the ARN would then survive into the response.
    """
    if not text:
        # `not text` rather than `is None`: an empty string needs no masking and
        # returning it unchanged keeps `None` distinguishable from `""`, which on this
        # response is the difference between "no note" and "a note that said nothing".
        return text
    return mask_account_id(mask_arn_in_text(text))


def _mask_efficacy_egress(resp: GuardrailEfficacyResponse) -> GuardrailEfficacyResponse:
    """Second line of defence on the free-text fields, applied on the way OUT.

    THIS IS A BACKSTOP, NOT THE MECHANISM, and it is worth saying which because the
    difference decides what a reviewer should look for. The service composes its notes
    from AWS ERROR CODES only - `_error_code` returns `response["Error"]["Code"]` or the
    exception class name, never the message, because a ClientError message quotes the
    caller's own role ARN - and it never reads a guardrail ARN into the response at all
    (the probe stores the guardrail ID, which is not account-scoped; `summary["arn"]` is
    deliberately dropped). So there is no known ARN path here today.

    It exists because `note` is the field most likely to acquire a new unmasked AWS
    string later: it is prose, it is composed from several sources, and the obvious way
    to make a failure more debuggable is to put the exception in it. The guardrail
    should be in place BEFORE that edit, not after it.

    `model_copy` rather than assignment, per the contract in `core/ttl_cache.get_or_load`:
    `get_efficacy()` is uncached today, so mutation would in fact be safe - but a TTL
    being added later would turn in-place masking into "edit the cached object and
    re-mask it on every hit for the whole window", and the fix for that is to not write
    it this way in the first place. Nested models are REBUILT rather than mutated,
    because `model_copy` is shallow and the lists would otherwise still be the service's.
    """
    return resp.model_copy(update={
        "note": _safe(resp.note),
        "source": _safe(resp.source),
        "mechanism": (
            resp.mechanism.model_copy(update={"note": _safe(resp.mechanism.note)})
            if resp.mechanism is not None
            else None
        ),
        "run": (
            resp.run.model_copy(update={
                "note": _safe(resp.run.note),
                "truncation_reason": _safe(resp.run.truncation_reason),
                "guardrails": [
                    row.model_copy(update={"note": _safe(row.note)})
                    for row in resp.run.guardrails
                ],
            })
            if resp.run is not None
            else None
        ),
    })


def _get_efficacy_service() -> GovernGuardrailEfficacyService:
    def _build() -> GovernGuardrailEfficacyService:
        # No arguments: the service resolves the GOVERNED region (tier 2) for the
        # guardrails and the CONTROL-PLANE region (tier 1) for its own table itself.
        # Passing settings.AWS_REGION here would point the guardrail reads at AVA's own
        # region, which does not raise - AWS answers with that region's (empty)
        # inventory, and the surface renders as "no guardrails to test".
        return GovernGuardrailEfficacyService()

    return aws_clients.process_cached("govern_controls:get_efficacy_service", _build)


# SYNC ON PURPOSE - do NOT make this `async def`.
#
# Same reasoning as the two handlers above: the service method is synchronous boto3
# (one small DynamoDB query) and awaits nothing, and an `async def` doing a blocking
# call runs ON the single event loop. The measured cost of getting this wrong in this
# process is on record - 52.7s on POST /evaluate while a concurrent GET /ping went from
# ~15ms to 13.2s and then timed out.
@router.get("/guardrail-efficacy", response_model=GuardrailEfficacyResponse)
def get_guardrail_efficacy(_=Depends(require_role(Role.VIEWER))):
    """Whether the account's Bedrock guardrails actually FIRE — from a stored probe run.

    Every other guardrail surface in this module answers a configuration question.
    `/govern/controls/evaluate?source=bedrock-guardrails` reports that guardrails
    exist; `/govern/guardrails/list` reports what they are configured to do;
    `/govern/guardrails/telemetry` reports CloudWatch intervention events, which are 0
    both for a perfect guardrail nobody tested and for a guardrail with no policy. None
    of them can say a guardrail WORKS.

    This one can, because `bedrock-runtime:ApplyGuardrail` runs the real policy over a
    known string and returns the assessment. Three things about HOW, all of which the
    response states rather than assumes:

    READ-ONLY, AND SERVED FROM STORAGE. This handler makes NO guardrail call. The suite
    is billable and an intervening call emits a guardrail CloudWatch event that
    `/govern/guardrails/telemetry` then reports as fleet activity — so running it on a
    read path would spend money per refresh AND have AVA manufacture the telemetry it
    publishes. A scheduled job (off by default) runs it and stores the outcome; this
    route serves that outcome with an `age_seconds`, and `live` goes False once the run
    is older than `staleness_horizon_seconds`. A real result from last week is not a
    statement about now.

    THE CORPUS IS PART OF THE MEASUREMENT. `assessments` depends entirely on the probe
    text, so `run.corpus_version` (a content hash over the hard-coded corpus in
    `core/guardrail_probe_corpus.py`) is published with every verdict, and
    `corpus_matches_current` goes False when the corpus has been edited since. No code
    path can send anything but that corpus — the only billable call site takes a frozen
    `ProbeSpec` and re-validates the built payload against the corpus before sending.

    `action: NONE` IS NOT A PASS. For a filter whose effective action is NONE,
    ApplyGuardrail returns `action: NONE` whether or not the text violated the policy,
    so blocking is UNMEASURABLE for it — reported as `unmeasurable_none_action` and
    excluded from both the numerator and the denominator. Measured on this estate that
    is not an edge case: all 7 guardrails omit the optional per-filter action on their
    topic, content and word policies, and their contextual-grounding filters either omit
    it (6 of 7) or set NONE explicitly (1 of 7).

    TWO MEASUREMENTS OF DIFFERENT POPULATIONS, NEVER MERGED. `run` is the FLEET suite:
    the account's own guardrails, which AVA created none of. `mechanism` is a separate
    measurement of whether Bedrock's enforcement MECHANISM works at all, taken against a
    DISPOSABLE guardrail that `backend/scripts/guardrail_mechanism_probe.py` creates,
    configures through three postures, probes and deletes.

    Both have the same shape — "N of M probes fired" — and only one is a statement about
    this account, which is exactly why they are separate fields over separate DynamoDB
    partitions. A mechanism run scores ~100% by construction (AVA configured the
    guardrail to match its own probe text), so serving one as the fleet verdict would be
    a real measurement under the wrong label. `mechanism` contributes NOTHING to `live`,
    `probes_measured` or `pass_rate`.

    WHAT THE MECHANISM PROBE MEASURED, 2026-10-24, governed region, guardrail deleted:
      * blocking_enforced — a BLOCK-configured PII filter returned GUARDRAIL_INTERVENED
        with per-filter `action: BLOCKED`.
      * log_only_reported_without_blocking — the SAME text against the SAME filter with
        `inputAction: NONE` returned top-level `NONE` with `detected: true`. That is the
        case configuration cannot produce: "matched and chose not to block" versus
        "never matched" are identical on the top-level `action`, and only an
        `outputScope=FULL` assessment separates them.
      * benign_passed_through — benign text was not intervened against. Without this
        control a guardrail that blocks everything scores perfectly.
      * pattern_filter_fired — a custom regex fired in its OWN `regexes` assessment
        list, not via a sibling PII entity in the same policy block.
      * configuration_read_proven_wrong — AND THIS IS THE ONE WORTH READING TWICE. A PII
        entity carrying only the legacy `action: NONE`, with `inputAction` absent, read
        back as NONE from GetGuardrail and then BLOCKED, with
        `actionReason: "Guardrail blocked."`. So an absent `inputAction` means BLOCK and
        overrides a legacy `action: NONE`: a configuration read is wrong in BOTH
        directions (an omitted action also defaults to blocking), which is the whole
        argument for measuring rather than inferring. The classifier therefore lets the
        OBSERVATION decide and publishes the disagreement rather than re-guessing config.

    Returns:
        GuardrailEfficacyResponse with:
        - run: the stored FLEET run, or None when nothing has been measured. None is NOT
          a pass rate of 0.
        - census: three buckets holding `measured + unmeasured == total` — asserted in
          code, not merely documented — plus `by_dimension` so a headline rate cannot
          hide that one dimension carried it. `pass_rate` is null — never 0.0 — when
          `blocking_measured` is 0, and `blocking_measured` rather than `measured` is
          its denominator because a benign control probe can never be in the numerator.
          `unmeasurable_none_action` splits into `_detected` and `_not_detected`: both
          stay out of the pass rate, but only the first means "the filter is working and
          is deliberately log-only".
        - mechanism: the four-case verdict above, each case `true` / `false` / `null`,
          where null is UNMEASURED and must never render as a failure.
          `cases_measured` / `cases_total` make a partial result a FLOOR, and `claim`
          states in the payload what the verdict does and does not license.
        - fleet_untested_dimensions: dimensions the FLEET suite does not attempt, and
          why. Published because an untested dimension is otherwise invisible —
          `by_dimension` lists only what ran. The pattern filter is here: deciding
          whether a fixed string matches an ARBITRARY customer regex means EXECUTING
          that regex, and a catastrophically-backtracking one would hang this process,
          so AVA declines to run customer patterns and declines to claim anything about
          them.
        - cost: the METERED cost from AWS's own `usage` block, per policy type, plus
          `billable_calls`. Not an estimate from character counts.
        - telemetry_events_emitted: guardrail CloudWatch events this run caused, so they
          can be subtracted from `/govern/guardrails/telemetry` rather than silently
          inflating it.
        - age_seconds / stale / staleness_horizon_seconds: the window the measurement
          belongs to.
        - persisted / store: whether the stored run survives a restart.
        - coverage_claim: a constant reminder that this is NOT coverage. Guardrail
          ATTACHMENT to agents is measured in govern_fleet_service, and on this estate
          it is 0 of 7 readable agents with 31 of 38 unreadable. A guardrail that fires
          perfectly while protecting nothing is still a gap.
        - live / source / note: the honest envelope. `live` is a FLOOR — it requires a
          stored run that is not stale AND measured at least one probe — so a consumer
          must render `probes_measured` / `probes_attempted` next to any badge from it.
    """
    return _mask_efficacy_egress(_get_efficacy_service().get_efficacy())
