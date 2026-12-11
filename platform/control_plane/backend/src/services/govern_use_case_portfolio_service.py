"""Joins the Plan registry, the Govern lifecycle store and the tagged AWS fleet.

WHAT THIS READS, AND WHAT IT REFUSES TO INVENT
----------------------------------------------
Three sources, each already built and each already honest about its own coverage:

1. **Plan** - `UseCaseScopeResolver.governance_map()` returns `(uc-id ->
   DeclaredGovernance, live, note)` off the prioritization table, cached, with `live=False`
   only when the table could not be READ. Reused rather than re-scanned; a second scan of
   the same table with a different parser is how two surfaces start disagreeing about how
   many use cases exist.
2. **Govern** - `GovernUseCaseLifecycleService.all_lifecycles()`, this module's own store.
3. **Build** - the fleet's per-agent `ava:use-case-id` tag reading, which already
   classifies into nine `SCOPE_TAGS_*` states and sets `scope_live` False for a DENIED or
   errored read. That distinction is the whole value: an agent whose tag could not be read
   is NOT an untagged agent, and collapsing them would let an IAM denial read as an
   unattributed fleet.

Nothing here derives a use case from a name, a prefix or a slug. `models/deployment.py`
already states why for the closest case - deriving the anchor from `template_id` "would be
a guess" - and the slug resolver refuses to pick on CONFLICT for the same reason.

WHY THE FLEET READ IS OPTIONAL
------------------------------
`get_summary()` is measured at ~66s cold (the fleet TTL comment puts its cache at 10x the
fill). A portfolio board that blocks on it is a board nobody opens twice. So the fleet join
is behind `include_build`, and when it is skipped the response says so through
`JoinCoverage.complete=False` with a note - never by reporting zero agents.
"""

from __future__ import annotations

import json
import logging
from typing import Any, Dict, List, Optional, Tuple

from core.use_case_scope import AGENT_USE_CASE_TAG, normalize_uc_id
from models.govern_use_case_lifecycle import (
    LIFECYCLE_STAGES,
    LifecycleStage,
    band_of,
    position_of,
)
from models.govern_use_case_portfolio import (
    UseCaseCostJoin,
    UseCaseTagJoin,
    UseCaseValueJoin,
    JoinCoverage,
    StructurallyAbsent,
    UseCaseBuildJoin,
    UseCasePlanJoin,
    UseCasePortfolioDetail,
    UseCasePortfolioResponse,
    UseCasePortfolioRow,
    UseCaseStageBucket,
)
from services.use_case_agent_join import (
    agent_rows,
    not_requested_join,
    resolve_agents_by_use_case,
)
from models.govern_use_case_tiering import (
    cadence_for,
    revalidation_anchor,
    revalidation_due,
)

logger = logging.getLogger(__name__)

# The three PLAN surfaces that have no use-case field at all. Stated as data rather than
# prose so the detail response can publish them and a gate can assert the list is complete.
#
# These are NOT a backlog item. A maturity assessment scores an organisation's AI
# readiness, an operating model describes how that organisation runs, and an organization
# design is its structure - none is a property of one use case, so there is no field to add
# and no convention to infer. Rendering "0 assessments" for a use case would imply the
# question is meaningful.
PLAN_OUT_OF_SCOPE: Tuple[StructurallyAbsent, ...] = (
    StructurallyAbsent(
        entity="Maturity Assessment",
        reason=(
            "Scores an organisation's AI readiness, not a use case. No use-case field "
            "exists on the model and no naming convention links the two."
        ),
    ),
    StructurallyAbsent(
        entity="Operating Model",
        reason=(
            "Describes how the organisation runs AI delivery. Org-level by definition; "
            "the model carries only name and status."
        ),
    ),
    StructurallyAbsent(
        entity="Organization Design",
        reason=(
            "Describes team structure and roles. Org-level by definition; the model "
            "carries only name and status."
        ),
    ),
)

# CORRECTED 2026-11-29. This reason RENDERS, and it asserted "no UI path can set it (the
# deploy payload type carries no such field)" - false since `b47695a6`, which added a
# use-case picker to `frontend/src/components/DeploymentCreate.tsx` whose
# `deploymentCreatePayload` puts the anchor on the POST body. The row count is the clause
# that survives, and it is now stated WITH ITS DATE: a dated zero can be recognised as
# stale, an undated one acquires authority by being restated.
_DEPLOYMENTS_ABSENT = StructurallyAbsent(
    entity="Deployments",
    reason=(
        "`Deployment.scope_use_case_id` exists, is validated, and CAN now be set from the "
        "deploy wizard (a use-case picker on the create screen adds it to the POST body "
        "when one is chosen); 2 of 4 backend deploy paths supply it. The table held 0 rows "
        "when last measured on 2026-11-24 and has not been re-measured since. Reported as "
        "absent rather than as zero so this reads as an unused join, not as a measured "
        "finding that nothing was ever deployed for this use case."
    ),
)


