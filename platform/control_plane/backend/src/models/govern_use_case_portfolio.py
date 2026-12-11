"""Response models for the use-case portfolio board and its per-use-case detail.

THE ONE RULE THIS FILE EXISTS TO ENFORCE
----------------------------------------
Every scope-carrying attribute in this repo is deliberately SPARSE - omitted when absent,
never written as `""` or NULL. So for any use case, an empty join result means EITHER
"nothing was done for it" OR "the work exists and was never attributed to it", and the
underlying row cannot tell those apart.

That is not a detail to paper over, it is the whole honesty problem of a portfolio view.
The Terraform preamble that documents the sparse indexes states the consequence directly:
"Rendering '0 incidents' for an initiative that has sixteen is worse than rendering
nothing." So every join below publishes a COUNT and a COVERAGE, and the coverage is what
licenses a reader to interpret the count.

THE STATE OF EACH JOIN, AND WHY EVERY LINE CARRIES A DATE AND A METHOD
---------------------------------------------------------------------
This block was headed "Measured on the reference estate 2026-11-24" and three of its five
bullets were false five days later. The dates and predicates below are not decoration: an
undated figure in a module header is the single most restated artefact in this repo, and
two of the three stale claims had already been corrected ELSEWHERE IN THIS SAME FILE (see
`UseCaseTagJoin` below) and in `services/use_case_agent_join.py` while this header went on
asserting them. Each bullet now says who measured it, when, and with what.

* `ava:use-case-id` tag on AWS resources - **0 of 55 agent runtimes carry it.** Measured in
  us-east-1 on 2026-11-29 by paginating `bedrock-agentcore-control:ListAgentRuntimes` and
  calling `ListTagsForResource` on every runtime: 55 runtimes, 0 carrying the tag, **0 tag
  reads denied or errored**. That last number is the one that makes this a finding rather
  than a gap in the read - every tag was legible and none was there, so this is a MEASURED
  ZERO and the counts are not a floor. `services/use_case_agent_join.py:225-243` reached
  the same answer independently on 2026-11-25 (55 agents, `scope_live` True on all 55,
  `scope_source` `tags-absent` on all 55) and its comment explicitly instructs readers not
  to restate the superseded figure.
  - THIS BULLET READ: *"**30 of 38 agents carry it**, every value a well-formed anchor
    resolving to a registered use case. This is the ONLY join with real data, so it is the
    one the board leads with."* Quoted rather than deleted because a reader who finds it
    without its retraction restates it - which is exactly what happened: `git grep -c -F
    "30 of 38" HEAD -- platform/control_plane` on 2026-11-29, summed over files, returned
    **28 hits across 18 files**, of which
    **4 were rendered strings** in `frontend/src/components/Documentation.tsx` and the rest
    comments, docstrings, seed data and test prose. (That grep is deliberately quoted with
    its predicate: roughly a third of those hits are a DIFFERENT measurement that happens to
    share the ratio - "30 of 38 agents declare a business owner" - and collapsing the two
    would have deleted a true statement. Count with the predicate, not the number.) It was a
    real reading (2026-11-24: 23 of 31 AgentCore runtimes plus 7 of 7
    classic Bedrock agents) and it is **not reproducible in us-east-1 today**.
    WHY it is not reproducible is NOT asserted here. `UseCaseTagJoin`'s docstring below says
    "because the runtimes had been recreated" and `services/use_case_agent_join.py:235` says
    it "was a different region or a different day"; those are two different causes for one
    observation, neither carries the measurement that would settle it, and this header is
    not going to pick one. The reproducible fact is the reading. Note also that the two
    readings have DIFFERENT POPULATIONS - the old 38 is 31 AgentCore runtimes plus 7 classic
    Bedrock agents, while `ListAgentRuntimes` enumerates runtimes only - so "0 of 55
    runtimes" is what was measured and "0 of 62 agents" would be an invention.
    The "ONLY join with real data" half is doubly wrong now: this join
    holds none, and `BusinessCase.scope_use_case_id` holds some.
* `Deployment.scope_use_case_id` - declared, validated, GSI'd in a Terraform module the
  backend does not read, supplied by 2 of 4 backend deploy paths, **and sendable by one UI
  path since `b47695a6`**: `frontend/src/components/DeploymentCreate.tsx` holds a use-case
  picker outside its `form` state and `deploymentCreatePayload` adds the anchor to the POST
  body only when one was chosen, pinned by value in
  `src/tests/test_deployment_use_case_attribution.test.ts`. The row count is the half that
  survives: the table held **0 rows when last measured on 2026-11-24**, and it was NOT
  re-measured on 2026-11-29 (this correction is source work and made no AWS call), so treat
  it as a dated reading rather than as current state.
  - THIS BULLET READ *"**sendable by 0 UI paths**"*. False since `b47695a6`.
* `BusinessCase.scope_use_case_id` - written by the backend AND by the product since
  `65470b9a`: the use-case picker in
  `frontend/src/components/business_cases/BusinessCaseDrawer.tsx` sends it on create and on
  update, omitting the key entirely when nothing was chosen. Measured live after it landed:
  **7 business cases, exactly 1 attributed**, with the anchor verified to survive a re-read
  rather than being inferred from the create response.
  - THIS BULLET READ *"written by the backend, **no frontend writer exists**, so it is never
    populated by the product."* Both clauses are now false, and the second was the
    load-bearing one - it is the sentence several other surfaces cite as the reason a
    business-case zero must be read as structurally empty, which it no longer is.
* `UseCase.foundry_slug` - **all None** as of 2026-11-24, so the shipped slug->anchor
  resolver's UNMAPPED branch is the universal answer. Not re-measured 2026-11-29.
* Maturity, Operating Model, Organization Design - **no use-case field exists at all.**
  These records are org-level, not use-case-level. Reported as out of scope with a reason
  rather than as a zero, because a zero implies the question was asked and answered. This
  is the one bullet that is a SOURCE fact rather than an estate reading, so it does not go
  stale with the account - it goes stale only if somebody adds the field.
"""

