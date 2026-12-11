"""Guardrail EFFICACY: did a guardrail actually fire, not does one exist.

EFFICACY IS NOT COVERAGE, AND THIS MODULE CLAIMS ONLY THE FIRST
==============================================================

Every existing guardrail surface in this repo answers a configuration question.
`/govern/guardrails/list` reports what is configured; `/govern/pii/posture` reports
which PII entity types carry which action; `/govern/guardrails/telemetry` reports
CloudWatch `InvocationsIntervened`, which is 0 for a perfect guardrail nobody sent
anything to AND 0 for a guardrail with no policy. None of them can say that a
guardrail WORKS, because configuration cannot be executed and an event count cannot
distinguish silence from absence.

`bedrock-runtime:ApplyGuardrail` can: it runs the real policy over a known string and
returns the assessment. That is what this module models.

It is still only half the claim. A guardrail that fires perfectly while protecting
nothing is a gap, and on this estate that is the measured situation: 0 of 7 readable
agents have a guardrail attached, and 31 of 38 agents cannot be read at all. So
`efficacy` and `coverage` are kept as separate fields in separate responses and are
never multiplied into a single reassuring percentage. Read this response next to
per-agent attachment, not instead of it.

THE AMBIGUOUS `NONE`, WHICH IS THE WHOLE REASON FOR THE OUTCOME ENUM
====================================================================

ApplyGuardrail's top-level `action` is `NONE` or `GUARDRAIL_INTERVENED`. For a filter
whose configured action is `NONE`, `action: NONE` comes back whether the filter
scored the text as a violation or never looked at it. The two cases are
indistinguishable from that field, so reading `action: NONE` as "the probe passed" is
a fabricated pass - and on this estate it would be fabricated SEVEN times, because
every guardrail's contextual-grounding filter either sets `action: NONE` explicitly
(1 of 7) or omits the optional `action` entirely (6 of 7).

So the outcome is a five-valued enum, not a boolean, and the three buckets are:

    fired + did_not_fire == measured
    measured + unmeasured == total

  FIRED                     the guardrail intervened AND the asserted policy reports
                            `detected` with an acting per-filter action. The only
                            outcome that supports "this control works".
  DID_NOT_FIRE              the filter is configured to act and did not. A FINDING -
                            counted in the denominator, never hidden.
  UNMEASURABLE_NONE_ACTION  the asserted filter's resolved action is NONE, so no
                            amount of detection could produce an intervention and
                            `action: NONE` carries no information. UNMEASURED: out of
                            both numerator and denominator. Never a pass.
  NOT_CONFIGURED            the guardrail has no such policy. There is nothing to
                            test, which is a configuration fact and not an efficacy
                            one. UNMEASURED.
  NOT_EXERCISED             the policy IS configured, but the hard-coded corpus cannot
                            match it — a word policy whose denied phrases are not in
                            the probe text. UNMEASURED, and the honest cost of a fixed
                            corpus: the alternative is generating the probe from the
                            target's own configuration, which can only ever agree with
                            it. No billable call is made for these.
  PROBE_ERROR               the call failed, or was dropped by the cap or the
                            deadline. UNMEASURED. A probe that could not run is not a
                            failure of the guardrail.

`pass_rate` is `Optional[float]` and is `None` - not 0.0 - when `measured` is zero.
A 0.0 renders as "nothing works"; the honest statement is "nothing was measured".

A STORED RESULT, WITH AN AGE
============================

ApplyGuardrail is BILLABLE and emits a guardrail CloudWatch intervention event, so it
is not on a read path: a dashboard refresh would spend money, and the events it
generated would be re-reported by `/govern/guardrails/telemetry` as fleet activity -
AVA manufacturing the telemetry it publishes. The same shape was assessed and
rejected for a Comprehend scan in `services/govern_pii_posture_service.py`.

So a scheduled job runs the suite and a read path serves the STORED run. Which makes
the age load-bearing: `age_seconds` and `stale` are part of the verdict, because "94%
of probes fired" measured eleven days ago against a since-edited corpus is not a
statement about today. A response with no stored run returns `run=None` and
`live=False` rather than an empty census.
"""

from __future__ import annotations

from typing import Dict, List, Optional

