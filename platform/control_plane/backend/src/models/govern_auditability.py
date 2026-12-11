"""Making agentic AI auditable, from grounding to proof: the three questions, and what AVA
can actually answer for each.

PURPOSE, as the operator stated it, and it is stored VERBATIM below rather than paraphrased:
help auditors and risk functions - internal audit, model risk, AI risk and governance -
understand what makes an agentic workload auditable. Three questions:

  * Is the context agents reason over correct?
  * Do agents act only within their permissions?
  * Can the workload produce evidence that supports trust in agents' determinations and
    actions?

WHY THIS IS A MODEL AND NOT A DOCUMENT. A document asserting "AVA evidences X" is true on
the day it is written and unfalsifiable afterwards. Every durable lesson in this repo points
the same way: a hand-maintained list is not a gate, a correction that lands only in prose
gets re-introduced, and a figure is made durable by being re-derived at the moment of use
rather than by having once been measured. So the statement is structured data with a test
that can fail:

  * Every route a pillar CLAIMS as a signal is asserted to exist in the live FastAPI app.
    A deleted or renamed route turns the claim red instead of leaving it quietly false. The
    population is the app's own route table - maintained for the app, not for the test.
  * Every coverage verdict uses the EXISTING three-valued vocabulary
    (`RequirementVerdict` + `UnmeasurableKind`), imported rather than redeclared, so this
    surface cannot drift into a fourth way of saying "we do not know". The platform already
    has four risk vocabularies too many; see `AUDITABILITY_PROVENANCE.not_confirmed`.
  * The pillar set is TOTAL over an enum, so a fourth pillar cannot be added without
    deciding its question, its audience and its signals.

AND THE STATEMENT CARRIES ITS OWN PROVENANCE, which is the part that makes it honest rather
than promotional. The three QUESTIONS are the operator's, quoted. The MAPPING of AVA
machinery onto them is an inference by whoever wrote this module, and it is marked as such:
`confirmed_by_operator=False`. An auditor reading a coverage claim is entitled to know which
half they are looking at. This mirrors `FactorSetProvenance` in `govern_use_case_tiering`,
deliberately and for the same reason - that model's factor set is PROVISIONAL and says so,
and a statement about auditability that was less honest than the risk model it describes
would be self-refuting.

A NOTE ON WHAT THIS SURFACE MUST NEVER DO. It reports coverage, never assurance. "AVA can
read this signal" is not "this control is effective", and an auditability statement that
blurred the two would be the most consequential version of the defect this platform exists
to prevent: an unmeasured control rendered as a pass. Every verdict here is about whether
EVIDENCE CAN BE PRODUCED, and `met` is defined accordingly.
"""

from __future__ import annotations

from enum import Enum
from typing import Dict, List, Optional, Tuple

from pydantic import BaseModel, ConfigDict, Field

# IMPORTED, NOT REDECLARED. The gate engine owns the three-valued verdict axis and its
# reason kinds; this surface borrows both so an auditor sees one vocabulary across the
# readiness strip, the evidence package and this statement. Adding a local enum here would
# be the "two surfaces, two words for one thing" failure the evidence module's mirrored
# `EvidenceGapKind` exists to prevent - and that mirror is already enforced by a test.
from models.govern_use_case_gates import RequirementVerdict, UnmeasurableKind

# IMPORTED, NOT RETYPED, AND A GATE ENFORCES THAT. `test_the_invoke_capability_census_is_
# stated_in_exactly_one_place` went red on this module for restating the figure twice, which
# is a pointed place to have committed it: a statement about auditability that retyped a
# measurement would have two copies free to diverge, and the whole argument of this file is
# that a number is made durable by being re-derived rather than by having once been measured.
# The gate was right and the fix is to cite the source.
from models.govern_model_enforcement import INVOKE_CAPABILITY_CENSUS


# ───────────────────────────── the audience ─────────────────────────────


class AuditAudience(str, Enum):
    """Who asks these questions. Named because the ANSWER differs by asker.

    Not decoration: internal audit wants to know whether a record exists and is complete,
    model risk wants to know whether a determination can be reproduced and challenged, and
    an AI risk function wants to know whether the control set matches the assessed risk
    tier. The same signal satisfies one and not another, so a pillar names its askers and a
    gap is stated against the asker it blocks.
    """

    INTERNAL_AUDIT = "internal-audit"
    MODEL_RISK = "model-risk"
    AI_RISK_AND_GOVERNANCE = "ai-risk-and-governance"


AUDIENCE_CONCERNS: Dict[AuditAudience, str] = {
    AuditAudience.INTERNAL_AUDIT: (
        "Does a record exist, is it complete over a stated window, and is it tamper-evident? "
        "Internal audit is testing the CONTROL, so an absent record and an unreadable one "
        "are different findings and must not be collapsed."
    ),
    AuditAudience.MODEL_RISK: (
        "Can a determination be reproduced and challenged - the inputs, the model version, "
        "the prompt, the retrieved context and the decision, for one specific invocation? "
        "Model risk needs the particular case, not the aggregate."
    ),
    AuditAudience.AI_RISK_AND_GOVERNANCE: (
        "Does the control set actually applied match the risk the workload was assessed to "
        "carry, and who signed that assessment? This is the question the risk tier exists to "
        "answer, which is why an untiered use case is a governance gap and not a backlog item."
    ),
}


# ───────────────────────────── the three pillars ─────────────────────────────


class AuditPillar(str, Enum):
    """The three questions, as pillar ids. TOTAL over every table in this module.

    `GROUNDING` / `AUTHORITY` / `PROOF` are short handles; the operator's QUESTION is the
    authority and is stored verbatim in `PILLAR_QUESTIONS`. The handles exist so code can
    key on something stable while the rendered text stays the operator's words.
    """

    GROUNDING = "grounding"
    AUTHORITY = "authority"
    PROOF = "proof"


#: The operator's three questions, VERBATIM. Do not reword these - they are the requirement.
#:
#: Quoting rather than paraphrasing is the same discipline `sr26Provenance.ts` applies to a
#: regulator's text, and for the same reason: a paraphrase of a scope statement is where a
#: claim quietly becomes stronger than its source. "Is the context agents reason over
#: correct?" is a narrower question than "is the agent correct", and the difference is the
#: whole pillar.
PILLAR_QUESTIONS: Dict[AuditPillar, str] = {
    AuditPillar.GROUNDING: "Is the context agents reason over correct?",
    AuditPillar.AUTHORITY: "Do agents act only within their permissions?",
    AuditPillar.PROOF: (
        "Can the workload produce evidence that supports trust in agents' determinations "
        "and actions?"
    ),
}

