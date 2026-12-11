# Govern use-case portfolio: decisions that need an operator

**Status as of 2026-12-01.** Every engineering item in the use-case portfolio integration
backlog is now either closed or waiting on something only an operator can supply. This file
is the consolidated list, written because the alternative was leaving the questions scattered
across iteration logs in a gitignored scratch file.

**Seven decisions and three actions.** D6 and D7 were found by building, not by planning — the
pre-warmer's missing identity surfaced while making the fleet join shareable, and the duplicate
use-case name surfaced while running the deployment-anchor proposal against the live account.
Both are recorded here rather than fixed because one needs infrastructure access and the other
is a write to governed data.

**Two things to know before reading.**

1. **Nothing here is blocked on more measurement.** Each item below has its argument already
   measured, with the predicate stated. Where a figure is quoted, the command that derives it
   is quoted too, because every count in this area has been restated several times and each
   restatement was correct when written.
2. **The split between a DECISION and an ACTION is load-bearing.** Five items need you to
   choose something. Three need you to *do* something (refresh a credential, redeploy) and
   have no judgement in them at all. They are separated below because conflating them makes
   the list look more contentious than it is.

---

## Decisions

### D1. Should promotion between lifecycle stages be readiness-enforced?

**ANSWERED AND IMPLEMENTED 2026-12-01, operator-directed.** This section previously read
*"has no recorded answer … nothing has been implemented, deliberately"*, and both halves are
now false. The operator's instruction was: build the mechanism, ship it blocking nothing, and
make blocking a POLICY change rather than a code change.

**What was built.** A promotion policy keyed on `(stage, verdict class)`, with the dial in
`STAGE_OVERRIDES` in `models/govern_use_case_promotion_policy.py`. Every promotion is
evaluated and recorded; enforcement is live on **`SUBMITTED` only**, as
`{"unmet": Disposition.DENY}`. Everything else defaults to `ALLOW`, so turning a gate on is
one table entry, not a code change — which is the property that was asked for.

**AND THE ARGUMENT BELOW WAS HONOURED, NOT OVERRIDDEN — that is the part worth keeping.**
Submitted was chosen precisely because it is the one gate at **6/6 wired**, so enforcing it
cannot make a stage impassable. The analysis in this section is what selected the stage; it
did not merely fail to block the decision.

**What is still true today.** `is_lifecycle_transition_legal` checks only whether the
attempted stage is reachable from the current one (`attempted in
LIFECYCLE_TRANSITIONS[current]`), and the transition route still checks role, optimistic
concurrency and topology. Readiness now additionally gates Submitted. An unscored, unowned
idea can no longer reach Submitted, but it can still move between later stages freely.

**The measured argument against switching the REST on, re-derived 2026-12-01.**
~~4 of 31 gate requirements have no AVA signal … REQ-09 on Risk Assessed, REQ-15 on
Evaluated, REQ-19 on Reviewed, REQ-31 on Deployed~~ — **now 3 of 31, since REQ-19
`fair_lending` was wired (see D2, also answered).** The unwired set is exactly **REQ-09** on
Risk Assessed, **REQ-15** on Evaluated and **REQ-31** on Deployed, so **three** of the eight
gate-source stages would be impassable, not four. Gating on a verdict that can never be met
makes those gates impassable, and an override used every time is not a control.

**The remainder has stopped being a backlog, which changes how this section should be read.**
All three remaining requirements are now the PERMANENT ones — each would have to publish a
different quantity under its name (REQ-15 wants a disparate-impact ratio and AVA measures an
LLM-judge toxicity score; REQ-31 wants model drift and AVA measures latency and error rate)
or pass every use case of a tier identically (REQ-09). So "wait until more requirements are
wired" is no longer a deferral with an end date. The three impassable gates are a standing
constraint on blanket enforcement, and the per-stage dial exists so blanket enforcement is
never the only option.

    python -c "import sys; sys.path.insert(0,'src')
    from models.govern_use_case_gates import GATE_REQUIREMENTS, SIGNAL_NONE
    [print(getattr(s,'value',s), sum(r.signal!=SIGNAL_NONE for r in g.requirements), '/',
           len(g.requirements)) for s,g in GATE_REQUIREMENTS.items()]"