class GovernUseCasePortfolioService:
    """The portfolio board and per-use-case detail."""

    # The value every sub-score on `models/prioritization.py` Scores defaults to. Named
    # rather than inlined because the whole unscored check rests on it, and if the model's
    # default ever changes this constant is the one place that has to move with it.
    _SCORE_DEFAULT = 3

    def __init__(
        self,
        lifecycle_service,
        scope_resolver,
        fleet_service=None,
        prioritization_table=None,
        business_case_service=None,
        cost_service=None,
        tiering_service=None,
    ) -> None:
        self.lifecycle = lifecycle_service
        self.resolver = scope_resolver
        self.fleet = fleet_service
        # The raw prioritization table, for the unscored check ONLY. Optional: when absent
        # the check reports None (unknown) rather than guessing, and nothing else degrades.
        self._prioritization_table = prioritization_table
        # Both OPTIONAL. The portfolio still builds when they are absent - the joins
        # then report UNKNOWN rather than the service failing to construct. Cost in
        # particular is billable, so a caller opts in rather than paying by default.
        self._business_case_service = business_case_service
        self._cost_service = cost_service
        # OPTIONAL on the same terms, and it costs the TIER COLUMNS rather than any row: a
        # board built without it still lists every use case, with `tier_coverage` saying the
        # tier was not read. The read itself is one cached DynamoDB query for the whole
        # board, not one per row.
        self._tiering_service = tiering_service

    # ── the unscored check ──────────────────────────────────────────────────

    def _plan_records(self) -> Tuple[Optional[Dict[str, Dict[str, Any]]], Optional[str]]:
        """({uc_id: the full parsed use-case record}, reason it is None).

        ONE SCAN SERVING EVERYTHING PLAN-SIDE. This started life as `_unscored_use_cases`,
        returning a single boolean per use case, while the portfolio separately took nine
        projected fields from `governance_map()` and discarded the rest of a record that
        already held the classification, the 26 sub-scores, the six dimension subtotals,
        the composite, the readiness score and three identifier namespaces. Two reads for
        two slices of one row.

        It is still NOT used as a population - the caller only ever looks up ids that
        `governance_map()` returned, so the two reads cannot disagree about how many use
        cases exist. That was the resolver docstring's actual warning, and it still holds.
        """
        table = self._prioritization_table
        if table is None:
            return None, (
                "The use-case records were not read, so the planned attributes, scores and "
                "value figures below are unknown rather than absent - and whether each use case has been scored is unknown rather than false, which are different claims: false would mean it HAS been scored."
            )
        try:
            from boto3.dynamodb.conditions import Attr

            out: Dict[str, Dict[str, Any]] = {}
            kwargs: Dict[str, Any] = {
                "FilterExpression": Attr("pk").begins_with("USECASE#"),
                # `data` is a DynamoDB reserved word and must be aliased even in a
                # projection; an unaliased "data" raises ValidationException rather than
                # returning nothing, which would present as unknown for every use case.
                "ProjectionExpression": "use_case_id, #d",
                "ExpressionAttributeNames": {"#d": "data"},
            }
            while True:
                resp = table.scan(**kwargs)
                for item in resp.get("Items", []):
                    uc_id = normalize_uc_id(item.get("use_case_id"))
                    if not uc_id:
                        continue
                    try:
                        body = json.loads(item["data"]) if item.get("data") else {}
                    except (KeyError, TypeError, ValueError):
                        continue
                    if body:
                        out[uc_id] = body
                nxt = resp.get("LastEvaluatedKey")
                if not nxt:
                    break
                kwargs["ExclusiveStartKey"] = nxt
            return out, None
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("plan record scan failed", exc_info=True)
            return None, (
                "The use-case records could not be read, so the planned attributes, scores "
                "and value figures below are unknown rather than absent - and whether each use case has been scored is unknown rather than false, which are different claims: false would mean it HAS been scored."
            )

    def _unscored_use_cases(self):
        """({uc_id: every sub-score is still the default}, reason it is None).

        COMPOSED over `_plan_records()` rather than scanning again - one read of the
        prioritization table serves the scoring check, the classification fields and the
        computed scorecard. It used to be its own scan returning a single boolean per use
        case while the rest of the record was fetched separately and discarded.

        An id whose scores could not be parsed is OMITTED rather than mapped to False,
        because False is documented on the model as "has been scored". The caller's
        `.get()` then yields None, which is the honest third state.
        """
        records, note = self._plan_records()
        if records is None:
            return None, note
        out = {}
        for uc_id, record in records.items():
            verdict = self._scoring_is_default(record)
            if verdict is None:
                continue
            out[uc_id] = verdict
        return out, None

    def _scoring_is_default(self, record: Dict[str, Any]) -> Optional[bool]:
        """True when every sub-score is still the model default. None when unparseable.

        EXACT, NOT A HEURISTIC ON THE COMPUTED VALUE. The scoring model computes
        `(6 - min(risk scores)) * (6 - min(two others))`, so an all-defaults use case lands
        on 9 - but so could a genuinely scored one, and labelling a real assessment "not
        assessed" is the same class of error in the opposite direction.

        None rather than False on an empty subtree: a record this check cannot parse is
        UNKNOWN, and False is documented as "has been scored".
        """
        values = list(_score_leaves(record.get("scores") or {}))
        if not values:
            return None
        return set(values) == {self._SCORE_DEFAULT}

    def _agents_by_use_case(self) -> Tuple[Dict[str, List[str]], JoinCoverage]:
        """{uc-id: [agent names]} from the `ava:use-case-id` tag, plus its coverage.

        `scope_live` IS READ FIRST, before `scope_use_case_id`, and the order is the point.
        An agent whose tag read was denied or errored has `scope_live=False` and an
        unreliable (often absent) id; counting it as untagged would publish an IAM problem
        as an attribution problem. The fleet service already makes this distinction - this
        method's only job is to not throw it away.

        DELEGATED, 2026-11-25, and the external contract is deliberately UNCHANGED: same
        tuple, same source strings, same note text, same `"unnamed"` fallback. The body
        moved to `services/use_case_agent_join.resolve_agents_by_use_case` because a THIRD
        caller arrived (the per-use-case build posture, which needs the agent DICTS so it
        can reach `execution_role_arn` on the same rows) and `govern_use_case_gate_service.
        _load_agents` was already a second independent restatement of this exact ordering
        and this exact coverage arithmetic. Three copies of a join rule is three places it
        can stop agreeing with the other two.

        The ONE behavioural difference is the `not-requested` note, which is kept HERE
        rather than pushed into the shared module: it names this board's own latency
        reason ("the board omits it by default and the detail view requests it per use
        case"), which is false for the other callers.
        """
        if self.fleet is None:
            return {}, not_requested_join(
                "The fleet was not read for this request, so how many agents are built "
                "for each use case is unknown. This is NOT zero agents. The fleet read "
                "is ~66s cold, so the board omits it by default and the detail view "
                "requests it per use case."
            ).coverage
        join = resolve_agents_by_use_case(self.fleet)
        return join.agent_names(), join.coverage


    # -- value and cost joins ------------------------------------------------

    def _tier_snapshot(self):
        """The tier store, ONCE per board build. Returns (records, coverage) or (None, cov).

        `None` records means the store could not be read, which the caller must report as
        UNKNOWN per row rather than as an untiered portfolio - the two produce identical
        nulls on screen and only `tier_coverage` tells them apart.
        """
        if self._tiering_service is None:
            return None, JoinCoverage(
                source="not-wired", complete=False, measured=0, unmeasured=0,
                note=(
                    "No tiering service is wired into the portfolio service, so no risk "
                    "tier was read. Every row's tier is UNKNOWN, not absent."
                ),
            )
        try:
            snapshot = self._tiering_service.all_tier_records()
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("tier store read failed for the portfolio board", exc_info=True)
            return None, JoinCoverage(
                source="unavailable", complete=False, measured=0, unmeasured=0,
                note=(
                    "The risk-tier store could not be read, so every row's tier is UNKNOWN. "
                    "This is NOT an untiered portfolio - do not render it as 'not tiered'."
                ),
            )
        records = getattr(snapshot, "records", None)
        if not isinstance(records, dict):
            # An unrecognised shape is an unknown, never an empty store. `{}` here would
            # publish a whole portfolio as untiered on the strength of a shape change.
            return None, JoinCoverage(
                source="unrecognised", complete=False, measured=0, unmeasured=0,
                note=(
                    "The risk-tier store answered in a shape this surface does not "
                    "recognise, so every row's tier is UNKNOWN rather than absent."
                ),
            )
        return dict(records), JoinCoverage(
            source=str(getattr(snapshot, "source", "unknown")),
            complete=True,
            measured=len(records),
            unmeasured=0,
            note=(
                None
                if getattr(snapshot, "live", False)
                else (
                    "Tier records read from this process's in-memory store, so they are "
                    "correct for this process and invisible to every other one."
                )
            ),
        )

    @staticmethod
    def _tier_row_fields(tier_records, uc_id: str, lifecycle, coverage) -> Dict[str, Any]:
        """The six tier fields for one row. THREE distinct states, not two.

        1. `tier_records is None` - the store was unreadable, unwired or unrecognised. Every
           field is null INCLUDING the status, because nothing was computed. `tier_coverage`
           is the only thing that says why.
        2. the store answered and holds no record - NOT TIERED. The tier fields are null and
           the status is a real `unknown`, whose reason says no tier is recorded.
        3. a record exists - the full answer.

        States 1 and 2 are the pair worth separating: both render as an empty tier cell, and
        conflating them turns an outage into a claim that nobody has tiered anything. A null
        tier is never coerced to Tier 1 in any state, because an unassessed use case is not
        a low-risk one - the same refusal `compute_tier` makes for an unscored factor set.
        """
        if tier_records is None:
            return {
                "risk_tier": None,
                "risk_tier_label": None,
                "tier_is_signed": None,
                "revalidation_status": None,
                "revalidation_due_at": None,
                "tier_coverage": coverage,
            }

        record = tier_records.get(uc_id)
        tier = getattr(record, "tier", None) if record is not None else None
        cadence = cadence_for(tier) if tier is not None else None
        anchored_at, anchor_stage = revalidation_anchor(
            getattr(lifecycle, "history", None) or []
        )
        due = revalidation_due(cadence, anchored_at, anchor_stage=anchor_stage)
        return {
            "risk_tier": int(tier) if tier is not None else None,
            "risk_tier_label": (
                getattr(record, "tier_label", None) if record is not None else None
            ),
            "tier_is_signed": (
                bool((getattr(record, "approver", None) or "").strip())
                if record is not None
                else None
            ),
            "revalidation_status": due.status.value,
            "revalidation_due_at": due.due_at,
            "tier_coverage": coverage,
        }

    def _value_join(
        self, uc_id: str, record, record_note
    ) -> UseCaseValueJoin:
        """The business case for this use case, if one is linked.

        NO LONGER EXPECTED TO BE ABSENT ON EVERY USE CASE. This docstring read "EXPECTED TO
        BE ABSENT ON EVERY USE CASE ... The backend writes `BusinessCase.scope_use_case_id`
        and no frontend path sets it, so the field is never populated by the product - a
        wiring gap, not evidence that nobody has made a business case." Corrected
        2026-11-29: the frontend writer landed in `65470b9a` - the use-case picker in
        `frontend/src/components/business_cases/BusinessCaseDrawer.tsx` sends the anchor on
        create and on update - and the live store was measured at **7 business cases with
        exactly 1 attributed** after it landed, with the anchor re-read rather than inferred
        from the create response.

        The coverage note is still what licenses the count, for the unchanged reason: the
        attribute is SPARSE, so an unattributed business case carries no key at all and a
        per-use-case zero cannot distinguish "nothing was done for it" from "the work exists
        and nobody attributed it". What changed is only that a zero here is now sometimes a
        measured absence rather than always a wiring gap.
        """
        if self._business_case_service is None:
            return UseCaseValueJoin(
                coverage=JoinCoverage(
                    source="not-linked", complete=False, measured=0, unmeasured=1,
                    note=(
                        "The business-case store is not wired into this read, so whether "
                        "one is linked is UNKNOWN rather than absent. (This note said "
                        "'NO UI PATH SETS IT, so this is a wiring gap' until 2026-11-29; "
                        "the UI path landed in `65470b9a` and the claim was false. The "
                        "unknown is a missing SERVICE here, not a missing writer there.) "
                        + (record_note or "")
                    ).strip(),
                )
            )
        try:
            matches = [
                bc for bc in self._business_case_service.list()
                if getattr(bc, "scope_use_case_id", None) == uc_id
            ]
        except Exception:  # noqa: BLE001
            logger.warning("business case read failed for %s", uc_id, exc_info=True)
            return UseCaseValueJoin(
                coverage=JoinCoverage(
                    source="unavailable", complete=False, measured=0, unmeasured=1,
                    note=(
                        "The business-case store could not be read, so the value figures "
                        "are unknown rather than absent."
                    ),
                )
            )
        if not matches:
            return UseCaseValueJoin(
                coverage=JoinCoverage(
                    source="business-cases", complete=True, measured=0, unmeasured=0,
                )
            )
        # `len(matches)`, not a literal 1. A second business case attributed to the same use
        # case is possible (nothing enforces one-to-one) and reporting `measured=1` over two
        # would publish an undercount as a complete read. The detail builder reads this
        # field as the attributed COUNT.
        bc = matches[0]
        fin = getattr(getattr(bc, "computed", None), "financials", None)
        risk = getattr(getattr(bc, "computed", None), "risk", None)
        return UseCaseValueJoin(
            business_case_id=getattr(bc, "business_case_id", None),
            status=str(getattr(bc, "status", "") or "") or None,
            npv=getattr(fin, "npv", None),
            irr=getattr(fin, "irr", None),
            roi=getattr(fin, "roi", None),
            payback_years=getattr(fin, "payback_years", None),
            benefit_cost_ratio=getattr(fin, "benefit_cost_ratio", None),
            npv_decision=str(getattr(fin, "npv_decision", "") or "") or None,
            irr_passes_hurdle=getattr(fin, "irr_passes_hurdle", None),
            risk_level=str(getattr(risk, "level", "") or "") or None,
            # Reported as UNKNOWN rather than guessed: deciding it needs the seeded
            # line-item values to compare the stored ones against, which this read does
            # not fetch. None is the honest answer; False would claim the inputs are real.
            inputs_are_default=None,
            coverage=JoinCoverage(
                source="business-cases", complete=True, measured=len(matches), unmeasured=0,
                note=(
                    "A new business case is seeded with the sample spreadsheet's line "
                    "items, so these figures can be real arithmetic over demo inputs. "
                    "Whether the inputs were edited is not determinable from this read."
                ),
            ),
        )

    def _cost_join(self, uc_id: str) -> UseCaseCostJoin:
        """Measured spend for this use case, FORWARDED from the FinOps service.

        Not recomputed. `get_by_use_case` already partitions every in-window dollar three
        ways and carries a mandatory note when an anchor is null; a second implementation
        here would drift from the figure the FinOps surface shows, and two answers to
        "what did this cost" is worse than one.
        """
        if self._cost_service is None:
            return UseCaseCostJoin(
                coverage=JoinCoverage(
                    source="not-requested", complete=False, measured=0, unmeasured=0,
                    note=(
                        "Spend was not read for this request, so the cost is UNKNOWN "
                        "rather than zero. Cost Explorer reads are billable, so they are "
                        "not made on every portfolio view."
                    ),
                )
            )
        try:
            spend = self._cost_service.get_by_use_case()
        except Exception:  # noqa: BLE001
            logger.warning("cost read failed", exc_info=True)
            return UseCaseCostJoin(
                coverage=JoinCoverage(
                    source="unavailable", complete=False, measured=0, unmeasured=0,
                    note="Spend could not be read, so the cost is unknown rather than zero.",
                )
            )
        rows = [
            r for r in (getattr(spend, "by_use_case", None) or [])
            if getattr(r, "use_case_id", None) == uc_id
        ]
        unattributed = getattr(spend, "unattributed_cost_usd", None)
        if unattributed is None:
            unattributed = getattr(spend, "unattributed_total_usd", None)
        if not rows:
            return UseCaseCostJoin(
                total_cost_usd=None,
                window_days=getattr(spend, "window_days", None),
                unattributed_cost_usd=unattributed,
                coverage=JoinCoverage(
                    source=getattr(spend, "source", "cost-explorer"),
                    complete=bool(getattr(spend, "live", False)),
                    measured=0, unmeasured=0,
                    note=(
                        "No spend row resolved to this use case, which is NOT zero cost: "
                        "the attribution join resolves a Foundry slug to an anchor, and "
                        "every use case on this estate has a null slug, so the UNMAPPED "
                        "branch is the universal answer. "
                        + (getattr(spend, "note", None) or "")
                    ).strip(),
                ),
            )
        r = rows[0]
        return UseCaseCostJoin(
            total_cost_usd=getattr(r, "total_cost_usd", None),
            window_days=getattr(spend, "window_days", None),
            request_count=getattr(r, "request_count", None),
            input_tokens=getattr(r, "input_tokens", None),
            output_tokens=getattr(r, "output_tokens", None),
            top_model=getattr(r, "top_model", None),
            unattributed_cost_usd=unattributed,
            coverage=JoinCoverage(
                source=getattr(spend, "source", "cost-explorer"),
                complete=bool(getattr(spend, "live", False)),
                measured=1, unmeasured=0,
                note=getattr(spend, "note", None),
            ),
        )

    # ── board ───────────────────────────────────────────────────────────────

    def get_portfolio(self, include_build: bool = False) -> UseCasePortfolioResponse:
        """The board: one row per registered use case, plus the stage funnel."""
        gov_map, gov_live, gov_note = self.resolver.governance_map()
        lifecycles, unparseable, lc_source = self.lifecycle.all_lifecycles()
        agents_by_uc, agent_coverage = (
            self._agents_by_use_case() if include_build else ({}, None)
        )
        plan_records, plan_note = self._plan_records()
        # ONE read for the whole board. `all_tier_records()` returns every record in a
        # single query, where a per-row `get_tier` would be N queries AND would compute a
        # tier per row - which this surface refuses, since a computed tier off this estate's
        # default factor scores would invent an assessment nobody made.
        tier_records, tier_coverage = self._tier_snapshot()
        # One name for the question, composed over the same scan above.
        unscored_map, unscored_note = self._unscored_use_cases()
        if unscored_note is None:
            unscored_note = plan_note

        rows: List[UseCasePortfolioRow] = []
        for uc_id, declared in sorted(gov_map.items()):
            lc = lifecycles.get(uc_id)
            names = agents_by_uc.get(uc_id, [])
            rows.append(
                UseCasePortfolioRow(
                    use_case_id=uc_id,
                    name=getattr(declared, "name", None),
                    stage=lc.stage if lc else None,
                    governed=lc is not None,
                    days_in_stage=lc.days_in_stage if lc else None,
                    declared_status=getattr(declared, "status", None),
                    risk_score=getattr(declared, "risk_score", None),
                    scoring_is_default=(
                        unscored_map.get(uc_id) if unscored_map is not None else None
                    ),
                    **_row_plan_fields((plan_records or {}).get(uc_id)),
                    **self._tier_row_fields(tier_records, uc_id, lc, tier_coverage),
                    agent_count=len(names),
                    agents_complete=bool(agent_coverage.complete) if agent_coverage else False,
                )
            )

        # A lifecycle row for a use case the Plan registry does not list. Counted, never
        # dropped - the kind of thing a `.filter()` hides.
        #
        # THE CAUSE THIS COMMENT USED TO ASSERT IS WRONG FOR THE ORPHANS ACTUALLY PRESENT.
        # It said "it means a use case was deleted from Plan while its governance history
        # remained". That is one possible cause; measured 2026-12-02 it is not this one, and
        # the two have opposite remedies - so naming only the wrong one sends the reader to
        # look for data loss in Plan that never happened.
        #
        # MEASURED CAUSE: the lifecycle namespace is SHARED ACROSS TWO DISJOINT REGISTRIES.
        # The deployed task definition (rev 28) sets `PRIORITIZATION_TABLE_NAME` to an
        # `ava-cp-dev-*` table but sets NO `GOVERN_OPERATIONS_TABLE_NAME`, so the lifecycle
        # store falls back to the code default `fsi-control-plane-govern-operations` - the
        # same table a local dev process writes to, since local overrides neither name. In
        # us-east-1 that table's `USECASE_LIFECYCLE` partition held 25 rows against a
        # deployed registry of 14 and a local-default registry of 11: 14 + 11 = 25 exactly,
        # ZERO overlap between the registries and ZERO rows outside their union. So every
        # orphan here is another environment's row, not a deletion.
        #
        # The published note below is deliberately cause-NEUTRAL and stays that way: this
        # service cannot see the other registry, so it must not assert either cause. Stating
        # a cause it cannot measure is what made the old comment wrong.
        orphans = sorted(set(lifecycles) - set(gov_map))

        governed = sum(1 for r in rows if r.governed)
        # DENOMINATOR IS THE MEASURED SUBSET, not every row. A row whose scores could not be
        # read has `scoring_is_default is None`, and counting it in the denominator reported
        # "1 of 2 use cases have never been scored" when only ONE had actually been read -
        # putting an unmeasured row in a denominator as if it had been measured, which is the
        # same error as counting an ungraded SLA as a missed one.
        scored_measured = [r for r in rows if r.scoring_is_default is not None]
        unscored = (
            sum(1 for r in scored_measured if r.scoring_is_default)
            if unscored_map is not None
            else None
        )
        score_unmeasured = len(rows) - len(scored_measured)
        notes: List[str] = []
        if unscored_note:
            notes.append(unscored_note)
        if score_unmeasured:
            notes.append(
                f"{score_unmeasured} use case(s) are excluded from the scoring figures "
                "because their raw scores could not be read - they are not counted as "
                "scored or unscored, because neither was measured."
            )
        elif unscored is not None and unscored == len(scored_measured) and scored_measured:
            notes.append(
                f"All {len(scored_measured)} use cases whose scores could be read still "
                "carry the default on every "
                "sub-criterion, so `risk_score` and `go_no_go` are arithmetic on untouched "
                "defaults rather than assessments. Every one computes risk 9 / "
                "'CONDITIONAL GO' for that reason - do not read the risk distribution as a "
                "finding."
            )
        elif unscored:
            notes.append(
                f"{unscored} of the {len(scored_measured)} use cases whose scores could be "
                "read have never been scored, so their risk figures are defaults rather "
                "than assessments."
            )
        if not gov_live:
            notes.append(
                "The use-case registry could not be read, so this board may be missing "
                "rows entirely - it is not a complete portfolio. "
                + (gov_note or "")
            )
        if lc_source == "unavailable":
            notes.append(
                "The lifecycle store could not be read, so every row reports as ungoverned "
                "regardless of its real stage. Do not read this as 'nothing is governed'."
            )
        elif lc_source == "memory":
            notes.append(
                "Lifecycle stages came from this process's in-memory store because no "
                "lifecycle table is configured; they are invisible to other processes and "
                "do not survive a restart."
            )
        if unparseable:
            notes.append(
                f"{unparseable} lifecycle row(s) could not be parsed and are counted as "
                "ungoverned. Their real stage is unknown."
            )
        if orphans:
            notes.append(
                f"{len(orphans)} lifecycle record(s) reference a use case the registry does "
                f"not list ({', '.join(orphans[:5])}"
                + (" ..." if len(orphans) > 5 else "")
                + "). They are excluded from the rows and the funnel, because a board row "
                "needs a use case to describe - but the count is published here rather "
                "than dropped silently."
            )
        if agent_coverage is not None and agent_coverage.note:
            notes.append(agent_coverage.note)
        elif agent_coverage is None:
            notes.append(
                "Agent counts were not requested, so every row shows 0 agents. That zero "
                "is a NOT-ASKED, not a measurement - pass include_build=true to measure it."
            )

        return UseCasePortfolioResponse(
            rows=rows,
            funnel=_funnel(rows, lifecycles),
            total_use_cases=len(rows),
            governed_count=governed,
            ungoverned_count=len(rows) - governed,
            unscored_count=unscored,
            unparseable_lifecycle_rows=unparseable,
            live=gov_live and lc_source == "dynamodb",
            source=f"prioritization+{lc_source}"
            + (f"+{agent_coverage.source}" if agent_coverage else ""),
            note=" ".join(n for n in notes if n).strip() or None,
        )

    # ── detail ──────────────────────────────────────────────────────────────

    def get_detail(
        self, use_case_id: str, include_build: bool = False
    ) -> Optional[UseCasePortfolioDetail]:
        """One use case with every join. Returns None when the registry has no such id."""
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return None

        gov_map, gov_live, gov_note = self.resolver.governance_map()
        declared = gov_map.get(uc_id)
        if declared is None and gov_live:
            # The registry answered and does not have it. A real 404.
            return None

        lifecycles, _unparseable, lc_source = self.lifecycle.all_lifecycles()
        lc = lifecycles.get(uc_id)
        # GATED ON `include_build` AS OF 2026-11-30, matching `get_portfolio` one screen up.
        #
        # THIS READ WAS UNCONDITIONAL AND IT MADE THE DETAIL PAGE TIME OUT. Measured against
        # the live demo account: `GET /{use_case_id}` took 25.1s, then 17.3s, then 12.9s on
        # three successive calls, while every other endpoint the same page calls answered in
        # under 0.16s. `_agents_by_use_case` pays the fleet fan-out, which this repo records
        # at ~38-66s cold, and nothing at the detail level caches it - so the page paid it
        # once per load and never got fast.
        #
        # The board already had the opt-out and the detail read did not, which is the whole
        # bug: the SAME expensive join was optional on the surface that lists ten use cases
        # and mandatory on the surface that shows one.
        #
        # ABSENT IS NOT ZERO HERE, and it is expressed with `not_requested_join` rather than
        # a None. `UseCaseBuildJoin.coverage` is REQUIRED, so passing None 500s the route -
        # which is exactly what the first version of this fix did, caught by driving it.
        # That is the better outcome than making the field Optional: a build join with no
        # coverage could not say WHY it is empty, and "we did not look" and "this use case
        # has no agents" are different facts of which only the second is a governance
        # finding. `not_requested_join` is a separate constructor precisely so the
        # `not-requested` coverage cannot be produced by accident beside a real read.
        if include_build:
            agents_by_uc, agent_coverage = self._agents_by_use_case()
        else:
            agents_by_uc = {}
            # THE PHRASE "This is NOT zero agents" IS LOAD-BEARING AND IS ASSERTED BY A
            # TEST. `test_a_detail_view_with_no_fleet_service_reports_not_requested_rather_
            # than_zero` checks for it verbatim, and it caught this note when the first
            # version of this branch paraphrased it. The test was right: the note is the
            # only thing standing between `agent_count: 0` and a reader treating it as the
            # answer, so both the no-fleet branch and this one say it in the same words
            # rather than two approximations of it.
            agent_coverage = not_requested_join(
                "The fleet was not read for this request, so how many agents are built "
                "for this use case is unknown. This is NOT zero agents. Re-request with "
                "`include_build=true` to pay for it - the fleet fan-out measured "
                "12.9-25.1s on this estate, which is why the detail view does not pay it "
                "by default."
            ).coverage
        plan_records, plan_record_note = self._plan_records()
        record = (plan_records or {}).get(uc_id)
        names = sorted(agents_by_uc.get(uc_id, []))

        plan_coverage = JoinCoverage(
            source="prioritization" if gov_live else "unavailable",
            complete=gov_live,
            measured=1 if declared is not None else 0,
            unmeasured=0 if gov_live else 1,
            note=(
                None
                if gov_live
                else (
                    "The use-case registry could not be read, so the planned attributes "
                    "below are unknown rather than absent. " + (gov_note or "")
                )
            ),
        )

        # HOISTED 2026-11-29 so `business_case_count` can stop being a hardcoded literal.
        # This call already performs the only read the count needs - it lists the store and
        # filters on `scope_use_case_id` - so the count was never a second read away; it was
        # a fabricated zero sitting beside a real one in the same response.
        value_join = self._value_join(uc_id, record, plan_record_note)

        return UseCasePortfolioDetail(
            use_case_id=uc_id,
            name=getattr(declared, "name", None),
            stage=lc.stage if lc else None,
            governed=lc is not None,
            days_in_stage=lc.days_in_stage if lc else None,
            plan=UseCasePlanJoin(
                declared_status=getattr(declared, "status", None),
                risk_score=getattr(declared, "risk_score", None),
                go_no_go=getattr(declared, "go_no_go", None),
                business_owner=getattr(declared, "business_owner", None),
                technical_owner=getattr(declared, "technical_owner", None),
                # WAS A HARDCODED `0`, on the comment "Deliberately not scanned. The field
                # is never populated by the product, so a scan of every BC# row would cost
                # a full table read to return 0 every time, and a 0 from a real scan is
                # indistinguishable from this 0 to a reader." Both halves failed on
                # 2026-11-29: the product DOES populate the field (`65470b9a` added the
                # picker in `BusinessCaseDrawer.tsx`; 1 of 7 stored cases is attributed), and
                # the "second read" the comment was avoiding is the one `_value_join` makes
                # a few lines below IN THIS SAME RESPONSE. So the literal was not a saved
                # read, it was a fabricated zero rendered beside the real answer
                # (`UseCaseDetail.tsx` draws this field).
                #
                # KNOWN RESIDUAL, stated rather than hidden: when the business-case service
                # is absent or its read raises, `coverage.complete` is False and this still
                # falls back to `0` - an unmeasured value published as a count. It cannot be
                # published as null without making the field Optional, which would change
                # `UseCasePlanJoin` and the frontend type that mirrors it. The coverage note
                # on `value` carries the unknown in the meantime.
                business_case_count=(
                    value_join.coverage.measured
                    if value_join.coverage.complete
                    else 0
                ),
                coverage=plan_coverage,
                out_of_scope=list(PLAN_OUT_OF_SCOPE),
                # PUBLISHED HERE TOO, and the absence of it was a live honesty defect: the
                # BOARD computed this and the DETAIL did not, so the same use case rendered
                # "not assessed" on the pipeline card and a bold `9` with "Self-assessed
                # CONDITIONAL GO" on its own detail page. One fact, two surfaces, published
                # in one of them - which is how a reader learns to trust the wrong one. The
                # check itself is `_scoring_is_default`, reused rather than restated.
                scoring_is_default=(
                    self._scoring_is_default(record) if record is not None else None
                ),
                # The rest of the stored record: classification, the computed
                # scorecard and the two other identifier namespaces. READ, never
                # recomputed - the Plan module owns these definitions.
                **_plan_join_fields(record),
            ),
            build=UseCaseBuildJoin(
                agent_count=len(names),
                agent_names=names,
                coverage=agent_coverage,
                deployments=_DEPLOYMENTS_ABSENT,
            ),
            # The SAME object `business_case_count` above is derived from, not a second
            # call: two calls would be two reads of one store in one response, and they
            # could disagree.
            value=value_join,
            cost=self._cost_join(uc_id),
            tagging=UseCaseTagJoin(
                tag_key=AGENT_USE_CASE_TAG,
                # The attributed count is a FLOOR whenever any tag was unreadable,
                # which is why the coverage object rides along rather than being
                # reduced to a boolean here.
                agents_attributed=len(names),
                agents_measured=agent_coverage.measured,
                agents_unreadable=agent_coverage.unmeasured,
                coverage=agent_coverage,
            ),
            live=gov_live and lc_source == "dynamodb",
            source=f"prioritization+{lc_source}+{agent_coverage.source}",
            # CORRECTED 2026-11-29. This note read: "Business cases are reported as 0
            # without a scan: the backend writes `scope_use_case_id` on a business case but
            # no UI path sets it, so the field is never populated. A real scan would cost a
            # full table read to return the same 0, and the zero would then look measured."
            # Every clause of that is now wrong: a UI path sets it (`65470b9a`), the field
            # IS populated (1 of 7 stored cases, measured live after that commit), the count
            # is no longer reported without a scan, and the scan it feared was already
            # happening in this same response via `_value_join`.
            note=(
                "The business-case count is read from the same business-case list this "
                "response already fetches for the value join, so it is a MEASURED figure "
                "whenever `value.coverage.complete` is true. Read that flag first: when it "
                "is false the count falls back to 0 and is unmeasured rather than zero. "
                "The attribute is SPARSE, so a measured 0 means no business case names this "
                "use case - not that no business case exists."
            ),
        )


