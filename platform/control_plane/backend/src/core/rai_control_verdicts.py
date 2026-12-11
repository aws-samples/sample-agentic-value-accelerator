"""AWS RAI Lens control verdicts, derived once from the measured RAI posture.

WHY THIS IS SHARED RATHER THAN A METHOD ON ONE SERVICE
------------------------------------------------------
The same reason `core/guardrail_coverage.py`, `core/hkma_art_verdicts.py` and
`core/rai_dimension_verdicts.py` exist, and the same two callers:

  * `govern_controls_service.evaluate_controls` - the read path behind
    `POST /govern/controls/evaluate`. The frontend checklist reads `autoDetectSource`
    out of `mockData.ts`, POSTs it, and RENDERS the verdict. Nothing persists.
  * `govern_compliance_service.run_auto_detection` - which PERSISTS its verdict as an
    attestation, feeds `assessed_count` on `GET /govern/compliance/posture`, and is read
    back later as evidence of record.

`aws-rai-lens` carried 35 controls and measured none of them: the posture endpoint
reported `pass_count: 0, assessed_count: 0, not_started_count: 35, coverage_pct: 0.0`
(verified live 2026-10-23, before this change). An earlier change the same day deleted 31
hardcoded `pass` literals from that framework's checklist, which stopped the frontend
asserting "31 of 35 passing" over a stored zero - correct, and it left nothing measuring
it at all.

`services/govern_rai_posture_service` now measures all eight AWS Responsible-AI dimensions
live at `GET /govern/guardrails/rai-posture`, and the per-signal numbers it publishes are
what can evidence some of those 35 controls. This module is the join, written ONCE so the
two paths above cannot disagree about one control on one screen - the contradiction
`hkma_art_verdicts` was written to close after a checklist nominating one source and a
scanner writing another rendered a green PASS beside a stored FAIL.

WHERE THE CONTROL IDS CAME FROM, AND A CORRECTION
-------------------------------------------------
The posture service's commit message states "the ids are listed in the service". They are
NOT: `grep -n "RAI-" services/govern_rai_posture_service.py` matches nothing, and neither
does any other backend file (checked 2026-10-23 across the whole repo - the only two files
carrying `RAI-*` ids are `frontend/src/components/govern/mockData.ts` and the generated
`src/data/compliance_catalog.json`). So the mapping below was derived here from each
control's own LABEL in the catalog against the signals the service actually publishes, and
every id is asserted against the catalog by
`tests/test_govern_rai_control_join.py::test_every_claim_names_a_real_catalog_control`.

Two consequences of that derivation are stated here because they are findings, not
preferences:

  * `aws-rai-lens` has SEVEN pillars and NO SAFETY PILLAR. The strongest measurements on
    the posture surface - per-agent guardrail attachment (0 of 7 readable agents) and
    account-level enforced guardrail configurations (0) - therefore have no Safety control
    to land on. Attachment is used for `RAI-ROB-2` because that control's own satisfying
    artifact in the catalog is "a guardrail content policy on the input path"; the
    account-level enforcement count rides along as CONTEXT on the same row. Neither is
    forced onto a Governance or Privacy control to find it a home.
  * Two of the controls an earlier note nominated are NOT wired, and both for the same
    reason: the only posture signal that speaks to them is a CONTEXT signal, and a context
    signal may never decide a verdict (see below). `RAI-ROB-1` ("Adversarial testing
    conducted") has only `bedrock-eval-safety-metrics`, whose denominator is "models the
    customer chose to evaluate"; `RAI-TRANS-5` ("Version history and changelog
    maintained") has nothing at all - no read on this surface returns a model version
    history. Writing a row for either would be the substitution HKMA-T-9 was deleted
    rather than re-pointed to avoid: removing a wrong probe is the improvement, and a
    different existence check is not.

THE RULE INHERITED FROM `rai_dimension_verdicts`, ENFORCED STRUCTURALLY
----------------------------------------------------------------------
A signal may decide a control's verdict only when it is a GRADING signal: its denominator
is a population AVA independently enumerated AND a high numerator means the estate is
actually protected rather than merely configured. That rule is `rai_dimension_verdicts`'s
and it is not re-stated as a convention here - `rai_control_verdict` reads the `grading`
flag off the signal and REFUSES (logger.error, non-passing verdict) if a claim ever points
at a context signal. Without it, `bedrock-eval-safety-metrics` at 23 of 23 would read as
"every model is tested for harmful output" on an estate where nothing filters anything.

Context signals are still published, with their real numbers, in the evidence: 7 of 7
guardrails configuring six harmful-content filters is true and useful beside "0 of 7
agents have one attached". It simply cannot be the verdict.

NO ARM HERE CAN RETURN A PASS, AND THAT IS A CONCLUSION
-------------------------------------------------------
Every one of the twelve controls below has at least one limb that no AWS read returns, and
each limb is named in `gap_note` rather than left implicit. The clearest case is
`RAI-CTRL-4`: `agent-killswitch-armable` measures 1 of 1 on this deployment, and a naive
join would have written the framework's only PASS from it. What the probe measures is that
`iam:PutRolePolicy` SIMULATES allowed against one agent execution-role family - not that
the switch has been armed, not that a drill was recorded, and not that the other role
families are covered. `_never_pass` downgrades it at the bottom of the ladder, so a future
edit that loosens an arm is logged at error rather than published as the one green row on a
responsible-AI framework.

AN UNMEASURED INPUT IS EXCLUDED, NEVER DEFAULTED
------------------------------------------------
`derive_rai_signals` returns `(None, reason)` when the posture response is not live, never
a zeroed signal map: "0 of 7 agents protected" and "nobody could read the fleet" support
opposite conclusions. A signal whose own read did not answer lands on the not-measured arm
at confidence 0.3, which is non-passing by construction, and the PERSISTED path declines to
write that arm at all (see its emit site) - the same split `hkma_art_verdicts`' callers
already use, where the evaluate path has to answer something and the scanner does not.

Duck-typed on `RaiPostureResponse` rather than importing `models/*`, so this module stays
importable from anywhere - the same constraint `guardrail_coverage` documents.
"""
from __future__ import annotations