**Worth knowing: that count has fallen and the conclusion has not changed.** It was 6 of 31
before REQ-28 and REQ-18 were wired. Both closures landed on stages that still carry another
unwired requirement, so the number of impassable gates is unchanged at four. A decision
deferred on "wait until more requirements are wired" would therefore have been waiting for
something that was not going to arrive.

**The one gate that is clean.** `Submitted -> Risk Assessed` has 6 requirements, all wired,
and it is the funnel-to-governance crossing — the point where an idea becomes something the
platform claims to govern.

| option | effect |
|---|---|
| **A. Enforce on the first gate only** (recommended) | Blocks the crossing that matters, on the only gate where every requirement can actually be answered. No overrides needed, so no override habit forms. |
| B. Enforce everywhere with an override | Four gates become override-only. The override then carries the real decision, unlogged as such. |
| C. Advisory only — warn, never block | Honest and cheap; changes nothing about what can reach a governed stage. |
| D. Leave as is | The status quo. Promotion stays unrelated to readiness. |

**If unanswered:** nothing is built, and the readiness verdicts stay decorative at the moment
they would matter most.

---

### D2. Should REQ-19 `fair_lending` be wired into three arms, none of which can be `met`?

**ANSWERED YES AND IMPLEMENTED, operator-directed ("wire the three arms").** REQ-19 now
carries a real signal, which took the wired count from 27 to **28 of 31** and made Reviewed
the sixth of eight fully-wired gates. The reasoning below is kept as the record of why,
because it is the argument that was accepted rather than a question still open.

**How the conflation risk was closed.** The section's own warning — *"'not applicable' must
never render as a pass"* — was addressed structurally rather than by care:
`UnmeasurableKind.NOT_APPLICABLE` was added as a distinct verdict class, mirrored into
`EvidenceGapKind`, and given its own promotion disposition. So an inapplicable obligation is
now a *fourth* state that renders distinctly from `met`, `unmet` and the other unmeasurable
kinds, and the derived verdict-class axis forced that disposition to be decided rather than
inherited. Three states where the source platform had two, and the missing one was the one
silently passing.

**The original argument, as accepted.**

The requirement's reason was corrected after being half wrong: it claimed both halves were
unreadable. The **test** half genuinely is permanently unreadable — it needs a
disparate-impact ratio, and AVA's only bias signal is REQ-15's 0-100 judge score of bias
*absence*, a different quantity. But the **applicability** half is determinable from the
declared regulatory frameworks, because REQ-08 is wired. So:

* no verdict here can ever be `met` — that part holds;
* AVA *could* publish which use cases are **subject to fair-lending law and unevidenced**,
  and currently publishes nothing at all.

The three distinguishable arms are: not subject to fair-lending law; subject and unevidenced;
and applicability not yet declared. The second is the valuable one. The risk in wiring it is
that "not applicable" must never render as a pass — that conflation is this requirement's own
recorded source defect.

| option | effect |
|---|---|
| **A. Wire the three arms, with `met` unreachable by construction** (recommended) | Surfaces the subject-and-unevidenced population, which is the actionable one. Requires the not-applicable arm to be visually distinct from a pass. |
| B. Leave unwired | Keeps today's silence. Defensible, and the current pinned state. |

**If unanswered:** stays unwired and pinned, which is the current state and is not wrong —
only quieter than it could be.

---

### D3. May the loop tag AgentCore runtimes?

7 of 55 runtimes carry `ava:use-case-id`. **0 tag-read errors**, so this is genuine coverage
rather than a permissions gap — a distinction worth stating because an `AccessDeniedException`
here would have implied an IAM fix that would have changed nothing.

