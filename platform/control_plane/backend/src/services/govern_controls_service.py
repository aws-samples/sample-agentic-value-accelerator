"""Govern Controls service — unified control evaluation across AWS sources.

Evaluates controls by mapping autoDetectSource to the appropriate AWS service call
and returning a structured evaluation result. Follows the govern_compliance_service
pattern: honest live/source flags, graceful fallback on errors, short TTL caching.

Supported sources:
  - cloudtrail: Check for active trails and recent events
  - cloudwatch: Check for relevant alarms/metrics
  - bedrock-guardrails: Guardrail existence in the account JOINED to the fleet's
    per-agent attachment measurement. Existence alone never passes a coverage control;
    see _evaluate_bedrock_guardrails.
  - bedrock-agents: Check agent inventory and status
  - config / config-rules: Check AWS Config rule compliance
  - sagemaker: Check SageMaker model inventory and endpoints
  - iam: Check IAM policies and roles
  - glue: Check Glue Data Catalog databases and tables
  - agent-inventory: The fleet's use-case tag census — which deployed agents are bound
    to a REGISTERED use case. Not `bedrock-agents`; see _evaluate_agent_inventory.
  - audit-posture: The 21 measured non-repudiation controls. Not `cloudtrail`; see
    _evaluate_audit_posture.
  - macie: Sensitive-data discovery over the estate's own storage. Not `glue`; see
    _evaluate_macie.
  - rai-posture: The eight-dimension AWS Responsible-AI posture, per SIGNAL. The only
    evaluator here that answers a NAMED control rather than a source; see
    _evaluate_rai_posture.

THE LAST THREE EXIST TO CLOSE A CONTRADICTION, not to add a feature.

`govern_compliance_service.run_auto_detection` re-pointed HKMA-A-3, HKMA-R-4.4 and
HKMA-R-5.1 off `bedrock-agents` / `cloudtrail` / `glue`, because those three evaluators
are EXISTENCE checks and all three controls were being passed by them on evidence that
answered a different question ("7 agents are in the registry", "a trail is active", "1
Glue database" — which was literally named `aws:cloudtrail`). That path PERSISTS its
verdict, so the stored attestation for all three is now a measured non-pass.

This path does not persist, but it RENDERS: the frontend checklist reads
`autoDetectSource` out of mockData.ts and POSTs it here. Until these three evaluators
existed, the checklist tab would still have run the old existence probe for those
controls and drawn a green verdict beside the stored FAIL, on one screen, from one
account. Renaming the three values in mockData.ts alone would have been worse — an
unrecognised source falls through to `EvaluationStatus.UNKNOWN` ("Unknown auto-detection
source: …"), which loses a real verdict and reads like a bug.

So both paths now run ONE derivation, in core/hkma_art_verdicts.py. The three evaluators
below own their aggregator call and their evidence wording; the measurement shape, the
verdict ladder and the sentences stating what each measurement cannot see are shared, for
exactly the reason core/guardrail_coverage.py is shared. NONE of the three can return a
PASS, and that is a conclusion rather than a policy — see that module's docstring.

The nine pre-existing sources are untouched. `bedrock-agents`, `cloudtrail` and `glue` are
each still nominated by other controls in other frameworks (cri-fs-ai-rmf, sr26-2,
eu-ai-act, nist-ai-rmf, owasp-llm-top10, finos-air, naic-ai — 70 checklist entries in
total), so they stay exactly as they are.

`rai-posture` IS THE ONE EVALUATOR THAT READS `control_id`, and that is the point of it.

Every other evaluator here answers a SOURCE: it runs one read and stamps one verdict onto
whichever control named it, which is why one Bedrock-agents probe could pass "model
inventory maintained", "foundation model versioning" and "kill switch available" on the
identical string "7 agents in registry". 64 off-point declarations were deleted from
mockData.ts on 2026-10-23 for exactly that reason.

`_evaluate_rai_posture` instead looks the control up in
`core.rai_control_verdicts.CLAIMS_BY_CONTROL`, which names ONE grading signal per control,
and REFUSES (`EvaluationStatus.UNKNOWN`) for a control it has no claim for rather than
answering it from whatever the source happened to return. So declaring this source on a
new control does nothing until a claim for it exists — the opposite of the failure mode
the deleted 64 had.
"""

from __future__ import annotations

import logging
import time
from datetime import datetime, timedelta, timezone
from typing import Callable, Dict, List, Optional, Tuple

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError, ParamValidationError

from core.aws_paging import DEFAULT_MAX_ITEMS, denial_note, paginate_bounded
from core.cloudtrail_paging import lookup_events_paged
# The per-agent coverage derivation and the verdict table it feeds, shared with
# govern_compliance_service.run_auto_detection - which persists its verdict as an
# attestation of record. See core/guardrail_coverage.py for why neither may own a private
# copy of this.
from core.guardrail_coverage import (
    COVERAGE_OUTCOME_FAIL,
    COVERAGE_OUTCOME_PARTIAL,
    COVERAGE_OUTCOME_PASS,
    NO_GUARDRAIL_IN_ACCOUNT,
    VERDICT_NONE_PROTECTED,
    VERDICT_NOT_MEASURED,
    VERDICT_SOME_UNPROTECTED,
    VERDICT_UNMEASURED_REMAINDER,
    GuardrailCoverage,
    coverage_verdict,
    derive_guardrail_coverage,
)
# The three re-pointed HKMA ART derivations, shared with
# govern_compliance_service.run_auto_detection — which PERSISTS its verdict as an
# attestation of record while this path only renders one. See
# core/hkma_art_verdicts.py for why neither may own a private copy.
from core.hkma_art_verdicts import (
    ACCOUNTABILITY_SCOPE_NOTE,
    AUDIT_IMMUTABILITY_CONTROLS,
    AUDIT_LIFECYCLE_NOTE,
    INVENTORY_RESTRICTION_NOTE,
    KILLSWITCH_APPLICABILITY_NOTE,
    KILLSWITCH_SCOPE_NOTE,
    MACIE_SCOPE_NOTE,
    MONITORING_INTERMEDIATE_STEP_NOTE,
    TESTING_LIMB_REQUIREMENTS,
    TESTING_SCOPE_NOTE,
    THIRD_PARTY_RISKS,
    THIRD_PARTY_SCOPE_NOTE,
    VERDICT_ACCOUNTABILITY_NOT_MEASURED,
    VERDICT_ACCOUNTABILITY_PARTIALLY_RESOLVABLE,
    VERDICT_ACCOUNTABILITY_UNRESOLVABLE,
    VERDICT_AUDIT_LOGGING_ABSENT,
    VERDICT_AUDIT_LOGGING_UNDETERMINED,
    VERDICT_AUDIT_NOT_MEASURED,
    VERDICT_AUDIT_RECORDS_MUTABLE,
    VERDICT_INVENTORY_AGENTS_OUTSIDE,
    VERDICT_INVENTORY_EMPTY_FLEET,
    VERDICT_INVENTORY_NOT_MEASURED,
    VERDICT_INVENTORY_PARTIAL_COVERAGE,
    VERDICT_KILLSWITCH_ARMABLE_AND_EXERCISED,
    VERDICT_KILLSWITCH_COVERAGE_UNPROVEN,
    VERDICT_KILLSWITCH_NOT_MEASURED,
    VERDICT_KILLSWITCH_ROLE_NOT_ARMABLE,
    VERDICT_MACIE_DISCOVERY_NOT_RUNNING,
    VERDICT_MACIE_NOT_MEASURED,
    VERDICT_MACIE_UNMASKED_DATA_FOUND,
    VERDICT_MONITORING_AGENTCORE_PRESENT,
    VERDICT_MONITORING_NOT_MEASURED,
    VERDICT_MONITORING_NO_AI_ALARM,
    VERDICT_TESTING_NONE_EVIDENCED,
    VERDICT_TESTING_NOT_MEASURED,
    VERDICT_TESTING_PARTIAL_LIMBS,
    VERDICT_THIRD_PARTY_CONCENTRATED,
    VERDICT_THIRD_PARTY_NOT_MEASURED,
    VERDICT_THIRD_PARTY_PARTIAL,
    AuditRecordsPosture,
    InventoryCensus,
    KillSwitchContainment,
    MacieDataExposure,
    MonitoringPosture,
    OwnerAccountability,
    TestingAssurance,
    ThirdPartyRisk,
    accountability_coverage_phrase,
    accountability_granularity_phrase,
    accountability_method_phrase,
    audit_control_actions_phrase,
    audit_records_verdict,
    audit_roll_up_phrase,
    derive_audit_records,
    derive_inventory_census,
    derive_killswitch_containment,
    derive_macie_exposure,
    derive_monitoring_posture,
    derive_owner_accountability,
    derive_testing_assurance,
    derive_third_party_risk,
    inventory_coverage_phrase,
    inventory_dangling_phrase,
    inventory_verdict,
    killswitch_coverage_phrase,
    killswitch_exercise_phrase,
    killswitch_verdict,
    macie_own_sink_phrase,
    macie_types_phrase,
    macie_verdict,
    monitoring_allowlist_phrase,
    monitoring_estate_phrase,
    monitoring_scope_phrase,
    monitoring_verdict,
    owner_accountability_verdict,
    testing_coverage_phrase,
    testing_measured_phrase,
    testing_verdict,
    third_party_due_diligence_phrase,
    third_party_risks_phrase,
    third_party_verdict,
)
# The AWS RAI Lens control -> signal registry, its verdict ladder and its evidence string,
# shared with govern_compliance_service.run_auto_detection — which PERSISTS the verdict this
# path only renders. See core/rai_control_verdicts.py for why neither may own a private copy,
# and for the grading-vs-context rule it enforces on behalf of core/rai_dimension_verdicts.
from core.rai_control_verdicts import (
    CLAIMS_BY_CONTROL,
    RAI_AUTODETECT_SOURCE,
    VERDICT_RAI_NOT_MEASURED,
    VERDICT_RAI_SIGNAL_ABSENT,
    VERDICT_RAI_SIGNAL_NOT_GRADING,
    RaiSignalView,
    derive_rai_signals,
    rai_claim_details,
    rai_control_verdict,
    rai_evidence,
    rai_posture_region,
)
from core import region_config
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_controls import (
    AwsConfigRule,
    AwsConfigRulesResponse,
    ControlEvaluation,
    ControlEvaluationRequest,
    EvaluateControlsResponse,
    EvaluationStatus,
    SourceStatus,
)
# Imported at module scope deliberately, and verified acyclic before doing so:
# services/govern_fleet_service.py imports only core/*, models/* and
# services.use_case_scope_resolver (which in turn imports core/* and
# services.govern_data_source_probes). Nothing in that closure imports this module -
# its only importers are api/routes/govern_controls.py and a comment in
# govern_posture_service.py. So the per-agent guardrail measurement can be joined
# directly rather than through a deferred import, which is what makes option (b) in
# _evaluate_bedrock_guardrails possible at all.
from services.govern_fleet_service import GovernFleetService
# The two measurement services the re-pointed HKMA arms join. Same acyclicity check, done
# by reading their import blocks rather than assuming the layering convention:
# govern_audit_posture_service imports only core/* , models/* and third-party, and
# govern_macie_service imports only core/* and pydantic. Neither has a `services.` import
# at all, so neither can reach back here. `audit_evidence_table_names` comes with the
# service deliberately — see _audit_posture() for why constructing it any other way is a
# measurable defect rather than a style preference.
from services.govern_audit_posture_service import (
    GovernAuditPostureService,
    audit_evidence_table_names,
)
from services.govern_macie_service import GovernMacieService
# The RAI posture behind the `rai-posture` source. Same acyclicity check, done by reading its
# import block: at module scope it imports only core/* and models/*, and all five AVA
# measurements it reuses are function-local imports inside the methods that need them, so
# nothing in its closure can reach back here.
from services.govern_rai_posture_service import GovernRaiPostureService
# The four measurement services behind the HKMA arms added on 2026-10-28. Same acyclicity
# check, done by reading each import block rather than trusting the layering convention:
# govern_identity_center_service has NO module-scope `services.` import at all (its
# whole-fleet read is a function-local import of GovernFleetService);
# govern_resilience_assurance_service imports only services.govern_assurance_reads, which
# imports no service; govern_models_service imports one function from
# govern_invocations_service; and govern_control_audit_service imports
# govern_audit_service. None of those four closures contains this module, so none can
# reach back here.
from services.govern_control_audit_service import GovernControlAuditService
from services.govern_identity_center_service import GovernIdentityCenterService
from services.govern_invocations_service import GovernInvocationsService
from services.govern_models_service import GovernModelsService
from services.govern_resilience_assurance_service import GovernResilienceAssuranceService

logger = logging.getLogger(__name__)

#: Page size for the control-action feed read behind HKMA-R-4.3 and R-4.4.
#:
#: 500 rather than the model's 200 default because both verdicts count buckets over it, and
#: a page cap makes every one of those counts a FLOOR - the feed's own `truncated` flag
#: says so and both evidence strings carry it. Chosen to sit above the 82 records the live
#: store holds with room to grow rather than to be unbounded, because this read is on a
#: request path.
_CONTROL_ACTION_FEED_LIMIT = 500

#: Window for the vendor-concentration read behind HKMA-R-5.2, in hours.
#:
#: 24, which is `GET /govern/invocations/aggregates`'s OWN default, and it is pinned to that
#: for two reasons rather than one. The TTL cache is keyed on `(region, hours)`, so a
#: different number here would open a second Logs Insights query instead of reusing the
#: entry a warm page already paid for; and the window IS the denominator of every share
#: computed from it, so two surfaces reading two windows would publish two different
#: concentration percentages for one account.
_CONCENTRATION_WINDOW_HOURS = 24

# AWS Config rules move slowly — a short TTL collapses repeat page loads.
_CONFIG_RULES_TTL = 300  # 5 min

# Wall-clock budget for EACH of the two Config walks in _fetch_config_rules. Reaching it
# is disclosed on the response, never swallowed. Measured 2026-10-22 against the governed
# region: 710 rules over 29 DescribeConfigRules pages in 3.0s, plus 0.5s for the
# compliance join — so this is ~3x headroom on today's estate, and the worst case for the
# endpoint is 2 x 10s, comfortably inside the frontend's 60s axios timeout.
_CONFIG_RULES_BUDGET_S = 10.0

# Item backstop for EACH of the two Config walks. Deliberately the same value
# `paginate_bounded` would have defaulted to, so this introduces no behaviour change - it
# exists as a named, injectable knob because the truncated branch is otherwise
# unreachable from a test without stubbing 5000 rules, and an undisclosed bound that
# nothing exercises is how this defect shipped in the first place. The governed region
# holds 710 rules (measured 2026-10-22), so the wall-clock budget above is the cap that
# actually bites; this one only engages on an estate large enough that the budget already
# would have.
_CONFIG_RULES_MAX_ITEMS = DEFAULT_MAX_ITEMS

# Order per-rule detail so problems surface first in the UI.
_COMPLIANCE_SORT_ORDER = {
    "NON_COMPLIANT": 0,
    "INSUFFICIENT_DATA": 1,
    "NOT_APPLICABLE": 2,
    "COMPLIANT": 3,
}


# The shared verdict outcome, rendered in this path's own status vocabulary. The ladder that
# chooses the outcome is in core/guardrail_coverage.py and is shared with the auto-detect
# path, which maps the same outcomes onto ControlStatus instead.
_EVALUATION_STATUS_BY_OUTCOME = {
    COVERAGE_OUTCOME_PASS: EvaluationStatus.PASS,
    COVERAGE_OUTCOME_FAIL: EvaluationStatus.FAIL,
    COVERAGE_OUTCOME_PARTIAL: EvaluationStatus.PARTIAL,
}


