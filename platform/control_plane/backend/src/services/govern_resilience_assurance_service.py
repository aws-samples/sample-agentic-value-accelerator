"""Five resilience/assurance reads for HKMA ART's Resilience pillar.

WHAT WAS MISSING
----------------
AVA calls 46 AWS services across 289 operations and NONE of these five. Each one
backs a Govern claim that is currently made from something weaker:

  wellarchitected  AVA scores an Agentic AI Lens itself and publishes a maturity
                   level. The actual Well-Architected Tool was never called, so
                   that level is AVA's reading of published prose rather than an
                   AWS-attested review — and a customer may reasonably read it the
                   other way. `workloads = 0` is the honest refutation.
  resiliencehub    RTO and RPO. A continuity audit found ZERO hits for either term
                   anywhere in this codebase, and `continuity_evidence` in
                   govern_models_service.py says plainly that no Bedrock API
                   publishes one. True of Bedrock; Resilience Hub is not Bedrock.
  fis              HKMA R.4.1 asks for testing under representative AND stressed
                   conditions. Fault Injection Simulator is the stressed half.
  wafv2            AVA's controls reference an "AI firewall" and read an API
                   Gateway stage's `webAclArn`, but never WAF, so half of the
                   QoS/DDoS control could never be answered.
  artifact         HKMA R.5.2 third-party due diligence, currently backed by a
                   nine-entry hardcoded literal.

MEASURED ON THIS ACCOUNT, 2026-10-23 — AND THREE OF THE FIVE ARE NOT ZERO
-------------------------------------------------------------------------
  wellarchitected  0 workloads, 16 official lenses available, 0 custom.
                   The catalog contains a Generative AI Lens and NO agentic lens
                   under any name, so the lens AVA scores cannot be applied here
                   even if a workload existed.
  resiliencehub    0 apps, 0 assessments, 1 POLICY carrying four RTO/RPO pairs
                   (Region RTO 4h / RPO 1h; AZ RTO 10m; Hardware 30m; Software 1h).
                   A complete set of recovery targets that governs nothing.
  fis              0 templates, 0 experiments. Never planned, let alone run.
  wafv2            0 REGIONAL, 1 CLOUDFRONT with 7 managed rule groups.
  artifact         397 reports — the nine-entry literal is 2% of what AWS offers.

THE DISTINCTION THIS MODULE IS BUILT AROUND
-------------------------------------------
A capability existing is not that capability being attached and enforcing. Eight
probes elsewhere in Govern were fixed for exactly that conflation on 2026-10-23.
So every limb here reads the EXERCISE separately from the CAPABILITY — assessments
apart from policies, experiments apart from templates, rules apart from web ACLs,
reviews apart from workloads — and `does_not_establish` states the gap in words
next to the numbers.
"""

from __future__ import annotations

import logging
import time
from collections import Counter
from typing import Optional

import boto3

from core import region_config
from core.security_utils import mask_account_id, mask_arn
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_resilience_assurance import (
    ArtifactAssurance,
    FaultInjectionAssurance,
    ResilienceAssuranceResponse,
    ResilienceHubAssurance,
    ResiliencyTarget,
    WebAclAssurance,
    WellArchitectedAssurance,
)
from services.govern_assurance_reads import (
    READ_DENIED,
    READ_FAILED,
    READ_MEASURED,
    READ_NOT_ENABLED,
    READ_UNMEASURED,
    ReadBudget,
    boto_config,
    census_note,
    classify_read_error,
)

logger = logging.getLogger(__name__)

_TTL = 900            # 15 min — a workload, a policy or a web ACL is a slow-moving fact
_READ_TIMEOUT = 12

#: CLOUDFRONT-scope web ACLs are ONLY resolvable in us-east-1. WAFv2 keeps the two
#: scopes in separate namespaces and a CLOUDFRONT call issued anywhere else fails,
#: so this is pinned rather than inherited from the governed region.
_CLOUDFRONT_REGION = "us-east-1"

#: Per-limb caps and ONE SHARED wall-clock deadline. Each bounds a DIFFERENT failure:
#: a cap bounds a large account, the deadline bounds a slow one, and a cap alone cannot
#: see the second. `_load_scp_policies` in govern_governance_service.py uses the same
#: pair for the same reason — its per-policy walk is an unbounded N+1.
_MAX_LENS_PAGES = 4          # 50 lenses/page; 4 pages is 200, well past the ~16 official
_MAX_WORKLOAD_REVIEWS = 25   # ListLensReviews is one call PER WORKLOAD (N+1)
_MAX_POLICIES = 50
_MAX_WEB_ACL_INSPECTIONS = 10  # GetWebACL is one call PER WEB ACL (N+1)
_MAX_ARTIFACT_PAGES = 12     # 50 reports/page; 12 pages is 600, past the measured 397