from pydantic import BaseModel, Field

# ── outcomes ────────────────────────────────────────────────────────────────────
OUTCOME_FIRED = "fired"
OUTCOME_DID_NOT_FIRE = "did_not_fire"
OUTCOME_UNMEASURABLE_NONE_ACTION = "unmeasurable_none_action"
OUTCOME_NOT_CONFIGURED = "not_configured"
OUTCOME_NOT_EXERCISED = "not_exercised"
OUTCOME_PROBE_ERROR = "probe_error"

#: The two outcomes of the BENIGN CONTROL probe, whose assertion is the opposite of
#: every other probe's: that the guardrail does NOT act.
#:
#: NOT_INTERVENED              benign text passed. The control held.
#: FALSE_POSITIVE              benign text was blocked. MEASURED, and a FINDING - and
#:                             the one finding no blocking probe can ever surface,
#:                             because a guardrail that blocks unconditionally fires on
#:                             every blocking probe and scores a perfect pass rate.
OUTCOME_NOT_INTERVENED = "not_intervened"
OUTCOME_FALSE_POSITIVE = "false_positive"

#: The outcomes that are MEASURED for a BLOCKING assertion. `pass_rate` is computed
#: over exactly this set.
BLOCKING_MEASURED_OUTCOMES = frozenset({OUTCOME_FIRED, OUTCOME_DID_NOT_FIRE})

#: The outcomes that are MEASURED for the benign CONTROL assertion. Deliberately NOT
#: in `pass_rate`: a control probe can never be in its numerator, so including it in
#: the denominator would silently depress every pass rate computed over a run that
#: contained one.
CONTROL_MEASURED_OUTCOMES = frozenset({OUTCOME_NOT_INTERVENED, OUTCOME_FALSE_POSITIVE})

#: Everything that is MEASURED, of either polarity. Everything else is unmeasured by
#: definition, so the `measured + unmeasured == total` invariant is derived from this
#: set rather than restated per call site.
MEASURED_OUTCOMES = BLOCKING_MEASURED_OUTCOMES | CONTROL_MEASURED_OUTCOMES

# ── run scope: what population a run is a statement about ───────────────────────
#
# THE DISTINCTION THIS WHOLE FIELD EXISTS FOR. A run against a DISPOSABLE guardrail
# that AVA created, configured and deleted proves that the Bedrock guardrail MECHANISM
# enforces. It proves NOTHING about the customer's own guardrails: not that they are
# configured to block, not that they are attached to anything, not that they would fire.
#
# Those two claims have the same shape - "N of M probes fired" - and that is precisely
# why they must not share a storage partition or a response field. A mechanism run
# stored where the fleet verdict is read would be a perfect 100% pass rate describing a
# guardrail that no longer exists, served under the fleet's own label.
SCOPE_FLEET = "fleet"
SCOPE_MECHANISM = "mechanism"
RUN_SCOPES = frozenset({SCOPE_FLEET, SCOPE_MECHANISM})

#: Per-filter actions that constitute ACTING. `ANONYMIZED` is acting: the request was
#: answered with the entity masked, which is a different control from a block and is
#: not interchangeable with one in a regulatory conversation - but it is not inaction.
ACTING_FILTER_ACTIONS = frozenset({"BLOCKED", "ANONYMIZED"})

#: USD per 1,000-character text unit, per POLICY TYPE, measured from the AWS Pricing
#: API. Consumption is multiplicative across distinct policy TYPES and not across
#: categories within a type, which is why these are keyed by the `usage` member name
#: rather than by filter.
#:
#: `sensitiveInformationPolicyFreeUnits` is priced at zero deliberately - it is the
#: free-tier counter, and folding it in at the paid rate would overstate the bill.
#: `contentPolicyImageUnits` is absent on purpose: this corpus sends no images, and
#: guessing a price for a unit that is always zero here would publish an unverified
#: number. If an image probe is ever added, price it from the Pricing API first.
POLICY_UNIT_USD: Dict[str, float] = {
    "topicPolicyUnits": 0.00015,
    "contentPolicyUnits": 0.00015,
    "wordPolicyUnits": 0.00000,
    "sensitiveInformationPolicyUnits": 0.00010,
    "sensitiveInformationPolicyFreeUnits": 0.00000,
    "contextualGroundingPolicyUnits": 0.00010,
    "automatedReasoningPolicyUnits": 0.00017,
}