class GovernControlsService:
    """Service for unified control evaluation across AWS sources."""

    def __init__(
        self,
        region: str = "us-east-1",
        fleet_service: Optional[GovernFleetService] = None,
        audit_posture_service: Optional[GovernAuditPostureService] = None,
        macie_service: Optional[GovernMacieService] = None,
        rai_posture_service: Optional[GovernRaiPostureService] = None,
        resilience_service: Optional[GovernResilienceAssuranceService] = None,
        identity_center_service: Optional[GovernIdentityCenterService] = None,
        models_service: Optional[GovernModelsService] = None,
        invocations_service: Optional[GovernInvocationsService] = None,
        control_audit_service: Optional[GovernControlAuditService] = None,
    ):
        self.region = region
        # Lazy-init boto3 clients
        self._clients: Dict[str, any] = {}
        # Track source latencies and status
        self._source_status: Dict[str, SourceStatus] = {}
        # The per-agent guardrail measurement, joined by _evaluate_bedrock_guardrails.
        # Injectable so a test can supply a fake fleet without reaching AWS; built lazily
        # otherwise so constructing this service still costs nothing.
        self._fleet_service = fleet_service
        # The two measurement services behind `audit-posture` and `macie`, on the same
        # terms: injectable for tests, built lazily so the nine pre-existing sources pay
        # nothing for them. Each carries its own TTL cache over its AWS reads, which is
        # also what makes the two auto-detect paths read the SAME measurement rather than
        # two independent reads of the same APIs.
        self._audit_posture_service = audit_posture_service
        self._macie_service = macie_service
        # The RAI posture behind `rai-posture`, on the same terms. Its TTL cache is the one
        # the endpoint pre-warmer fills, which matters more here than for the others: a COLD
        # read of that surface is 52-61s (measured 2026-10-23) against a warm 0.1-3.4s, and
        # this handler is behind a page interaction.
        self._rai_posture_service = rai_posture_service
        # The four measurement services behind the HKMA ART arms added on 2026-10-28, on
        # exactly the same terms. Each is TTL-cached at its own service (resilience 900s,
        # accountability 900s, model continuity 900s, control-action feed 60s) and the
        # armability probe shares ONE cache key with the two posture surfaces, so a scan
        # running behind a warm page makes no additional AWS calls for any of them.
        self._resilience_service = resilience_service
        self._identity_center_service = identity_center_service
        self._models_service = models_service
        self._invocations_service = invocations_service
        self._control_audit_service = control_audit_service

    def _fleet(self) -> GovernFleetService:
        """The fleet aggregator, built on first use.

        Shares GovernFleetService's own 120s TTL cache (keyed on the governed-region set),
        so a page that already loaded the fleet view pays nothing here, and two guardrail
        controls evaluated in the same batch read one aggregate rather than two.
        """
        if self._fleet_service is None:
            self._fleet_service = GovernFleetService(region=self.region)
        return self._fleet_service

    def _audit_posture(self) -> GovernAuditPostureService:
        """The non-repudiation posture, built on first use.

        CONSTRUCTED TO MATCH THE AUTO-DETECT PATH, ARGUMENT FOR ARGUMENT. This service
        keys its measurement cache on `govern_region`, `control_region` AND the full
        `audit_table_names` list, and the table set also decides whether NR-12/13/14 are
        measured at all - an empty or short list makes those three `cannot_determine`
        rather than `not_met`, which moves the met/partial/not_met summary that HKMA-R-4.4's
        roll-up quotes. Two surfaces constructing it differently would publish two
        different audit-posture summaries for one account, which is the exact class of
        contradiction these three evaluators exist to remove.

        So: `audit_evidence_table_names()` rather than a local list, and
        `table_region("GOVERN_COMPLIANCE")` for the control region - which looks odd in a
        controls service and is deliberate. That is the region
        `govern_compliance_service` resolves `self.region` to (see
        api/routes/govern_compliance.py), and `self.region` is what it passes as
        `control_region`. Matching THAT value, rather than the one
        api/routes/govern_audit_posture.py uses, is what makes this path's measurement
        identical to the path whose verdict is stored. Pinned by
        tests/test_govern_controls_hkma_parity.py, which asserts the two constructions
        produce the same cache key.

        `govern_region=self.region` needs no translation: this service is built on
        settings.GOVERN_AWS_REGION, which is also what the compliance route passes as
        `govern_region`.

        UNBOUNDED CLIENTS, DISCLOSED. GovernAuditPostureService builds its boto3 clients
        with no `botocore.config.Config`, so each call defaults to 60s connect / 60s read
        / 4 retries - unlike `_get_client` in this file. That file is out of scope here,
        and duplicating its reads behind a bounded client of our own would create the
        second derivation this whole change exists to delete. The mitigations that do
        apply: the handler is sync and therefore runs in FastAPI's threadpool (see the
        SYNC ON PURPOSE block below), the probe set is fixed rather than a per-resource
        fan-out, and the measurement is TTL-cached. GET /govern/audit/posture already
        carries the same exposure.
        """
        if self._audit_posture_service is None:
            self._audit_posture_service = GovernAuditPostureService(
                govern_region=self.region,
                control_region=region_config.table_region("GOVERN_COMPLIANCE"),
                audit_table_names=audit_evidence_table_names(),
            )
        return self._audit_posture_service

    def _macie(self) -> GovernMacieService:
        """Macie sensitive-data discovery over the governed estate, built on first use.

        `region=self.region` is settings.GOVERN_AWS_REGION, which is what the auto-detect
        path passes as `govern_region` and uses to build the same service - so both paths
        hit one 300s TTL cache entry. Same unbounded-client disclosure as `_audit_posture`
        above; the read is a fixed five calls with a bounded sample, not a fan-out.
        """
        if self._macie_service is None:
            self._macie_service = GovernMacieService(region=self.region)
        return self._macie_service

    def _rai_posture(self) -> GovernRaiPostureService:
        """The eight-dimension Responsible-AI posture, built on first use.

        THE REGION IS RESOLVED THROUGH THE SHARED HELPER, not from `self.region`, and for
        the same class of reason `_audit_posture` is constructed argument-for-argument:
        the posture service keys its TTL cache on the region string, and
        `GET /govern/guardrails/rai-posture` resolves that string as
        `get_governed_regions()[0]` while this service is built on
        `settings.GOVERN_AWS_REGION`. The two are the same value on this deployment and
        they are not the same setting. Resolving it differently would read another
        region's inventory — silently, because Bedrock and SageMaker answer the wrong
        region with that region's empty inventory rather than an error — and would miss
        the cache entry the pre-warmer paid 52-61s for.

        Same unbounded-client disclosure as `_audit_posture`: this service builds its own
        bounded boto3 clients (3s connect / 8s read) and bounds each walk with its own
        deadline, but the whole read is a fan-out, so what protects this handler is that
        it is sync (threadpool) and that the measurement is TTL-cached.
        """
        if self._rai_posture_service is None:
            self._rai_posture_service = GovernRaiPostureService(
                region=rai_posture_region(self.region)
            )
        return self._rai_posture_service

    def _resilience(self) -> GovernResilienceAssuranceService:
        """The testing/recovery assurance posture behind `testing-assurance`.

        `region=self.region` is the GOVERNED region, which is what the auto-detect path
        passes too, so both paths hit the one 900s TTL cache entry. That service defaults
        to `get_governed_regions()[0]` when given nothing, which is the same value on this
        deployment - but it is passed explicitly rather than defaulted, for the reason
        `_audit_posture` is constructed argument-for-argument: a cache keyed on a region
        string that the two paths resolve through two different settings is two reads of
        two possibly different estates.
        """
        if self._resilience_service is None:
            self._resilience_service = GovernResilienceAssuranceService(
                region=self.region
            )
        return self._resilience_service

    def _identity_center(self) -> GovernIdentityCenterService:
        """The ownership/directory accountability measurement behind `owner-accountability`."""
        if self._identity_center_service is None:
            self._identity_center_service = GovernIdentityCenterService(
                region=self.region
            )
        return self._identity_center_service

    def _models(self) -> GovernModelsService:
        """Model continuity and substitutability, for two of R.5.2's four risks."""
        if self._models_service is None:
            self._models_service = GovernModelsService(region=self.region)
        return self._models_service

    def _invocations(self) -> GovernInvocationsService:
        """Measured vendor usage, for the CONCENTRATION word of R.5.2.

        A DIFFERENT SURFACE FROM `_models`, and that is the point rather than an accident
        of layering: model continuity measures what Bedrock OFFERS and how it is routed,
        while concentration measures what this estate actually CALLED. Those are the
        catalog availability share and the measured dependency share respectively, they
        differ by tens of points on this account, and they are published side by side and
        never blended.
        """
        if self._invocations_service is None:
            self._invocations_service = GovernInvocationsService(region=self.region)
        return self._invocations_service

    def _control_audit(self) -> Optional[GovernControlAuditService]:
        """The durable control-action store, or None when it cannot be addressed.

        RETURNS None RATHER THAN RAISING, and the difference matters to a verdict. This is
        the only one of the five joins whose construction can fail on configuration alone -
        it needs a DynamoDB table name and a resolved region - and a construction failure
        has to reach the ladder as "the limb was not read", never as "the log is empty".
        Both R.4.3 and R.4.4 read it as an OPTIONAL limb for exactly that reason.
        """
        if self._control_audit_service is None:
            try:
                from core.config import settings
                from services.govern_audit_service import GovernAuditService

                self._control_audit_service = GovernControlAuditService(
                    GovernAuditService(
                        table_name=settings.GOVERN_AUDIT_TABLE_NAME,
                        region=region_config.table_region("GOVERN_AUDIT"),
                    )
                )
            except Exception as e:  # noqa: BLE001 - an unaddressable table drops the limb
                logger.warning(
                    "Control-action audit store could not be addressed, so the "
                    "governance-action limb is DROPPED rather than measured as empty: %s",
                    self._safe_err(e),
                )
                return None
        return self._control_audit_service

    def _control_action_feed(self):
        """The control-action feed, or None when it did not answer.

        None covers three different ways of not answering - the store could not be
        addressed, the read raised, or the read returned `live=False` - and all three are
        the same answer for a verdict: the limb is dropped. What none of them may become is
        a feed reporting zero records, which is a real and very different finding.
        """
        service = self._control_audit()
        if service is None:
            return None
        try:
            feed = service.feed(limit=_CONTROL_ACTION_FEED_LIMIT)
        except Exception as e:  # noqa: BLE001 - any failure is the same answer here
            logger.warning("Control-action feed join failed: %s", self._safe_err(e))
            return None
        return feed if getattr(feed, "live", False) else None

    def _get_client(self, service: str):
        """Get or create a boto3 client for the given service.

        BOUNDED ON PURPOSE. With no `botocore.config.Config`, botocore defaults to a 60s
        connect and a 60s read with 5 retries - roughly a TEN MINUTE worst case on a single
        call. Every evaluator here is a control-plane describe/list on an optional source
        (AWS Config may not be enabled, Bedrock may not be in the region, the role may not
        hold the permission), so failing fast and degrading is strictly better than
        blocking: `_track_source` already records live=False with a reason, and the
        frontend already renders that as "not measured".

        ONLY THE TIMEOUTS ARE TIGHTENED. The retry budget is deliberately left at
        botocore's own default of 4 retries, because the 1-retry value used by
        services/agent_registry_client.py was tried here first and MEASURABLY BROKE a
        working read: CloudTrail LookupEvents has a low per-account TPS quota, and a
        40-page walk reliably throttles mid-way, so with one retry the backend logged
        "ThrottlingException (reached max retries: 1)" and the sagemaker half of
        _evaluate_cloudtrail went from a measured floor to no number at all. The registry
        client can afford 1 retry because it makes ONE call; everything here is a
        many-request paginated walk and needs the throttle resilience.

        That still removes the defect. `read_timeout` bounds EACH HTTP REQUEST, so the
        worst case per request goes from the default 5 attempts x 63s (~5 minutes, which
        is what made a blocked event loop unrecoverable rather than merely slow) to 5 x
        13s. Each walk is separately bounded in wall-clock by its own budget
        (_CONFIG_RULES_BUDGET_S here, CT_BUDGET_S in core/cloudtrail_paging), and the
        handlers are now sync so the wait lands in a threadpool worker.

        10s rather than the registry client's 5s for the same reason: measured 2026-10-23
        against the governed region, DescribeConfigRules pages 710 rules at ~0.10s/page and
        the CloudTrail LookupEvents walk is the slowest leg at 38.9s over 40 pages. No
        single request comes close to 10s, so the headroom costs nothing and makes a
        spurious mid-walk timeout much less likely.

        `max_attempts` is RETRIES, not total attempts - verified in botocore 1.43.108's own
        Config docstring ("setting this value to 2 will result in the request being retried
        at most two times AFTER the initial request") and visible in the resolved client
        config as `total_max_attempts = max_attempts + 1`, i.e. 5 here.
        """
        if service not in self._clients:
            self._clients[service] = aws_clients.client(
                service,
                self.region,
                config=BotoConfig(
                    connect_timeout=3,
                    read_timeout=10,
                    retries={"max_attempts": 4},
                ),
            )
        return self._clients[service]

    def _track_source(self, source: str, start_time: float, live: bool, note: str = None, error: str = None):
        """Record source status and latency."""
        latency_ms = int((time.time() - start_time) * 1000)
        self._source_status[source] = SourceStatus(
            live=live,
            latency_ms=latency_ms,
            note=note,
            error=error,
        )

    @staticmethod
    def _safe_err(e: BaseException) -> str:
        """An AWS error rendered safe for a RESPONSE as well as a log.

        Every evaluator below puts its failure text into `ControlEvaluation.evidence` and
        into `SourceStatus.error`, both of which are serialized straight out of
        POST /govern/controls/evaluate to the browser. A boto3 AccessDenied message quotes
        the CALLER'S OWN ROLE ARN ("User: arn:aws:sts::<account>:assumed-role/... is not
        authorized to perform: config:DescribeConfigRules"), so these strings carried the
        account id and the role path into an API response unmasked.

        Same composition already used by `_fleet_guardrail_coverage` in this file:
        mask_arn_in_text first (whole ARNs), then mask_account_id (bare 12-digit ids that
        are not inside an ARN). Note that mask_s3_bucket would NOT help here - it only
        rewrites `s3://` URIs and leaves an account id embedded in a bare bucket name.

        The exception TYPE is included because it is the only thing distinguishing a
        connect timeout from an EndpointConnectionError once the message is masked, and
        neither carries an identifier.
        """
        return mask_account_id(mask_arn_in_text(f"{type(e).__name__}: {e}")) or ""

    # SYNC ON PURPOSE - do NOT restore `async def` below.
    #
    # This method contains no `await`. It is synchronous boto3 all the way down: nine
    # evaluators, each a blocking describe/list walk. Declared `async def`, FastAPI ran it
    # ON the single event loop (the route awaited it directly), so the whole process
    # stalled for the duration of the batch and every other request queued behind it.
    #
    # Measured 2026-10-23 against the governed region, one control with
    # autoDetectSource=cloudtrail: POST /govern/controls/evaluate took 52.7s (the
    # CloudTrail leg alone is 38.9s, since lookup_events_paged runs to its 40-page / 40s
    # bound), and concurrently GET /ping went from ~15ms to 13.2s and then TIMED OUT twice
    # at 15s. The backend runs a single uvicorn worker, so that is the entire API down for
    # the length of one evaluation. Identical failure mode, and identical fix, to
    # /api/v1/agents/list (3abadea3) and GET /govern/controls/config-rules.
    #
    # `def` is the whole fix: FastAPI runs a sync route handler in its threadpool, where a
    # slow boto3 walk blocks only its own worker. The per-client timeouts added in
    # `_get_client` are belt and braces, because a threadpool that fills up is its own
    # outage. The route in api/routes/govern_controls.py must stay `def` with a plain call
    # for this to hold - an `async def` route awaiting this would put it straight back on
    # the loop.
    def evaluate_controls(
        self, controls: List[ControlEvaluationRequest]
    ) -> EvaluateControlsResponse:
        """Evaluate a batch of controls using their specified auto-detection sources."""
        self._source_status = {}  # Reset source tracking
        evaluations: List[ControlEvaluation] = []
        all_live = True

        # Map of source name to evaluator function
        evaluators: Dict[str, Callable] = {
            "cloudtrail": self._evaluate_cloudtrail,
            "cloudwatch": self._evaluate_cloudwatch,
            "bedrock-guardrails": self._evaluate_bedrock_guardrails,
            "bedrock-agents": self._evaluate_bedrock_agents,
            "config": self._evaluate_config,
            "config-rules": self._evaluate_config,
            "sagemaker": self._evaluate_sagemaker,
            "iam": self._evaluate_iam,
            "glue": self._evaluate_glue,
            # The three re-pointed HKMA ART sources. Added rather than substituted: the
            # nine above are each still nominated by other controls in other frameworks,
            # and `bedrock-agents` / `cloudtrail` / `glue` in particular are nominated by
            # 70 checklist entries between them. See the module docstring.
            "agent-inventory": self._evaluate_agent_inventory,
            "audit-posture": self._evaluate_audit_posture,
            "macie": self._evaluate_macie,
            # The AWS RAI Lens join. Keyed on the same constant the checklist declares and
            # the persisted scanner writes, so the three cannot drift apart by a typo.
            RAI_AUTODETECT_SOURCE: self._evaluate_rai_posture,
            # The five HKMA ART sources added on 2026-10-28. FIVE rather than four because
            # `ai-monitoring` is a RE-POINTING of HKMA-R-4.2 off `cloudwatch`, which is
            # still above and still nominated by the NIST, SR 26-2 and FINOS monitoring
            # controls - that generic evaluator ignores `control_id` and passes on
            # `total_alarms > 0`, which is honest existence evidence for "monitoring is
            # configured" and was a fabricated PASS for R.4.2's coverage question.
            #
            # Each of the five names the MEASUREMENT rather than the AWS service, like the
            # three above and for the same reason: a source string naming a service invites
            # the next author to point a second control at it on the strength of the service
            # being reachable.
            "ai-monitoring": self._evaluate_ai_monitoring,
            "testing-assurance": self._evaluate_testing_assurance,
            "agent-killswitch": self._evaluate_killswitch,
            "owner-accountability": self._evaluate_owner_accountability,
            "third-party-risk": self._evaluate_third_party_risk,
        }

        for control in controls:
            source = control.autoDetectSource.lower()
            evaluator = evaluators.get(source)

            if not evaluator:
                # Unknown source
                evaluations.append(ControlEvaluation(
                    controlId=control.id,
                    status=EvaluationStatus.UNKNOWN,
                    evidence=f"Unknown auto-detection source: {control.autoDetectSource}",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.0,
                    source=source,
                ))
                all_live = False
                continue

            try:
                evaluation = evaluator(control.id)
                evaluations.append(evaluation)
                if evaluation.status == EvaluationStatus.ERROR:
                    all_live = False
            except Exception as e:
                # Masked before it reaches EITHER destination. This is the catch-all, so it
                # is the one arm that can surface an exception type nobody anticipated -
                # including a raw botocore error whose message quotes the caller's own role
                # ARN - and `evidence` is serialized straight to the browser.
                safe = self._safe_err(e)
                logger.error("Evaluation failed for %s from %s: %s", control.id, source, safe)
                evaluations.append(ControlEvaluation(
                    controlId=control.id,
                    status=EvaluationStatus.ERROR,
                    evidence=f"Evaluation failed: {safe}",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.0,
                    source=source,
                ))
                all_live = False

        # `live` is documented as "whether all evaluations used live data", and until now it
        # was derived from evaluation STATUS alone - an ERROR verdict set it False, nothing
        # else did. That was consistent only because every evaluator that recorded a
        # non-live source also returned ERROR. _evaluate_bedrock_guardrails breaks that:
        # its primary read (list_guardrails) succeeds while the per-agent coverage join may
        # not, which is a PARTIAL verdict over a degraded source. Without the second term
        # the response would claim live=True while `sources` showed a source that was not,
        # and a reader trusting the top-level flag would never look.
        #
        # Behaviour-preserving for every pre-existing path: the only entries this service
        # ever records with live=False are the ClientError/BotoCoreError handlers, each of
        # which already returns ERROR and already set all_live False.
        sources_live = all(s.live for s in self._source_status.values())
        return EvaluateControlsResponse(
            live=all_live and sources_live,
            evaluations=evaluations,
            sources=self._source_status,
            evaluated_at=datetime.utcnow(),
        )

    # ─────────────────── CloudTrail Evaluation ───────────────────

    def _evaluate_cloudtrail(self, control_id: str) -> ControlEvaluation:
        """Evaluate control using CloudTrail — checks for active trails and recent events."""
        start = time.time()
        try:
            ct = self._get_client("cloudtrail")

            # Get trails
            trails = ct.describe_trails().get("trailList", [])
            if not trails:
                self._track_source("cloudtrail", start, live=True, note="No trails configured")
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.FAIL,
                    evidence="No CloudTrail trails configured in this account/region",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.95,
                    source="cloudtrail",
                )

            # Find active trails and count recent events
            active_trails = []
            total_events = 0
            for trail in trails:
                trail_name = trail.get("Name", "")
                try:
                    status = ct.get_trail_status(Name=trail_name)
                    if status.get("IsLogging"):
                        active_trails.append(trail_name)
                except (ClientError, BotoCoreError) as e:
                    # Was a bare `pass`. A trail whose status cannot be read drops out of
                    # active_trails, which can flip this control from PASS to FAIL - that
                    # direction is at least conservative, but silently is the wrong way to
                    # do it. Log so the FAIL can be told from a real "not logging".
                    # Masked. Observed verbatim in the backend log on 2026-10-23:
                    # "Unknown trail: arn:aws:cloudtrail:us-east-1:<account>:trail/
                    # data-events for the user: <account>" - a TrailNotFoundException
                    # quotes the account id TWICE, once inside the ARN and once bare, which
                    # is why both mask helpers are needed and why mask_arn alone would
                    # leave the second one.
                    logger.warning(
                        "CloudTrail get_trail_status failed for %s: %s",
                        trail_name, self._safe_err(e),
                    )

            # Count recent AI-service activity (last 24h) to show the trail is capturing it.
            #
            # Deliberately still the EventSource axis, not EventName. These are CLOUD-PLANE
            # calls (ListFoundationModels, CreateEndpoint, ...), and that is the right signal
            # for THIS control: the question is whether the trail is recording AI-service API
            # activity at all, which control-plane calls demonstrate. Switching to EventName
            # invocations would report 0 on any account without data events enabled and would
            # quietly change what the control asserts. The evidence string below says "API
            # calls" so the number is not read as model invocations.
            event_note: Optional[str] = None
            if active_trails:
                start_time = datetime.now(timezone.utc) - timedelta(hours=24)
                # This loop read one 50-event page per source and summed it, so total_events
                # could never exceed 100 no matter how busy the account was - a hard ceiling
                # reported as a measured 24h total at confidence 0.95. It also swallowed
                # every failure with a bare `pass`, so a lookup that failed on every request
                # produced "0 events in last 24h" under a Live badge.
                lookup = lookup_events_paged(
                    ct,
                    attribute_key="EventSource",
                    attribute_values=["bedrock.amazonaws.com", "sagemaker.amazonaws.com"],
                    start_time=start_time,
                )
                total_events = len(lookup.events)
                event_note = lookup.note
                if lookup.failed:
                    # Not a measured zero. Say so rather than letting a failure read as quiet.
                    total_events = None

            self._track_source("cloudtrail", start, live=True, note=event_note)

            if active_trails:
                if total_events is None:
                    activity = "AI service API call count unavailable (CloudTrail lookup failed)"
                elif event_note:
                    # A bounded read has to say the number is a floor, or the floor reads
                    # as a total.
                    activity = f"at least {total_events} AI service API calls in last 24h"
                else:
                    activity = f"{total_events} AI service API calls in last 24h"
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.PASS,
                    evidence=f"CloudTrail trail '{active_trails[0]}' active; {activity}",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.95,
                    source="cloudtrail",
                    details={
                        "active_trails": len(active_trails),
                        "trail_names": active_trails[:3],
                        "events_24h": total_events,
                        "events_24h_is_floor": bool(event_note) and total_events is not None,
                        "note": event_note,
                    },
                )
            else:
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.FAIL,
                    evidence=f"{len(trails)} trail(s) found but none actively logging",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.9,
                    source="cloudtrail",
                )

        except ParamValidationError:
            # Subclasses BotoCoreError, so the handler below would report a malformed
            # request THIS code built as a CloudTrail outage - degrading honestly to a
            # conclusion that is wrong for a reason nobody can see.
            raise
        except (ClientError, BotoCoreError) as e:
            self._track_source("cloudtrail", start, live=False, error=self._safe_err(e))
            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.ERROR,
                evidence=f"CloudTrail unavailable: {self._safe_err(e)}",
                lastEvaluated=datetime.utcnow(),
                confidence=0.0,
                source="cloudtrail",
            )

    # ─────────────────── CloudWatch Evaluation ───────────────────

    def _evaluate_cloudwatch(self, control_id: str) -> ControlEvaluation:
        """Evaluate control using CloudWatch — checks for alarms and metrics."""
        start = time.time()
        try:
            cw = self._get_client("cloudwatch")

            # Get alarms
            alarms_resp = cw.describe_alarms(MaxRecords=100)
            metric_alarms = alarms_resp.get("MetricAlarms", [])
            composite_alarms = alarms_resp.get("CompositeAlarms", [])
            total_alarms = len(metric_alarms) + len(composite_alarms)

            # Check for AI-related metrics (AWS/Bedrock namespace)
            ai_metrics = 0
            try:
                paginator = cw.get_paginator("list_metrics")
                for page in paginator.paginate(Namespace="AWS/Bedrock"):
                    ai_metrics += len(page.get("Metrics", []))
                    if ai_metrics > 0:
                        break  # Just need to know they exist
            except (ClientError, BotoCoreError):
                pass

            self._track_source("cloudwatch", start, live=True)

            if total_alarms > 0 or ai_metrics > 0:
                parts = []
                if total_alarms > 0:
                    parts.append(f"{total_alarms} CloudWatch alarms configured")
                if ai_metrics > 0:
                    parts.append(f"Bedrock metrics being collected")
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.PASS,
                    evidence="; ".join(parts),
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.85,
                    source="cloudwatch",
                    details={
                        "metric_alarms": len(metric_alarms),
                        "composite_alarms": len(composite_alarms),
                        "has_bedrock_metrics": ai_metrics > 0,
                    },
                )
            else:
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.FAIL,
                    evidence="No CloudWatch alarms or AI-related metrics configured",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.8,
                    source="cloudwatch",
                )

        except (ClientError, BotoCoreError) as e:
            self._track_source("cloudwatch", start, live=False, error=self._safe_err(e))
            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.ERROR,
                evidence=f"CloudWatch unavailable: {self._safe_err(e)}",
                lastEvaluated=datetime.utcnow(),
                confidence=0.0,
                source="cloudwatch",
            )

    # ─────────────────── Bedrock Guardrails Evaluation ───────────────────

    def _fleet_guardrail_coverage(self) -> Tuple[Optional[GuardrailCoverage], Optional[str]]:
        """Per-agent guardrail attachment from the fleet aggregator.

        Returns `(coverage, None)` when the fleet answered, `(None, reason)` when it did
        not. A reason is returned rather than a zeroed coverage object because "0 agents
        unprotected" and "nobody asked" are different facts, and the first is the one that
        would silently restore a PASS.

        The derivation itself is `core.guardrail_coverage.derive_guardrail_coverage`, shared
        with the auto-detect path. Only the AWS call and its failure handling stay here,
        because this is where the call happens.
        """
        try:
            resp = self._fleet().get_summary()
        except Exception as e:  # noqa: BLE001 - any fleet failure is the same answer here
            # Broad on purpose: this is a best-effort join on a read path, and whatever
            # went wrong, the honest result is "coverage not measured" rather than a 500
            # on an endpoint whose primary source (list_guardrails) succeeded.
            # sanitize through the masking helpers - a boto3 AccessDenied message quotes
            # the caller's own role ARN. This composition was open-coded here and is now
            # `_safe_err`, shared with the eight evaluator failure arms that were putting
            # unmasked error text into `evidence` and `SourceStatus.error`.
            reason = self._safe_err(e)
            logger.warning("Fleet guardrail-coverage join failed: %s", reason)
            return None, reason

        return derive_guardrail_coverage(resp)

    def _evaluate_bedrock_guardrails(self, control_id: str) -> ControlEvaluation:
        """Evaluate a guardrail control from account existence AND per-agent coverage.

        WHAT THIS USED TO ASSERT, AND WHY IT WAS WRONG
        ----------------------------------------------
        This evaluator used to return PASS whenever `list_guardrails` came back non-empty.
        One guardrail existing anywhere in the account satisfied it, and that single
        verdict is stamped onto all 16 controls whose `autoDetectSource` is
        `bedrock-guardrails` - several of which are COVERAGE controls ("Prompt injection
        detection enabled", "PII detection and redaction", "Output filtering for sensitive
        data", "AI firewall implementation and management", "User/App/Model firewalling").
        Those controls ask whether the guardrail is applied to the agents. Existence does
        not answer that question.

        It was also contradicted by this same backend. `govern_fleet_service` measures the
        real per-agent signal - `bool(GetAgent.guardrailConfiguration)` - and on the
        reference estate every classic agent whose configuration could be read returns
        null. So the Compliance Center reported `pass` for guardrail coverage on 16
        controls while the fleet page reported those same agents as unprotected, from the
        same AWS account, in the same request cycle.

        OPTION (b): JOIN THE REAL MEASUREMENT
        -------------------------------------
        The verdict is now derived from the fleet's per-agent count rather than from
        existence, and the evidence string names which question each number answered.
        Three buckets, because the fleet keeps three: an agent whose attachment could not
        be read is counted as neither protected nor unprotected (AgentCore publishes no
        guardrail field, so all 31 runtimes on this estate land there).

          * no guardrail in the account at all          -> FAIL   (unchanged)
          * coverage unreadable (fleet down / 0 agents
            measurable)                                 -> PARTIAL, low confidence
          * every measured agent unprotected            -> FAIL
          * some measured agents unprotected            -> PARTIAL
          * none unprotected, but some unmeasured       -> PARTIAL
          * none unprotected and nothing unmeasured     -> PASS

        That table is `core.guardrail_coverage.coverage_verdict`, not a ladder of `if`s
        here, because `govern_compliance_service.run_auto_detection` has to reach the same
        verdict and PERSIST it as an attestation. This path chooses only the evidence wording
        per verdict kind; the status and the confidence come from the shared outcome.

        WHAT THE MEASUREMENT STILL CANNOT SEE, stated in the evidence rather than only
        here: a guardrail passed per request at invocation time (`InvokeModel`'s
        `guardrailIdentifier`, or `ApplyGuardrail`) leaves no trace on the agent
        resource. So "no agent has one attached" is exactly that, and is not a claim that
        no guardrail is enforced on any traffic.
        """
        start = time.time()
        try:
            bedrock = self._get_client("bedrock")

            # List guardrails
            resp = bedrock.list_guardrails(maxResults=50)
            guardrails = resp.get("guardrails", [])

            if not guardrails:
                self._track_source("bedrock-guardrails", start, live=True, note="No guardrails configured")
                return ControlEvaluation(
                    controlId=control_id,
                    status=_EVALUATION_STATUS_BY_OUTCOME[NO_GUARDRAIL_IN_ACCOUNT.outcome],
                    evidence="No Bedrock guardrails configured in this account/region",
                    lastEvaluated=datetime.utcnow(),
                    confidence=NO_GUARDRAIL_IN_ACCOUNT.confidence,
                    source="bedrock-guardrails",
                )

            # Check guardrail statuses
            ready_count = sum(1 for g in guardrails if g.get("status", "").upper() == "READY")

            # Try to get intervention metrics from CloudWatch
            intervention_rate = None
            try:
                cw = self._get_client("cloudwatch")
                end = datetime.now(timezone.utc)
                start_time = end - timedelta(days=7)

                queries = [
                    {
                        "Id": "inv",
                        "MetricStat": {
                            "Metric": {"Namespace": "AWS/Bedrock/Guardrails", "MetricName": "Invocations"},
                            "Period": 86400 * 7,
                            "Stat": "Sum",
                        },
                        "ReturnData": True,
                    },
                    {
                        "Id": "intv",
                        "MetricStat": {
                            "Metric": {"Namespace": "AWS/Bedrock/Guardrails", "MetricName": "InvocationsIntervened"},
                            "Period": 86400 * 7,
                            "Stat": "Sum",
                        },
                        "ReturnData": True,
                    },
                ]
                metrics_resp = cw.get_metric_data(
                    MetricDataQueries=queries, StartTime=start_time, EndTime=end
                )
                results = {r["Id"]: sum(r.get("Values", [])) for r in metrics_resp.get("MetricDataResults", [])}
                inv = results.get("inv", 0)
                intv = results.get("intv", 0)
                if inv > 0:
                    intervention_rate = round(intv / inv * 100, 2)
            except (ClientError, BotoCoreError):
                pass

            self._track_source("bedrock-guardrails", start, live=True)

            # The existence half of the evidence. Worded to say WHERE the guardrails are,
            # because "4 guardrails configured" on its own reads as "4 agents guarded".
            evidence_parts = [
                f"{len(guardrails)} guardrails exist in this account/region "
                f"({ready_count} ready)"
            ]
            if intervention_rate is not None:
                evidence_parts.append(f"{intervention_rate}% intervention rate (7d)")

            # The coverage half. Tracked as its own source so a reader of `sources` can see
            # that one of the two questions went unanswered, instead of finding it only
            # buried in an evidence sentence.
            fleet_start = time.time()
            coverage, unavailable = self._fleet_guardrail_coverage()
            self._track_source(
                "fleet-guardrail-coverage",
                fleet_start,
                live=coverage is not None,
                note=(coverage.region_note if coverage else None),
                error=unavailable,
            )

            details: Dict[str, object] = {
                "total_guardrails": len(guardrails),
                "ready_guardrails": ready_count,
                "intervention_rate_pct": intervention_rate,
                "guardrail_names": [g.get("name", g.get("id", "")) for g in guardrails[:5]],
                # Named so no consumer has to infer it from the status.
                "claim": "guardrail existence in the account AND per-agent attachment across the governed fleet",
                "attachment_visible_at_invocation_time": False,
            }

            # One ladder, shared with the auto-detect path. The status and the confidence are
            # the shared verdict's; only the wording below is this path's.
            verdict = coverage_verdict(coverage)
            status = _EVALUATION_STATUS_BY_OUTCOME[verdict.outcome]

            if coverage is None:
                details["coverage_measured"] = False
                details["coverage_unavailable_reason"] = unavailable
                evidence_parts.append(
                    "per-agent coverage NOT measured, so this does not establish that any "
                    f"agent is protected ({unavailable})"
                )
                return ControlEvaluation(
                    controlId=control_id,
                    status=status,
                    evidence="; ".join(evidence_parts),
                    lastEvaluated=datetime.utcnow(),
                    # Low, and deliberately so: the prerequisite is confirmed and the
                    # control's actual question is open.
                    confidence=verdict.confidence,
                    source="bedrock-guardrails",
                    details=details,
                )

            details.update({
                "coverage_measured": True,
                "fleet_total_agents": coverage.total,
                "agents_policy_measured": coverage.measured,
                "agents_with_guardrail": coverage.protected,
                "agents_without_guardrail": coverage.unprotected,
                "agents_policy_unmeasured": coverage.unmeasured,
                "fleet_region_note": coverage.region_note,
            })

            unmeasured_clause = (
                f"; {coverage.unmeasured} of {coverage.total} fleet agents expose no "
                "readable guardrail field, so their coverage is unknown rather than absent"
                if coverage.unmeasured
                else ""
            )
            # The caveat the measurement itself cannot remove - stated wherever a
            # non-passing coverage verdict is published, so the verdict is not read as
            # "no guardrail is enforced anywhere".
            invocation_caveat = (
                " A guardrail passed per request at invocation time leaves no trace on the "
                "agent resource and is not visible to this check."
            )

            if verdict.kind == VERDICT_NOT_MEASURED:
                evidence_parts.append(
                    f"per-agent coverage NOT measured: 0 of {coverage.total} fleet agents "
                    "expose a readable guardrail attachment, so account-level existence is "
                    "the only thing established here"
                )
            elif verdict.kind == VERDICT_NONE_PROTECTED:
                evidence_parts.append(
                    f"NO guardrail is attached to any of the {coverage.measured} fleet "
                    f"agents whose configuration could be read{unmeasured_clause}."
                    + invocation_caveat
                )
            elif verdict.kind == VERDICT_SOME_UNPROTECTED:
                evidence_parts.append(
                    f"{coverage.protected} of {coverage.measured} measured fleet agents have "
                    f"a guardrail attached, {coverage.unprotected} have none{unmeasured_clause}."
                    + invocation_caveat
                )
            elif verdict.kind == VERDICT_UNMEASURED_REMAINDER:
                evidence_parts.append(
                    f"all {coverage.measured} measured fleet agents have a guardrail attached, "
                    f"but {coverage.unmeasured} of {coverage.total} expose no readable "
                    "attachment, so fleet-wide coverage is not established"
                )
            else:
                # VERDICT_FULLY_COVERED, the only PASS: every agent in the fleet was readable
                # and every one of them has a guardrail attached.
                evidence_parts.append(
                    f"all {coverage.total} fleet agents have a guardrail attached (per-agent, measured)"
                )

            return ControlEvaluation(
                controlId=control_id,
                status=status,
                evidence="; ".join(evidence_parts),
                lastEvaluated=datetime.utcnow(),
                confidence=verdict.confidence,
                source="bedrock-guardrails",
                details=details,
            )

        except (ClientError, BotoCoreError) as e:
            self._track_source("bedrock-guardrails", start, live=False, error=self._safe_err(e))
            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.ERROR,
                evidence=f"Bedrock Guardrails unavailable: {self._safe_err(e)}",
                lastEvaluated=datetime.utcnow(),
                confidence=0.0,
                source="bedrock-guardrails",
            )

    # ─────────────────── Bedrock Agents Evaluation ───────────────────

    def _evaluate_bedrock_agents(self, control_id: str) -> ControlEvaluation:
        """Evaluate control using Bedrock Agents — checks agent inventory."""
        start = time.time()
        try:
            bedrock_agent = self._get_client("bedrock-agent")

            # List agents
            resp = bedrock_agent.list_agents(maxResults=100)
            agents = resp.get("agentSummaries", [])

            if not agents:
                self._track_source("bedrock-agents", start, live=True, note="No agents deployed")
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.FAIL,
                    evidence="No Bedrock agents deployed in this account/region",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.9,
                    source="bedrock-agents",
                )

            # Check agent statuses
            prepared = sum(1 for a in agents if a.get("agentStatus", "").upper() == "PREPARED")
            failed = sum(1 for a in agents if "FAIL" in a.get("agentStatus", "").upper())

            self._track_source("bedrock-agents", start, live=True)

            if failed > 0:
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.PARTIAL,
                    evidence=f"{len(agents)} agents in registry ({prepared} prepared, {failed} failed)",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.85,
                    source="bedrock-agents",
                    details={
                        "total_agents": len(agents),
                        "prepared": prepared,
                        "failed": failed,
                        "agent_names": [a.get("agentName", a.get("agentId", "")) for a in agents[:5]],
                    },
                )

            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.PASS,
                evidence=f"{len(agents)} agents in registry ({prepared} prepared)",
                lastEvaluated=datetime.utcnow(),
                confidence=0.85,
                source="bedrock-agents",
                details={
                    "total_agents": len(agents),
                    "prepared": prepared,
                    "agent_names": [a.get("agentName", a.get("agentId", "")) for a in agents[:5]],
                },
            )

        except (ClientError, BotoCoreError) as e:
            self._track_source("bedrock-agents", start, live=False, error=self._safe_err(e))
            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.ERROR,
                evidence=f"Bedrock Agents unavailable: {self._safe_err(e)}",
                lastEvaluated=datetime.utcnow(),
                confidence=0.0,
                source="bedrock-agents",
            )

    # ─────────────────── AWS Config Evaluation ───────────────────

    def _evaluate_config(self, control_id: str) -> ControlEvaluation:
        """Evaluate control using AWS Config — checks rule compliance."""
        start = time.time()
        try:
            config = self._get_client("config")

            # Get compliance summary
            compliant = 0
            non_compliant = 0
            insufficient = 0
            token = None

            while True:
                kwargs = {}
                if token:
                    kwargs["NextToken"] = token
                resp = config.describe_compliance_by_config_rule(**kwargs)
                for rule in resp.get("ComplianceByConfigRules", []):
                    ct = (rule.get("Compliance", {}) or {}).get("ComplianceType", "")
                    if ct == "COMPLIANT":
                        compliant += 1
                    elif ct == "NON_COMPLIANT":
                        non_compliant += 1
                    elif ct == "INSUFFICIENT_DATA":
                        insufficient += 1
                token = resp.get("NextToken")
                if not token:
                    break

            total = compliant + non_compliant + insufficient

            if total == 0:
                self._track_source("config", start, live=True, note="No Config rules")
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.FAIL,
                    evidence="No AWS Config rules configured",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.9,
                    source="config",
                )

            self._track_source("config", start, live=True)

            evaluated = compliant + non_compliant
            pct = round(compliant / evaluated * 100, 1) if evaluated > 0 else 0.0

            if non_compliant == 0:
                status = EvaluationStatus.PASS
            elif pct >= 80:
                status = EvaluationStatus.PARTIAL
            else:
                status = EvaluationStatus.FAIL

            return ControlEvaluation(
                controlId=control_id,
                status=status,
                evidence=f"{total} Config rules: {compliant} compliant, {non_compliant} non-compliant ({pct}% compliance)",
                lastEvaluated=datetime.utcnow(),
                confidence=0.9,
                source="config",
                details={
                    "total_rules": total,
                    "compliant": compliant,
                    "non_compliant": non_compliant,
                    "insufficient_data": insufficient,
                    "compliance_pct": pct,
                },
            )

        except (ClientError, BotoCoreError) as e:
            self._track_source("config", start, live=False, error=self._safe_err(e))
            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.ERROR,
                evidence=f"AWS Config unavailable: {self._safe_err(e)}",
                lastEvaluated=datetime.utcnow(),
                confidence=0.0,
                source="config",
            )

    # ─────────────────── AWS Config Rules (surfaced view) ───────────────────

    def get_config_rules(self) -> AwsConfigRulesResponse:
        """AWS Config rules + per-rule compliance, with a short TTL cache.

        Mirrors the other Govern read-through slices: honest live/source/note,
        graceful live=False fallback, should_cache=lambda r: r.live so a
        transient failure never poisons the cache. Never raises.
        """
        try:
            result, cached_at = get_or_load(
                f"govern_controls:config_rules:{self.region}",
                _CONFIG_RULES_TTL,
                self._fetch_config_rules,
                should_cache=lambda r: r.live,
            )
            if result.live and (time.time() - cached_at) >= 2:
                stamp = f"Cached {int(time.time() - cached_at)}s ago"
                # ttl_cache hands back the object it still holds, so mutating result.note
                # would append a stamp per hit and grow the cached note without bound.
                # model_copy swaps only this top-level scalar, leaving the cache entry intact.
                result = result.model_copy(
                    update={"note": f"{result.note} · {stamp}" if result.note else stamp}
                )
            return result
        except Exception as e:  # defensive — this endpoint must never raise
            logger.warning("AWS Config rules unavailable: %s", self._safe_err(e))
            return AwsConfigRulesResponse(
                live=False,
                source="aws-config",
                note="AWS Config not enabled or config:Describe* not granted",
            )

    def _fetch_config_rules(
        self, max_items: int = _CONFIG_RULES_MAX_ITEMS
    ) -> AwsConfigRulesResponse:
        """Enumerate Config rules + join their per-rule compliance status.

        BOUNDED, and the bound is disclosed. Both walks here used to be hand-rolled
        `while True` NextToken loops with no item cap and no time budget, which is the
        defect `core/aws_paging` exists to stop - in its worst form, because there was no
        ceiling at all. DescribeConfigRules pages 25 rules at a time, so the cost scales
        linearly with the estate and a conformance pack can add hundreds of rules without
        anyone touching this code. Measured against the governed region on 2026-10-22: 710
        rules, 29 pages, ~0.10s per page. That is fine today and has no upper limit.

        `budget_s` is the operative cap and `max_items` is the backstop, deliberately that
        way round. At ~0.10s/page the 10s budget covers roughly 2400 rules - 3.4x the
        current estate - before it bites, and it bounds the call in the unit that actually
        matters to a page view. `max_items` defaults to `_CONFIG_RULES_MAX_ITEMS`, which is
        `core.aws_paging.DEFAULT_MAX_ITEMS`, so it only engages on an estate large enough
        that the budget would already have fired. It is a parameter purely so the truncated
        branch is reachable from a test - the SCP precedent (`_load_scp_policies`) takes
        `max_policies` for the same reason.

        No `page_size`: re-verified against botocore 1.43.108 that neither
        DescribeConfigRules nor DescribeComplianceByConfigRule has a page-size member in
        its input shape (`ConfigRuleNames`, `Filters`/`ComplianceTypes`, `NextToken` only;
        outputs are `ConfigRules`/`ComplianceByConfigRules` + `NextToken`) and neither
        paginator declares a `limit_key`. There is nothing to set, so the service picks.

        Both bounds are reported in STRUCTURED fields (`truncated`, `rules_truncated`,
        `compliance_truncated`, `scanned`, `compliance_scanned`) as well as in `note` -
        see AwsConfigRulesResponse for why the two bounds point in opposite directions and
        are therefore not one flag.
        """
        try:
            config = self._get_client("config")

            # 1. Enumerate rules → name, description, source owner.
            rule_page = paginate_bounded(
                config, "describe_config_rules", "ConfigRules",
                max_items=max_items,
                budget_s=_CONFIG_RULES_BUDGET_S,
            )
            if rule_page.failed:
                # paginate_bounded returns AWS failures rather than raising, so the old
                # `except (ClientError, BotoCoreError)` below no longer sees them. Same
                # live=False contract as before. The error MESSAGE is logged masked because
                # an AccessDenied from Config names the calling principal's ARN, and it is
                # kept out of the response note for the same reason - but the CODE is not
                # free text, and withholding it made the note a guess at its own cause:
                # "not enabled or not granted" is two different operator actions, and
                # `failure_reason` says which one AWS actually reported, on which action.
                logger.warning(
                    "AWS Config rule enumeration failed (%s): %s",
                    rule_page.failure_reason, mask_arn_in_text(rule_page.error or ""),
                )
                return AwsConfigRulesResponse(
                    live=False,
                    source="aws-config",
                    note=denial_note("AWS Config rules", rule_page),
                )

            rule_meta: Dict[str, Dict[str, Optional[str]]] = {}
            for rule in rule_page.items:
                name = rule.get("ConfigRuleName")
                if not name:
                    continue
                rule_meta[name] = {
                    "description": rule.get("Description"),
                    "source": (rule.get("Source", {}) or {}).get("Owner"),
                }

            # 2. Compliance by rule → ComplianceType + capped non-compliant count.
            comp_page = paginate_bounded(
                config, "describe_compliance_by_config_rule", "ComplianceByConfigRules",
                max_items=max_items,
                budget_s=_CONFIG_RULES_BUDGET_S,
            )
            if comp_page.failed:
                logger.warning(
                    "AWS Config compliance join failed (%s): %s",
                    comp_page.failure_reason, mask_arn_in_text(comp_page.error or ""),
                )
                # Deliberately a DIFFERENT subject from the branch above. Both arms used
                # to publish the identical sentence, so a reader could not tell which of
                # the two Config calls had failed - and they fail for different reasons:
                # the rule enumeration is refused when Config is off, the compliance join
                # is refused when only DescribeComplianceByConfigRule is ungranted.
                return AwsConfigRulesResponse(
                    live=False,
                    source="aws-config",
                    note=denial_note("AWS Config rule compliance", comp_page),
                )

            compliance_by_rule: Dict[str, Dict[str, Optional[object]]] = {}
            for item in comp_page.items:
                name = item.get("ConfigRuleName")
                if not name:
                    continue
                comp = item.get("Compliance", {}) or {}
                ctype = comp.get("ComplianceType") or "INSUFFICIENT_DATA"
                noncompliant_resources = None
                if ctype == "NON_COMPLIANT":
                    contributor = comp.get("ComplianceContributorCount") or {}
                    capped = contributor.get("CappedCount")
                    if isinstance(capped, int):
                        noncompliant_resources = capped
                compliance_by_rule[name] = {
                    "compliance": ctype,
                    "noncompliant_resources": noncompliant_resources,
                }

            # 3. Join by rule name (union of both calls) and tally counts.
            rules: List[AwsConfigRule] = []
            compliant = noncompliant = not_applicable = insufficient = 0
            # Rules for which the compliance join returned NO RECORD AT ALL, as distinct
            # from rules AWS actively reported as INSUFFICIENT_DATA. Both land in the same
            # bucket below, and they are not the same fact - see the disclosure further
            # down, and the measurement that motivated counting them.
            no_verdict_returned = 0
            for name in set(rule_meta) | set(compliance_by_rule):
                meta = rule_meta.get(name, {})
                comp = compliance_by_rule.get(name, {})
                if name not in compliance_by_rule:
                    no_verdict_returned += 1
                ctype = comp.get("compliance") or "INSUFFICIENT_DATA"
                if ctype == "COMPLIANT":
                    compliant += 1
                elif ctype == "NON_COMPLIANT":
                    noncompliant += 1
                elif ctype == "NOT_APPLICABLE":
                    not_applicable += 1
                else:
                    ctype = "INSUFFICIENT_DATA"
                    insufficient += 1
                rules.append(AwsConfigRule(
                    name=name,
                    description=meta.get("description"),
                    compliance=ctype,
                    noncompliant_resources=comp.get("noncompliant_resources"),
                    source=meta.get("source"),
                ))

            # Surface problems first, then alphabetical for stable ordering.
            rules.sort(key=lambda r: (_COMPLIANCE_SORT_ORDER.get(r.compliance, 4), r.name.lower()))

            # ── Truncation disclosure: STRUCTURED fields first, prose second ──
            #
            # `PageResult.complete` is the honest discriminator and it is read from the
            # paginator's own `resume_token` (see core/aws_paging), NEVER from comparing a
            # collected length against the cap: a walk that returns EXACTLY the cap is not
            # truncated, and a length test cannot tell those two cases apart. It also
            # covers the timed-out arm, which is a different fact from hitting the item cap
            # but has the same consequence for every count below. `failed` cannot reach
            # here - both failure arms returned live=False above.
            #
            # These booleans are what the frontend reads. The prose notes stay, because
            # they carry wording (which bound, how far it got) that no boolean does, but
            # they are no longer the only signal: two surfaces were pattern-matching
            # `note` with a regex to recover exactly these two bits, and the same field
            # also carries a cache-age stamp, so "a note exists" was never "truncated".
            rules_truncated = not rule_page.complete
            compliance_truncated = not comp_page.complete

            # MERGED, not assigned — the same discipline as `_load_scp_policies`. Up to
            # four disclosures can be true at once here (either walk bounded, plus the
            # bound-direction explainer, plus the empty-estate case below), and an
            # if/else would publish only the last one written.
            notes: List[str] = []
            if rule_page.note:
                notes.append(rule_page.note)
            if comp_page.note:
                notes.append(comp_page.note)
            if compliance_truncated:
                # A short compliance walk is the subtler of the two, and the ONE place in
                # this payload where two bounds point in opposite directions. Every rule
                # whose verdict was not read falls into the else-branch above and is
                # tallied as INSUFFICIENT_DATA, so that bucket becomes an OVER-count
                # rather than a measurement, while compliant/noncompliant can only grow
                # and are floors. Saying so is the point: "13 of 21 evaluated" read off a
                # truncated join is a different claim from the same string read off a
                # complete one.
                notes.append(
                    f"Rules whose verdict was not reached are tallied as INSUFFICIENT_DATA, "
                    f"so that count is an upper bound and the compliant/noncompliant counts "
                    f"are floors ({len(comp_page.items)} of {len(rules)} verdicts read)"
                )
            elif no_verdict_returned:
                # A COMPLETE compliance walk that AWS answered only partially. Measured
                # 2026-10-23 against the governed region and it is the common case, not an
                # edge: DescribeConfigRules returned 710 rules, DescribeComplianceByConfigRule
                # returned 25 records with no NextToken, and the remaining 685 rules were
                # defaulted into INSUFFICIENT_DATA by the else-branch above. The response
                # published `insufficient_data: 689` with `note: null` under `live: true`,
                # i.e. it asserted an exact measurement where 685 of those 689 were
                # "AWS returned no record for this rule" and only 4 were AWS actually
                # saying INSUFFICIENT_DATA.
                #
                # `truncated` is deliberately NOT set here: the walk was not bounded and
                # claiming otherwise would be a different lie. The disclosure is this note
                # plus `compliance_scanned`, which a consumer can compare against `total`.
                notes.append(
                    f"AWS Config returned a compliance verdict for only "
                    f"{len(compliance_by_rule)} of {len(rules)} rules; the other "
                    f"{no_verdict_returned} are counted as INSUFFICIENT_DATA because no "
                    f"record was returned for them, not because AWS evaluated them as such"
                )

            total = len(rules)
            # `scanned` is where each WALK got to, which is not the same number as `total`:
            # `total` is the union of both walks, so a rule named by the compliance join
            # but missed by the enumeration still counts toward it. Published separately
            # rather than derived, because the gap between them is the measurement.
            scanned = len(rule_page.items)
            compliance_scanned = len(comp_page.items)
            truncated = rules_truncated or compliance_truncated

            if total == 0:
                return AwsConfigRulesResponse(
                    live=True,
                    source="aws-config",
                    # Carried on this arm too. A bounded walk that collected nothing is
                    # the case where the flags matter MOST: zero rules under
                    # truncated=False is a measured empty account, zero under
                    # truncated=True is a walk that failed to get anywhere, and the old
                    # response shape made those indistinguishable.
                    truncated=truncated,
                    rules_truncated=rules_truncated,
                    compliance_truncated=compliance_truncated,
                    scanned=scanned,
                    compliance_scanned=compliance_scanned,
                    # A bounded walk that collected nothing is not evidence of an empty
                    # account, so the "no rules configured" claim is only safe when the
                    # walk was complete.
                    note=" · ".join(notes) if notes else "AWS Config has no rules configured",
                )

            return AwsConfigRulesResponse(
                rules=rules,
                total=total,
                compliant=compliant,
                noncompliant=noncompliant,
                not_applicable=not_applicable,
                insufficient_data=insufficient,
                truncated=truncated,
                rules_truncated=rules_truncated,
                compliance_truncated=compliance_truncated,
                scanned=scanned,
                compliance_scanned=compliance_scanned,
                live=True,
                source="aws-config",
                note=" · ".join(notes) if notes else None,
            )

        except (ClientError, BotoCoreError) as e:
            logger.warning("AWS Config rules fetch failed: %s", self._safe_err(e))
            return AwsConfigRulesResponse(
                live=False,
                source="aws-config",
                note="AWS Config not enabled or config:Describe* not granted",
            )

    # ─────────────────── SageMaker Evaluation ───────────────────

    def _evaluate_sagemaker(self, control_id: str) -> ControlEvaluation:
        """Evaluate control using SageMaker — checks model inventory and endpoints."""
        start = time.time()
        try:
            sm = self._get_client("sagemaker")

            # List models
            models_resp = sm.list_models(MaxResults=100)
            models = models_resp.get("Models", [])

            # List endpoints
            endpoints_resp = sm.list_endpoints(MaxResults=100)
            endpoints = endpoints_resp.get("Endpoints", [])

            # Count endpoint statuses
            in_service = sum(1 for e in endpoints if e.get("EndpointStatus") == "InService")
            failed = sum(1 for e in endpoints if "Failed" in e.get("EndpointStatus", ""))

            self._track_source("sagemaker", start, live=True)

            if not models and not endpoints:
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.FAIL,
                    evidence="No SageMaker models or endpoints in this account/region",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.85,
                    source="sagemaker",
                )

            if failed > 0:
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.PARTIAL,
                    evidence=f"{len(models)} models, {len(endpoints)} endpoints ({in_service} in-service, {failed} failed)",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.8,
                    source="sagemaker",
                    details={
                        "total_models": len(models),
                        "total_endpoints": len(endpoints),
                        "in_service": in_service,
                        "failed": failed,
                    },
                )

            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.PASS,
                evidence=f"{len(models)} models registered, {len(endpoints)} endpoints ({in_service} in-service)",
                lastEvaluated=datetime.utcnow(),
                confidence=0.85,
                source="sagemaker",
                details={
                    "total_models": len(models),
                    "total_endpoints": len(endpoints),
                    "in_service": in_service,
                },
            )

        except (ClientError, BotoCoreError) as e:
            self._track_source("sagemaker", start, live=False, error=self._safe_err(e))
            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.ERROR,
                evidence=f"SageMaker unavailable: {self._safe_err(e)}",
                lastEvaluated=datetime.utcnow(),
                confidence=0.0,
                source="sagemaker",
            )

    # ─────────────────── IAM Evaluation ───────────────────

    def _evaluate_iam(self, control_id: str) -> ControlEvaluation:
        """Evaluate control using IAM — checks policies and access configuration."""
        start = time.time()
        try:
            iam = self._get_client("iam")

            # List custom policies
            policies_resp = iam.list_policies(Scope="Local", MaxItems=100)
            policies = policies_resp.get("Policies", [])

            # List roles
            roles_resp = iam.list_roles(MaxItems=100)
            roles = roles_resp.get("Roles", [])

            # Look for AI-related roles/policies
            ai_related = 0
            ai_keywords = ["bedrock", "sagemaker", "ai", "ml", "agent"]
            for p in policies:
                name = p.get("PolicyName", "").lower()
                if any(kw in name for kw in ai_keywords):
                    ai_related += 1
            for r in roles:
                name = r.get("RoleName", "").lower()
                if any(kw in name for kw in ai_keywords):
                    ai_related += 1

            self._track_source("iam", start, live=True)

            if not policies:
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.FAIL,
                    evidence="No custom IAM policies defined",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.7,
                    source="iam",
                )

            evidence = f"{len(policies)} custom IAM policies, {len(roles)} roles"
            if ai_related > 0:
                evidence += f" ({ai_related} AI/ML-related)"

            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.PASS,
                evidence=evidence,
                lastEvaluated=datetime.utcnow(),
                confidence=0.75,
                source="iam",
                details={
                    "custom_policies": len(policies),
                    "roles": len(roles),
                    "ai_ml_related": ai_related,
                },
            )

        except (ClientError, BotoCoreError) as e:
            self._track_source("iam", start, live=False, error=self._safe_err(e))
            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.ERROR,
                evidence=f"IAM unavailable: {self._safe_err(e)}",
                lastEvaluated=datetime.utcnow(),
                confidence=0.0,
                source="iam",
            )

    # ─────────────────── Glue Data Catalog Evaluation ───────────────────

    def _evaluate_glue(self, control_id: str) -> ControlEvaluation:
        """Evaluate control using Glue Data Catalog — checks databases and data quality."""
        start = time.time()
        try:
            glue = self._get_client("glue")

            # Get databases
            databases = []
            paginator = glue.get_paginator("get_databases")
            for page in paginator.paginate(MaxResults=100):
                databases.extend(page.get("DatabaseList", []))
                if len(databases) >= 100:
                    break

            if not databases:
                self._track_source("glue", start, live=True, note="No databases")
                return ControlEvaluation(
                    controlId=control_id,
                    status=EvaluationStatus.FAIL,
                    evidence="No Glue Data Catalog databases configured",
                    lastEvaluated=datetime.utcnow(),
                    confidence=0.85,
                    source="glue",
                )

            # Count tables across databases
            total_tables = 0
            for db in databases[:10]:  # Sample first 10 databases
                try:
                    tables_resp = glue.get_tables(DatabaseName=db.get("Name", ""), MaxResults=100)
                    total_tables += len(tables_resp.get("TableList", []))
                except (ClientError, BotoCoreError):
                    pass

            # Check for data quality rulesets
            quality_rules = 0
            try:
                rulesets_resp = glue.list_data_quality_rulesets(MaxResults=50)
                quality_rules = len(rulesets_resp.get("Rulesets", []))
            except (ClientError, BotoCoreError):
                pass

            self._track_source("glue", start, live=True)

            evidence_parts = [f"{len(databases)} databases, {total_tables} tables"]
            if quality_rules > 0:
                evidence_parts.append(f"{quality_rules} data quality rulesets")

            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.PASS,
                evidence="; ".join(evidence_parts),
                lastEvaluated=datetime.utcnow(),
                confidence=0.85,
                source="glue",
                details={
                    "databases": len(databases),
                    "tables_sampled": total_tables,
                    "quality_rulesets": quality_rules,
                    "database_names": [db.get("Name", "") for db in databases[:5]],
                },
            )

        except (ClientError, BotoCoreError) as e:
            self._track_source("glue", start, live=False, error=self._safe_err(e))
            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.ERROR,
                evidence=f"Glue Data Catalog unavailable: {self._safe_err(e)}",
                lastEvaluated=datetime.utcnow(),
                confidence=0.0,
                source="glue",
            )

    # ══════════ The three re-pointed HKMA ART sources ══════════
    #
    # Each of these joins a measurement AVA already makes properly, and each shares its
    # verdict ladder with govern_compliance_service.run_auto_detection through
    # core/hkma_art_verdicts.py. The three things that stay local are the aggregator call
    # (because that is where the call happens), the mapping of the shared `outcome` onto
    # EvaluationStatus, and the evidence wording per verdict kind.
    #
    # NO PER-RESOURCE FAN-OUT HERE, deliberately. Each evaluator makes ONE call to one
    # TTL-cached aggregate; the walks live inside those services and are bounded there, so
    # there is no count cap or monotonic deadline to add at this layer - adding one would
    # mean re-implementing the read, which is the defect being fixed. What that costs is
    # disclosed on `_audit_posture`.
    #
    # NONE OF THE THREE CAN RETURN A PASS. The shared ladder has no passing arm and guards
    # its own fall-through; each evaluator additionally re-checks the MAPPED status, because
    # a future edit to _EVALUATION_STATUS_BY_OUTCOME would be invisible to the ladder's
    # guard and visible to this one.

    def _never_pass(self, status: EvaluationStatus, control_id: str, source: str, facts: str):
        """Downgrade a PASS this path must not publish for a conjunctive control.

        Shared by the three HKMA ART evaluators and by `_evaluate_rai_posture`, which all
        answer controls with at least one limb no AWS read returns. It is the guard in THIS
        path's status vocabulary; each shared ladder carries its own in the outcome
        vocabulary, and an edit to `_EVALUATION_STATUS_BY_OUTCOME` would be invisible to
        those and visible to this one.
        """
        if status is not EvaluationStatus.PASS:
            return status
        logger.error(
            "Refusing to return a PASS for %s from %s: the control is conjunctive and at "
            "least one limb is not measurable from AWS (%s); reporting partial instead",
            control_id, source, facts,
        )
        return EvaluationStatus.PARTIAL

    # ─────────────────── Fleet use-case inventory (HKMA-A-3) ───────────────────

    def _inventory_census(self) -> Tuple[Optional[InventoryCensus], Optional[str]]:
        """The use-case inventory census from the fleet aggregator.

        Returns `(census, None)` when the fleet answered live, `(None, reason)` when it did
        not. A reason rather than a zeroed census, for the same argument
        `_fleet_guardrail_coverage` makes above: a degraded fleet response still carries
        counters that arithmetic perfectly into "0 agents outside the inventory", which is
        the one answer that could support a passing claim.

        Broad `except` on purpose. Whatever went wrong, the honest answer is "the census
        was not measured", which is non-passing, rather than a 500 on a batch whose other
        controls are unaffected. Masked because a boto3 AccessDenied quotes the caller's
        own role ARN and this reason is serialized into `evidence` and `SourceStatus.error`.
        """
        try:
            resp = self._fleet().get_summary()
        except Exception as e:  # noqa: BLE001 - any fleet failure is the same answer here
            reason = self._safe_err(e)
            logger.warning("Fleet inventory-census join failed: %s", reason)
            return None, reason

        return derive_inventory_census(resp)

    def _evaluate_agent_inventory(self, control_id: str) -> ControlEvaluation:
        """Evaluate an inventory control from the fleet's use-case tag census.

        NOT `bedrock-agents`, and the difference is the whole point. That evaluator returns
        PASS on `bedrock-agent:ListAgents` coming back non-empty - "7 agents in registry
        (7 prepared)" - which is an existence claim about Bedrock's own control plane. The
        control this source serves (HKMA ART A.3) asks whether there is an up-to-date
        inventory of A.I. use cases APPROVED for deployment, with use of solutions NOT in
        the inventory restricted. Agents existing answers neither limb.

        The census measures the binding between a deployed agent and a REGISTERED use case,
        across both platforms - classic Bedrock agents and AgentCore runtimes, the second
        of which ListAgents cannot see at all. THREE states, never two: bound, untagged,
        and tagged-but-dangling (a tag resolving to no registered use case). The third is
        neither of the first two.

        The restriction limb has no measurement anywhere in AVA, so it is named in the
        evidence rather than omitted, and no arm here can pass.
        """
        start = time.time()
        census, unavailable = self._inventory_census()
        self._track_source(
            "agent-inventory", start, live=census is not None, error=unavailable
        )

        verdict = inventory_verdict(census)
        status = _EVALUATION_STATUS_BY_OUTCOME[verdict.outcome]
        details: Dict[str, object] = {
            "claim": (
                "binding between each deployed agent and a REGISTERED A.I. use case, "
                "across classic Bedrock agents and AgentCore runtimes"
            ),
            "restriction_limb_measured": False,
        }

        if verdict.kind == VERDICT_INVENTORY_NOT_MEASURED:
            details["census_measured"] = False
            details["census_unavailable_reason"] = unavailable
            evidence = (
                f"The governed fleet's use-case inventory census was NOT measured "
                f"({unavailable}), so NEITHER limb of this control is evidenced - this is "
                f"an absence of measurement, not an empty inventory."
                + INVENTORY_RESTRICTION_NOTE
            )
        else:
            details.update({
                "census_measured": True,
                "fleet_total_agents": census.total,
                "agents_in_inventory": census.in_inventory,
                "agents_without_use_case_tag": census.not_in_inventory,
                "agents_with_dangling_use_case_ref": census.dangling,
                # The coverage pair, published structurally so a consumer never has to
                # parse the prose to learn that the three counts above are floors.
                "agents_with_unreadable_use_case_tag": census.unreadable,
                "census_agents_measured": census.measured,
                "census_coverage_complete": census.complete,
            })
            if verdict.kind == VERDICT_INVENTORY_EMPTY_FLEET:
                evidence = (
                    "The governed fleet read answered with zero agents, so there is no "
                    "deployed A.I. use case to inventory and the inventory's completeness "
                    "is not established either way. An inventory mechanism covering an "
                    "empty estate is not evidence that it covers a populated one."
                    + INVENTORY_RESTRICTION_NOTE
                )
            elif verdict.kind == VERDICT_INVENTORY_AGENTS_OUTSIDE:
                evidence = (
                    f"{census.in_inventory} of {census.measured} governed agents whose "
                    f"use-case tag was READ are bound to a registered A.I. use case; "
                    f"{census.not_in_inventory} carry NO use-case tag at all, so they are "
                    f"running outside the inventory - the shadow-A.I. condition this "
                    f"control requires controls over."
                    + inventory_dangling_phrase(census)
                    + inventory_coverage_phrase(census)
                    + " Not shown: whether the inventory records the attributes A.3 "
                    "enumerates (purpose, provider, model, risk classification, lifecycle, "
                    "approval status), nor whether third-party and embedded A.I. outside "
                    "this fleet is inventoried at all."
                    + INVENTORY_RESTRICTION_NOTE
                )
            elif verdict.kind == VERDICT_INVENTORY_PARTIAL_COVERAGE:
                # Explicit arm rather than the `else` below, which asserts that ALL
                # agents are bound. Reaching that sentence with unreadable agents in the
                # fleet would turn an IAM gap into a clean bill of health - the
                # reassuring half of the same fall-through defect that used to produce a
                # confident FAIL from a denial.
                evidence = (
                    f"Every one of the {census.measured} governed agents whose use-case "
                    f"tag could be READ is bound to a registered A.I. use case, and none "
                    f"was found running outside the inventory."
                    + inventory_coverage_phrase(census)
                    + " The inventory limb is therefore NOT evidenced for this fleet: "
                    "the agents that were not measured may or may not be bound, and this "
                    "control cannot be satisfied by the ones that happened to be readable."
                    + INVENTORY_RESTRICTION_NOTE
                )
            else:
                evidence = (
                    f"All {census.total} governed agents are bound to a registered A.I. "
                    f"use case, so the inventory limb is evidenced for this fleet. Not "
                    f"shown: whether the inventory records the attributes A.3 enumerates "
                    f"(purpose, provider, model, risk classification, lifecycle, approval "
                    f"status), nor whether third-party and embedded A.I. outside this "
                    f"fleet is inventoried at all."
                    + INVENTORY_RESTRICTION_NOTE
                )

        status = self._never_pass(
            status, control_id, "agent-inventory",
            "the restriction limb is measured by nothing in AVA",
        )
        return ControlEvaluation(
            controlId=control_id,
            status=status,
            evidence=evidence,
            lastEvaluated=datetime.utcnow(),
            confidence=verdict.confidence,
            source="agent-inventory",
            details=details,
        )

    # ─────────────────── Non-repudiation posture (HKMA-R-4.4) ───────────────────

    def _audit_records(self) -> Tuple[Optional[AuditRecordsPosture], Optional[str]]:
        """The auditable-records inputs from the non-repudiation posture.

        Returns `(posture, None)` when the measurement answered, `(None, reason)` when it
        did not. `live=False` from that service means NOTHING was measured and every one of
        its controls is `cannot_determine`, so treating it as "no immutability control is
        in place" would assert an absence nobody observed.
        """
        try:
            resp = self._audit_posture().get_posture()
        except Exception as e:  # noqa: BLE001 - any posture failure is the same answer
            reason = self._safe_err(e)
            logger.warning("Audit-posture join failed: %s", reason)
            return None, reason

        return derive_audit_records(resp)

    def _evaluate_audit_posture(self, control_id: str) -> ControlEvaluation:
        """Evaluate an auditable-records control from the non-repudiation posture.

        NOT `cloudtrail`. That evaluator returns PASS at confidence 0.95 on a trail being
        active, which is a fact about API logging. The control this source serves (HKMA ART
        R.4.4) is about whether the RECORDS support auditing and outcome tracing, which is
        a question about what is captured and whether it can be altered afterwards. A trail
        existing answers neither.

        `govern_audit_posture_service` measures that properly: 21 non-repudiation controls,
        each by a real configuration read, each publishing the AWS call behind it. The three
        this evaluator leans on hardest are NR-04/05/06 (versioning, a delete-and-overwrite
        denial, Object Lock), because "records exist" and "records cannot be silently
        rewritten" are different claims and only the second makes a record auditable in the
        sense a regulator means.

        A control the posture reported `cannot_determine` appears in neither the met nor
        the absent list - an unmeasured control is not a failed control.

        The lifecycle half (risk-assessment and selection records, testing, approvals,
        deployment records, material changes) is documentation and is returned by no AWS
        read, so no arm here can pass. The frontend checklist's own note on this control
        says the same thing.
        """
        start = time.time()
        records, unavailable = self._audit_records()
        self._track_source(
            "audit-posture", start, live=records is not None, error=unavailable
        )

        verdict = audit_records_verdict(records)
        status = _EVALUATION_STATUS_BY_OUTCOME[verdict.outcome]
        details: Dict[str, object] = {
            "claim": (
                "whether outcome-tracing records exist AND cannot be silently altered, "
                "measured over the non-repudiation control set"
            ),
            "lifecycle_documentation_measured": False,
            "immutability_controls": list(AUDIT_IMMUTABILITY_CONTROLS),
        }

        if verdict.kind == VERDICT_AUDIT_NOT_MEASURED:
            details["posture_measured"] = False
            details["posture_unavailable_reason"] = unavailable
            evidence = (
                f"The non-repudiation posture was NOT measured ({unavailable}), so whether "
                f"outcome-tracing records exist and whether they are tamper-evident are "
                f"both unestablished - neither is observed to be absent."
                + AUDIT_LIFECYCLE_NOTE
            )
        else:
            details.update({
                "posture_measured": True,
                "invocation_logging_status": records.logging_status,
                "immutability_met": list(records.met_immutability),
                "immutability_absent": list(records.absent_immutability),
                "controls_met": records.met,
                "controls_partial": records.partial,
                "controls_not_met": records.not_met,
                "controls_cannot_determine": records.cannot_determine,
            })
            roll_up = audit_roll_up_phrase(records)
            if verdict.kind == VERDICT_AUDIT_LOGGING_UNDETERMINED:
                evidence = (
                    f"Whether Bedrock model invocation logging is enabled could NOT be "
                    f"determined, so whether any outcome-tracing record exists is "
                    f"unestablished - not absent. {roll_up}" + AUDIT_LIFECYCLE_NOTE
                )
            elif verdict.kind == VERDICT_AUDIT_LOGGING_ABSENT:
                evidence = (
                    f"Bedrock model invocation logging is NOT enabled, so the prompts, "
                    f"model versions, configurations and inputs behind a material output "
                    f"are recorded nowhere and outcome tracing is impossible by "
                    f"construction. {roll_up}" + AUDIT_LIFECYCLE_NOTE
                )
            elif verdict.kind == VERDICT_AUDIT_RECORDS_MUTABLE:
                evidence = (
                    f"Bedrock model invocation logging IS enabled, so outcome-tracing "
                    f"records exist. They are NOT tamper-evident - absent: "
                    f"{records.absent_phrase}. A record can therefore be overwritten or "
                    f"deleted without leaving a trace. {roll_up}" + AUDIT_LIFECYCLE_NOTE
                )
            else:
                evidence = (
                    f"Bedrock model invocation logging IS enabled and "
                    f"{len(records.met_immutability)} of "
                    f"{len(AUDIT_IMMUTABILITY_CONTROLS)} immutability controls on the "
                    f"invocation-log bucket are met, so outcome-tracing records exist and "
                    f"are protected against silent alteration. {roll_up}"
                    + AUDIT_LIFECYCLE_NOTE
                )

        status = self._never_pass(
            status, control_id, "audit-posture",
            "the lifecycle documentation half is returned by no AWS read",
        )
        return ControlEvaluation(
            controlId=control_id,
            status=status,
            evidence=evidence,
            lastEvaluated=datetime.utcnow(),
            confidence=verdict.confidence,
            source="audit-posture",
            details=details,
        )

    # ─────────────────── Macie data sensitivity (HKMA-R-5.1) ───────────────────

    def _macie_exposure(self) -> Tuple[Optional[MacieDataExposure], Optional[str]]:
        """Personal-data exposure in the estate's own storage, from Macie.

        Returns `(exposure, None)` when Macie answered live, `(None, reason)` when it did
        not - including the service's own "macie2-partial" case, where the session read
        succeeded and a statistics sub-read did not. A count assembled from a partial read
        is not a fact about the account, and zero findings from a denied call reads as a
        clean estate.

        The invocation-log-sink prefix test happens inside `derive_macie_exposure`, so only
        counts cross back here and the bucket NAME never reaches an evidence string.
        """
        try:
            resp = self._macie().get_data_sensitivity()
        except Exception as e:  # noqa: BLE001 - any Macie failure is the same answer
            reason = self._safe_err(e)
            logger.warning("Macie data-sensitivity join failed: %s", reason)
            return None, reason

        return derive_macie_exposure(resp)

    def _evaluate_macie(self, control_id: str) -> ControlEvaluation:
        """Evaluate a data-governance control from Macie's sensitive-data discovery.

        NOT `glue`. That evaluator returns PASS whenever `get_databases` is non-empty, and
        on the reference estate it passed this control with "1 databases, 1 tables" - the
        one database being `aws:cloudtrail`, a CloudTrail Lake catalogue entry rather than
        a governed data domain, with zero data-quality rulesets behind it. It would have
        passed identically on an empty account that had once enabled CloudTrail Lake.

        The control this source serves (HKMA ART R.5.1) requires that personal-data
        exposure be MINIMISED through masking or pseudonymous identifiers, so the question
        is whether unmasked personal data is sitting in the estate's own storage. That is
        what Macie classification findings answer.

        THE FINDINGS ARE THE VERDICT, NOT THE PREREQUISITE. A measured positive here is a
        measured control FAILURE - the rare case in this file where the honest verdict is a
        FAIL on direct evidence rather than a partial on absent evidence.

        The guardrail PII census that the auto-detect path adds as ENRICHMENT is omitted
        here: it never decides the verdict, and this path is a synchronous read behind a
        page interaction. The two paths therefore reach the same status and confidence from
        the same inputs; this one's evidence sentence is shorter.
        """
        start = time.time()
        exposure, unavailable = self._macie_exposure()
        self._track_source("macie", start, live=exposure is not None, error=unavailable)

        verdict = macie_verdict(exposure)
        status = _EVALUATION_STATUS_BY_OUTCOME[verdict.outcome]
        details: Dict[str, object] = {
            "claim": (
                "whether unmasked personal or confidential data is present in the "
                "estate's own S3 storage, as discovered by Macie"
            ),
            "approved_data_use_and_contractual_limbs_measured": False,
        }

        if verdict.kind == VERDICT_MACIE_NOT_MEASURED:
            details["exposure_measured"] = False
            details["exposure_unavailable_reason"] = unavailable
            evidence = (
                f"Macie did NOT answer ({unavailable}), so the presence or absence of "
                f"unmasked personal data in the estate's storage is unmeasured - not "
                f"clean." + MACIE_SCOPE_NOTE
            )
        else:
            details.update({
                "exposure_measured": True,
                "macie_status": exposure.status,
                "classification_findings": exposure.classification_findings,
                "affected_buckets": exposure.affected_buckets,
                "top_sensitive_types": list(exposure.top_types[:3]),
                "sampled_findings": exposure.sampled_total,
                # A COUNT, never the bucket name. See core/hkma_art_verdicts.py.
                "sampled_findings_in_own_invocation_log_sink": exposure.sampled_in_own_sink,
            })
            if verdict.kind == VERDICT_MACIE_DISCOVERY_NOT_RUNNING:
                evidence = (
                    f"Macie is reachable but its session status is "
                    f"{exposure.status or 'not reported'} rather than ENABLED, so no "
                    f"sensitive-data discovery is running over the data this estate uses "
                    f"and the presence or absence of unmasked personal data is UNKNOWN "
                    f"rather than clean." + MACIE_SCOPE_NOTE
                )
            elif verdict.kind == VERDICT_MACIE_UNMASKED_DATA_FOUND:
                evidence = (
                    f"Macie is ENABLED and has {exposure.classification_findings} "
                    f"sensitive-data finding(s) across {exposure.affected_buckets} "
                    f"bucket(s), so personal or confidential data is present UNMASKED in "
                    f"the estate's storage. R.5.1 requires minimisation of personal-data "
                    f"exposure through masking or pseudonymous identifiers, and this is "
                    f"direct evidence against that."
                    + macie_types_phrase(exposure)
                    + macie_own_sink_phrase(exposure)
                    + MACIE_SCOPE_NOTE
                )
            else:
                evidence = (
                    "Macie is ENABLED and reports no sensitive-data findings, so discovery "
                    "is running and located no unmasked personal data in what it scanned. "
                    "That is the absence of a finding, not evidence of data governance: it "
                    "says nothing about which data types are approved for which purposes, "
                    "and Macie's own coverage depends on which buckets its classification "
                    "jobs reach." + MACIE_SCOPE_NOTE
                )

        status = self._never_pass(
            status, control_id, "macie",
            "the approved-data-use and contractual limbs are returned by no AWS read",
        )
        return ControlEvaluation(
            controlId=control_id,
            status=status,
            evidence=evidence,
            lastEvaluated=datetime.utcnow(),
            confidence=verdict.confidence,
            source="macie",
            details=details,
        )

    # ══════════ AWS RAI Lens: the eight-dimension Responsible-AI posture ══════════

    def _rai_signals(self) -> Tuple[Optional[Dict[str, RaiSignalView]], Optional[str]]:
        """The RAI posture's signals, indexed by id.

        Returns `(views, None)` when the posture answered live, `(None, reason)` when it
        did not. A reason rather than an empty map, for the same argument every join in
        this file makes: an empty map and a map full of measured zeros are opposite
        findings, and only the second is a fact about the account.

        Broad `except` on purpose: whatever went wrong, the honest answer is "this
        control's measurement did not answer", which is non-passing, rather than a 500 on
        a batch whose other controls are unaffected. Masked because a boto3 AccessDenied
        quotes the caller's own role ARN and this reason reaches both `evidence` and
        `SourceStatus.error`.
        """
        try:
            resp = self._rai_posture().get_posture()
        except Exception as e:  # noqa: BLE001 - any posture failure is the same answer
            reason = self._safe_err(e)
            logger.warning("RAI posture join failed: %s", reason)
            return None, reason

        return derive_rai_signals(resp)

    def _evaluate_rai_posture(self, control_id: str) -> ControlEvaluation:
        """Evaluate ONE NAMED AWS RAI Lens control from the measured RAI posture.

        THE ONLY EVALUATOR IN THIS FILE THAT DISPATCHES ON `control_id`. The other eleven
        answer a source: each runs one read and stamps one verdict onto whichever control
        named it, which is how a single `bedrock-agent:ListAgents` result came to pass
        "model inventory maintained", "foundation model versioning" and "kill switch
        available" on the identical string "7 agents in registry". This one looks the
        control up in the shared registry, which names ONE grading signal for it, and
        returns `UNKNOWN` for a control it has no claim for rather than answering from
        whatever the source returned.

        `UNKNOWN` is the correct answer there, not an error and not a verdict: the
        frontend's `resolveVerdict` maps it to no-verdict, so the row keeps the status it
        already had and renders a "No verdict" chip instead of a measurement. Declaring
        this source on a thirteenth control therefore changes nothing until a claim for
        that control exists — the inverse of the failure mode that put 64 off-point
        declarations in the catalog.

        The verdict, the confidence and the evidence sentence all come from
        `core.rai_control_verdicts`, which `govern_compliance_service.run_auto_detection`
        also uses to PERSIST this same verdict. The two produce byte-identical evidence
        from one posture response, pinned by tests/test_govern_rai_control_join.py — the
        contradiction being prevented is a green PASS beside a stored FAIL on one screen.

        NO CLAIM CAN PASS, and that is a conclusion: every one has a limb no AWS read
        returns, named in its own `gap_note`. The shared ladder guards its own passing arm
        and this method re-checks the MAPPED status, because an edit to
        `_EVALUATION_STATUS_BY_OUTCOME` would be invisible to the ladder's guard.
        """
        start = time.time()
        claim = CLAIMS_BY_CONTROL.get(control_id)

        if claim is None:
            # Deliberately NOT a verdict and NOT an AWS call. Nothing is read, so nothing
            # is tracked as a source either - recording a live source here would let an
            # unmeasurable control contribute to the response's `live` flag.
            known = ", ".join(sorted(CLAIMS_BY_CONTROL))
            logger.info(
                "rai-posture has no claim for control %s; returning no verdict", control_id
            )
            return ControlEvaluation(
                controlId=control_id,
                status=EvaluationStatus.UNKNOWN,
                evidence=(
                    f"The RAI posture evaluator has no measurement for {control_id}, so it "
                    f"returns no verdict rather than answering this control from whichever "
                    f"read the source happens to make. It evaluates exactly these controls, "
                    f"each from one named grading signal: {known}. The other 23 AWS RAI Lens "
                    f"controls are board strategy, policy alignment, protected-attribute "
                    f"documentation, inclusive design, human oversight, escalation paths and "
                    f"tested runbooks - process and documentation facts that no AWS read "
                    f"returns."
                ),
                lastEvaluated=datetime.utcnow(),
                confidence=0.0,
                source=RAI_AUTODETECT_SOURCE,
                details={"claim": None, "controls_evaluable": sorted(CLAIMS_BY_CONTROL)},
            )

        views, unavailable = self._rai_signals()
        self._track_source(
            RAI_AUTODETECT_SOURCE, start, live=views is not None, error=unavailable
        )

        view = views.get(claim.signal_id) if views is not None else None
        context_views = (
            [views.get(cid) for cid in claim.context_signal_ids]
            if views is not None
            else []
        )
        verdict = rai_control_verdict(claim, view)
        status = _EVALUATION_STATUS_BY_OUTCOME[verdict.outcome]

        details = rai_claim_details(claim, view, context_views)
        if views is None:
            # The posture itself did not answer. Published as the reason rather than folded
            # into the signal's own "did not answer", because the two are different facts.
            details["posture_measured"] = False
            details["posture_unavailable_reason"] = unavailable
        else:
            details["posture_measured"] = True

        evidence = rai_evidence(claim, view, context_views, verdict)
        if views is None and verdict.kind in (
            VERDICT_RAI_NOT_MEASURED,
            VERDICT_RAI_SIGNAL_ABSENT,
            VERDICT_RAI_SIGNAL_NOT_GRADING,
        ):
            evidence = (
                f"The RAI posture read did not answer ({unavailable}), so this control's "
                f"measurement is unavailable rather than zero. " + evidence
            )

        status = self._never_pass(
            status, control_id, RAI_AUTODETECT_SOURCE,
            f"{claim.control_id} has a limb no AWS read returns: {claim.gap_note.strip()}",
        )
        return ControlEvaluation(
            controlId=control_id,
            status=status,
            evidence=evidence,
            lastEvaluated=datetime.utcnow(),
            confidence=verdict.confidence,
            source=RAI_AUTODETECT_SOURCE,
            details=details,
        )

    # ───────────────── AI monitoring posture (HKMA-R-4.2) ─────────────────

    def _evaluate_ai_monitoring(self, control_id: str) -> ControlEvaluation:
        """Evaluate an on-going-monitoring control from the AI-SCOPED alarm census.

        NOT `cloudwatch`, and the difference is the entire reason this evaluator exists.
        `_evaluate_cloudwatch` never reads `control_id` and returns PASS at 0.85 whenever
        `total_alarms > 0`. Measured on this account on 2026-10-28, it answered HKMA-R-4.2
        with "76 CloudWatch alarms configured; Bedrock metrics being collected" as a
        measured PASS, while the stored attestation for the same control read FAIL with a
        note ending "This control can therefore never be passed from here". ZERO of those
        76 alarms watch an A.I./agent namespace, so the raw count was carrying the whole
        verdict.

        R.4.2 has two limbs and the raw alarm count answers neither: monitoring tailored to
        the A.I. use case, and - explicitly, for A.I. that TAKES ACTIONS - oversight of the
        entire process including the intermediate steps. The second is unreachable from any
        alarm read, because an alarm fires on an aggregated metric series while an
        intermediate step is a span. So no arm here can pass.

        The fleet size is joined only to give the alarm count a denominator, and is
        EXCLUDED rather than zeroed when the fleet does not answer.
        """
        start = time.time()
        alarms = None
        unavailable = None
        truncated = False
        try:
            cw = self._get_client("cloudwatch")
            # The same bounded single page the scanner takes. `truncated` is carried into
            # the evidence rather than dropped, so "76 alarms" and "at least 76 alarms"
            # stay distinguishable - a cap that bites turns every count below into a floor.
            resp = cw.describe_alarms(MaxRecords=100)
            alarms = list(resp.get("MetricAlarms", [])) + list(
                resp.get("CompositeAlarms", [])
            )
            truncated = bool(resp.get("NextToken"))
            self._track_source("ai-monitoring", start, live=True)
        except (ClientError, BotoCoreError) as e:
            unavailable = self._safe_err(e)
            self._track_source("ai-monitoring", start, live=False, error=unavailable)

        # The fleet denominator is independent of the alarm read: a failed fleet read must
        # not turn a measured alarm census into an unmeasured one, and vice versa.
        fleet_total = None
        census, _fleet_unavailable = self._inventory_census()
        if census is not None:
            fleet_total = census.total

        posture, derive_reason = derive_monitoring_posture(
            alarms, fleet_total=fleet_total, truncated=truncated
        )
        verdict = monitoring_verdict(posture)
        status = _EVALUATION_STATUS_BY_OUTCOME[verdict.outcome]
        details: Dict[str, object] = {
            "claim": (
                "monitoring tailored to the A.I. use case, and oversight of the entire "
                "process including intermediate steps for A.I. that takes actions"
            ),
            "intermediate_step_oversight_measured": False,
        }

        if verdict.kind == VERDICT_MONITORING_NOT_MEASURED:
            details["alarms_measured"] = False
            details["alarms_unavailable_reason"] = unavailable or derive_reason
            evidence = (
                f"CloudWatch alarms were NOT read ({unavailable or derive_reason}), so "
                f"NEITHER limb of this control is evidenced - an absence of measurement, "
                f"not an absence of monitoring."
                + MONITORING_INTERMEDIATE_STEP_NOTE
            )
        else:
            details.update({
                "alarms_measured": True,
                "alarms_total": posture.total,
                "alarms_on_ai_namespace": posture.ai,
                "alarms_on_agentcore_namespace": posture.agentcore,
                "fleet_total_agents": posture.fleet_total,
                "alarm_page_truncated": posture.truncated,
            })
            scope = monitoring_scope_phrase(posture)
            estate = monitoring_estate_phrase(posture)
            if verdict.kind == VERDICT_MONITORING_NO_AI_ALARM:
                evidence = (
                    f"{scope}, so NO on-going monitoring of the A.I. estate is evidenced "
                    f"- neither of this control's two limbs.{estate} The generic "
                    f"CloudWatch existence check passed this control on the raw alarm "
                    f"count, which an alarm on an unrelated resource satisfies."
                )
            elif verdict.kind == VERDICT_MONITORING_AGENTCORE_PRESENT:
                evidence = (
                    f"{scope}, and {posture.agentcore} of them watch an AgentCore runtime "
                    f"namespace, so agent-level monitoring is configured.{estate}"
                )
            else:
                evidence = (
                    f"{scope}, so a metric threshold on an A.I. system exists and the "
                    f"final-outcome limb has some evidence. NO alarm watches an AgentCore "
                    f"runtime namespace, so nothing here speaks to the control's explicit "
                    f"requirement to cover A.I. that TAKES ACTIONS.{estate}"
                )
            evidence += monitoring_allowlist_phrase() + MONITORING_INTERMEDIATE_STEP_NOTE

        status = self._never_pass(
            status, control_id, "ai-monitoring",
            "intermediate-step oversight is not reachable from an alarm read",
        )
        return ControlEvaluation(
            controlId=control_id,
            status=status,
            evidence=evidence,
            lastEvaluated=datetime.utcnow(),
            confidence=verdict.confidence,
            source="ai-monitoring",
            details=details,
        )

    # ───────────── Testing and validation assurance (HKMA-R-4.1) ─────────────

    def _testing_assurance(self) -> Tuple[Optional[TestingAssurance], Optional[str]]:
        """The R.4.1 inputs from the resilience-assurance posture.

        Broad `except` on purpose, like every other join here: whatever went wrong, the
        honest answer is "testing assurance was not measured", which is non-passing, rather
        than a 500 on a batch whose other controls are unaffected.
        """
        try:
            resp = self._resilience().get_resilience_assurance()
        except Exception as e:  # noqa: BLE001 - any failure is the same answer here
            reason = self._safe_err(e)
            logger.warning("Resilience-assurance join failed: %s", reason)
            return None, reason

        return derive_testing_assurance(resp)

    def _evaluate_testing_assurance(self, control_id: str) -> ControlEvaluation:
        """Evaluate an end-to-end-testing control from AWS-side testing attestations.

        Three sub-limbs, each its own AWS read: Fault Injection Service for the control's
        "stressed conditions", the Well-Architected Tool for "independent validation", and
        Resilience Hub for whether recovery was ever assessed end to end.

        THE THING THIS MUST NOT CLAIM is that nothing is tested. A team testing every
        release in a CI pipeline, a notebook or a staging account leaves no trace in any of
        those three services, so a measured zero here is a finding about three specific AWS
        attestations being absent and not about testing in general. That is why the FAIL arm
        sits at 0.6 rather than 0.8 and why `TESTING_SCOPE_NOTE` is on every arm.
        """
        start = time.time()
        assurance, unavailable = self._testing_assurance()
        self._track_source(
            "testing-assurance", start, live=assurance is not None, error=unavailable
        )

        verdict = testing_verdict(assurance)
        status = _EVALUATION_STATUS_BY_OUTCOME[verdict.outcome]
        details: Dict[str, object] = {
            "claim": (
                "AWS-side evidence of stressed-condition testing, independent validation, "
                "and recovery assessed end to end, before deployment and before material "
                "changes"
            ),
            "functional_testing_measured": False,
            "acceptance_criteria_measured": False,
        }

        if verdict.kind == VERDICT_TESTING_NOT_MEASURED:
            details["assurance_measured"] = False
            details["assurance_unavailable_reason"] = unavailable
            evidence = (
                f"The testing and validation assurance read did NOT answer "
                f"({unavailable}), so no sub-limb of this control is evidenced - an "
                f"absence of measurement, not an absence of testing."
                + TESTING_SCOPE_NOTE
            )
        else:
            details.update({
                "assurance_measured": True,
                "sub_limbs_measured": assurance.limbs_measured,
                "sub_limbs_total": len(TESTING_LIMB_REQUIREMENTS),
                "sub_limb_coverage_complete": assurance.complete,
                "fis_experiment_templates": assurance.experiment_templates,
                "fis_experiments_run": assurance.experiments_run,
                "well_architected_workloads": assurance.workloads,
                "well_architected_reviewed_workloads": assurance.reviewed_workloads,
                "resilience_hub_assessments": assurance.resilience_assessments,
            })
            measured = testing_measured_phrase(assurance)
            coverage = testing_coverage_phrase(assurance)
            if verdict.kind == VERDICT_TESTING_NONE_EVIDENCED:
                evidence = (
                    f"{measured} All three sub-limbs answered and ALL THREE are measured "
                    f"zeros, so there is no AWS-attested stressed-condition test, no "
                    f"independent Well-Architected review and no end-to-end recovery "
                    f"assessment of anything in this account."
                )
            elif verdict.kind == VERDICT_TESTING_PARTIAL_LIMBS:
                evidence = (
                    f"{measured} Every sub-limb that could be READ found nothing, and at "
                    f"least one could not be read at all, so the absence is established "
                    f"only for what was measured and must not be read over the whole "
                    f"control.{coverage}"
                )
            else:
                evidence = (
                    f"{measured} At least one testing or validation artefact EXISTS, so "
                    f"this control has partial AWS-side evidence. An artefact existing is "
                    f"not a passing test: nothing here reads a result, an acceptance "
                    f"criterion, or who accepted the residual risk.{coverage}"
                )
            evidence += TESTING_SCOPE_NOTE

        status = self._never_pass(
            status, control_id, "testing-assurance",
            "acceptance criteria and residual-risk acceptance are documentation",
        )
        return ControlEvaluation(
            controlId=control_id,
            status=status,
            evidence=evidence,
            lastEvaluated=datetime.utcnow(),
            confidence=verdict.confidence,
            source="testing-assurance",
            details=details,
        )

    # ───────────── Kill-switch containment (HKMA-R-4.3) ─────────────

    def _killswitch_containment(
        self,
    ) -> Tuple[Optional[KillSwitchContainment], Optional[str]]:
        """The R.4.3 inputs: simulated armability plus the control-action log.

        The armability probe is read through the SHARED cache key the two posture surfaces
        use, so this control cannot publish a different armability than the posture does on
        the same screen. The control-action feed is independent and optional: an unreadable
        log drops the exercise limb and never becomes "never armed".

        Function-local import, deliberately. `govern_agent_killswitch_service` is a control
        ACTION module whose closure this read-only path has no reason to pull in at import
        time, and keeping it local also keeps the acyclicity argument short.
        """
        try:
            from services.govern_agent_killswitch_service import (
                cached_fleet_killswitch_armability,
            )

            result, reason = cached_fleet_killswitch_armability(self.region)
        except Exception as e:  # noqa: BLE001 - any failure is the same answer here
            reason = self._safe_err(e)
            logger.warning("Kill-switch armability join failed: %s", reason)
            return None, reason

        if result is None:
            return None, reason

        return derive_killswitch_containment(result, self._control_action_feed())

    def _evaluate_killswitch(self, control_id: str) -> ControlEvaluation:
        """Evaluate a response-and-recovery control from measured containment capability.

        TWO INDEPENDENT MEASUREMENTS. Whether this deployment CAN contain an agent, by
        simulating `iam:SimulatePrincipalPolicy` per distinct execution role, read-only; and
        whether it ever HAS, from the durable control-action log. Armability says nothing
        about exercise and exercise says nothing about coverage, so both are reported and
        neither is allowed to stand in for the other.

        NO ARM CAN PASS, for three separate reasons any one of which would be enough: the
        deny list omits four Bedrock actions and every non-Bedrock action the role retains;
        the control's other limb - credible fallback and recovery arrangements for
        severe-but-plausible scenarios including third-party failures - is unmeasured here;
        and HKMA incident reporting has no measurement anywhere in the product.
        """
        start = time.time()
        containment, unavailable = self._killswitch_containment()
        self._track_source(
            "agent-killswitch", start, live=containment is not None, error=unavailable
        )

        verdict = killswitch_verdict(containment)
        status = _EVALUATION_STATUS_BY_OUTCOME[verdict.outcome]
        details: Dict[str, object] = {
            "claim": (
                "whether this deployment can contain a governed agent, measured by "
                "simulating the IAM action that arming requires, and whether it ever has"
            ),
            "fallback_and_recovery_measured": False,
            "incident_reporting_measured": False,
        }

        if verdict.kind == VERDICT_KILLSWITCH_NOT_MEASURED:
            details["armability_measured"] = False
            details["armability_unavailable_reason"] = unavailable
            evidence = (
                f"Kill-switch armability was NOT measured ({unavailable}), so whether "
                f"this deployment could contain an agent is UNKNOWN rather than false. An "
                f"unrun probe is not an unarmable switch."
                + KILLSWITCH_APPLICABILITY_NOTE
                + KILLSWITCH_SCOPE_NOTE
            )
        else:
            details.update({
                "armability_measured": True,
                "fleet_armable": containment.armable,
                "roles_probed": containment.roles_probed,
                "roles_discovered": containment.roles_discovered,
                "agents_discovered": containment.agents_discovered,
                "roles_proven_armable": containment.roles_armable,
                "roles_proven_not_armable": containment.roles_not_armable,
                "roles_undetermined": containment.roles_undetermined,
                "roles_default_service_role_only": containment.roles_default_service_only,
                "exercise_measured": containment.exercise_measured,
                "control_action_records": containment.records_total,
                "control_action_records_are_floors": containment.record_counts_are_floors,
            })
            coverage = killswitch_coverage_phrase(containment)
            exercise = killswitch_exercise_phrase(containment)
            if verdict.kind == VERDICT_KILLSWITCH_ROLE_NOT_ARMABLE:
                evidence = (
                    f"At least one dedicated execution role is PROVEN NOT armable, so "
                    f"there is a governed agent this deployment could not contain during "
                    f"an incident - the finding even though other roles are armable. "
                    f"{coverage}{exercise}"
                )
            elif verdict.kind == VERDICT_KILLSWITCH_COVERAGE_UNPROVEN:
                evidence = (
                    f"FLEET armability is UNKNOWN rather than true: some roles are proven "
                    f"armable and at least one could not be determined or was never "
                    f"reached. Partial coverage is not coverage. {coverage}{exercise}"
                )
            elif verdict.kind == VERDICT_KILLSWITCH_ARMABLE_AND_EXERCISED:
                evidence = (
                    f"Every dedicated execution role the fleet has was probed and is "
                    f"proven armable, AND the switch has been exercised. "
                    f"{coverage}{exercise}"
                )
            else:
                evidence = (
                    f"Every dedicated execution role the fleet has was probed and is "
                    f"proven armable, so the containment CAPABILITY is evidenced. "
                    f"{coverage}{exercise}"
                )
            evidence += KILLSWITCH_APPLICABILITY_NOTE + KILLSWITCH_SCOPE_NOTE

        status = self._never_pass(
            status, control_id, "agent-killswitch",
            "the deny list is partial, the fallback limb is unmeasured, and incident "
            "reporting is measured by nothing",
        )
        return ControlEvaluation(
            controlId=control_id,
            status=status,
            evidence=evidence,
            lastEvaluated=datetime.utcnow(),
            confidence=verdict.confidence,
            source="agent-killswitch",
            details=details,
        )

    # ───────────── Owner accountability (HKMA-A-2) ─────────────

    def _owner_accountability(self) -> Tuple[Optional[OwnerAccountability], Optional[str]]:
        """The A-2 inputs from the Identity Center accountability measurement."""
        try:
            resp = self._identity_center().get_accountability()
        except Exception as e:  # noqa: BLE001 - any failure is the same answer here
            reason = self._safe_err(e)
            logger.warning("Owner-accountability join failed: %s", reason)
            return None, reason

        return derive_owner_accountability(resp)

    def _evaluate_owner_accountability(self, control_id: str) -> ControlEvaluation:
        """Evaluate an accountability control by resolving declared owners to identities.

        A USE-CASE ID IS NOT A NAMED OWNER AND A DECLARED STRING IS NOT A PERSON, which is
        the distinction this evaluator exists to hold. An owner IS recorded per agent - the
        fleet model carries a business owner and a technical owner separately - so the
        question is not whether the field exists but whether what is in it denotes anybody.
        This joins those declarations against IAM Identity Center, the one authoritative
        directory of humans AWS exposes, matching EXACTLY and applying no role-title
        heuristic because no AWS API exposes such a link.

        FOUR OF THIS CONTROL'S SIX LIMBS ARE NOT MEASURED and are named rather than
        omitted: the owner defining the system's authority, risk-based intervention
        triggers, reviewers' authority to stop, and assurance obtained through testing. So
        the ceiling is 0.5 and no arm can pass.
        """
        start = time.time()
        ownership, unavailable = self._owner_accountability()
        self._track_source(
            "owner-accountability", start, live=ownership is not None, error=unavailable
        )

        verdict = owner_accountability_verdict(ownership)
        status = _EVALUATION_STATUS_BY_OUTCOME[verdict.outcome]
        details: Dict[str, object] = {
            "claim": (
                "whether the owner declared for each deployed A.I. use case resolves to a "
                "real identity in the institution's directory"
            ),
            "authority_definition_measured": False,
            "intervention_trigger_measured": False,
            "authority_to_stop_measured": False,
            "assurance_through_testing_measured": False,
        }

        if verdict.kind == VERDICT_ACCOUNTABILITY_NOT_MEASURED:
            details["ownership_measured"] = False
            details["ownership_unavailable_reason"] = unavailable
            evidence = (
                f"Declared ownership could NOT be resolved ({unavailable}), so whether "
                f"any deployed use case has an accountable owner is unestablished - not "
                f"absent. A missing directory is not an absence of owners."
                + ACCOUNTABILITY_SCOPE_NOTE
            )
        else:
            details.update({
                "ownership_measured": True,
                "fleet_total_agents": ownership.fleet_total,
                "owners_declared": ownership.declared,
                "owners_resolvable": ownership.resolvable,
                "owners_not_resolvable": ownership.not_resolvable,
                "owners_unmeasurable": ownership.unmeasurable,
                "owners_measured": ownership.measured,
                "distinct_owner_values": ownership.distinct_owner_values,
                "directory_match_keys": ownership.directory_match_keys,
                "technical_owners_resolvable": ownership.technical_owner_resolvable,
            })
            method = accountability_method_phrase(ownership)
            coverage = accountability_coverage_phrase(ownership)
            granularity = accountability_granularity_phrase(ownership)
            if verdict.kind == VERDICT_ACCOUNTABILITY_UNRESOLVABLE:
                evidence = (
                    f"{method} NOT ONE declared owner resolves to an identity, so the "
                    f"owner field is filled in and names nobody the directory knows. The "
                    f"accountability this control requires is ASSERTED and not "
                    f"evidenced.{granularity}{coverage}"
                )
            elif verdict.kind == VERDICT_ACCOUNTABILITY_PARTIALLY_RESOLVABLE:
                evidence = (
                    f"{method} Some declared owners resolve and some do not, so "
                    f"accountability is evidenced for part of the estate only - and this "
                    f"control is about EACH deployed use case having an owner, which a "
                    f"subset does not satisfy.{granularity}{coverage}"
                )
            else:
                evidence = (
                    f"{method} Every declared owner that was read resolves to a directory "
                    f"identity, so the assignment limb is evidenced for this "
                    f"fleet.{granularity}{coverage}"
                )
            evidence += ACCOUNTABILITY_SCOPE_NOTE

        status = self._never_pass(
            status, control_id, "owner-accountability",
            "four of six limbs - authority definition, intervention triggers, authority "
            "to stop, assurance through testing - are not AWS reads",
        )
        return ControlEvaluation(
            controlId=control_id,
            status=status,
            evidence=evidence,
            lastEvaluated=datetime.utcnow(),
            confidence=verdict.confidence,
            source="owner-accountability",
            details=details,
        )

    # ───────────── Third-party dependency risk (HKMA-R-5.2) ─────────────

    def _third_party_risk(self) -> Tuple[Optional[ThirdPartyRisk], Optional[str]]:
        """Three of R.5.2's four risks, from THREE surfaces rather than one.

        READING ONLY `/govern/models/continuity` WOULD BE WRONG AND WOULD LOOK RIGHT. That
        endpoint reports `limbs_measured: 3 of 4`, but its four fields are serving /
        failover / substitutability / exit, and serving (region fan-out) and failover
        (router fallback) are BOTH the CONTINUITY word. It carries no concentration field at
        all, while its own `limbs_total` description names concentration - which is how the
        mistake survives inspection. Concentration lives on the invocations surface.

        Each surface is joined independently, so one failure drops ONE of the regulator's
        words rather than silencing the control.
        """
        concentration = None
        continuity = None
        artifact = None

        try:
            # 24h, matching `GET /govern/invocations/aggregates`'s own default, so this
            # read shares that surface's 300s cache entry rather than opening a second
            # Logs Insights query over a different window. A different `hours` here would
            # be a different cache key AND a different denominator for the same share.
            concentration = getattr(
                self._invocations().get_invocation_aggregates(
                    hours=_CONCENTRATION_WINDOW_HOURS
                ),
                "usage_concentration",
                None,
            )
        except Exception as e:  # noqa: BLE001 - one surface down drops one word
            logger.warning("Vendor-concentration join failed: %s", self._safe_err(e))

        try:
            continuity = self._models().get_model_continuity()
        except Exception as e:  # noqa: BLE001
            logger.warning("Model-continuity join failed: %s", self._safe_err(e))

        try:
            artifact = getattr(
                self._resilience().get_resilience_assurance(), "aws_artifact", None
            )
        except Exception as e:  # noqa: BLE001
            logger.warning("Compliance-report join failed: %s", self._safe_err(e))

        return derive_third_party_risk(concentration, continuity, artifact)

    def _evaluate_third_party_risk(self, control_id: str) -> ControlEvaluation:
        """Evaluate the third-party dependency control against the four risks it names.

        R.5.2 asks for an assessment of "concentration, continuity, substitutability and
        exit risks". Three are measurable here and EXIT IS NOT - `ExitContinuity.measured`
        is hard-wired False because an exit strategy is a contractual artefact in a
        vendor-management system of record, none is connected, and no Bedrock or Marketplace
        Catalog operation exposes one. It is reported as NOT ASSESSED and never as zero,
        because a zero reads as an absence of exit risk.

        The evidence names all four words every time, including the ones that were not
        measured, because "3 of 4 limbs" is a number a reader cannot audit.
        """
        start = time.time()
        risk, unavailable = self._third_party_risk()
        self._track_source(
            "third-party-risk", start, live=risk is not None, error=unavailable
        )

        verdict = third_party_verdict(risk)
        status = _EVALUATION_STATUS_BY_OUTCOME[verdict.outcome]
        details: Dict[str, object] = {
            "claim": (
                "the concentration, continuity and substitutability of this estate's "
                "dependence on third-party A.I. providers"
            ),
            "exit_risk_measurable": False,
            "due_diligence_performed_measured": False,
            "contractual_safeguards_measured": False,
        }

        if verdict.kind == VERDICT_THIRD_PARTY_NOT_MEASURED:
            details["risks_measured"] = 0
            details["risk_unavailable_reason"] = unavailable
            evidence = (
                f"None of the three measurable third-party risks could be read "
                f"({unavailable}), so this control is unassessed rather than satisfied. "
                f"Not one of concentration, continuity or substitutability has a number."
                + THIRD_PARTY_SCOPE_NOTE
            )
        else:
            details.update({
                "risks_measured": risk.risks_measured,
                "risks_total": len(THIRD_PARTY_RISKS),
                "risks_unmeasured": list(risk.unmeasured_risk_names),
                "concentration_measured": risk.concentration_measured,
                "continuity_measured": risk.continuity_measured,
                "substitutability_measured": risk.substitutability_measured,
                "top_provider_share_pct": risk.top_share_pct,
                "concentration_tier": risk.concentration_tier,
                "attributed_invocations": risk.attributed_invocations,
                "cross_vendor_fallbacks": risk.cross_vendor_fallbacks,
                "legacy_models": risk.legacy_models,
                "models_with_end_of_life_date": risk.models_with_eol,
                "compliance_reports_available": risk.artifact_reports,
            })
            risks = third_party_risks_phrase(risk)
            diligence = third_party_due_diligence_phrase(risk)
            if verdict.kind == VERDICT_THIRD_PARTY_CONCENTRATED:
                evidence = (
                    f"Vendor concentration is at the CRITICAL tier on measured usage, "
                    f"which is a direct finding against the first of the four risks this "
                    f"control names. {risks}{diligence}"
                )
            elif verdict.kind == VERDICT_THIRD_PARTY_PARTIAL:
                evidence = (
                    f"Only {risk.risks_measured} of the three measurable risks answered, "
                    f"so this control is partly assessed and the unmeasured words are "
                    f"named rather than assumed benign. {risks}{diligence}"
                )
            else:
                evidence = (
                    f"All three measurable risks answered and none shows a critical-tier "
                    f"concentration. {risks}{diligence}"
                )
            evidence += THIRD_PARTY_SCOPE_NOTE

        status = self._never_pass(
            status, control_id, "third-party-risk",
            "exit risk is not measurable from AWS and the contractual limbs are not AWS "
            "reads",
        )
        return ControlEvaluation(
            controlId=control_id,
            status=status,
            evidence=evidence,
            lastEvaluated=datetime.utcnow(),
            confidence=verdict.confidence,
            source="third-party-risk",
            details=details,
        )