> **Provenance: measured 2026-11-30** by a paginated `list_agent_runtimes` plus
> `list_tags_for_resource` per runtime, read back INDEPENDENTLY of the writing script's own
> output. **Not re-derived since, because it needs a live credential** — treat it as a dated
> snapshot, not current state. The baseline before the loop's authorised writes was 0 of 55.
> Do not quote a remembered figure here: this count has been wrong in this repo before, as
> `30 of 38` (which was itself a rotted correction propagated across five files).

Autonomous tagging has not been authorised and has not been done. Tagging is a write to live
resources, which is why it sits here rather than in an iteration.

| option | effect |
|---|---|
| A. Authorise tagging, with a revert manifest per write | Closes the join for the runtimes whose use case is unambiguous. |
| **B. Keep withheld** (current) | The join stays at 7 of 55 and the gap is reported honestly. |

---

### D4. How should the 63 deployments map to use cases?

**0 of 63 deployments match any use case. Not ambiguous — zero.** They are a different
catalog, not a broken join: slugs like `app-factory-portfolio_intelligence`,
`foundry-credit_risk`, `agent-safety`, `life-insurance-agent` against use-case names like
`Bond Trading`, `Equity Forecasting`, `Insurance Underwriting`. `life-insurance-agent` and
`Insurance Underwriting` are conceptually related and share no string.

So autonomous anchoring here is **correctly vacuous**, and the tool built for it proposes
rather than guesses: it anchors only when exactly one use case matches, and skips and reports
on zero or on two-or-more. **A wrong anchor is a false governance join that looks exactly
like a correct one, which is worse than the gap it closes.**

A related finding, because it means this is not a one-line fix: `AppDeployCreate`'s
`:useCaseId` route parameter is an **app/template slug** matched against
`use_case_name`/`template_id`, not a `uc-<10hex>` id. The `scope_use_case_id` validator would
reject it. Closing this needs a resolver.

**What is needed:** a human mapping decision — either a reviewed slug-to-use-case table, or a
decision that these two catalogs are not meant to join. The proposal run that would inform it
needs a credential (see A1).

> **Provenance: measured 2026-11-30** against the live demo account. **Not re-derived since,
> because it needs a live credential.** The `0 of 63` is the load-bearing figure and the one
> most likely to be misread: it is zero because the catalogs are disjoint, **not** because a
> join is broken, so "fix the join" is the wrong remedy and would produce a confident wrong
> answer. The route-parameter finding is re-checkable offline — `AppDeployCreate.tsx` and
> `is_lifecycle_transition_legal` at `models/govern_use_case_lifecycle.py:227` were both
> re-confirmed 2026-12-01.

---

### D5. `CLAUDE.md` records `origin/main` as a stale sha

It records `1b19ef7d`; `origin/main` is `cd5bffeb` (2026-11-29). **Nothing needs rebasing** —
the working branch is 0 behind and already contains the newer main; only the recorded sha is
stale.

Deliberately not edited. `CLAUDE.md` is the operator's own instruction file, and silently
rewriting a fact in it is a different class of action from fixing a doc. Update it, or leave
it as a dated snapshot.

---

### D6. The cache pre-warmer has no identity, so it disables itself on any credentialed stack

Found 2026-12-01 while making the fleet join shareable. The pre-warmer's requests **carry no
credential** and only ever worked under the dev-auth bypass. On a credentialed stack all 26
rows return 401 and it **switches itself off after two sweeps** — which means every Govern
surface pays a cold read in a real deployment, including the 15–66s fleet fan-out.

Its own log names both the remedy and the trap:

> "Remedies: set `GOVERN_PREWARM_INTERVAL=-1` to make this intentional, or give the
> pre-warmer a real identity. Do NOT make the `X-Prewarm` header authorize anything — it is
> caller-supplied and would be an auth bypass reachable by anyone who can reach the API."