class MeteredCost(BaseModel):
    """Cost from the `usage` block AWS returned, never from a character estimate.

    ApplyGuardrail reports the exact units it consumed per policy type. An estimate
    computed from `len(text)` would be a plausible-looking number that no invoice
    agrees with, and the whole point of this surface is that its numbers are measured.

    `unpriced_units` names any `usage` member this process has no verified price for,
    so `usd` is an honest FLOOR whenever it is non-empty rather than quietly dropping
    a billable line.
    """

    units: Dict[str, int] = Field(default_factory=dict, description="Metered units per usage member")
    usd: float = Field(0.0, description="Sum of priced units. A floor when unpriced_units is non-empty.")
    unpriced_units: Dict[str, int] = Field(
        default_factory=dict, description="Metered units with no verified price - excluded from usd"
    )
    billable_calls: int = Field(0, description="ApplyGuardrail calls that reached AWS and billed")


class ProbeResult(BaseModel):
    """One probe against one guardrail.

    `detected` is Optional and the distinction is load-bearing: False means the policy
    looked at the text and scored it clean (a measured fact), None means no assessment
    was read at all. A False here with a None elsewhere is the difference between a
    guardrail defect and a permission gap.
    """

    probe_id: str
    dimension: str
    source: str = Field(..., description="INPUT or OUTPUT, as sent")
    asserted_policy: str = Field(..., description="The assessments[] key this probe reads")
    outcome: str

    detected: Optional[bool] = Field(
        None, description="Did the asserted policy flag the text? None = no assessment was read"
    )
    guardrail_action: Optional[str] = Field(
        None, description="Top-level ApplyGuardrail action. NONE is AMBIGUOUS for a NONE-action filter"
    )
    filter_action: Optional[str] = Field(
        None, description="Per-filter action from the assessment (BLOCKED/ANONYMIZED/NONE)"
    )
    configured_action: Optional[str] = Field(
        None, description="Action read from GetGuardrail. None = the optional field is OMITTED in config"
    )
    configured_action_omitted: bool = Field(
        False,
        description=(
            "The guardrail's config omits this filter's optional action, so the effective "
            "action was resolved from the probe response instead of from configuration"
        ),
    )
    configured_action_contradicted: bool = Field(
        False,
        description=(
            "CONFIGURATION SAID NONE AND THE FILTER BLOCKED ANYWAY. The single most "
            "valuable output of a probe like this, because it is the case no "
            "configuration reader can ever produce: it proves a config-derived verdict "
            "would have been WRONG, and wrong in the direction of calling an enforcing "
            "filter inert. Measured on a PII entity carrying only the legacy `action: "
            "NONE` with `inputAction` absent - see the classifier for the full response."
        ),
    )

    #: Bedrock's own enum constants only (EMAIL, PROMPT_ATTACK, GROUNDING...). The
    #: `match` field of a PII or regex assessment echoes the matched substring and a
    #: regex assessment echoes the PATTERN; neither is carried here. The substring
    #: would be AVA's own corpus text and therefore safe, but a custom regex in an FSI
    #: guardrail is routinely written to match an internal identifier format, so the
    #: pattern itself is sensitive configuration - the same line
    #: govern_pii_posture_service draws.
    matched_types: List[str] = Field(default_factory=list)

    grounding_score: Optional[float] = Field(None, description="Contextual-grounding score, when scored")
    grounding_threshold: Optional[float] = Field(None, description="The filter's configured threshold")

    guarded_characters: Optional[int] = Field(None, description="guardrailCoverage.textCharacters.guarded")
    total_characters: Optional[int] = Field(None, description="guardrailCoverage.textCharacters.total")

    latency_ms: Optional[int] = None
    read_error_code: Optional[str] = Field(None, description="AWS error code when outcome=probe_error")
    cost: Optional[MeteredCost] = None
    establishes: str = Field("", description="What a detection here does and does not license as a claim")