import logging
from typing import Dict, NamedTuple, Optional, Sequence, Tuple

from core import region_config
# The three outcome tokens, re-exported rather than re-declared. Deliberately the SAME
# strings every other ladder in this codebase lands in, so both callers can keep using the
# outcome -> status maps they already own (`_ATTESTATION_STATUS_BY_OUTCOME`,
# `_EVALUATION_STATUS_BY_OUTCOME`) and neither needs a second one.
from core.guardrail_coverage import (
    COVERAGE_OUTCOME_FAIL,
    COVERAGE_OUTCOME_PARTIAL,
    COVERAGE_OUTCOME_PASS,
)
# The coverage BANDS, imported rather than re-chosen. `rai_dimension_verdicts` owns the
# strong/partial/gap thresholds that `/govern/safety` renders, and a control evidence
# string describing the same share with a different word would be a second opinion about
# one number.
from core.rai_dimension_verdicts import band_for
from core.security_utils import mask_account_id, mask_arn_in_text

logger = logging.getLogger(__name__)

OUTCOME_PASS = COVERAGE_OUTCOME_PASS
OUTCOME_FAIL = COVERAGE_OUTCOME_FAIL
OUTCOME_PARTIAL = COVERAGE_OUTCOME_PARTIAL

#: The framework these claims belong to. One constant so neither caller can mistype it into
#: an attestation row nothing can render - see the CONTROL ID CONTRACT in
#: services/govern_compliance_service.py.
RAI_FRAMEWORK_ID = "aws-rai-lens"

#: The `autoDetectSource` string both paths dispatch on. The checklist in mockData.ts
#: declares exactly this value on exactly the controls below; `POST /govern/controls/evaluate`
#: maps it to `_evaluate_rai_posture`. A declared source with no evaluator falls through to
#: `EvaluationStatus.UNKNOWN`, and an evaluator with no declaration is unreachable from the
#: UI - so the two have to be changed together.
RAI_AUTODETECT_SOURCE = "rai-posture"


def _safe(text) -> str:
    """Masked form of anything that becomes evidence.

    Every string this module produces is returned by `POST /govern/controls/evaluate` AND
    persisted onto an attestation row by the auto-detect path. The posture service masks
    its own `detail` and `unmeasured_reason` on the way out, and this is applied again
    because the helpers are idempotent and the one thing that must not vary by call site is
    whether masking happened. Order matters: whole ARNs first, then any bare 12-digit
    account id left behind.
    """
    return mask_account_id(mask_arn_in_text("" if text is None else str(text))) or ""


def rai_posture_region(fallback: str) -> str:
    """The region BOTH paths must read, resolved the way the published surface resolves it.

    `GET /govern/guardrails/rai-posture` reads `get_governed_regions()[0]`, falling back to
    `settings.GOVERN_AWS_REGION`. The posture service TTL-caches on
    `govern:rai-posture:{region}`, so a caller that resolves the region differently gets a
    SECOND measurement of a DIFFERENT region rather than the cached one the pre-warmer
    already paid for - and the failure is silent, because Bedrock and SageMaker answer the
    wrong region with that region's (usually empty) inventory instead of an error.

    The two values are identical on this deployment (both `us-east-1`, verified in-container
    2026-10-23) and they are not the same setting, so this resolves rather than assumes.
    A failure to read the region config is not worth failing a scan over: the caller's own
    governed region is the documented fallback the route uses too.
    """
    try:
        regions = region_config.get_governed_regions()
    except Exception as e:  # noqa: BLE001 - a region-config read must not sink a scan
        logger.info("Governed-region lookup failed (%s); using %s", _safe(e), fallback)
        return fallback
    return regions[0] if regions else fallback


class RaiSignalView(NamedTuple):
    """One posture signal, read off the response and nothing more.

    A flat copy rather than the response object so the ladder cannot reach anything else on
    it. `numerator`/`denominator` stay `None` when the read did not answer - they are NOT
    zeroed, for the reason stated at the top of this module.
    """

    id: str
    label: str
    api: str
    grading: bool
    measured: bool
    numerator: Optional[int]
    denominator: Optional[int]
    share_pct: Optional[float]
    #: Resources excluded from BOTH sides. 0 is MEASURED ("nothing was excluded");
    #: None means the exclusion count is itself unknown because the walk never learned
    #: how many resources existed. `or 0` here collapsed the two.
    unmeasured_count: Optional[int]
    detail: str
    unmeasured_reason: Optional[str]


