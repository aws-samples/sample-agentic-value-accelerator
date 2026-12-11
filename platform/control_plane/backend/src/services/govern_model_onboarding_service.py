"""The model onboarding spine service: joins four independent reads into one row per model.

    DISCOVER   list_foundation_models + list_inference_profiles  -> the candidate pool
    EVALUATE   GovernEvalsService.get_leaderboard                -> real S3-parsed scores
    GATE       core.model_onboarding.evaluate_gate               -> policy verdict
    APPROVE    GovernSagemakerService model registry             -> recorded decision
    OPERATE    GovernInvocationsService per_model                -> actually invoked

NOTHING HERE RE-IMPLEMENTS A READ THAT ALREADY EXISTS. Each stage delegates to the
service that owns it, so this module is a join and a verdict, not a fifth way to talk to
Bedrock. That matters because the module it serves already had four disjoint model
populations; a fifth read would have made six.

WHICH "IN USE" PREDICATE, AND WHY IT IS NOT THE OBVIOUS ONE. Two predicates exist in this
repo and they disagree:

  * `govern_models_service._invoked_model_dimensions()` reads CloudWatch `list_metrics`,
    which only surfaces recently-active series. Measured 2026-11-02: 5 models.
  * The `/aws/bedrock/model-invocations` log group (120-day retention) read through
    `GovernInvocationsService`: 9-10 models over 30 days.

The four models the first one misses are exactly those whose last invocation is more than
14 days old (clean separation: oldest metric-visible 5 days, newest metric-invisible 24
days). That truncation produces a FALSE ALL-CLEAR -- feeding the log-group ids into the
repo's own `join_usage_to_lifecycle` flips `at_risk_in_use` from 0 to a real LEGACY model
in production. So this service reads the LOG GROUP and publishes `invocation_source` so a
reader knows which predicate decided.

EVERY READ DEGRADES INDEPENDENTLY AND A FAILED READ IS NEVER A NEGATIVE FINDING. If the
invocation read dies, every `in_use` is None and the funnel's inversions are None -- not
zero. See the docstring of models/govern_model_onboarding.py for why that is the single
most important property in this feature.
"""

from __future__ import annotations

import logging
import time
from typing import Dict, List, Optional, Tuple

from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.model_id import canonical_model_id
from core.model_onboarding import (
    VERDICT_NOT_EVALUATED,
    GateThresholds,
    blocking_reason,
    evaluate_gate,
    furthest_stage,
    summarise,
    summarise_decommissioned,
)
from core.ttl_cache import get_or_load, invalidate_prefix
from models.govern_model_onboarding import (
    ModelOnboardingResponse,
    ModelOnboardingRow,
    OnboardingFunnel,
    OnboardingThresholds,
)

logger = logging.getLogger(__name__)

#: 10 min. Long enough that the underlying leaderboard's own 15-min cache does the heavy
#: work -- a cold spine is ~33s, and it pays for the catalog, the evaluation leaderboard
#: and 30 days of the invocation log group.
#:
#: IT IS NOT A FRESHNESS GUARANTEE, AND IT USED TO BE DESCRIBED AS ONE. This constant's
#: own comment said "short enough that a newly finished evaluation or a fresh approval
#: shows up in a demo", which was false of an approval by up to the full 600 seconds.
#: Measured 2026-11-12: a real approval for amazon.nova-micro-v1:0 landed (HTTP 201 then
#: 200, the request reading back `status: approved`) and this endpoint went on serving
#: `approved=False`, `in_use_unapproved=9` and the model still inside the deny set, which
#: read as a FAILED WRITE. Recreating the container -- i.e. clearing this cache -- returned
#: `approved=True` and `in_use_unapproved=8` from the same code.
#:
#: The fix is NOT a shorter TTL. A decision write invalidates the key
#: (`invalidate_onboarding_cache`) and every response carries `cached_age_seconds`, so a
#: cheap read stays cheap and a stale one says how stale it is. Shortening this instead
#: would make every page load pay 33s to fix a defect that only appears after a write.
_ONBOARDING_TTL = 600