#: What each question MEANS in terms an engineer can build against, written so the scope is
#: arguable rather than vague. An auditability statement whose scope cannot be disputed
#: cannot be audited either.
PILLAR_SCOPE: Dict[AuditPillar, str] = {
    AuditPillar.GROUNDING: (
        "Where an agent's context comes from and whether AVA can show it was the right "
        "context: retrieval sources and their freshness, prompt construction and version, "
        "data classification of what was retrieved, and any measurement of whether the "
        "output was faithful to it. NOT whether the agent's conclusion was correct - that is "
        "a model-performance question and this pillar deliberately does not claim it."
    ),
    AuditPillar.AUTHORITY: (
        "What an agent is PERMITTED to do, what it ACTUALLY did, and whether AVA can show "
        "the second sat inside the first: execution-role scope, guardrails, tool and action "
        "restriction, approval gates ahead of privileged actions, kill switches, and drift "
        "between intended and deployed policy. A plan is not an act, so a control that can "
        "only propose a change is reported separately from one that can apply it."
    ),
    AuditPillar.PROOF: (
        "Whether, after the fact, someone can reconstruct what an agent decided, on what "
        "basis and under whose authority - and show the record is complete over a stated "
        "window and tamper-evident. Completeness without a window is not a measurement, and "
        "a hash that is not a hash is worse than no hash at all."
    ),
}

#: Which askers each pillar primarily serves. A list, because they overlap - and ordered
#: with the asker whose question the pillar most directly answers first.
PILLAR_AUDIENCES: Dict[AuditPillar, Tuple[AuditAudience, ...]] = {
    AuditPillar.GROUNDING: (
        AuditAudience.MODEL_RISK,
        AuditAudience.AI_RISK_AND_GOVERNANCE,
    ),
    AuditPillar.AUTHORITY: (
        AuditAudience.AI_RISK_AND_GOVERNANCE,
        AuditAudience.INTERNAL_AUDIT,
    ),
    AuditPillar.PROOF: (
        AuditAudience.INTERNAL_AUDIT,
        AuditAudience.MODEL_RISK,
    ),
}


# ───────────────────────────── a signal ─────────────────────────────


class SignalKind(str, Enum):
    """HOW a signal is obtained, because it determines what the evidence is worth.

    An auditor's first question about any figure is where it came from, and these four are
    not interchangeable:

      `measured`  - read from an AWS API or a store at request time. The strongest.
      `declared`  - a human typed it into AVA. Real evidence of an ASSERTION, and evidence
                    of nothing else. A declared data classification is not a measured one.
      `derived`   - computed from other signals. Only as good as its inputs, and it inherits
                    their unmeasured parts, which is why `partial-coverage` exists.
      `seeded`    - demonstration content. NEVER evidence. Present in the model so a seeded
                    row can be named and excluded rather than quietly counted; this platform
                    holds 759 seeded compliance verdicts that no aggregate reads, and that
                    separation is structural rather than a discipline.
    """

    MEASURED = "measured"
    DECLARED = "declared"
    DERIVED = "derived"
    SEEDED = "seeded"


class AuditSignal(BaseModel):
    """One thing AVA can read that bears on one pillar's question.

    `route` IS LOAD-BEARING AND IS VERIFIED. It must name a path that exists in the live
    FastAPI app; `test_auditability_statement.py` asserts exactly that against the app's own
    route table. That is what stops this statement citing a capability that has been renamed
    or deleted - the failure mode of every architecture document ever written.
    """

    model_config = ConfigDict(extra="forbid")

    id: str = Field(description="Stable id, e.g. 'GRD-01'. Referenced by gaps.")
    name: str
    #: The API path, exactly as registered. Asserted to exist in the app.
    route: str = Field(
        description=(
            "The registered route path. Verified against the live app's route table, so a "
            "renamed route breaks the claim instead of silently invalidating it."
        )
    )
    #: What it actually reads - the AWS API, table or field. THE PREDICATE, not a summary.
    reads: str = Field(
        description=(
            "The concrete predicate: the AWS API call, DynamoDB partition or declared field. "
            "A signal described without its predicate is the error this repo records as "
            "'carry the method with the number' - the method is where the error usually is."
        )
    )
    kind: SignalKind
    #: Does the response carry the honest-degrade triple? A signal without it cannot tell an
    #: unreadable store from an empty one, which is the shape that produces believable wrong
    #: answers.
    carries_honesty_triple: bool
    #: Reachable from a rendered screen, traced from the shell. A capability an auditor
    #: cannot open is a capability they cannot use, and this repo's recorded error is a FILE
    #: fact restated as a SCREEN fact - a renderer must itself be rendered.
    screen_reachable: Optional[bool] = Field(
        default=None,
        description="True/False when traced; None when not verified. None is not False.",
    )
    #: For AUTHORITY especially: can this control only PLAN, or can it APPLY? A POST is not
    #: an act. Five of one module's first 'fifteen writes' were plan-only POSTs.
    can_apply: Optional[bool] = Field(
        default=None,
        description="None for a read-only signal; False for plan-only; True for a real write.",
    )
    note: Optional[str] = None


# ───────────────────────────── coverage ─────────────────────────────


class PillarCoverage(BaseModel):
    """What AVA can evidence for one pillar, in the platform's own verdict vocabulary.

    `verdict` ANSWERS "CAN EVIDENCE BE PRODUCED", never "is the control effective". The
    distinction is the whole reason this module exists: an auditability statement that said
    `met` for a control it had merely read would be the unmeasured-control-rendered-as-a-pass
    defect, committed on the surface specifically built to prevent it.
    """

    model_config = ConfigDict(extra="forbid")

    pillar: AuditPillar
    verdict: RequirementVerdict
    #: Required whenever the verdict is UNMEASURABLE, and forbidden otherwise - the same
    #: contract the gate engine enforces on a requirement result.
    unmeasurable_kind: Optional[UnmeasurableKind] = None
    #: Why, in terms of the remedy. Each `UnmeasurableKind` names a DISTINCT fix and the
    #: reason has to say which one applies.
    reason: str
    #: The question an auditor would ask that AVA cannot answer today. Stated as the auditor
    #: would put it, not as the engineer would deflect it.
    unanswerable: Tuple[str, ...] = ()


class AuditabilityGap(BaseModel):
    """A named, actionable gap. Blocks a specific asker, which is how it gets prioritised."""

    model_config = ConfigDict(extra="forbid")

    id: str
    pillar: AuditPillar
    summary: str
    blocks: Tuple[AuditAudience, ...]
    #: The signal ids this gap concerns, if any. Empty when the gap is the ABSENCE of a
    #: signal rather than a limitation of one - which is itself the more serious case.
    signals: Tuple[str, ...] = ()
    remedy: str


# ───────────────────────────── provenance ─────────────────────────────

AUDITABILITY_STATUS = "PROVISIONAL - the questions are the operator's, the mapping is not"