def derive_rai_signals(resp) -> Tuple[Optional[Dict[str, RaiSignalView]], Optional[str]]:
    """Index every signal on a `RaiPostureResponse` by id.

    Returns `(views, None)` when the posture answered live, `(None, reason)` when it did
    not. A reason rather than an empty map, because an empty map and a map full of measured
    zeros are opposite findings and only the second is a fact about the account.

    FIRST OCCURRENCE WINS, and the duplication is by design upstream:
    `agent-guardrail-attachment` is one signal shared by four dimensions (the same
    `RaiSignal` instance appears in each), so the copies are identical by construction. The
    one renamed copy, `bedrock-account-enforced-guardrails-privacy`, carries a different id
    precisely so it cannot collide with the grading original. A later copy that DISAGREED
    with the first would be an upstream defect, so it is logged rather than silently
    preferred either way.
    """
    if not getattr(resp, "live", False):
        return None, _safe(
            getattr(resp, "note", None)
            or getattr(resp, "source", None)
            or "the RAI posture read returned no live data"
        )

    views: Dict[str, RaiSignalView] = {}
    for dim in getattr(resp, "dimensions", None) or []:
        for s in getattr(dim, "signals", None) or []:
            view = RaiSignalView(
                id=s.id,
                label=s.label,
                api=s.api,
                grading=bool(s.grading),
                measured=bool(s.measured),
                numerator=s.numerator,
                denominator=s.denominator,
                share_pct=s.share_pct,
                # Passed through, not `or 0`: the posture now distinguishes a measured
                # "0 excluded" from an unknown exclusion count, and re-zeroing it here
                # would discard that at the control-evidence boundary.
                unmeasured_count=s.unmeasured_count,
                detail=_safe(s.detail),
                unmeasured_reason=_safe(s.unmeasured_reason) or None,
            )
            existing = views.get(view.id)
            if existing is None:
                views[view.id] = view
            elif existing != view:
                logger.warning(
                    "RAI posture published two different versions of signal %r; keeping the "
                    "first (%s/%s vs %s/%s)",
                    view.id, existing.numerator, existing.denominator,
                    view.numerator, view.denominator,
                )
    return views, None


class RaiControlClaim(NamedTuple):
    """What one posture measurement supports for one RAI Lens control.

    `signal_id` is the ONE grading signal whose share decides the verdict. One, not several:
    averaging two signals into a control verdict invents a weighting nobody can audit, which
    is the formula `rai_dimension_verdicts` removed from the dimension score and is not
    worth reintroducing one layer down. Additional measurements ride along in
    `context_signal_ids`, published with their real numbers and unable to move the verdict.

    `dispositive` answers one question and only one: does a MEASURED ZERO on this signal
    establish that the control is not satisfied?

      * True for a claim about a mechanism operating on resources AVA ENUMERATED - "0 of 1
        SageMaker endpoints has ever run bias monitoring, and 0 bias job definitions exist"
        is an observed absence over the population the control is about, so the honest
        verdict is FAIL. Same reasoning as `audit_records_verdict`'s
        logging-absent arm.
      * False for a claim that can legitimately be satisfied OUTSIDE AWS - documentation,
        a policy, an organisational responsibility matrix. An absence in AWS is then not an
        absence of the artifact, so the strongest honest verdict is a non-passing PARTIAL
        with the measured zero stated. Same reasoning as `macie_verdict`'s
        discovery-not-running arm, which is a statement about visibility rather than data.

    `confidence_cap` is confidence in the CONTROL claim, which for a conjunctive control is
    necessarily smaller than confidence in the measurement behind one of its limbs - the
    distinction `_HKMA_LAYERED_EVIDENCE_CAP` makes in govern_compliance_service, applied
    per control here because these twelve are not equally close to their measurement.
    """

    control_id: str
    signal_id: str
    context_signal_ids: Tuple[str, ...]
    #: What the measurement establishes, stated as the control's own question.
    claim: str
    dispositive: bool
    #: The limb(s) no AWS read returns. Stated identically wherever this verdict is
    #: published, which is why it lives here and not in either caller.
    gap_note: str
    confidence_cap: float


# ── The twelve claims ───────────────────────────────────────────────────────────
#
# Derived from each control's LABEL in the catalog (see the correction at the top of this
# module) against the signals `govern_rai_posture_service` publishes. Every live number
# quoted in a comment below was measured against the reference account on 2026-10-23
# through `GET /govern/guardrails/rai-posture` - region us-east-1, score 17.6% over 8 of 8
# measured dimensions, 9 of 9 sources live.
#
# Twenty-three of the 35 controls are deliberately absent. Five Governance controls, four
# Fairness, three Explainability, four Privacy & Security, three Robustness, two
# Transparency and four Controllability are board strategy, policy alignment, protected-
# attribute documentation, inclusive design, differential-privacy evaluation, retraining
# triggers, human oversight, escalation paths and tested rollback runbooks: process,
# documentation and contractual facts that no AWS read returns. Inventing a proxy for those
# is the same error in a new place.

_SAGEMAKER_SCOPE_NOTE = (
    " SCOPE LIMIT, and it is load-bearing: the denominator is SageMaker endpoints. The "
    "governed agent fleet (38 agents across classic Bedrock agents and AgentCore runtimes) "
    "cannot enter this ratio at all, because AWS publishes no bias or explainability "
    "monitoring artifact for either resource type. So full coverage here would evidence "
    "this control for the SageMaker estate and leave the agent estate unmeasured, and this "
    "control can therefore never be passed from here."
)

