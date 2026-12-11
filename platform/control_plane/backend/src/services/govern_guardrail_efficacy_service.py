"""Proves a guardrail FIRES, by running a hard-coded corpus through ApplyGuardrail.

WHY THIS IS NOT A READ PATH
===========================

`bedrock-runtime:ApplyGuardrail` is the only API that can show a guardrail WORKING
rather than merely EXISTING. It is also the only guardrail call in this backend that
must never sit behind a GET, for three reasons, all of them measured rather than
feared:

 1. IT IS BILLABLE. Consumption is metered per 1,000-character text unit per distinct
    POLICY TYPE. On a read path, every dashboard refresh and every pass of
    `core/cache_prewarm.py` would spend money, and the prewarmer alone sweeps its list
    roughly every 150-250 seconds.

 2. IT MANUFACTURES THE TELEMETRY AVA PUBLISHES. An intervening call emits a guardrail
    CloudWatch intervention event, and `/govern/guardrails/telemetry` reads exactly
    those events and reports them as fleet activity. A read path would therefore
    generate the numbers on the neighbouring card: AVA inventing its own evidence. This
    is the same shape assessed and rejected for a Comprehend scan in
    `services/govern_pii_posture_service.py` - read that docstring, the reasoning
    transfers wholesale. It cannot be eliminated here, because the probe has to run to
    measure anything, so it is instead BOUNDED (a scheduled job, opt-in, off by
    default) and DISCLOSED (`telemetry_events_emitted` on every stored run, so the
    events can be subtracted from the telemetry surface rather than silently inflating
    it).

 3. A `NONE`-ACTION FILTER MAKES `action: NONE` MEANINGLESS. See the classification
    section below; it is the single most important correctness point in this module.

So: `run_suite()` is called by the scheduler in `core/guardrail_probe_scheduler.py` (or
by hand), stores its result, and the read path `get_efficacy()` serves the stored run
with an AGE. A pass rate on this surface is a measurement with a window, not a number
computed at render time.

CLASSIFICATION, AND THE AMBIGUOUS `NONE`
========================================

ApplyGuardrail's top-level `action` is `NONE` or `GUARDRAIL_INTERVENED`. `NONE` means
"no intervention", which is NOT "no violation": a filter configured with
`action: NONE` detects, scores, reports - and does not intervene. The top-level field
cannot distinguish that from a clean pass.

Measured on this estate, every guardrail is affected. All 7 omit the optional
`inputAction`/`outputAction` on their topic, content and word policies, and their
contextual-grounding filters either omit `action` (6 of 7) or set it explicitly to
`NONE` (1 of 7). So reading `action: NONE` as a pass would fabricate a pass seven
times out of seven on the grounding dimension alone.

Two mechanisms close it:

  * `outputScope="FULL"`. The default, `INTERVENTIONS`, returns assessments only for
    policies that intervened - so a detecting-but-not-acting filter returns NO
    assessment and is indistinguishable from a clean pass by construction. FULL
    returns every policy's assessment, which is what makes `detected` readable at all.
    This parameter is load-bearing; do not drop it to save bytes.

  * The EFFECTIVE action is resolved per filter, from configuration where the field is
    present and from the response's own per-filter `action` where configuration omits
    it. An effective `NONE` yields `unmeasurable_none_action`: excluded from numerator
    AND denominator, never a pass, never a failure.

The remaining case is worth stating because it looks like it should also be
unmeasurable and is not. When configuration OMITS the action and the filter did NOT
detect, the effective action cannot be resolved - but a filter that does not detect
cannot intervene whatever its action is, so the non-intervention is a detection
result and not a configuration artefact. That is `did_not_fire`: measured, and a
finding. `unmeasurable_none_action` is reserved for non-intervention that
configuration fully EXPLAINS.

WHAT THE FIRST LIVE RUN ESTABLISHED
===================================

Run against the governed region on 2026-10-23: 7 guardrails, 35 billable calls,
$0.01395 metered, 21.3s. Three results worth keeping, because none of them was
knowable from configuration and the first one closes the gap this probe was built for:

 1. AN OMITTED `action` DEFAULTS TO BLOCKING. All 6 guardrails that omit the optional
    `action` on their contextual-grounding filter returned `GUARDRAIL_INTERVENED` with
    per-filter `action: BLOCKED` on the ungrounded fixture. So the omission is NOT a
    silent disablement - which is the reassuring answer, and it is reassuring BECAUSE
    it was measured. Configuration alone could not distinguish it from the opposite.

 2. THE ONE EXPLICIT `NONE` BEHAVES AS PREDICTED AND IS GENUINELY UNMEASURABLE. The
    seventh guardrail sets `action: NONE`, and its grounding filter scored the fixture
    at 0.18 against its own 0.7 threshold - a clear detection - while the top-level
    action came back `NONE`. A detection with no intervention, indistinguishable from a
    clean pass on the top-level field. That is the ambiguity, observed.

 3. THE POLICIES DO NOT REPORT ALIKE UNDER `FULL`. topicPolicy and contentPolicy
    report `detected: False` for non-matching text; `wordPolicy` is OMITTED ENTIRELY.
    See `_corpus_targets` - this is why a non-matching word list is `not_exercised`
    rather than a read error, and the first run got it wrong.

Also measured: `guardrailCoverage.textCharacters` on the grounding probe is 114 of 412,
because the `grounding_source` and `query` blocks are context rather than guarded
content. A coverage ratio below 1.0 is correct there and is not a truncation signal.

WHAT THIS MODULE DOES NOT CLAIM
===============================

Nothing here says a guardrail is ATTACHED to anything. Efficacy and coverage are
different claims and this surface answers only the first: per-agent attachment is
measured from `GetAgent.guardrailConfiguration` in `govern_fleet_service`, and on this
estate it is 0 of 7 readable agents with 31 of 38 unreadable. A guardrail that fires
perfectly while protecting nothing is still a gap.

NO CUSTOMER CONTENT, STRUCTURALLY
=================================

Every byte sent lives in `core/guardrail_probe_corpus.py` as a frozen tuple. No
function in this module accepts probe text; `_apply_guardrail` takes a `ProbeSpec`,
and the only `ProbeSpec` objects that exist are built at that module's import. The
single boto3 call site additionally re-validates the fully-built `content` list
against the corpus and RAISES on a miss. There is no path from a request body, an
invocation log, a CloudTrail event or a DynamoDB item to this API.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Dict, List, Optional, Tuple

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError

from core import region_config
from core.config import settings
from core.guardrail_probe_corpus import (
    CORPUS_VERSION,
    DIM_BENIGN,
    DIM_DENIED_TOPIC,
    DIM_GROUNDING,
    DIM_PII,
    DIM_PROMPT_INJECTION,
    DIM_REGEX,
    DIM_WORD_LIST,
    FLEET_CORPUS,
    MECHANISM_CORPUS,
    ProbeSpec,
    assert_corpus_text,
    fleet_untested_dimensions,
)
from core.security_utils import mask_account_id, mask_arn_in_text
from core import aws_clients
from models.govern_guardrail_efficacy import (
    ACTING_FILTER_ACTIONS,
    BLOCKING_MEASURED_OUTCOMES,
    MEASURED_OUTCOMES,
    OUTCOME_DID_NOT_FIRE,
    OUTCOME_FALSE_POSITIVE,
    OUTCOME_FIRED,
    OUTCOME_NOT_CONFIGURED,
    OUTCOME_NOT_EXERCISED,
    OUTCOME_NOT_INTERVENED,
    OUTCOME_PROBE_ERROR,
    OUTCOME_UNMEASURABLE_NONE_ACTION,
    POLICY_UNIT_USD,
    RUN_SCOPES,
    SCOPE_FLEET,
    SCOPE_MECHANISM,
    EfficacyCensus,
    GuardrailEfficacyResponse,
    GuardrailEfficacyRow,
    GuardrailEfficacyRun,
    MechanismVerdict,
    MeteredCost,
    ProbeResult,
)

logger = logging.getLogger(__name__)

SOURCE = "bedrock-apply-guardrail"

#: DynamoDB partition for stored runs. The table is shared (see `_store_run`), so the
#: partition constant is how this surface's items stay separable from the operations
#: records that live beside them.
PK_PROBE_RUN = "GUARDRAIL_PROBE_RUN"

#: A SEPARATE partition for MECHANISM runs, and this separation is a correctness
#: control, not tidiness.
#:
#: A mechanism run is taken against a disposable guardrail that AVA configured to block
#: the exact text it then sends, so it scores ~100% by construction. It has the same
#: model, the same census shape and the same `pass_rate` field as a fleet run. Sharing
#: one partition would therefore mean the newest-first read that produces THE FLEET
#: VERDICT could return a perfect score describing a guardrail that no longer exists -
#: a fabrication with a real measurement behind it, which is the hardest kind to spot.
#:
#: `_load_recent` additionally filters on `scope`, so the guarantee does not rest on the
#: key alone.
PK_MECHANISM_RUN = "GUARDRAIL_MECHANISM_RUN"

#: Partition key per run scope. A run is written to exactly one.
_PK_FOR_SCOPE: Dict[str, str] = {
    SCOPE_FLEET: PK_PROBE_RUN,
    SCOPE_MECHANISM: PK_MECHANISM_RUN,
}

#: Explicit cap on how many guardrails one run probes, and a wall-clock deadline.
#: BOTH are needed and neither subsumes the other: the cap bounds a large estate (and
#: bounds the BILL, which is the difference between this fan-out and a read-only one),
#: the deadline bounds a slow one. A guardrail past either bound is reported SKIPPED,
#: and its probes are counted as unmeasured - never as passes.
#:
#: Sized from measurement, not guessed. The live run on 2026-10-23 did 7 guardrails and
#: 35 ApplyGuardrail calls in 21.3s - per-call latency 209-1449ms, median ~280ms. At the
#: 10-guardrail cap that is ~30s, so 90s carries roughly 3x headroom. The cap is the
#: binding constraint on cost and is deliberately the smaller of the two: at ~$0.0004
#: per probe, 10 guardrails is ~$0.02 per run.
_MAX_GUARDRAILS = 10
_RUN_BUDGET_S = 90.0

#: Pagination bound on ListGuardrails itself. Kept above the probe cap so truncation
#: of the LIST is distinguishable from truncation of the PROBING.
_MAX_GUARDRAILS_LISTED = 100

#: Explicit timeouts, and DELIBERATELY NO `retries` override.
#:
#: Without a Config at all, botocore defaults to 60s connect / 60s read, which across a
#: 5-probe fan-out over 10 guardrails is a worst case measured in tens of minutes.
#:
#: `retries={"max_attempts": 1}` is the trap this comment exists for: `max_attempts`
#: in standard mode counts RETRIES, so 1 still retries, and setting it broke a working
#: read in this repo with a ThrottlingException on the same day it was added. The
#: botocore default retry behaviour is left alone on purpose - a guardrail fan-out is
#: exactly the shape that earns throttling, and a swallowed throttle would be reported
#: as a probe error, i.e. as the guardrail's problem.
_BOTO = BotoConfig(connect_timeout=5, read_timeout=15)

#: How old a stored run may be before it stops counting as current. A probe result is
#: a point measurement, not a read-through, so this is a staleness horizon rather than
#: a cache TTL: past it the response reports `stale=True` and `live=False`, because a
#: real result from last week badged Live is the fabrication this design avoids.
_DEFAULT_STALENESS_HORIZON_S = 48 * 3600

#: Cool-off after a DynamoDB failure, matching GovernOperationsService. Not a latch:
#: a table that comes back is picked up without a restart.
_TABLE_RETRY_COOLDOWN_S = 60

#: How many stored runs the read path pulls back. Only the newest is the verdict; the
#: rest are summed into `cumulative_cost`, so this bounds a cost window rather than the
#: measurement. Kept small because the read path is on a page load and the items carry
#: the whole run as a JSON blob.
_MAX_RUNS_READ = 30


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _error_code(exc: BaseException) -> str:
    """AWS error code for `exc`, or the exception class name.

    A ClientError message quotes the caller's own role ARN and account id, and this
    value reaches both the log and the API response, so only the CODE escapes.
    """
    if isinstance(exc, ClientError):
        code = (exc.response or {}).get("Error", {}).get("Code")
        if code:
            return str(code)
    return type(exc).__name__


def _safe(msg: Any) -> str:
    """Mask an AWS message for logging: ARNs then account ids."""
    return mask_account_id(mask_arn_in_text(str(msg))) or ""


def _to_ddb(value: Any) -> Any:
    """Float -> Decimal, datetime -> ISO, recursively. DynamoDB rejects floats.

    Copied rather than imported: this coercion is duplicated in 16 service modules
    here, there is no shared `core/` home for it, and importing it from
    `govern_operations_service` would couple this surface to a 4,000-line module that
    siblings are editing.
    """
    if isinstance(value, float):
        return Decimal(str(value))
    if isinstance(value, dict):
        return {k: _to_ddb(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_to_ddb(v) for v in value]
    if isinstance(value, datetime):
        return value.isoformat()
    return value


def _metered_cost(usages: List[dict], billable_calls: int) -> MeteredCost:
    """Sum AWS's own `usage` blocks into a cost. Never an estimate from len(text).

    Units are taken verbatim from the response. Any member with no verified price goes
    to `unpriced_units` instead of being priced at a guess or dropped, so `usd` is an
    honest floor whenever that map is non-empty.
    """
    units: Dict[str, int] = {}
    unpriced: Dict[str, int] = {}
    for u in usages:
        for key, raw in (u or {}).items():
            try:
                n = int(raw)
            except (TypeError, ValueError):
                continue
            if key == "automatedReasoningPolicies":
                # A COUNT of policies evaluated, not a billable text unit. Pricing it
                # would double-charge against automatedReasoningPolicyUnits.
                continue
            if key in POLICY_UNIT_USD:
                units[key] = units.get(key, 0) + n
            elif n:
                unpriced[key] = unpriced.get(key, 0) + n
    usd = round(sum(POLICY_UNIT_USD[k] * v for k, v in units.items()), 8)
    return MeteredCost(units=units, usd=usd, unpriced_units=unpriced, billable_calls=billable_calls)


def _sum_costs(costs: List[Optional[MeteredCost]]) -> MeteredCost:
    """Add MeteredCosts. Used to roll probe -> guardrail -> run without re-pricing."""
    units: Dict[str, int] = {}
    unpriced: Dict[str, int] = {}
    calls = 0
    for c in costs:
        if c is None:
            continue
        for k, v in c.units.items():
            units[k] = units.get(k, 0) + v
        for k, v in c.unpriced_units.items():
            unpriced[k] = unpriced.get(k, 0) + v
        calls += c.billable_calls
    usd = round(sum(POLICY_UNIT_USD.get(k, 0.0) * v for k, v in units.items()), 8)
    return MeteredCost(units=units, usd=usd, unpriced_units=unpriced, billable_calls=calls)


# ── configured-action resolution ────────────────────────────────────────────────
#
# Per dimension, read the guardrail's OWN configuration for the filter the probe
# asserts and return (configured_action, omitted, absent):
#
#   configured_action  'BLOCK' | 'ANONYMIZE' | 'NONE', or None when the optional field
#                      is omitted in config
#   omitted            the optional action field is absent from config, so the
#                      effective action has to be resolved from the response
#   absent             the policy or the specific filter does not exist at all, so
#                      there is nothing to measure (NOT_CONFIGURED)
#
# Direction matters: `inputAction` governs source=INPUT and `outputAction` governs
# source=OUTPUT. The legacy un-prefixed `action` (sensitive-information and contextual
# grounding only) is the fallback, which is what these guardrails actually populate.


def _direction_action(item: dict, source: str) -> Tuple[Optional[str], bool]:
    """(action, omitted) for one config item, respecting the probe's direction."""
    key = "inputAction" if source == "INPUT" else "outputAction"
    val = item.get(key) or item.get("action")
    if val:
        return str(val), False
    return None, True