#: THE DEADLINE IS SHARED ACROSS ALL FIVE LIMBS, NOT PER LIMB, and this was changed
#: after a measured failure rather than on taste.
#:
#: A per-limb 12s deadline looks tighter and is actually looser in the only dimension
#: that matters: five limbs at 12s each bounds the REQUEST at 60s, which is long
#: enough to be the problem it was supposed to prevent. Worse, it bit for the wrong
#: reason. On the first request after a container recreate — when startup prewarming
#: has several threads contending for the GIL and the process is paying its first
#: credential and endpoint resolution — the Well-Architected limb exceeded 12s and
#: published `lenses_available: null` with "every count is a floor". The same two
#: calls measured 0.35s client construction and 0.37s per call once warm.
#:
#: So the deadline now bounds the whole response, and a limb that the clock stops
#: reports UNMEASURED (None) and lands in `limbs_unmeasured`, which the envelope
#: already counts. A starved limb is reported as unread, never as empty.
_TOTAL_DEADLINE_S = 40.0
#: Generous: the five limbs make roughly 9 calls on this account. The cap exists so a
#: pathological N+1 cannot spin, not to shape the common case.
_MAX_TOTAL_READS = 120

#: `ListLandingZones` is not read here — see `_EXCLUDED` in the AI census service —
#: but the trap it exposed is worth restating: botocore does NOT enforce integer
#: ranges client-side, so an out-of-range `maxResults` reaches the service and comes
#: back as a 400. Every cap below is inside its operation's declared range, checked
#: against the installed service model.

SOURCE = "aws-resilience-assurance"

_LIMB_KEYS = ("well_architected", "resilience_hub", "fault_injection", "web_acl", "aws_artifact")

#: What a limb says when the SHARED budget ran out before it was reached. Every count
#: on such a limb stays None — the read did not happen, so there is nothing to report
#: as zero.
_STARVED_NOTE = (
    "NOT ATTEMPTED. The shared read budget for this response was exhausted before this "
    "limb was reached, so nothing here was measured — these are absent readings, not "
    "zeros."
)


def _was_cut_short(result: ResilienceAssuranceResponse) -> bool:
    """Did one of OUR limits truncate this read, as opposed to the account refusing it?

    Drives `should_cache`. The asymmetry is the point:

      * a denial or a not-enabled is a STABLE fact about the account — cache it, since
        re-asking every request buys nothing
      * a deadline, a count cap or a half-finished N+1 walk is a fact about OUR
        contention — never cache it, or a cold-start timeout gets pinned for the whole
        TTL, which is exactly what happened on the first request after a container
        recreate (`lenses_available: null`, held for 15 minutes).
    """
    return bool(
        result.limbs_unmeasured
        or result.resilience_hub.truncated
        or result.aws_artifact.truncated
        or result.well_architected.review_walk_complete is False
        or result.web_acl.rule_inspection_complete is False
    )


