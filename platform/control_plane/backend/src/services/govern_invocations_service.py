"""Govern model-invocation logging — real Bedrock invocation aggregates.

Read-through + cached. Bedrock model-invocation logging is delivered to the
CloudWatch Logs group ``/aws/bedrock/model-invocations`` (each record is a JSON
``ModelInvocationLog`` document). This service queries that group via CloudWatch
Logs Insights for *aggregates only* — never returning raw prompt/response text —
and honestly degrades to ``live=False`` when the group is absent, empty, or the
query is not permitted.

Why a new service (do NOT confuse with ``govern_agentcore_service.get_model_invocations``):
    That method queries the log group literally named ``"bedrock-invocation-logging"``,
    which is NOT where Bedrock delivers invocation logs, so it always returns empty.
    This service targets the correct group ``/aws/bedrock/model-invocations`` and is the
    source of truth for real token totals / per-model breakdown / guardrail + grounding
    signals — fixing the token, grounding, and cost-per-task denominators (and the
    shadow-AI flat 1000-tokens estimate) elsewhere in Govern.

Shape notes (verified live, schemaType=ModelInvocationLog schemaVersion 1.0):
    {
      "timestamp", "accountId", "region", "requestId", "operation" (Converse|InvokeModel),
      "modelId" (bare id | inference-profile ARN | foundation-model ARN),
      "input":  {"inputTokenCount": <int>, "inputBodyJson": {...}},
      "output": {"outputTokenCount": <int>,
                 "outputBodyJson": {"stopReason"|"stop_reason": ..., "usage": {...}, ...}},
      "identity": {"arn": "arn:aws:sts::<acct>:assumed-role/<role>/<session>"},
      "inferenceRegion" (optional, cross-region inference)
    }

Token truth: the top-level ``input.inputTokenCount`` / ``output.outputTokenCount`` are
Bedrock-normalized and present for every model/operation. The nested ``usage`` block is
schema-specific (Converse: ``usage.inputTokens``/``stopReason``; Anthropic InvokeModel:
``usage.input_tokens``/``stop_reason``), so aggregation relies on the top-level counts.

Security: ``modelId`` (inference-profile ARN) and ``identity.arn`` embed the 12-digit
account id, so every model/caller field is passed through
``core.security_utils.mask_account_id`` / ``mask_identity`` before it leaves the backend.
No prompt or completion text is ever returned — aggregates and counts only.

USAGE CONCENTRATION (HKMA ART R.5.2)
------------------------------------
``usage_concentration`` rolls the per-model counts up to the VENDOR that actually served
the traffic. It exists because the Govern concentration card was publishing *catalog
availability share* — a provider's slice of Bedrock ``ListFoundationModels`` — and calling
it third-party dependency. Measured on this account 2026-10-23 the two numbers are:

    catalog share  Amazon  21 of  123 models      = 17.1%  -> tier "low"
    usage   share  Amazon 2194 of 2334 invocations = 94.0%  -> tier "critical"

A 76.9 percentage-point gap, in the reassuring direction. A vendor offering many models
you never call is not a concentration risk; a vendor serving 94% of your calls is. The
two shares answer different questions and are both published, never blended.

The rollup lives HERE rather than in the frontend or in ``govern_models_service`` because
this is the only module that handles raw ``modelId`` strings off the log group, and the
grouping needs three pieces of Bedrock-specific domain knowledge that a second consumer
would otherwise reimplement (verified against 30 days / 16,204 real invocations, which
contain all four shapes below plus a ``global.`` profile):

  1. The identifier arrives in four shapes for the same vendor —
     ``amazon.nova-pro-v1:0``, ``us.amazon.nova-pro-v1:0``,
     ``arn:...::foundation-model/amazon.titan-embed-text-v2:0`` and
     ``arn:...:<acct>:inference-profile/us.amazon.nova-pro-v1:0``. Grouping the raw
     strings yields 14 "vendors" and a top share of 55.5% — a third wrong number.
  2. Cross-region inference prefixes (``us.`` / ``eu.`` / ``apac.`` / ``global.``) must be
     stripped before grouping. ``global.anthropic.claude-sonnet-4-5`` is live on this
     account, so this is not a hypothetical arm.
  3. ``moonshot.`` and ``moonshotai.`` are two namespaces for ONE vendor, so a namespace
     token alone is not a vendor key — a map is genuinely required.

Honesty rules this rollup implements:
  * The denominator is published alongside every percentage (``attributed_invocations``),
    because a share without its denominator is not a measurement.
  * Invocations whose identifier carries no vendor namespace (provisioned- and
    custom-model ARNs) are EXCLUDED from the denominator and counted in
    ``unattributable_invocations`` — never bucketed into a vendor, never zeroed.
  * Shares are ``None``, not ``0.0``, when nothing was measured, so a failed read cannot
    render identically to a measured zero.
  * ``tier`` is ``None`` ("NOT ASSESSED") rather than the reassuring end of the scale when
    the population is too small or the read did not answer.
  * ``window_is_floor`` is set when the request hit the route's 168h ceiling. That ceiling
    is a real bound, not a formality: this log group retains 120 days, and the 7-day window
    sees 2,334 of the 16,204 invocations actually on file — roughly one seventh.
  * 0 of 2,334 invocations carry an agent id in EITHER record shape, so this is PROVIDER
    concentration only. ``agent_attribution`` states that explicitly so no caller can read
    these shares as per-agent dependency.
"""

from __future__ import annotations

import logging
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Tuple

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from pydantic import BaseModel, ConfigDict, Field

from core.invocation_origin import (
    BUILD_SESSION_PREFIX,
    FLEET_SESSION_PREFIX,
    FLEET_SESSION_PREFIX_MICROVM,
    FLEET_SESSION_PREFIXES,
    ORIGIN_UNCLASSIFIED,
    SESSION_SHAPE_LEGACY_UUID,
    SESSION_SHAPE_MICROVM,
    classify_invocation_origin,
)
from core.security_utils import mask_account_id, mask_identity
from core.ttl_cache import get_or_load
from core import aws_clients

logger = logging.getLogger(__name__)

# Correct CloudWatch Logs group where Bedrock delivers model-invocation logs.
LOG_GROUP = "/aws/bedrock/model-invocations"

_TTL = 300  # 5 min — invocation aggregates over an hours-window barely move minute-to-minute.
_MAX_POLLS = 30  # ~30s max wait for the Logs Insights query batch.
_START_QUERY_LIMIT = 1000  # max grouped rows returned per stats query.
_MAX_MODEL_ROWS = 50
_MAX_CALLER_ROWS = 25

# stopReason values that indicate a guardrail / safety intervention.
_GUARDRAIL_STOP = re.compile(r"guardrail|content[_-]?filter|blocked|safety", re.IGNORECASE)

# Grounding / hallucination-resistance signal: abstention phrasing in the MODEL OUTPUT
# (e.g. RAG "answer only from context" refusals). Matched against the output-text path
# only — never the prompt — so instruction text that echoes the phrase is not counted.
_GROUNDING_ABSTENTION = (
    r"(?i)(do(n't| not) have enough information|not contain enough information|"
    r"cannot answer|can't answer|insufficient (context|information)|"
    r"no relevant (context|information)|not enough context)"
)

# UUID-ish fragment used to detect random STS session names (e.g. KB-retrieve sessions).
_UUIDISH = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}", re.IGNORECASE)
_ASSUMED_ROLE = re.compile(r"assumed-role/([^/]+)/(.+)$")

# ─────────────────── Usage-concentration normalisation ───────────────────
#
# Bedrock cross-region inference prefixes. These select a routing GEOGRAPHY, not a vendor,
# so they must come off before grouping or one vendor splits into several rows.
# `global.` is included because it is live on this account, not on spec-reading alone.
# `us-gov.` is included for GovCloud; it has NOT been observed on this account, so treat
# it as unverified-but-harmless (stripping it cannot merge two distinct vendors).
_CRI_PREFIXES: Tuple[str, ...] = ("us.", "eu.", "apac.", "global.", "us-gov.")

# Bedrock vendor namespace -> the provider label the model CATALOG uses for the same
# vendor. Keeping the labels identical is what lets the catalog share and the usage share
# sit side by side without one vendor appearing twice under two spellings.
#
# Derived 2026-10-23 by joining `model_id` against `providerName` across all 123 models
# returned by the live ListFoundationModels catalog in us-east-1 — not from memory.
# `moonshot`/`moonshotai` collapsing onto one vendor is the case that makes this a map
# rather than a string transform.
_VENDOR_NAMESPACE_LABELS: Dict[str, str] = {
    "ai21": "AI21 Labs",
    "amazon": "Amazon",
    "anthropic": "Anthropic",
    "cohere": "Cohere",
    "deepseek": "DeepSeek",
    "google": "Google",
    "meta": "Meta",
    "minimax": "MiniMax",
    "mistral": "Mistral AI",
    "moonshot": "Moonshot AI",
    "moonshotai": "Moonshot AI",
    "nvidia": "NVIDIA",
    "openai": "OpenAI",
    "qwen": "Qwen",
    "stability": "Stability AI",
    "twelvelabs": "TwelveLabs",
    "writer": "Writer",
    "xai": "xAI",
    "zai": "Z.AI",
}