class AuditabilityProvenance(BaseModel):
    """What is confirmed about this statement and what is not. Travels WITH every response.

    THE SPLIT IS THE POINT, and it is the same device `FactorSetProvenance` uses for the risk
    factor set. The three questions came from the operator verbatim and are not in doubt.
    Everything else here - which AVA capability answers which question, what counts as `met`,
    how the pillars are bounded - is an inference by whoever wrote this module. An auditor
    who cannot tell those apart is being handed an opinion wearing the costume of a finding.
    """

    model_config = ConfigDict(extra="forbid")

    status: str = AUDITABILITY_STATUS
    confirmed_by_operator: bool = Field(
        default=False,
        description=(
            "False. The QUESTIONS are the operator's; the mapping of machinery onto them is "
            "not confirmed, and a coverage claim derived from an unconfirmed mapping must "
            "not be presented to an auditor as an approved position."
        ),
    )
    confirmed: List[str] = Field(
        default_factory=lambda: [
            "The three questions, verbatim, and that they are the ones to answer.",
            "The audience: internal audit, model risk, AI risk and governance.",
            "That the statement reports whether EVIDENCE CAN BE PRODUCED, never whether a "
            "control is effective.",
        ]
    )
    not_confirmed: List[str] = Field(
        default_factory=lambda: [
            "Which AVA capability answers which question - the pillar/signal mapping.",
            "The pillar boundaries. GROUNDING excludes model performance by my choice, not "
            "by the operator's instruction, and that exclusion is arguable.",
            "The coverage verdicts themselves, each of which rests on a censused capability "
            "rather than on an audit of that capability.",
            "Whether three pillars are the right decomposition at all. Residual risk, "
            "third-party and supply-chain provenance, and human-oversight effectiveness are "
            "all auditability concerns that do not obviously belong to any of the three.",
        ]
    )
    #: Named so the reader can go and check the thing I checked.
    method: str = Field(
        default=(
            "Capabilities were censused by reading the route modules and the services behind "
            "them, and by driving the live local backend against the demo account. Each "
            "signal's `route` is additionally verified to exist in the app's own route table "
            "by test, so this statement cannot cite a route that no longer exists."
        )
    )


# ───────────────────────────── the response ─────────────────────────────


class AuditPillarView(BaseModel):
    """One pillar, assembled: the question, who asks, what answers it, and what does not."""

    model_config = ConfigDict(extra="forbid")

    pillar: AuditPillar
    question: str
    scope: str
    audiences: List[AuditAudience]
    audience_concerns: Dict[str, str]
    signals: List[AuditSignal]
    coverage: Optional[PillarCoverage] = None
    gaps: List[AuditabilityGap] = Field(default_factory=list)
    #: Counts, DERIVED on assembly rather than stored, so they cannot disagree with the lists
    #: above. A stored count beside the list it counts is this repo's most repeated rot.
    signal_count: int = 0
    measured_signal_count: int = 0


class AuditabilityStatement(BaseModel):
    """The whole statement. Carries its own provenance and its own completeness.

    `census_complete` IS THE HONESTY FLAG AND IT IS NOT COSMETIC. Three pillars rendered with
    no signals reads as "we have a three-part auditability story" - reassuring, and empty. A
    reader cannot tell an unfinished census from a measured finding of "nothing answers this"
    unless the response says which it is, and those two states could not be further apart in
    what they mean for an audit.
    """

    model_config = ConfigDict(extra="forbid")

    purpose: str = Field(
        default=(
            "Making agentic AI auditable, from grounding to proof. Helping auditors and risk "
            "functions - internal audit, model risk, AI risk and governance - understand what "
            "makes an agentic workload auditable."
        ),
        description="The operator's framing, quoted.",
    )
    pillars: List[AuditPillarView]
    provenance: AuditabilityProvenance = Field(default_factory=AuditabilityProvenance)
    #: False while any pillar has no censused signals. See the class docstring.
    census_complete: bool = False
    #: The honest-degrade triple this platform uses everywhere. `live` here is about whether
    #: the STATEMENT is fully assembled, and the field is present so this surface speaks the
    #: same language as every other one rather than inventing a private flag.
    live: bool = False
    source: str = "declared"
    note: str = ""


# ───────────────────────────── assembly ─────────────────────────────
#
# PURE, and deliberately not a service. This statement reads no AWS API and no table - it is
# declared structure plus a censused signal list - so putting it behind a service singleton
# would imply a measurement that does not happen. `source="declared"` says the same thing on
# the wire. The ONE measured thing about it is whether the routes it cites still exist, and
# that is asserted by test rather than at request time, because a surface that probed its own
# citations on every call would pay 600 route lookups to tell a reader something a gate
# already guarantees.