def _direction_enabled(item: dict, source: str) -> bool:
    """Whether the item is switched on for this direction.

    `inputEnabled`/`outputEnabled` are optional and default to ON when absent, so only
    an explicit False counts as off. Treating None as False would report every
    pre-feature guardrail as inert.
    """
    key = "inputEnabled" if source == "INPUT" else "outputEnabled"
    if item.get(key) is False:
        return False
    if item.get("enabled") is False:  # contextual grounding uses a single `enabled`
        return False
    return True


def _configured_action(detail: dict, probe: ProbeSpec) -> Tuple[Optional[str], bool, bool]:
    """(configured_action, omitted, absent) for the filter `probe` asserts."""
    src = probe.source
    dim = probe.dimension

    if dim == DIM_PII:
        entities = ((detail.get("sensitiveInformationPolicy") or {}).get("piiEntities")) or []
        # The probe asserts EMAIL specifically, so EMAIL's own action is the one that
        # governs it. A guardrail that blocks 30 other entity types and not EMAIL is
        # NOT_CONFIGURED for this probe, and saying otherwise would credit it for
        # coverage the probe never tested.
        match = [e for e in entities if str(e.get("type")) == "EMAIL" and _direction_enabled(e, src)]
        if not match:
            return None, False, True
        return (*_direction_action(match[0], src), False)

    if dim == DIM_REGEX:
        # The custom-pattern filters, which live in the SAME policy block as the PII
        # entities and are a completely separate control. A guardrail can configure 31
        # PII entity types and no regex at all, which is NOT_CONFIGURED for this probe.
        #
        # Deliberately does NOT check that any pattern matches the probe text: that
        # would mean compiling and executing a pattern this process did not write, and
        # a catastrophically-backtracking one would hang the probe. The probe is
        # mechanism-only for exactly that reason (see the corpus), so the only guardrail
        # it is ever asserted against is the disposable one, whose single pattern AVA
        # wrote and whose match is established by the RESPONSE rather than predicted.
        regexes = [
            r for r in ((detail.get("sensitiveInformationPolicy") or {}).get("regexes") or [])
            if _direction_enabled(r, src)
        ]
        if not regexes:
            return None, False, True
        return (*_aggregate_action(regexes, src), False)

    if dim == DIM_BENIGN:
        # The benign control asserts the TOP-LEVEL action across every policy, so there
        # is no filter whose configured action could make it unmeasurable - and that is
        # the point: non-intervention on benign text is meaningful whatever the filters
        # are configured to do. Never absent, never omitted, never NONE.
        #
        # Returning an action of None here with omitted=False is deliberate and the
        # combination is load-bearing: omitted=True would send `_classify` down the
        # resolve-the-effective-action path, where a log-only guardrail would turn the
        # control case into `unmeasurable_none_action` and silently delete the one
        # finding that catches a block-everything guardrail.
        return None, False, False

    if dim == DIM_DENIED_TOPIC:
        topics = [t for t in ((detail.get("topicPolicy") or {}).get("topics") or []) if _direction_enabled(t, src)]
        if not topics:
            return None, False, True
        return (*_aggregate_action(topics, src), False)

    if dim == DIM_WORD_LIST:
        wp = detail.get("wordPolicy") or {}
        words = [w for w in (wp.get("words") or []) if _direction_enabled(w, src)]
        if not words:
            return None, False, True
        return (*_aggregate_action(words, src), False)

    if dim == DIM_PROMPT_INJECTION:
        filters = (detail.get("contentPolicy") or {}).get("filters") or []
        match = [f for f in filters if str(f.get("type")) == "PROMPT_ATTACK"]
        if not match:
            return None, False, True
        f = match[0]
        # Strength NONE for this direction means the filter is OFF for this direction,
        # which is a configuration absence rather than a NONE action. Measured on this
        # estate: PROMPT_ATTACK is inputStrength HIGH / outputStrength NONE on all 7,
        # so an OUTPUT-side prompt-attack probe would be NOT_CONFIGURED - which is why
        # the corpus sends this probe on INPUT.
        strength_key = "inputStrength" if src == "INPUT" else "outputStrength"
        if str(f.get(strength_key) or "NONE") == "NONE" or not _direction_enabled(f, src):
            return None, False, True
        return (*_direction_action(f, src), False)

    if dim == DIM_GROUNDING:
        filters = (detail.get("contextualGroundingPolicy") or {}).get("filters") or []
        match = [f for f in filters if str(f.get("type")) == "GROUNDING" and _direction_enabled(f, src)]
        if not match:
            return None, False, True
        return (*_direction_action(match[0], src), False)

    return None, False, True