from __future__ import annotations

from datetime import datetime
from typing import Dict, List, Optional

from pydantic import BaseModel, Field

from models.govern_use_case_lifecycle import LifecycleStage


class JoinCoverage(BaseModel):
    """How much of a join's population could be measured. Travels WITH every count.

    A count without one of these is uninterpretable, which is the defect this whole module
    is organised around. `complete=False` means a reader must not treat `count` as the
    answer - only as a floor.
    """

    source: str = Field(description="Which API/table/tag answered, or why none did.")
    complete: bool = Field(
        description=(
            "True only when every member of the population was readable. False when any "
            "read was denied, failed, or the linkage field is structurally absent."
        )
    )
    measured: int = Field(description="Population members whose linkage could be read.")
    unmeasured: int = Field(
        0, description="Members whose linkage could NOT be read (denied, error, no ARN)."
    )
    note: Optional[str] = Field(
        None,
        description=(
            "Mandatory whenever `complete` is False: what is missing and why. A reader "
            "seeing an incomplete count with no explanation will treat it as complete."
        ),
    )


class StructurallyAbsent(BaseModel):
    """A join that cannot exist, as opposed to one that found nothing.

    Rendered as "not scoped to a use case" with the reason, never as 0. Maturity,
    Operating Model and Organization Design land here: there is no field to join on and no
    plausible naming convention, because those records describe an organisation rather than
    a use case. Saying "0 assessments for this use case" would imply the question is
    meaningful and the answer is none.
    """

    entity: str
    reason: str


class UseCaseBuildJoin(BaseModel):
    """What has been BUILT for a use case, by the only linkage with real data."""

    agent_count: int = Field(
        description=(
            "AgentCore runtimes and Bedrock agents whose `ava:use-case-id` tag resolves to "
            "this use case. A floor, not a total - see `coverage`."
        )
    )
    agent_names: List[str] = Field(default_factory=list)
    coverage: JoinCoverage
    deployments: StructurallyAbsent = Field(
        description=(
            "Always structurally absent today. The field exists on Deployment and is "
            "validated, but no UI can set it and the table has never held a row."
        )
    )