#: Censused signals per pillar. EMPTY UNTIL A CENSUS POPULATES IT, and the emptiness is
#: reported rather than hidden - see `AuditabilityStatement.census_complete`.
#:
#: Declared here rather than in a database because these are facts about the PLATFORM, not
#: about any use case or account: "AVA can read guardrail configuration per agent" is true of
#: the codebase. A table would make it per-deployment, which is the wrong shape, and would
#: also make it editable without a review.
PILLAR_SIGNALS: Dict[AuditPillar, List[AuditSignal]] = {
    # ───────────── GROUNDING, censused 2026-12-01 ─────────────
    #
    # THE FILENAME HYPOTHESIS WAS FALSIFIED AND IT IS WORTH RECORDING WHY. A name-pattern
    # census over `routes/*.py` found 2 grounding modules against 10 for authority, which
    # suggested grounding was the thinnest pillar. A CONTENT census of the same corpus found
    # 40 of 107 route modules touching these concepts and ~25 frontend components. So
    # grounding is among the WIDEST pillars by surface area - and still the weakest by
    # evidence, which is the more useful and more worrying finding. Surface area is not
    # evidence, and a filename census measures almost nothing.
    AuditPillar.GROUNDING: [
        AuditSignal(
            id="GRD-01",
            name="Knowledge base inventory, embedding model and storage type",
            route="/api/v1/govern/knowledge-bases",
            reads=(
                "bedrock-agent:ListKnowledgeBases + GetKnowledgeBase + ListDataSources; "
                "`active = sum(kb.status == 'ACTIVE')`. Measured live: 2 ACTIVE knowledge "
                "bases, titan-embed-text-v2:0, OPENSEARCH_SERVERLESS."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "`live` is a floor: it is True only when nothing went unmeasured. Shows WHERE "
                "context is drawn from. Says nothing about whether any of it was retrieved."
            ),
        ),
        AuditSignal(
            id="GRD-02",
            name="Contextual-grounding filter coverage across guardrails",
            route="/api/v1/govern/guardrails/rai-posture",
            reads=(
                "bedrock:GetGuardrail per guardrail, counting a non-empty "
                "contextualGroundingPolicy.filters; denominator is guardrails whose "
                "GetGuardrail actually answered. Measured live: 8 of 11 = 72.7%."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "Publishes its denominator and declares it a FLOOR because paging stopped at "
                "a time budget. One of the better-behaved reads in the platform."
            ),
        ),
        AuditSignal(
            id="GRD-03",
            name="Grounding filter EFFICACY - does the control actually fire?",
            route="/api/v1/govern/controls/guardrail-efficacy",
            reads=(
                "bedrock-runtime:ApplyGuardrail against a frozen corpus whose payload "
                "contradicts its own grounding source. Measured: 6 of 10 guardrails fired, "
                "0 failed to fire, 4 unmeasured."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "THE STRONGEST GROUNDING ARTEFACT IN THE PLATFORM - it proves a control fires "
                "rather than that it is configured. Currently stale (11 days, past a 48h "
                "horizon) because the probe is billable and the scheduler is off, so it "
                "reports live=False and says 'the unprobed are unmeasured, not passing'."
            ),
        ),
        AuditSignal(
            id="GRD-04",
            name="Published 'groundedness' score",
            route="/api/v1/govern/llm-quality/metrics",
            reads=(
                "100 - (contextual-grounding interventions / total guardrail invocations). "
                "NOT a faithfulness measurement. Reproduced exactly: 100 - 12/71 = 83.10."
            ),
            kind=SignalKind.DERIVED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "THREE DEFECTS, EACH INDEPENDENTLY MEASURED. (1) Its provenance is destroyed "
                "at the write: the producer records whether the figure came from guardrail "
                "containment or from Bedrock eval jobs, but publish_batch builds CloudWatch "
                "dimensions from ModelId and UseCase only, so the `sources` map survives in a "
                "log line and never reaches the screen. Two different quantities arrive as one "
                "`groundedness_score`. (2) The ratio divides two different populations - the "
                "numerator is scoped Operation=ApplyGuardrail, the denominator is not - so any "
                "inline intervention during InvokeModel/Converse is missing from the numerator "
                "while its invocation sits in the denominator. Direction of error: groundedness "
                "is systematically OVERSTATED. (3) ~94% of the denominator is AVA's own "
                "adversarial probe traffic (67 of 71 invocations), and the probe corpus is "
                "deliberately ungrounded, so roughly half the interventions are AVA tripping "
                "its own fixture. This is the figure most likely to be quoted at an auditor "
                "and least able to survive the follow-up question."
            ),
        ),
        AuditSignal(
            id="GRD-05",
            name="Invocation metadata (counts, tokens, stop reasons)",
            route="/api/v1/govern/invocation-safety/telemetry",
            reads=(
                "CloudWatch Logs Insights over the Bedrock model-invocation log group. "
                "Measured live: logging_enabled true, content_bodies_logged FALSE, 173 calls, "
                "299,296 output tokens; completion_calls / intervention_rate / "
                "guardrail_intervened all null."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "Exemplary degradation: when bodies are off it DROPS the queries that need "
                "them and publishes null rather than 0. Those nulls are the pillar's binding "
                "constraint made visible - see the gaps."
            ),
        ),
        AuditSignal(
            id="GRD-06",
            name="Declared data classification per use case",
            route="/api/v1/govern/use-case-portfolio/readiness",
            reads=(
                "The use case's own `data_classifications` declaration against a controlled "
                "vocabulary (REQ-06). Measured live: 11 use cases, 0 declarations."
            ),
            kind=SignalKind.DECLARED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "A DECLARATION, not a measurement, and nothing corroborates it - the field has "
                "zero references in any Macie, Glue or sensitivity service. The evaluator is "
                "honest: it reports UNMET on absence and distinguishes blank from 'none apply'."
            ),
        ),
        AuditSignal(
            id="GRD-07",
            name="Macie data-sensitivity estate",
            route="/api/v1/govern/macie/data-sensitivity",
            reads=(
                "macie2:GetBucketStatistics + DescribeBuckets + GetFindingStatistics. "
                "Measured live: 253 buckets, 3 sensitive, 248 not sensitive, 44 "
                "never_analyzed (flagged as a floor), 0 monitored by a recurring job."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "`never_analyzed = 44` BOUNDS this whole claim, is typed on the client, and is "
                "rendered NOWHERE - the screen enumerates only the four reassuring states. "
                "With no recurring classification job the figure decays with nothing to "
                "refresh it."
            ),
        ),
    ],
    # ───────────── AUTHORITY, censused 2026-12-01 ─────────────
    AuditPillar.AUTHORITY: [
        AuditSignal(
            id="AUT-01",
            name="Kill switch - arm/disarm an agent's execution role",
            route="/api/v1/govern/agent-killswitch/{agent_id}/arm",
            reads=(
                "iam:PutRolePolicy writing an inline Deny (AvaAgentKillSwitchDeny) over "
                "bedrock:InvokeModel / InvokeModelWithResponseStream / Converse plus "
                "agentcore actions, on the role from GetAgentRuntime.roleArn."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            can_apply=True,
            note=(
                "THE ONLY CONTROL IN THIS PILLAR THAT HAS ACTUALLY ACTED. Three limbs, honestly "
                "decomposed: access revocation is real; session termination has no session "
                "inventory to work from; inbound block has no non-destructive AWS mechanism. "
                "Render chain verified link by link from the shell, default-on tab."
            ),
        ),
        AuditSignal(
            id="AUT-02",
            name="Control-action receipts (the act record)",
            route="/api/v1/govern/agent-killswitch/audit/actions",
            reads=(
                "DynamoDB receipt store. Measured live: 82 receipts - 29 applied, 2 failed, "
                "51 refused - all dry_run=false, all 2026-10-28, limbs iam:PutRolePolicy / "
                "iam:DeleteRolePolicy against three AgentCore runtime roles."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "AND IT CANNOT BE CORROBORATED, WHICH MAKES IT THE PILLAR'S LARGEST PROBLEM. "
                "All three target roles return NoSuchEntity in this account and CloudTrail "
                "shows 0 matching PutRolePolicy/DeleteRolePolicy events in the window. The "
                "receipt carries no account id, no AWS request id and no CloudTrail event id, "
                "so it is unfalsifiable self-attestation about an act that may have happened "
                "in another account. Compounding: unverified_actor is 82 of 82, two receipts "
                "stored enum reprs ('ActionOutcome.APPLIED') so a value filter silently drops "
                "two applied containments, and the model-enforcement apply arm writes no "
                "receipt at all."
            ),
        ),
        AuditSignal(
            id="AUT-03",
            name="Attachment state - is a Deny on a role right now?",
            route="/api/v1/govern/enforcement/model-deny-plan",
            reads=(
                "iam:GetRolePolicy(RoleName, PolicyName=AvaModelGovernanceDeny) per target "
                "role, returning None rather than False on a failed read and refusing to "
                "publish a partial count. Independently re-measured across all 400 account "
                "roles: 0 attached."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            can_apply=False,
            note=(
                "The best-built predicate in the pillar. The PLAN half is incomplete and says "
                "so: plan_complete false, principal_completeness 'floor', 0 principals named "
                "and 18 excluded, so the blast radius is not reviewable."
            ),
        ),
        AuditSignal(
            id="AUT-04",
            name="Guardrail attachment per agent",
            route="/api/v1/govern/fleet/summary",
            reads=(
                "bedrock-agent:GetAgent.guardrailConfiguration for classic agents; for "
                "AgentCore runtimes has_policy stays None BY CONSTRUCTION because "
                "GetAgentRuntime publishes no guardrail field (key union verified directly). "
                "Measured live: 55 runtimes, 0 classic agents, 11 guardrails - so attached 0, "
                "measured-absent 0, UNKNOWN 55."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "The tri-state is honoured on the wire: unprotected null, policy_unmeasured "
                "55, pct_compliant null. The classic-agent branch is now dead code against "
                "this estate, and its comment still claims 'all 7 classic agents' where there "
                "are 0 - the same frozen-measurement defect the 30-of-38 incident recorded."
            ),
        ),
        AuditSignal(
            id="AUT-05",
            name="Cedar / Verified Permissions policy store",
            route="/api/v1/govern/verified-permissions/stores",
            reads=(
                "verifiedpermissions:ListPolicyStores + ListPolicies + GetSchema + "
                "ListIdentitySources. Measured live: 1 store, 19 policies (1 permit / 18 "
                "forbid), CEDAR_4, validation STRICT, 0 identity sources."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "REAL, not aspirational - and joined to nothing. The honesty handling is the "
                "best in the pillar (per-sub-read reason strings, any failure degrades the "
                "whole response, ResourceNotFound on GetSchema read as a measured 'no schema'). "
                "But nothing joins a policy store to an agent and no IsAuthorized decision log "
                "is read, so 'which of these 55 agents is authorized by those 19 policies' has "
                "no answer. Enforcement is by the AgentCore Gateway; AVA only describes it."
            ),
        ),
        AuditSignal(
            id="AUT-06",
            name="Guardrail inventory and intervention telemetry",
            route="/api/v1/govern/guardrails/telemetry",
            reads=(
                "bedrock:ListGuardrails + GetGuardrail + CloudWatch GetMetricData on "
                "Invocations and InvocationsIntervened. Measured live: 11 guardrails, 71 "
                "invocations, 60 interventions over 30 days."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "States its own unmeasurable explicitly: 'refusals are NOT MEASURED, not zero "
                "- AWS does not publish an InvocationsBlocked metric', with total_blocked null."
            ),
        ),
        AuditSignal(
            id="AUT-07",
            name="Gate thresholds - the standard models are judged against",
            route="/api/v1/govern/models/gate-thresholds",
            reads=(
                "AVA's own append-only threshold store. Measured live: quality_floor 0.95, "
                "safety_ceiling 0.01, min_records 500, set by a named operator on 2026-11-16, "
                "2 history entries."
            ),
            kind=SignalKind.DECLARED,
            carries_honesty_triple=True,
            screen_reachable=True,
            can_apply=True,
            note=(
                "Honest about itself: 'these thresholds were CHOSEN by an operator, not "
                "measured, and they re-judge every model in the estate.' It applies AVA's own "
                "verdict standard in AVA's own store - it changes no agent's permission."
            ),
        ),
        AuditSignal(
            id="AUT-08",
            name="Policy drift - observed calls vs a policy baseline",
            route="/api/v1/govern/policy-drift/analyze",
            reads=(
                "CloudTrail events for bedrock / bedrock-runtime / sagemaker compared against "
                "DEFAULT_POLICIES, a HARDCODED PYTHON DICT of dev-tool defaults. Harness "
                "attributed by User-Agent string. Measured live: 4,171 events, 0 findings."
            ),
            kind=SignalKind.DERIVED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "THE NAME INVITES THE WRONG READING. This is not drift between intended and "
                "DEPLOYED IAM policy; it is drift between AVA's own hardcoded defaults and "
                "observed API calls. An IAM-policy-drift control does not exist in this "
                "pillar. Sibling endpoints also disagree: /analyze reports live=True with 0 "
                "findings while /findings reports live=False, 'unavailable-fallback', '0 of 3 "
                "sources measured - an empty finding list here would assert compliance over a "
                "window nobody read.'"
            ),
        ),
        AuditSignal(
            id="AUT-09",
            name="Human attribution of an agent action",
            route="/api/v1/govern/iam/identity-center/accountability",
            reads=(
                "sso-admin:ListInstances + identitystore:ListUsers + cloudtrail:LookupEvents. "
                "Measured live: 2 of 3 limbs measured, fleet 55, owner_unmeasurable 55, "
                "owner_resolvable null, 400 events sampled, 0 with a human principal, all 400 "
                "AssumedRole."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=False,
            note=(
                "THE MOST HONEST READ IN THE PILLAR AND COMPLETELY UNREACHABLE - the client "
                "method has zero callers anywhere in the frontend, so no screen can open it. "
                "Its own note names the structural limit: 'the call path uses IAM principals "
                "directly, so the directory cannot attribute an invocation to a human no "
                "matter how completely it is populated.'"
            ),
        ),
    ],
    # ───────────── PROOF, censused 2026-12-01 ─────────────
    AuditPillar.PROOF: [
        AuditSignal(
            id="PRF-01",
            name="Use-case evidence package (31 items over six domains)",
            route="/api/v1/govern/use-case-portfolio/{use_case_id}/evidence",
            reads=(
                "The prioritization registry and tier store always; behind "
                "include_live_signals the fleet GetAgent + ListTagsForResource, the control-"
                "action feed, ~15 posture probes, GuardDuty and AWS Artifact. Measured live "
                "on the most advanced use case: 9 collected / 8 collectable / 14 "
                "not-collectable of 31."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "THE MOST MATURE PROOF SURFACE, and read the 9 carefully: 4 of them are "
                "account-scoped (GuardDuty, CloudTrail validation, digest delivery, Artifact), "
                "so only 5 of 31 are USE-CASE-scoped evidence. 14 of 31 are structurally "
                "no-signal and 4 are join-not-wired. Its content_sha256 is a real recomputable "
                "digest and the model explicitly refuses to call it tamper-evidence, 'because "
                "the digest travels in the same unsigned document'. The package is never "
                "persisted, so 'show me this as it stood on 1 November' has no artefact; a "
                "cold read also exceeded 300s."
            ),
        ),
        AuditSignal(
            id="PRF-02",
            name="Non-repudiation posture (21 controls)",
            route="/api/v1/govern/audit/posture",
            reads=(
                "33 distinct read-only AWS calls across 15 probes. Measured live: 8 met / 1 "
                "partial / 12 not met / 0 cannot-determine."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "Keeps `cannot_determine` STRUCTURALLY separate from `not_met` at one choke "
                "point, so a denial can never become a finding - the discipline the rest of "
                "the platform should copy. One defect: five controls publish a Bedrock "
                "logging-configuration read as the evidence for S3 versioning / Object Lock / "
                "KMS / lifecycle claims while making zero s3api calls, because there is no S3 "
                "destination to probe."
            ),
        ),
        AuditSignal(
            id="PRF-03",
            name="Audit event log (append-only in verb)",
            route="/api/v1/govern/audit/events/feed",
            reads=(
                "Single-partition DynamoDB Query, newest first. Measured live at limit=1000: "
                "105 total, 4 seeded, 101 measured, truncated false."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "THE BEST HONESTY VOCABULARY IN THE CENSUS: it publishes the identity "
                "`seeded + measured == total`, and distinguishes 'a measured zero from a table "
                "that answered' from 'a zero here is not a measured zero'. Three defects: the "
                "newest event is 19 days old and no field says so; category filters apply "
                "AFTER the cap so a narrow filter returns 0 where a wider limit returns 1; and "
                "single-event fetch swallows a read failure into a 404 'not found', turning a "
                "failed read into a positive claim that the event does not exist."
            ),
        ),
        AuditSignal(
            id="PRF-04",
            name="CloudTrail AI activity",
            route="/api/v1/govern/trail/ai-activity",
            reads=(
                "cloudtrail:LookupEvents filtered on EventSource in (bedrock, sagemaker), "
                "paged and bounded. Measured live: a constant 50 events at 1h, 24h AND 168h; "
                "ai-callers identical at 24h and 168h."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "THE FATAL GAP: get-event-selectors on the only trail returns DataResources = "
                "[]. Bedrock InvokeModel and Converse are CloudTrail DATA events, so they are "
                "logged nowhere - zero InvokeModel in 400 events across 7 days. A screen "
                "titled 'Recent AI-Service Activity' cannot see one model invocation and "
                "nothing says so. Also: LookupEvents reads CloudTrail's service-side event "
                "history, which has no digest and no validate-logs path, while the trail's "
                "LogFileValidationEnabled=true protects the S3 OBJECTS - so this surface reads "
                "the NON-attestable view of an attestable substrate."
            ),
        ),
        AuditSignal(
            id="PRF-05",
            name="Control attestations",
            route="/api/v1/govern/compliance/frameworks/{framework_id}/attestations",
            reads=(
                "DynamoDB attestation store. Re-derived live by three independent methods: 61 "
                "stored, 51 resolved against the catalog, 10 orphaned."
            ),
            kind=SignalKind.MEASURED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "NOT SIGNED BY ANYONE. The model has no signature, signed_at, signer, approver "
                "or digest field. Of 61 rows, `reviewed_by` is set on 8 and all 8 are a seeder "
                "placeholder address - so the only rows with a reviewer are the fake ones - and "
                "`evidence` is non-empty on 0. The write is `put_item` with NO "
                "ConditionExpression anywhere in the file: a blind overwrite, no version, no "
                "digest, PITR disabled. 53 of 61 rows were written by auto-detection which "
                "emits no audit event at all. Freshest row is 34 days old and nothing expires "
                "it. The orphan count IS disclosed on screen, derived live - good practice."
            ),
        ),
        AuditSignal(
            id="PRF-06",
            name="Compliance control catalog and evidence provenance",
            route="/api/v1/govern/compliance/frameworks/{framework_id}/controls/{control_id}/evidence",
            reads=(
                "The 826-control catalog (confirmed: 826 unique ids over 15 frameworks, no "
                "duplicates) plus an in-process evidence dict. Split re-derived: 0 measured / "
                "759 seeded / 67 unassessed."
            ),
            kind=SignalKind.SEEDED,
            carries_honesty_triple=True,
            screen_reachable=True,
            note=(
                "THE SEEDED/MEASURED SEPARATION IS STRUCTURAL AND I VERIFIED IT EMPIRICALLY: "
                "the backend filters to `provenance == 'measured'` before any coverage "
                "arithmetic, and 16 illustrative items moved coverage by 0.0. That is the "
                "property, not a discipline. The store itself is a class-level dict in process "
                "memory and the model says so at length, including 'do NOT add a hash chain "
                "over this dict - tamper-evidence theatre'. Residual: the EXPORTED attestation "
                "statement counts every item regardless of provenance ('16 evidence items "
                "collected' when all 16 were illustrative); the screen qualifies it, the "
                "artefact does not. The durable partition is queryable and holds Count: 0."
            ),
        ),
    ],
}