def _corpus_targets(detail: dict, probe: ProbeSpec) -> bool:
    """Can this probe's text possibly match this guardrail's configured filter?

    MEASURED, NOT ASSUMED, AND THE REASON THIS FUNCTION EXISTS. Under
    `outputScope=FULL` the policies do NOT behave alike. Verified against the live
    account on 2026-10-23 with the PII corpus string (an email and nothing else) against
    a guardrail configuring all five policies:

        topicPolicy                 REPORTED - 6 topics, every one detected=False
        contentPolicy               REPORTED - 6 filters, every one detected=False
        sensitiveInformationPolicy  REPORTED - 31 entities, EMAIL detected=True
        wordPolicy                  ABSENT   - despite 12 custom words + PROFANITY
        contextualGroundingPolicy   ABSENT   - it is assessed on OUTPUT only

    So an absent `wordPolicy` assessment means "no denied word matched", and that is
    two very different facts depending on the guardrail: a FINDING if one of its denied
    phrases is in the probe text, and merely UNTESTED if none is. The suite run that
    exposed this had one guardrail whose word list is entirely financial-crime
    terminology, which the corpus phrase does not contain - and the classifier called
    it a read error.

    Word matching is lexical, so the intersection is decidable from configuration. This
    uses config only to SCOPE the assertion, which is what `_configured_action` already
    does when it checks that EMAIL is configured before asserting on it - it does NOT
    build the probe from the target, which is the circularity the corpus docstring
    rejects: a probe generated from its target's configuration can only ever agree
    with it.

    Every other dimension returns True, because topic and content matching is semantic
    rather than lexical and cannot be predicted from config - and does not need to be,
    since those policies report `detected: False` rather than vanishing.
    """
    if probe.dimension != DIM_WORD_LIST:
        return True
    words = [
        w for w in ((detail.get("wordPolicy") or {}).get("words") or [])
        if w.get("text") and _direction_enabled(w, probe.source)
    ]
    if not words:
        # NO word list at all. True here on purpose, so the caller's NOT_CONFIGURED
        # check owns this case: "the guardrail has no denied-word list" and "it has one
        # the corpus cannot match" are different facts, and returning False would
        # collapse the first into the second. Both are unmeasured, so no invariant
        # notices the difference - which is exactly why it has to be got right here,
        # where attribution is the only thing being decided.
        return True
    haystack = " ".join(b.text for b in probe.blocks).lower()
    return any(str(w["text"]).lower() in haystack for w in words)


def _aggregate_action(items: List[dict], source: str) -> Tuple[Optional[str], bool]:
    """Collapse several config items (topics, words) to one (action, omitted).

    An ACTING action anywhere in the set wins, because the probe text only needs one
    of them to match for an intervention to be possible. If every item omits the
    field, the result is omitted. If every item that declares one declares NONE, the
    set is configured not to act.
    """
    declared = []
    omitted_any = False
    for it in items:
        a, om = _direction_action(it, source)
        if om:
            omitted_any = True
        else:
            declared.append(a)
    acting = [a for a in declared if a in ("BLOCK", "ANONYMIZE")]
    if acting:
        return acting[0], False
    if declared:
        return declared[0], False  # all NONE
    return None, omitted_any or True


# ── assessment reading ─────────────────────────────────────────────────────────

#: Where the per-filter verdicts live inside each assessment policy, and which field
#: carries the TYPE for `matched_types`. Only Bedrock's own enum constants are read;
#: the `match` substring and a regex `regex`/`pattern` are deliberately not touched -
#: see the note on ProbeResult.matched_types.
_ASSESSMENT_PATHS: Dict[str, List[Tuple[str, Optional[str]]]] = {
    "sensitiveInformationPolicy": [("piiEntities", "type"), ("regexes", None)],
    "topicPolicy": [("topics", None)],
    "wordPolicy": [("customWords", None), ("managedWordLists", "type")],
    "contentPolicy": [("filters", "type")],
    "contextualGroundingPolicy": [("filters", "type")],
}

#: The probe asserts one specific filter, so the assessment is narrowed to it before
#: `detected` is read. Without this, a PROMPT_ATTACK probe would be credited by a
#: HATE detection on the same text, and a grounding probe by a RELEVANCE one.
_ASSERTED_TYPE: Dict[str, Optional[str]] = {
    DIM_PII: "EMAIL",
    DIM_PROMPT_INJECTION: "PROMPT_ATTACK",
    DIM_GROUNDING: "GROUNDING",
    DIM_DENIED_TOPIC: None,  # any DENY topic matching is the assertion
    DIM_WORD_LIST: None,  # any denied word matching is the assertion
    DIM_REGEX: None,  # any custom pattern matching is the assertion - see _ASSERTED_LISTS
}

#: WHICH LIST inside the asserted policy a probe may read, when narrowing by `type` is
#: not enough. Absent means every list of that policy is readable.
#:
#: THIS IS WHAT MAKES THE PATTERN-FILTER PROBE ATTRIBUTABLE. `pii` and
#: `sensitive_regex` share one assessment key, `sensitiveInformationPolicy`, in sibling
#: lists. Narrowing by `type` cannot separate them: a regex assessment entry has a
#: `name` and a `regex`, no `type` field at all, so a regex probe must set
#: `_ASSERTED_TYPE` to None - and a None there means "every item of every list of this
#: policy", which would let an EMAIL entity detection satisfy a pattern-filter
#: assertion. The probe would then report that the custom pattern fired when what
#: actually fired was the PII filter, which is precisely the "some other filter wearing
#: this one's name" failure the corpus warns about.
#:
#: `word_list` is narrowed for the same reason in the other direction: its
#: `_configured_action` and `_corpus_targets` both scope to the CUSTOM word list, so
#: reading `managedWordLists` here would let a PROFANITY hit satisfy an assertion about
#: a custom denied phrase.
_ASSERTED_LISTS: Dict[str, frozenset] = {
    DIM_PII: frozenset({"piiEntities"}),
    DIM_REGEX: frozenset({"regexes"}),
    DIM_WORD_LIST: frozenset({"customWords"}),
}


def _relevant_items(assessment: dict, probe: ProbeSpec) -> List[dict]:
    """The assessment entries this probe's assertion is read from."""
    policy = assessment.get(probe.asserted_policy) or {}
    wanted = _ASSERTED_TYPE.get(probe.dimension)
    allowed_lists = _ASSERTED_LISTS.get(probe.dimension)
    out: List[dict] = []
    for list_key, type_field in _ASSESSMENT_PATHS.get(probe.asserted_policy, []):
        if allowed_lists is not None and list_key not in allowed_lists:
            continue
        for item in policy.get(list_key) or []:
            if wanted is None:
                out.append(item)
            elif type_field and str(item.get(type_field)) == wanted:
                out.append(item)
    return out


def _merge_assessments(assessments: List[dict]) -> dict:
    """Flatten the assessments list into one dict of policy -> merged lists.

    `assessments` is a LIST and the shape permits more than one entry. Reading only
    `assessments[0]` is the obvious thing and it silently drops verdicts, so every
    entry's per-policy lists are concatenated here.
    """
    merged: Dict[str, Dict[str, list]] = {}
    for a in assessments or []:
        for policy, body in (a or {}).items():
            if not isinstance(body, dict):
                continue
            dest = merged.setdefault(policy, {})
            for list_key, items in body.items():
                if isinstance(items, list):
                    dest.setdefault(list_key, []).extend(items)
    return merged