class UseCasePlanJoin(BaseModel):
    """What has been PLANNED for a use case, from its own record and its business case."""

    declared_status: Optional[str] = Field(
        None,
        description=(
            "The Plan module's `UseCaseStatus` - the owner's declared disposition. This is "
            "a DIFFERENT axis from the governed lifecycle stage and the two are published "
            "side by side on purpose. Null when the use case declares none."
        ),
    )
    risk_score: Optional[int] = Field(
        None, description="`computed.risk_score`, 0-25, from the Plan scoring model."
    )
    scoring_is_default: Optional[bool] = Field(
        None,
        description=(
            "True when EVERY one of the use case's 26 sub-scores is still the model's "
            "default of 3, so `risk_score`, `composite_score`, `readiness_score` and "
            "`go_no_go` are ALL arithmetic on an untouched form rather than an assessment. "
            "A UI must render every one of those four as not-assessed when this is true.\n\n"
            "ADDED 2026-11-25 because its absence here was a live honesty defect: the BOARD "
            "published this flag and the DETAIL did not, so the same use case read 'not "
            "assessed' on its pipeline card and a bold risk 9 with 'Self-assessed "
            "CONDITIONAL GO' on its own page. One fact published on one of two surfaces is "
            "worse than publishing it on neither, because a reader learns to trust the "
            "surface that is wrong.\n\n"
            "Null means the raw scores could not be read, so whether it was assessed is "
            "UNKNOWN - which is a third state, not a synonym for False."
        ),
    )
    go_no_go: Optional[str] = Field(
        None,
        description=(
            "`computed.go_no_go`. PUBLISHED BUT NOT A GATE, and the reason is a measured "
            "defect: `prioritization.py:468` joins its three NO-GO conditions with `and` "
            "where the rule stated in its own comment two lines above is `or`. A use case "
            "must therefore fail all three simultaneously to read NO GO, so nearly "
            "everything that is not GO collapses to CONDITIONAL GO. Treat it as the "
            "owner's self-assessment until that is settled."
        ),
    )
    business_owner: Optional[str] = None
    technical_owner: Optional[str] = None

    # ── THE REST OF THE PLAN RECORD, which was being discarded ──
    #
    # The portfolio surfaced `declared_status` and `risk_score` and dropped everything else,
    # while the use case already carried its classification and its full scorecard. These
    # are READ from the stored record, not derived here: `composite`, `readiness_score` and
    # the six dimension subtotals are computed server-side by the Plan module's own
    # `compute()` and rewritten on every create and update, so recomputing them here would
    # be a second definition that could disagree with the Prioritization surface.
    ai_type: Optional[str] = Field(None, description="Generative | Agentic | Predictive etc.")
    business_domain: Optional[str] = None
    complexity: Optional[str] = None
    automation_scope: Optional[str] = Field(None, description="Copilot | autonomous etc.")
    integration_depth: Optional[str] = None
    target_go_live: Optional[str] = None
    deployment_environment: Optional[str] = None
    # INT, NOT STR, AND THE WRONG TYPE WAS A LIVE 500 ON TWO ENDPOINTS.
    #
    # This was `Optional[str]` and it took down `GET /{use_case_id}` and
    # `GET /{use_case_id}/build-posture` against real data with
    # `ValidationError: autonomy_scope_level Input should be a valid string
    # [input_value=2, input_type=int]`. Found 2026-11-30 by driving every portfolio
    # endpoint against the live demo account - NOT by any test, because no fixture carried
    # the field (the live prioritization rows do not store it either; it is DERIVED, which
    # is why a store scan shows it absent on all ten rows and the detail read still gets a
    # 2).
    #
    # THE CANONICAL TYPE IS AN INT ENUM: `models/prioritization.py::AutonomyScopeLevel` is
    # `class AutonomyScopeLevel(int, Enum)` - the four-level governance ladder L1-L4 (L1 No
    # Agency, L2 Prescribed Agency, L3 Supervised, L4 Full Agency) - and the producer,
    # `core/use_case_scope.py::DeclaredGovernance`, declares `Optional[int]`. So three
    # declarations of one field disagreed, and the one on the RESPONSE model was the odd one
    # out. Nothing in the frontend reads this field (verified: zero hits in `api/client.ts`
    # and zero under `components/`), so correcting the type breaks no consumer.
    #
    # Do NOT "fix" this by coercing to str at the call site: the ladder level is ordinal -
    # L3 is more autonomous than L2 - and stringifying it would make a future comparison
    # sort "10" before "2" if the ladder ever grows past nine levels.
    autonomy_scope_level: Optional[int] = None
    composite_score: Optional[float] = Field(
        None, description="Weighted composite over the six dimensions, 1-5."
    )
    readiness_score: Optional[float] = Field(
        None, description="The organisational-readiness dimension subtotal."
    )
    dimension_subtotals: Dict[str, float] = Field(
        default_factory=dict,
        description=(
            "The six weighted dimension subtotals. Empty when the record has no computed "
            "block - which is different from all-zero, and the empty dict is why this is "
            "not defaulted to zeros."
        ),
    )
    # The two other identifier namespaces on the record. Published because they are the
    # join keys for everything downstream: `foundry_slug` is the token that actually
    # reaches spend and deployments, and it was measured as None on every use case - which
    # is precisely why the slug-based joins resolve nothing.
    foundry_slug: Optional[str] = None
    catalog_use_case_id: Optional[str] = None

    business_case_count: int = Field(
        0,
        description=(
            "Business cases whose `scope_use_case_id` matches, taken from the business-case "
            "read the detail response already makes. A zero here is a MEASURED absence "
            "whenever `value.coverage.complete` is True, and an UNMEASURED fallback when it "
            "is False (no business-case service, or its read raised) - read that flag "
            "before reading this number. This description said 'Expected to be 0 on every "
            "use case: the backend writes the field but no frontend path sets it, so it is "
            "never populated by the product' until 2026-11-29; the frontend writer landed "
            "in `65470b9a` and 1 of 7 stored business cases is attributed."
        ),
    )
    coverage: JoinCoverage
    out_of_scope: List[StructurallyAbsent] = Field(default_factory=list)