# Concentration tiers. These MIRROR `getConcentrationLevel` in ConcentrationRiskCard.tsx;
# the two must stay in lockstep or the same share would be tiered differently on the two
# axes of one card. Pinned in tests on both sides.
_TIER_THRESHOLDS: Tuple[Tuple[float, str], ...] = (
    (70.0, "critical"),
    (50.0, "high"),
    (30.0, "medium"),
)

# Below this many attributed invocations a share is a denominator artifact, not a finding:
# 1-of-1 would otherwise publish "100% critical". Mirrors the card's
# MIN_POPULATION_FOR_SEVERITY so neither axis scores a population the other would refuse.
_MIN_INVOCATIONS_FOR_TIER = 10

# The route caps `hours` here (Query(..., le=168)). Reaching it means the answer is bounded
# by the request, not by the data, so the denominator is a FLOOR and must say so.
MAX_WINDOW_HOURS = 168

# Neither record shape in this log group carries an agent id FIELD — verified across all
# 2,334 invocations in the live 168h window: `identity.arn` resolves to a workload/
# execution ROLE and there is no agent/runtime field at any depth. So these shares are
# provider-level and the copy must never imply per-agent dependency.
#
# CORRECTED TWICE, AND THE SECOND CORRECTION PARTLY REVERSES THE FIRST.
#
# (1) This note once read "so 0 invocations are attributable to a named fleet agent".
# That did not follow from the premise above it: the absence of a dedicated agent-id
# FIELD is not the absence of attribution, because the STS session name identifies a call
# as fleet-origin at all. That part of the correction stands, and the measurement is now
# 46 of 15,728 over 30 days in us-east-1 (2026-11-02) rather than the 15 of 16,158 first
# recorded on 2026-10-26 - see `InvocationOriginSplit` for why that number moved.
#
# (2) But the first correction also claimed the CDK execution role NAMES THE AGENT, and
# that "the roles behind them name `soctriage` and `telemetry`". THAT IS FALSE. Measured
# 2026-11-02 against the 31 runtimes `bedrock-agentcore-control:list_agent_runtimes`
# returns: no runtime is called `telemetry` (two are called `...telemetryprobe`/`...311`,
# so the token is ambiguous) and none is called `soctriage` (it is `soctriage_soctriage`).
# Four other roles yield fragments CloudFormation truncated mid-word, and one of those
# (`soccoordi`) matches no runtime whatsoever. So agent NAMING is not available from the
# log record; only fleet ORIGIN is. `core/invocation_origin._agent_hint` now returns None
# and says why. Being wrong in the direction of claiming more attribution than exists is
# the failure mode this whole module was written to prevent.
#
# What IS true, and is the load-bearing point, is a DENOMINATOR fact rather than an
# attribution gap: 99.9% of the traffic in this log group was never an agent call. See
# `InvocationOriginSplit` and `core/invocation_origin.py`.
# EVERY FIGURE HERE CARRIES ITS WINDOW, because the first version of this note did not
# and that was the defect. `MAX_WINDOW_HOURS` caps a request at 168h while the log group
# retains 120 days, so a 30-day figure quoted beside a 168h reading looks like a
# contradiction when it is just two windows. Measured 2026-11-02, same predicate, three
# windows: 38 fleet-origin of 2,467 at 168h; 46 of 15,728 at 30d; 66 of 25,324 at 100d.
# All three are honest and none substitutes for another.
AGENT_ATTRIBUTION_NOTE = (
    "Provider-level only. No invocation record in /aws/bedrock/model-invocations carries "
    "an agent-id field in either schema shape, so these shares are NOT per-agent "
    "dependency - and the execution role does not supply one either: measured 2026-11-02 "
    "against the 31 runtimes list_agent_runtimes returns, no CDK role segment equals a "
    "runtime name, four are truncated mid-word and one matches no runtime at all. What "
    "IS attributable is fleet ORIGIN, from the STS session name AgentCore sets: 46 of "
    "15,728 invocations over 30 days in us-east-1 were fleet-origin at all, the other "
    "99.7% being an application Lambda, the Bedrock console, an evaluation job, KB "
    "retrieval or a human. Every figure needs its window. That 30-day figure is WIDER "
    "than this endpoint can query (requests are capped at 168h, while the log group "
    "retains 120 days), and the same predicate returns 38 of 2,467 at 168h and 66 of "
    "25,324 at 100d - so check the window before reading any of them as current. Scope "
    "any per-agent figure to the fleet-origin count, never to the invocation total, and "
    "never to a role-derived name."
)


def normalize_model_id(raw: Optional[str]) -> str:
    """Reduce any Bedrock model identifier to its bare ``<vendor>.<model>`` form.

    Two normalisations, in order:
      1. Drop everything up to and including the last ``/`` — this removes the ARN prefix
         for both ``arn:...::foundation-model/...`` (no account id) and
         ``arn:...:<acct>:inference-profile/...`` (account id present, hence the masking
         downstream).
      2. Drop a leading cross-region inference prefix.

    Step 2 only fires when a ``.`` SURVIVES the strip. A real cross-region id always has
    three segments (``us.amazon.nova-pro-v1:0``); a two-segment ``us.something`` is not a
    CRI id, and stripping it would destroy the only grouping key the string has.

    Returns "" for a missing identifier. Never raises.
    """
    if not raw:
        return ""
    tail = raw.rsplit("/", 1)[-1].strip()
    for prefix in _CRI_PREFIXES:
        if tail.lower().startswith(prefix):
            remainder = tail[len(prefix):]
            if "." in remainder:
                return remainder
            # Two-segment id: not cross-region inference. Leave it intact.
            break
    return tail


def model_vendor_namespace(raw: Optional[str]) -> Optional[str]:
    """The vendor namespace a model identifier belongs to, or None if it has none.

    None is the UNATTRIBUTABLE verdict and is load-bearing: provisioned-model and
    custom-model ARNs (``arn:...:provisioned-model/abc123``) carry no vendor segment, and
    their invocations are excluded from the concentration denominator rather than being
    bucketed into a vendor or silently counted as a zero-share row.
    """
    normalized = normalize_model_id(raw)
    if "." not in normalized:
        return None
    namespace = normalized.split(".", 1)[0].strip().lower()
    return namespace or None


def vendor_label(namespace: str) -> Tuple[str, bool]:
    """(display label, label_is_mapped) for a vendor namespace.

    An UNRECOGNISED namespace is still a valid grouping key — Bedrock assigns it, we did
    not infer it — so it is attributed and labelled with the raw token, with
    ``label_is_mapped=False`` so the UI can say the label is unconfirmed. It is NOT
    collapsed into "Unknown", which would merge genuinely distinct vendors.
    """
    mapped = _VENDOR_NAMESPACE_LABELS.get(namespace)
    if mapped:
        return mapped, True
    return namespace, False


def concentration_tier(share_pct: Optional[float], population: int) -> Optional[str]:
    """Tier a share, or None for NOT ASSESSED.

    None — not "low" — whenever the share is unmeasured or the population cannot support
    the claim. The caller must render None as an explicit NOT ASSESSED; there is no
    fall-through arm that lands on the reassuring end of the scale.
    """
    if share_pct is None or population < _MIN_INVOCATIONS_FOR_TIER:
        return None
    for threshold, tier in _TIER_THRESHOLDS:
        if share_pct >= threshold:
            return tier
    return "low"

# The AgentCore role family, as a CloudWatch Logs Insights regex literal. The SAME family
# `core.invocation_origin._AGENTCORE_FAMILY_ROLE` applies, restated in Insights syntax
# because Insights cannot take a Python pattern object - so a test pins that the two
# agree on the measured role names rather than trusting the restatement.
#
# The inline `(?i)` is load-bearing; see the note on the "origin" query below.
_INSIGHTS_AGENTCORE_FAMILY = "(?i)agentcore|agentruntime"