class GovernResilienceAssuranceService:
    """Reads the five resilience/assurance services, independently and bounded."""

    def __init__(self, region: Optional[str] = None) -> None:
        # Governed region, NOT the control-plane region. The tiers fail SILENTLY when
        # swapped — every call still succeeds, it just describes the wrong estate.
        self.region = region or region_config.get_governed_regions()[0]
        self._clients: dict[tuple[str, str], object] = {}

    def _client(self, service: str, region: Optional[str] = None):
        target = region or self.region
        key = (service, target)
        existing = self._clients.get(key)
        if existing is not None:
            return existing
        built = aws_clients.client(
            service,
            target,
            config=boto_config(read_timeout=_READ_TIMEOUT),
        )
        self._clients[key] = built
        return built

    # ------------------------------------------------------------------
    # Entry point
    # ------------------------------------------------------------------

    def get_resilience_assurance(self) -> ResilienceAssuranceResponse:
        """Cached five-limb read. Caches only a live result, per the house rule.

        DELIBERATELY `def`, not `async def`, and the route handler is too. boto3 is
        synchronous, so an `async def` handler running this fan-out blocks the single
        event loop for its whole duration — measured in this codebase as a 52.7s POST
        that pushed a concurrent `/ping` to a timeout. FastAPI runs a `def` handler on
        a threadpool, so the loop keeps answering.
        """
        # `should_cache` requires a COMPLETE read, not merely a live one. The house rule
        # is `lambda r: r.live`, and on its own it is too weak here: the first request
        # after a container recreate had the Well-Architected limb cut short by the
        # clock, and `live` was True, so a degraded answer with `lenses_available: null`
        # was PINNED FOR THE FULL 15-MINUTE TTL.
        #
        # The distinction that matters is WHOSE fault the gap is. A denial or a
        # not-enabled is a stable fact about the account and caches happily — retrying
        # it every request buys nothing. A deadline or a cap is a fact about OUR
        # contention, is transient, and must not be stored.
        result, cached_at = get_or_load(
            f"resilience-assurance:{self.region}", _TTL, self._load,
            should_cache=lambda r: r.live and not _was_cut_short(r),
        )
        if result.live and (time.time() - cached_at) >= 2:
            # model_copy, never in-place mutation — ttl_cache returns the object it
            # still holds, so appending to `note` would grow the cached note per hit.
            return result.model_copy(
                update={"note": f"{result.note} Cached {int(time.time() - cached_at)}s ago."}
            )
        return result

    def _load(self) -> ResilienceAssuranceResponse:
        # ONE budget for all five limbs. A limb reached after the clock runs out is
        # reported UNMEASURED with every count at None — never as a measured zero.
        budget = ReadBudget(max_items=_MAX_TOTAL_READS, deadline_seconds=_TOTAL_DEADLINE_S)
        wa = self._well_architected(budget)
        rh = self._resilience_hub(budget)
        fis = self._fault_injection(budget)
        waf = self._web_acl(budget)
        art = self._artifact(budget)
        return self._envelope(wa, rh, fis, waf, art, budget)

    # ------------------------------------------------------------------
    # Limb 1 — Well-Architected Tool
    # ------------------------------------------------------------------

    def _well_architected(self, budget: ReadBudget) -> WellArchitectedAssurance:
        if budget.exhausted:
            return WellArchitectedAssurance(status=READ_UNMEASURED, note=_STARVED_NOTE)
        try:
            c = self._client("wellarchitected")
            summaries, workload_walk_complete = self._wa_workloads(c, budget)
            if summaries is None:
                # The budget stopped the very first page. Nothing was read, so nothing
                # is reported — every count stays None rather than collapsing to 0.
                return WellArchitectedAssurance(status=READ_UNMEASURED, note=_STARVED_NOTE)
            workloads = len(summaries)
            lenses, custom, genai, agentic = self._wa_lenses(c, budget)
        except Exception as exc:  # noqa: BLE001
            status, note = classify_read_error(exc)
            return WellArchitectedAssurance(status=status, note=note)

        # Reviews. With 0 workloads this is EXACT and zero without another call:
        # ListLensReviews requires a WorkloadId, so no review can exist without a
        # workload. Verified live — a synthetic WorkloadId returns
        # ResourceNotFoundException, confirming there is no account-scoped review list.
        #
        # The workload SUMMARIES are reused rather than re-listed. An earlier draft had
        # the review walk call ListWorkloads again, which is a second identical
        # round-trip for a list already in hand.
        if workloads == 0:
            reviewed: Optional[int] = 0
            complete: Optional[bool] = True
        else:
            reviewed, complete = self._wa_reviews(summaries, budget)
            complete = complete and workload_walk_complete

        note_parts = [f"{workloads} workload(s) in the Well-Architected Tool."]
        if workloads == 0:
            note_parts.append(
                "Zero workloads means zero lens reviews are POSSIBLE, so there is no "
                "AWS-attested Well-Architected review of anything in this account."
            )
        if agentic is False:
            note_parts.append(
                "The official lens catalog contains NO agentic-AI lens under any name"
                + (" (a Generative AI Lens is available and unapplied)." if genai else ".")
            )
        disclosure = budget.disclosure()
        if disclosure:
            note_parts.append(disclosure)

        return WellArchitectedAssurance(
            status=READ_MEASURED,
            workloads=workloads,
            lenses_available=lenses,
            custom_lenses=custom,
            genai_lens_available=genai,
            agentic_lens_available=agentic,
            reviewed_workloads=reviewed,
            review_walk_complete=complete,
            note=" ".join(note_parts),
        )

    def _wa_workloads(self, c, budget: ReadBudget) -> tuple[Optional[list[dict]], bool]:
        """Workload summaries, and whether the paginated walk finished.

        Returns the summaries rather than a count so the review walk can reuse them.

        RETURNS None, NOT [], WHEN THE BUDGET STOPS THE FIRST PAGE. An earlier draft
        returned the empty accumulator in that case, so an exhausted budget produced
        `len([]) == 0` and the limb published `workloads: 0` under status `measured` —
        a fabricated measured zero, which is the single failure mode this whole module
        exists to prevent. None forces the caller to report the limb UNMEASURED.

        `complete` is False when the page cap or the deadline stopped a LATER page,
        which makes the count a floor rather than a fiction.
        """
        summaries: list[dict] = []
        token = None
        pages = 0
        complete = True
        while True:
            if not budget.take():
                # Nothing read at all -> unmeasured. Something read -> a floor.
                return (None, False) if pages == 0 else (summaries, False)
            kwargs = {"MaxResults": 50}
            if token:
                kwargs["NextToken"] = token
            resp = c.list_workloads(**kwargs)
            summaries.extend(resp.get("WorkloadSummaries", []))
            token = resp.get("NextToken")
            pages += 1
            if not token:
                break
            if pages >= _MAX_LENS_PAGES:
                complete = False
                break
        return summaries, complete

    def _wa_lenses(self, c, budget: ReadBudget) -> tuple[Optional[int], Optional[int],
                                                         Optional[bool], Optional[bool]]:
        """(available, custom, genai present, agentic present).

        `LensAlias` is populated for only a handful of official lenses on this
        account — 4 of 16 — so the Generative AI Lens is identified by its ARN
        (`arn:aws:wellarchitected::aws:lens/genai`) with a name fallback. Matching on
        alias alone would have reported it absent while it sat in the catalog.
        """
        if not budget.take():
            return None, None, None, None
        summaries: list[dict] = []
        token = None
        pages = 0
        while True:
            kwargs = {"MaxResults": 50}
            if token:
                kwargs["NextToken"] = token
            resp = c.list_lenses(**kwargs)
            summaries.extend(resp.get("LensSummaries", []))
            token = resp.get("NextToken")
            pages += 1
            if not token or pages >= _MAX_LENS_PAGES or not budget.take():
                break

        custom = sum(1 for s in summaries if s.get("LensType") != "AWS_OFFICIAL")
        genai = any(
            (s.get("LensArn") or "").endswith(":lens/genai")
            or "generative ai" in (s.get("LensName") or "").lower()
            for s in summaries
        )
        agentic = any("agentic" in (s.get("LensName") or "").lower() for s in summaries)
        return len(summaries), custom, genai, agentic

    def _wa_reviews(
        self, summaries: list[dict], budget: ReadBudget
    ) -> tuple[Optional[int], bool]:
        """Workloads carrying at least one lens review — a FLOOR if the walk is cut.

        ListLensReviews is one call PER WORKLOAD, so this is an N+1 and is bounded by
        both `_MAX_WORKLOAD_REVIEWS` and the shared deadline — the same pair, for the
        same reason, as the per-policy attachment walk in `_load_scp_policies`.

        Not reached on this account (0 workloads), so it is written to degrade rather
        than to be trusted: a per-workload failure is SKIPPED and flips `complete`, it
        is never counted as unreviewed. 0 reviews is a finding; unknown is not.
        """
        reviewed = 0
        complete = True
        c = self._client("wellarchitected")
        for seen, w in enumerate(summaries):
            if seen >= _MAX_WORKLOAD_REVIEWS or not budget.take():
                return reviewed, False
            wid = w.get("WorkloadId")
            if not wid:
                continue
            try:
                r = c.list_lens_reviews(WorkloadId=wid, MaxResults=50)
                if r.get("LensReviewSummaries"):
                    reviewed += 1
            except Exception as exc:  # noqa: BLE001
                complete = False
                logger.info(
                    "wellarchitected:ListLensReviews skipped: %s",
                    classify_read_error(exc)[1],
                )
        return reviewed, complete

    # ------------------------------------------------------------------
    # Limb 2 — Resilience Hub (the RTO/RPO limb)
    # ------------------------------------------------------------------

    def _resilience_hub(self, budget: ReadBudget) -> ResilienceHubAssurance:
        if budget.exhausted:
            return ResilienceHubAssurance(status=READ_UNMEASURED, note=_STARVED_NOTE)
        try:
            c = self._client("resiliencehub")
            apps = len(c.list_apps(maxResults=50).get("appSummaries", []))
            assessments = len(
                c.list_app_assessments(maxResults=50).get("assessmentSummaries", [])
            )
            policies_raw: list[dict] = []
            token = None
            pages = 0
            page_capped = False
            while budget.take():
                kwargs = {"maxResults": 50}
                if token:
                    kwargs["nextToken"] = token
                resp = c.list_resiliency_policies(**kwargs)
                policies_raw.extend(resp.get("resiliencyPolicies", []))
                token = resp.get("nextToken")
                pages += 1
                if not token:
                    break
                if len(policies_raw) >= _MAX_POLICIES:
                    page_capped = True
                    break
        except Exception as exc:  # noqa: BLE001
            status, note = classify_read_error(exc)
            return ResilienceHubAssurance(status=status, note=note)

        targets: list[ResiliencyTarget] = []
        with_rto = 0
        region_rtos: list[int] = []
        for p in policies_raw:
            name = p.get("policyName") or "(unnamed)"
            # The policy ARN carries the account id. Masked to its resource tail before
            # it can reach a VIEWER-visible field.
            ref = mask_account_id(mask_arn(p.get("policyArn")))
            policy_had_rto = False
            for disruption, pair in sorted((p.get("policy") or {}).items()):
                rto = pair.get("rtoInSecs")
                rpo = pair.get("rpoInSecs")
                targets.append(ResiliencyTarget(
                    policy_name=name, policy_ref=ref, disruption=disruption,
                    rto_seconds=rto, rpo_seconds=rpo,
                ))
                if rto is not None:
                    policy_had_rto = True
                    if disruption == "Region":
                        region_rtos.append(rto)
            if policy_had_rto:
                with_rto += 1

        # THE FINDING, and the reason apps/assessments/policies are three fields and
        # not one: a policy declares a target, an app binds it, an assessment tests it.
        attached = (apps > 0) if policies_raw else None
        note_parts = [
            f"{apps} application(s), {assessments} assessment(s), {len(policies_raw)} "
            f"resiliency policy(ies)."
        ]
        if policies_raw and apps == 0:
            note_parts.append(
                "Recovery targets are DECLARED and attached to NOTHING: no application "
                "is onboarded, so these RTO/RPO values bind no workload."
            )
        if assessments == 0 and policies_raw:
            note_parts.append(
                "No assessment has ever run, so no RTO/RPO here has been evaluated "
                "against a real architecture — these are targets, not measurements."
            )
        disclosure = budget.disclosure()
        if disclosure:
            note_parts.append(disclosure)

        return ResilienceHubAssurance(
            status=READ_MEASURED,
            apps=apps,
            assessments=assessments,
            policies=len(policies_raw),
            targets=targets,
            policies_with_rto=with_rto,
            strictest_region_rto_seconds=min(region_rtos) if region_rtos else None,
            policy_attached_to_apps=attached,
            truncated=budget.exhausted or page_capped,
            note=" ".join(note_parts),
        )

    # ------------------------------------------------------------------
    # Limb 3 — Fault Injection Simulator
    # ------------------------------------------------------------------

    def _fault_injection(self, budget: ReadBudget) -> FaultInjectionAssurance:
        if budget.exhausted or not budget.take():
            return FaultInjectionAssurance(status=READ_UNMEASURED, note=_STARVED_NOTE)
        try:
            c = self._client("fis")
            templates = len(
                c.list_experiment_templates(maxResults=50).get("experimentTemplates", [])
            )
            experiments = len(c.list_experiments(maxResults=50).get("experiments", []))
        except Exception as exc:  # noqa: BLE001
            status, note = classify_read_error(exc)
            return FaultInjectionAssurance(status=status, note=note)

        note = f"{templates} experiment template(s), {experiments} experiment run(s)."
        if templates and not experiments:
            # The capability-versus-exercise case, stated rather than averaged away.
            note += (
                " Templates exist but NONE has ever been run: fault injection is "
                "planned, not exercised, so there is no drill evidence."
            )
        elif not templates:
            note += (
                " Nothing has ever been planned, so HKMA R.4.1's 'stressed conditions' "
                "limb has no AWS-side evidence at all."
            )
        return FaultInjectionAssurance(
            status=READ_MEASURED, experiment_templates=templates,
            experiments_run=experiments, note=note,
        )

    # ------------------------------------------------------------------
    # Limb 4 — WAFv2
    # ------------------------------------------------------------------

    def _web_acl(self, budget: ReadBudget) -> WebAclAssurance:
        if budget.exhausted:
            return WebAclAssurance(status=READ_UNMEASURED, note=_STARVED_NOTE,
                                   cloudfront_region=_CLOUDFRONT_REGION)
        acls: list[tuple[str, dict]] = []   # (scope, summary)
        inspected = 0                      # per-limb cap on the GetWebACL N+1
        inspection_capped = False          # did _MAX_WEB_ACL_INSPECTIONS bite?
        try:
            regional = self._list_web_acls("REGIONAL", self.region)
            acls += [("REGIONAL", a) for a in regional]
        except Exception as exc:  # noqa: BLE001
            status, note = classify_read_error(exc)
            return WebAclAssurance(status=status, note=note,
                                   cloudfront_region=_CLOUDFRONT_REGION)

        # CLOUDFRONT is a SEPARATE namespace and resolvable ONLY in us-east-1. A
        # failure here must not blank the REGIONAL reading that already succeeded, so
        # it degrades to None for the CloudFront count alone.
        cloudfront: Optional[int] = None
        cf_note = None
        try:
            cf = self._list_web_acls("CLOUDFRONT", _CLOUDFRONT_REGION)
            cloudfront = len(cf)
            acls += [("CLOUDFRONT", a) for a in cf]
        except Exception as exc:  # noqa: BLE001
            _, cf_note = classify_read_error(exc)
            cf_note = f"CLOUDFRONT-scope read failed and is UNMEASURED (not zero): {cf_note}"

        with_rules = 0
        rules = 0
        default_allow = 0
        inspect_complete = True
        for scope, a in acls:
            # Two independent limits: the shared wall-clock/total-read budget, and
            # _MAX_WEB_ACL_INSPECTIONS, which bounds this limb's own N+1 so one
            # account with hundreds of web ACLs cannot consume the whole response's
            # budget and starve the limbs after it.
            if inspected >= _MAX_WEB_ACL_INSPECTIONS:
                inspect_complete = False
                inspection_capped = True
                break
            if not budget.take():
                inspect_complete = False
                break
            inspected += 1
            try:
                detail = self._client("wafv2", self._scope_region(scope)).get_web_acl(
                    Name=a["Name"], Scope=scope, Id=a["Id"]
                ).get("WebACL", {})
            except Exception as exc:  # noqa: BLE001
                # Skipped, not counted as rule-less. "0 rules" is a finding; unknown is not.
                inspect_complete = False
                logger.info("wafv2:GetWebACL skipped: %s", classify_read_error(exc)[1])
                continue
            n = len(detail.get("Rules") or [])
            rules += n
            if n:
                with_rules += 1
            if "Allow" in (detail.get("DefaultAction") or {}):
                default_allow += 1

        note_parts = [
            f"{len(regional)} REGIONAL web ACL(s) in {self.region}; "
            + (f"{cloudfront} CLOUDFRONT web ACL(s) in {_CLOUDFRONT_REGION}."
               if cloudfront is not None else "CLOUDFRONT scope unmeasured.")
        ]
        if cf_note:
            note_parts.append(cf_note)
        if acls:
            note_parts.append(
                f"{with_rules} of {len(acls)} carry at least one rule ({rules} rules "
                f"total); {default_allow} default to Allow."
            )
        if inspection_capped:
            # The limb's OWN cap, disclosed here because the shared budget's
            # `disclosure()` on the envelope cannot see it. A cap that bites silently
            # turns `with_rules` and `rule_groups` from floors into apparent totals.
            note_parts.append(
                f"Stopped at the {_MAX_WEB_ACL_INSPECTIONS}-web-ACL inspection cap, so "
                f"the rule counts cover only the first {inspected} of {len(acls)} web "
                f"ACL(s) and are floors."
            )
        else:
            note_parts.append(
                "No web ACL in either scope, so the WAF half of the QoS/DDoS control "
                "has nothing to evidence."
            )
        # Association is NOT measurable for a CLOUDFRONT-scope ACL:
        # ListResourcesForWebACL covers REGIONAL resources only and returned 0 for the
        # live CloudFront ACL. Reporting that 0 as "attached to nothing" would be a
        # fabricated finding, so association is declared unmeasurable instead.
        association_measurable = bool(regional) and not any(s == "CLOUDFRONT" for s, _ in acls)
        if any(s == "CLOUDFRONT" for s, _ in acls):
            note_parts.append(
                "ASSOCIATION is not established: ListResourcesForWebACL enumerates "
                "REGIONAL resources only, so it cannot confirm or deny that a "
                "CLOUDFRONT-scope ACL is attached to a distribution."
            )
        disclosure = budget.disclosure()
        if disclosure:
            note_parts.append(disclosure)

        return WebAclAssurance(
            status=READ_MEASURED,
            regional_web_acls=len(regional),
            cloudfront_web_acls=cloudfront,
            cloudfront_region=_CLOUDFRONT_REGION,
            web_acls_with_rules=with_rules if acls else 0,
            rule_groups=rules if acls else 0,
            default_allow_web_acls=default_allow if acls else 0,
            rule_inspection_complete=inspect_complete,
            association_measurable=association_measurable,
            note=" ".join(note_parts),
        )

    def _scope_region(self, scope: str) -> str:
        return _CLOUDFRONT_REGION if scope == "CLOUDFRONT" else self.region

    def _list_web_acls(self, scope: str, region: str) -> list[dict]:
        """All web ACLs at one scope.

        `NextMarker` IS NOT A TRUNCATION SIGNAL HERE. Measured live: a CLOUDFRONT
        scope holding exactly one web ACL returns that ACL AND a NextMarker, and
        following the marker returns an empty page. So the loop follows the marker
        until a page is empty rather than treating its presence as "more exist" —
        the WAFv2 twin of the SCP walk's `resume_token` lesson, in the opposite
        direction.
        """
        c = self._client("wafv2", region)
        out: list[dict] = []
        marker = None
        for _ in range(_MAX_WEB_ACL_INSPECTIONS):
            kwargs = {"Scope": scope, "Limit": 100}
            if marker:
                kwargs["NextMarker"] = marker
            resp = c.list_web_acls(**kwargs)
            page = resp.get("WebACLs") or []
            out.extend(page)
            marker = resp.get("NextMarker")
            if not marker or not page:
                break
        return out

    # ------------------------------------------------------------------
    # Limb 5 — AWS Artifact
    # ------------------------------------------------------------------

    def _artifact(self, budget: ReadBudget) -> ArtifactAssurance:
        if budget.exhausted:
            return ArtifactAssurance(status=READ_UNMEASURED, note=_STARVED_NOTE)
        reports: list[dict] = []
        pages = 0
        page_capped = False
        try:
            c = self._client("artifact")
            token = None
            while budget.take():
                kwargs = {"maxResults": 50}
                if token:
                    kwargs["nextToken"] = token
                resp = c.list_reports(**kwargs)
                reports.extend(resp.get("reports", []))
                token = resp.get("nextToken")
                pages += 1
                if not token:
                    break
                if pages >= _MAX_ARTIFACT_PAGES:
                    page_capped = True
                    break
        except Exception as exc:  # noqa: BLE001
            status, note = classify_read_error(exc)
            return ArtifactAssurance(status=status, note=note)

        by_category = Counter(r.get("category") or "(uncategorised)" for r in reports)
        by_series = Counter(r.get("series") or "(unseriesed)" for r in reports)
        explicit = sum(1 for r in reports if r.get("acceptanceType") == "EXPLICIT")

        note_parts = [
            f"{len(reports)} AWS compliance report(s) available to this account "
            f"across {len(by_category)} categories.",
            f"{explicit} require EXPLICIT agreement acceptance before download.",
            "LISTING is a plain read; CAPTURE is not — GetReport requires a termToken "
            "from GetTermForReport, so no unattended collector can fetch a report and "
            "this surface enumerates evidence rather than storing it.",
        ]
        disclosure = budget.disclosure()
        if disclosure:
            note_parts.append(disclosure)

        return ArtifactAssurance(
            status=READ_MEASURED,
            reports=len(reports),
            by_category=dict(by_category.most_common()),
            by_series=dict(by_series.most_common(12)),
            explicit_acceptance_reports=explicit,
            download_requires_terms_acceptance=True,
            truncated=budget.exhausted or page_capped,
            note=" ".join(note_parts),
        )

    # ------------------------------------------------------------------
    # Envelope
    # ------------------------------------------------------------------

    def _envelope(self, wa, rh, fis, waf, art, budget: ReadBudget) -> ResilienceAssuranceResponse:
        limbs = (wa, rh, fis, waf, art)
        tally = {s: 0 for s in (
            READ_MEASURED, READ_DENIED, READ_NOT_ENABLED, READ_FAILED, READ_UNMEASURED
        )}
        for limb in limbs:
            tally[limb.status] = tally.get(limb.status, 0) + 1
        measured = tally[READ_MEASURED]

        note = census_note(
            "resilience limbs", measured, len(limbs),
            tally[READ_DENIED], tally[READ_NOT_ENABLED], tally[READ_FAILED],
            tally[READ_UNMEASURED],
        )
        # The shared budget's disclosure belongs on the ENVELOPE, because a budget that
        # bit in limb two is why limb five is unmeasured. A cap or deadline that bites
        # and is not disclosed turns a floor into a total.
        disclosure = budget.disclosure()
        if disclosure:
            note = f"{note} {disclosure}"

        return ResilienceAssuranceResponse(
            well_architected=wa, resilience_hub=rh, fault_injection=fis,
            web_acl=waf, aws_artifact=art,
            limbs_total=len(limbs),
            limbs_measured=measured,
            limbs_denied=tally[READ_DENIED],
            limbs_not_enabled=tally[READ_NOT_ENABLED],
            limbs_failed=tally[READ_FAILED],
            limbs_unmeasured=tally[READ_UNMEASURED],
            live=measured > 0,
            source=SOURCE,
            note=note,
            establishes=_establishes(wa, rh, fis, waf, art),
            does_not_establish=_does_not_establish(wa, rh, fis, waf, art),
            region=self.region,
        )