class UseCaseValueJoin(BaseModel):
    """The business case behind a use case: what it is expected to be worth.

    FIXTURE-SEEDED BY DEFAULT, AND THAT IS PUBLISHED RATHER THAN HIDDEN. A newly created
    business case is seeded with the sample spreadsheet's line items
    (`_default_costs()` / `_default_benefits()`), so it already carries a complete NPV, IRR,
    ROI and payback computed from demo numbers before anyone edits anything. The arithmetic
    is real - Newton-Raphson IRR with a sign-change precondition that returns None rather
    than a fake number, payback by interpolation at the crossing year - but real arithmetic
    over fixture inputs is still a fixture. A portfolio total that summed these would be
    summing a demo spreadsheet, which is why `inputs_are_default` exists and why the roll-up
    excludes them.
    """

    business_case_id: Optional[str] = None
    status: Optional[str] = Field(None, description="Draft | Review | Approved | Rejected | Archived")
    npv: Optional[float] = None
    irr: Optional[float] = Field(
        None,
        description=(
            "Null when the cash flows never cross zero - the solver returns None rather "
            "than iterating to a meaningless number."
        ),
    )
    roi: Optional[float] = None
    payback_years: Optional[float] = None
    benefit_cost_ratio: Optional[float] = None
    npv_decision: Optional[str] = None
    irr_passes_hurdle: Optional[bool] = None
    risk_level: Optional[str] = Field(None, description="LOW (Green) | MODERATE (Yellow) | HIGH (Red)")
    inputs_are_default: Optional[bool] = Field(
        None,
        description=(
            "True when the cost and benefit line items still match the seeded sample, i.e. "
            "nobody has entered real figures. Null when it could not be determined. A true "
            "here means every financial figure above is arithmetic on a demo spreadsheet."
        ),
    )
    coverage: JoinCoverage