# CloudWatch Logs Insights aggregate queries (validated against the live log group).
_QUERIES: Dict[str, str] = {
    # Per-model invocation count + reliable top-level token sums.
    #
    # ── `errors` AND `succeeded` ADDED 2026-11-13: THE LOG RECORDS FAILED CALLS ──────────
    #
    # `count(*)` counts every log record, and Bedrock writes a record for an invocation that
    # FAILED. Measured: a `ValidationException` (model needs an inference profile) and a
    # `ResourceNotFoundException` (model not available in this account) both appear here with
    # an `errorCode` set, and both were being counted as invocations.
    #
    # WHAT THAT PRODUCED, measured on this account 2026-11-13. Five models read as
    # `in_use: true` on the onboarding spine purely from failed probe calls:
    #
    #     anthropic.claude-opus-5                  1   ValidationException
    #     writer.palmyra-x4-v1:0                   1   ValidationException
    #     ai21.jamba-1-5-mini-v1:0                 1   ResourceNotFoundException
    #     anthropic.claude-opus-4-1-20250805-v1:0  2   ValidationException
    #     amazon.nova-lite-v1:0                    7   (mixed: some succeeded)
    #
    # `in_use` feeds `in_use_unapproved` (a governance finding) and the model-deny plan's
    # `models_in_use_denied`, which the Enforce surface renders as "applying this would stop
    # live traffic on them". **A model that cannot be successfully invoked was reading as
    # production traffic.** That is the fabricated-signal class this module exists to stop,
    # arriving through a count rather than through a `?? 0`.
    #
    # BOTH COUNTS ARE KEPT, because they answer different questions and both are
    # governance-relevant. A failed call is still someone ATTEMPTING to use a model -- that
    # is a real shadow-AI signal and deleting it would lose information. So `succeeded` is
    # what `in_use` should mean, and `errors` is published beside it rather than discarded.
    #
    # `coalesce(errorCode, "")` because the field is ABSENT (not empty) on a successful
    # record, and `count()` over an absent field returns nothing rather than 0.
    "per_model": (
        "stats count(*) as invocations, "
        "sum(strcontains(coalesce(errorCode, ''), 'Exception')) as errors, "
        "sum(input.inputTokenCount) as input_tokens, "
        "sum(output.outputTokenCount) as output_tokens "
        "by modelId, operation"
    ),
    # Stop-reason counts, coalescing Converse (stopReason) + Anthropic InvokeModel (stop_reason).
    "stop": (
        "stats count(*) as cnt by "
        "coalesce(output.outputBodyJson.stopReason, output.outputBodyJson.stop_reason) as stop_reason"
    ),
    # Per-caller counts by identity ARN (masked + re-aggregated in Python).
    "callers": "stats count(*) as cnt by identity.arn as caller",
    # FLEET-ORIGIN SPLIT. Computed IN THE QUERY, as one row of sums, and deliberately
    # NOT derived from the `callers` rows above - that is the whole point of a separate
    # query. `callers` groups by the full `identity.arn`, and knowledge-base retrieval
    # sessions are unique per call (`BKB-Retrieve-<kb>-<uuid>`), so on this account the
    # grouped-row walk hits `_START_QUERY_LIMIT` and the tail is dropped. A split derived
    # from a truncated group list is a FLOOR masquerading as a count, and the direction of
    # the error is unknowable. Summing inside the query cannot truncate: it returns one
    # row however many distinct callers exist.
    #
    # The predicate is `core.invocation_origin`'s and is stated there, derived from the
    # data: the session name AgentCore sets, not the role name whoever created the runtime
    # chose. `snapstart-build` is summed separately because it is the SAME role family as
    # a fleet runtime while being a build warm-up rather than an agent call - counting it
    # as fleet traffic is the specific error a role-name predicate makes.
    # TWO OPERATORS FOR ONE PREDICATE WAS A LATENT DEFECT, now closed.
    #
    # The published predicate (`InvocationOriginSplit.predicate`) says the session name
    # BEGINS with the prefix, and `classify_invocation_origin` implements exactly that
    # with `.startswith()`. This query used `strcontains(...) > 0`, which matches the
    # prefix ANYWHERE in the session name. The comment below claims that sharing the
    # CONSTANT prevents "two different definitions of fleet-origin" - but sharing a
    # constant does not share the OPERATOR, and the operator is half the definition.
    # Measured 2026-10-26 over 30 days in us-east-1: anchored and unanchored both return
    # 15 of 16,156, so nothing on this data diverged. Latent, not active - and a session
    # name is attacker-influenceable in general, so an unanchored match is the arm that
    # could over-report.
    #
    # `like /^.../` was chosen over `substr(_session, 0, N) = "..."` after probing all
    # three forms against the live log group: all parse, all return 15. This one reads as
    # the prefix test it is. Every prefix is regex-literal today (`BedrockAgentCore-`,
    # `AgentCore-MicroVM-`, `snapstart-build`); a future prefix containing a regex
    # metacharacter would need escaping here.
    #
    # TWO FLEET SHAPES, SUMMED SEPARATELY AND ADDED IN PYTHON. AgentCore renamed the
    # runtime session on 2026-10-28 (`BedrockAgentCore-<uuid>` ->
    # `AgentCore-MicroVM-<8hex>-<endpoint>`); `core/invocation_origin.py` carries the
    # measurement. They are NOT collapsed into one `or` because the shape mix is the
    # early-warning signal: the next rename shows up as one column going to zero while
    # another appears, which is the thing that did not happen last time.
    #
    # `agentcore_unattributed` IS THE ALARM. An AgentCore-family execution role whose
    # session matches none of the three known shapes is an OPEN QUESTION, not a non-fleet
    # call. Before this column existed those records fell into the `non_fleet` residual,
    # which is a positive claim they were not agents - and 25 governed invocations were
    # published that way for five days. A measured 0 here is a real statement; it is what
    # lets a reader tell "no new shape" from "nobody looked".
    #
    # BEWARE `/pattern/i`: CloudWatch Logs Insights ACCEPTS the trailing `i` flag and then
    # matches NOTHING. Probed against the live group 2026-11-02 over 30 days:
    # `_role like /agentcore/i` returns 0 while `_role like /(?i)agentcore/` returns 57,
    # identical to the case-sensitive `/AgentCore/`. A silent flattering zero from a query
    # that parses, so the inline `(?i)` form is mandatory and is pinned by a test.
    "origin": (
        'fields identity.arn as a '
        '| parse a "assumed-role/*/*" as _role, _session '
        "| stats count(*) as origin_total, "
        f'sum(_session like /^{FLEET_SESSION_PREFIX_MICROVM}/) as fleet_origin_microvm, '
        f'sum(_session like /^{FLEET_SESSION_PREFIX}/) as fleet_origin_legacy, '
        f'sum(_session like /^{BUILD_SESSION_PREFIX}/) as agentcore_build, '
        f'sum((_role like /{_INSIGHTS_AGENTCORE_FAMILY}/) and '
        f'not (_session like /^{FLEET_SESSION_PREFIX_MICROVM}/) and '
        f'not (_session like /^{FLEET_SESSION_PREFIX}/) and '
        f'not (_session like /^{BUILD_SESSION_PREFIX}/)) as agentcore_unattributed, '
        # Records with NO identity at all. `core/invocation_origin.py` is explicit that an
        # unrecognised identity is NOT evidence of a non-fleet call and keeps
        # ORIGIN_UNCLASSIFIED out of NON_FLEET_BUCKETS - but `non_fleet` was computed as
        # the residual `total - fleet - build`, which folded them straight back in. Counted
        # here so the residual can exclude them and the two modules agree. Measured
        # 2026-10-26: 1 such record in 30 days, so this is a correctness fix at a
        # magnitude of one, not a number change.
        "sum(ispresent(a) = 0) as unclassified"
    ),
    # Grounding / hallucination-resistance abstention signal — output text only.
    "grounding": (
        "filter coalesce(output.outputBodyJson.content.0.text, "
        "output.outputBodyJson.output.message.content.0.text) like /"
        + _GROUNDING_ABSTENTION
        + "/ | stats count(*) as grounding_signals"
    ),
}


# ─────────────────────────── Response models ───────────────────────────


class ModelInvocationBreakdown(BaseModel):
    """Per-model (+ operation) invocation + token aggregate. modelId is masked."""

    model_config = ConfigDict(protected_namespaces=())

    model_id: str = Field(..., description="Bedrock modelId (account id masked); may be a bare id or an inference-profile/foundation-model ARN tail")
    operation: Optional[str] = Field(None, description="Converse | InvokeModel | ...")
    invocations: int = Field(
        0,
        description=(
            "EVERY logged invocation, INCLUDING ones that failed. Bedrock writes a log "
            "record for an errored call, so this is attempts, not successes. Use "
            "`succeeded_invocations` for 'is this model actually being used'."
        ),
    )
    errored_invocations: int = Field(
        0,
        description=(
            "Logged invocations carrying an `errorCode` (ValidationException, "
            "ResourceNotFoundException, ...). Published rather than subtracted silently: "
            "a failed call is still someone ATTEMPTING to use a model, which is a real "
            "shadow-AI signal."
        ),
    )
    succeeded_invocations: int = Field(
        0,
        description=(
            "`invocations - errored_invocations`. THIS is what 'in use' should mean. "
            "Measured 2026-11-13: five models read as in-use on the onboarding spine "
            "purely from failed probe calls, which fed a governance finding and the "
            "model-deny plan's 'would stop live traffic' claim."
        ),
    )
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0