def _score_leaves(obj: Any):
    """Every numeric leaf of the nested `scores` object.

    The scores are two levels deep - six dimensions each holding its sub-criteria - so a
    flat `.values()` yields dicts and an equality check against {3} raises TypeError. That
    is exactly what happened the first time this was probed by hand, and it is why the walk
    is recursive rather than a one-level comprehension. Measured shape on the reference
    estate: 26 numeric leaves per use case.
    """
    if isinstance(obj, dict):
        for v in obj.values():
            yield from _score_leaves(v)
    elif isinstance(obj, bool):
        # bool is an int subclass; a flag must not be counted as a score.
        return
    elif isinstance(obj, (int, float)):
        yield int(obj)


def _agent_rows(inventory: Any) -> Optional[List[Dict[str, Any]]]:
    """Pull the agent rows out of whatever shape the fleet service returned.

    KEPT AS A NAME, MOVED AS A BODY. `govern_use_case_gate_service` and
    `govern_use_case_evidence_service` both `from services.govern_use_case_portfolio_service
    import _agent_rows`, and that import is the whole reason a single shape-sniffer exists
    instead of three - so the symbol stays exactly where their imports expect it while the
    implementation lives beside the join that is its only other caller. Deleting this alias
    breaks two services at import time, which is a start-up failure rather than a test
    failure; see `scripts/check-staged-imports.sh` for why that distinction is expensive here.

    Returns None (never `[]`) on an unrecognised shape - see the implementation for why
    that direction is load-bearing.
    """
    return agent_rows(inventory)