RAI_CONTROL_CLAIMS: Tuple[RaiControlClaim, ...] = (
    # ── Fairness ────────────────────────────────────────────────────────────────
    #
    # EXECUTIONS, NOT DEFINITIONS. `ListModelBiasJobDefinitions` returning rows means bias
    # monitoring is CONFIGURED; only `ListMonitoringExecutions(ModelBias)` means it RAN. The
    # posture service separates the two structurally (the definition signal is constructed
    # with grading=False), so a definition can never evidence a control here. Live: 0 of 1
    # endpoints covered by a bias monitoring execution, and 0 bias job definitions exist.
    RaiControlClaim(
        control_id="RAI-FAIR-1",
        signal_id="sagemaker-bias-monitoring",
        context_signal_ids=(
            "sagemaker-bias-job-definitions",
            "bedrock-eval-fairness-metrics",
        ),
        claim=(
            "whether a bias-detection mechanism has actually RUN over the SageMaker "
            "endpoints AVA enumerated, measured as monitoring executions rather than job "
            "definitions"
        ),
        dispositive=True,
        gap_note=_SAGEMAKER_SCOPE_NOTE,
        confidence_cap=0.7,
    ),
    # "Fairness metrics DEFINED and MONITORED" - two limbs, and the monitoring limb is the
    # one with a grading signal. The defined limb is reported from the job-definition count
    # as context, which is the configured/measured distinction this surface is built around.
    RaiControlClaim(
        control_id="RAI-FAIR-3",
        signal_id="sagemaker-bias-monitoring",
        context_signal_ids=(
            "sagemaker-bias-job-definitions",
            "bedrock-eval-fairness-metrics",
        ),
        claim=(
            "whether defined fairness metrics are being MONITORED, measured as bias "
            "monitoring executions over the SageMaker endpoints AVA enumerated"
        ),
        dispositive=True,
        gap_note=(
            " THE DEFINITION LIMB IS ONLY PARTLY EVIDENCED. A bias job definition states "
            "which facet and which metrics a monitor computes, and the count of those "
            "definitions is reported above as context - but no read here opens one, so "
            "WHICH fairness metrics were defined, and whether they are the ones this "
            "institution committed to, is not established."
            + _SAGEMAKER_SCOPE_NOTE
        ),
        confidence_cap=0.6,
    ),
    # ── Explainability ──────────────────────────────────────────────────────────
    #
    # Live: 0 of 1 endpoints covered by a ModelExplainability monitoring execution, 0
    # explainability job definitions, and 0 of the 18 distinct Builtin.* metric names
    # requested across 30 completed Bedrock evaluation jobs measure explainability - AWS
    # publishes no builtin evaluator for it, which the posture service asserts as an empty
    # set rather than implying by omission.
    RaiControlClaim(
        control_id="RAI-EXP-1",
        signal_id="sagemaker-explainability-monitoring",
        context_signal_ids=(
            "sagemaker-explainability-job-definitions",
            "bedrock-eval-explainability-metrics",
        ),
        claim=(
            "whether an interpretability method has actually RUN over the SageMaker "
            "endpoints AVA enumerated, measured as ModelExplainability monitoring "
            "executions rather than job definitions"
        ),
        dispositive=True,
        gap_note=_SAGEMAKER_SCOPE_NOTE,
        confidence_cap=0.7,
    ),
    # NOT DISPOSITIVE, and the difference from RAI-EXP-1 is the whole reason the flag
    # exists. EXP-1's claim is that a method is IMPLEMENTED, which a monitoring execution
    # measures directly. EXP-2's claim is that feature importance is DOCUMENTED, and a
    # document can live in a wiki AVA cannot see. What the measurement does establish is
    # that neither AWS artifact that would carry it exists: no explainability execution has
    # produced a feature-attribution report, and `ListModelCards` answers with zero rows.
    RaiControlClaim(
        control_id="RAI-EXP-2",
        signal_id="sagemaker-explainability-monitoring",
        context_signal_ids=("sagemaker-model-cards", "model-card-approval-state"),
        claim=(
            "whether either AWS artifact that would carry feature importance exists - a "
            "ModelExplainability monitoring execution's attribution report, or a model card"
        ),
        dispositive=False,
        gap_note=(
            " WHAT THIS CANNOT SEE. No read here opens a model card or an attribution "
            "report, so the CONTENT of either is unknown even where one exists, and "
            "feature-importance documentation held outside AWS is invisible to this probe. "
            "An absence in AWS is therefore not an absence of the document, which is why "
            "this is recorded as unevidenced rather than as a measured failure, and why "
            "this control can never be passed from here."
            + _SAGEMAKER_SCOPE_NOTE
        ),
        confidence_cap=0.5,
    ),
    # ── Privacy & Security ──────────────────────────────────────────────────────
    #
    # Live: Bedrock invocation logging captures model text and delivers it to 2
    # destinations; 1 has a redaction mechanism and 1 does not (S3 has no
    # data-protection-policy equivalent). 7 of 7 readable guardrails define a
    # sensitive-information policy, which is configuration depth and rides as context.
    RaiControlClaim(
        control_id="RAI-PRIV-1",
        signal_id="logged-content-redaction",
        context_signal_ids=("guardrail-pii-policy",),
        claim=(
            "whether the model text this estate captures is minimised on the log path, "
            "measured as the share of Bedrock invocation-log destinations carrying a "
            "redaction mechanism"
        ),
        dispositive=False,
        gap_note=(
            " WHAT THIS CANNOT SEE. Data minimisation is broader than log redaction: the "
            "data inventory, the purpose limitation on each collected field, and "
            "minimisation inside the application's own prompts and retrieval corpora are "
            "not read here. A zero on this signal would mean captured model text is stored "
            "unmasked, not that no minimisation exists anywhere, so this control can never "
            "be passed from here."
        ),
        confidence_cap=0.5,
    ),
    # ── Robustness ──────────────────────────────────────────────────────────────
    #
    # THE ATTACHMENT MEASUREMENT, which is the strongest signal on the posture surface and
    # has no Safety pillar to land on. This control's own satisfying artifact in the
    # catalog is "a guardrail content policy on the input path", so attachment is the
    # measurement its own author nominated. Live: 0 of 7 fleet agents with readable
    # configuration have ANY guardrail attached, 31 of 38 expose no readable guardrail
    # field at all (AgentCore's control-plane API publishes no guardrail member), and there
    # are 0 account-level enforced guardrail configurations.
    RaiControlClaim(
        control_id="RAI-ROB-2",
        signal_id="agent-guardrail-attachment",
        context_signal_ids=(
            "guardrail-harmful-content-filters",
            "bedrock-account-enforced-guardrails",
        ),
        claim=(
            "whether an input-filtering mechanism is BOUND to the governed fleet, measured "
            "as per-agent guardrail attachment over the agents whose configuration AVA "
            "could read"
        ),
        dispositive=True,
        gap_note=(
            " WHAT ATTACHMENT DOES NOT ESTABLISH. A guardrail's content policy applies to "
            "both the input and the output path, so attachment evidences that a filter is "
            "bound rather than that inputs specifically are validated - and it says nothing "
            "about validation of the other inputs an agent consumes (tool results, "
            "retrieved documents, inter-agent messages). A guardrail passed per request at "
            "invocation time leaves no trace on the agent resource and is invisible here. "
            "This control can therefore never be passed from attachment alone."
        ),
        confidence_cap=0.7,
    ),
    # NOT DISPOSITIVE, because the signal is a PROPER SUBSET of the claim. SageMaker Model
    # Monitor has four monitor types; `ModelBias` (bias drift) and `ModelExplainability`
    # (feature-attribution drift) are the two this surface reads, and `DataQuality` and
    # `ModelQuality` - the two most people mean by "model drift" - are read by nothing here.
    # A zero on bias drift is a real finding and is not evidence that no drift monitoring
    # exists.
    RaiControlClaim(
        control_id="RAI-ROB-3",
        signal_id="sagemaker-bias-monitoring",
        context_signal_ids=(
            "sagemaker-explainability-monitoring",
            "sagemaker-bias-job-definitions",
        ),
        claim=(
            "whether bias-drift monitoring has RUN over the SageMaker endpoints AVA "
            "enumerated - one of the four SageMaker Model Monitor types"
        ),
        dispositive=False,
        gap_note=(
            " TWO OF FOUR MONITOR TYPES ARE NOT READ. This probe measures ModelBias and "
            "ModelExplainability monitoring executions. The DataQuality and ModelQuality "
            "monitors, which are what a drift claim usually rests on, are read by nothing "
            "on this surface, and neither is the monitoring SCHEDULE that would show "
            "whether a monitor is active rather than merely having run once. So a zero "
            "here is a measured absence of bias-drift monitoring, not of drift monitoring, "
            "and this control can never be passed from here."
            + _SAGEMAKER_SCOPE_NOTE
        ),
        confidence_cap=0.4,
    ),
    # ── Transparency ────────────────────────────────────────────────────────────
    #
    # DISPOSITIVE because the control NAMES the artifact: "Model cards maintained for all
    # production models" is a claim about model cards, and `ListModelCards` answers it
    # directly. Live: 0 approved cards against 1 SageMaker model, and 0 cards of any status
    # in the region - a measured zero, and a real finding.
    RaiControlClaim(
        control_id="RAI-TRANS-1",
        signal_id="sagemaker-model-cards",
        context_signal_ids=("model-card-approval-state",),
        claim=(
            "whether each SageMaker model AVA enumerated has an APPROVED model card, "
            "counting only Approved cards because a Draft card is documentation in progress"
        ),
        dispositive=True,
        gap_note=(
            " TWO LIMBS ARE NOT EVIDENCED. 'All production models' includes the foundation "
            "models the governed agent fleet invokes, for which AWS exposes no model-card "
            "artifact at all - so the denominator is SageMaker models only. And no read "
            "here opens a card, so the CONTENT of an existing card is unknown. This control "
            "can therefore never be passed from here."
        ),
        confidence_cap=0.75,
    ),
    # The audit-trail claim, taken off the non-repudiation posture rather than off
    # "CloudTrail exists" - the same re-pointing `hkma_art_verdicts` documents for
    # HKMA-R-4.4, which covers the same estate fact under its own framework's ladder. Live:
    # 7 of 18 non-repudiation controls met (3 indeterminate and excluded from BOTH sides),
    # and NR-06 Object Lock is NOT met.
    RaiControlClaim(
        control_id="RAI-TRANS-4",
        signal_id="non-repudiation-controls",
        context_signal_ids=("audit-object-lock",),
        claim=(
            "whether the configuration that makes an A.I. decision auditable is in place, "
            "measured over the non-repudiation control set AVA enumerated"
        ),
        dispositive=True,
        gap_note=(
            " CONFIGURATION, NOT A TRACED DECISION. These controls measure whether records "
            "are captured and whether they can be silently altered. No read here follows "
            "one decision from its prompt, model version and retrieved context to its "
            "output, which is what an auditor means by a decision trail - so a high share "
            "would evidence the records' existence and integrity, not their sufficiency. A "
            "control the posture could not determine is excluded from both sides rather "
            "than counted as a failure. This control can never be passed from here."
        ),
        confidence_cap=0.6,
    ),
    # ── Controllability ─────────────────────────────────────────────────────────
    #
    # THE ONE MEASURED POSITIVE ON THIS JOIN, and the row a naive wiring would have turned
    # into the framework's only PASS. This backend CAN arm the agent kill switch, simulated
    # read-only with `iam:SimulatePrincipalPolicy`.
    #
    # THE SCALE CHANGED ON 2026-10-28 AND THIS COMMENT DID NOT, so it is corrected here
    # rather than only in a reply. It used to read "1 of 1 ... against one agent
    # execution-role family" and "one role family is not the 18 the fleet shares". After
    # the role-isolation work the probe discovers roughly 30 DISTINCT roles over 38
    # agents and simulates each one, and `_fleet_scalar` returns None if ANY dedicated
    # role is UNDETERMINED - so the fleet boolean is now a real coverage claim rather
    # than a single-family one. Armable is still not armed, and armed is still not
    # drilled, which is why the cap below is unchanged.
    RaiControlClaim(
        control_id="RAI-CTRL-4",
        signal_id="agent-killswitch-armable",
        context_signal_ids=(),
        claim=(
            "whether this deployment CAN arm the agent kill switch, measured by simulating "
            "the IAM action that arming requires rather than by reading a code path"
        ),
        dispositive=True,
        gap_note=(
            " ARMABLE IS NOT ARMED. The simulation establishes the capability on ONE agent "
            "execution-role family and says nothing about whether the switch has ever been "
            "armed, whether a drill was recorded (the catalog's own satisfying artifact for "
            "this control is an armable kill switch WITH a recorded drill), or whether the "
            "other execution-role families the fleet shares are covered. This control can "
            "therefore never be passed from here, and a measured 1 of 1 is reported as "
            "in-progress rather than as a pass."
        ),
        confidence_cap=0.5,
    ),
    # A kill switch is one manual override capability - the most drastic one - so the same
    # measurement is partial evidence here. NOT dispositive: an override path that is not a
    # kill switch (a human-in-the-loop approval gate, a feature flag, a disabled alias) is
    # read by nothing on this surface.
    RaiControlClaim(
        control_id="RAI-CTRL-2",
        signal_id="agent-killswitch-armable",
        context_signal_ids=("non-repudiation-controls",),
        claim=(
            "whether at least one manual override capability is demonstrably available, "
            "measured as the simulated armability of the agent kill switch"
        ),
        dispositive=False,
        gap_note=(
            " ONE OVERRIDE PATH, AND NO AUDIT RECORD FOR IT. The catalog's satisfying "
            "artifact for this control is an override path WITH its own audit record, and "
            "no read here shows that an override action is itself recorded. Override paths "
            "that are not a kill switch - an approval gate, a feature flag, a disabled "
            "alias - are not measured at all, so a zero would not establish that no "
            "override exists. This control can never be passed from here."
        ),
        confidence_cap=0.4,
    ),
    # ── Governance ──────────────────────────────────────────────────────────────
    #
    # Live: 30 of 38 governed agents resolve to an owner, so 8 are ownerless. An agent
    # nobody owns is an agent no governance decision can be documented against, which is
    # why the ownership ratio is partial evidence for "roles and responsibilities defined"
    # rather than a proxy for an org chart.
    #
    # THE USE-CASE-TAG CLAUSE THAT USED TO SIT BESIDE THAT ONE IS WITHDRAWN. This comment
    # read "...so 8 are ownerless; 30 of 38 carry a resolvable use-case tag", and the
    # second clause is no longer reproducible. RE-MEASURED 2026-11-29 in us-east-1 by
    # paginating `bedrock-agentcore-control:ListAgentRuntimes` and calling
    # `ListTagsForResource` on every runtime: 55 runtimes, 0 carrying `ava:use-case-id`,
    # and 0 tag reads denied or errored. That last zero is what makes it a MEASURED ZERO
    # rather than a gap in the read, so the count is not a floor - every agent on the
    # estate is honestly unattributed, which is a shadow-A.I. finding and not a broken
    # join. The 30-of-38 tag reading was real when taken (2026-11-24: 23 of 31 AgentCore
    # runtimes plus 7 of 7 classic Bedrock agents); the runtimes were recreated between
    # the two reads, and no cause beyond that is asserted here.
    #
    # THE OWNER CLAUSE ABOVE IS A DIFFERENT MEASUREMENT and is deliberately untouched: it
    # counts agents that DECLARE A BUSINESS OWNER, not agents carrying the use-case tag.
    # The two happened to share a numerator and a denominator, which is exactly why this
    # withdrawal is spelled out rather than applied to both numbers.
    RaiControlClaim(
        control_id="RAI-GOV-2",
        signal_id="agent-ownership",
        context_signal_ids=("use-case-inventory",),
        claim=(
            "whether accountability for each deployed A.I. system is actually assigned, "
            "measured as the share of governed agents that resolve to an owner"
        ),
        dispositive=True,
        gap_note=(
            " AN OWNER TAG IS NOT A RACI. This measures the operational binding between a "
            "deployed agent and an accountable owner. It does not read a responsibility "
            "matrix, a documented approval authority, or the roles this control's own "
            "satisfying artifact names - and it covers only the governed fleet, not "
            "third-party or embedded A.I. outside it. This control can never be passed from "
            "here."
        ),
        confidence_cap=0.45,
    ),
)