# --------------------------------------------------------------------------
# What the numbers support, and what they do not
# --------------------------------------------------------------------------
#
# Written as explicit paired strings for the same reason `continuity_evidence` in
# govern_models_service.py is: the gap between "a capability exists" and "it has
# been exercised" is exactly where an attestable label gets over-claimed, and a
# reader given only counts will close that gap in the generous direction.


def _establishes(wa, rh, fis, waf, art) -> list[str]:
    out: list[str] = []
    if wa.status == READ_MEASURED:
        # EVERY Optional is guarded before it reaches prose. An unguarded one produced
        # the sentence "None lens(es) are available to apply" on the first container
        # request, when the lens walk was cut short — a null rendered as a word, which
        # reads like a measurement and is the opposite of one.
        out.append(
            f"The AWS Well-Architected Tool holds {wa.workloads} workload(s) and "
            f"{wa.reviewed_workloads if wa.reviewed_workloads is not None else 'an unmeasured number of'} "
            f"reviewed workload(s), measured against the tool's own API rather than "
            f"inferred."
            + (f" {wa.lenses_available} lens(es) are available to apply."
               if wa.lenses_available is not None
               else " The lens catalog was NOT read, so the number of available lenses "
                    "is unknown rather than zero.")
        )
        if wa.workloads == 0:
            out.append(
                "No AWS-attested Well-Architected review exists in this account. Any "
                "maturity level AVA publishes for an Agentic AI Lens is AVA's own "
                "scoring of published guidance, NOT an AWS review — and with zero "
                "workloads no lens review is even possible."
            )
        if wa.agentic_lens_available is False:
            out.append(
                "The Well-Architected lens catalog contains no agentic-AI lens under any "
                "name"
                + (", though a Generative AI Lens is available and unapplied"
                   if wa.genai_lens_available else "")
                + ", so the lens AVA scores has no counterpart in the tool."
            )
    if rh.status == READ_MEASURED:
        if rh.targets:
            out.append(
                f"{len(rh.targets)} declared RTO/RPO pair(s) across {rh.policies} "
                f"Resilience Hub policy(ies) — the first recovery objectives in this "
                f"product read from an AWS API rather than asserted. Strictest declared "
                f"Region RTO: "
                + (f"{rh.strictest_region_rto_seconds}s."
                   if rh.strictest_region_rto_seconds is not None else "none declared.")
            )
        if rh.policies and rh.apps == 0:
            out.append(
                f"Those targets govern NOTHING: {rh.policies} policy(ies) exist and "
                f"{rh.apps} applications are onboarded, so no workload is bound to them."
            )
        if rh.assessments == 0:
            out.append(
                "Resilience Hub has run 0 assessments, so no architecture in this "
                "account has been evaluated against any recovery objective."
            )
    if fis.status == READ_MEASURED:
        out.append(
            f"Fault Injection Simulator holds {fis.experiment_templates} template(s) and "
            f"has run {fis.experiments_run} experiment(s) — measured, so HKMA R.4.1's "
            f"'stressed conditions' limb now has a number instead of silence."
        )
    if waf.status == READ_MEASURED:
        out.append(
            f"WAFv2 is readable: {waf.regional_web_acls} REGIONAL web ACL(s) and "
            + (f"{waf.cloudfront_web_acls} CLOUDFRONT web ACL(s)"
               if waf.cloudfront_web_acls is not None else "an unmeasured CLOUDFRONT scope")
            + f", of which {waf.web_acls_with_rules} carry rules ({waf.rule_groups} rules "
              f"total). This is the half of the QoS/DDoS control AVA could not previously "
              f"answer at all."
        )
    if art.status == READ_MEASURED:
        top = ", ".join(f"{k} {v}" for k, v in list(art.by_series.items())[:5])
        out.append(
            f"AWS Artifact publishes {art.reports} compliance report(s) to this account "
            f"({top}), which is a measured third-party evidence catalog for HKMA R.5.2 "
            f"rather than a hardcoded list."
        )
    return out