def _funnel(
    rows: List[UseCasePortfolioRow],
    lifecycles: Dict[str, Any],
) -> List[UseCaseStageBucket]:
    """Stage buckets for every stage on the axis, including the empty ones.

    EVERY stage is emitted, not just the occupied ones. A funnel that omits empty stages
    silently reshapes itself as the portfolio moves, so a stage with nobody in it looks
    like a stage that does not exist - and "nothing has reached Evaluated yet" is exactly
    the finding a funnel is for.

    THREE NUMBERS, NO DROP. `count` is where use cases are now; `ever_reached` is read out
    of the stage history and is the only honest basis for a funnel shape; `entered_directly`
    is how many started there, which is what makes `ever_reached` legitimately
    non-monotonic. The subtraction that used to live here produced -1 on real data - see
    the long comment on UseCaseStageBucket for why it is gone rather than fixed.

    `ever_reached` and `entered_directly` are computed from the LIFECYCLE RECORDS, not from
    `rows`, because a row carries only the current stage. Rows whose use case has no
    lifecycle contribute to neither, which is correct: an ungoverned use case has not
    reached any stage.
    """
    counts: Dict[LifecycleStage, int] = {s: 0 for s in LIFECYCLE_STAGES}
    for r in rows:
        if r.stage is not None:
            counts[r.stage] = counts.get(r.stage, 0) + 1

    # Only the use cases that appear on the board: an orphan lifecycle (no registry entry)
    # is excluded from the rows, so including it here would make the funnel disagree with
    # the row count beside it.
    on_board = {r.use_case_id for r in rows}
    ever: Dict[LifecycleStage, int] = {s: 0 for s in LIFECYCLE_STAGES}
    direct: Dict[LifecycleStage, int] = {s: 0 for s in LIFECYCLE_STAGES}
    for uc_id, lc in lifecycles.items():
        if uc_id not in on_board:
            continue
        history = getattr(lc, "history", None) or []
        seen = {e.stage for e in history}
        for s in seen:
            ever[s] = ever.get(s, 0) + 1
        if history:
            first = history[0].stage
            direct[first] = direct.get(first, 0) + 1

    return [
        UseCaseStageBucket(
            stage=stage,
            band=band_of(stage),
            position=position_of(stage),
            count=counts[stage],
            ever_reached=ever[stage],
            entered_directly=direct[stage],
        )
        for stage in LIFECYCLE_STAGES
    ]