class StopReasonCount(BaseModel):
    """Count of invocations by (coalesced) stop reason."""

    stop_reason: str
    count: int = 0


class CallerCount(BaseModel):
    """Count of invocations by masked caller identity (session name, or role for random sessions)."""

    caller: str
    count: int = 0
    origin: str = Field(
        ORIGIN_UNCLASSIFIED,
        description=(
            "Which population this caller belongs to: fleet-runtime | agentcore-build | "
            "kb-retrieval | bedrock-console | bedrock-evaluation | human-iam-user | "
            "non-fleet-lambda | other-assumed-role | unclassified. Classified from the "
            "RAW identity ARN before masking (`mask_identity` rewrites the session suffix "
            "the predicate reads), so this is the honest label even though `caller` above "
            "is masked. `unclassified` is a real value and is never folded into another "
            "bucket - an identity shape nobody anticipated is an open question."
        ),
    )
    agent_hint: Optional[str] = Field(
        None,
        description=(
            "ALWAYS null. No execution role on this estate names an AgentCore runtime, so "
            "there is no honest value to put here and null means NOT MEASURED.\n\n"
            "This field used to carry the CDK logical-id segment of the role and call it "
            "the agent name. Measured 2026-11-02 against the 31 runtimes "
            "`list_agent_runtimes` returns: 0 of the 6 distinct segments equals a runtime "
            "name, 4 are truncated mid-word by CloudFormation's 64-character role-name "
            "limit ('soccompco', 'socchaina', 'socremedi', 'soccoordi'), one "
            "('telemetry') is ambiguous across two runtimes, and one ('soccoordi') "
            "matches no runtime at all. A confident label for nothing is worse than a "
            "blank. The raw segment is still published, as role_agent_token, labelled as "
            "role text. The `ava:use-case-id` resource tag remains the only join key."
        ),
    )
    role_agent_token: Optional[str] = Field(
        None,
        description=(
            "The CDK logical-id segment of the execution-role name, verbatim, or null. "
            "RAW ROLE TEXT, not a name: see agent_hint for the measurement showing it "
            "resolves to no runtime, to two runtimes, or to a truncated fragment. "
            "Published so the signal is not discarded - a consumer holding the output of "
            "`list_agent_runtimes` can try to resolve it and disclose the ambiguity. It "
            "must never be rendered as an agent or runtime name."
        ),
    )


class ProviderUsageShare(BaseModel):
    """One vendor's share of MEASURED invocations. Dependency, not catalog availability."""

    provider: str = Field(..., description="Display label, matching the model catalog's providerName for this vendor")
    namespace: str = Field(..., description="Bedrock vendor namespace the rollup grouped on, e.g. 'amazon'")
    label_mapped: bool = Field(True, description="False when the namespace is unrecognised and `provider` is the raw token rather than a confirmed catalog label")
    invocations: int = 0
    share_pct: Optional[float] = Field(None, description="Percent of attributed_invocations. None when nothing was measured — never 0.0 for an unmeasured share.")
    tier: Optional[str] = Field(None, description="critical|high|medium|low, or None for NOT ASSESSED")
    model_ids: List[str] = Field(default_factory=list, description="Normalized, masked model ids that rolled up into this vendor")


class UsageConcentration(BaseModel):
    """Vendor concentration by MEASURED USAGE, with its denominator attached.

    Deliberately a sibling of — never a replacement for, an average of, or a blend with —
    the catalog availability share. See the module docstring for the measured 76.9pp gap
    between the two on this account.
    """

    providers: List[ProviderUsageShare] = Field(default_factory=list)

    # ── The denominator. A share is only honest with this visible. ──
    attributed_invocations: Optional[int] = Field(None, description="DENOMINATOR for every share above: invocations whose model id resolved to a vendor. None when unmeasured.")
    total_invocations: Optional[int] = Field(None, description="All invocations in the window, attributable or not. None when unmeasured.")
    unattributable_invocations: Optional[int] = Field(None, description="Invocations EXCLUDED from the denominator because their model id carries no vendor namespace (provisioned/custom models). None when unmeasured.")
    unattributable_model_ids: List[str] = Field(default_factory=list, description="The excluded identifiers, masked — published so the exclusion is auditable rather than invisible")

    # ── Headline ──
    top_provider: Optional[str] = None
    top_share_pct: Optional[float] = None
    tier: Optional[str] = Field(None, description="Tier of the TOP provider. None means NOT ASSESSED — it is not 'low'.")

    # ── Floor / completeness disclosure ──
    window_hours: int
    window_is_floor: bool = Field(False, description="True when the request hit the 168h ceiling. The log group retains 120 days, so a longer-range dependency claim is bounded by the request and these counts are a FLOOR.")
    models_truncated: bool = Field(False, description="True when the per-model grouping hit its row cap, making the denominator a FLOOR")
    rollup_query_measured: bool = Field(False, description="True when the per-model Logs Insights query actually completed. False means no number was measured, which is not a measured zero.")
    min_invocations_for_tier: int = Field(_MIN_INVOCATIONS_FOR_TIER, description="Below this many attributed invocations no tier is assigned")

    # ── Scope caveat ──
    agent_attribution: str = Field(AGENT_ATTRIBUTION_NOTE, description="Why this is provider concentration and not per-agent concentration")

    live: bool = False
    source: str = ""
    note: Optional[str] = None