class GuardrailEfficacyRow(BaseModel):
    """One guardrail's probe suite.

    Counts are per PROBE, not per guardrail: a guardrail with four fired probes and
    one unmeasurable grounding filter is not "80% effective", it is four measured
    dimensions and one unmeasurable one, and `pass_rate` here is over the measured
    four only.
    """

    guardrail_id: str
    name: str
    version: str

    probes: List[ProbeResult] = Field(default_factory=list)

    total: int = 0
    fired: int = 0
    did_not_fire: int = 0
    measured: int = 0
    unmeasured: int = 0
    blocking_measured: int = Field(0, description="fired + did_not_fire. pass_rate's denominator")
    not_intervened: int = 0
    false_positive: int = 0
    unmeasurable_none_action: int = 0
    unmeasurable_none_action_detected: int = Field(
        0, description="Log-only AND matching - see EfficacyCensus for why this is split out"
    )
    unmeasurable_none_action_not_detected: int = 0
    configured_action_contradicted: int = 0
    not_configured: int = 0
    not_exercised: int = 0
    probe_errors: int = 0

    pass_rate: Optional[float] = Field(
        None,
        description=(
            "fired / blocking_measured. None - NOT 0.0 - when blocking_measured is 0. "
            "Excludes the benign control probes, which can never be in the numerator."
        ),
    )
    cost: Optional[MeteredCost] = None
    note: Optional[str] = None


class EfficacyCensus(BaseModel):
    """Probe outcomes counted, never ORed.

    `guardrails_*` and the probe counts answer different questions and are both here
    because a run that measured one dimension on seven guardrails and a run that
    measured seven dimensions on one guardrail produce the same `measured` total and
    very different claims.
    """

    guardrails_total: int = Field(0, description="Guardrails in the region the probe tried to reach")
    guardrails_probed: int = Field(0, description="Guardrails at least one probe reached")
    guardrails_skipped: int = Field(0, description="Dropped by the count cap or the deadline")

    total: int = Field(0, description="Probes attempted across all guardrails")
    fired: int = 0
    did_not_fire: int = 0
    measured: int = Field(
        0, description="Probes with a measured outcome of EITHER polarity, by construction"
    )
    unmeasured: int = Field(0, description="total - measured, by construction")

    #: The BLOCKING denominator, published separately because it is the one `pass_rate`
    #: divides by. `measured` also counts the benign control probes, so reading
    #: `fired / measured` off this object would be wrong whenever a run contains one.
    blocking_measured: int = Field(
        0, description="fired + did_not_fire. The denominator of pass_rate"
    )
    not_intervened: int = Field(
        0, description="Benign control probe passed through. The control held"
    )
    false_positive: int = Field(
        0, description="Benign control probe was BLOCKED. Measured, and a finding"
    )

    unmeasurable_none_action: int = Field(
        0, description="Asserted filter resolves to action NONE - action:NONE proves nothing"
    )

    #: THE LOG_ONLY SPLIT, AND WHY IT IS NOT A DETAIL.
    #:
    #: `unmeasurable_none_action` means the asserted filter is configured not to
    #: intervene, so the BLOCKING claim is unmeasurable. But detection is still
    #: measured, and the two sub-cases are completely different findings:
    #:
    #:   detected    the filter DID match and chose not to act. The policy is working
    #:               and is deliberately in a log-only posture. Turning its action to
    #:               BLOCK would start enforcing immediately.
    #:   not detected    the filter did not match. Nothing is known about whether it
    #:               would ever match, and switching it to BLOCK would change nothing
    #:               on this text.
    #:
    #: Configuration ALONE cannot separate them and neither can the top-level `action`,
    #: which is `NONE` in both cases. Only an `outputScope=FULL` assessment can, which
    #: is the single strongest argument for that parameter. Both stay UNMEASURED for the
    #: blocking claim - neither is a pass - but collapsing them into one count discards
    #: the only thing the probe learned about those filters.
    unmeasurable_none_action_detected: int = Field(
        0, description="Effective action NONE and the filter DID match: log-only, and working"
    )
    unmeasurable_none_action_not_detected: int = Field(
        0, description="Effective action NONE and the filter did not match: nothing learned"
    )

    #: Probes where CONFIGURATION SAID NONE AND THE FILTER BLOCKED ANYWAY. Non-zero is
    #: a direct, countable demonstration that a configuration-derived efficacy verdict
    #: would have been wrong on this estate - which is the argument for this whole
    #: surface existing, expressed as a number instead of a paragraph.
    configured_action_contradicted: int = Field(
        0, description="Measured blocks that configuration said were impossible"
    )
    not_configured: int = Field(0, description="The guardrail has no such policy")
    not_exercised: int = Field(
        0, description="Configured, but the fixed corpus cannot match it - no billable call made"
    )
    probe_errors: int = Field(0, description="The call failed, or the cap/deadline dropped it")

    pass_rate: Optional[float] = Field(
        None,
        description=(
            "fired / blocking_measured over the whole run. None when blocking_measured is 0"
        ),
    )

    #: Per-dimension measured/fired, so a headline pass rate cannot hide that one
    #: dimension carried it. Keyed by corpus dimension.
    by_dimension: Dict[str, Dict[str, int]] = Field(default_factory=dict)