#: Coverage verdict per pillar. A pillar with no signals MUST carry
#: `unmeasurable:no-signal` rather than be absent, so "nothing answers this" is a stated
#: finding instead of a hole. `test_auditability_statement.py` enforces that pairing.
PILLAR_COVERAGE: Dict[AuditPillar, PillarCoverage] = {
    AuditPillar.GROUNDING: PillarCoverage(
        pillar=AuditPillar.GROUNDING,
        verdict=RequirementVerdict.UNMEASURABLE,
        unmeasurable_kind=UnmeasurableKind.NO_SIGNAL,
        reason=(
            "AVA can evidence WHERE context is drawn from and HOW the control over it is "
            "configured. It cannot evidence anything about a specific reasoning event. "
            "Bedrock prompt/completion capture is OFF - all four data-delivery toggles read "
            "false - so there is no prompt text, no retrieved context, no prompt-template "
            "version, no retrieval record and no citation for any invocation. NO_SIGNAL "
            "rather than READ_FAILED because the bodies are not written at all: the ceiling "
            "is an AWS setting, not AVA's wiring, and AVA's read path already exists and is "
            "exercised from 13 frontend call sites. One toggle stands between this pillar and "
            "per-invocation evidence."
        ),
        unanswerable=(
            "Show me one invocation, the context it retrieved, the prompt version that framed "
            "it, and prove that context was the right context. (AVA answers none of the four "
            "clauses.)",
            "Which knowledge base does this agent reason over? Nothing joins a KB to an "
            "agent; the provisioner writes a KNOWLEDGE_BASE_ID that nothing ever reads back.",
            "When was the retrieval index last refreshed, and with what chunking? "
            "ListIngestionJobs and GetDataSource are permitted and never called.",
            "What does the 83.1% groundedness figure actually measure? The platform cannot "
            "tell you - its derivation is recorded in a log line and dropped before "
            "publication.",
        ),
    ),
    AuditPillar.AUTHORITY: PillarCoverage(
        pillar=AuditPillar.AUTHORITY,
        verdict=RequirementVerdict.UNMEASURABLE,
        unmeasurable_kind=UnmeasurableKind.PARTIAL_COVERAGE,
        reason=(
            "The question needs three things: the permitted set, the actual set, and "
            "containment of the second in the first. AVA reads the ACTUAL set well "
            "(CloudTrail, invocation logs, 82 control-action receipts). It does not read the "
            "PERMITTED set as a deployed artefact anywhere - the only policies it compares "
            "against are its own in-memory defaults and its own gate thresholds - so no "
            "surface joins an IAM grant, a Cedar policy or a guardrail to a specific agent "
            "and then to that agent's observed behaviour. PARTIAL_COVERAGE, not NO_SIGNAL: "
            "the permitted-vs-actual join ALREADY EXISTS and is buried in a plan note - "
            + INVOKE_CAPABILITY_CENSUS
            + " The measured part is real; it is not published as the control it is."
        ),
        unanswerable=(
            "Prove those 29 containments actually happened in AWS. The receipts carry no "
            "account id, no AWS request id and no CloudTrail event id; all three target roles "
            "are NoSuchEntity in this account and CloudTrail shows zero matching events.",
            "Can you stop any of these 55 agents? Armability is unknown for 100% of the "
            "fleet - and because of a 40-second budget, not because AWS withholds anything.",
            "Which agents have a guardrail? Attached 0, measured-absent 0, UNKNOWN 55.",
            "Which of these 55 agents is authorized by those 19 Cedar policies, and show me a "
            "denied request. Nothing joins the policy store to an agent and no IsAuthorized "
            "decision log is read.",
            "Show me an action a policy gate stopped. There is no policy enforcement point - "
            "BLOCKING is a label on a record and the UI renders a counterfactual.",
            "Who, as a human, is accountable for this agent's action? 400 of 400 sampled "
            "events are AssumedRole; the call path uses IAM principals directly, so the "
            "directory cannot attribute an invocation to a person however well populated.",
        ),
    ),
    AuditPillar.PROOF: PillarCoverage(
        pillar=AuditPillar.PROOF,
        verdict=RequirementVerdict.UNMET,
        unmeasurable_kind=None,
        reason=(
            "UNMET rather than unmeasurable, and the distinction is deliberate: this is a "
            "MEASURED ABSENCE, not an unknown. There is no write-time signed digest anywhere "
            "in AVA - zero signing primitives platform-wide (no KMS Sign, no generate_mac, no "
            "prev_hash, no hash chain, no merkle), and the one SHA-256 in the audit stack has "
            "zero callers. Object Lock is absent on 0 of 254 buckets, a complete census with "
            "nothing unmeasured. CORRECTED TWICE - this said PITR 0/9, then 1/9 on 2026-12-07, "
            "and it is 9/9 in us-east-1 as of 2026-12-08: the eight that were DISABLED were "
            "enabled deliberately, verified by a fresh describe_continuous_backups per table "
            "rather than from the write response, over the nine names "
            "audit_evidence_table_names() returns. PITR PROTECTS FORWARD ONLY and that is the "
            "whole limit of what was bought - earliest restorable is 2026-12-08T08:52:06-06:00 "
            "on the eight, i.e. the moment of the write, and 2026-12-04T11:46:48-06:00 on "
            "fsi-control-plane-govern-operations from its earlier hand-enable. Nothing before "
            "those instants is recoverable, so 9/9 states that a backup now exists, never that "
            "history does. It is still 0/9 in us-east-2, so the figure needs its region. "
            "Deletion protection WAS 0/9 and is now 9/9 in us-east-1, enabled 2026-12-08 and verified by a fresh describe_table per table; account-wide that is 9 of 132, which were 0 of 132 before. It closes the whole-store-vanishes case and NOT the item case: DeleteTable now fails, DeleteItem and UpdateItem are untouched, and the principal AVA runs as can still bypass governance retention. And "
            "describe_table returns NO SSEDescription at all on any of the nine - that is "
            "AWS-OWNED encryption, a tier weaker than the AWS-managed key 'no CMK' implies. "
            "Terraform DECLARES PITR enabled for ALL NINE, not just the durable evidence "
            "table, so eight are a declared recovery control that is not in effect. The "
            "principal AVA runs "
            "as can bypass governance retention. So the record can not only be altered, it can "
            "vanish - and that already happened once: the Bedrock invocation log group was "
            "destroyed and recreated on 2026-11-18, leaving 13 days of data under a 120-day "
            "policy, and no Govern surface noticed."
        ),
        unanswerable=(
            "Prove this audit record has not been altered. No signature, no digest chain, no "
            "versioning, and the writer holds the keys.",
            "Reconstruct the audit table as it stood last Tuesday. No PITR, no versioning, no "
            "backups.",
            "Reconstruct what the agent was asked and what it answered. Bodies are not "
            "captured and Bedrock invocations are not in CloudTrail (DataResources = []), so "
            "this is unanswerable in principle rather than merely unimplemented.",
            "Who attested this control, and prove the row has not been overwritten? No signer "
            "field, an unconditional put_item, PITR off, and 87% of rows written with no audit "
            "event.",
            "Show me the evidence package as it stood on a given date. It is computed on "
            "demand and never persisted.",
        ),
    ),
}