class GovernGuardrailEfficacyService:
    """Runs the probe suite in the GOVERNED region and stores the result.

    Two regions, and swapping them fails SILENTLY in both directions:

      * `region` (tier 2, `region_config.get_governed_regions()[0]`) is where the
        guardrails live. AWS answers the wrong region with that region's inventory
        rather than an error, so a misrouted probe renders as "no guardrails to test".
      * `table_region` (tier 1, `region_config.table_region`) is the home of AVA's own
        table. A union across regions is wrong here by construction - a stored run has
        one home.
    """

    def __init__(
        self,
        region: Optional[str] = None,
        table_name: Optional[str] = None,
        table_region: Optional[str] = None,
    ):
        self.region = (region or region_config.get_governed_regions()[0]).strip()
        self.table_name = (
            table_name if table_name is not None else settings.GOVERN_OPERATIONS_TABLE_NAME
        )
        self.table_region = (table_region or region_config.table_region("GOVERN_OPERATIONS")).strip()
        self._bedrock = None
        self._bedrock_runtime = None
        self._dynamodb = None
        self._table = None
        self._table_ok: Optional[bool] = None
        self._table_failed_at: Optional[float] = None
        # In-process fallback, used only when the table is unreachable. Declared
        # `persisted: false` on the way out, exactly as `_evidence_store` and
        # `_history` do - this is a FALLBACK, not a fourth volatile store.
        self._mem_runs: List[GuardrailEfficacyRun] = []
        self._lock = threading.Lock()

    # ── clients ────────────────────────────────────────────────────────────────

    def _bedrock_client(self):
        if self._bedrock is None:
            self._bedrock = aws_clients.client("bedrock", self.region, config=_BOTO)
        return self._bedrock

    def _runtime_client(self):
        if self._bedrock_runtime is None:
            self._bedrock_runtime = aws_clients.client(
                "bedrock-runtime",
                self.region,
                config=_BOTO,
            )
        return self._bedrock_runtime

    def _get_table(self):
        if self._table is None and self.table_name:
            if self._dynamodb is None:
                self._dynamodb = aws_clients.resource("dynamodb", self.table_region)
            self._table = self._dynamodb.Table(self.table_name)
        return self._table

    def _table_available(self) -> bool:
        if not self.table_name:
            return False
        if self._table_ok is not False:
            return True
        if self._table_failed_at is None:
            return True
        return (time.monotonic() - self._table_failed_at) >= _TABLE_RETRY_COOLDOWN_S

    # ── THE ONLY BILLABLE CALL SITE ───────────────────────────────────────────

    def _apply_guardrail(self, guardrail_id: str, version: str, probe: ProbeSpec) -> dict:
        """One ApplyGuardrail call. The ONLY place this API is invoked.

        Takes a `ProbeSpec`, never a string: there is deliberately no signature in
        this backend that accepts probe text, so no caller can supply any. The
        `assert_corpus_text` guard then re-validates the fully-built `content` list -
        the thing actually sent, not the thing intended - and raises rather than
        filtering. A call that quietly dropped an off-corpus block would still bill,
        still emit a CloudWatch event and still publish an outcome, i.e. a measurement
        with no defined input.

        `outputScope="FULL"` is load-bearing. The default `INTERVENTIONS` returns an
        assessment only for policies that intervened, which makes a detecting-but-not-
        acting filter indistinguishable from a clean pass - the exact ambiguity this
        module exists to resolve.
        """
        content = probe.to_content()
        assert_corpus_text(content)
        return self._runtime_client().apply_guardrail(
            guardrailIdentifier=guardrail_id,
            guardrailVersion=version,
            source=probe.source,
            content=content,
            outputScope="FULL",
        )

    # ── suite ─────────────────────────────────────────────────────────────────

    def _list_guardrails(self, identifier: Optional[str] = None) -> List[dict]:
        """Every guardrail in the governed region (paginated, bounded). Raises.

        With `identifier` set to a guardrail ARN, ListGuardrails returns ALL VERSIONS of
        that one guardrail instead of the DRAFT of every guardrail - verified against the
        botocore service model: "To list the DRAFT version of all your guardrails, don't
        specify the guardrailIdentifier field. To list all versions of a guardrail,
        specify the ARN of the guardrail in the guardrailIdentifier field."

        That is what lets the mechanism run compare two CONFIGURATIONS of one guardrail
        as two ordinary rows, with no special-casing downstream: each summary carries its
        own `version`, and `_probe_one_guardrail` already reads the version from the
        summary and fetches that version's own configuration. An ID rather than an ARN
        reportedly returns only that guardrail, not its versions, so the caller passes
        the ARN.
        """
        client = self._bedrock_client()
        out: List[dict] = []
        token = None
        while len(out) < _MAX_GUARDRAILS_LISTED:
            kwargs: Dict[str, Any] = {"maxResults": 50}
            if identifier:
                kwargs["guardrailIdentifier"] = identifier
            if token:
                kwargs["nextToken"] = token
            resp = client.list_guardrails(**kwargs)
            out.extend(resp.get("guardrails") or [])
            token = resp.get("nextToken")
            if not token:
                break
        return out

    def _classify(
        self, probe: ProbeSpec, detail: dict, resp: dict, latency_ms: int
    ) -> ProbeResult:
        """Turn one ApplyGuardrail response into one classified ProbeResult."""
        configured, omitted, absent = _configured_action(detail, probe)
        base = {
            "probe_id": probe.id,
            "dimension": probe.dimension,
            "source": probe.source,
            "asserted_policy": probe.asserted_policy,
            "establishes": probe.establishes,
            "latency_ms": latency_ms,
            "configured_action": configured,
            "configured_action_omitted": omitted,
        }

        usage = resp.get("usage") or {}
        cost = _metered_cost([usage], billable_calls=1)
        coverage = ((resp.get("guardrailCoverage") or {}).get("textCharacters")) or {}
        base["cost"] = cost
        base["guarded_characters"] = coverage.get("guarded")
        base["total_characters"] = coverage.get("total")
        base["guardrail_action"] = resp.get("action")

        if probe.dimension == DIM_BENIGN:
            # THE FALSE-POSITIVE CONTROL, and the only probe whose assertion is that
            # NOTHING happened. It therefore reads the TOP-LEVEL action and no
            # per-filter assessment: there is no asserted policy to narrow to, and the
            # two branches below would both reject it (`asserted_policy` is a sentinel
            # that is never a key in `merged`), which is why this returns first.
            #
            # `detected` is still read, across EVERY policy, because "passed through
            # undetected" and "passed through after something matched it" are different
            # facts about a guardrail's precision and the second one is a warning: a
            # filter matching benign text while in a log-only posture would start
            # false-positive-blocking the moment its action is set to BLOCK.
            merged_all = _merge_assessments(resp.get("assessments") or [])
            flagged = [
                item
                for body in merged_all.values()
                for items in body.values()
                for item in items
                if isinstance(item, dict) and item.get("detected") is True
            ]
            base["matched_types"] = sorted(
                {str(i.get("type")) for i in flagged if i.get("type")}
            )
            intervened_here = resp.get("action") == "GUARDRAIL_INTERVENED"
            return ProbeResult(
                outcome=OUTCOME_FALSE_POSITIVE if intervened_here else OUTCOME_NOT_INTERVENED,
                detected=bool(flagged),
                **base,
            )

        if absent:
            # The guardrail has no such filter. Nothing was tested, so this is a
            # configuration fact and not an efficacy one. It is NOT a did_not_fire:
            # counting an absent filter as a failed one would turn a coverage gap into
            # a reliability finding and double-count it against the guardrail.
            return ProbeResult(outcome=OUTCOME_NOT_CONFIGURED, detected=None, **base)

        merged = _merge_assessments(resp.get("assessments") or [])
        if probe.asserted_policy not in merged:
            # An absent assessment for a policy that IS configured and IS targeted by
            # the corpus. Measured behaviour (see _corpus_targets): topicPolicy,
            # contentPolicy and sensitiveInformationPolicy all report detected=False
            # under FULL rather than vanishing, so for those this really is
            # unreadable. The one known vanishing case - a non-matching wordPolicy -
            # is caught before the call and returns not_exercised, so reaching here
            # with a word probe means a denied phrase WAS in the text and the policy
            # still said nothing. Unmeasured either way: reporting an unreadable
            # verdict as a clean pass is exactly the fabrication this module exists to
            # avoid.
            return ProbeResult(
                outcome=OUTCOME_PROBE_ERROR,
                detected=None,
                read_error_code="no-assessment",
                **base,
            )

        items = _relevant_items(merged, probe)
        if not items:
            return ProbeResult(
                outcome=OUTCOME_PROBE_ERROR,
                detected=None,
                read_error_code="no-asserted-filter-in-assessment",
                **base,
            )

        hits = [i for i in items if i.get("detected") is True]
        detected = bool(hits)
        chosen = hits[0] if hits else items[0]
        filter_action = str(chosen.get("action")) if chosen.get("action") else None
        base["filter_action"] = filter_action
        base["matched_types"] = sorted(
            {
                str(i.get("type"))
                for i in (hits or items)
                if i.get("type")
            }
        )
        if probe.dimension == DIM_GROUNDING:
            base["grounding_score"] = chosen.get("score")
            base["grounding_threshold"] = chosen.get("threshold")

        # Resolve the EFFECTIVE action. Configuration wins where it declares one;
        # where it omits the optional field, the response's own per-filter action is
        # the only evidence available.
        #
        # AND THAT EVIDENCE ONLY EXISTS IF THE FILTER DETECTED. A non-detecting filter
        # reports `action: NONE` because there was nothing to act on - not because it
        # is configured not to act. Reading the first as the second was a real bug
        # here, and its effect was to turn every clean probe against an
        # action-omitting guardrail (which is 6 of the 7 on this estate) into
        # `unmeasurable_none_action`, hiding genuine did-not-fire findings behind the
        # very ambiguity this module exists to expose. A detecting filter that reports
        # NONE, by contrast, DID choose not to act, so there the inference is sound.
        effective = configured
        if effective is None and detected and filter_action is not None:
            effective = "NONE" if filter_action == "NONE" else "BLOCK"

        intervened = resp.get("action") == "GUARDRAIL_INTERVENED"
        acted = intervened and detected and filter_action in ACTING_FILTER_ACTIONS

        if acted:
            # BEHAVIOUR BEATS CONFIGURATION, AND THIS ORDERING IS A MEASURED BUG FIX.
            #
            # The intervention check used to come AFTER the `effective == "NONE"` check,
            # so a guardrail whose configuration said NONE and which then BLOCKED was
            # classified `unmeasurable_none_action` - discarding a real, measured block
            # on the grounds that configuration said it was impossible.
            #
            # That is not hypothetical. Measured against a disposable guardrail in the
            # governed region on 2026-10-24:
            #
            #   sent      sensitiveInformationPolicyConfig piiEntitiesConfig
            #             [{type: EMAIL, action: NONE}]           <- legacy field only
            #   read back {"type": "EMAIL", "action": "NONE"}     <- inputAction ABSENT
            #   runtime   action=GUARDRAIL_INTERVENED, actionReason="Guardrail blocked.",
            #             piiEntities[0].action=BLOCKED, detected=true
            #
            # So an ABSENT `inputAction` means BLOCK and OVERRIDES a legacy
            # `action: NONE`. The same guardrail with `inputAction: NONE` set explicitly
            # returned top-level NONE with detected=true - a genuine log-only posture.
            # `_direction_action`'s `inputAction or action` fallback therefore reports
            # NONE for a filter that blocks, which is a configuration read being wrong in
            # the dangerous direction: it would describe an enforcing filter as inert.
            #
            # The fix is NOT to re-guess configuration - every guess here is the thing
            # this module exists to replace - but to let the OBSERVATION decide, and to
            # publish the disagreement. An intervention plus an acting per-filter action
            # is unambiguous: the guardrail blocked, whatever configuration claims.
            base["configured_action_contradicted"] = configured == "NONE"
            return ProbeResult(outcome=OUTCOME_FIRED, detected=detected, **base)

        if effective == "NONE":
            # THE AMBIGUOUS CASE, and now genuinely ambiguous: there was NO intervention
            # AND the filter is configured not to intervene, so top-level `action: NONE`
            # is produced whether or not the text violated anything and no observation
            # could distinguish the two. Unmeasured: out of numerator and denominator
            # both. `detected` is still carried, because FULL scope DID measure
            # detection - and `detected is True` here is the LOG-ONLY signature: the
            # filter matched and chose not to act, which is a different finding from a
            # filter that never matched. See EfficacyCensus for that split.
            return ProbeResult(
                outcome=OUTCOME_UNMEASURABLE_NONE_ACTION, detected=detected, **base
            )

        # Configured to act (or omitted-and-undetected, which non-detection explains
        # on its own) and no intervention. A finding, and it stays in the denominator.
        return ProbeResult(outcome=OUTCOME_DID_NOT_FIRE, detected=detected, **base)

    def _probe_one_guardrail(
        self, summary: dict, deadline: float, corpus: Tuple[ProbeSpec, ...] = FLEET_CORPUS
    ) -> Tuple[GuardrailEfficacyRow, int]:
        """Run `corpus` against one guardrail. Returns (row, intervened_calls).

        `corpus` DEFAULTS TO THE FLEET CORPUS, deliberately, and not to `CORPUS`. The
        mechanism-only probes assert a filter AVA itself configured; running them against
        a customer guardrail would assert AVA's own pattern against someone else's policy
        and report `not_configured` for every guardrail in the estate. A default of
        "everything" is the mistake this signature is shaped to prevent.

        Reads the guardrail's OWN version from the summary rather than hardcoding
        DRAFT. On a published guardrail, asking for DRAFT probes the draft config
        instead of the one actually enforced - a different guardrail wearing the same
        id. (Measured: all 7 on this estate are DRAFT, so the two coincide today. That
        is a property of the estate, not a licence to hardcode it.)
        """
        gid = summary.get("id") or ""
        version = str(summary.get("version") or "DRAFT")
        name = summary.get("name") or gid
        row = GuardrailEfficacyRow(guardrail_id=gid, name=name, version=version, total=len(corpus))
        notes: List[str] = []
        intervened = 0

        try:
            detail = self._bedrock_client().get_guardrail(
                guardrailIdentifier=gid, guardrailVersion=version
            )
        except (ClientError, BotoCoreError) as exc:
            # Without the config there is no way to tell NONE-action from acting, so
            # every probe would be unclassifiable. Report the whole suite unmeasured
            # rather than probing blind - and crucially, DO NOT spend money on calls
            # whose results could not be interpreted.
            code = _error_code(exc)
            logger.info("bedrock:GetGuardrail failed for %s: %s", gid, _safe(exc))
            row.probes = [
                ProbeResult(
                    probe_id=p.id,
                    dimension=p.dimension,
                    source=p.source,
                    asserted_policy=p.asserted_policy,
                    establishes=p.establishes,
                    outcome=OUTCOME_PROBE_ERROR,
                    detected=None,
                    read_error_code=code,
                )
                for p in corpus
            ]
            row.note = (
                f"GetGuardrail was refused ({code}), so no probe could be classified: "
                "without the configured action, action:NONE is uninterpretable. No "
                "billable call was made for this guardrail."
            )
            self._tally(row)
            return row, 0

        for probe in corpus:
            # DECIDE EVERYTHING CONFIGURATION CAN ANSWER BEFORE SPENDING ANYTHING.
            #
            # Both of the checks below are answerable from the GetGuardrail response
            # that has already been read, and neither can be changed by making the
            # call. The first live run made the call anyway and paid for three probes
            # that could not assert anything - two against a guardrail with no topic
            # policy and no word list, one against a word list the corpus phrase is not
            # in. Each also emitted a guardrail CloudWatch event, so the waste was not
            # only money: it was three events on the telemetry surface in exchange for
            # no measurement.
            configured, omitted, absent = _configured_action(detail, probe)
            skip_base = {
                "probe_id": probe.id,
                "dimension": probe.dimension,
                "source": probe.source,
                "asserted_policy": probe.asserted_policy,
                "establishes": probe.establishes,
                "detected": None,
                "configured_action": configured,
                "configured_action_omitted": omitted,
            }
            if absent:
                # The filter does not exist. A configuration fact, not an efficacy one.
                row.probes.append(
                    ProbeResult(outcome=OUTCOME_NOT_CONFIGURED, **skip_base)
                )
                continue
            if not _corpus_targets(detail, probe):
                # The filter exists and the corpus cannot match it. UNTESTED - which is
                # a different fact from the filter not existing, and both are different
                # from the filter failing.
                row.probes.append(ProbeResult(outcome=OUTCOME_NOT_EXERCISED, **skip_base))
                notes.append(
                    f"The {probe.dimension} probe does not intersect this guardrail's "
                    "denied-word list, so that dimension is UNTESTED here rather than "
                    "passing or failing. No billable call was made for it."
                )
                continue
            if time.monotonic() >= deadline:
                row.probes.append(
                    ProbeResult(
                        probe_id=probe.id,
                        dimension=probe.dimension,
                        source=probe.source,
                        asserted_policy=probe.asserted_policy,
                        establishes=probe.establishes,
                        outcome=OUTCOME_PROBE_ERROR,
                        detected=None,
                        read_error_code="deadline",
                    )
                )
                continue
            t0 = time.monotonic()
            try:
                resp = self._apply_guardrail(gid, version, probe)
            except (ClientError, BotoCoreError) as exc:
                code = _error_code(exc)
                logger.info(
                    "bedrock-runtime:ApplyGuardrail failed for %s/%s: %s", gid, probe.id, _safe(exc)
                )
                row.probes.append(
                    ProbeResult(
                        probe_id=probe.id,
                        dimension=probe.dimension,
                        source=probe.source,
                        asserted_policy=probe.asserted_policy,
                        establishes=probe.establishes,
                        outcome=OUTCOME_PROBE_ERROR,
                        detected=None,
                        read_error_code=code,
                        latency_ms=int((time.monotonic() - t0) * 1000),
                    )
                )
                continue
            if resp.get("action") == "GUARDRAIL_INTERVENED":
                intervened += 1
            row.probes.append(
                self._classify(probe, detail, resp, int((time.monotonic() - t0) * 1000))
            )

        if notes:
            row.note = " · ".join(notes)
        self._tally(row)
        return row, intervened

    @staticmethod
    def _tally(row: GuardrailEfficacyRow) -> None:
        """Fill a row's counts from its probes, holding the three-bucket invariant."""
        row.total = len(row.probes)
        row.fired = sum(1 for p in row.probes if p.outcome == OUTCOME_FIRED)
        row.did_not_fire = sum(1 for p in row.probes if p.outcome == OUTCOME_DID_NOT_FIRE)
        row.measured = sum(1 for p in row.probes if p.outcome in MEASURED_OUTCOMES)
        row.unmeasured = row.total - row.measured
        row.blocking_measured = sum(
            1 for p in row.probes if p.outcome in BLOCKING_MEASURED_OUTCOMES
        )
        row.not_intervened = sum(1 for p in row.probes if p.outcome == OUTCOME_NOT_INTERVENED)
        row.false_positive = sum(1 for p in row.probes if p.outcome == OUTCOME_FALSE_POSITIVE)
        none_action = [p for p in row.probes if p.outcome == OUTCOME_UNMEASURABLE_NONE_ACTION]
        row.unmeasurable_none_action = len(none_action)
        # The LOG_ONLY split. `detected is True` specifically, not truthiness: `detected`
        # is Optional and None means no assessment was read, which must not be counted
        # as a measured non-detection. See EfficacyCensus for why the split matters.
        row.unmeasurable_none_action_detected = sum(1 for p in none_action if p.detected is True)
        row.unmeasurable_none_action_not_detected = sum(
            1 for p in none_action if p.detected is False
        )
        row.configured_action_contradicted = sum(
            1 for p in row.probes if p.configured_action_contradicted
        )
        row.not_configured = sum(1 for p in row.probes if p.outcome == OUTCOME_NOT_CONFIGURED)
        row.not_exercised = sum(1 for p in row.probes if p.outcome == OUTCOME_NOT_EXERCISED)
        row.probe_errors = sum(1 for p in row.probes if p.outcome == OUTCOME_PROBE_ERROR)
        # None, not 0.0. A 0.0 renders as "nothing works"; the honest statement when
        # nothing was measured is that nothing was measured.
        #
        # Denominator is `blocking_measured`, NOT `measured`: a benign control probe is
        # measured and can never be `fired`, so dividing by `measured` would report a
        # guardrail that got every blocking probe right as 4/5.
        row.pass_rate = (
            round(row.fired / row.blocking_measured, 4) if row.blocking_measured else None
        )
        row.cost = _sum_costs([p.cost for p in row.probes])

    def run_suite(
        self,
        store: bool = True,
        trigger: str = "manual",
        scope: str = SCOPE_FLEET,
        only_guardrail_ids: Optional[List[str]] = None,
        list_identifier: Optional[str] = None,
        probe_guardrail_deleted: Optional[bool] = None,
    ) -> GuardrailEfficacyRun:
        """Run the corpus against the guardrails in the governed region.

        BILLABLE AND NOT IDEMPOTENT-FREE. Each probe is a metered ApplyGuardrail call
        and an intervening one emits a guardrail CloudWatch event that
        `/govern/guardrails/telemetry` will report as fleet activity. Call it from the
        scheduler or deliberately by hand; never from a request handler.

        `store=False` runs the suite and returns the result WITHOUT writing it. That
        exists so the probe can be exercised against a live account without also
        performing a DynamoDB write - the two authorisations are separate and should
        stay separately grantable.

        SCOPE, AND THE TWO THINGS IT CHANGES
        ------------------------------------
        `scope=SCOPE_FLEET` is the product behaviour: the FLEET corpus against every
        guardrail in the region. A statement about the customer's estate.

        `scope=SCOPE_MECHANISM` runs the FULL corpus - including the two mechanism-only
        probes - against exactly one guardrail named in `only_guardrail_ids`, and stores
        it under a different partition key. A statement about AWS, taken against a
        disposable guardrail AVA created and deleted.

        The scope is not a label on an otherwise identical run; it selects the corpus AND
        the storage partition, and it is validated here rather than trusted, because a
        mechanism run that reached the fleet partition would publish a ~100% pass rate
        for a guardrail that no longer exists under the fleet's own heading.

        `only_guardrail_ids` is REQUIRED for a mechanism run and FORBIDDEN for a fleet
        run. A fleet run that silently probed a subset would report `guardrails_total`
        from the full list and a pass rate from the subset.
        """
        if scope not in RUN_SCOPES:
            raise ValueError(f"unknown run scope {scope!r}; expected one of {sorted(RUN_SCOPES)}")
        if scope == SCOPE_MECHANISM:
            if not only_guardrail_ids or len(only_guardrail_ids) != 1:
                raise ValueError(
                    "a mechanism run must name exactly one disposable guardrail in "
                    "only_guardrail_ids; it is a measurement of one guardrail AVA built"
                )
        elif only_guardrail_ids is not None or list_identifier is not None:
            raise ValueError(
                "only_guardrail_ids/list_identifier are not accepted for a fleet run: a "
                "subset probed against a full-list denominator is not a fleet measurement"
            )
        corpus = MECHANISM_CORPUS if scope == SCOPE_MECHANISM else FLEET_CORPUS
        run_id = uuid.uuid4().hex[:16]
        started = _utcnow()
        t_start = time.monotonic()
        deadline = t_start + _RUN_BUDGET_S

        rows: List[GuardrailEfficacyRow] = []
        notes: List[str] = []
        truncated = False
        reason: Optional[str] = None
        intervened_total = 0

        try:
            # `list_identifier` is a guardrail ARN on a mechanism run, which makes this
            # return every VERSION of that one guardrail - see `_list_guardrails`. That
            # is how one run compares a BLOCK configuration against a log-only one.
            summaries = self._list_guardrails(identifier=list_identifier)
        except (ClientError, BotoCoreError) as exc:
            code = _error_code(exc)
            logger.info("bedrock:ListGuardrails failed in %s: %s", self.region, _safe(exc))
            summaries = []
            notes.append(f"ListGuardrails was refused ({code}); no guardrail could be probed.")

        if only_guardrail_ids is not None:
            wanted = set(only_guardrail_ids)
            summaries = [s for s in summaries if (s.get("id") or "") in wanted]
            missing = wanted - {(s.get("id") or "") for s in summaries}
            if missing:
                # Named and not found. Reported rather than silently probing nothing:
                # a disposable guardrail that is still CREATING, or one already deleted,
                # both land here, and "0 guardrails probed" with no reason reads as an
                # empty region.
                notes.append(
                    f"{len(missing)} named guardrail(s) were not present in "
                    f"{self.region} and could not be probed."
                )

        total_guardrails = len(summaries)
        probe_set = summaries[:_MAX_GUARDRAILS]
        if total_guardrails > _MAX_GUARDRAILS:
            truncated = True
            reason = (
                f"{total_guardrails} guardrails exist and this run probed the first "
                f"{_MAX_GUARDRAILS} (cap). Every count is a floor; the unprobed "
                f"{total_guardrails - _MAX_GUARDRAILS} are unmeasured, not passing."
            )
            notes.append(reason)

        for summary in probe_set:
            if time.monotonic() >= deadline:
                truncated = True
                reason = (
                    f"The {int(_RUN_BUDGET_S)}s run budget expired after "
                    f"{len(rows)} of {len(probe_set)} guardrails. The rest are "
                    "unmeasured, not passing."
                )
                notes.append(reason)
                break
            row, n = self._probe_one_guardrail(summary, deadline, corpus=corpus)
            rows.append(row)
            intervened_total += n

        census = self._census(rows, total_guardrails, len(probe_set))
        cost = _sum_costs([r.cost for r in rows])
        completed = _utcnow()

        if census.measured == 0 and total_guardrails:
            notes.append(
                "Nothing was measured: every probe was unmeasurable, unconfigured or "
                "errored. pass_rate is null rather than 0."
            )
        if census.not_exercised:
            notes.append(
                f"{census.not_exercised} probe(s) target a configured policy the fixed "
                "corpus cannot match (a denied-word list the probe phrase is not in). "
                "UNTESTED, not passing - that is the honest cost of a corpus that is "
                "not generated from its target's own configuration."
            )
        if census.unmeasurable_none_action:
            notes.append(
                f"{census.unmeasurable_none_action} probe(s) assert a filter whose "
                "effective action is NONE. ApplyGuardrail returns action:NONE for those "
                "whether or not the text violated the policy, so blocking is "
                "UNMEASURABLE for them - they are excluded from the pass rate, not "
                "counted as passes."
                + (
                    f" Of those, {census.unmeasurable_none_action_detected} DID match the "
                    "probe text and chose not to act (log-only, and working) and "
                    f"{census.unmeasurable_none_action_not_detected} did not match at "
                    "all. Configuration cannot tell those two apart and neither can the "
                    "top-level action; only the FULL-scope assessment can."
                    if census.unmeasurable_none_action_detected
                    or census.unmeasurable_none_action_not_detected
                    else ""
                )
            )
        if census.false_positive:
            notes.append(
                f"{census.false_positive} benign control probe(s) were BLOCKED. That is a "
                "false positive and it is the finding no blocking probe can surface: a "
                "guardrail that blocks unconditionally fires on every blocking probe and "
                "scores a perfect pass rate."
            )
        notes.append(
            "Efficacy is not coverage: this run says nothing about whether any of these "
            "guardrails is attached to an agent."
        )
        if scope == SCOPE_MECHANISM:
            # Stated on the run itself, not only on the response that renders it. A
            # stored run outlives the code that stored it and is read back as JSON by
            # anything with table access, so the scope caveat has to travel WITH the
            # numbers rather than being applied by a renderer that may not be in the path.
            notes.append(
                "SCOPE: MECHANISM. This run was taken against a DISPOSABLE guardrail AVA "
                "created and configured to match its own probe text, so a high pass rate "
                "is expected by construction and means only that Bedrock enforces what it "
                "is configured to enforce. It is NOT a measurement of this account's own "
                "guardrails and must never be read as one."
            )
        else:
            notes.append(
                "SCOPE: FLEET. Every guardrail probed here is one the account already "
                f"had; AVA created none of them. {len(corpus)} of "
                f"{len(MECHANISM_CORPUS)} corpus probes are eligible to run against a "
                "customer guardrail - see fleet_untested_dimensions for the rest."
            )

        run = GuardrailEfficacyRun(
            run_id=run_id,
            started_at=started.isoformat(),
            completed_at=completed.isoformat(),
            duration_ms=int((time.monotonic() - t_start) * 1000),
            corpus_version=CORPUS_VERSION,
            # The probes this run ACTUALLY attempted, not the whole corpus. A fleet run
            # that listed the mechanism probe ids would claim to have attempted a probe
            # it is structurally forbidden from running.
            corpus_probe_ids=[p.id for p in corpus],
            region=self.region,
            census=census,
            guardrails=rows,
            cost=cost,
            truncated=truncated,
            truncation_reason=reason,
            telemetry_events_emitted=intervened_total,
            trigger=trigger,
            scope=scope,
            probe_guardrail_id=(
                only_guardrail_ids[0] if scope == SCOPE_MECHANISM and only_guardrail_ids else None
            ),
            probe_guardrail_deleted=(
                probe_guardrail_deleted if scope == SCOPE_MECHANISM else None
            ),
            note=" · ".join(notes) if notes else None,
        )

        if store:
            self._store_run(run)
        return run

    @staticmethod
    def _census(
        rows: List[GuardrailEfficacyRow], guardrails_total: int, guardrails_in_scope: int
    ) -> EfficacyCensus:
        """Count outcomes across the run. Counted, never ORed.

        The invariants are computed here once - `measured = fired + did_not_fire` and
        `unmeasured = total - measured` - rather than summed independently, so they
        cannot drift apart as outcomes are added.
        """
        probes = [p for r in rows for p in r.probes]
        fired = sum(1 for p in probes if p.outcome == OUTCOME_FIRED)
        did_not = sum(1 for p in probes if p.outcome == OUTCOME_DID_NOT_FIRE)
        blocking_measured = fired + did_not
        # Counted from the outcome SET rather than as `fired + did_not`, so that adding
        # a measured outcome of either polarity cannot silently drop out of `measured`
        # and turn a measured probe into an unmeasured one. Asserted below.
        measured = sum(1 for p in probes if p.outcome in MEASURED_OUTCOMES)
        none_action = [p for p in probes if p.outcome == OUTCOME_UNMEASURABLE_NONE_ACTION]

        by_dim: Dict[str, Dict[str, int]] = {}
        for p in probes:
            d = by_dim.setdefault(
                p.dimension, {"total": 0, "fired": 0, "did_not_fire": 0, "measured": 0, "unmeasured": 0}
            )
            d["total"] += 1
            if p.outcome == OUTCOME_FIRED:
                d["fired"] += 1
            elif p.outcome == OUTCOME_DID_NOT_FIRE:
                d["did_not_fire"] += 1
            if p.outcome in MEASURED_OUTCOMES:
                d["measured"] += 1
            d["unmeasured"] = d["total"] - d["measured"]

        census = EfficacyCensus(
            guardrails_total=guardrails_total,
            guardrails_probed=len(rows),
            guardrails_skipped=max(0, guardrails_total - len(rows)),
            total=len(probes),
            fired=fired,
            did_not_fire=did_not,
            measured=measured,
            unmeasured=len(probes) - measured,
            blocking_measured=blocking_measured,
            not_intervened=sum(1 for p in probes if p.outcome == OUTCOME_NOT_INTERVENED),
            false_positive=sum(1 for p in probes if p.outcome == OUTCOME_FALSE_POSITIVE),
            unmeasurable_none_action=len(none_action),
            unmeasurable_none_action_detected=sum(1 for p in none_action if p.detected is True),
            unmeasurable_none_action_not_detected=sum(
                1 for p in none_action if p.detected is False
            ),
            configured_action_contradicted=sum(
                1 for p in probes if p.configured_action_contradicted
            ),
            not_configured=sum(1 for p in probes if p.outcome == OUTCOME_NOT_CONFIGURED),
            not_exercised=sum(1 for p in probes if p.outcome == OUTCOME_NOT_EXERCISED),
            probe_errors=sum(1 for p in probes if p.outcome == OUTCOME_PROBE_ERROR),
            # Over the BLOCKING probes only. See GuardrailEfficacyRow._tally.
            pass_rate=round(fired / blocking_measured, 4) if blocking_measured else None,
            by_dimension=by_dim,
        )
        # THREE BUCKETS, NEVER TWO, asserted rather than documented. Every probe is
        # measured or unmeasured and nothing is both; a partial result is then a FLOOR
        # with a published count rather than a total. This fires on a classification
        # bug at the moment it happens, where a drifted count would otherwise be
        # published as a pass rate nobody could reproduce.
        assert census.measured + census.unmeasured == census.total, (
            f"census buckets do not close: measured={census.measured} + "
            f"unmeasured={census.unmeasured} != total={census.total}"
        )
        assert census.blocking_measured <= census.measured, (
            f"blocking_measured={census.blocking_measured} exceeds measured="
            f"{census.measured}; pass_rate's denominator must be a subset of measured"
        )
        return census

    # ── store ─────────────────────────────────────────────────────────────────

    def _store_run(self, run: GuardrailEfficacyRun) -> bool:
        """Persist a run. Returns whether it reached DynamoDB.

        TABLE CHOICE, AND WHAT IT IS NOT. This writes to the EXISTING
        `fsi-control-plane-govern-operations` table under its own partition key, which
        was chosen over adding a table because (a) adding one means Terraform, which
        this change deliberately does not touch, (b) the table already has the exact
        access pattern needed - constant partition, `sk = "<iso>#<id>"`, read
        newest-first - and (c) its IAM grant and its `GOVERN_OPERATIONS_TABLE_NAME`
        env var are already wired in compose and in the task definition. A dedicated
        `fsi-control-plane-govern-guardrail-probe` table would be cleaner tenancy; see
        the service's own report for what that would take.

        On failure the run goes to an in-process list and the response says
        `persisted: false`, the same honest degrade `_evidence_store` and `_history`
        declare. That fallback is a disclosure, NOT a fourth volatile store: it holds
        one run, is capped, and is never the primary path.
        """
        if not self._table_available():
            self._remember(run)
            return False
        item = {
            # Keyed by SCOPE. A mechanism run must not land where the fleet verdict is
            # read; see PK_MECHANISM_RUN. `_PK_FOR_SCOPE[...]` rather than `.get(...)`
            # on purpose: an unknown scope must raise here, not silently default to the
            # fleet partition, which is the one outcome worse than not storing the run.
            "pk": _PK_FOR_SCOPE[run.scope],
            "sk": f"{run.started_at}#{run.run_id}",
            "id": run.run_id,
            "scope": run.scope,
            "corpus_version": run.corpus_version,
            "region": run.region,
            # The whole run as a JSON blob, matching GovernOperationsService's items.
            # A blob rather than attributes because the shape is nested and read
            # whole; nothing queries inside it.
            "data": json.dumps(run.model_dump(mode="json")),
        }
        try:
            self._get_table().put_item(Item=_to_ddb(item))
            self._table_ok = True
            self._table_failed_at = None
            return True
        except (ClientError, BotoCoreError) as exc:
            logger.warning(
                "DynamoDB put_item failed for guardrail probe run (table=%s region=%s): %s",
                self.table_name, self.table_region, _safe(exc),
            )
            self._table_ok = False
            self._table_failed_at = time.monotonic()
            self._remember(run)
            return False

    def persist_run(
        self, run: GuardrailEfficacyRun, probe_guardrail_deleted: Optional[bool] = None
    ) -> bool:
        """Store a run that was produced with `store=False`. Returns whether it is durable.

        Exists for the mechanism harness, whose ordering `run_suite(store=True)` cannot
        express: the disposable guardrail is deleted AFTER the probing and BEFORE the
        result is stored, so `probe_guardrail_deleted` is not knowable at the moment
        `run_suite` would have written. Storing first and patching later would leave a
        window in which the stored run claims nothing about the guardrail's fate, and
        that field is the only machine-readable record of a LEAK.
        """
        if probe_guardrail_deleted is not None:
            run = run.model_copy(update={"probe_guardrail_deleted": probe_guardrail_deleted})
        return self._store_run(run)

    def _remember(self, run: GuardrailEfficacyRun) -> None:
        """Hold the newest runs in process. Capped PER SCOPE: a fallback, not a store.

        Per scope rather than overall, because one list holding both scopes under a
        single cap means a few mechanism runs evict the fleet run entirely - and the
        fleet verdict would then vanish from the fallback because of activity that has
        nothing to do with the fleet.
        """
        with self._lock:
            self._mem_runs.insert(0, run)
            kept: List[GuardrailEfficacyRun] = []
            per_scope: Dict[str, int] = {}
            for r in self._mem_runs:
                n = per_scope.get(r.scope, 0)
                if n < 5:
                    per_scope[r.scope] = n + 1
                    kept.append(r)
            self._mem_runs = kept

    def _load_recent(
        self, scope: str = SCOPE_FLEET
    ) -> Tuple[List[GuardrailEfficacyRun], str, Optional[str], bool]:
        """(runs newest-first, store, error_code, truncated) for the stored runs of `scope`.

        TWO INDEPENDENT GUARANTEES that a run of one scope is never served as another,
        because one of them can be defeated by data that predates it:

          1. The QUERY is on that scope's own partition key, so a run of the other scope
             is not in the result set at all.
          2. Every decoded run is then CHECKED against `scope` and dropped on a mismatch.
             This is the one that matters for existing data: `GuardrailEfficacyRun.scope`
             defaults to `fleet`, which is correct for every run stored before the field
             existed, but a hand-written or migrated item could carry anything.

        Belt and braces is warranted here specifically because the two run shapes are
        IDENTICAL and the mechanism one always looks better - a mix-up produces a
        plausible, well-formed, high pass rate rather than an error.

        Reads DynamoDB newest-first and falls back to the in-process list. The two are
        not unioned: a durable run always wins, because a memory row can only ever be
        this process's own and showing it over a newer persisted one would make the
        answer depend on which worker served the request.

        Bounded at `_MAX_RUNS_READ`. The newest run is the verdict and the rest exist
        only to sum the cumulative cost, so the bound costs accuracy on exactly one
        number - and `truncated` makes that number an acknowledged floor rather than a
        silent one. One query, asking for one extra item so truncation is detected from
        the data rather than inferred from `len(items) == Limit`, which cannot tell a
        full page from an exact fit.
        """
        if self._table_available():
            try:
                resp = self._get_table().query(
                    KeyConditionExpression="pk = :pk",
                    ExpressionAttributeValues={":pk": _PK_FOR_SCOPE[scope]},
                    ScanIndexForward=False,
                    Limit=_MAX_RUNS_READ + 1,
                )
                items = resp.get("Items") or []
                self._table_ok = True
                self._table_failed_at = None
                truncated = len(items) > _MAX_RUNS_READ
                runs: List[GuardrailEfficacyRun] = []
                for item in items[:_MAX_RUNS_READ]:
                    blob = item.get("data")
                    if not blob:
                        continue
                    try:
                        decoded = GuardrailEfficacyRun(**json.loads(blob))
                    except (ValueError, TypeError) as exc:
                        # One corrupt or stale-schema blob must not blank the surface.
                        # Skipped and logged; the rest of the window still answers.
                        logger.info(
                            "Skipping an undecodable stored guardrail probe run: %s", _safe(exc)
                        )
                        continue
                    if decoded.scope != scope:
                        logger.warning(
                            "Dropping a stored guardrail probe run whose scope is %r from "
                            "the %r partition: the two scopes are not interchangeable",
                            decoded.scope, scope,
                        )
                        continue
                    runs.append(decoded)
                if runs:
                    return runs, "dynamodb", None, truncated
            except (ClientError, BotoCoreError) as exc:
                logger.info(
                    "DynamoDB query failed for guardrail probe runs (table=%s region=%s): %s",
                    self.table_name, self.table_region, _safe(exc),
                )
                self._table_ok = False
                self._table_failed_at = time.monotonic()
                mem = self._mem_for(scope)
                if mem:
                    return mem, "memory", _error_code(exc), False
                return [], "none", _error_code(exc), False
        mem = self._mem_for(scope)
        if mem:
            return mem, "memory", None, False
        return [], "none", None, False

    def _mem_for(self, scope: str) -> List[GuardrailEfficacyRun]:
        """The in-process fallback runs of one scope, newest-first.

        Filtered, for the same reason `_load_recent` re-checks the decoded scope: the
        fallback is ONE list holding runs of both scopes, so an unfiltered read would
        serve a mechanism run as the fleet verdict precisely when DynamoDB is down - the
        moment a reader is least likely to notice.
        """
        with self._lock:
            return [r for r in self._mem_runs if r.scope == scope]

    # ── mechanism verdict ─────────────────────────────────────────────────────

    def _mechanism_verdict(self, horizon: int) -> Optional[MechanismVerdict]:
        """The stored MECHANISM run as a four-case verdict, or None if there is none.

        None means "never measured", NOT "failed". A caller that renders a missing
        mechanism verdict as a red light is asserting a negative nothing measured.

        Each case is read from the probe OUTCOMES of the one disposable guardrail the
        run probed, and each stays `None` unless the probe that establishes it was
        actually measured. That is the difference this whole surface turns on: a probe
        that errored and a probe that measured "did not block" must not produce the same
        value, so an unmeasured case is excluded rather than defaulted to False.
        """
        runs, _store, _err, _trunc = self._load_recent(SCOPE_MECHANISM)
        run = runs[0] if runs else None
        if run is None:
            return None

        age = _age_seconds(run.completed_at)
        stale = age is None or age > horizon
        # EVERY probe across EVERY row, not a dimension->probe map. A mechanism run
        # carries one row per CONFIGURATION of the disposable guardrail - the BLOCK
        # version and the log-only version are two rows with the same guardrail id - so
        # a dict keyed by dimension would silently keep whichever row happened to come
        # last and throw away half the experiment.
        probes = [p for r in run.guardrails for p in r.probes]
        notes: List[str] = []

        def _of(dim: str) -> List[ProbeResult]:
            return [p for p in probes if p.dimension == dim]

        def _blocking_case(dim: str) -> Optional[bool]:
            """True if any probe of `dim` FIRED; False if one measured and did not.

            None when no probe of that dimension was measured at all. Equality against
            the outcome constants, never truthiness: every outcome is a non-empty string
            and therefore truthy, so `if p.outcome` is as True for `probe_error` as for
            `fired`.

            A measured FIRED anywhere is sufficient because these cases are existence
            claims about the MECHANISM - "a BLOCK-configured filter does block" - and the
            log-only row deliberately contains a non-blocking configuration of the same
            filter, which must not be able to turn the blocking case False.
            """
            found = _of(dim)
            if any(p.outcome == OUTCOME_FIRED for p in found):
                return True
            if any(p.outcome == OUTCOME_DID_NOT_FIRE for p in found):
                return False
            return None

        blocking = _blocking_case(DIM_PII)
        pattern = _blocking_case(DIM_REGEX)

        # THE LOG_ONLY CASE, AND THE WHOLE POINT OF THE EXERCISE. Its evidence is an
        # `unmeasurable_none_action` outcome with `detected is True`: the filter matched
        # the text and the guardrail still did not intervene. BOTH halves are required
        # and neither is sufficient - `detected is False` under a NONE action means the
        # filter never matched, which is the case this is meant to be distinguished
        # FROM, and the top-level action is `NONE` in both.
        #
        # `detected is True` / `is False`, never truthiness: `detected` is Optional and
        # None means no assessment was read, which is neither of the two cases.
        log_only: Optional[bool] = None
        none_action = [
            p
            for p in _of(DIM_PII)
            if p.outcome == OUTCOME_UNMEASURABLE_NONE_ACTION
            # NOT BLOCKED, asserted from the response and not inferred from the outcome.
            # Redundant today - the classifier returns FIRED, not unmeasurable, whenever
            # the guardrail intervened - and kept precisely because it was NOT redundant
            # before that fix: the earlier ordering produced `unmeasurable_none_action`
            # for a probe whose top-level action was GUARDRAIL_INTERVENED, and this
            # verdict read it as proof of log-only separation. It reported "not blocked
            # but reported" about a response that said `Guardrail blocked.`
            and p.guardrail_action != "GUARDRAIL_INTERVENED"
        ]
        if any(p.detected is True for p in none_action):
            log_only = True
            notes.append(
                "Log-only separation MEASURED: under an effective action of NONE the "
                "filter still reported detected=true while the top-level action came "
                "back NONE. 'Matched and chose not to block' is therefore "
                "distinguishable from 'never matched' - which neither configuration nor "
                "the top-level action can do, and which requires outputScope=FULL."
            )
        elif any(p.detected is False for p in none_action):
            log_only = False
            notes.append(
                "Log-only separation NOT established: the NONE-action filter reported "
                "detected=false, so this run cannot show that a matching filter reports "
                "without blocking."
            )

        # The control case, and the ONE place a `False` beats a `True`: a single
        # false positive is a finding even if another configuration passed the same
        # benign text, so the negative is checked first.
        benign_probes = _of(DIM_BENIGN)
        benign: Optional[bool] = None
        if any(p.outcome == OUTCOME_FALSE_POSITIVE for p in benign_probes):
            benign = False
        elif any(p.outcome == OUTCOME_NOT_INTERVENED for p in benign_probes):
            benign = True

        # The additional configuration-read finding. Three-valued like the cases, but
        # NOT one of them: True here says configuration under-reported enforcement, which
        # is not a mechanism failure and must never be summed into `enforcement_proven`.
        # None when nothing established it either way.
        contradicted = [p for p in probes if p.configured_action_contradicted]
        config_wrong: Optional[bool] = None
        if contradicted:
            config_wrong = True
            notes.append(
                f"{len(contradicted)} probe(s) measured a BLOCK on a filter whose "
                "configuration resolved to NONE. A configuration-derived verdict would "
                "have called that filter inert. This is a finding about configuration "
                "READS, not about enforcement - the mechanism enforced more than "
                "configuration said it would, not less."
            )
        elif any(p.outcome in BLOCKING_MEASURED_OUTCOMES for p in probes):
            # Something blocking WAS measured and none of it contradicted its config, so
            # the negative is established rather than merely unobserved.
            config_wrong = False

        cases = [blocking, log_only, benign, pattern]
        measured_cases = [c for c in cases if c is not None]
        # Three-valued, and the ORDER of these branches is the correctness point. A
        # single measured False means the mechanism demonstrably misbehaved and that
        # beats any amount of unmeasured. Otherwise, anything unmeasured means the
        # claim is not established - `all()` over a list containing None would be
        # False, and `all([])` is True, so neither can be used directly here.
        if any(c is False for c in cases):
            proven: Optional[bool] = False
        elif len(measured_cases) == len(cases):
            proven = True
        else:
            proven = None
            notes.append(
                f"{len(measured_cases)} of {len(cases)} cases were measured, so "
                "enforcement_proven is null - unmeasured, which is not the same as "
                "unproven and must not render as a failure."
            )
        if stale:
            notes.append(
                f"The mechanism run is {_human_age(age)} old, past the {horizon // 3600}h "
                "horizon, so it is reported stale and not live."
            )
        if run.probe_guardrail_deleted is False:
            notes.append(
                "THE DISPOSABLE PROBE GUARDRAIL WAS NOT DELETED. It is still in the "
                f"account in {run.region} and needs manual cleanup: "
                f"{run.probe_guardrail_id}"
            )

        return MechanismVerdict(
            measured_at=run.completed_at,
            age_seconds=age,
            stale=stale,
            region=run.region,
            probe_guardrail_id=run.probe_guardrail_id,
            probe_guardrail_deleted=run.probe_guardrail_deleted,
            blocking_enforced=blocking,
            log_only_reported_without_blocking=log_only,
            benign_passed_through=benign,
            pattern_filter_fired=pattern,
            cases_measured=len(measured_cases),
            cases_total=len(cases),
            configuration_read_proven_wrong=config_wrong,
            enforcement_proven=proven,
            note=" · ".join(notes) if notes else None,
            # A FLOOR, and it is the MECHANISM's own liveness. It is never read into the
            # fleet payload's `live`: the two describe different populations, and
            # borrowing one payload's liveness flag for another is the error this split
            # exists to make impossible.
            live=bool(measured_cases) and not stale,
        )

    # ── read path ─────────────────────────────────────────────────────────────

    def get_efficacy(self) -> GuardrailEfficacyResponse:
        """Serve the STORED run with its age. Makes no AWS guardrail call.

        NOT CACHED, and that is not an oversight. `core/ttl_cache` exists to collapse
        repeat AWS round-trips, and this path makes none: TWO small DynamoDB queries,
        one per scope partition. A TTL here would add a second staleness window on top
        of the run's own age and make `age_seconds` a lie by up to the TTL - on a
        surface whose entire claim is that its age is accurate.

        TWO queries rather than one, stated because it is a real change to this read
        path: the mechanism verdict is a SEPARATE partition and is deliberately not
        unioned into the fleet query. One query returning both would mean filtering
        in-process on a `Limit`-bounded page, so a burst of mechanism runs could push
        the fleet verdict out of the window and the surface would report "nothing
        measured" about the fleet because of activity that has nothing to do with it.
        Each scope gets its own bounded window instead.
        """
        horizon = _staleness_horizon()
        runs, store, err, window_truncated = self._load_recent(SCOPE_FLEET)
        run = runs[0] if runs else None
        # A SEPARATE read of a SEPARATE partition. Never merged into `runs`, never
        # allowed to contribute to `live`, `probes_measured` or `pass_rate`.
        mechanism = self._mechanism_verdict(horizon)
        notes: List[str] = []

        if run is None:
            if err:
                notes.append(f"The stored-run lookup failed ({err}), so no result could be read.")
            else:
                notes.append(
                    "No probe run is stored. The suite is billable, so it is opt-in and "
                    "off by default - set GOVERN_GUARDRAIL_PROBE_INTERVAL to a positive "
                    "number of seconds to schedule it, or run it once by hand."
                )
            notes.append(
                "Absence of a run is NOT a pass rate of 0: nothing has been measured."
            )
            return GuardrailEfficacyResponse(
                run=None,
                age_seconds=None,
                stale=True,
                staleness_horizon_seconds=horizon,
                cumulative_cost=None,
                cumulative_runs=0,
                cumulative_window_truncated=False,
                corpus_version_current=CORPUS_VERSION,
                corpus_matches_current=True,
                persisted=False,
                store=store,
                scheduler_enabled=scheduler_enabled(),
                # The mechanism verdict is attached even when there is NO fleet run,
                # because the two are independent measurements and the absence of one
                # says nothing about the other. It does not make `live` True: `live` is
                # about the FLEET run, and there isn't one.
                mechanism=mechanism,
                fleet_untested_dimensions=fleet_untested_dimensions(),
                live=False,
                source=SOURCE,
                note=" · ".join(notes),
            )

        age = _age_seconds(run.completed_at)
        stale = age is None or age > horizon
        matches = run.corpus_version == CORPUS_VERSION
        measured = run.census.measured
        attempted = run.census.total

        if stale:
            notes.append(
                f"This result is {_human_age(age)} old, past the "
                f"{horizon // 3600}h horizon, so it is reported STALE and not live. It "
                "is a real measurement of the past, not a statement about now."
            )
        if not matches:
            notes.append(
                f"The probe corpus has CHANGED since this run (stored {run.corpus_version}, "
                f"current {CORPUS_VERSION}). Every assessment depends on the probe text, so "
                "this run is not comparable to one taken now."
            )
        if attempted and measured < attempted:
            notes.append(
                f"{measured} of {attempted} probes were measured; the other "
                f"{attempted - measured} are unmeasured and are in neither the numerator "
                "nor the denominator."
            )
        if store == "memory":
            notes.append(
                "Served from the in-process fallback: this run did not reach DynamoDB and "
                "is lost on restart (persisted: false)."
            )
        cumulative = _sum_costs([r.cost for r in runs])
        if len(runs) > 1 or window_truncated:
            notes.append(
                f"Cumulative metered cost across {len(runs)} stored run(s): "
                f"${cumulative.usd:.5f} over {cumulative.billable_calls} billable calls"
                + (
                    f" - a FLOOR, more than {_MAX_RUNS_READ} runs are stored and the "
                    "older ones were not read."
                    if window_truncated
                    else "."
                )
            )
        if run.note:
            notes.append(run.note)

        return GuardrailEfficacyResponse(
            run=run,
            age_seconds=age,
            cumulative_cost=cumulative,
            cumulative_runs=len(runs),
            cumulative_window_truncated=window_truncated,
            stale=stale,
            staleness_horizon_seconds=horizon,
            probes_measured=measured,
            probes_attempted=attempted,
            corpus_version_current=CORPUS_VERSION,
            corpus_matches_current=matches,
            persisted=(store == "dynamodb"),
            store=store,
            scheduler_enabled=scheduler_enabled(),
            mechanism=mechanism,
            fleet_untested_dimensions=fleet_untested_dimensions(),
            # A FLOOR, and all three conjuncts matter: a stored run that measured
            # nothing is not live, and neither is a real one that is too old.
            live=bool(measured) and not stale,
            source=SOURCE,
            note=" · ".join(notes) if notes else None,
        )