#: EVERY onboarding cache key starts with this, and the invalidator below drops exactly
#: this prefix. Key and prefix come from ONE constant on purpose: the key embeds the region
#: AND all three gate thresholds (`model-onboarding:us-east-1:0.95:0.1:50`), none of which
#: a writer of an approval, a retirement or a threshold knows. A writer therefore cannot
#: name the key, and `invalidate()` matches EXACTLY -- passing the bare stem there is the
#: silent-no-op trap `core/ttl_cache.py` documents. Hard-coding the prefix in a second
#: place would let a key-format change leave the invalidation matching nothing, with no
#: symptom other than the stale read returning.
_ONBOARDING_CACHE_PREFIX = "model-onboarding:"

#: 30 days, matching the window the invocation findings were measured over.
_INVOCATION_WINDOW_HOURS = 720


def invalidate_onboarding_cache() -> int:
    """Drop every cached onboarding response. Returns how many keys went.

    CALL THIS AFTER ANY WRITE THAT CHANGES WHAT THE SPINE READS, and call it AFTER the
    write has landed, never before: a pre-write invalidation makes the next read expensive
    and still leaves it wrong if the write then failed.

    The writes that qualify, each verified against the reader rather than assumed:

      * an approval-queue decision on a `resource_kind="model"` row (approve / deny /
        cancel, single or batch). `scan_model_decisions` reads `status == "approved"`, so
        this is the write behind the measured defect.
      * a recorded RETIREMENT. It adds a tombstone, which is a member of the spine's
        population union -- so it changes `rows`, `funnel.decommissioned` and
        `funnel.total` at once.
      * a gate-threshold change, which is a DIFFERENT CASE and is explained at its own call
        site: the key already carries the thresholds, so that write orphans entries rather
        than making them lie.

    One write that does NOT qualify, stated so nobody adds it back as an obvious omission:
    a MODEL CHANGE LOG entry. `decision_type="model_change"` is rejected by both of the
    spine's decision parsers -- `is_queue_row` excludes it and the tombstone parser tests
    the discriminator POSITIVELY -- so a change row cannot move any published field.

    Returning the count is what lets a test assert the drop happened rather than assert
    that the call exists; a source assertion here would be satisfied by this docstring.
    """
    dropped = invalidate_prefix(_ONBOARDING_CACHE_PREFIX)
    if dropped:
        logger.info(
            "Model onboarding spine cache invalidated: %d key(s) dropped", dropped
        )
    return dropped


def stamp_cache_age(
    result: ModelOnboardingResponse, cached_at: float
) -> ModelOnboardingResponse:
    """Publish how old this answer is, in a machine field AND in the note.

    THE AGE IS THE ONLY GATE. `live` is deliberately not one: an unmeasured answer served
    from cache is indistinguishable from a fresh failure without an age, and the
    `live`-gated version of this helper elsewhere in the repo produced exactly that defect
    (tests/test_govern_cache_note_and_guardduty_probe.py). It is moot for this service
    today -- `should_cache=lambda r: r.live` means a non-live response is never stored, so
    its age is always 0 -- which is precisely why the guard must not be written: it would
    be dormant until somebody relaxed `should_cache` and then wrong.

    `cached_age_seconds` is set ALWAYS, including 0 on a fresh load, because a consumer
    needs a number it can render; `null` is reserved for "nobody stamped this", which is
    unknown rather than now.

    The NOTE stamp keeps the repo's `age >= 2` threshold, so absence of a stamp still
    reads as "fresh". The two disagree on purpose: the sentence a human reads should not
    gain "Cached 1s ago" on every warm page load.

    model_copy, NEVER mutation. `get_or_load` hands back the object the cache still holds
    (see the immutability contract in core/ttl_cache.py), so appending to `result.note`
    would stamp the cached entry once PER HIT and grow it without bound across the TTL --
    "Cached 3s ago · Cached 61s ago · Cached 119s ago". A copy leaves the entry at its
    original note and a null age, which is also what makes a repeat-hit test meaningful.
    """
    age = max(0, int(time.time() - cached_at))
    note = result.note
    if age >= 2:
        stamp = f"Cached {age}s ago"
        note = f"{note} · {stamp}" if note else stamp
    return result.model_copy(update={"cached_age_seconds": age, "note": note})