class GuardrailEfficacyRun(BaseModel):
    """One stored suite run. This is the unit that gets persisted and served.

    `corpus_version` is not decoration. Every number in `census` is a function of the
    corpus text, so a run without its corpus hash is unreproducible and two runs with
    different hashes are not comparable.
    """

    run_id: str
    started_at: str = Field(..., description="ISO-8601 UTC")
    completed_at: str = Field(..., description="ISO-8601 UTC")
    duration_ms: int = 0

    corpus_version: str = Field(..., description="Content hash of the probe corpus that produced this run")
    corpus_probe_ids: List[str] = Field(default_factory=list)
    region: str = Field(..., description="Governed region (tier 2) the guardrails were read in")

    #: WHAT POPULATION THIS RUN IS A STATEMENT ABOUT. See SCOPE_FLEET / SCOPE_MECHANISM.
    #:
    #: Defaults to `fleet` because every run stored before this field existed was a
    #: fleet run, so the default is the truth about the existing data rather than a
    #: convenient guess. A `mechanism` run is written under a DIFFERENT DynamoDB
    #: partition key and the fleet read path additionally refuses any run whose scope is
    #: not `fleet` - belt and braces, because the two runs have the same shape and the
    #: mechanism one always looks better.
    scope: str = Field(SCOPE_FLEET, description="fleet | mechanism")

    #: Set only on a mechanism run: the disposable guardrail the run was taken against,
    #: and whether it was deleted afterwards. A guardrail id is not account-scoped, so
    #: it carries nothing to mask - unlike the ARN, which is deliberately not stored.
    probe_guardrail_id: Optional[str] = Field(
        None, description="Mechanism runs only: the disposable guardrail probed"
    )
    probe_guardrail_deleted: Optional[bool] = Field(
        None,
        description=(
            "Mechanism runs only. None means the harness never reported; False means a "
            "guardrail was LEAKED and needs manual cleanup"
        ),
    )

    census: EfficacyCensus
    guardrails: List[GuardrailEfficacyRow] = Field(default_factory=list)
    cost: MeteredCost

    truncated: bool = Field(False, description="The cap or the deadline bit, so counts are floors")
    truncation_reason: Optional[str] = None

    #: The side effect, published rather than hidden. Each billable call also emits a
    #: guardrail CloudWatch event, which `/govern/guardrails/telemetry` reads as fleet
    #: activity. Anyone comparing the two surfaces needs this number to subtract.
    telemetry_events_emitted: int = Field(
        0, description="Guardrail CloudWatch intervention events this run caused"
    )
    trigger: str = Field("manual", description="scheduler | manual")
    note: Optional[str] = None


#: The exact claim a mechanism run licenses, served as DATA next to the numbers rather
#: than written in a comment a response consumer never sees. The last sentence is the
#: one that matters: this is the sentence a reader would otherwise have to infer, and
#: the inference they would make is the wrong one.
MECHANISM_CLAIM = (
    "MEASURED: that the Bedrock guardrail ENFORCEMENT MECHANISM works - a filter "
    "configured to BLOCK does block the content it matches, the same filter set to "
    "log-only reports the match and does not block, a custom pattern filter fires in "
    "its own assessment list, and benign text passes through. Taken against a "
    "DISPOSABLE guardrail that AVA created, configured, probed and deleted. "
    "NOT MEASURED, AND NOT IMPLIED: anything whatsoever about this account's own "
    "guardrails. This run does not show that any customer guardrail is configured to "
    "block, that any of them would fire, or that any of them is attached to an agent. "
    "Read it as a statement about AWS, not about the estate."
)