class UseCaseCostJoin(BaseModel):
    """Measured AWS spend attributed to this use case.

    FORWARDED FROM THE FINOPS SERVICE, NOT RECOMPUTED. `govern_cost_service.get_by_use_case`
    already partitions every in-window dollar three ways (attributed / unattributed /
    attribution_unknown) and carries a mandatory note whenever an anchor is null. A second
    implementation of that partition here would drift from the number the FinOps surface
    shows, and two different answers to "what did this use case cost" is worse than one.
    """

    total_cost_usd: Optional[float] = Field(
        None,
        description=(
            "Measured spend attributed to this use case over the window. NULL, not 0, when "
            "the cost read failed or no attribution was possible - a zero here would claim "
            "a use case cost nothing, which is the opposite of 'we could not tell'."
        ),
    )
    window_days: Optional[int] = None
    request_count: Optional[int] = None
    input_tokens: Optional[int] = None
    output_tokens: Optional[int] = None
    top_model: Optional[str] = None
    unattributed_cost_usd: Optional[float] = Field(
        None,
        description=(
            "Fleet-wide spend that could NOT be attributed to any use case. Published "
            "beside the attributed figure because it is the denominator a reader needs: "
            "$40 attributed out of $2,200 unattributed is a different story from $40 of $45."
        ),
    )
    coverage: JoinCoverage


class UseCaseTagJoin(BaseModel):
    """How this use case is bound to real AWS resources, and how well that could be read.

    THE TAG IS THE ONLY BINDING THAT LIVES ON THE RESOURCE rather than in a table AVA owns,
    which is what makes it worth more than a side table: a side table can only say what AVA
    was told, a tag says what the account contains. It is also the one that drifts - when
    this module was specified the estate had 30 of 38 agents tagged; measured again days
    later it was 0 of 55, because the runtimes had been recreated.
    """

    tag_key: str = Field(description="The resource tag carrying the anchor.")
    agents_attributed: int = Field(
        description="Resources whose tag resolves to THIS use case. A floor when coverage is incomplete."
    )
    agents_measured: int = Field(description="Resources whose tag could be read at all.")
    agents_unreadable: int = Field(
        description=(
            "Resources whose tag read was denied, errored, or had no ARN. NOT untagged - "
            "an unreadable tag is an IAM or API problem, and adding the two together would "
            "publish a permissions failure as an attribution gap."
        )
    )
    coverage: JoinCoverage