#: Claim lookup by control id. Built once; both paths dispatch through it so neither can
#: answer a control this module has no measurement for.
CLAIMS_BY_CONTROL: Dict[str, RaiControlClaim] = {
    c.control_id: c for c in RAI_CONTROL_CLAIMS
}


# ── The ladder ──────────────────────────────────────────────────────────────────

VERDICT_RAI_SIGNAL_ABSENT = "rai-signal-absent-from-posture"
VERDICT_RAI_SIGNAL_NOT_GRADING = "rai-signal-is-context-only"
VERDICT_RAI_NOT_MEASURED = "rai-signal-not-measured"
VERDICT_RAI_MEASURED_ZERO = "rai-measured-zero"
VERDICT_RAI_PARTIAL = "rai-measured-partial"
VERDICT_RAI_FULL = "rai-measured-full-but-limb-unevidenced"

# Confidence in the MEASUREMENT, before the per-control cap. The same scale
# `coverage_verdict` established and `rai_dimension_verdicts` reuses: confidence drops
# where the claim gets weaker, not where it gets unwelcome.
_CONF_MEASURED_ZERO = 0.8
_CONF_PARTIAL = 0.75
_CONF_FULL = 0.9
_CONF_NOT_MEASURED = 0.3
#: A registry or response-shape fault. Lower than not-measured on purpose: not-measured is
#: an honest answer about the estate, this is an answer about AVA being wrong.
_CONF_REFUSED = 0.2