class GovernModelOnboardingService:
    def __init__(self, region: str = "us-east-1", thresholds: Optional[GateThresholds] = None):
        self.region = region
        self.thresholds = thresholds or GateThresholds()
        self._bedrock = None
        #: Invocations whose log record carried no modelId. Disclosed rather than turned
        #: into a row called "unknown". Set by _fetch_usage.
        self._unattributed_invocations = 0

    def _bedrock_client(self):
        if self._bedrock is None:
            self._bedrock = aws_clients.client("bedrock", self.region)
        return self._bedrock

    # ------------------------------------------------------------------
    # Public, cached
    # ------------------------------------------------------------------

    def get_onboarding(self) -> ModelOnboardingResponse:
        """The spine, cached for `_ONBOARDING_TTL`, STAMPED WITH ITS OWN AGE.

        The thresholds are in the key because they re-judge every row: a stored policy
        change must not be answered out of an entry computed against the previous bar.
        The region is in the key because the four reads are region-scoped.

        `cached_at` is NOT discarded. It used to be (`result, _cached_at = ...`), which is
        the whole reason an operator could read a pre-write answer and have no way to tell.
        """
        th = self.thresholds
        key = (
            f"{_ONBOARDING_CACHE_PREFIX}{self.region}:{th.quality_floor}:"
            f"{th.safety_ceiling}:{th.min_records}"
        )
        result, cached_at = get_or_load(
            key, _ONBOARDING_TTL, self._fetch_onboarding,
            should_cache=lambda r: r.live,
        )
        return stamp_cache_age(result, cached_at)

    # ------------------------------------------------------------------
    # DISCOVER
    # ------------------------------------------------------------------

    def _fetch_catalog(self) -> Tuple[Dict[str, dict], bool]:
        """{canonical_id: {name, provider, lifecycle, eol}}, measured flag.

        `list_foundation_models` is not paginated (verified: 124 models arrive in one
        response with no nextToken), but the lifecycle block is read defensively because
        a missing `modelLifecycle` must become None, not "ACTIVE".
        """
        out: Dict[str, dict] = {}
        try:
            resp = self._bedrock_client().list_foundation_models()
        except (ClientError, BotoCoreError) as e:
            logger.warning("Onboarding: catalog read failed in %s: %s", self.region, type(e).__name__)
            return out, False

        for s in resp.get("modelSummaries", []) or []:
            raw = s.get("modelId") or ""
            cid = canonical_model_id(raw)
            if not cid:
                continue
            lc = s.get("modelLifecycle") or {}
            # `.get("status") or None` so an empty string never reads as a status.
            #
            # CORRECTED 2026-11-03. This read `legacyTime` into a field named `eol_date`,
            # and the two are DIFFERENT dates that AWS publishes separately:
            #
            #   legacyTime     when AWS marked the model LEGACY (already past for all 8)
            #   endOfLifeTime  when it stops serving (the date a countdown must use)
            #
            # Measured: claude-sonnet-4-5 has legacyTime 2026-10-08 and endOfLifeTime
            # 2027-04-08. Publishing the first as `eol_date` made every LEGACY model's
            # end-of-life appear to be in the PAST -- a countdown read 26 days OVERDUE
            # where the truth is 155 days REMAINING. Wrong, and wrong in the alarming
            # direction, on the one field a retirement decision rests on.
            #
            # Both dates now travel under their own names. `/govern/models/continuity`
            # already got this right (`legacy_at` vs `end_of_life_at`); this endpoint
            # disagreed with it about the same model.
            #
            # Times arrive as datetimes, not strings -- botocore parses them.
            eol = lc.get("endOfLifeTime")
            legacy_at = lc.get("legacyTime")
            out.setdefault(cid, {
                "name": s.get("modelName") or cid,
                "provider": s.get("providerName") or None,
                "lifecycle": lc.get("status") or None,
                "eol": eol.isoformat() if hasattr(eol, "isoformat") else (str(eol) if eol else None),
                "legacy_at": (
                    legacy_at.isoformat() if hasattr(legacy_at, "isoformat")
                    else (str(legacy_at) if legacy_at else None)
                ),
            })
        return out, True

    def _fetch_profile_only(self, catalog: Dict[str, dict]) -> Tuple[Dict[str, dict], bool]:
        """Models reachable only through an inference profile.

        `typeEquals` is REQUIRED on this call. Omitting it is a known trap in this repo:
        without it the APPLICATION profiles are invisible. Both types are walked so a
        candidate pool cannot silently exclude either.
        """
        out: Dict[str, dict] = {}
        measured = False
        client = self._bedrock_client()
        for kind in ("SYSTEM_DEFINED", "APPLICATION"):
            token = None
            while True:
                kwargs = {"typeEquals": kind, "maxResults": 100}
                if token:
                    kwargs["nextToken"] = token
                try:
                    resp = client.list_inference_profiles(**kwargs)
                except (ClientError, BotoCoreError) as e:
                    logger.warning(
                        "Onboarding: %s inference-profile read failed: %s", kind, type(e).__name__
                    )
                    break
                measured = True
                for p in resp.get("inferenceProfileSummaries", []) or []:
                    for m in p.get("models", []) or []:
                        cid = canonical_model_id(m.get("modelArn") or "")
                        if cid and cid not in catalog:
                            out.setdefault(cid, {
                                "name": cid,
                                "provider": None,
                                "lifecycle": None,
                                "eol": None,
                            })
                token = resp.get("nextToken")
                if not token:
                    break
        return out, measured

    # ------------------------------------------------------------------
    # EVALUATE
    # ------------------------------------------------------------------

    def _fetch_evidence(self) -> Tuple[Dict[str, dict], bool, int, int]:
        """{canonical_id: best-evidence dict}, measured flag, unscored jobs, completed jobs.

        Delegates wholly to the leaderboard, which already owns the hard part: per-metric
        -set grouping, the lower-is-better split, and null-means-unmeasured.

        BEST-EVIDENCE SELECTION. A model can carry several jobs (claude-3-7-sonnet has 4
        on this account). The job chosen is the one with the MOST SCORED RECORDS, not the
        highest score -- picking the best score would let a 50-record run clear a model
        that a 596-record run failed, which is grading your own homework. Ties break on
        the larger metric set, then on job name for determinism.

        ── `evaluated` IS A FLOOR, AND THIS IS WHERE THAT STARTS ──────────────────────────
        ADDED 2026-11-03 after driving the UI and watching the number MOVE DOWN.

        The leaderboard time-boxes its per-job S3 output reads. A job whose output is not
        read before that deadline comes back `scored=False` with the reason "the
        leaderboard deadline elapsed before this job was read. Its scores are UNKNOWN, not
        zero" -- which is the correct framing and the leaderboard publishes it in its own
        `note`, along with `total_completed` / `scored` / `unscored`.

        This method filters on `e.scored` (below) and USED TO return only `(out, True)`,
        discarding how many jobs went unread. So the spine published `evaluated` as a
        measured count when it was really "models whose evaluation output we managed to
        read this time". Measured across four consecutive cold loads on 2026-11-03:
        `scored` was 31, then 26, out of a stable 34 completed jobs, and the spine's
        `evaluated` moved 25 -> 22 with every flag still reading `True`. A count that
        DECREASES is the giveaway: an evaluation does not un-complete.

        Both numbers now travel out so the response can say `evaluated` is a floor and the
        surface can label it. The deadline itself is not the bug -- it bounds a 33s cold
        endpoint -- and it is NOT raised here, because an unbounded fan-out would trade a
        disclosed floor for an undisclosed timeout.
        """
        out: Dict[str, dict] = {}
        try:
            from services.govern_evals_service import GovernEvalsService
            lb = GovernEvalsService(region=self.region).get_leaderboard()
        except Exception as e:  # noqa: BLE001 - a broken evidence read must degrade, not 500
            logger.warning("Onboarding: leaderboard read failed: %s", type(e).__name__)
            return out, False, 0, 0

        if not lb.live:
            return out, False, 0, 0

        # `or 0` is safe on these two ONLY because they are counts of jobs the leaderboard
        # itself enumerated, not measurements of anything: the read either happened (and
        # both are ints) or we returned above on `not lb.live`.
        unscored = int(lb.unscored or 0)
        completed_total = int(lb.total_completed or 0)

        for e in lb.entries:
            if not e.scored:
                continue
            cand = {
                "job_name": e.job_name,
                "quality_mean": e.quality_mean,
                "safety_mean": e.safety_mean,
                "records_scored": e.records_scored,
                "metric_set_size": len(e.metrics),
                "scale_exceeds_unit": e.scale_exceeds_unit,
            }
            for raw in (e.models or []):
                cid = canonical_model_id(raw)
                if not cid:
                    continue
                prev = out.get(cid)
                if prev is None:
                    out[cid] = {**cand, "job_count": 1}
                    continue
                prev["job_count"] += 1
                better = (
                    (cand["records_scored"] or 0, cand["metric_set_size"] or 0, cand["job_name"])
                    > (prev["records_scored"] or 0, prev["metric_set_size"] or 0, prev["job_name"])
                )
                if better:
                    out[cid] = {**cand, "job_count": prev["job_count"]}
        return out, True, unscored, completed_total

    # ------------------------------------------------------------------
    # OPERATE
    # ------------------------------------------------------------------

    def _fetch_usage(self) -> Tuple[Dict[str, int], bool, bool, Optional[str]]:
        """{canonical_id: invocations}, measured, truncated, source.

        Reads the LOG GROUP, not CloudWatch metrics -- see the module docstring.
        """
        try:
            from services.govern_invocations_service import GovernInvocationsService
            agg = GovernInvocationsService(region=self.region).get_invocation_aggregates(
                hours=_INVOCATION_WINDOW_HOURS
            )
        except Exception as e:  # noqa: BLE001
            logger.warning("Onboarding: invocation read failed: %s", type(e).__name__)
            return {}, False, False, None

        if not agg.live:
            return {}, False, False, getattr(agg, "source", None)

        counts: Dict[str, int] = {}
        unattributed = 0
        for row in (agg.per_model or []):
            raw = row.model_id or ""
            # The invocations service substitutes the literal "unknown" for a log record
            # that carried no modelId at all (govern_invocations_service.py:958). Measured
            # live: 1 such invocation. It must NOT become a row called "unknown" in a
            # model inventory -- that reads as a model nobody can identify rather than as
            # a log record missing a field. Counted and disclosed instead.
            # ── SUCCESSES, NOT ATTEMPTS ────────────────────────────────────────────────
            #
            # `row.invocations` counts EVERY log record including failed calls -- Bedrock
            # writes a record for an errored invocation. Measured 2026-11-13 on this
            # account, that made FIVE models read as `in_use: true` from failed probe
            # calls alone:
            #
            #     anthropic.claude-opus-5                  1 call,  1 ValidationException
            #     writer.palmyra-x4-v1:0                   1 call,  1 ValidationException
            #     ai21.jamba-1-5-mini-v1:0                 1 call,  1 ResourceNotFoundException
            #     anthropic.claude-opus-4-1-20250805-v1:0  2 calls, 2 ValidationException
            #
            # `in_use` is derived from this count (`(invocations or 0) > 0`) and feeds
            # `in_use_unapproved` -- a published governance finding -- and the model-deny
            # plan's `models_in_use_denied`, which the Enforce surface renders as
            # "applying this would stop live traffic on them". **A model that cannot be
            # successfully invoked was reading as production traffic**, and the Enforce tab
            # was warning an operator about traffic that had never succeeded.
            #
            # `succeeded_invocations` is the honest input for a USAGE verdict. The errored
            # attempts are not discarded -- the invocations service publishes them per
            # model, and an attempt to call an unapproved model is itself a shadow-AI
            # signal worth a separate surface. It is just not "in use".
            n = int(getattr(row, "succeeded_invocations", None) or 0)
            if not raw or raw == "unknown":
                unattributed += n
                continue
            cid = canonical_model_id(raw)
            if not cid or cid == "unknown":
                unattributed += n
                continue
            counts[cid] = counts.get(cid, 0) + n
        self._unattributed_invocations = unattributed
        return counts, True, bool(getattr(agg, "models_truncated", False)), agg.source

    # ------------------------------------------------------------------
    # APPROVE
    # ------------------------------------------------------------------

    def _fetch_decisions(self):
        """Every recorded DECISION about a model: approvals AND retirements, ONE scan.

        NOT the SageMaker Model Registry, and the reason is worth recording because it was
        my first design and it was wrong. A SageMaker model package carries
        `model_package_name` / `model_package_group_name` and NO Bedrock model id
        (models/govern_sagemaker.py:68-79). There is no field linking a package to a
        foundation model, so keying Bedrock approvals off that registry would be a
        fabricated join -- it would only ever "work" when somebody happened to name a
        package after a model. The registry stays a real, separate surface for custom
        SageMaker models; it is not the system of record for a Bedrock model decision.

        The system of record is the approval store (api/routes/approval_requests.py),
        keyed `resource_kind="model"` + `resource_id=<canonical model id>`, and since
        2026-11-03 it holds BOTH kinds of model decision behind a `decision_type`
        discriminator. The read lives in
        `services.govern_model_decommission_service.scan_model_decisions` so that the
        writer of a retirement and this reader of it can never disagree about the
        discriminator, the region resolution, or the page bound. See that module's
        docstring for why one table rather than two.

        AN UNPROVISIONED STORE IS UNKNOWN, NOT UNAPPROVED AND NOT UNRETIRED.
        `APPROVAL_REQUESTS_TABLE_NAME` defaults to "" (core/config.py), in which case this
        returns measured=False and every row's `approved` AND `decommissioned` becomes
        None. Returning False instead would publish "nothing is approved" as a measured
        finding when in truth nothing can be recorded at all -- and would make
        `in_use_unapproved` a confident number derived from an absent table.

        ONE READ, SO ONE FLAG. `approvals_measured` and `decommissions_measured` on the
        response are the SAME fact today and the response says so. Two flags are published
        because two different surfaces ask the two different questions, not because there
        are two reads.
        """
        from services.govern_model_decommission_service import (
            GovernModelDecommissionService,
        )

        return GovernModelDecommissionService(region=self.region).scan_model_decisions()

    # ------------------------------------------------------------------
    # The join
    # ------------------------------------------------------------------

    def _fetch_onboarding(self) -> ModelOnboardingResponse:
        th = self.thresholds
        catalog, catalog_measured = self._fetch_catalog()
        profile_only, _profiles_measured = self._fetch_profile_only(catalog)
        evidence, evals_measured, evals_unscored, evals_completed = self._fetch_evidence()
        usage, usage_measured, usage_truncated, usage_source = self._fetch_usage()
        decisions = self._fetch_decisions()
        approvals = decisions.approvals
        approvals_measured = decisions.measured
        approval_source = decisions.store
        tombstones = decisions.decommissions

        # The population is the union of every id anything knows about. A model that
        # holds real eval history but has no catalog row is still a row here -- dropping
        # it would hide 4 retired-but-evaluated models, and dropping an invoked-but-
        # uncatalogued id would hide exactly the usage this feature exists to surface.
        #
        # `tombstones` IS THE FIX FOR THE DEFECT THIS FEATURE WAS BUILT FOR, and it is the
        # only member of this union that is not a statement about what currently EXISTS.
        # The other four sets are all point-in-time: catalog membership, profile
        # reachability, eval history and invocation traffic. A model that leaves all four
        # used to VANISH from the population rather than change state -- the row count was
        # measured moving 131 -> 133 -> 134 -> 132 across consecutive cold loads on
        # 2026-11-03 -- so "what did we retire, when, by whom and why" was unanswerable
        # from a lifecycle module. A recorded retirement now keeps its row forever,
        # whatever AWS does with the model afterwards.
        ids = set(catalog) | set(profile_only) | set(evidence) | set(usage) | set(tombstones)

        rows: List[ModelOnboardingRow] = []
        for cid in sorted(ids):
            meta = catalog.get(cid) or profile_only.get(cid) or {}
            ev = evidence.get(cid)
            gate = evaluate_gate(
                quality_mean=(ev or {}).get("quality_mean"),
                safety_mean=(ev or {}).get("safety_mean"),
                records_scored=(ev or {}).get("records_scored"),
                scored=ev is not None,
                scale_exceeds_unit=bool((ev or {}).get("scale_exceeds_unit")),
                thresholds=th,
            )

            # None, not False, when the read failed. The whole feature rests on this.
            approved = approvals.get(cid, False) if approvals_measured else None
            invocations = usage.get(cid) if usage_measured else None
            in_use = (invocations or 0) > 0 if usage_measured else None

            # Same tri-state as `approved`, read from the same scan. None means the
            # decision store did not answer -- it does NOT mean "not retired", and on a
            # retirement register that distinction is the whole point: a False here would
            # let an unreadable store publish "we have retired nothing".
            tomb = tombstones.get(cid)
            decommissioned = (tomb is not None) if approvals_measured else None

            rows.append(ModelOnboardingRow(
                model_id=cid,
                # Live catalog name first, then the label recorded WITH the retirement,
                # then the bare id. The order matters for the case this feature exists
                # for: a retired model that has since left the catalog has no live name,
                # and `resource_label` is the only human-readable name anything still
                # holds for it. Falling straight through to `cid` would render the one row
                # whose history we deliberately kept as a raw model id.
                display_name=meta.get("name") or (tomb.display_name if tomb else None) or cid,
                provider=meta.get("provider"),
                in_catalog=cid in catalog,
                profile_only=cid in profile_only,
                evaluated_but_delisted=(
                    cid not in catalog and cid not in profile_only and ev is not None
                ),
                lifecycle=meta.get("lifecycle"),
                eol_date=meta.get("eol"),
                legacy_at=meta.get("legacy_at"),
                evaluated=ev is not None,
                eval_job_count=(ev or {}).get("job_count", 0),
                best_job_name=(ev or {}).get("job_name"),
                quality_mean=(ev or {}).get("quality_mean"),
                safety_mean=(ev or {}).get("safety_mean"),
                records_scored=(ev or {}).get("records_scored"),
                metric_set_size=(ev or {}).get("metric_set_size"),
                scale_exceeds_unit=bool((ev or {}).get("scale_exceeds_unit")),
                gate_verdict=gate.verdict,
                gate_reasons=gate.reasons,
                approved=approved,
                approval_source=approval_source if approvals_measured else None,
                in_use=in_use,
                invocations=invocations,
                decommissioned=decommissioned,
                decommissioned_at=(tomb.decided_at if tomb else None),
                decommission_reason=(tomb.reason if tomb else None),
                decommission_actor=(tomb.actor if tomb else None),
                successor_model_id=(tomb.successor_model_id if tomb else None),
                decommission_decision_id=(tomb.decision_id if tomb else None),
                stage=furthest_stage(
                    gate=gate, approved=approved is True, in_use=in_use is True,
                    decommissioned=decommissioned is True,
                ),
                blocking_reason=blocking_reason(
                    gate=gate, approved=approved is True, in_use=in_use is True,
                    decommissioned=decommissioned is True,
                ),
            ))

        # ── THE DENOMINATOR DECISION, MADE EXPLICITLY ─────────────────────────────────
        #
        # Decommissioned models are OUT of `funnel.total` and out of every rung, gate and
        # inversion count. `rows` still carries them; the funnel describes only the LIVE
        # candidate pool.
        #
        # WHY OUT. "134 models" is read as "134 models we could use". A retirement is a
        # decision to stop using one, so counting it in the candidate pool would mean the
        # act of retiring a model GREW the number of models the estate appears to have --
        # an inversion so unintuitive that no reader would catch it. It would also move
        # `gate_pass`, `not_evaluated` and both inversions, so a single new retirement
        # record would silently change six published numbers that are about something
        # else, and `not_evaluated` would start counting models we deliberately never
        # evaluated because we removed them.
        #
        # WHAT MAKES IT CHECKABLE RATHER THAN A CLAIM. `population_rows` is published
        # beside `total`, and `population_rows == total + decommissioned` holds whenever
        # the decision store answered. A reader who does `rows.length` and gets a
        # different number from `total` can reconcile the two without reading this comment.
        live_rows = [r for r in rows if r.decommissioned is not True]
        tomb_rows = [r for r in rows if r.decommissioned is True]

        totals = summarise(
            live_rows, in_use_measured=usage_measured, approvals_measured=approvals_measured
        )
        dec_totals = summarise_decommissioned(
            tomb_rows,
            decommissions_measured=approvals_measured,
            in_use_measured=usage_measured,
        )
        funnel = OnboardingFunnel(
            total=totals.total, by_stage=totals.by_stage,
            gate_pass=totals.gate_pass, gate_fail=totals.gate_fail,
            gate_undecidable=totals.gate_undecidable, not_evaluated=totals.not_evaluated,
            in_use_unevaluated=totals.in_use_unevaluated,
            in_use_failing=totals.in_use_failing,
            in_use_unapproved=totals.in_use_unapproved,
            evaluated_unused=totals.evaluated_unused,
            decommissioned=dec_totals.recorded,
            decommissioned_in_use=dec_totals.still_in_use,
            decommissioned_with_successor=dec_totals.successor_named,
            population_rows=len(rows),
        )

        notes: List[str] = []
        if not catalog_measured:
            notes.append(
                "the foundation-model catalog could not be read, so the candidate pool is "
                "a FLOOR built only from evaluated and invoked models"
            )
        if not evals_measured:
            notes.append(
                "the evaluation leaderboard could not be read, so every model reads "
                "not-evaluated for want of a READ rather than for want of an evaluation"
            )
        elif evals_unscored:
            # The PARTIAL arm, which has nothing to do with `evals_measured`. The
            # leaderboard answered, and separately could not read the S3 output of
            # `evals_unscored` completed jobs before its own deadline. Those models are
            # indistinguishable here from models with no evaluation at all, so `evaluated`
            # and every verdict count derived from it are FLOORS. Observed moving 25 -> 22
            # across two cold loads while all four measured flags stayed True; a count
            # that goes DOWN is the tell, because an evaluation does not un-complete.
            notes.append(
                f"{evals_unscored} of {evals_completed} completed evaluation job(s) could "
                "not be scored before the leaderboard's read deadline, so the evaluated "
                "count and every gate verdict derived from it are FLOORS -- those models "
                "read not-evaluated for want of a READ, and their metrics are UNKNOWN "
                "rather than zero. Re-read to score more of them"
            )
        if not usage_measured:
            notes.append(
                "the invocation read did not answer, so production use is UNKNOWN for "
                "every model and the ungoverned-use counts are null rather than zero"
            )
        elif usage_truncated:
            notes.append(
                "the per-model invocation grouping hit its row cap, so a model marked "
                "not-in-use may simply have fallen off the list"
            )
        if usage_measured and self._unattributed_invocations:
            notes.append(
                f"{self._unattributed_invocations} invocation(s) carried no modelId in the "
                "log and are attributed to no model, so per-model usage is a FLOOR"
            )
        if not approvals_measured:
            notes.append(
                "the decision read did not answer, so approval state AND retirement state "
                "are both UNKNOWN -- null, not negative"
            )
        elif not approvals:
            notes.append(
                "the approval store answered and holds no model approvals, so zero "
                "approvals is a MEASURED finding, not a failed read"
            )
        if approval_source == "decision-store-not-configured":
            notes.append(
                "APPROVAL_REQUESTS_TABLE_NAME is unset, so no approval or retirement "
                "decision can be RECORDED yet; both are unknown rather than negative"
            )
        if decisions.truncated:
            notes.append(
                "the bounded scan of the decision store hit its page budget, so the "
                "approval and retirement counts are FLOORS"
            )
        # The denominator reconciliation, published rather than left to a comment: the
        # funnel counts the LIVE pool and `rows` carries the tombstones too.
        if approvals_measured and dec_totals.recorded:
            notes.append(
                f"{dec_totals.recorded} model(s) carry a recorded RETIREMENT decision of "
                f"ours and are EXCLUDED from funnel.total ({totals.total}); "
                f"population_rows ({len(rows)}) = total + decommissioned. A retirement is "
                "ours and is independent of AWS end-of-life, which is read live from "
                "modelLifecycle"
            )
        if dec_totals.still_in_use:
            notes.append(
                f"{dec_totals.still_in_use} of {dec_totals.recorded} retired model(s) are "
                "STILL BEING INVOKED, so those retirement decisions have not been enforced"
            )
        notes.append(f"gate thresholds are POLICY, not measurement: {th.describe()}")

        live = catalog_measured or evals_measured
        return ModelOnboardingResponse(
            rows=rows, funnel=funnel,
            thresholds=OnboardingThresholds(
                quality_floor=th.quality_floor, safety_ceiling=th.safety_ceiling,
                min_records=th.min_records, provenance=th.provenance, describe=th.describe(),
            ),
            catalog_measured=catalog_measured,
            evals_measured=evals_measured,
            evals_unscored=evals_unscored,
            evals_completed_total=evals_completed,
            invocations_measured=usage_measured,
            approvals_measured=approvals_measured,
            decommissions_measured=approvals_measured,
            decision_store=approval_source,
            decisions_truncated=decisions.truncated,
            invocations_truncated=usage_truncated,
            invocation_window_hours=_INVOCATION_WINDOW_HOURS if usage_measured else None,
            invocation_source=usage_source,
            live=live,
            source="bedrock-catalog + bedrock-eval-s3 + cloudwatch-logs + sagemaker-registry",
            note="; ".join(notes) if notes else None,
        )