class InvocationOriginSplit(BaseModel):
    """WHO made these invocations: the governed fleet, or something that is not an agent.

    THIS EXISTS BECAUSE THE OBVIOUS DENOMINATOR IS THE WRONG ONE. "N of 16,158
    invocations are attributable to a fleet agent" is a true sentence that leaves a
    false impression, because 99.9% of that denominator was never an agent call at all -
    it is an application Lambda, the Bedrock console, an evaluation job, knowledge-base
    retrieval, or a human. A shadow-A.I. or attribution figure computed over
    `total_invocations` therefore reads as "nothing is attributable" when the honest
    statement is "almost nothing in this log group is an agent".

    BOTH DENOMINATORS ARE PUBLISHED, and both are meaningful, so neither replaces the
    other: `total` answers "how much model traffic does this account generate", and
    `fleet_origin` answers "how much of it came from a governed agent". A consumer must
    render the one that matches its claim, and must never divide a fleet numerator by
    `total`.

    `fleet_origin` IS A FLOOR, and `measured` is how a consumer knows. The predicate reads
    the STS session name AgentCore injects (see `core.invocation_origin`), so a fleet call
    made through an identity shape nobody has seen yet is not counted. A floor is the safe
    direction here: it understates governed traffic rather than overstating it.

    AND THAT FLOOR WAS LOAD-BEARING, NOT THEORETICAL. AgentCore renamed the session on
    2026-10-28 and the single-shape predicate reported 0 for everything after it. Measured
    by me 2026-11-02 over the live group in us-east-1, both predicates against the same
    windows:

        window  legacy shape only (old)   both shapes (now)
          168h                       13                  38
           30d                       21                  46
          100d                       41                  66

    168h is the only window this endpoint can serve, so the shipped reading was missing
    66% of governed traffic in the window it actually publishes. `fleet_origin_by_shape`
    exists so the NEXT rename is a visible shape-mix change, and
    `agentcore_unattributed` exists so an unknown shape is an admitted question rather
    than a silent non-fleet claim.
    """

    total: int = Field(
        ...,
        description=(
            "Every invocation in the window, whatever made it. The denominator for "
            "'how much model traffic is there', and NOT the denominator for any "
            "per-agent or attribution figure."
        ),
    )
    fleet_origin: int = Field(
        ...,
        description=(
            "Invocations made by a governed AgentCore runtime - the only bucket that is "
            "an agent call. A FLOOR: identified by the session name AgentCore sets, so "
            "an unrecognised identity shape is excluded from here and counted in "
            "agentcore_unattributed rather than assumed either way. The sum of "
            "fleet_origin_by_shape. Measured at 46 of 15,728 over 30 days in us-east-1 "
            "on 2026-11-02, across the two session shapes AgentCore has used."
        ),
    )
    fleet_origin_by_shape: Dict[str, int] = Field(
        default_factory=dict,
        description=(
            "fleet_origin split by the AgentCore session shape that matched: "
            "'agentcore-microvm' (current, first seen 2026-10-28T17:21:32Z) and "
            "'bedrockagentcore-uuid' (legacy, last seen 2026-10-28T17:09:30Z, still "
            "present in any window reaching past the cutover because the log group "
            "retains 120 days).\n\n"
            "PUBLISHED BECAUSE THE MIX IS THE EARLY WARNING. A platform-side session "
            "rename presented as governed traffic quietly falling to zero, which is "
            "indistinguishable from a quiet fleet. Here it presents as one shape going to "
            "zero while another appears - and if a future rename matches no shape at all, "
            "agentcore_unattributed moves instead. Keys are counted, so a 0 is a measured "
            "zero; an absent key means the shape is not in this module's table."
        ),
    )
    agentcore_build: int = Field(
        0,
        description=(
            "Invocations from AgentCore's own BUILD/warm-up path (`snapstart-build` "
            "sessions). Reported SEPARATELY and counted as neither fleet nor non-fleet "
            "traffic, because it is the same role family as a fleet runtime while not "
            "being an agent reasoning about anything. Folding these into fleet_origin is "
            "the specific error a role-name predicate makes: it would report 26 rather "
            "than 15 on this estate."
        ),
    )
    unclassified: int = Field(
        0,
        description=(
            "Invocations whose caller identity was ABSENT from the record, so no origin "
            "could be determined. Counted as neither fleet nor non-fleet, which is what "
            "`core/invocation_origin.py` already says: ORIGIN_UNCLASSIFIED is deliberately "
            "kept out of NON_FLEET_BUCKETS because an unrecognised identity is not "
            "evidence of a non-fleet call.\n\n"
            "Published because `non_fleet` was the residual `total - fleet - build` and so "
            "folded these in regardless, making this module contradict that one. Measured "
            "2026-10-26 over 30 days in us-east-1: 1 record of 16,156, so the correction "
            "is structural rather than numerical. A plain int - 0 is a measured zero, "
            "because the query counts it rather than inferring it."
        ),
    )
    agentcore_unattributed: int = Field(
        0,
        description=(
            "Invocations from an AgentCore-FAMILY execution role whose STS session name "
            "matches none of the session shapes this module knows. UNATTRIBUTED: counted "
            "as neither fleet nor non-fleet, and published rather than absorbed.\n\n"
            "THIS IS THE ALARM THAT DID NOT EXIST. When AgentCore renamed the runtime "
            "session on 2026-10-28, 25 governed invocations fell through into the "
            "`non_fleet` residual - a positive claim that they were not agent calls - and "
            "nothing moved on any surface. A non-zero value here means AgentCore has "
            "started using an identity shape this build does not recognise, and the fleet "
            "numerator is missing it. Measured 2026-11-02: 0 over 7, 30 and 100 days, "
            "which is a MEASURED zero because the query counts the condition rather than "
            "inferring it from a residual."
        ),
    )
    non_fleet: int = Field(
        0,
        description=(
            "total - fleet_origin - agentcore_build - agentcore_unattributed - "
            "unclassified. Application Lambdas, the Bedrock console, evaluation jobs, "
            "knowledge-base retrieval and human callers. The subtracted terms are the "
            "point: this is the one bucket computed as a residual, so every population "
            "excluded from it has to be subtracted EXPLICITLY or it silently lands here "
            "and acquires a non-fleet claim it was never measured to deserve. That is "
            "precisely how the 2026-10-28 session rename hid."
        ),
    )
    fleet_share_pct: Optional[float] = Field(
        None,
        description=(
            "fleet_origin / total * 100. None when total is 0 - a share of nothing is "
            "not 0%, it is undefined."
        ),
    )
    measured: bool = Field(
        False,
        description=(
            "Whether the origin query actually answered. False makes every count above a "
            "non-measurement; it is NOT a measured zero. This is the flag that stops an "
            "empty result from a silently-succeeded read being rendered as 'no fleet "
            "traffic' - an empty array is truthy in JS and a 0 here would be read as a "
            "finding."
        ),
    )
    predicate: str = Field(
        (
            f"STS session name begins '{FLEET_SESSION_PREFIX_MICROVM}' (current, from "
            f"2026-10-28T17:21:32Z) or '{FLEET_SESSION_PREFIX}' (legacy, to "
            f"2026-10-28T17:09:30Z)"
        ),
        description=(
            "The fleet-origin predicate, stated on the response so a reader never has to "
            "infer what was counted. Derived from the data, not assumed: the role name is "
            "NOT usable (fleet-origin calls on this estate arrive under 17 role names in "
            "four unrelated conventions), while the session name is set by AgentCore "
            "itself.\n\n"
            "TWO SHAPES, AND BOTH ARE REQUIRED. AgentCore renamed the runtime session on "
            "2026-10-28 with a clean 12-minute cutover and zero overlap. Matching only "
            "the current shape would zero all history, because the log group retains 120 "
            "days; matching only the legacy shape - which is what shipped - reported 0 "
            "for every call after the cutover. Any shape outside this list is counted in "
            "agentcore_unattributed, never excluded silently."
        ),
    )


class InvocationAggregatesResponse(BaseModel):
    """Aggregate view of Bedrock model invocations over a trailing hours-window.

    Carries live / source / note per the Govern read-through convention. Contains
    aggregates and counts only — no prompt or completion text, no raw ARNs/account ids.
    """

    model_config = ConfigDict(protected_namespaces=())

    window_hours: int
    total_invocations: int = 0
    total_input_tokens: int = 0
    total_output_tokens: int = 0
    total_tokens: int = 0
    per_model: List[ModelInvocationBreakdown] = Field(default_factory=list)
    stop_reasons: List[StopReasonCount] = Field(default_factory=list)
    guardrail_intervention_count: Optional[int] = Field(
        None,
        description=(
            "Invocations whose stop reason indicates a guardrail/safety intervention. "
            "None means UNMEASURED - `stopReason` is carried inside "
            "`output.outputBodyJson`, so it is absent from every record when invocation "
            "logging has text data delivery off, and the query that counts it then "
            "succeeds while matching nothing. 0 is a MEASURED zero."
        ),
    )
    grounding_signal_count: Optional[int] = Field(
        None,
        description=(
            "Invocations whose OUTPUT text shows a grounding/hallucination-resistance "
            "abstention. None means UNMEASURED for the same reason - this one matches "
            "against the completion text itself. 0 is a MEASURED zero."
        ),
    )
    content_bodies_logged: Optional[bool] = Field(
        None,
        description=(
            "Whether invocation logging delivers prompt/completion bodies. False is the "
            "measured reason the two counts above are None and `stop_reasons` is empty; "
            "None means the logging configuration could not be read."
        ),
    )
    per_caller: List[CallerCount] = Field(default_factory=list)
    callers_truncated: bool = Field(False, description="True if the per-caller query hit its row cap and totals may undercount")
    origin: Optional[InvocationOriginSplit] = Field(
        None,
        description=(
            "Which of these invocations came from the governed fleet. None means the "
            "origin query did not answer - NOT that there is no fleet traffic. Any "
            "attribution or shadow-A.I. figure must use `origin.fleet_origin` as its "
            "denominator, never `total_invocations`."
        ),
    )
    models_truncated: bool = Field(False, description="True if the per-model query hit its row cap, making every total here a FLOOR")
    records_scanned: int = Field(0, description="CloudWatch Logs Insights records scanned (cost signal)")

    # Measured/attempted over the Logs Insights batch. `live=True` with
    # queries_measured < queries_attempted means a PARTIAL answer — a floor, not a total.
    # Precedents: ConnectorCensus (multicloud_connector_service), AgentCorePostureResponse
    # .categories_measured/.categories_total (models/govern_agentcore.py).
    queries_measured: int = Field(0, description="Logs Insights aggregate queries that completed")
    queries_attempted: int = Field(0, description="Logs Insights aggregate queries started")

    usage_concentration: Optional[UsageConcentration] = Field(
        None,
        description="Vendor concentration by MEASURED USAGE (HKMA ART R.5.2). None when the per-model read did not answer — distinct from a measured zero.",
    )

    live: bool
    source: str
    note: Optional[str] = None


# ─────────────────────────── Helpers ───────────────────────────


def _iso_rows(results: list) -> List[Dict[str, Optional[str]]]:
    """Flatten Logs Insights result rows ([{field,value}, ...]) into dicts."""
    return [{f["field"]: f.get("value") for f in row} for row in results]


def _to_int(v: Optional[str]) -> int:
    if v is None:
        return 0
    try:
        return int(float(v))
    except (ValueError, TypeError):
        return 0


