"""Pure scope-key primitives: the `uc-` anchor id and the Foundry slug.

WHY THIS IS IN core/ AND NOT IN THE RESOLVER
--------------------------------------------
`models/prioritization.py`, `models/business_case.py` and `models/deployment.py` all
have to validate a `uc-` id or normalize a Foundry slug, and a models module cannot
import a services module that reads DynamoDB - that is a real import cycle, not a
style preference. So the regexes, the normalizers and the resolution SHAPE live here,
importing nothing but `re`, `dataclasses`, `typing`, `pydantic` and the sibling
`core.security_utils` (itself `re`-only). The one piece that needs AWS - reading the
prioritization table to find out which use case claims a slug - lives in
`services/use_case_scope_resolver.py`.

Keep this module free of `boto3`, `from models...` and `from services...`.

WHY THE `uc-` REGEX IS THIS EXACT SHAPE
---------------------------------------
It is derived, not invented. `models/prioritization.py` is the sole generator of these
ids in the repo:

    use_case_id: str = Field(default_factory=lambda: f"uc-{uuid.uuid4().hex[:10]}")

`uuid4().hex` is lowercase hex, hence the strict character class and the exact length
of 10. The normalizers lower-case and strip BEFORE matching, so a value arriving from a
path parameter or a spreadsheet is usable, but the stored and compared form is always
the lowercase one - which keeps the `pk = "USECASE#<id>"` lookup an exact match.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
# `List` is imported for `DeclaredGovernance`'s two list fields and is load-bearing, not
# tidy. This module has `from __future__ import annotations`, so every annotation is a
# deferred STRING: a missing name here is not an import error, it is a
# `PydanticUserError: not fully defined` raised when the model is first CONSTRUCTED - i.e.
# a 500 on every request that touches the governance map, while the module imports, the app
# starts and openapi.json renders perfectly. That is the exact failure
# tests/test_response_models_are_fully_defined.py was written for, and it caught this.
from typing import List, Optional

from pydantic import BaseModel, Field

from core.security_utils import mask_account_id, mask_arn_in_text

#: A registered use case id: `uc-` plus 10 lowercase hex characters.
UC_ID_RE: re.Pattern[str] = re.compile(r"^uc-[0-9a-f]{10}$")

#: A Foundry slug, e.g. `kyc_banking`. Lowercase alphanumeric, underscore and hyphen,
#: starting with an alphanumeric, up to 64 characters.
FOUNDRY_SLUG_RE: re.Pattern[str] = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

#: Stripped from the front of a slug candidate. `template_id` carries the slug as
#: `foundry-<slug>` while LiteLLM virtual-key `metadata["use_case"]` carries the bare
#: slug, so stripping here is what makes the two converge on one token - matching the
#: derivation already in `services/deployment_hooks.py`.
_FOUNDRY_PREFIX = "foundry-"


def normalize_uc_id(value: Optional[str]) -> Optional[str]:
    """Strip + lowercase, return None when the result is not a `uc-` id.

    Non-string input (a DynamoDB Decimal, None, a dict) returns None rather than
    raising: callers feed this raw attribute values straight off a scan.
    """
    if not isinstance(value, str):
        return None
    candidate = value.strip().lower()
    return candidate if UC_ID_RE.match(candidate) else None


def is_valid_uc_id(value: Optional[str]) -> bool:
    """True when `value` normalizes to a `uc-` id."""
    return normalize_uc_id(value) is not None


def normalize_foundry_slug(value: Optional[str]) -> Optional[str]:
    """Strip, lowercase, drop a leading 'foundry-'; None when not a slug.

    A bare `"foundry-"` normalizes to the empty string, which is not a slug, so it
    returns None rather than an empty token that would later look like a real key.
    """
    if not isinstance(value, str):
        return None
    candidate = value.strip().lower()
    if candidate.startswith(_FOUNDRY_PREFIX):
        candidate = candidate[len(_FOUNDRY_PREFIX):]
    return candidate if FOUNDRY_SLUG_RE.match(candidate) else None


class ScopeResolution(BaseModel):
    """The outcome of asking "which registered use case claims this Foundry slug?".

    Four distinct facts, which is why this is a model and not an `Optional[str]`:

      MAPPED      use_case_id set,  live=True,  source='prioritization-table'
      UNMAPPED    use_case_id None, live=True,  source='prioritization-table'
      CONFLICT    use_case_id None, live=True,  source='prioritization-table'
      UNAVAILABLE use_case_id None, live=False, source='unavailable'

    `live` means the mapping was actually READ, not that the call returned. UNMAPPED is
    live=True on purpose: the absence was measured, so a record carrying that slug is
    honestly unattributed. UNAVAILABLE is live=False: nothing was measured, so the same
    record's attribution is UNKNOWN. Collapsing those two is the failure this whole
    design exists to prevent.

    `note` is mandatory whenever `use_case_id` is None and must name the concrete thing -
    the slug, and for UNAVAILABLE the table, the region and the error code. "Unable to
    resolve scope" leaves the operator unable to tell an IAM gap from an empty table
    from a typo.
    """

    slug: str = Field(..., description="The normalized Foundry slug that was resolved.")
    use_case_id: Optional[str] = Field(
        default=None, description="uc-<10hex> anchor, set only on the MAPPED outcome."
    )
    live: bool = Field(
        default=False, description="True only when the mapping read completed."
    )
    source: str = Field(
        default="unavailable",
        description="prioritization-table | unavailable | invalid-input",
    )
    note: str = Field(
        default="", description="Required whenever use_case_id is None; names the reason."
    )


#: The AWS resource tag that binds a deployed agent to its registered use case.
#:
#: THE SINGLE DEFINITION. `models/govern_agentcore.py` imports this as `SCOPE_TAG_KEY`,
#: and that is deliberate: the constant belongs in this module, which exists to hold the
#: pure scope-key primitives, and having it in exactly one place is the point.
#:
#: CORRECTED. This was introduced as `"ava:use-case"` while
#: `models/govern_agentcore.py` had already established `"ava:use-case-id"` - and that
#: file states the rule the second spelling broke: "Deliberately ONE key, with no synonym
#: set ... two accepted spellings means two places a runtime can be claimed from, and then
#: a disagreement between them has to be resolved by guessing." The consequence was real
#: rather than cosmetic: govern_fleet_service read one spelling and
#: govern_agentcore_service the other, so a tag written to satisfy either surface was
#: invisible to the other. The pre-existing key wins; `-id` also says what the value is.
#:
#: A TAG rather than a side table, and that is the load-bearing choice. The tag lives on
#: the resource, so it is visible to AWS Config and the Resource Groups Tagging API as well
#: as to AVA - which is what makes "restrict the use of solutions not covered in the
#: inventory" (HKMA Principle A.3) enforceable rather than merely reportable: an agent with
#: no such tag IS the shadow-A.I. finding, detectable without consulting AVA at all.
#: Verified on the reference estate that both platforms support it: classic Bedrock agents
#: via bedrock-agent ListTagsForResource, and AgentCore runtimes via
#: bedrock-agentcore-control ListTagsForResource (27 of 31 already carry unrelated tags).
AGENT_USE_CASE_TAG = "ava:use-case-id"


def scope_tags(value: Optional[str]) -> dict:
    """`{AGENT_USE_CASE_TAG: <uc id>}` when `value` is a valid `uc-` id, else `{}`.

    An EMPTY MAP for an undeclared or malformed id, never a key with an empty or
    best-guess value. The two states this keeps apart are the whole point: a runtime
    with no tag is honestly unattributed and the fleet reports it as such, while a
    runtime carrying `ava:use-case-id=""` (or a slug, or a template name) looks BOUND to
    every reader and binds to nothing. `govern_fleet_service._use_case_from_tags` and
    `govern_agentcore_service._classify_scope_tags` both require the value to normalize
    to a `uc-` id, so a malformed one is published as SCOPE_TAGS_INVALID - a third state
    an operator then has to investigate. Refusing to write it is cheaper than reporting it.

    Exists so the two `CreateAgentRuntime` call sites in `services/provisioners/` can
    tag AT CREATION rather than in a follow-up call. That ordering matters: a separate
    `tag_resource` leaves a window in which the runtime exists untagged, and a fleet read
    landing in that window reports a brand-new runtime as shadow A.I.

    Pure by design - this module imports no boto3 and no services. Callers splat it:
    `create_agent_runtime(**kwargs, **({"tags": t} if (t := scope_tags(uc)) else {}))`,
    or pass `tags=t` only when truthy, because the API rejects an empty map.
    """
    normalized = normalize_uc_id(value)
    return {AGENT_USE_CASE_TAG: normalized} if normalized else {}


def scope_item_attrs(value: Optional[str]) -> dict:
    """`{"scope_use_case_id": <uc id>}` when `value` is set, else `{}`. The STORED form.

    The sibling of `scope_tags` for a DynamoDB item rather than an AWS tag map, and the
    one definition of it. Two copies already existed -
    `govern_operations_service._scope_attrs` and `evaluation_service._scope_attrs` - each
    carrying the same reasoning in its own docstring, and both now delegate here rather
    than being joined by a third and a fourth as the approval store and the conditions
    store landed. Four copies of a sparse-write rule is four places it can stop being
    sparse.

    SPARSE, and that is the contract rather than a style preference. Quoting
    `govern_operations_service._scope_attrs`, because both halves apply verbatim to every
    caller:

      * boto3 serialises `{"scope_use_case_id": None}` as a DynamoDB NULL, and a NULL is a
        STORED VALUE - it makes an unattributed record look like a record attributed to
        nothing in particular, which is a different claim from "not attributed".
      * Once a GSI is keyed on this attribute, a NULL or empty-string key value makes
        DynamoDB reject the ENTIRE PutItem with ValidationException. Nulling would turn a
        plain create into a 500 the day the index lands, for a reason that has nothing to
        do with the record. Omission is the only shape that is correct both before and
        after the index exists.

    `normalize_uc_id` rather than a bare falsy guard, and that is the one behavioural
    difference from the two call sites this replaces. Both of them took the value already
    coerced by a `ScopeUseCaseId` model field and only guarded against None and "". This
    function is also called from writers whose input did NOT pass a pydantic boundary -
    `agent_registry_client.enqueue_approval` takes a plain keyword argument from seven
    routes - so a malformed value must not be promoted to a top-level attribute that every
    later reader will try to join on. A value that does not normalize contributes NOTHING,
    which leaves the record honestly unattributed rather than attributed to a typo. For an
    already-validated value the two behaviours are identical, so no existing caller changes.
    """
    normalized = normalize_uc_id(value)
    return {"scope_use_case_id": normalized} if normalized else {}


# ─────────────────── Scope tag READING vocabulary ───────────────────
#
# PROMOTED HERE SO THERE IS ONE CLASSIFIER, NOT TWO. These names and
# `classify_scope_tags` below were defined in `services/govern_agentcore_service.py`
# while `govern_fleet_service._use_case_from_tags` carried a second, weaker copy that
# returned a bare `Optional[str]`. `scope_tags`' own docstring above already named both
# as "the two", and the consequence was the defect this move closes: the fleet copy had
# no way to say "the tag read was DENIED", so a permission error was indistinguishable
# from a runtime that genuinely carries no tag, and the fleet summary counted the denial
# as shadow A.I. `models/govern_agentcore.py` re-exports every name below, so the
# existing `from models.govern_agentcore import SCOPE_TAGS_*` imports are unchanged.
#
# Each value is a DIFFERENT FACT and the falsy ones are NOT interchangeable. The first
# four are measured (`live=True`): the tag read completed and we know what the resource
# does or does not carry. The rest are unmeasured (`live=False`): attribution is
# UNKNOWN, which is not the same claim as absent.
SCOPE_TAGS_PRESENT = "tags-present"          # exactly one valid uc- id -> attributed
SCOPE_TAGS_ABSENT = "tags-absent"            # tags read, no scope tag -> unattributed
SCOPE_TAGS_INVALID = "tags-invalid"          # scope tag present, value is not a uc- id
SCOPE_TAGS_CONFLICT = "tags-conflict"        # two key spellings name different use cases
SCOPE_TAGS_DENIED = "tags-denied"            # ListTagsForResource returned a denial code
SCOPE_TAGS_NOT_FOUND = "tags-resource-not-found"  # resource deleted between list and read
SCOPE_TAGS_ERROR = "tags-error"              # throttle/timeout/anything else
SCOPE_TAGS_NOT_READ = "tags-not-read"        # never queried (batch bound, or abandoned)
SCOPE_TAGS_NO_ARN = "tags-no-arn"            # inventory API exposed no ARN to read tags on

#: The four outcomes under which the tag read COMPLETED, so a null `use_case_id` is a
#: measured absence rather than an open question. Anything not in this set means the
#: attribution is unknown and the resource must be EXCLUDED from a tagged/untagged
#: split rather than counted on either side of it.
SCOPE_TAGS_MEASURED_SOURCES = frozenset({
    SCOPE_TAGS_PRESENT,
    SCOPE_TAGS_ABSENT,
    SCOPE_TAGS_INVALID,
    SCOPE_TAGS_CONFLICT,
})

#: Codes meaning the resource itself was gone by the time the tag read landed.
#:
#: Denial codes are deliberately NOT defined here. `core/aws_paging.DENIAL_CODES` is
#: already the one canonical denial set for the whole platform, and this module cannot
#: import it without taking a botocore dependency that would break the purity rule in
#: the header. Rather than keep a second, drifting copy, `scope_tag_failure` takes
#: `denied` as an explicit argument from the caller - which is in a services module and
#: already has the canonical set in scope.
SCOPE_TAG_NOT_FOUND_CODES = frozenset({
    "ResourceNotFoundException",
    "ResourceNotFound",
})

# Aggregate source values for a response-level tag dimension.
SCOPE_TAGS_SOURCE_READ = "bedrock-agentcore-control:list_tags_for_resource"
SCOPE_TAGS_SOURCE_NOT_APPLICABLE = "not-applicable"  # nothing in the fleet was taggable
SCOPE_TAGS_SOURCE_NOT_READ = "not-read"              # no tag read was attempted at all


@dataclass(frozen=True)
class ScopeTagReading:
    """What one resource's tag read established about its scope attribution.

    `live` is the whole point: True means the tags were read, so `use_case_id` being
    None is a MEASURED ABSENCE. False means the read did not happen or did not
    complete, so None means UNKNOWN. A consumer that tests `use_case_id` without
    testing `live` first buckets a denial with the genuinely untagged - which is the
    alarming direction, because that bucket is the shadow-A.I. finding.

    Frozen because these are shared by-value between a batch and the rows built from it.
    """

    source: str
    live: bool
    use_case_id: Optional[str] = None
    note: Optional[str] = None
    error_code: Optional[str] = None

    @property
    def measured(self) -> bool:
        """True when the read COMPLETED, whatever it found. Mirrors `live`, derived."""
        return self.source in SCOPE_TAGS_MEASURED_SOURCES


def _safe_tag_value(value: str) -> str:
    """Quote a tag value for a response note, masked and length-bounded.

    Tag values are arbitrary operator input and land in a viewer-visible field, so they
    go through the same masking the rest of the platform applies (account ids, then
    embedded ARNs - `mask_arn_in_text` cannot run second without the account masking
    having already broken the ARN regex it needs). Bounded because the note exists to
    let someone spot a typo, not to echo an unbounded string back.
    """
    masked = mask_arn_in_text(mask_account_id(value) or "") or ""
    return f"'{masked[:48]}'" + ("..." if len(masked) > 48 else "")


def classify_scope_tags(tags: Optional[dict]) -> ScopeTagReading:
    """Turn a resource's tag map into a scope reading. The tags were READ, so live=True.

    Call this ONLY on a tag map that a successful `ListTagsForResource` returned. A
    failed read must go through `scope_tag_failure` instead - passing `{}` or `None`
    here for a read that did not happen is exactly the conflation this module exists to
    prevent, and it would publish `tags-absent` (a measured fact about the resource)
    over a permission error (a fact about our IAM).

    Four measured outcomes, kept distinct because they need four different fixes: the
    tag is missing (tag the resource), the value is not a uc- id (fix the value), two
    key spellings disagree (decide which initiative owns it), or it resolves cleanly.
    A value that is not a `uc-<10 hex>` id is never coerced, and the resource's NAME is
    never consulted - guessing an initiative from a name is how spend lands on the wrong
    dashboard with nothing to show it happened.
    """
    matched = {
        key: (value or "")
        for key, value in (tags or {}).items()
        if str(key).strip().lower() == AGENT_USE_CASE_TAG
    }
    if not matched:
        return ScopeTagReading(
            source=SCOPE_TAGS_ABSENT,
            live=True,
            note=(
                f"Tags read successfully; this resource carries no {AGENT_USE_CASE_TAG} "
                "tag, so it is unattributed."
            ),
        )

    distinct = sorted({value.strip() for value in matched.values()})
    resolved = {normalize_uc_id(value) for value in distinct}
    claimed = sorted(uc_id for uc_id in resolved if uc_id)

    if len(claimed) > 1:
        # Refusing to pick is the point. Preferring one spelling would move this
        # resource's spend onto one of two initiatives' dashboards with no record of
        # the coin flip.
        return ScopeTagReading(
            source=SCOPE_TAGS_CONFLICT,
            live=True,
            note=(
                f"{AGENT_USE_CASE_TAG} is set to {len(claimed)} different use case ids "
                f"({', '.join(claimed)}) across the tag keys {', '.join(sorted(matched))}; "
                "refusing to pick one, so this resource stays unattributed until the tags "
                "agree."
            ),
        )
    if len(claimed) == 1 and None not in resolved:
        return ScopeTagReading(
            source=SCOPE_TAGS_PRESENT, live=True, use_case_id=claimed[0]
        )

    shown = ", ".join(_safe_tag_value(value) for value in distinct)
    return ScopeTagReading(
        source=SCOPE_TAGS_INVALID,
        live=True,
        note=(
            f"{AGENT_USE_CASE_TAG} is set to {shown}, which is not a registered use case "
            "id of the form uc-<10 lower-case hex>. The value is not coerced or guessed "
            "from, so this resource stays unattributed."
        ),
    )


def scope_tag_failure(
    error_code: Optional[str], api: str, *, denied: bool
) -> ScopeTagReading:
    """The reading for a tag read that FAILED. Always `live=False`.

    This is the function whose absence was the defect. A caller that swallowed the
    exception and left the attribution at its falsy default published "this resource
    carries no use-case tag" - a measured claim about the estate - on the strength of a
    permission error. The three outcomes are separated because they need three
    different responses: grant the permission, re-read the inventory, or retry.

    `denied` is REQUIRED and keyword-only rather than inferred from `error_code`,
    because the canonical denial set lives in `core/aws_paging.DENIAL_CODES` and this
    module cannot import it (see SCOPE_TAG_NOT_FOUND_CODES). Making the caller state it
    keeps one denial set in the platform instead of two that can drift. Keyword-only so
    it can never be passed positionally into the `api` slot.

    `api` names the operation for the note, e.g. `bedrock-agent:ListTagsForResource`,
    so the note renders the platform's standard
    `"<ErrorCode> on <service>:<Operation>"` shape. `error_code` is a CONTRACTUAL AWS
    code, never an exception message - a message can carry an ARN or an account id.
    """
    code = (error_code or "").strip() or None
    if denied:
        source = SCOPE_TAGS_DENIED
        reason = (
            f"{code or 'A denial'} on {api}, so this resource's "
            f"{AGENT_USE_CASE_TAG} attribution is UNKNOWN, not absent. Grant the tag "
            "read to measure it; until then this resource is excluded from any "
            "tagged/untagged split rather than counted as untagged."
        )
    elif code in SCOPE_TAG_NOT_FOUND_CODES:
        source = SCOPE_TAGS_NOT_FOUND
        reason = (
            f"The resource was gone by the time {api} ran ({code}) - it was deleted "
            "between the inventory listing and the tag read, so its attribution is "
            "unknown rather than absent."
        )
    else:
        source = SCOPE_TAGS_ERROR
        reason = (
            f"{code or 'An unidentified error'} on {api}, so this resource's "
            f"{AGENT_USE_CASE_TAG} attribution could not be established. Unknown, "
            "not absent."
        )
    return ScopeTagReading(source=source, live=False, note=reason, error_code=code)


def no_arn_reading(api_note: str) -> ScopeTagReading:
    """The reading for a resource the inventory API gave no ARN for.

    Cannot be tag-read at all, so UNKNOWN rather than unattributed. Classic Bedrock
    Agent `ListAgents` summaries are the standing example: they carry no ARN, and
    building one would need the account id.
    """
    return ScopeTagReading(
        source=SCOPE_TAGS_NO_ARN,
        live=False,
        note=(
            f"The inventory API returned no resource ARN for this agent, so its tags "
            f"were never read and its {AGENT_USE_CASE_TAG} attribution is unknown, not "
            f"absent. {api_note}"
        ),
    )


class DeclaredGovernance(BaseModel):
    """The governance attributes an operator has DECLARED for a registered use case.

    Every field is Optional and every one is None until declared. That is not defensive
    coding: these are read by the fleet aggregation and published as governance facts, so a
    default here would travel straight into a risk distribution as if it had been measured.
    The fleet service surfaces them under a `declared` provenance, never `measured`, because
    an operator's assertion and a reading off the AWS API are different kinds of evidence
    and an auditor needs to tell them apart.

    Why these attributes and not others: HKMA Principle A.3 requires the A.I. use-case
    inventory to record "an A.I. use case's purpose, owner, provider and model, risk
    classification, lifecycle and approval status, dependencies, as well as key controls".
    `name`/`description` already carry purpose and the scoring carries risk, so the fields
    here are the ones a governance surface reads per agent.
    """

    use_case_id: str = Field(..., description="uc-<10hex> anchor this record describes.")
    name: Optional[str] = Field(default=None, description="The use case's name (purpose).")
    business_owner: Optional[str] = Field(
        default=None,
        description=(
            "The accountable business owner. This is the field HKMA Principle A.2's named "
            "owner maps to, and Annex C(a) is explicit that the business function behind the "
            "intent is normally accountable while technology functions 'may not always be "
            "the accountable owners' - which is why this is reported separately from "
            "technical_owner rather than as one `owner` string."
        ),
    )
    technical_owner: Optional[str] = Field(default=None)
    status: Optional[str] = Field(
        default=None, description="UseCaseStatus - the lifecycle half of A.3's 'lifecycle and approval status'."
    )
    go_no_go: Optional[str] = Field(
        default=None, description="GoNoGo gate outcome - the approval half of the same attribute."
    )
    risk_score: Optional[int] = Field(
        default=None, description="Risk classification, 0-25, from the use case's own scoring."
    )
    deployment_environment: Optional[str] = Field(
        default=None, description="prod | pilot | dev, declared; no AWS field carries it."
    )
    autonomy_scope_level: Optional[int] = Field(
        default=None, description="Autonomy scope L1-L4, declared; no AWS field carries it."
    )
    # ── the four declarations four approval gates read ──
    #
    # Typed LOOSELY on purpose - `Optional[str]` / `Optional[List[str]]` rather than the
    # Plan module's enums and vocabulary types - for the same reason the two fields above
    # are: this module may not import `models.prioritization` (that module imports this
    # one), and `_load_governance_map` builds these straight off a raw DynamoDB blob. The
    # authority on what is a legal value is the WRITE path, in
    # `core/use_case_declarations.py`; re-validating on read would let one hand-edited
    # record raise and blank the whole fleet's governance.
    #
    # Every one of them is None for two different reasons that a consumer MUST keep apart,
    # and the snapshot's `live` flag is what tells them apart: live=False means the
    # prioritization table could not be read, so the declaration is UNKNOWN; live=True with
    # None means it was read and nothing is declared. The lists additionally distinguish a
    # third state - `['none-apply']`, meaning assessed and none apply - which is a decision
    # somebody made and is NOT interchangeable with either of the first two. An empty list
    # is never any of the three: it is never stored, and `_load_governance_map` folds one to
    # None rather than letting it read as the assessed-none case.
    selected_model_id: Optional[str] = Field(
        default=None,
        description=(
            "The declared model id. Distinct from `ai_type`, which is a category. No AWS "
            "read substitutes: `GetAgent.foundationModel` covers classic Bedrock agents "
            "only and `GetAgentRuntime` exposes no model field at all."
        ),
    )
    deployment_regions: Optional[List[str]] = Field(
        default=None,
        description=(
            "AWS region codes this use case is approved to run in, declared. Distinct from "
            "the regions the fleet DISCOVERS an agent in - comparing the two is the "
            "undeclared-region finding."
        ),
    )
    data_classifications: Optional[List[str]] = Field(
        default=None,
        description=(
            "Data classes this use case was declared to handle, from the controlled "
            "vocabulary. A declaration about the use case, not a guardrail's filter list."
        ),
    )
    regulatory_frameworks: Optional[List[str]] = Field(
        default=None,
        description=(
            "Frameworks this use case is in scope of. The catalog-backed terms carry the "
            "compliance catalog's own framework ids; join through "
            "`core.use_case_declarations.catalog_backed_frameworks`."
        ),
    )