def _does_not_establish(wa, rh, fis, waf, art) -> list[str]:
    # Unconditional entries first: nothing measurable in these five APIs can ever
    # establish any of them, so they are not gated on a limb succeeding.
    out = [
        "NOT a passed review. A Well-Architected workload EXISTING is not a completed "
        "or passed review, and a lens being available is not a lens having been applied. "
        "`reviewed_workloads` counts workloads with a review on record, not their score.",
        "NOT a tested recovery. A Resilience Hub policy publishes a TARGET RTO/RPO. It "
        "is a commitment on paper; only an assessment evaluates it against an "
        "architecture, and only a real event or a drill demonstrates it.",
        "NOT a drill result. A FIS experiment TEMPLATE is a plan. Only "
        "`experiments_run` is evidence that anything was ever injected, and even that "
        "is not evidence it passed — this read does not fetch experiment outcomes.",
        "NOT protection in front of an agent. A web ACL existing, and even a web ACL "
        "carrying rules, says nothing about whether it is associated with the resource "
        "serving a given agent. See `association_measurable`.",
        "NOT AVA's own compliance. AWS Artifact reports evidence AWS's controls under "
        "the shared-responsibility model. They are the vendor's attestations, not this "
        "account's, and counting them is third-party due diligence rather than "
        "first-party compliance.",
        "NOT evidence in hand. Artifact reports are ENUMERATED here, not captured — "
        "GetReport requires a terms acceptance, so nothing has been downloaded or "
        "retained.",
    ]
    if waf.status == READ_MEASURED and not waf.association_measurable:
        out.append(
            "NOT an unattached web ACL. ListResourcesForWebACL covers REGIONAL "
            "resources only, so the 0 it returns for a CLOUDFRONT-scope ACL is "
            "UNMEASURED association, never proof of non-association."
        )
    if waf.status == READ_MEASURED and (waf.default_allow_web_acls or 0) > 0:
        out.append(
            f"NOT a default-deny posture. {waf.default_allow_web_acls} inspected web "
            f"ACL(s) default to Allow, so traffic matching no rule passes. That is the "
            f"normal WAF design, but it is filtering rather than gating."
        )
    if rh.status == READ_MEASURED and rh.truncated:
        out.append(
            "NOT a complete policy set — the Resilience Hub walk hit its cap, so every "
            "RTO/RPO count above is a floor."
        )
    unmeasured = [
        name for name, limb in zip(_LIMB_KEYS, (wa, rh, fis, waf, art))
        if limb.status != READ_MEASURED
    ]
    if unmeasured:
        out.append(
            "NOT a complete assurance picture: "
            + ", ".join(unmeasured)
            + " did not answer, and an unmeasured limb is not a limb with nothing in it."
        )
    return out