class UseCasePortfolioRow(BaseModel):
    """One use case on the portfolio board."""

    use_case_id: str
    name: Optional[str] = None
    # ── the two axes, deliberately side by side ──
    stage: Optional[LifecycleStage] = Field(
        None,
        description=(
            "Governed lifecycle position. Null means the use case has never entered the "
            "lifecycle - NOT that it is at the first stage. Entering is a recorded "
            "decision, and defaulting it would claim a decision nobody made."
        ),
    )
    governed: bool
    days_in_stage: Optional[float] = Field(
        None,
        description=(
            "Days since the current stage was entered, or null when no history records it. "
            "Null is the honest answer for every record created before the lifecycle store "
            "existed, and for any entered without history. Before this store there was no "
            "status history on a use case anywhere in AVA, and the aggregator carried a "
            "hardcoded `avgTimeToProduction: 18` in a block nothing rendered."
        ),
    )
    declared_status: Optional[str] = None
    risk_score: Optional[int] = None
    scoring_is_default: Optional[bool] = Field(
        None,
        description=(
            "True when EVERY one of the use case's 26 sub-scores is still the model's "
            "default of 3, which means nobody has scored it. `risk_score` and `go_no_go` "
            "are then arithmetic on defaults, not an assessment, and a UI must render them "
            "as not-assessed rather than as a risk.\n\n"
            "MEASURED ON THE REFERENCE ESTATE 2026-11-24: 10 of 10 use cases. Every one "
            "reported risk_score 9, composite 3.0 and 'CONDITIONAL GO' - because the "
            "scoring model multiplies `6 - min(score)` by `6 - min(score)`, so an entirely "
            "unscored use case computes 3x3=9 and lands mid-scale. A portfolio showing "
            "'risk 9' for all ten would look like a risk-assessed portfolio.\n\n"
            "The check is EXACT, not a heuristic on the computed value: it compares every "
            "stored sub-score against the field default. Null means the raw scores could "
            "not be read, so whether it was assessed is unknown."
        ),
    )
    # Pulled onto the ROW as well as the detail, because a portfolio is read as a table
    # first: an operator scanning ten rows wants cost and value beside the stage, not two
    # clicks away. Each is nullable for the same reason as its join - a null means "not
    # measured", and a 0 would claim the use case cost nothing or is worth nothing.
    ai_type: Optional[str] = None
    business_domain: Optional[str] = None
    cost_usd: Optional[float] = None
    npv: Optional[float] = None
    value_inputs_are_default: Optional[bool] = Field(
        None,
        description=(
            "True when the business case still holds the seeded sample figures, so `npv` is "
            "arithmetic on a demo spreadsheet. A UI must not render it as a forecast."
        ),
    )
    agent_count: int = 0
    agents_complete: bool = Field(
        description="Whether every agent's use-case tag was readable. False makes agent_count a floor."
    )
    # ── the risk TIER, which is not the risk SCORE ────────────────────────────
    #
    # THESE TWO NUMBERS ARE ON THE SAME ROW AND MEAN DIFFERENT THINGS, which is the only
    # real hazard in carrying both. `risk_score` is Plan's 1-25 arithmetic over 26
    # sub-scores and is 9 for every use case here because nothing has been scored.
    # `risk_tier` is Govern's 1-4 assignment under the operator's own methodology, set by
    # the MAX factor (Tiers 1-3) or the Tier 4 qualifying predicate, and it exists only when
    # somebody RECORDED one. A surface that renders them as two views of one judgement is
    # wrong; a surface that renders "risk 9, Tier 1" is wrong twice, because the 9 is a
    # default and the Tier 1 would be invented.
    risk_tier: Optional[int] = Field(
        None,
        description=(
            "1-4 from the operator's tiering methodology, from a RECORDED tier only. Null "
            "means nobody has tiered this use case - deliberately NOT Tier 1, because an "
            "unassessed use case is not a low-risk one. NOT derived from `risk_score`: the "
            "two scales measure different things on different inputs."
        ),
    )
    risk_tier_label: Optional[str] = Field(
        None, description="The methodology's own label, e.g. 'Tier 4 Critical'. Null when untiered."
    )
    tier_is_signed: Optional[bool] = Field(
        None,
        description=(
            "Whether the tier record carries a named approver. False makes the tier "
            "arithmetic rather than a decision somebody signed, and anything derived from "
            "it - the approver floor, the revalidation obligation - is then advisory. Null "
            "when there is no record at all."
        ),
    )
    revalidation_status: Optional[str] = Field(
        None,
        description=(
            "current | due-soon | overdue | unknown, against the cadence this use case's "
            "RECORDED tier sets. `unknown` is a real answer and is NEVER a synonym for "
            "current: it covers untiered, never-deployed, and an unreadable store. Null "
            "only when the tier store itself could not be read, so nothing was computed."
        ),
    )
    revalidation_due_at: Optional[datetime] = Field(
        None,
        description=(
            "When the next revalidation falls due. Null whenever the status is unknown - "
            "there is no date to state, and a null here must not render as 'no review "
            "needed'."
        ),
    )
    tier_coverage: Optional[JoinCoverage] = Field(
        None,
        description=(
            "Whether the tier store answered for this row's population. Published for the "
            "same reason every other join on this row carries one: an unreadable tier store "
            "and a genuinely untiered portfolio produce identical-looking nulls, and only "
            "this field distinguishes them."
        ),
    )