#: Named gaps, keyed by pillar. ORDERED BY LEVERAGE within each pillar, not by severity -
#: the first entry is the one whose closure unblocks the most other items.
PILLAR_GAPS: Dict[AuditPillar, List[AuditabilityGap]] = {
    AuditPillar.GROUNDING: [
        AuditabilityGap(
            id="GAP-GRD-01",
            pillar=AuditPillar.GROUNDING,
            summary=(
                "Prompt and completion bodies are not captured, so no specific reasoning "
                "event can be evidenced."
            ),
            blocks=(AuditAudience.MODEL_RISK, AuditAudience.INTERNAL_AUDIT),
            signals=("GRD-05",),
            remedy=(
                "Enable Bedrock text data delivery. This is ONE AWS setting and AVA's read "
                "path already exists - the ceiling is the setting, not the wiring. It unlocks "
                "prompt text, retrieved context, per-invocation attribution, and converts "
                "refusal_rate and guardrail_intervened from null to measured. It REQUIRES a "
                "masking and retention decision first: bodies are the most sensitive data in "
                "the estate and that log group currently has no CMK."
            ),
        ),
        AuditabilityGap(
            id="GAP-GRD-02",
            pillar=AuditPillar.GROUNDING,
            summary=(
                "The published groundedness figure is a containment proxy whose derivation is "
                "destroyed at publication, whose ratio spans two populations, and whose "
                "denominator is ~94% AVA's own adversarial probe traffic."
            ),
            blocks=(AuditAudience.MODEL_RISK,),
            signals=("GRD-04",),
            remedy=(
                "Publish a derivation dimension (or distinct metric names) so the guardrail "
                "proxy and the eval-job arm are distinguishable; align the numerator's "
                "Operation scope with the denominator's; and exclude AVA's own probe calls "
                "from the telemetry it publishes. Until then this figure should not be "
                "rendered under a Live badge - it is the one most likely to be quoted at an "
                "auditor and least able to survive the follow-up question."
            ),
        ),
    ],
    AuditPillar.AUTHORITY: [
        AuditabilityGap(
            id="GAP-AUT-01",
            pillar=AuditPillar.AUTHORITY,
            summary=(
                "The act record cannot be corroborated against AWS, which is worse than "
                "having no record."
            ),
            blocks=(AuditAudience.INTERNAL_AUDIT, AuditAudience.AI_RISK_AND_GOVERNANCE),
            signals=("AUT-02",),
            remedy=(
                "Stamp the account id and the AWS request id on every limb of every receipt, "
                "and reconcile receipts against CloudTrail on read. This single change "
                "converts the pillar's best asset from unfalsifiable self-attestation into "
                "evidence. Also fix the two receipts storing enum reprs - a value filter "
                "silently drops two applied containments - and make the model-enforcement "
                "apply arm write a receipt at all."
            ),
        ),
        AuditabilityGap(
            id="GAP-AUT-02",
            pillar=AuditPillar.AUTHORITY,
            summary=(
                "Containment readiness is unknown for 100% of the fleet because of a "
                "40-second budget, and the published reason for it is wrong."
            ),
            blocks=(AuditAudience.AI_RISK_AND_GOVERNANCE,),
            signals=("AUT-01",),
            remedy=(
                "The surface reports 'none of them had a readable execution role'; "
                "GetAgentRuntime returns roleArn on 10 of 10 sampled runtimes. Enumeration "
                "costs ~49s against a 40s budget before resolution starts, and both paging "
                "loops exit via break so no budget error is ever appended - a timeout is "
                "published as a measured absence. Resolve roles from the pages already in "
                "hand, raise the budget past enumeration cost, raise the 40-role cap above "
                "the 55-agent fleet, and make a deadline overrun append an error. Cheapest "
                "high-value fix in the census."
            ),
        ),
        AuditabilityGap(
            id="GAP-AUT-03",
            pillar=AuditPillar.AUTHORITY,
            summary=(
                "The permitted-vs-actual join already exists and is buried in a plan note "
                "instead of being the pillar's headline control."
            ),
            blocks=(AuditAudience.AI_RISK_AND_GOVERNANCE, AuditAudience.INTERNAL_AUDIT),
            signals=("AUT-03", "AUT-08"),
            remedy=(
                "Promote the measurement the enforcement model already publishes - "
                + INVOKE_CAPABILITY_CENSUS
                + " That is a real permitted-vs-actual join on real deployed IAM, already "
                "computed, and it is the AUTHORITY pillar's missing headline control. "
                "Separately, rename or re-scope policy-drift, which compares CloudTrail "
                "against a hardcoded Python dict rather than against deployed IAM and "
                "invites exactly the wrong reading."
            ),
        ),
    ],
    AuditPillar.PROOF: [
        AuditabilityGap(
            id="GAP-PRF-01",
            pillar=AuditPillar.PROOF,
            summary=(
                "Nothing in AVA's own stores is tamper-evident, and the substrate can be "
                "deleted without trace."
            ),
            blocks=(AuditAudience.INTERNAL_AUDIT,),
            signals=("PRF-02", "PRF-03", "PRF-05"),
            remedy=(
                "Fix DURABILITY AND DELETION-RESISTANCE FIRST - PITR, deletion protection, "
                "COMPLIANCE-mode Object Lock, a CMK - and only then signing, with a key the "
                "writer does not hold. The repo is right that a digest travelling beside the "
                "bytes is theatre. PITR IS DONE AS OF 2026-12-08 - this said 0/9, then 1/9 on "
                "2026-12-07, and it is 9/9 in us-east-1, measured by a fresh "
                "describe_continuous_backups per table after the write over the nine names "
                "audit_evidence_table_names() returns. So 'the record can vanish entirely' no "
                "longer holds for us-east-1 going forward, and the remedy order below moves on. "
                "THREE THINGS THE 9/9 DOES NOT BUY, and each is why this requirement is still "
                "not met. (1) PITR protects FORWARD ONLY: earliest restorable is the moment of "
                "enablement, so nothing before 2026-12-08 is recoverable on the eight. (2) "
                "us-east-2 is still 0/9, and the same-named tables there hold divergent rows. "
                "(3) DELETION PROTECTION IS NOW 9/9 TOO, enabled 2026-12-08 and verified by a "
                "fresh describe_table per table, and it closes LESS than it sounds like: it "
                "stops the whole store vanishing, never the row. DeleteTable now fails; "
                "DeleteItem and UpdateItem are untouched, and the principal AVA runs as can "
                "still bypass governance retention - so a deliberate deletion of the EVIDENCE "
                "ITSELF is still reachable, and PITR makes it recoverable rather than "
                "preventing or recording it. Next is a CMK, then signing with a key the writer "
                "does not hold. The Terraform drift is now INVERTED and "
                "worth stating: `enabled = true` is declared for all nine and in effect on all "
                "nine, but by hand rather than by an apply, so the declaration is still not "
                "the reason and an apply from a root holding no state could still turn it off."
            ),
        ),
        AuditabilityGap(
            id="GAP-PRF-02",
            pillar=AuditPillar.PROOF,
            summary=(
                "Zero use-case-to-agent attribution, which is the single join most of the "
                "evidence gaps trace back to."
            ),
            blocks=(AuditAudience.INTERNAL_AUDIT, AuditAudience.MODEL_RISK),
            signals=("PRF-01",),
            remedy=(
                "55 fleet agents carry the use-case tag 0 times - measured, not a floor. Most "
                "of the 14 structurally no-signal evidence items trace to this one missing "
                "join; closing it unblocks the per-use-case chain across guardrails, "
                "invocations, GuardDuty and stop events simultaneously."
            ),
        ),
        AuditabilityGap(
            id="GAP-PRF-03",
            pillar=AuditPillar.PROOF,
            summary=(
                "PARTLY CLOSED 2026-12-02. The harness-audit surface no longer ASSERTS a "
                "measured zero it cannot know, but the response shape that allowed the "
                "claim is unchanged, so the next consumer can make it again."
            ),
            blocks=(AuditAudience.INTERNAL_AUDIT,),
            signals=(),
            remedy=(
                "WHAT WAS CLOSED: the screen carried a LiveDataBadge reading 'the store "
                "answered and holds zero runs. A measured zero, not a failed lookup.' "
                "Measured in the backend the same day - `HARNESS_AUDIT_BUCKET` does not "
                "exist on the Settings model, so the bucket name is empty, the service "
                "returns [] at its first guard WITHOUT ANY AWS CALL, and the route answers "
                "200. Nothing answered. The badge is now PendingDataBadge and the empty "
                "state no longer counts as `measured`, so three stat tiles stopped "
                "rendering as measurements of an audit history nobody had read. Verified: "
                "0 occurrences of that sentence remain. "
                "WHAT REMAINS, and it is the structural half: `GET /runs` still returns a "
                "bare `List[HarnessRunManifest]` with NO live/source/note triple, and there "
                "is still no NOT-CONFIGURED state anywhere in the route or the service "
                "(0 occurrences of either). So the component cannot distinguish a "
                "configured-and-empty store from an unconfigured one - it merely stops "
                "guessing. Add the triple, or a `store-status` sibling route as "
                "/govern/guardrails/store-status already does, and the distinction becomes "
                "available rather than merely unclaimed."
            ),
        ),
    ],
}