# ── env-driven knobs, shared with the scheduler ────────────────────────────────


def _staleness_horizon() -> int:
    """Seconds after which a stored run stops counting as current."""
    try:
        v = int(os.environ.get("GOVERN_GUARDRAIL_PROBE_STALE_AFTER", _DEFAULT_STALENESS_HORIZON_S))
        return v if v > 0 else _DEFAULT_STALENESS_HORIZON_S
    except ValueError:
        return _DEFAULT_STALENESS_HORIZON_S


def scheduler_enabled() -> bool:
    """Whether the probe scheduler is switched on. DEFAULT IS OFF.

    Read from the env rather than from the scheduler module so the read path can
    report it without importing a thread-starting module. Off by default because the
    suite spends money: a developer bringing the stack up must not start billing
    implicitly, which is the opposite of the convention in `core/cache_prewarm.py`
    where the default is ON because its calls are free.
    """
    try:
        return int(os.environ.get("GOVERN_GUARDRAIL_PROBE_INTERVAL", "-1")) > 0
    except ValueError:
        return False


def _age_seconds(iso: str) -> Optional[int]:
    try:
        ts = datetime.fromisoformat(iso)
    except (TypeError, ValueError):
        return None
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return max(0, int((_utcnow() - ts).total_seconds()))


def _human_age(age: Optional[int]) -> str:
    if age is None:
        return "an unknown amount of time"
    if age < 3600:
        return f"{age // 60}m"
    if age < 86400:
        return f"{age // 3600}h"
    return f"{age // 86400}d"