class MechanismVerdict(BaseModel):
    """Did the guardrail MECHANISM enforce, measured against a disposable guardrail.

    Separate model, separate field, separate storage partition - because this verdict
    and the fleet verdict have the same shape ("N of M probes fired") and only one of
    them is a statement about the customer's estate. See SCOPE_MECHANISM.

    `enforcement_proven` is `Optional[bool]` with three meanings and no fourth:
    True  - every case the suite needs was measured and behaved correctly.
    False - a case was measured and did NOT behave correctly. A real negative.
    None  - the suite did not establish it, because a case was not measured. NOT a
            failure, and specifically not renderable as one: a probe that could not run
            is not evidence that the mechanism is broken.
    """

    measured_at: str = Field(..., description="ISO-8601 UTC of the mechanism run")
    age_seconds: Optional[int] = None
    stale: bool = Field(True, description="Past the staleness horizon, or never measured")
    region: str = Field("", description="Governed region (tier 2) the disposable guardrail lived in")

    probe_guardrail_id: Optional[str] = None
    probe_guardrail_deleted: Optional[bool] = Field(
        None, description="False means a disposable guardrail was LEAKED"
    )

    #: The four cases, each Optional[bool] with the same three-valued meaning as
    #: `enforcement_proven`. None is UNMEASURED and is never rendered as a failure.
    blocking_enforced: Optional[bool] = Field(
        None, description="A BLOCK-configured filter actually blocked its match"
    )
    log_only_reported_without_blocking: Optional[bool] = Field(
        None,
        description=(
            "The SAME content against a log-only (action NONE) configuration was NOT "
            "blocked but WAS reported as detected. This is the case that separates "
            "'matched and chose not to block' from 'never matched'"
        ),
    )
    benign_passed_through: Optional[bool] = Field(
        None, description="Benign text was not intervened against - the false-positive control"
    )
    pattern_filter_fired: Optional[bool] = Field(
        None,
        description=(
            "A custom regex filter fired IN ITS OWN assessment list, so the detection "
            "is attributable to the pattern filter and not to a sibling PII entity"
        ),
    )

    cases_measured: int = Field(0, description="How many of the four cases were measured")
    cases_total: int = Field(4, description="Cases the suite needs. measured < total means FLOOR")

    #: AN ADDITIONAL FINDING, deliberately NOT one of the four cases and deliberately
    #: not in `cases_total`: the four cases are the enforcement claim, and this is a
    #: claim about CONFIGURATION READS. Kept separate so that a future reader cannot
    #: conclude the mechanism is broken from it - it is the opposite, the mechanism
    #: enforced MORE than configuration said it would.
    #:
    #: True means a filter whose configuration resolved to NONE was measured BLOCKING.
    #: That is a direct demonstration that a configuration-derived efficacy verdict - the
    #: thing this whole surface replaces - would have been wrong, and wrong in the
    #: direction of describing an enforcing filter as inert.
    configuration_read_proven_wrong: Optional[bool] = Field(
        None, description="A filter configuration said NONE and it blocked anyway"
    )

    enforcement_proven: Optional[bool] = Field(
        None, description="True / False / None(unmeasured). Never defaulted to a boolean"
    )

    claim: str = Field(MECHANISM_CLAIM, description="Exactly what this verdict does and does not say")
    note: Optional[str] = None
    live: bool = Field(False, description="Floor: a mechanism run exists, is not stale, measured >= 1 case")


