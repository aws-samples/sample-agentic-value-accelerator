"""The approval-gate requirement table for the governed use-case lifecycle.

WHAT THIS IS A PORT OF, AND WHAT WAS DELIBERATELY NOT PORTED
------------------------------------------------------------
Ported from the AI Trust platform's `api/agents/governance_automation_agent.py`:
`ADVANCE_REQUIREMENTS` (31 requirements, `REQ-01`..`REQ-31`, across 8 transitions) and
`_check_use_case_readiness`. Every transition's `next`, `approver` and `auto_advance` is
carried over verbatim, and every numeric threshold it states is kept as a number rather
than reworded into prose: eval score >= 97, safety >= 99, bias <= 0.2, test cases >= 100,
evidence >= 5, drift < 2.0, incidents == 0.

WHAT WAS NOT PORTED IS THE VERDICT MODEL, and that is the whole point of this file.

The source grades each requirement into a BOOLEAN `passed`, and nine of its checks produce
`True` from no measurement at all:

  * `architecture`, `dependencies`, `iam_configured`, `cloudtrail_active` return `True`
    UNCONDITIONALLY. Two of them say so in a trailing comment ("# Assumed if at this
    stage", "# Always on").
  * `threat_model`, `mrm_review`, `service_approval`, `guardrails_active` are CIRCULAR:
    each one is `STAGES.index(stage) >= N`, i.e. it proves the requirement by assuming the
    stage whose gate it guards. A use case sitting at Onboarding satisfies "Bedrock
    guardrails configured" BECAUSE it is at Onboarding.
  * `security_requirements` is `bool(uc.get('risk'))` under the name "Security requirements
    identified per risk tier" - it asserts that per-tier requirements were identified
    because a tier exists. That is the ninth, and it is the subtlest, because unlike the
    other eight it does read a real field; it just reads a different fact than it reports.

A boolean cannot express "nobody measured this", so the only value those checks could
return was the reassuring one. A gate that passes by assumption is worse than no gate: it
occupies the place a real control would have gone and reports a green.

So the verdict here is THREE-VALUED - `met` / `unmet` / `unmeasurable` - and `ready`
requires that NOTHING is unmeasurable. A gate cannot be "ready" over unknowns. Which of
(a) a real AVA signal or (b) an `unmeasurable` verdict each of those nine received is
recorded per requirement below, in `signal` and `unmeasurable_reason`.

TWO MORE SOURCE SHAPES WORTH NAMING, because they pass for the opposite reason
------------------------------------------------------------------------------
`fair_lending` is `not needs_fl or (bias <= 0.1)`, where `needs_fl` is "does the use case
map to ECOA/FCRA/FHA/HMDA". A use case with NO frameworks mapped therefore SATISFIES a
fair-lending gate - the absence of the mapping is read as the absence of the obligation.
`conditions_verified` is `all(...) if conditions else True`, so a use case with no recorded
conditions passes "All conditions verified". Both are absences read as passes, and both are
reported `unmeasurable` here instead.

WHY THE STAGE AXIS IS IMPORTED AND NOT RESTATED
-----------------------------------------------
`models/govern_use_case_lifecycle.py` already owns the 14-stage axis, its bands and its
transition table, and its own docstring records that the source platform redeclares its
stage list in six files at three different lengths. This table is keyed by `LifecycleStage`
and its `next_stage` is asserted against `LIFECYCLE_TRANSITIONS` in the gates, so the
requirement table cannot come to disagree with the axis it hangs off.

NINE GOVERNANCE STAGES, EIGHT GATES
-----------------------------------
`GOVERNANCE_STAGES` has nine members; the source's table has eight rows. `Revalidated` is
the ninth and has NO row, in the source or here. It is not an omission: Revalidated is a
cycle back to Deployed (`REVALIDATION_CYCLE`), not a step onward, so there is no "next
stage" whose entry requirements could be listed. That is reported explicitly rather than as
an empty requirement list, which would read as "all requirements met".
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Dict, List, Optional, Tuple

from pydantic import BaseModel, Field

from models.govern_use_case_approver import EffectiveApprover
from models.govern_use_case_lifecycle import LifecycleStage

# ──────────────────────────── the verdict vocabulary ────────────────────────────


class RequirementVerdict(str, Enum):
    """The three states a requirement can be in. NEVER a boolean.

    `UNMEASURABLE` is the member that does not exist in the source platform, and adding it
    is the reason this port is worth having. It is NOT a soft `unmet`: an unmet requirement
    names work somebody can do, an unmeasurable one names evidence the platform cannot
    produce, and the two go to different people. They are counted separately and published
    separately for that reason.
    """

    MET = "met"
    UNMET = "unmet"
    UNMEASURABLE = "unmeasurable"


class UnmeasurableKind(str, Enum):
    """WHY a requirement is unmeasurable. One member per distinct problem, one fix each.

    Collapsing these is the same error as collapsing "reachable but empty" with
    "AccessDenied", which `govern_data_source_probes` exists to stop: `NO_SIGNAL` needs a
    product change, `NOT_REQUESTED` needs a query parameter, `READ_FAILED` needs a retry or
    an IAM grant, `UNSCORED_DEFAULTS` needs somebody to score the use case,
    `PARTIAL_COVERAGE` needs the part of the population that could not be read,
    `NO_POPULATION` needs the subject of the question to exist at all, and
    `NOT_APPLICABLE` needs nothing - the obligation does not attach, which is the only
    member here that is not a gap.

    DELIBERATELY NOT STATING A COUNT. This docstring said "Six different problems, six
    different fixes" and a sibling field said "Five kinds" while the enum held six - a
    hardcoded count in prose has no alarm on it. The promotion policy derives its
    verdict-class axis from this enum for the same reason.
    """

    #: No AVA field, table or API answers this question for a use case at all.
    NO_SIGNAL = "no-signal"
    #: The signal exists but its read was not requested (it is an expensive AWS fan-out).
    NOT_REQUESTED = "not-requested"
    #: The read was attempted and did not answer.
    READ_FAILED = "read-failed"
    #: The read SUCCEEDED and the INPUT the requirement needs was never declared. Nobody has
    #: answered the question, so there is no denominator - and crucially, nothing is broken.
    #:
    #: ADDED 2026-12-02, and it exists because `READ_FAILED` was standing in for it. REQ-18
    #: graded a use case with no declared `regulatory_frameworks` as `read-failed`, whose own
    #: prose read "This use case's regulatory frameworks were not available to this read" -
    #: a claim about the READ that the evaluator had already ruled out one branch earlier,
    #: since a failed registry read returns before the store is ever called. The cost was not
    #: cosmetic: `read-failed` is the kind an engineer triages first because it says a store
    #: is broken, so it sent somebody to investigate the compliance-evidence store when the
    #: action is "declare the frameworks on the use-case record". It also polluted the one
    #: signal that would surface a real integration defect - a census of `read-failed` across
    #: the estate returned exactly this and concluded the opposite of the truth.
    #:
    #: EMPHATICALLY DISTINCT FROM `NO_POPULATION`, and conflating them is a worse defect than
    #: the wrong label was. `NO_POPULATION` is an ASSESSED "none apply" - a completed
    #: governance step. This is an OMISSION. Letting an unanswered question read as a finished
    #: assessment is the source platform's defect that `govern_use_case_gates` records as
    #: "the absence of the mapping is read as the absence of the obligation", and
    #: `test_nothing_declared_is_unmeasurable_and_blames_the_DECLARATION_not_the_store`
    #: refused exactly that collapse when it was attempted.
    NOT_DECLARED = "not-declared"
    #: Every part of the requirement IS satisfied, and the evidence sits in storage that
    #: cannot be re-read later - a process-memory fallback that dies on restart and differs
    #: per worker.
    #:
    #: ADDED 2026-12-02 alongside `NOT_DECLARED`, and this one the code had already asked for
    #: in writing: the gate service's blocker map called `READ_FAILED` here "the least-wrong
    #: of the six available kinds rather than a perfect fit", adding that "inventing a seventh
    #: kind for it is a change to a model this module does not own". It is owned here, so the
    #: kind now exists.
    #:
    #: (That quotation carries a stale count and is kept verbatim anyway, because a
    #: justification should be quotable rather than silently improved. "Six available kinds"
    #: and "a seventh kind" describe a six-member era; the enum held NINE when the comment was
    #: last read and ELEVEN now. Count `UnmeasurableKind` rather than trusting any prose here,
    #: including this line - the same figure went stale twice in one day elsewhere in this
    #: module.)
    #:
    #: NEVER `MET`, which is the tempting answer since every control is satisfied. A
    #: completeness verdict a reviewer cannot go back and check is not evidence of
    #: completeness. Distinct from `READ_FAILED` because the read worked perfectly; what
    #: failed is DURABILITY, and the remedy is to configure a real store rather than to
    #: retry.
    NOT_DURABLE = "not-durable"
    #: The record's scores are all still the model default, so any arithmetic on them is
    #: arithmetic on untouched defaults rather than an assessment.
    UNSCORED_DEFAULTS = "unscored-defaults"
    #: The read answered for only part of the population, so the count is a floor.
    PARTIAL_COVERAGE = "partial-coverage"
    #: The read succeeded and the population is EMPTY, so there is nothing the requirement
    #: could be true or false of. Distinct from PARTIAL_COVERAGE (which has a measured part)
    #: and emphatically distinct from MET: a use case with no attributed agent has not
    #: satisfied "guardrails configured", it has no agent to configure one on. This is the
    #: vacuous-truth arm, and `all([])` being `True` in Python is exactly how a requirement
    #: like this gets reported as a pass by accident.
    NO_POPULATION = "no-population"
    #: The obligation DOES NOT ATTACH to this use case, assessed from a declaration that was
    #: actually made. The only member here that is not a gap in AVA's knowledge.
    #:
    #: ADDED 2026-12-01 for REQ-19 `fair_lending`, and it exists to keep apart two things the
    #: SOURCE PLATFORM collapsed. Its rule was
    #: `not needs_fl or (bias is not None and bias <= 0.1)`, so a use case with NO frameworks
    #: mapped PASSED - "the absence of the mapping is read as the absence of the obligation".
    #:
    #: So `NOT_APPLICABLE` must never be reachable from a MISSING declaration. It means "the
    #: frameworks WERE declared and none of them imposes this obligation", while an absent
    #: declaration is `NO_POPULATION` - nothing to assess applicability from. Three states
    #: where the source had two, and the missing one is the one that was silently passing.
    #:
    #: AND IT IS NOT A PASS. A requirement that does not apply has not been satisfied; there
    #: was nothing to satisfy. Rendering it as a tick is the same false assurance as
    #: `all([])` being True, which `NO_POPULATION` above already exists to prevent.
    NOT_APPLICABLE = "not-applicable"
    #: NO TIER RECORD AND NO PROPOSAL EXIST. Nobody has scored this use case against the
    #: operator's ten risk factors at all.
    #:
    #: ADDED 2026-12-01 with REQ-07's rewiring, and the two kinds below/above it are the
    #: reason it is not folded into an existing member. The remedy is specific - score the
    #: ten factors - and it is NOT `UNSCORED_DEFAULTS`, which means a record exists whose
    #: values are untouched defaults. Here there is no record to have defaults.
    #:
    #: Nor is it `NO_POPULATION`: the subject of the question (the use case) plainly exists.
    #: What is absent is the ASSESSMENT, which is outstanding work rather than a vacuum.
    NOT_TIERED = "not-tiered"
    #: A tier PROPOSAL exists with all ten factors scored, and nobody has signed it.
    #:
    #: A distinct member because the remedy is distinct: `NOT_TIERED` needs somebody to
    #: score, this needs the right authority to SIGN. The methodology publishes a per-tier
    #: approver ladder (Tier 4 reads "Committee, CRO signs off"), so who signs is a real
    #: decision and not a formality.
    #:
    #: AND A PROPOSAL IS NOT AN ASSIGNMENT. `UseCaseTierRecord` is documented as "A SIGNED
    #: tier assignment. The evidence artifact", and the operator's evidence taxonomy requires
    #: "Tier record with its ten factor scores, approver and date". A proposal has the scores
    #: and the date and deliberately lacks the approver, so reporting it as `met` would
    #: publish an assignment nobody made - the same class of error as reading an all-defaults
    #: `risk_score` of 9 as an assigned tier, which is what REQ-07 used to do.
    TIER_UNSIGNED = "tier-unsigned"


#: `signal` for a requirement nothing in AVA can answer. A sentinel rather than None so
#: the field is always a readable string on the wire, and so a gate can assert that every
#: requirement carrying it also carries an `unmeasurable_reason`.
SIGNAL_NONE = "unmeasurable:no-ava-signal"

#: The AVA signals that ARE wired, named as the read that produces them rather than as a
#: feature name - the convention the rest of this module follows, so a reader can go and
#: re-run the measurement.
SIGNAL_PLAN_RECORD = "prioritization-table:UseCaseScopeResolver.governance_map"
SIGNAL_PLAN_SCORES = "prioritization-table:UseCase.scores (every sub-score vs the default)"
#: The TIER store, which is a different model from the Plan scores on purpose. Added
#: 2026-12-01 when REQ-07 was rewired off `SIGNAL_PLAN_SCORES`: a requirement named "Risk
#: tier assigned" was being answered by a 1-25 prioritisation composite over 5 factors with
#: INVERTED polarity (5 is good), while the tier that actually selects the control set is a
#: MAX over 10 factors on a 1-3 scale (3 is high risk). Naming both partitions here because
#: the record and the proposal are two Queries and REQ-07 needs both to tell "nobody scored
#: it" from "nobody signed it".
SIGNAL_TIER_RECORD = (
    "govern-operations:USECASE_TIER + USECASE_TIER_PROPOSAL rows by use_case_id"
)
#: The per-tier security-requirements attestation, for REQ-09. Added 2026-12-01.
#:
#: NAMES THE TIER STORE TOO, and that is not padding: the requirement is "identified PER RISK
#: TIER", so the verdict depends on the use case's current tier as well as on the attestation.
#: An attestation made at Tier 2 says nothing about what Tier 4 demands, so the evaluator
#: reads both partitions and REQ-09 is therefore downstream of REQ-07 by construction.
SIGNAL_SECURITY_REQUIREMENTS = (
    "govern-operations:USECASE_SECURITY_REQUIREMENTS rows by use_case_id, "
    "joined to USECASE_TIER for the tier the attestation must match"
)
SIGNAL_FLEET_POLICY = "fleet:GetAgent.guardrailConfiguration per attributed agent"
SIGNAL_INCIDENTS = "govern-operations:INCIDENT rows by scope_use_case_id"
SIGNAL_CLOUDTRAIL = "cloudtrail:describe-trails + get-trail-status (account/region scope)"


# ──────────────────────────── the static table ────────────────────────────


@dataclass(frozen=True)
class GateRequirementSpec:
    """One requirement, as a static descriptor. Frozen: the table is a constant.

    `source_check` is the token the AI Trust platform's `ADVANCE_REQUIREMENTS` used (its
    `field` or `check` key), carried through so this port stays traceable to the row it
    came from and so a reviewer can diff the two tables by something other than prose.

    `unmeasurable_reason` is REQUIRED when `signal is SIGNAL_NONE` and forbidden otherwise,
    asserted in the gates. An unmeasurable requirement with no stated reason is the shape
    this file exists to replace - it reads as a shrug where the source read as a pass.
    """

    id: str
    name: str
    source_check: str
    signal: str
    threshold: Optional[float] = None
    #: True when the verdict needs an AWS fan-out this module will not pay for by default
    #: (the fleet read is ~66s cold; the posture read runs ~15 probes). Such a requirement
    #: reports `unmeasurable:not-requested` until the caller asks for it, which is the
    #: existing convention on this surface - see `include_build` on the portfolio board.
    needs_live_signals: bool = False
    unmeasurable_reason: Optional[str] = None
    #: Set when this requirement's NAME is narrower than the source's, because only part of
    #: the source's claim is measurable here. The dropped half is named, so a `met` verdict
    #: cannot be read as satisfying the wider claim.
    narrowed_from: Optional[str] = None
    #: What the source platform's check actually did, for the rows where that is the reason
    #: this one was rewritten. Published so the port's judgement is auditable.
    source_defect: Optional[str] = None


@dataclass(frozen=True)
class StageGate:
    """The gate between one governance stage and the next."""

    from_stage: LifecycleStage
    next_stage: LifecycleStage
    approver: Optional[str]
    auto_advance: bool
    requirements: Tuple[GateRequirementSpec, ...]


# The reason strings are long on purpose. Each one is the only place a reader learns why a
# requirement the source reported as PASSED is reported here as not measurable, and the
# whole value of this port is that the reason travels with the verdict. A short "not
# measurable" would be a shrug with a gate's authority.

#: THE EVALUATION JOIN CLOSED ON 2026-11-25 and three of these four requirements are now
#: WIRED, so the shared "no evaluation run can be attributed to a use case" reason that
#: lived here has been deleted rather than reworded. Two reasons it is gone entirely:
#: the claim became false when `EvalRun` gained `scope_use_case_id`, and a WIRED requirement
#: must not carry a static reason at all - its evaluator produces one that says what
#: actually failed (the store was denied, the run carries no score, the read truncated),
#: which a blanket string cannot. That rule is enforced by
#: `test_a_requirement_with_no_signal_states_a_reason_and_one_with_a_signal_does_not`.
#:
#: REQ-15 is the exception below, because it is the one of the four still unwired.

#: REQ-15 ONLY. The most interesting of the four, and the reason it is still unmeasurable
#: while its three neighbours are now wired.
#:
#: THE SIGNAL EXISTS AND MEASURES A DIFFERENT QUANTITY. The requirement asks for a
#: DISPARATE-IMPACT RATIO - the selection rate of the worst-off protected group over the
#: best-off, where >= 0.8 is the four-fifths rule. AVA's only bias signal is `toxicity-bias`:
#: an LLM-judge score from 0 to 100 rating the ABSENCE of biased content in model output.
#: Those are not the same measurement on different scales; they are different measurements.
#: A DI ratio needs per-protected-group outcome rates over a labelled population, and nothing
#: in this platform computes one.
#:
#: NOTE THE DIRECTION OF THE ERROR THIS REFUSES. The spec's `threshold=0.2` against a 0-100
#: judge score would be satisfied by ANY score at all, since every possible value exceeds
#: 0.2 - so wiring it would turn an ungraded control into a permanent pass. That is the
#: milliseconds-as-percentage unit error, in the one direction that manufactures confidence.
#: Reporting unmeasurable is strictly more honest than reporting a pass nobody earned.
#:
#: The threshold itself also disagrees with the name: 0.2 is the COMPLEMENT of the stated
#: DI >= 0.8, i.e. a maximum disparity rather than a minimum ratio. Both readings are
#: recorded here rather than one being picked, because picking one would hide that the
#: ported spec was internally inconsistent.
_BIAS_METRIC_MISMATCH = (
    "AVA measures a different quantity than this requirement asks for. The requirement "
    "wants a DISPARATE-IMPACT RATIO (the four-fifths rule, worst-off protected group over "
    "best-off, >= 0.8); the only bias signal in the platform is `toxicity-bias`, an "
    "LLM-judge score from 0 to 100 rating the absence of biased content in output. A DI "
    "ratio needs per-protected-group outcome rates over a labelled population, which "
    "nothing here computes. The two are different measurements, not one measurement on two "
    "scales, so the judge score is NOT substituted: comparing it to the spec's threshold of "
    "0.2 would be satisfied by every possible value and would turn an ungraded control into "
    "a permanent pass. The evaluation join now works and the bias score IS published beside "
    "this verdict with its metric named - it simply does not answer this question."
)

#: THE THREE-STATE DECLARATION, shared by the four requirements that read an
#: operator-declared field. Added 2026-11-25 when those fields landed on the Plan record.
#:
#: Each of these four used to carry a reason that OPENED by asserting the field did not
#: exist ("The AVA use-case record has no model field", "No deployment-region field
#: exists"). That was true until the fields shipped and is now false, so the reasons are
#: replaced rather than edited - a closed gap rendered as an open one sends an operator
#: looking for work that is already possible.
#:
#: NOT DECLARED IS NOT THE SAME AS NONE APPLY, and that distinction is the whole reason
#: these read as three states rather than a boolean. `None` means nobody has answered;
#: `["none-apply"]` means somebody assessed it and the answer is none. The source platform
#: could not express the second, which is precisely the defect REQ-19 records: it reads an
#: absent framework mapping as an absent obligation, so every unassessed use case passes
#: its fair-lending test. An unanswered question must not satisfy a control.
#:
#: THE CONSTANT THAT USED TO FOLLOW THIS COMMENT IS GONE, and the comment is kept because
#: the three-state rule it states still governs the four declaration requirements - it just
#: lives in their EVALUATORS now rather than in a shared string. A wired requirement may not
#: carry a static reason (see `_eval_declared_classifications` and friends in
#: `services/govern_use_case_gate_service.py`, where each states its own not-declared
#: wording), so the rule had to move out of the table even though it did not change.

# RETRACTED 2026-11-29, AND KEPT RATHER THAN DELETED. This constant is referenced by NO
# CODE - the approvals requirements were wired on 2026-11-25 and stopped using it - but four
# other files cite it BY NAME while discussing it as a stale artefact
# (`models/govern_use_case_approvals.py`, `models/govern_use_case_evidence.py`,
# `tests/test_approval_use_case_attribution.py` twice). Deleting the symbol would orphan
# those citations, so the text is corrected in place instead.
#
# ITS CENTRAL CLAIM WAS FALSE AND ITS OWN STATED VERIFICATION WAS FALSE WITH IT. It read:
# "No approval record joins to a use case. `/api/v1/approval-requests` and
# `services/approval_policy_engine.py` carry no use-case field (grepped: zero hits for
# `use_case`)". At HEAD, `api/routes/approval_requests.py` DECLARES `scope_use_case_id`
# (~:208), REQUIRES it on `POST /{id}/attribute` (~:246, where a validator raises when it
# coerces to None), and WRITES it (~:816/:840) while preserving the prior value in
# `attribute_history`. The read half is `GovernUseCaseApprovalService`.
#
# One clause survived and is now beside the point: `approval_policy_engine.py` does still
# have zero `use_case` hits - correctly, because attribution belongs on the REQUEST, not on
# the rule that decided it. Quoting that as evidence of an absent join was the error.
#
# A grep count written into a comment is a measurement with an expiry date and no alarm on
# it. That is the reusable lesson, and it is why the correction says what to re-run rather
# than asserting a new count.
_NO_APPROVALS_JOIN = (
    "RETRACTED: this blocker is no longer true and is referenced by no requirement. "
    "Approval decisions ARE attributable to a use case - `/api/v1/approval-requests` "
    "declares, requires on attribute, and writes `scope_use_case_id`, and "
    "`GovernUseCaseApprovalService` reads it. REQ-17 and REQ-20 were wired on 2026-11-25. "
    "`computed.go_no_go` remains deliberately NOT a substitute for a recorded decision: it "
    "is arithmetic over the scoring model and reads 'CONDITIONAL GO' on a record whose "
    "every sub-score is still the default."
)

_NO_CONDITIONS_STORE = (
    "AVA has no approval-conditions store. The source platform carries a `conditions` list "
    "on the use case itself; nothing in `models/prioritization.py` or the Govern operations "
    "table holds one, so neither the existence of conditions nor their verification status "
    "can be read."
)

_NO_FRAMEWORK_JOIN = (
    "Regulatory frameworks are not mapped per use case in AVA. The compliance catalog is "
    "org-level - 826 controls keyed by (framework, control id) - and nothing links a "
    "framework to a `uc-` anchor, so neither 'which frameworks apply' nor 'therefore this "
    "obligation does not' can be established."
)


GATE_REQUIREMENTS: Dict[LifecycleStage, StageGate] = {
    # ── Submitted -> Risk Assessed ──────────────────────────────────────────────
    LifecycleStage.SUBMITTED: StageGate(
        from_stage=LifecycleStage.SUBMITTED,
        next_stage=LifecycleStage.RISK_ASSESSED,
        approver=None,
        auto_advance=True,
        requirements=(
            # (a) WIRED. `governance_map()` reads the registry record's own name.
            GateRequirementSpec(
                id="REQ-01",
                name="Use case name provided",
                source_check="name",
                signal=SIGNAL_PLAN_RECORD,
                narrowed_from=(
                    "Use case name and description provided. NARROWED: "
                    "`DeclaredGovernance` carries `name` and not `description`, and this "
                    "module will not open a second scan of the prioritization table to "
                    "read one field - two readers of one table is how two surfaces start "
                    "disagreeing about how many use cases exist. Reporting this `met` on "
                    "the name alone while the published name claimed both would be the "
                    "half-evidence pass this port exists to remove, so the claim is cut "
                    "down to what is read."
                ),
            ),
            # (a) WIRED. Either declared owner satisfies it; HKMA A.2 wants the business
            # one named, but the source asked only for "an owner".
            GateRequirementSpec(
                id="REQ-02",
                name="Owner assigned",
                source_check="owner",
                signal=SIGNAL_PLAN_RECORD,
            ),
            # (b) UNMEASURABLE.
            GateRequirementSpec(
                id="REQ-03",
                name="Model selected",
                source_check="model",
                # WIRED 2026-11-25. The model a use case selected, declared on its record. Shape-validated free text rather than an enum - AWS keeps adding models, and a closed list would refuse a true declaration and send the operator back to declaring nothing. Never canonicalised: a profile wraps ONE model, so a prefix match would change which model the record claims.
                signal="prioritization-table:UseCase declaration fields (operator-declared)",
            ),
            GateRequirementSpec(
                id="REQ-04",
                name="Deployment regions specified",
                source_check="deploymentRegions",
                # WIRED 2026-11-25. The regions a use case deploys to, declared on its record. Validated against the AWS region SHAPE, never expanded from a usage-type prefix - `APS3` is ap-south-1, not ap-southeast-3, and a wrong map produces a confident wrong answer.
                signal="prioritization-table:UseCase declaration fields (operator-declared)",
            ),
            # WIRED 2026-11-29, ONCE THE BLOCKER IT RECORDED WAS GENUINELY CLOSED.
            #
            # The blocker was ACCURATE when written: `BusinessCase.scope_use_case_id` was
            # declared and validated with no frontend path setting it, so the column was
            # structurally empty and no verdict could be read from it. It was closed by
            # BUILDING the writer - a use-case picker in
            # `frontend/src/components/business_cases/BusinessCaseDrawer.tsx`, reached from
            # `components/BusinessCases.tsx` on route `/business-cases`, writing the anchor
            # on both create and update.
            #
            # A CORRECTION WORTH KEEPING, because it nearly inverted this entry. A parallel
            # inventory pass reported that the writer ALREADY EXISTED and that this blocker
            # was therefore a stale claim holding the requirement hostage. On that basis the
            # first version of this comment asserted the blocker "was FALSE when written".
            # It was not: the inventory had read the WORKTREE, where the writer existed only
            # as another agent's uncommitted diff, and reported an in-flight change as
            # pre-existing capability. `git show HEAD:<file>` returns zero occurrences of
            # the field in both the drawer and its offline store. So the order of events is
            # the opposite of what was first recorded here, and the lesson is the sharper
            # one: **on a dirty tree shared by parallel work, an inventory must read HEAD,
            # never the worktree** - otherwise a fix's own code reads as evidence the fix was
            # never needed. This repo already records the mirror-image hazard, a fix's own
            # COMMENT read as a live bug report.
            #
            # MEASURED AGAINST THE LIVE DEMO ACCOUNT after the writer landed: 7 business
            # cases, exactly ONE carrying an anchor, verified to survive a re-read rather
            # than merely being echoed. So the column is no longer structurally empty, and an
            # absence here is now a MEASURED zero - which is precisely what makes a verdict
            # possible. An operator can act on "attribute the business case"; nobody could
            # act on "not measurable".
            #
            # WHAT MET MEANS, and the limit that travels with it: a business case is
            # ATTRIBUTED to this use case and carries a non-empty description. Nobody has
            # judged whether the justification is ADEQUATE, and this gate deliberately does
            # not try - an attributed case with a description is documentation, which is what
            # the requirement asks for. A record with an empty description is reported UNMET
            # as a shell rather than counted, because "documented" is the whole claim.
            GateRequirementSpec(
                id="REQ-05",
                name="Business justification documented",
                source_check="businessJustification",
                signal="business-cases:BusinessCase.scope_use_case_id -> BusinessCaseStore.list()",
                source_defect=(
                    "The source platform read `bool(uc.get('businessJustification'))` - a "
                    "free-text field on the use-case row itself, with no business case "
                    "behind it, so any non-empty string satisfied it."
                ),
            ),
            GateRequirementSpec(
                id="REQ-06",
                name="Data classifications identified",
                source_check="dataClassifications",
                # WIRED 2026-11-25. The data classifications declared on the use-case record, from a controlled vocabulary GRC owns. Distinct from the guardrail `sensitiveInformationPolicy`, which is a RUNTIME control and a different fact from what the use case declares it handles.
                signal="prioritization-table:UseCase declaration fields (operator-declared)",
            ),
        ),
    ),
    # ── Risk Assessed -> Threat Modeled ─────────────────────────────────────────
    LifecycleStage.RISK_ASSESSED: StageGate(
        from_stage=LifecycleStage.RISK_ASSESSED,
        next_stage=LifecycleStage.THREAT_MODELED,
        approver="CRO",
        auto_advance=True,
        requirements=(
            # (a) WIRED TO THE TIER STORE. REWIRED 2026-12-01, operator-directed.
            #
            # It read `SIGNAL_PLAN_SCORES` until then, which meant a requirement named "Risk
            # tier assigned" was satisfied by Plan sliders and never consulted the tier store
            # at all - so it could report MET with no ten factor scores, no approver and no
            # date. The all-defaults guard it carried was honest about UNSCORED and could not
            # be honest about UNTIERED, because its only input was a different model's output.
            #
            # The NAME is also corrected here. "Critical/High/Medium/Low" was a fourth risk
            # vocabulary, matching neither the Plan composite nor `RiskTier` 1-4; the
            # methodology's own labels are Low / Moderate / High / and the Tier 4 predicate.
            GateRequirementSpec(
                id="REQ-07",
                name="Risk tier assigned and signed (ten factors, Tier 1-4)",
                source_check="risk",
                signal=SIGNAL_TIER_RECORD,
            ),
            GateRequirementSpec(
                id="REQ-08",
                name="Regulatory frameworks mapped",
                source_check="frameworks",
                # WIRED 2026-11-25. The regulatory frameworks declared on the use-case record. The catalog-backed terms resolve to real control sets; the off-catalog ones are published with a null catalog id rather than hidden, because declaring one creates an obligation AVA cannot evidence.
                signal="prioritization-table:UseCase declaration fields (operator-declared)",
            ),
            # (a) WIRED 2026-12-01 TO A NEW ATTESTATION ARTEFACT. Was the NINTH DISHONEST
            # CHECK and was the last of the three requirements this port called unwireable.
            #
            # IT COULD NOT BE CLOSED BY WIRING THE AVAILABLE SIGNAL, which is why it stayed
            # open so long. `effective_controls(tier)` has always enumerated what a tier
            # demands, but this spec's own reason records the trap: "What a tier DEMANDS is
            # not evidence that somebody IDENTIFIED it, and grading the demand would pass
            # every use case of that tier identically." Wiring it would have converted an
            # ungraded control into a permanent pass.
            #
            # So it took a new ARTEFACT, not a new wire:
            # `SecurityRequirementsAttestation` - the control set as identified, by a named
            # person, at a stated tier, with the date. The SAME MOVE that closed REQ-07
            # earlier the same day, and the two had one defect between them: a gate grading
            # a COMPUTATION where it should read an ATTESTATION.
            #
            # AND IT NEEDED NO NEW `UnmeasurableKind`. Both failure states are MEASURED, so
            # both are UNMET rather than unmeasurable - "nobody identified them" and
            # "identified at a superseded tier" are absences somebody can act on, not gaps
            # in AVA's knowledge. That is what makes this requirement genuinely closed under
            # the standing rule: it can report `met` from real evidence AND `unmet` from a
            # measured absence.
            GateRequirementSpec(
                id="REQ-09",
                name="Security requirements identified and signed per risk tier",
                source_check="security_requirements",
                signal=SIGNAL_SECURITY_REQUIREMENTS,
                source_defect=(
                    "The source's check is `bool(uc.get('risk'))`. It reports that per-tier "
                    "security requirements were IDENTIFIED on the evidence that a tier "
                    "EXISTS - which is REQ-07's question, already asked one row above. It "
                    "is the only one of the nine that reads a real field, which is what "
                    "makes it the easiest to port by accident."
                ),
                # CORRECTED 2026-11-30. The final sentence read "Nothing in AVA enumerates
                # the controls a tier demands for one use case", and that is FALSE:
                # `effective_controls(tier) -> TierControlSet` enumerates exactly that,
                # cumulatively, and this gate engine already calls it for approver
                # resolution. The CONCLUSION survives the correction, but for a different
                # reason - which matters, because the stale clause pointed at the easiest
                # possible wrong fix.
                #
                # DO NOT WIRE THIS TO `effective_controls`. That would report security
                # requirements as IDENTIFIED on the evidence that the TIER TABLE HAS ROWS
                # for that tier - a property of the methodology, not of the use case - so
                # every Tier 3 use case in the estate would pass identically, forever,
                # including one nobody has looked at. It is this requirement's own
                # `source_defect` one step removed, and it is HARDER to spot than the
                # original precisely because `TierControlSet` is a real structured answer
                # rather than a bare boolean. The spec's own note that REQ-09 "is the only
                # one of the nine that reads a real field, which is what makes it the
                # easiest to port by accident" applies to that port too.
                # `unmeasurable_reason` REMOVED 2026-12-01, and removing it is the point
                # rather than bookkeeping: three separate gates enforce that a requirement
                # cannot both declare a signal and explain why it cannot be measured, and
                # they are right - a wired requirement carrying that explanation is a
                # contradiction. The same removal was made for REQ-19 when it was wired.
                #
                # IT HAD ALSO BECOME LITERALLY FALSE. It opened "AVA holds no RECORD that
                # anyone identified this use case's security requirements", and AVA now
                # holds exactly that record. Leaving it would have been the
                # stale-correction-propagating-forward failure this module's own history is
                # full of.
                #
                # THE ARGUMENT IN IT IS PRESERVED BECAUSE IT IS WHY THE CLOSE LOOKS LIKE
                # THIS, and it is worth having in full:
                #
                #   "AVA holds no RECORD that anyone identified this use case's security
                #    requirements. The per-tier control set IS enumerable -
                #    `effective_controls(tier)` returns the cumulative policies and testing
                #    a tier demands - and `GovernUseCaseControlPostureService.get_posture`
                #    derives a per-use-case posture from it, but that read PERSISTS NOTHING
                #    and is recomputed every time, so nothing attests that a named person
                #    did the work. What a tier DEMANDS is not evidence that somebody
                #    IDENTIFIED it, and grading the demand would pass every use case of that
                #    tier identically. The source platform is worse still: it checks
                #    `bool(uc.get('risk'))` and persists only a count per tier
                #    ({'Critical': 12, 'High': 8, 'Medium': 5, 'Low': 3}) computed at
                #    stage-entry, so even there nothing was stored to check against."
                #
                # Every clause of that is still true about the DEMAND; what changed is that
                # an artefact now exists for the IDENTIFICATION, so the gate has something
                # to read that is not the demand. `source_defect` is kept and untouched - it
                # describes the source platform, which has not changed.
            ),
        ),
    ),
    # ── Threat Modeled -> Evaluated ─────────────────────────────────────────────
    LifecycleStage.THREAT_MODELED: StageGate(
        from_stage=LifecycleStage.THREAT_MODELED,
        next_stage=LifecycleStage.EVALUATED,
        approver="Security Team",
        auto_advance=False,
        requirements=(
            # WIRED 2026-11-25, all three, to the use-case artefact store. This stage was
            # the last of the eight with nothing an operator could act on.
            #
            # WHAT THE JOIN IS, and the limit it carries: `ArtefactRecord` is keyed by
            # `use_case_id`, so a recorded threat model / architecture document / dependency
            # map is attributable to a use case for the first time. The store records that a
            # NAMED PERSON ASSERTED, on a stated date, that the artefact exists - it does not
            # read the artefact. So `met` here means "an attestation is on file", never "the
            # threat model is complete and reviewed".
            #
            # THAT IS A DELIBERATE CHOICE AND IT IS WEAKER THAN IT LOOKS, so each kind's spec
            # in `models/govern_use_case_artefacts.py` carries a required
            # `what_a_record_does_not_prove` that is published to the UI beside the tick.
            # The alternative - leaving all three unmeasurable forever - is what shipped
            # before, and an unmeasurable requirement is not a stronger control than an
            # attested one, it is an absent one.
            #
            # The verdict mapping is the store's own, stated on `ArtefactVerdict`:
            # `recorded` -> met, `absent` -> UNMET (a MEASURED absence), `unknown` ->
            # unmeasurable. `absent` must never collapse into `unknown` or an unreadable
            # store reports a use case with no threat model - a control finding manufactured
            # out of an outage.
            GateRequirementSpec(
                id="REQ-10",
                # RENAMED 2026-11-30, from "MAESTRO/STRIDE threat model completed". The old
                # name asserted two specific methodologies that NOTHING CHECKS, and the
                # artefact kind spec said so in the same breath: its
                # `what_a_record_does_not_prove` reads "That the threat model is complete,
                # that it follows MAESTRO or STRIDE, ... `method` ... [is] DECLARED by
                # whoever recorded them and [is] not checked against anything." Two strings
                # inside one spec object, one claiming the lens and one disclaiming it.
                #
                # THE NEW NAME IS DELIBERATELY NARROWER THAN THE FEATURE. "Threat model
                # recorded under a declared lens" was the obvious alternative and it is the
                # SAME DEFECT with a different claim: `method` is optional, so a record with
                # no lens would satisfy a name promising one. A requirement name states what
                # the check PROVES; the lens is provenance and belongs in the observed
                # sentence, which `_eval_threat_model` now publishes.
                name="Threat model recorded",
                source_check="threat_model",
                signal="artefacts:ArtefactRecord.use_case_id -> ArtefactStore.get_artefacts(threat-model)",
                source_defect=(
                    "Circular: `STAGES.index(stage) >= 2`. Threat Modeled is index 2, so "
                    "the check is satisfied by the use case having reached the stage whose "
                    "exit it guards. It can never be false at the point it is asked."
                ),
            ),
            GateRequirementSpec(
                id="REQ-11",
                name="Architecture documented",
                source_check="architecture",
                signal="artefacts:ArtefactRecord.use_case_id -> ArtefactStore.get_artefacts(architecture)",
                source_defect=(
                    "`passed = True  # Assumed if at this stage`. Unconditional, and the "
                    "source says so in the comment beside it."
                ),
            ),
            GateRequirementSpec(
                id="REQ-12",
                name="Dependencies mapped",
                source_check="dependencies",
                # NOT joined to `/govern/model-dependencies`, deliberately. That surface is
                # MODEL-scoped and ~213s cold; a use case's dependencies are a different
                # quantity from the models its deployment chain touches, and rolling that
                # count up here would answer a question nobody asked. The record is an
                # attestation that a map exists, and its spec says so.
                signal="artefacts:ArtefactRecord.use_case_id -> ArtefactStore.get_artefacts(dependency-map)",
                source_defect=(
                    "`passed = True  # Assumed if at this stage`. Unconditional, same shape "
                    "as REQ-11."
                ),
            ),
        ),
    ),
    # ── Evaluated -> Reviewed ───────────────────────────────────────────────────
    LifecycleStage.EVALUATED: StageGate(
        from_stage=LifecycleStage.EVALUATED,
        next_stage=LifecycleStage.REVIEWED,
        approver=None,
        auto_advance=True,
        requirements=(
            GateRequirementSpec(
                id="REQ-13",
                name="Model evaluation score >= 97%",
                source_check="eval_score",
                # WIRED 2026-11-25. `EvalRun` gained `scope_use_case_id`, so an evaluation
                # run is attributable to a use case for the first time - the blocker this
                # requirement carried ("no evaluation run can be attributed to a use case")
                # is closed. Name and threshold agree here, which is why this one is a
                # straight wiring and REQ-14 below is not.
                signal="evaluations:EvalRun.scope_use_case_id -> EvaluationStore.runs_for_use_case",
                threshold=97,
            ),
            GateRequirementSpec(
                id="REQ-14",
                # RENAMED 2026-11-25, from "Safety testing passed (0% harmful)".
                #
                # THE PORTED LABEL PROMISED MORE THAN THE PORTED CHECK DELIVERS, and the two
                # shipped side by side: the name said ZERO harmful output while
                # `threshold=99` passes a model measured 99% safe. Those are different
                # claims, and rendering the stronger one over the weaker check is the defect
                # this module keeps finding - a gate occupying the place a real control would
                # have gone while reporting green.
                #
                # Resolved by moving the NAME to the check rather than the check to the name.
                # Raising the threshold to 100 would be inventing a stricter control than the
                # operator's own table states; leaving the name alone would keep a rendered
                # string that is false. The threshold is the declared numeric gate, so it
                # wins and the label now says what is actually compared.
                name="Safety testing passed (>= 99% safe)",
                source_check="safety_score",
                signal="evaluations:EvalRun.scope_use_case_id -> EvaluationStore.runs_for_use_case",
                threshold=99,
            ),
            GateRequirementSpec(
                id="REQ-15",
                name="Bias testing passed (DI >= 0.8)",
                source_check="bias_score",
                signal=SIGNAL_NONE,
                threshold=0.2,
                unmeasurable_reason=_BIAS_METRIC_MISMATCH,
            ),
            GateRequirementSpec(
                id="REQ-16",
                name="Test cases >= 100",
                source_check="test_cases",
                # WIRED 2026-11-25 by the same join as REQ-13.
                signal="evaluations:EvalRun.scope_use_case_id -> EvaluationStore.runs_for_use_case",
                threshold=100,
            ),
        ),
    ),
    # ── Reviewed -> Approved ────────────────────────────────────────────────────
    LifecycleStage.REVIEWED: StageGate(
        from_stage=LifecycleStage.REVIEWED,
        next_stage=LifecycleStage.APPROVED,
        approver="MRM Committee",
        auto_advance=False,
        requirements=(
            GateRequirementSpec(
                id="REQ-17",
                name="MRM committee review completed",
                source_check="mrm_review",
                # WIRED 2026-11-25. Reads `decided_review_bodies`, drawn from RECORDED decisions only
                # - a decision the queue auto-approved without consulting the policy engine is
                # excluded, because its stored shape is byte-identical to a real approval and its own
                # comment can read AUTO-APPROVED. Distinct from REQ-20 by BODY: this gate names the
                # MRM Committee, REQ-20's stage names the AI Governance Committee, and collapsing the
                # two would repeat the defect REQ-09 records one row earlier - reading a real field
                # and reporting a different fact.
                signal="approval-requests:scope_use_case_id -> GovernUseCaseApprovalService.get_approvals",
                source_defect=(
                    "Circular: `STAGES.index(stage) >= 4`. Reviewed is index 4, so the "
                    "check asserts the review happened because the use case is at the "
                    "stage the review produces."
                ),
            ),
            GateRequirementSpec(
                id="REQ-18",
                name="Evidence package complete",
                source_check="evidence_complete",
                # WIRED 2026-11-30, by calling a read that was built FOR this requirement
                # and had no caller: `GovernComplianceEvidenceService.use_case_evidence`,
                # whose own first line records that it is "THE ENTRY POINT
                # `models/govern_use_case_gates.py` REQ-18 WAS MISSING".
                #
                # THE RECORDED BLOCKER WAS HALF STALE, the same shape as REQ-28's. It read:
                # "AVA's evidence store is control-scoped, not use-case-scoped:
                # `GovernComplianceEvidenceService` keys every item on (framework, control
                # id) and carries no use-case field, so the five artefacts this requirement
                # counts cannot be gathered for one use case. Counting the account's whole
                # evidence corpus against a per-use-case threshold would let one use case's
                # package be satisfied by another's artefacts."
                #
                #   * The FIRST half is false. `EvidenceItem.scope_use_case_id` exists,
                #     `PK_USE_CASE_EVIDENCE = "USECASE_CHAIN_EVIDENCE"` is a real partition,
                #     and `use_case_evidence` / `all_use_case_evidence` are real reads.
                #   * The SECOND half is permanent and is honoured: nothing counts the
                #     account's corpus, and the verdict is per use case by construction.
                #
                # `threshold` IS DELIBERATELY NOT THE PREDICATE. 5 is the source platform's
                # `anchored_item_count >= 5`, kept here because this model's convention is
                # to record the source's declared number. The store refuses it in terms -
                # "five of anything satisfies it, and the five WRONG things satisfy it
                # identically" - and so does the evaluator. COMPLETE means every control of
                # every in-scope framework carries anchored, unexpired, `measured` evidence
                # AND the store is durable.
                signal=(
                    "govern-compliance:USECASE_CHAIN_EVIDENCE rows -> "
                    "GovernComplianceEvidenceService.use_case_evidence, scoped by the use "
                    "case's declared regulatory_frameworks"
                ),
                threshold=5,
                source_defect=(
                    "The source counts artefacts: `len(evidence) >= 5`. A count of what "
                    "somebody happened to record has its own population as its "
                    "denominator, so five of anything satisfies it and the five WRONG "
                    "things satisfy it identically - a use case can hold a complete "
                    "package for a framework it is not subject to and none for the one it "
                    "is."
                ),
            ),
            GateRequirementSpec(
                id="REQ-19",
                name="Fair lending analysis (if applicable)",
                source_check="fair_lending",
                # WIRED 2026-12-01 by operator decision, and it can still never report
                # `met`. That is not a contradiction: the APPLICABILITY half is determinable
                # from the declared frameworks (REQ-08's read), while the TEST half needs a
                # disparate-impact ratio AVA does not have. So the three arms are
                # NO_POPULATION (no declaration - applicability unknown), NOT_APPLICABLE
                # (declared, no fair-lending framework) and NO_SIGNAL (SUBJECT and
                # unevidenced). The third is the population a regulator would ask about, and
                # AVA published nothing about it until this was wired.
                signal=(
                    "prioritization-table:UseCase.regulatory_frameworks (operator-declared) "
                    "-> fair-lending applicability; the disparate-impact TEST remains "
                    "unmeasurable, so `met` is unreachable by construction"
                ),
                threshold=0.1,
                source_defect=(
                    "`not needs_fl or (bias is not None and bias <= 0.1)`, where `needs_fl` "
                    "tests whether ECOA/FCRA/FHA/HMDA is among the mapped frameworks. A use "
                    "case with NO frameworks mapped therefore PASSES: the absence of the "
                    "mapping is read as the absence of the obligation. Not one of the nine "
                    "circular/unconditional checks, but the same direction of error."
                ),
                # CORRECTED 2026-11-30 - and the correction was forced by a gate rather than
                # noticed. This read: "Both halves are unreadable. Applicability needs the
                # framework mapping (REQ-08, unmeasurable) and the test needs a bias
                # measurement (REQ-15, unmeasurable)." REQ-08 had been WIRED for days, so
                # the first half was false, and the requirement's whole recorded
                # justification for staying unwired rested on it.
                #
                # `test_no_unmeasurable_reason_cites_a_WIRED_requirement_as_its_blocker`
                # exists because this was the FOURTH reason found stale in four days. It
                # went red on this exact clause the moment it was written.
                # NO `unmeasurable_reason` - the model REQUIRES it exactly when `signal is
                # SIGNAL_NONE` and forbids it otherwise, so wiring the requirement means
                # retiring the reason rather than leaving it as stale prose. Its content is
                # not lost: it is now the `_eval_fair_lending` docstring plus the three arms'
                # own reason strings, which is where a reader meets it.
                #
                # THE REASON IT USED TO CARRY ENDED "...wiring that is a pending decision
                # precisely because 'not applicable' must not be rendered as a pass." That
                # condition is discharged by `UnmeasurableKind.NOT_APPLICABLE` being its own
                # member rather than folded into a verdict - not by the decision having been
                # taken.
            ),
        ),
    ),
    # ── Approved -> Onboarding ──────────────────────────────────────────────────
    LifecycleStage.APPROVED: StageGate(
        from_stage=LifecycleStage.APPROVED,
        next_stage=LifecycleStage.ONBOARDING,
        approver="AI Governance Committee",
        auto_advance=False,
        requirements=(
            GateRequirementSpec(
                id="REQ-20",
                name="Approval decision recorded",
                source_check="approval_record",
                # WIRED 2026-11-25. Reads `decision_recorded`, which is True only when an approver
                # recorded an approve or deny AND it is attributed to this use case. NULL rather than
                # False on a dead or TRUNCATED read - the gate tests `usable`, not `live`, because a
                # capped partition read makes a zero a floor.
                signal="approval-requests:scope_use_case_id -> GovernUseCaseApprovalService.get_approvals",
            ),
            GateRequirementSpec(
                id="REQ-21",
                name="Conditions documented",
                source_check="conditions_set",
                # WIRED 2026-11-25. Reads `documented`, which is False on a complete read finding no
                # conditions - outstanding work somebody can do, not an absence of obligation.
                signal="govern-operations:USECASE_CONDITION rows -> GovernUseCaseConditionsService.get_conditions",
                source_defect=(
                    "`len(conditions) > 0 or risk in ['Low', 'Medium']`. The second arm "
                    "makes every Low or Medium use case satisfy 'Conditions documented' "
                    "with no conditions documented."
                ),
            ),
            GateRequirementSpec(
                id="REQ-22",
                name="Service approval granted",
                source_check="service_approval",
                # WIRED 2026-11-30. The blocker was a WIRING GAP IN A FEATURE THAT EXISTED -
                # `ServiceApprovalService` was keyed on a service slug with no use-case field
                # anywhere on the run record - and it was closed by adding the anchor to that
                # store, not by finding the blocker wrong.
                #
                # THE READ REFUSES THE CIRCULARITY THIS REQUIREMENT WAS PORTED WITH, which is
                # the part worth knowing. `RunStatus.COMPLETED` IS NOT A GRANTED APPROVAL:
                # the pipeline's real verdict is one of APPROVED / APPROVED WITH EXCEPTIONS /
                # REQUIRES REMEDIATION and exists ONLY inside the run's own approval report,
                # so a remediation-required run is byte-identical on the row to an approved
                # one. Reading status as verdict would have reproduced the `source_defect`
                # below through a new mechanism - and the local simulator writes
                # `**Verdict:** APPROVED` unconditionally, so it would have looked correct in
                # dev and been wrong in production. The read parses the report instead,
                # longest-phrase-first so APPROVED WITH EXCEPTIONS is not collapsed into
                # APPROVED.
                #
                # Six independent unmeasured states all produce `unknown` and never
                # `not-granted`: a failed Query, a truncated Query, an unparseable stored
                # row, an unreadable report, an unparseable report, and no artifact store
                # configured. Only `NoSuchKey` and a never-completed run are treated as
                # measured negatives.
                #
                # MET IS CURRENTLY UNREACHABLE ON THIS ESTATE AND THAT IS HONEST: the
                # service-approval table holds 0 rows, and no UI path writes the anchor yet,
                # so every use case reports a MEASURED `not-granted`. That is the actionable
                # answer and it was previously unobtainable.
                signal="service-approval:ServiceApprovalRun.scope_use_case_id -> ServiceApprovalService.service_approval_state",
                source_defect=(
                    "Circular: `STAGES.index(stage) >= 5`. Approved is index 5, so the "
                    "service approval is asserted from the approval stage it is supposed to "
                    "be evidence for."
                ),
            ),
        ),
    ),
    # ── Onboarding -> Deployed ──────────────────────────────────────────────────
    LifecycleStage.ONBOARDING: StageGate(
        from_stage=LifecycleStage.ONBOARDING,
        next_stage=LifecycleStage.DEPLOYED,
        approver="Platform Engineering",
        auto_advance=True,
        requirements=(
            # (a) WIRED - one of only two of the nine that a real AVA signal can answer.
            # The fleet reads `GetAgent.guardrailConfiguration` per classic Bedrock agent,
            # which is a MEASURED presence or absence, and leaves it None for an AgentCore
            # runtime because `GetAgentRuntime` has no such field at all. The evaluator
            # honours all three states; see it for why a use case with no attributed agent
            # is unmeasurable rather than vacuously met.
            GateRequirementSpec(
                id="REQ-23",
                name="Bedrock guardrails configured",
                source_check="guardrails_active",
                signal=SIGNAL_FLEET_POLICY,
                needs_live_signals=True,
                source_defect=(
                    "Circular: `STAGES.index(stage) >= 6`. Onboarding is index 6, so a use "
                    "case at Onboarding is guardrailed by definition. The same platform's "
                    "`run_trust_stack_check` repeats the shape "
                    "(`'PASS' if stage in ['Deployed','Revalidated','Onboarding']`)."
                ),
            ),
            GateRequirementSpec(
                id="REQ-24",
                name="IAM roles configured (least privilege)",
                source_check="iam_configured",
                # WIRED 2026-11-25, AND IT CAN FAIL BUT NEVER PASS. The Build posture join
                # resolves each of this use case's agents to its execution role and reads
                # the role's permissions, so an OVER-GRANT is measurable - but the absence
                # of a detected over-grant is not proof of least privilege, and policy
                # CONDITIONS are not parsed, so a Date-bounded grant reads like an unbounded
                # one. `least_privilege_verdict` is asymmetric by design and the evaluator
                # honours that: `over-granted` is UNMET, everything else is UNMEASURABLE.
                # Reporting MET here would be the strongest claim in the table resting on
                # the weakest evidence.
                #
                # `needs_live_signals` flipped to True in the same edit: answering this
                # costs the fleet fan-out (~38-66s cold, two AWS calls per agent), so it
                # must not sit on a default readiness path.
                signal="fleet+iam+cloudwatch:per-use-case Build posture (agents via ava:use-case-id)",
                needs_live_signals=True,
                source_defect=(
                    "`passed = True  # Assumed during onboarding`. Unconditional."
                ),
            ),
            GateRequirementSpec(
                id="REQ-25",
                name="CloudWatch monitoring active",
                source_check="monitoring_active",
                # WIRED 2026-11-25. Decided ONLY on vended-log DELIVERY CONFIGURATION, never
                # on whether datapoints came back: an agent that returned no datapoints is
                # an agent nobody invoked, which is a different fact from monitoring being
                # off, and the Build posture response keeps the two in separate fields for
                # exactly this reason (`datapoints_present` is consulted by no branch).
                # `needs_live_signals` is True for the same cost reason as REQ-24.
                signal="fleet+iam+cloudwatch:per-use-case Build posture (agents via ava:use-case-id)",
                needs_live_signals=True,
            ),
            # (a) WIRED - the second of the two. CloudTrail is legitimately an
            # ACCOUNT-scoped control rather than a per-use-case one, so answering it at
            # account scope is not a scope substitution: the fact exists at that scope.
            # The evaluator says so in `observed` rather than leaving a reader to assume
            # the trail was checked for this use case specifically.
            GateRequirementSpec(
                id="REQ-26",
                name="CloudTrail logging enabled",
                source_check="cloudtrail_active",
                signal=SIGNAL_CLOUDTRAIL,
                needs_live_signals=True,
                source_defect=(
                    "`passed = True  # Always on`. CloudTrail is not always on - an account "
                    "can have zero trails, and a trail can exist with `IsLogging=false`, "
                    "which is the state that produces no evidence at all."
                ),
            ),
            # WIRED 2026-11-25, to the same artefact store as REQ-10/11/12. The baseline is
            # the fourth artefact kind; a record attests that a reference state was captured,
            # with the metrics, window and threshold in the record's own fields.
            #
            # REQ-31 IS DELIBERATELY NOT WIRED WITH IT, and the old blocker said these two
            # "travel together" - they do not any more. A captured baseline is an artefact
            # someone records; drift DETECTED AGAINST that baseline is a measurement nothing
            # in AVA performs. Wiring REQ-31 off this same record would report "no drift"
            # from the mere existence of a baseline, which is the unconditional-pass shape
            # this whole port removes.
            GateRequirementSpec(
                id="REQ-27",
                name="Drift detection baseline set",
                source_check="drift_baseline",
                signal="artefacts:ArtefactRecord.use_case_id -> ArtefactStore.get_artefacts(drift-baseline)",
                source_defect=(
                    "`bool(uc.get('deployed'))` - a deployment DATE read as a baseline "
                    "having been captured. The two are unrelated: a use case can be "
                    "deployed with nothing captured, and the source would report its drift "
                    "baseline set."
                ),
            ),
        ),
    ),
    # ── Deployed -> Revalidated ─────────────────────────────────────────────────
    LifecycleStage.DEPLOYED: StageGate(
        from_stage=LifecycleStage.DEPLOYED,
        next_stage=LifecycleStage.REVALIDATED,
        approver="MRM Committee",
        auto_advance=True,
        requirements=(
            GateRequirementSpec(
                id="REQ-28",
                name="Revalidation evaluation completed",
                source_check="reval_eval",
                # WIRED 2026-11-30, by JOINING TWO READS THAT ALREADY EXISTED rather than
                # by building a signal: the revalidation ANCHOR the tiering service
                # publishes (`revalidation.anchored_at`) and the per-use-case evaluation
                # read REQ-13/14/16 already use. The verdict is a date comparison -
                # "is there a completed attributed run later than the last confirmation of
                # fitness".
                #
                # THE RECORDED BLOCKER WAS HALF STALE AND HALF PERMANENT, and separating
                # the halves is what made this wireable. It read: "The EVALUATION is still
                # unaddressable from a use case, for the reason REQ-13 gives, so there is
                # nothing to read that says one was completed. The lifecycle history DOES
                # record a transition INTO Revalidated, and reading that would be the same
                # circularity the source's stage-index checks have."
                #
                #   * The FIRST half is stale. REQ-13 is wired; `EvalRun.scope_use_case_id`
                #     exists and `EvaluationStore.runs_for_use_case` reads it. The
                #     evaluation IS addressable from a use case now.
                #   * The SECOND half is permanent and is still obeyed. This evaluator does
                #     NOT read the entry into `Revalidated` as the answer. It uses the
                #     PREVIOUS confirmation as a clock ORIGIN - strictly in the past
                #     relative to the decision - and takes its evidence from an evaluation
                #     run's own date in a different store. A clock origin is not a verdict.
                #
                # A SCHEDULE IS STILL NOT THIS REQUIREMENT, which the old reason had right:
                # `RevalidationDue` says when a re-check is DUE, this says whether one
                # HAPPENED. Both are published and neither substitutes for the other.
                signal=(
                    "evaluations:EvalRun.scope_use_case_id -> "
                    "EvaluationStore.runs_for_use_case, dated against "
                    "tiering:revalidation.anchored_at"
                ),
                source_defect=(
                    "The platform this table came from checked a STAGE INDEX - the use "
                    "case had reached Revalidated, therefore the revalidation evaluation "
                    "was complete. That asserts the gate's own outcome as its evidence, so "
                    "the requirement could never fail once somebody moved the stage."
                ),
            ),
            GateRequirementSpec(
                id="REQ-29",
                name="All conditions verified",
                source_check="conditions_verified",
                # WIRED 2026-11-25. Reads `all_verified`, which is NULL when no condition is recorded
                # rather than True. The platform this was ported from computed `all(c['status'] ==
                # 'Active' for c in conditions) if conditions else True`, so a use case with NO
                # conditions PASSED 'all conditions verified'. The response model now refuses to be
                # constructed in that shape at all, so the defect cannot be reintroduced by a caller
                # writing the obvious one-liner.
                signal="govern-operations:USECASE_CONDITION rows -> GovernUseCaseConditionsService.get_conditions",
                source_defect=(
                    "`all(c['status'] == 'Active' for c in conditions) if conditions else "
                    "True`. A use case with no recorded conditions passes 'All conditions "
                    "verified'."
                ),
            ),
            # (a) WIRED. `Incident.scope_use_case_id` is a real per-use-case join, written
            # by the create and update routes. Not one of the nine - the source reads a real
            # `monitoring.incidents` counter - but it is the only requirement on this
            # transition AVA can answer, so it is wired rather than left with the rest.
            GateRequirementSpec(
                id="REQ-30",
                name="No active incidents",
                source_check="no_incidents",
                signal=SIGNAL_INCIDENTS,
                threshold=0,
            ),
            GateRequirementSpec(
                id="REQ-31",
                name="Drift within threshold",
                source_check="drift_ok",
                signal=SIGNAL_NONE,
                threshold=2.0,
                unmeasurable_reason=(
                    "No drift measurement exists in AVA. The Operations SLA engine measures "
                    "latency, error rate, throughput and availability; none of those is "
                    "model drift, and substituting one would publish a different quantity "
                    "under this requirement's name. The source parses a percentage out of "
                    "a hand-maintained string (`monitoring['drift'] = '0.3%'`)."
                ),
            ),
        ),
    ),
}


#: Governance stages with no gate, and WHY - published rather than left as a hole.
#: `Revalidated` is a cycle back to Deployed, not a step onward, so it has no next stage
#: whose entry requirements could be listed. The source platform has the same gap and
#: reports it as `'Stage "X" has no advancement path'`; the difference here is that the
#: reason is a stated property of the axis rather than a dictionary miss.
STAGES_WITHOUT_A_GATE: Dict[LifecycleStage, str] = {
    LifecycleStage.REVALIDATED: (
        "Revalidated is a CYCLE, not a step: its only forward transition is back to "
        "Deployed (REVALIDATION_CYCLE), so there is no next stage whose entry requirements "
        "could be attested. A revalidated use case is re-governed by the Deployed gate on "
        "its next period, which is where REQ-28 to REQ-31 live."
    ),
}


# ──────────────────────────── response models ────────────────────────────


class RequirementResult(BaseModel):
    """One requirement, evaluated. `reason` is mandatory for anything but `met`."""

    id: str
    name: str
    verdict: RequirementVerdict
    source_check: str = Field(
        description=(
            "The AI Trust platform's own `field`/`check` token for this requirement, "
            "carried through so the port is traceable to the row it came from."
        )
    )
    signal: str = Field(
        description=(
            "The AVA read that produced the verdict, named as a re-runnable measurement. "
            f"{SIGNAL_NONE!r} means no AVA signal answers this question at all."
        )
    )
    threshold: Optional[float] = Field(
        None,
        description=(
            "The source's numeric threshold, kept as a number. Present even when the "
            "verdict is unmeasurable: the bar is a fact about the requirement, not about "
            "whether anybody cleared it."
        ),
    )
    observed: Optional[str] = Field(
        None,
        description=(
            "What was actually read, including its scope. Null only when nothing was read."
        ),
    )
    reason: Optional[str] = Field(
        None,
        description=(
            "Why the verdict is not `met`. MANDATORY for `unmet` and `unmeasurable` - a "
            "verdict with no reason is the shrug this module replaced a false pass with."
        ),
    )
    unmeasurable_kind: Optional[UnmeasurableKind] = Field(
        None,
        description=(
            "Set exactly when the verdict is `unmeasurable`. One kind per distinct problem, "
            "because they need distinct fixes - see UnmeasurableKind. Deliberately NOT "
            "stating the count: this said 'Five kinds' while the enum held six, which is "
            "the rot every hardcoded count in a comment eventually reaches. The promotion "
            "policy derives its verdict-class axis from the enum for the same reason."
        ),
    )
    narrowed_from: Optional[str] = Field(
        None,
        description=(
            "Set when this requirement's name is narrower than the source's, naming the "
            "part of the claim that is not measured here. A `met` verdict on a narrowed "
            "requirement must not be read as satisfying the wider one."
        ),
    )
    source_defect: Optional[str] = Field(
        None,
        description=(
            "What the source platform's own check did, for the rows that were rewritten "
            "rather than ported. Published so this port's judgement is auditable rather "
            "than merely asserted."
        ),
    )


class ReadinessBlocker(BaseModel):
    """A requirement standing between a use case and its next stage.

    Includes `unmeasurable` as well as `unmet`, with the verdict on the row. A reader
    asking "what is stopping this" needs the unknowns too - they are what stops `ready` -
    and labelling them is what keeps them from reading as failures somebody caused.
    """

    requirement_id: str
    requirement: str
    verdict: RequirementVerdict
    reason: Optional[str] = None


class UseCaseReadinessResponse(BaseModel):
    """Whether one use case can advance, and what is in the way.

    THE FOUR COUNTS PARTITION, ALWAYS: `met + unmet + unmeasurable == total_requirements`.
    Asserted in the gates, because a requirement silently failing to be classified is how a
    gate quietly shrinks - and the source's two-bucket `met` / `blockers` split had no third
    bucket to drop one into.
    """

    use_case_id: str
    name: Optional[str] = None
    current_stage: Optional[LifecycleStage] = Field(
        None,
        description=(
            "Null when the use case has never entered the governed lifecycle. NOT "
            "defaulted to the first stage: entering is a recorded decision."
        ),
    )
    band: Optional[str] = Field(
        None, description="pre-governance | governance | terminal. Null when ungoverned."
    )
    next_stage: Optional[LifecycleStage] = None
    approver: Optional[str] = Field(
        None,
        description=(
            "Who signs this transition off, from the source table. Null means no approver "
            "is required - which is NOT the same as unknown, and is why `auto_advance` is "
            "published beside it. THIS IS THE STAGE'S ANSWER ALONE; read "
            "`effective_approver` for the one that accounts for the use case's risk tier."
        ),
    )
    effective_approver: Optional[EffectiveApprover] = Field(
        None,
        description=(
            "Who must actually sign, reconciling the field above with the approver the use "
            "case's RECORDED risk tier requires - see `models/govern_use_case_approver.py` "
            "for why the two maps disagree and why the more senior wins. Null only when "
            "the tier store could not be read at all, which is NOT the same as an untiered "
            "use case: that case resolves to the stage's approver with a stated reason. "
            "Both inputs are always published on it, so the field above is never lost."
        ),
    )
    auto_advance: Optional[bool] = Field(
        None,
        description=(
            "Whether the source platform would advance this transition without a human "
            "once every requirement is met. Published as a PROPERTY OF THE GATE, not as a "
            "promise: nothing in AVA advances a stage automatically - "
            "`POST /{id}/transition` is the only writer and it is OPERATOR-gated."
        ),
    )
    requirements_apply: bool = Field(
        description=(
            "False for a pre-governance stage, a terminal stage, a governance stage with no "
            "gate, and an ungoverned use case. When False the requirement list is EMPTY AND "
            "`not_applicable_reason` says why - an empty list on its own reads as 'all "
            "requirements met', which is the single most dangerous shape on this surface."
        )
    )
    not_applicable_reason: Optional[str] = Field(
        None, description="Mandatory whenever `requirements_apply` is False."
    )
    ready: bool = Field(
        description=(
            "True only when at least one requirement applies, NOTHING is unmet, and "
            "NOTHING is unmeasurable. A gate cannot be ready over unknowns, which is the "
            "one behavioural difference from the source platform: there, `ready = "
            "len(blockers) == 0` over a boolean grading in which nine checks could not "
            "return False."
        )
    )
    requirements: List[RequirementResult] = Field(default_factory=list)
    met_count: int = 0
    unmet_count: int = 0
    unmeasurable_count: int = 0
    total_requirements: int = 0
    readiness_pct: Optional[float] = Field(
        None,
        description=(
            "met / (met + unmet) as a percentage - the MEASURED subset only. NULL, never 0, "
            "when nothing was measurable: a 0% over an empty denominator reads as total "
            "failure when it means total ignorance. `readiness_denominator` and "
            "`readiness_basis` state the denominator on the wire so the number cannot be "
            "re-divided by a reader against the wrong total."
        ),
    )
    readiness_denominator: int = Field(
        0,
        description=(
            "met + unmet. Unmeasurable requirements are EXCLUDED rather than counted as "
            "unmet - putting an unmeasured row in a denominator as if it had been measured "
            "is the same error as counting an ungraded SLA as a missed one."
        ),
    )
    readiness_basis: str = Field(
        "",
        description="One sentence naming the denominator and what was left out of it.",
    )
    blockers: List[ReadinessBlocker] = Field(default_factory=list)
    live: bool
    source: str
    note: Optional[str] = None


class UseCaseReadinessRow(BaseModel):
    """One use case on the portfolio readiness strip."""

    use_case_id: str
    name: Optional[str] = None
    current_stage: Optional[LifecycleStage] = None
    next_stage: Optional[LifecycleStage] = None
    requirements_apply: bool
    ready: bool
    blocker_count: int
    unmeasurable_count: int
    readiness_pct: Optional[float] = None


class ReadinessBlockerRef(BaseModel):
    """`UC-004: Model evaluation score >= 97%`, as data rather than as a formatted string.

    The pair the source platform's UI renders as a blocker chip. `use_case_id` and
    `requirement` are the two the chip needs; `verdict` travels with them so an unknown is
    never drawn as a failure, and `use_case_name` is carried so the chip can label by name
    where one exists without a second lookup.
    """

    use_case_id: str
    use_case_name: Optional[str] = None
    requirement_id: str
    requirement: str
    verdict: RequirementVerdict


class PortfolioReadinessResponse(BaseModel):
    """How many use cases can advance, how many cannot, and what is blocking them.

    THE FOUR BUCKETS PARTITION: `ready + blocked + not_applicable + ungoverned ==
    total_use_cases`. Asserted in the gates. `not_applicable` and `ungoverned` are separate
    on purpose - a use case parked in Ideation and a use case with no lifecycle record at
    all are different facts, and the source platform's pipeline summary had only
    `ready_to_advance` and `blocked`, so both of those would have landed in `blocked`.
    """

    rows: List[UseCaseReadinessRow] = Field(default_factory=list)
    total_use_cases: int = 0
    ready_count: int = 0
    blocked_count: int = Field(
        0,
        description=(
            "Governed, at a gate, and not ready. READ THIS WITH "
            "`blocked_by_unmeasurable_only_count` BELOW, never alone - it merges two "
            "different facts and only one of them is work."
        ),
    )
    #: ADDED 2026-11-30, AND THE REASON IS THE WHOLE POINT OF THIS MODULE.
    #:
    #: `blocked_count` folds together a use case with a real UNMET requirement and a use
    #: case whose only non-met requirements are UNMEASURABLE. The row level has never
    #: confused those - unmeasurable renders slate, never rose, pinned by a frontend gate -
    #: but the AGGREGATE did, and the aggregate is the number an executive reads first. So
    #: the three-valued verdict model this table exists to introduce was collapsing back
    #: into two at the headline, which is where it matters most.
    #:
    #: Found by a parity audit against the platform this gate table was ported from, not by
    #: any test: every per-row assertion passed because every per-row behaviour was correct.
    #:
    #: NOT a colour change and NOT a note. A note already existed and was rendered - "N of M
    #: blocker(s) are UNMEASURABLE rather than unmet" - and it was not enough, because the
    #: COUNT beside it still said "blocked" in rose. A reader who takes one number takes the
    #: count. This is the fifth bucket that makes the partition honest.
    blocked_by_unmeasurable_only_count: int = Field(
        0,
        description=(
            "Of `blocked_count`, how many are blocked ONLY by unmeasurable requirements - "
            "nothing unmet, so there is no work for anyone to do. Evidence this platform "
            "cannot currently produce, not a failure. In the platform this table was ported "
            "from every one of these would have been reported READY, because its verdict "
            "was a boolean and absent evidence passed."
        ),
    )
    not_applicable_count: int = Field(
        0,
        description=(
            "Governed, but at a stage with nothing to attest: pre-governance, terminal, or "
            "a governance stage with no gate (Revalidated). Not blocked and not ready."
        ),
    )
    ungoverned_count: int = Field(
        0,
        description=(
            "No lifecycle record at all, so there is no stage to compute a gate from. "
            "Deliberately not folded into `blocked`: nothing is blocking these, nobody has "
            "started them."
        ),
    )
    top_blockers: List[ReadinessBlockerRef] = Field(default_factory=list)
    distinct_blocking_requirements: int = Field(
        0,
        description=(
            "How many DIFFERENT requirements appear across all blockers. Published beside "
            "`top_blockers` because the list is truncated, and a truncated list with no "
            "cardinality beside it invites a reader to treat the top N as the whole set."
        ),
    )
    live: bool
    source: str
    note: Optional[str] = None


# ──────────────────────────── derived helpers ────────────────────────────


def gate_for(stage: Optional[LifecycleStage]) -> Optional[StageGate]:
    """The gate out of `stage`, or None when the stage has none."""
    if stage is None:
        return None
    return GATE_REQUIREMENTS.get(stage)


def all_requirement_specs() -> Tuple[GateRequirementSpec, ...]:
    """Every requirement on the table, in stage order then declaration order.

    DERIVED from `GATE_REQUIREMENTS` rather than kept as a second list, so the census in
    the gates ("31 requirements, REQ-01..REQ-31") cannot be satisfied by a list that has
    drifted from the table it describes.
    """
    return tuple(
        req
        for stage in GATE_REQUIREMENTS
        for req in GATE_REQUIREMENTS[stage].requirements
    )