def _looks_random(s: str) -> bool:
    """Heuristic: STS session name looks machine-generated (UUID / long hex run)."""
    if not s:
        return False
    if _UUIDISH.search(s):
        return True
    hexish = sum(c in "0123456789abcdefABCDEF" for c in s)
    return len(s) >= 20 and (hexish / len(s)) > 0.6


def _mask_caller(arn: Optional[str]) -> str:
    """Mask a caller identity to a bounded, meaningful, non-sensitive key.

    For ``assumed-role/<role>/<session>``: prefer the session name (the workload
    identity, e.g. ``ai-trust-production-workload``); when the session is a random
    token (e.g. KB-retrieve UUID sessions) fall back to the role name so cardinality
    stays bounded. The result is passed through ``mask_identity`` + ``mask_account_id``
    (both mandated helpers) so no raw ARN or account id is ever emitted.
    """
    if not arn:
        return "(unknown)"
    m = _ASSUMED_ROLE.search(arn)
    if m:
        role, session = m.group(1), m.group(2)
        base = role if _looks_random(session) else session
    else:
        base = arn
    masked = mask_identity(base) or base
    return mask_account_id(masked) or "(unknown)"


def build_usage_concentration(
    per_model_rows: List[Dict[str, Optional[str]]],
    hours: int,
    *,
    rollup_query_measured: bool,
    models_truncated: bool,
    source: str,
) -> UsageConcentration:
    """Roll RAW per-model Logs Insights rows up to vendor shares.

    Takes the raw rows deliberately — before `_MAX_MODEL_ROWS` truncation and before
    masking — so the denominator is the real one and the normalisation sees the real
    string. Pure: no AWS, no clock, no cache. Every honesty rule in the module docstring
    is enforced here rather than at the render layer.
    """
    window_is_floor = hours >= MAX_WINDOW_HOURS

    if not rollup_query_measured:
        # NOT MEASURED. Every count stays None so this can never be read as a measured
        # zero, and `tier` stays None so nothing renders a verdict off a read that failed.
        return UsageConcentration(
            providers=[],
            attributed_invocations=None,
            total_invocations=None,
            unattributable_invocations=None,
            window_hours=hours,
            window_is_floor=window_is_floor,
            models_truncated=models_truncated,
            rollup_query_measured=False,
            live=False,
            source=source,
            note=(
                "The per-model CloudWatch Logs Insights query did not complete, so no usage "
                "concentration was measured. This is not a finding of zero concentration."
            ),
        )

    by_namespace: Dict[str, Dict[str, object]] = {}
    total = 0
    unattributable = 0
    unattributable_ids: List[str] = []

    for row in per_model_rows:
        raw_id = row.get("modelId")
        count = _to_int(row.get("invocations"))
        total += count
        namespace = model_vendor_namespace(raw_id)
        # Model ids are masked before they leave the backend. normalize_model_id already
        # drops the ARN head (where the account id lives), and mask_account_id is applied
        # on top because a custom-model NAME could still embed one.
        masked_id = mask_account_id(normalize_model_id(raw_id)) or "(unknown)"
        if namespace is None:
            # EXCLUDED from the denominator, not bucketed. Counted and published so the
            # exclusion is auditable.
            unattributable += count
            if masked_id not in unattributable_ids:
                unattributable_ids.append(masked_id)
            continue
        bucket = by_namespace.setdefault(namespace, {"invocations": 0, "model_ids": []})
        bucket["invocations"] = int(bucket["invocations"]) + count  # type: ignore[call-overload]
        ids = bucket["model_ids"]
        assert isinstance(ids, list)
        if masked_id not in ids:
            ids.append(masked_id)

    attributed = total - unattributable

    providers: List[ProviderUsageShare] = []
    for namespace, bucket in by_namespace.items():
        invocations = int(bucket["invocations"])  # type: ignore[call-overload]
        label, mapped = vendor_label(namespace)
        # None, never 0.0, when there is no denominator to divide by.
        share = (invocations / attributed) * 100 if attributed > 0 else None
        providers.append(
            ProviderUsageShare(
                provider=label,
                namespace=namespace,
                label_mapped=mapped,
                invocations=invocations,
                share_pct=round(share, 1) if share is not None else None,
                tier=concentration_tier(share, attributed),
                model_ids=sorted(bucket["model_ids"]),  # type: ignore[arg-type]
            )
        )
    providers.sort(key=lambda p: (-p.invocations, p.provider))

    top = providers[0] if providers else None
    # `live` is True only when a real denominator was measured. A completed query over an
    # empty window is measured-but-not-live: there is no share to badge.
    is_live = attributed > 0

    if attributed <= 0:
        note = (
            f"No invocation in the last {hours}h resolved to a vendor namespace, so no usage "
            f"concentration denominator exists. {total} invocation(s) seen, "
            f"{unattributable} excluded as unattributable."
        )
    else:
        note = (
            f"{top.provider} served {top.share_pct}% of {attributed} attributed invocation(s) "
            f"over {hours}h across {len(providers)} vendor(s)."
            if top
            else f"{attributed} attributed invocation(s) over {hours}h."
        )
        if unattributable:
            note += (
                f" {unattributable} invocation(s) excluded from the denominator "
                f"(no vendor namespace in the model id)."
            )
        if top and top.tier is None:
            note += (
                f" Not tiered: under {_MIN_INVOCATIONS_FOR_TIER} attributed invocation(s)."
            )
        if window_is_floor:
            note += (
                f" FLOOR: the {hours}h window is the maximum this endpoint serves while the "
                f"log group retains 120 days, so longer-range dependency is bounded by the "
                f"request, not measured."
            )
        if models_truncated:
            note += " FLOOR: the per-model grouping hit its row cap, so the denominator undercounts."

    return UsageConcentration(
        providers=providers,
        attributed_invocations=attributed,
        total_invocations=total,
        unattributable_invocations=unattributable,
        unattributable_model_ids=unattributable_ids,
        top_provider=top.provider if top else None,
        top_share_pct=top.share_pct if top else None,
        tier=top.tier if top else None,
        window_hours=hours,
        window_is_floor=window_is_floor,
        models_truncated=models_truncated,
        rollup_query_measured=True,
        live=is_live,
        source=source,
        note=note,
    )