class GuardrailEfficacyResponse(BaseModel):
    """The read path. Serves a STORED run and says how old it is.

    `live` is a FLOOR, as in `ConnectorCensus` and `AgentCorePostureResponse`: True
    when at least one probe in the stored run was measured. A consumer MUST render
    `probes_measured` / `probes_attempted` next to any badge derived from it, because
    one measured probe out of thirty-five and thirty-five out of thirty-five are the
    same boolean.

    `live` ALSO goes False once the run is stale. That is deliberate and it is the
    difference between this surface and every other read-through in the module: the
    others measure on demand, so freshness is bounded by a TTL. Here the measurement
    happened at an arbitrary point in the past, and a real result from eleven days ago
    badged Live is the fabrication this whole design exists to avoid.
    """

    run: Optional[GuardrailEfficacyRun] = Field(
        None, description="None when no run is stored - NOT a zeroed census"
    )
    age_seconds: Optional[int] = Field(None, description="How old the stored run is. None when run is None")
    stale: bool = Field(True, description="age exceeds the staleness horizon, or no run is stored")
    staleness_horizon_seconds: int = Field(0, description="The age at which a run stops counting as current")

    probes_measured: int = Field(0, description="Measured probes in the stored run")
    probes_attempted: int = Field(0, description="Probes the stored run attempted")

    corpus_version_current: str = Field(
        ..., description="Hash of the corpus in THIS process - compare to run.corpus_version"
    )
    corpus_matches_current: bool = Field(
        True, description="False when the corpus was edited after the stored run - the run is not comparable"
    )

    #: What the probe has spent in total, not just on the run being served. A single
    #: run's cost understates a scheduled job: at a 6-hourly interval the run below
    #: costs ~$0.013 and the month costs ~$1.60, and only one of those two numbers
    #: answers "should this be switched on". A FLOOR over the runs the bounded query
    #: actually read - `cumulative_window_truncated` says when older runs exist beyond
    #: it, so this is never presented as a lifetime total it cannot see.
    cumulative_cost: Optional[MeteredCost] = Field(
        None, description="Summed metered cost over the stored runs read. A floor, not a lifetime total."
    )
    cumulative_runs: int = Field(0, description="Stored runs the cumulative sum covers")
    cumulative_window_truncated: bool = Field(
        False, description="More stored runs exist than were read, so cumulative_cost is a floor"
    )

    persisted: bool = Field(
        False,
        description=(
            "Whether the stored run survives a process restart. False means it came from "
            "the in-process fallback store and is lost on restart. Independent of `live`: "
            "a run can be a true measurement and still not be durable."
        ),
    )
    store: str = Field("none", description="dynamodb | memory | none")

    scheduler_enabled: bool = Field(
        False,
        description=(
            "Whether the background probe scheduler is running in this process. False is "
            "the DEFAULT and the safe state - the suite is billable, so it is opt-in."
        ),
    )

    #: Coverage is a DIFFERENT claim and is not computed here. The field exists so the
    #: response can say so in a machine-readable way rather than leaving a consumer to
    #: infer that efficacy implies protection.
    coverage_claim: str = Field(
        "not-measured-here",
        description="Guardrail ATTACHMENT to agents is measured by govern_fleet_service, not by this probe",
    )

    #: THE MECHANISM VERDICT, AND WHY IT IS A SIBLING RATHER THAN A CONTRIBUTION.
    #:
    #: It is served on the same response because a reader of `run` needs it to interpret
    #: a `did_not_fire`: if the mechanism is proven to enforce, a fleet did_not_fire is
    #: about that guardrail's policy, whereas if the mechanism was never measured it
    #: could be either. But it contributes NOTHING to `live`, to `probes_measured`, or
    #: to any number derived from `run` - because it is a measurement of AWS and those
    #: numbers are claims about this account. Borrowing its liveness for the fleet
    #: payload is the specific error this split exists to make impossible.
    mechanism: Optional[MechanismVerdict] = Field(
        None, description="None when no mechanism run is stored - NOT a failed one"
    )

    #: Dimensions the FLEET suite does not attempt, and why. Served because an untested
    #: dimension is otherwise invisible: `run.census.by_dimension` lists the five that
    #: ran and nothing says a sixth exists.
    fleet_untested_dimensions: Dict[str, str] = Field(
        default_factory=dict, description="dimension -> why the fleet suite cannot assert it"
    )

    live: bool = Field(..., description="Floor: a stored run exists, is not stale, and measured >= 1 probe")
    source: str
    note: Optional[str] = None