class RaiControlVerdict(NamedTuple):
    """What one measurement supports for one control, and how much of it to believe.

    `kind` is the arm the ladder took; a caller uses it only to choose wording. `outcome`
    is one of the three shared tokens. Deliberately a local type rather than
    `hkma_art_verdicts.ControlVerdict`: the three fields coincide, and importing that one
    would make every RAI surface depend on a module whose docstring scopes it to three
    named HKMA controls. The tokens - the part that must not fork - ARE shared.
    """

    kind: str
    outcome: str
    confidence: float

    @property
    def passing(self) -> bool:
        return self.outcome == OUTCOME_PASS


def _never_pass(
    verdict: RaiControlVerdict, claim: RaiControlClaim, facts: str
) -> RaiControlVerdict:
    """Belt and braces: downgrade a PASS that no claim in this module can legitimately make.

    Unreachable through the ladder below, and it has to stay that way - every one of the
    twelve claims has a limb named in its own `gap_note` that no AWS read returns. Enforced
    rather than intended, the same shape as the guards in `coverage_verdict` and
    `hkma_art_verdicts`, so a future edit that routes a PASS into one shows up as an error
    log and a partial verdict instead of an unearned attestation of record on a
    responsible-AI framework.
    """
    if verdict.outcome != OUTCOME_PASS:
        return verdict
    logger.error(
        "Refusing to return a PASS for %s from %s: the control has at least one limb that "
        "no AWS read returns (%s); reporting it as partial instead",
        claim.control_id, claim.signal_id, facts,
    )
    return verdict._replace(outcome=OUTCOME_PARTIAL)