class UseCaseStageBucket(BaseModel):
    """One stage's population in the funnel."""

    stage: LifecycleStage
    band: str
    position: Optional[int] = Field(
        None,
        description=(
            "1-based pipeline position; null for a terminal stage, which is an outcome "
            "rather than a step and must not be drawn as one."
        ),
    )
    count: int = Field(
        description=(
            "Use cases whose stage is CURRENTLY this one. A position snapshot, not a flow."
        )
    )
    ever_reached: int = Field(
        description=(
            "Use cases whose history records this stage at any point - the only honest "
            "basis for a funnel. Computed from StageHistoryEntry, so it is 0 for every "
            "record entered without history rather than inferred from the current stage."
        )
    )
    entered_directly: int = Field(
        0,
        description=(
            "Use cases whose FIRST history entry is this stage, i.e. they entered the "
            "lifecycle here rather than arriving by transition. Published because it is "
            "what makes `ever_reached` non-monotonic: a use case already in production when "
            "governance started is recorded at Deployed and never 'reached' Submitted. "
            "That is a true fact about retroactive governance, not a data error, and a "
            "reader comparing two stages needs it to interpret the shape."
        ),
    )
    # THERE IS DELIBERATELY NO `drop_from_previous` FIELD.
    #
    # It existed and was removed the day it was written, because driving it produced
    # `drop = -1` on two stages. The arithmetic was `count[previous] - count[this]` over
    # the position snapshot, and it is meaningless: a stage count says where use cases are
    # NOW, not how a cohort flowed, so adjacent counts have no subtraction relationship and
    # the result goes negative as soon as anything enters the lifecycle late - which is a
    # supported, intentional operation here.
    #
    # Recomputing it from `ever_reached` would not fix it either: direct entry breaks
    # monotonicity there too, by design. So the drop is not published at all, and the three
    # numbers above let a consumer describe the shape without inventing a flow that was
    # never measured. A negative drop-off rendered as a funnel is worse than no funnel.


class UseCasePortfolioResponse(BaseModel):
    """The portfolio board."""

    rows: List[UseCasePortfolioRow] = Field(default_factory=list)
    funnel: List[UseCaseStageBucket] = Field(default_factory=list)
    total_use_cases: int = Field(
        description="Use cases in the Plan registry, governed or not."
    )
    governed_count: int = Field(description="Use cases with a lifecycle record.")
    ungoverned_count: int = Field(
        description=(
            "Use cases with no lifecycle record. `governed + ungoverned == total` is an "
            "accounting identity asserted in the gates - a use case cannot be dropped "
            "silently from the board by failing to classify it."
        )
    )
    unscored_count: Optional[int] = Field(
        None,
        description=(
            "Use cases whose every sub-score is still the default - i.e. never scored. "
            "Null when the raw scores could not be read. Published at portfolio level "
            "because the headline risk distribution is meaningless when this equals "
            "`total_use_cases`, which it did on the reference estate (10 of 10)."
        ),
    )
    unparseable_lifecycle_rows: int = Field(
        0,
        description=(
            "Lifecycle rows this build could not parse. Published rather than swallowed: "
            "a corrupt row is a visible gap, not an outage, and a silent skip would make "
            "governed_count understate without any signal."
        ),
    )
    live: bool
    source: str
    note: Optional[str] = None


class UseCasePortfolioDetail(BaseModel):
    """Everything the platform can honestly say about one use case."""

    use_case_id: str
    name: Optional[str] = None
    stage: Optional[LifecycleStage] = None
    governed: bool
    days_in_stage: Optional[float] = None
    plan: UseCasePlanJoin
    build: UseCaseBuildJoin
    value: UseCaseValueJoin
    cost: UseCaseCostJoin
    tagging: UseCaseTagJoin
    finops_hint: str = Field(
        default=(
            "Per-use-case spend is served by GET /govern/cost/by-use-case, which already "
            "partitions rows three ways (attributed / unattributed / unknown) and carries a "
            "mandatory note when an anchor is null. It is deliberately NOT re-joined here: "
            "a second implementation of that partition would drift from the one the FinOps "
            "surface shows, and the AI Trust platform's equivalent endpoint is a worked "
            "example of the failure - it groups a local SQLite feedback table by a feedback "
            "label rather than a use case, and estimates cost from character counts against "
            "one model's hardcoded rate card."
        ),
        description="Where to get spend, and why it is not duplicated here.",
    )
    live: bool
    source: str
    note: Optional[str] = None