def build_statement() -> AuditabilityStatement:
    """Assemble the statement from the declared tables and the censused signals.

    `census_complete` is True only when EVERY pillar has at least one signal AND a coverage
    verdict. Any shortfall makes it False and puts the reason in `note` - the distinction
    between "we have not finished looking" and "we looked and nothing answers this" is the
    most important thing this response conveys, and a reader cannot infer it from an empty
    list.
    """
    views: List[AuditPillarView] = []
    unpopulated: List[str] = []
    for pillar in AuditPillar:
        signals = list(PILLAR_SIGNALS.get(pillar) or [])
        coverage = PILLAR_COVERAGE.get(pillar)
        if not signals or coverage is None:
            unpopulated.append(pillar.value)
        audiences = list(PILLAR_AUDIENCES[pillar])
        views.append(
            AuditPillarView(
                pillar=pillar,
                question=PILLAR_QUESTIONS[pillar],
                scope=PILLAR_SCOPE[pillar],
                audiences=audiences,
                audience_concerns={a.value: AUDIENCE_CONCERNS[a] for a in audiences},
                signals=signals,
                coverage=coverage,
                gaps=list(PILLAR_GAPS.get(pillar) or []),
                signal_count=len(signals),
                # DERIVED, and `measured` ONLY. A declared classification and a seeded row are
                # both legitimate content and neither is a measurement, so folding them into
                # this count would overstate what an auditor can rely on.
                measured_signal_count=sum(
                    1 for s in signals if s.kind is SignalKind.MEASURED
                ),
            )
        )

    complete = not unpopulated
    if complete:
        note = (
            "Every pillar carries at least one censused signal and a coverage verdict. The "
            "verdicts report whether EVIDENCE CAN BE PRODUCED, never whether a control is "
            "effective, and the mapping of capability to question is not operator-confirmed "
            "- see `provenance`."
        )
    else:
        note = (
            "CENSUS INCOMPLETE for pillar(s): "
            + ", ".join(unpopulated)
            + ". This is an unfinished census, NOT a finding that nothing answers those "
            "questions - the two mean opposite things to an auditor and must not be read "
            "for one another. Coverage for those pillars is unstated rather than negative."
        )
    return AuditabilityStatement(
        pillars=views,
        census_complete=complete,
        # `live` tracks assembly completeness here, which is the only thing this surface
        # measures about itself.
        live=complete,
        source="declared",
        note=note,
    )