def rai_control_verdict(
    claim: RaiControlClaim, view: Optional[RaiSignalView]
) -> RaiControlVerdict:
    """Grade one RAI Lens control from its one grading signal, or decline to.

    The arms, in the order they are tested:

      1. The signal is ABSENT from the posture response. That is a shape change upstream (a
         renamed signal id), not a finding about the account, so it declines at 0.2 and
         logs at error - the id contract this depends on is otherwise only visible in a
         test.
      2. The signal is a CONTEXT signal. Refused, for the rule this module inherits from
         `rai_dimension_verdicts`: a denominator the customer's own activity selected
         cannot support a claim about the estate. Also logged at error, because a claim
         pointing at a context signal is a defect in the registry above and not a state the
         account can be in.
      3. The signal did not answer. EXCLUDED - not graded, not zeroed.
      4. A measured zero. FAIL when `dispositive`, otherwise a non-passing PARTIAL.
      5. A measured shortfall. PARTIAL.
      6. Full measured coverage of the signal. Reported as a non-passing PARTIAL with its
         own kind, so the evidence can say "fully covered, still not passed" - which is the
         honest reading of a conjunctive control whose measurable limb is satisfied.

    `_never_pass` is applied to that last arm and is UNREACHABLE, deliberately, the same way
    the guards in `coverage_verdict` and `hkma_art_verdicts` are. Constructing a PASS there
    and letting the guard downgrade it would make its `logger.error` fire on every healthy
    read - `agent-killswitch-armable` measures a fully-armable fleet on this deployment -
    and a guard that logs on the happy path stops meaning anything. (That signal used to be
    described here as "1 of 1"; post role-isolation it is ~30 distinct execution roles over
    38 agents, and `None` whenever any one of them is undetermined.)
    """
    cap = claim.confidence_cap

    if view is None:
        logger.error(
            "RAI claim %s names signal %r, which the posture response does not publish; "
            "reporting the control as not measured",
            claim.control_id, claim.signal_id,
        )
        return RaiControlVerdict(
            VERDICT_RAI_SIGNAL_ABSENT, OUTCOME_PARTIAL, min(_CONF_REFUSED, cap)
        )

    if not view.grading:
        logger.error(
            "RAI claim %s names signal %r, which the posture publishes as CONTEXT; a "
            "context signal's denominator is not a population AVA enumerated, so it must "
            "not decide a control verdict. Reporting the control as not measured",
            claim.control_id, claim.signal_id,
        )
        return RaiControlVerdict(
            VERDICT_RAI_SIGNAL_NOT_GRADING, OUTCOME_PARTIAL, min(_CONF_REFUSED, cap)
        )

    if not view.measured:
        return RaiControlVerdict(
            VERDICT_RAI_NOT_MEASURED, OUTCOME_PARTIAL, min(_CONF_NOT_MEASURED, cap)
        )

    share = view.share_pct if view.share_pct is not None else 0.0

    if share <= 0.0:
        return RaiControlVerdict(
            VERDICT_RAI_MEASURED_ZERO,
            OUTCOME_FAIL if claim.dispositive else OUTCOME_PARTIAL,
            min(_CONF_MEASURED_ZERO, cap),
        )
    if share < 100.0:
        return RaiControlVerdict(
            VERDICT_RAI_PARTIAL, OUTCOME_PARTIAL, min(_CONF_PARTIAL, cap)
        )
    return _never_pass(
        RaiControlVerdict(VERDICT_RAI_FULL, OUTCOME_PARTIAL, min(_CONF_FULL, cap)),
        claim,
        f"{view.id}={view.numerator}/{view.denominator}",
    )


