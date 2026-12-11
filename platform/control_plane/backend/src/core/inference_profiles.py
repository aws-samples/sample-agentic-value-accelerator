"""inference_profiles — the one path that makes Bedrock spend attributable per agent.

WHY THIS IS THE HIGH-VALUE ONE, and it was identified before this module existed.
`govern_cost_service` carries a measured finding: **Bedrock invocation spend carries NO
resource tags at all.** Over 30 days on this account, $683.11 of Bedrock spend grouped by
tag returned 100% in the empty-tag group under `agent`, under `project` AND under
`agentcore:project-name`. An `InvokeModel` call is not a tagged resource; the cost lands
on the account. So per-agent cost has been a PRO-RATA share, and `cost_per_invocation` is
withheld rather than published as the fleet rate wearing a per-agent label.

An APPLICATION-type inference profile is taggable and Bedrock bills through it. Creating
one per (agent, model) and invoking through its ARN therefore buys two things that are
otherwise unobtainable:

  1. NATIVE per-profile CloudWatch metrics - InputTokenCount, OutputTokenCount,
     InvocationLatency dimensioned by the profile. This dissolves the gap measured
     2026-10-30: no metric joins an agent dimension to token counts, so per-agent token
     ALARMING is impossible today. Through a per-agent profile it becomes possible.
  2. BILLED dollars per agent via cost-allocation tags, replacing the pro-rata estimate.

ACCOUNT STATE, measured 2026-10-30 in us-east-1: 99 inference profiles exist and **0 are
APPLICATION-type**. Quota is 1,000 per account (adjustable), so the fleet's needs are not
close to it. `CreateInferenceProfile` requires `inferenceProfileName` and `modelSource`,
and accepts `tags`.

THE HALF THIS MODULE CANNOT DO, stated here because a profile that nothing invokes
produces no metrics and no spend split, i.e. creating them alone buys NOTHING. The agent
must pass the profile ARN where it currently passes a model id. That is a code change in
each agent plus a redeploy, in a different repository, and it is the real work. Every
surface built on this must say whether the fleet is actually invoking through the profiles
or merely has them.

NOTHING HERE TALKS TO AWS. Specs are pure data so they can be diffed, rendered for
approval and tested without a client.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

#: Prefix on every profile this module proposes, and the marker tag beside it.
#:
#: Load-bearing: it is how a later run tells a profile IT proposed from one created by
#: hand, so a re-plan never offers to adopt or delete somebody else's profile.
PROFILE_NAME_PREFIX = "ava-"
MANAGED_TAG_KEY = "ava:managed"
MANAGED_TAG_VALUE = "true"

#: The tag that carries the attribution. `agent` is chosen because it is the key
#: `govern_cost_service` already looks for when grouping Bedrock spend by tag - it found
#: that key absent from ListCostAllocationTags entirely, which is exactly what creating
#: tagged profiles fixes.
AGENT_TAG_KEY = "agent"
MODEL_TAG_KEY = "model"

#: AWS allows letters, digits, and a small punctuation set in a profile name. Real model
#: ids carry dots and colons (`us.amazon.nova-pro-v1:0`), so they must be collapsed.
_UNSAFE = re.compile(r"[^A-Za-z0-9_-]+")


@dataclass(frozen=True)
class ProfileSpec:
    """One proposed application inference profile, as pure data.

    One profile per (agent, model) pair rather than per agent: `modelSource` names exactly
    one model, so an agent calling two models needs two profiles. The guidance says the
    same - profile count grows per model AND per tenant - and the quota (1,000) makes that
    affordable at this fleet's size.
    """

    name: str
    agent_id: str
    model_id: str
    #: The `copyFrom` ARN for `modelSource`: a system-defined profile or foundation model.
    source_arn: str
    description: str
    tags: Dict[str, str]

    def to_create_kwargs(self) -> dict:
        """Exactly the kwargs `bedrock.create_inference_profile` takes.

        `clientRequestToken` is deliberately NOT set here. It would make a retry
        idempotent, but it is derived from the caller's attempt rather than from the spec,
        so it belongs to the caller. Idempotence at the PLAN level comes from the name
        being a stable function of (agent, model) - see `profile_name`.
        """
        return {
            "inferenceProfileName": self.name,
            "description": self.description,
            "modelSource": {"copyFrom": self.source_arn},
            "tags": [{"key": k, "value": v} for k, v in sorted(self.tags.items())],
        }


def _safe(value: str, limit: int = 40) -> str:
    """One name segment, with every character AWS rejects collapsed to a single dash.

    `_UNSAFE` is greedy, so a run of punctuation (`::` in an ARN) already becomes ONE
    dash. The loop below is therefore only reachable when a LITERAL dash sits beside
    punctuation (`model-:name` -> `model--name`), which no current model id does - it is
    defensive, and the test that covers it says so rather than pretending a real input
    exercises it.

    The trailing `strip("-")` runs AFTER truncation as well as before, because slicing to
    `limit` can land on a dash and leave one dangling.
    """
    collapsed = _UNSAFE.sub("-", value).strip("-")
    while "--" in collapsed:
        collapsed = collapsed.replace("--", "-")
    return collapsed[:limit].strip("-")


#: `description` accepts ([0-9a-zA-Z:.][ _-]?)+ up to 200 chars. So: alphanumerics, colon
#: and dot are content; space, underscore and hyphen are SEPARATORS and each may be
#: followed only by content. Two separators in a row (`" - "`, `"  "`) are rejected.
_DESC_DISALLOWED = re.compile(r"[^0-9a-zA-Z:. _-]")
_DESC_RUNS = re.compile(r"[ _-]{2,}")
_DESC_MAX = 200


def _safe_description(text: str) -> str:
    """A description the API will accept, or the closest thing to it.

    Enforced here rather than trusted, because the failure mode is a ValidationException on
    every create with no indication which field was wrong - that cost a full apply cycle to
    diagnose. Strips disallowed characters, collapses separator runs (which is what
    rejected `" - "`), trims to the 200-char limit and strips any trailing separator left
    by the cut.
    """
    cleaned = _DESC_DISALLOWED.sub(" ", text)
    cleaned = _DESC_RUNS.sub(" ", cleaned).strip(" _-")
    return cleaned[:_DESC_MAX].strip(" _-")


def profile_name(agent_id: str, model_id: str) -> str:
    """A stable, collision-resistant name for one (agent, model) pair.

    STABLE is the requirement: a re-plan must produce the same name or it proposes a
    duplicate profile for a pair that already has one. So the name is a pure function of
    the two inputs and of nothing else - no timestamp, no counter, no threshold.

    Both halves are included even though the agent alone would usually be unique, because
    an agent calling two models needs two distinguishable profiles and truncation could
    otherwise collapse them into one name.
    """
    agent_part = _safe(agent_id, 40)
    model_part = _safe(model_id, 40)
    # A segment that was ENTIRELY punctuation sanitises to "", which would otherwise leave
    # a dangling separator (`ava-agent_a-`). Join only the parts that survived, so the name
    # stays a valid identifier whatever it was handed.
    parts = [p for p in (agent_part, model_part) if p]
    return PROFILE_NAME_PREFIX + "-".join(parts)


def is_ava_profile(name: Optional[str], tags: Optional[Dict[str, str]] = None) -> bool:
    """Whether this module proposed the profile.

    Name prefix OR the managed tag, because either alone can be lost: a profile can be
    renamed in the console while keeping its tags, and tags can be stripped while the name
    survives. Treating either as sufficient keeps a re-plan from proposing a duplicate of
    something it already owns.
    """
    if name and name.startswith(PROFILE_NAME_PREFIX):
        return True
    return bool(tags) and tags.get(MANAGED_TAG_KEY) == MANAGED_TAG_VALUE


def build_specs(
    pairs: Iterable[Tuple[str, str]],
    source_arn_for: Dict[str, str],
    *,
    extra_tags: Optional[Dict[str, str]] = None,
) -> Tuple[List[ProfileSpec], List[str]]:
    """Specs for the measured (agent, model) pairs, plus the pairs that cannot be built.

    `source_arn_for` maps a model id to the ARN a profile should copy from. A pair whose
    model has no ARN is SKIPPED and named rather than guessed: `modelSource.copyFrom` must
    name a real system profile or foundation model, and a fabricated ARN would fail at
    create time with an error that reads like a permissions problem.

    Pairs are deduplicated and sorted, so the same measured traffic always yields the same
    plan in the same order - which is what makes a diff reviewable.
    """
    specs: List[ProfileSpec] = []
    unbuildable: List[str] = []
    # `sorted(set(pairs))` is the whole deduplication. A second `seen` set was here and
    # was DEAD - its membership test could never be true after the set() - which coverage
    # found and inspection had not. Two mechanisms for one rule means one of them cannot
    # be tested, so there is one.
    for agent_id, model_id in sorted(set(pairs)):
        if not agent_id or not model_id:
            continue
        source = source_arn_for.get(model_id)
        if not source:
            unbuildable.append(f"{agent_id} / {model_id} (no source ARN for this model)")
            continue
        tags = {
            AGENT_TAG_KEY: agent_id,
            MODEL_TAG_KEY: _safe(model_id, 60),
            MANAGED_TAG_KEY: MANAGED_TAG_VALUE,
        }
        if extra_tags:
            tags.update(extra_tags)
        specs.append(ProfileSpec(
            name=profile_name(agent_id, model_id),
            agent_id=agent_id,
            model_id=model_id,
            source_arn=source,
            # CONSTRAINED BY THE API, and both limits were found only by applying for
            # real - a dry run cannot catch either. `description` is max 200 chars with
            # pattern ([0-9a-zA-Z:.][ _-]?)+, which means a separator may be followed only
            # by an alphanumeric, colon or dot. So " - " is REJECTED: the hyphen separator
            # is followed by a space. The first version of this string was 211 characters
            # AND contained " - ", failing both rules, and every one of 16 creates came
            # back ValidationException.
            #
            # Kept short and punctuation-light on purpose. The full caveat - that creating
            # a profile attributes nothing until the agent invokes through its ARN - lives
            # on the response and in this module's docstring, where it has room to be
            # said properly.
            description=_safe_description(
                f"AVA Govern per-agent attribution. agent {agent_id} model {model_id}"
            ),
            tags=tags,
        ))
    return specs, unbuildable


@dataclass
class ProfilePlan:
    """What a run WOULD do. `to_create` only - this module never proposes a deletion.

    There is no `to_delete`, deliberately. A profile that spend has already been billed
    through is the only record of that attribution, so deleting it destroys history that
    cannot be rebuilt. Profiles AVA owns but no longer needs are reported as `orphaned`
    and left alone.
    """

    to_create: List[ProfileSpec] = field(default_factory=list)
    existing: List[str] = field(default_factory=list)
    orphaned: List[str] = field(default_factory=list)
    unbuildable: List[str] = field(default_factory=list)

    @property
    def changes(self) -> int:
        return len(self.to_create)


def diff_against_existing(
    specs: List[ProfileSpec],
    existing_names: Iterable[str],
) -> ProfilePlan:
    """Plan only the profiles that do not exist, and name the ones AVA owns and no longer needs.

    Matching is by NAME, which is sound because `profile_name` is a stable function of the
    pair: the same pair always maps to the same name, so a name already present means that
    pair is already covered.
    """
    existing = set(existing_names)
    wanted = {s.name for s in specs}
    plan = ProfilePlan()
    for spec in specs:
        if spec.name in existing:
            plan.existing.append(spec.name)
        else:
            plan.to_create.append(spec)
    for name in sorted(existing):
        if name not in wanted and is_ava_profile(name):
            plan.orphaned.append(name)
    return plan


def attribution_is_live(
    profiles_created: int,
    profile_dimensioned_metric_series: int,
) -> Tuple[bool, str]:
    """Whether per-agent attribution is ACTUALLY working, not merely set up.

    The distinction this whole module hinges on. A created profile that nothing invokes
    produces no metrics and no tagged spend, so counting profiles is not evidence of
    attribution - only metric series dimensioned by a profile are.

    Returns (live, reason) so a surface can state the half-built case rather than render
    a green badge for it.
    """
    if profiles_created == 0:
        return False, (
            "No application inference profiles exist, so Bedrock spend cannot be "
            "attributed per agent at all - an InvokeModel call carries no resource tags, "
            "and the per-agent cost shown elsewhere is a pro-rata share."
        )
    if profile_dimensioned_metric_series == 0:
        return False, (
            f"{profiles_created} profile(s) exist but NO CloudWatch metric series is "
            f"dimensioned by one, so nothing is invoking through them yet. The agents must "
            f"pass the profile ARN where they currently pass a model id; until then these "
            f"profiles buy nothing and the per-agent cost is still pro-rata."
        )
    return True, (
        f"{profile_dimensioned_metric_series} metric series dimensioned by "
        f"{profiles_created} profile(s): traffic is flowing through them, so per-profile "
        f"tokens and latency are measured and tagged spend can be grouped per agent."
    )


# ══════════════════════════════════════════════════════════════════════════════════════════
# ROUTING A CALL THROUGH A PROFILE -- added 2026-11-18
# ══════════════════════════════════════════════════════════════════════════════════════════
#
# WHY: `attribution_is_live` above has said since it was written that "the agents must pass
# the profile ARN where they currently pass a model id". Nothing did. Measured 2026-11-18:
# 16 ACTIVE profiles, ZERO CloudWatch series dimensioned by one. This is the half that was
# missing -- the profiles existed and no caller used them.
#
# THE SAFETY PROPERTY THAT MATTERS MORE THAN ATTRIBUTION: a profile wraps ONE SPECIFIC
# MODEL, so passing a profile ARN as `modelId` CHANGES WHICH MODEL SERVES THE REQUEST if
# the match is wrong. A cost mislabel is a reporting error; this would silently answer a
# user with a different model. So the match is EXACT on the bare model id after stripping
# only a cross-region routing prefix, and versions MUST NOT fuzzy-match:
# `claude-sonnet-4-6` is not `claude-sonnet-5`, and nothing here may treat them as near
# enough. When no profile wraps the model, the caller gets `None` and the bare model id is
# used -- with the reason, so the fallback is OBSERVABLE rather than silent.
#
# MEASURED STATE OF THIS ESTATE, which is why the fallback is the common path today: the
# evaluation judge invokes `us.anthropic.claude-sonnet-4-6` and the only eval profile wraps
# `anthropic.claude-sonnet-5`. So nothing routes through a profile until a profile for the
# judge's actual model exists. The wiring makes that gap MEASURABLE instead of a comment.

#: Cross-region inference prefixes that are routing, not identity. `global` belongs here --
#: its absence from the equivalent set in the cost join is what left 97% of a bill
#: unattributed on 2026-11-17.
_ROUTING_PREFIXES = {"us", "eu", "apac", "global", "us-gov"}


def bare_model_id(model_id: str) -> str:
    """Strip a cross-region routing prefix, and NOTHING else.

    `us.anthropic.claude-sonnet-4-6` -> `anthropic.claude-sonnet-4-6`.

    Deliberately NOT a normaliser: no version trimming, no family folding, no case
    changes. Anything that made two different models compare equal here would route an
    invocation to the wrong model.
    """
    if not model_id:
        return ""
    head, _, rest = model_id.partition(".")
    return rest if (rest and head in _ROUTING_PREFIXES) else model_id


def resolve_profile_arn(
    model_id: str,
    profiles: Sequence[Dict[str, object]],
    agent_id: Optional[str] = None,
) -> Tuple[Optional[str], str]:
    """-> (profile ARN or None, reason). Pure: `profiles` is passed in, never fetched.

    `profiles` is the shape `bedrock:ListInferenceProfiles` returns, i.e. dicts carrying
    `inferenceProfileName`, `inferenceProfileArn`, `status` and `models[].modelArn`.

    MATCHING RULES, in order, and every one of them is a refusal rather than a guess:
      1. Only AVA's own profiles are considered (`is_ava_profile`), so a customer's
         unrelated profile is never commandeered.
      2. Only `ACTIVE` profiles. Passing a non-active profile ARN fails the call.
      3. The profile must wrap EXACTLY this model, compared on `bare_model_id`.
      4. If `agent_id` is given and one candidate's name encodes it, that one wins --
         otherwise the first candidate in a NAME-SORTED order, so the choice is stable
         across calls rather than dependent on AWS's listing order.
      5. No candidate -> `None` and a reason naming the model. The caller then uses the
         bare model id and the fallback is visible.
    """
    want = bare_model_id(model_id)
    if not want:
        return None, "no model id was supplied"

    candidates = []
    for p in profiles:
        name = str(p.get("inferenceProfileName") or "")
        arn = str(p.get("inferenceProfileArn") or "")
        if not arn or not is_ava_profile(name):
            continue
        if str(p.get("status") or "").upper() != "ACTIVE":
            continue
        wrapped = {
            bare_model_id(str(m.get("modelArn") or "").split("/")[-1])
            for m in (p.get("models") or [])  # type: ignore[union-attr]
        }
        if want in wrapped:
            candidates.append((name, arn))

    if not candidates:
        return None, (
            f"no ACTIVE AVA inference profile wraps {want!r}, so this call cannot be "
            f"attributed exactly and used the bare model id"
        )

    candidates.sort()
    if agent_id:
        safe_agent = _safe(agent_id, 40)
        for name, arn in candidates:
            if safe_agent and safe_agent in name:
                return arn, f"profile {name!r} wraps {want!r} and names agent {agent_id!r}"
    name, arn = candidates[0]
    if agent_id:
        # NAMED AS A SUBSTITUTION, not reported as a match. Attributing to a profile that
        # names a different agent is still better than no attribution, but a reader must
        # not be told the agent matched when it did not.
        return arn, (
            f"profile {name!r} wraps {want!r} but names a different agent than "
            f"{agent_id!r}; spend will be attributed to that profile"
        )
    return arn, f"profile {name!r} wraps {want!r}"