**What works today without this decision:** the fleet join is cached for 15 minutes and shared
across every use case, so the first caller in each window pays and the rest are free. The
warming would remove even that first cost.

| option | effect |
|---|---|
| **A. Give the warmer a real identity** (recommended) | Removes the cold read everywhere, not just for this one row. The largest single latency win available on the module. |
| B. Set `GOVERN_PREWARM_INTERVAL=-1` | Makes the current state *intentional* rather than a silent failure. Honest, and cheap. |
| C. Leave as is | The warmer keeps disabling itself after two sweeps on every deploy, which reads as a failure every time. |

---

### D7. Two use-case ids share one name in the deployed registry

Measured 2026-12-01 against the live account: `ava-cp-dev-110193-prioritization` holds **14
rows under 13 distinct names** — *"AI use-case inventory, intake, and risk tiering"* exists as
both `uc-40d7564253` and `uc-73db50680b`. The code-default registry (10 rows) is clean.

**The anchoring tool is safe against it and now provably so.** `strict_anchor_decision`
iterates rows rather than names, so a duplicated name produces two hits and is refused as
AMBIGUOUS. That is now pinned by a test, with a mutation proving the test fails if anyone
dedupes the hits by name — which is the obvious way to "tidy up" a duplicate and would convert
the defect into a confident write against an arbitrary one of the two ids.

**What still needs a decision:** the duplicate itself. It skews the deployment-anchor tool's
IDF denominator, and it means D4's human mapping would be made against an ambiguous label.
Resolving it is a write to governed data in the demo account, which is not authorised — so it
is reported rather than fixed.

| option | effect |
|---|---|
| A. Rename one of the two | Keeps both use cases, removes the ambiguity. Needs someone who knows which is which. |
| B. Delete the redundant row | Appropriate only if one is genuinely a duplicate record rather than two distinct use cases that were named alike. |
| C. Leave it | The tool refuses to anchor either, which is correct but permanent. |

---

## Actions, which carry no judgement

**Two of the three are now DONE** — a credential was refreshed on 2026-12-01 and both reads
were executed. Only the redeploy remains.

| # | what | state |
|---|---|---|
| ~~A1~~ | The deployment-anchor proposal run | **DONE 2026-12-01.** Ran against the account. **0 of 63 deployments are anchorable and 0 are ambiguous** — every one fell in the zero-hit branch, re-derived independently of the tool by a raw `scan --select COUNT`. So there is **nothing to approve**, because nothing is proposed; what D4 needs is domain knowledge, not sign-off on a string overlap. |
| **A2** | The entry-stage fix is pushed, not deployed | **STILL OPEN.** Existing use cases have stages because they were backfilled; a use case **created in the deployed app still gets none**. Needs a redeploy, which was explicitly not authorised. |
| ~~A3~~ | Confirm one declared table is actually deployed | **DONE 2026-12-01.** `fsi-control-plane-govern-caller-rules` is **absent in BOTH us-east-1 and us-east-2** (exit 254), with a positive control: 132 and 23 tables listed, all 10 `fsi-control-plane-govern-*` siblings present in both, zero matching "caller". Cause is **unapplied Terraform** — the live task definition carries 48 environment variables and zero `GOVERN_*` keys. The absence is handled honestly end to end (`provisioned: false` + a distinct UI state), so nothing is misreporting it. |

## What was deliberately not done, and why

Recorded so none of it reads as an oversight:

* **No promotion blocking**, pending D1.
* **No runtime tagging, no redeploy, no task-definition change, no deletion** — none was
  authorised.
* **No deployment anchored on a guess.** The rule applied throughout: anchor only on exactly
  one match; zero or two-or-more means skip and report.
* **No synthetic probe row counted in any published figure.** The E2E validator's probe is
  named unmistakably, its history entries are marked as probe transitions, it is reverted
  completely, and its presence is noted in any census taken while it exists.