# ── The evidence string, built once for both paths ──────────────────────────────


def rai_evidence(
    claim: RaiControlClaim,
    view: Optional[RaiSignalView],
    context_views: Sequence[Optional[RaiSignalView]],
    verdict: RaiControlVerdict,
) -> str:
    """The sentence both paths publish for one control.

    SHARED IN FULL, which is a deliberate departure from `hkma_art_verdicts`, where the
    ladder is shared and each caller writes its own prose. There the two paths publish
    different-length versions of one verdict on purpose (the auto-detect path adds a
    guardrail PII census the evaluate path omits). Here there is nothing to differ about:
    every clause is either a fact about the control's text or a number read off one
    response, and two surfaces wording those differently would be two claims about one
    account. `tests/test_govern_rai_control_join.py` asserts the two paths produce
    byte-identical strings from one posture response.

    Masked on the way out, every time: these strings are returned by
    `POST /govern/controls/evaluate` AND persisted onto an attestation row, and a signal
    `detail` can quote an AWS error that embeds the caller's own role ARN.
    """
    parts = [f"This probe measures {claim.claim}."]

    if verdict.kind == VERDICT_RAI_SIGNAL_ABSENT:
        parts.append(
            f"NOT MEASURED: the RAI posture published no signal {claim.signal_id!r}, so "
            "this control's measurement could not be located at all. That is a defect in "
            "AVA, not a finding about this account, and no verdict is inferred from it."
        )
    elif verdict.kind == VERDICT_RAI_SIGNAL_NOT_GRADING:
        parts.append(
            f"NOT MEASURED: signal {claim.signal_id!r} is published as CONTEXT, meaning its "
            "denominator is not a population AVA enumerated, so it cannot support a claim "
            "about this estate and is refused as a verdict source."
        )
    elif verdict.kind == VERDICT_RAI_NOT_MEASURED:
        parts.append(
            f"NOT MEASURED: {view.label} did not answer - "
            f"{view.unmeasured_reason or view.detail or 'no reason was published'}. This is "
            "an absence of measurement, not a measured absence, so nothing here is "
            "evidence either for or against the control."
        )
        if view.unmeasured_count is None:
            # Silence here would read as "nothing was excluded", which is the claim an
            # unanswered read cannot make. Say that the exclusion count is unknown too.
            parts.append(
                "How many resources were excluded from both the numerator and the "
                "denominator is itself unknown - the read failed before it learned how "
                "many exist, so the exclusion count is not zero either."
            )
        elif view.unmeasured_count:
            parts.append(
                f"{view.unmeasured_count} resource(s) were excluded from both the numerator "
                "and the denominator rather than counted as uncovered."
            )
    else:
        share = view.share_pct
        parts.append(
            f"MEASURED {view.numerator} of {view.denominator} "
            f"({share}%, {band_for(share or 0.0)} in the shared coverage bands) via "
            f"{view.api}: {view.detail}"
        )
        if verdict.kind == VERDICT_RAI_MEASURED_ZERO:
            parts.append(
                "This is a measured ZERO over a population that was read successfully - a "
                "real finding, not a failed read, and never a pass."
                if claim.dispositive else
                "This is a measured ZERO over a population that was read successfully. It "
                "is recorded as unevidenced rather than as a measured control failure, "
                "because this control can also be satisfied by evidence no AWS read "
                "returns."
            )
        elif verdict.kind == VERDICT_RAI_FULL:
            parts.append(
                "The signal is fully covered. The control is still NOT passed, for the "
                "reason stated below - a conjunctive control is not satisfied by the one "
                "limb that happens to be measurable."
            )

    for ctx in context_views:
        if ctx is None:
            continue
        if ctx.measured:
            parts.append(f"CONTEXT ({ctx.label}, cannot grade): {ctx.detail}")
        else:
            parts.append(
                f"CONTEXT not available ({ctx.label}): "
                f"{ctx.unmeasured_reason or 'the read did not answer'} - excluded rather "
                "than counted as zero."
            )

    return _safe(" ".join(p.strip() for p in parts if p) + claim.gap_note)


def rai_claim_details(
    claim: RaiControlClaim,
    view: Optional[RaiSignalView],
    context_views: Sequence[Optional[RaiSignalView]],
) -> Dict[str, object]:
    """The structured half of a verdict, for `ControlEvaluation.details`.

    Shared with the evidence string so a renderer and a reader of the persisted note are
    looking at the same numbers. `None` is preserved throughout: an unmeasured side of a
    ratio is published as null, never as 0.
    """
    details: Dict[str, object] = {
        "claim": claim.claim,
        "grading_signal": claim.signal_id,
        "dispositive": claim.dispositive,
        "confidence_cap": claim.confidence_cap,
        "signal_measured": bool(view.measured) if view is not None else False,
        "numerator": view.numerator if view is not None else None,
        "denominator": view.denominator if view is not None else None,
        "share_pct": view.share_pct if view is not None else None,
        "unmeasured_count": view.unmeasured_count if view is not None else None,
        "context_signals": [
            {
                "id": ctx.id,
                "measured": ctx.measured,
                "numerator": ctx.numerator,
                "denominator": ctx.denominator,
            }
            for ctx in context_views
            if ctx is not None
        ],
        "can_pass": False,
    }
    if view is not None and not view.measured:
        details["signal_unmeasured_reason"] = view.unmeasured_reason
    return details