class GovernInvocationsService:
    """Read-through aggregates over the Bedrock model-invocation Logs group."""

    def __init__(self, region: str = "us-east-1"):
        self.region = region

    def _logs(self):
        # Explicit config so a hung CloudWatch call cannot pin a threadpool worker for the
        # default 60s read timeout. Timeouts ONLY — `retries` is deliberately left at the
        # botocore default. Setting max_attempts=1 was tried on this surface and broke a
        # working read with a ThrottlingException, turning a measured floor into no number
        # at all; Logs Insights start_query/get_query_results are exactly the calls that
        # get throttled, and this service polls them up to 30 times.
        return aws_clients.client(
            "logs",
            self.region,
            config=Config(connect_timeout=5, read_timeout=25),
        )

    # ─────────────────── Public (cached) ───────────────────

    def get_invocation_aggregates(self, hours: int = 24) -> InvocationAggregatesResponse:
        """Aggregate Bedrock model invocations over the trailing ``hours`` window.

        Cached for _TTL seconds per (region, hours). A live=False (absent/empty/denied)
        result is not cached, so a transient failure doesn't poison the window.
        """
        result, cached_at = get_or_load(
            f"invocations:aggregates:{self.region}:{hours}",
            _TTL,
            lambda: self._fetch_aggregates(hours),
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

    # ─────────────────── Fetch + aggregate ───────────────────

    def _fetch_aggregates(self, hours: int) -> InvocationAggregatesResponse:
        try:
            logs = self._logs()
        except (BotoCoreError, ClientError) as e:
            logger.warning("Logs client init failed: %s", type(e).__name__)
            return self._degrade(hours, "unavailable", "CloudWatch Logs client unavailable.")

        exists = self._log_group_exists(logs)
        if exists is False:
            return self._degrade(
                hours,
                "not-configured",
                "Bedrock model-invocation logging not enabled to /aws/bedrock/model-invocations. "
                "Enable in Bedrock console → Settings → Model invocation logging (CloudWatch destination).",
            )

        end = datetime.now(timezone.utc)
        start = end - timedelta(hours=hours)
        start_s, end_s = int(start.timestamp()), int(end.timestamp())

        # Two of the five aggregates are parsed out of the invocation record's output
        # BODY. When that body is not delivered they can only return nothing, so they are
        # not attempted and the fields they feed are published as None (unmeasured)
        # rather than as the zeros an unmatched query would otherwise produce.
        content_logged = self._content_bodies_logged()
        content_measurable = content_logged is not False
        queries = (
            _QUERIES
            if content_measurable
            else {k: v for k, v in _QUERIES.items() if k not in ("stop", "grounding")}
        )

        batch = self._run_insights(logs, start_s, end_s, queries)
        results = batch["results"]
        stats = batch["stats"]
        queries_attempted = int(batch["attempted"])
        queries_measured = len(results)

        if not results:
            # Every query failed to start/complete — group vanished or not permitted.
            return self._degrade(
                hours,
                "unavailable",
                "CloudWatch Logs Insights query did not complete (group missing or insufficient permissions).",
            )

        # ── Per-model breakdown + grand totals ──
        per_model: List[ModelInvocationBreakdown] = []
        total_inv = total_in = total_out = 0
        per_model_raw = _iso_rows(results.get("per_model", []))
        # The grouping cap makes every total below a floor. `callers_truncated` already
        # disclosed this for the caller axis; the model axis was silent until now.
        models_truncated = len(per_model_raw) >= _START_QUERY_LIMIT
        for row in per_model_raw:
            inv = _to_int(row.get("invocations"))
            # FAILED CALLS ARE LOGGED. Bedrock writes a record for an invocation that
            # errored, so `invocations` includes them -- see the note on the `per_model`
            # query. `errored` is counted separately and `succeeded` is the difference,
            # clamped at 0 so a query that returns errors without a total (impossible
            # today, but a shape change away) cannot produce a negative count.
            errored = _to_int(row.get("errors"))
            succeeded = max(0, inv - errored)
            it = _to_int(row.get("input_tokens"))
            ot = _to_int(row.get("output_tokens"))
            total_inv += inv
            total_in += it
            total_out += ot
            per_model.append(
                ModelInvocationBreakdown(
                    model_id=mask_account_id(row.get("modelId") or "unknown") or "unknown",
                    operation=row.get("operation"),
                    invocations=inv,
                    errored_invocations=errored,
                    succeeded_invocations=succeeded,
                    input_tokens=it,
                    output_tokens=ot,
                    total_tokens=it + ot,
                )
            )
        per_model.sort(key=lambda m: m.invocations, reverse=True)
        per_model = per_model[:_MAX_MODEL_ROWS]

        # ── Stop-reason counts + guardrail signal ──
        # `guardrail` starts as None when the stopReason field is not in the records at
        # all, so a guardrail count can never be synthesised from an absent input.
        stop_reasons: List[StopReasonCount] = []
        guardrail: Optional[int] = 0 if content_measurable else None
        for row in _iso_rows(results.get("stop", [])):
            reason = row.get("stop_reason") or "(none)"
            cnt = _to_int(row.get("cnt"))
            stop_reasons.append(StopReasonCount(stop_reason=reason, count=cnt))
            if _GUARDRAIL_STOP.search(reason):
                guardrail += cnt
        stop_reasons.sort(key=lambda s: s.count, reverse=True)
        # The flag could not be read, and the query found nothing. Those two together are
        # ambiguous — an absent field and a clean window look identical — so the count is
        # unmeasured. A NON-zero count needs no flag to corroborate it: matching rows are
        # themselves proof the field is present, so it is published as measured.
        if content_logged is None and not guardrail:
            guardrail = None

        # ── Per-caller counts (mask + re-aggregate to collapse random sessions) ──
        caller_rows = _iso_rows(results.get("callers", []))
        callers_truncated = len(caller_rows) >= _START_QUERY_LIMIT
        # Classified from the RAW ARN and masked only afterwards. The order is mandatory:
        # `mask_identity` rewrites `ai-trust-platform-<suffix>` to `ai-trust-platform-****`
        # and `BedrockAgentCore-<uuid>` sessions likewise, so classifying the masked value
        # would destroy the exact token the fleet predicate reads.
        caller_counts: Dict[str, int] = {}
        caller_origins: Dict[str, str] = {}
        caller_hints: Dict[str, Optional[str]] = {}
        caller_tokens: Dict[str, Optional[str]] = {}
        for row in caller_rows:
            raw = row.get("caller")
            key = _mask_caller(raw)
            caller_counts[key] = caller_counts.get(key, 0) + _to_int(row.get("cnt"))
            reading = classify_invocation_origin(raw)
            # Several raw ARNs collapse onto one masked key (that is what `_mask_caller`
            # is for). They agree on the bucket by construction - the mask only drops a
            # random session suffix - so first-write-wins, and a disagreement would mean
            # the mask had merged two different populations, which is worth surfacing
            # rather than silently resolving.
            if key not in caller_origins:
                caller_origins[key] = reading.bucket
                caller_hints[key] = reading.agent_hint
                caller_tokens[key] = reading.role_agent_token
            elif caller_origins[key] != reading.bucket:
                logger.warning(
                    "Masked caller key collapses two origin buckets (%s, %s); reporting "
                    "the first and leaving the row's origin ambiguous",
                    caller_origins[key],
                    reading.bucket,
                )
                caller_origins[key] = ORIGIN_UNCLASSIFIED
        per_caller = [
            CallerCount(
                caller=k,
                count=v,
                origin=caller_origins.get(k, ORIGIN_UNCLASSIFIED),
                agent_hint=caller_hints.get(k),
                role_agent_token=caller_tokens.get(k),
            )
            for k, v in caller_counts.items()
        ]
        per_caller.sort(key=lambda c: c.count, reverse=True)
        per_caller = per_caller[:_MAX_CALLER_ROWS]

        # ── Grounding / hallucination-resistance signal ──
        # Matched against the output TEXT, so it is unmeasurable without the body.
        grounding: Optional[int] = 0 if content_measurable else None
        for row in _iso_rows(results.get("grounding", [])):
            grounding = _to_int(row.get("grounding_signals"))
        # Same rule as the guardrail count, and it has to be applied from the flag rather
        # than from an empty result: `filter ... | stats count(*)` returns a row carrying
        # 0 when the filter matches nothing, so this query answers "0" indistinguishably
        # whether the text was searched and absent or never present to search.
        if content_logged is None and not grounding:
            grounding = None

        # ── Fleet-origin split ──
        # `measured` keys off the query having RETURNED A ROW, not off the counts being
        # non-zero. That distinction is the whole value of this block: a denied or failed
        # query leaves `results["origin"]` absent, and publishing 0 fleet-origin
        # invocations from it would be a measured-looking claim ("no agent traffic") drawn
        # from a read that never happened. 0 WITH measured=True is a real finding; 0 with
        # measured=False is an unanswered question, and only the model can tell them apart.
        origin_rows = _iso_rows(results.get("origin", []))
        origin: Optional[InvocationOriginSplit] = None
        if origin_rows:
            row = origin_rows[0]
            origin_total = _to_int(row.get("origin_total"))
            # The two AgentCore session shapes, summed separately in the query and added
            # here. Kept apart on the response (`fleet_origin_by_shape`) because the mix
            # is what makes the next platform-side rename visible; added together for
            # `fleet_origin` because both are a governed runtime calling a model.
            by_shape = {
                SESSION_SHAPE_MICROVM: _to_int(row.get("fleet_origin_microvm")),
                SESSION_SHAPE_LEGACY_UUID: _to_int(row.get("fleet_origin_legacy")),
            }
            fleet = sum(by_shape.values())
            build = _to_int(row.get("agentcore_build"))
            # An AgentCore-family role with a session shape we do not know. Subtracted
            # from the residual for the same reason as `unclassified`: leaving it in the
            # residual publishes it as definitively non-fleet, which is the exact failure
            # that hid the 2026-10-28 rename for five days.
            unattributed = _to_int(row.get("agentcore_unattributed"))
            # Records carrying no identity at all. Subtracted below so the residual stops
            # contradicting `core/invocation_origin.py`, which keeps ORIGIN_UNCLASSIFIED
            # out of NON_FLEET_BUCKETS on the stated grounds that an unrecognised identity
            # is not evidence of a non-fleet call. The residual asserted the opposite.
            unclassified = _to_int(row.get("unclassified"))
            if unattributed:
                # LOUD ON PURPOSE. A non-zero here means AgentCore is using an identity
                # shape this build cannot recognise, so `fleet_origin` is a floor that is
                # actively losing traffic - the condition that shipped silently once.
                logger.warning(
                    "%d invocation(s) came from an AgentCore-family role with an "
                    "UNRECOGNISED session shape and are published as unattributed, not "
                    "as non-fleet. The fleet-origin predicate (%s) needs a new shape; see "
                    "core/invocation_origin.FLEET_SESSION_SHAPES.",
                    unattributed,
                    ", ".join(FLEET_SESSION_PREFIXES),
                )
            origin = InvocationOriginSplit(
                total=origin_total,
                fleet_origin=fleet,
                fleet_origin_by_shape=by_shape,
                agentcore_build=build,
                agentcore_unattributed=unattributed,
                unclassified=unclassified,
                # Never allowed below zero: the sums come from one query over one window,
                # so they cannot disagree, but a clamp here means a future edit that
                # breaks that cannot publish a negative population.
                non_fleet=max(
                    0, origin_total - fleet - build - unattributed - unclassified
                ),
                fleet_share_pct=(
                    round(fleet / origin_total * 100, 3) if origin_total else None
                ),
                measured=True,
            )

        # ── Cost signal ──
        per_model_stats = stats.get("per_model", {}) or {}
        records_scanned = _to_int(per_model_stats.get("recordsScanned"))
        bytes_scanned = _to_int(per_model_stats.get("bytesScanned"))

        # ── Usage concentration (HKMA ART R.5.2) ──
        # Built from the RAW rows above, so the denominator is not the 50-row display cap.
        source = "cloudwatch-logs-insights:" + LOG_GROUP
        usage_concentration = build_usage_concentration(
            per_model_raw,
            hours,
            rollup_query_measured="per_model" in results,
            models_truncated=models_truncated,
            source=source,
        )

        if total_inv == 0:
            return self._degrade(
                hours,
                "empty",
                f"Model-invocation logging is enabled but no invocations were logged in the last {hours}h.",
                usage_concentration=usage_concentration,
                queries_measured=queries_measured,
                queries_attempted=queries_attempted,
            )

        note = (
            f"{total_inv} invocation(s) over last {hours}h across {len(per_model)} model(s); "
            f"{total_in + total_out} tokens ({total_in} in / {total_out} out); "
            f"{'unmeasured' if guardrail is None else guardrail} guardrail intervention(s), "
            f"{'unmeasured' if grounding is None else grounding} grounding signal(s)."
        )
        if content_logged is False:
            note += (
                " Prompt/completion bodies are not delivered to this log group "
                "(textDataDeliveryEnabled is off), so the stop-reason distribution, the "
                "guardrail-intervention count and the grounding signal are UNMEASURED "
                "for this window rather than zero. Invocation and token counts are read "
                "from top-level fields and are unaffected."
            )
        if callers_truncated:
            note += " Per-caller list capped; totals may undercount."
        if models_truncated:
            note += " Per-model grouping capped; totals are a floor."
        if queries_measured < queries_attempted:
            note += (
                f" PARTIAL: {queries_measured} of {queries_attempted} aggregate queries "
                f"answered, so these counts are a floor."
            )

        logger.info(
            "invocation aggregates region=%s hours=%s invocations=%s tokens=%s scanned=%s bytes=%s",
            self.region, hours, total_inv, total_in + total_out, records_scanned, bytes_scanned,
        )

        return InvocationAggregatesResponse(
            window_hours=hours,
            total_invocations=total_inv,
            total_input_tokens=total_in,
            total_output_tokens=total_out,
            total_tokens=total_in + total_out,
            per_model=per_model,
            stop_reasons=stop_reasons,
            guardrail_intervention_count=guardrail,
            grounding_signal_count=grounding,
            content_bodies_logged=content_logged,
            per_caller=per_caller,
            callers_truncated=callers_truncated,
            origin=origin,
            models_truncated=models_truncated,
            records_scanned=records_scanned,
            queries_measured=queries_measured,
            queries_attempted=queries_attempted,
            usage_concentration=usage_concentration,
            live=True,
            source=source,
            note=note,
        )

    # ─────────────────── Low-level AWS ───────────────────

    def _log_group_exists(self, logs) -> Optional[bool]:
        """True/False if the group is present; None if we can't tell (e.g. denied)."""
        try:
            resp = logs.describe_log_groups(logGroupNamePrefix=LOG_GROUP, limit=5)
            for g in resp.get("logGroups", []):
                if g.get("logGroupName") == LOG_GROUP:
                    return True
            return False
        except (BotoCoreError, ClientError) as e:
            logger.debug("describe_log_groups inconclusive: %s", type(e).__name__)
            return None

    def _content_bodies_logged(self) -> Optional[bool]:
        """Does invocation logging deliver prompt/completion BODIES to this group?

        Two of the five aggregates below are parsed out of `output.outputBodyJson` — the
        stop-reason distribution (and the guardrail-intervention count derived from it)
        and the grounding-abstention signal, which matches against the output TEXT. That
        field only exists in the log record when `textDataDeliveryEnabled` is true.

        This matters because of HOW the surface fails without it. The record is still
        delivered, still carries modelId, identity and the top-level token counts, so
        `per_model` keeps answering and the response stays `live=True`. The two content
        queries succeed and match nothing. Without this read, "no guardrail fired and the
        model never abstained" and "neither is observable" are the same payload.

        None means the configuration could not be read, which is distinct from False.
        """
        try:
            cfg = aws_clients.client(
                "bedrock", self.region, config=Config(connect_timeout=3, read_timeout=8)
            ).get_model_invocation_logging_configuration()
        except (BotoCoreError, ClientError) as e:
            logger.info(
                "bedrock:GetModelInvocationLoggingConfiguration inconclusive: %s",
                type(e).__name__,
            )
            return None
        lc = cfg.get("loggingConfig") or {}
        if not lc:
            # Logging is not configured at all. There is no content flag to report, and
            # the caller's own log-group check already covers this case.
            return None
        return bool(lc.get("textDataDeliveryEnabled"))

    def _run_insights(
        self, logs, start_s: int, end_s: int, queries: Optional[Dict[str, str]] = None
    ) -> Dict[str, Dict]:
        """Start the aggregate queries, then poll until each completes (best-effort).

        `queries` defaults to the full `_QUERIES` set. It is narrowed by the caller when
        an input the query depends on is known to be absent from the log records: a query
        that cannot match is not attempted, so it is counted neither as measured nor as a
        failure, and `queries_attempted` stays an honest denominator.
        """
        queries = _QUERIES if queries is None else queries
        query_ids: Dict[str, str] = {}
        for name, qstr in queries.items():
            try:
                r = logs.start_query(
                    logGroupName=LOG_GROUP,
                    startTime=start_s,
                    endTime=end_s,
                    queryString=qstr,
                    limit=_START_QUERY_LIMIT,
                )
                query_ids[name] = r["queryId"]
            except (BotoCoreError, ClientError, KeyError) as e:
                logger.warning("start_query(%s) failed: %s", name, type(e).__name__)

        results: Dict[str, list] = {}
        stats: Dict[str, dict] = {}
        # Polled in declaration order, NOT set order. Two reasons: a set made the poll
        # order depend on PYTHONHASHSEED, which no test can pin; and `per_model` is
        # declared first, so under a partial batch the query the usage-concentration
        # rollup depends on is the one most likely to have been reached.
        pending: List[str] = [name for name in queries if name in query_ids]
        for _ in range(_MAX_POLLS):
            if not pending:
                break
            for name in list(pending):
                try:
                    r = logs.get_query_results(queryId=query_ids[name])
                except (BotoCoreError, ClientError) as e:
                    logger.warning("get_query_results(%s) failed: %s", name, type(e).__name__)
                    pending.remove(name)
                    continue
                status = r.get("status")
                if status in ("Complete", "Failed", "Cancelled", "Timeout"):
                    if status == "Complete":
                        results[name] = r.get("results", [])
                        stats[name] = r.get("statistics", {})
                    else:
                        logger.warning("Logs Insights query %s ended status=%s", name, status)
                    pending.remove(name)
            if pending:
                time.sleep(1)
        # `attempted` is the number of queries that STARTED, not len(_QUERIES): a
        # start_query that itself failed was never attempted against the data, and
        # counting it would make a partial answer look worse than it is.
        return {"results": results, "stats": stats, "attempted": len(query_ids)}

    def _degrade(
        self,
        hours: int,
        source: str,
        note: str,
        *,
        usage_concentration: Optional[UsageConcentration] = None,
        queries_measured: int = 0,
        queries_attempted: int = 0,
    ) -> InvocationAggregatesResponse:
        """Honest live=False envelope.

        `usage_concentration` stays None unless a rollup was genuinely attempted. None
        means "no rollup was computed"; a UsageConcentration with
        rollup_query_measured=True and attributed_invocations=0 means "we looked and the
        window held no attributable invocation". Those are different facts and the
        frontend gates on them differently.
        """
        return InvocationAggregatesResponse(
            window_hours=hours,
            queries_measured=queries_measured,
            queries_attempted=queries_attempted,
            usage_concentration=usage_concentration,
            live=False,
            source=source,
            note=note,
        )