def _row_plan_fields(record: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """The Plan fields a board ROW carries, read out of the stored record.

    Returns an all-None dict when there is no record, so a missing row is "not measured"
    at every field rather than absent from the model - the row still renders, and each
    figure says for itself that it was not read.

    `ai_type` and `business_domain` are on the row because a portfolio is read as a table
    first: scanning ten use cases, the classification is what tells an operator whether
    the stage they are looking at is surprising.
    """
    if not record:
        return {"ai_type": None, "business_domain": None}
    return {
        "ai_type": record.get("ai_type"),
        "business_domain": record.get("business_domain") or None,
    }


def _plan_join_fields(record: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Every Plan field the DETAIL carries. Read, never recomputed.

    `composite`, `readiness_score` and the dimension subtotals come out of the record's own
    `computed` block, which the Plan module writes on every create and update. Recomputing
    them here would be a second definition of the score, and two surfaces disagreeing about
    a use case's composite is worse than one surface not showing it.
    """
    if not record:
        return {}
    computed = record.get("computed") or {}
    subtotals = computed.get("dimension_subtotals") or {}
    return {
        "ai_type": record.get("ai_type"),
        "business_domain": record.get("business_domain") or None,
        "complexity": record.get("complexity"),
        "automation_scope": record.get("automation_scope"),
        "integration_depth": record.get("integration_depth"),
        "target_go_live": record.get("target_go_live") or None,
        "deployment_environment": record.get("deployment_environment"),
        "autonomy_scope_level": record.get("autonomy_scope_level"),
        "composite_score": computed.get("composite"),
        "readiness_score": computed.get("readiness_score"),
        # Only numeric leaves: a malformed subtotal must not reach a float field and 500
        # the whole detail for one bad record.
        "dimension_subtotals": {
            k: float(v) for k, v in subtotals.items() if isinstance(v, (int, float))
        },
        "foundry_slug": record.get("foundry_slug"),
        "catalog_use_case_id": record.get("catalog_use_case_id"),
    }
