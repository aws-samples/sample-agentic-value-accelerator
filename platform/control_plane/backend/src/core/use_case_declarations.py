"""Per-use-case governance DECLARATIONS: the four facts four approval gates must read.

WHAT THIS IS FOR
----------------
``models/govern_use_case_gates.py`` grades 31 ported approval-gate requirements into
``met`` / ``unmet`` / ``unmeasurable``, and four of them are ``unmeasurable`` purely
because the use-case record carries no field to read:

  REQ-03 "Model selected"                 (source check ``model``)
  REQ-04 "Deployment regions specified"   (source check ``deploymentRegions``)
  REQ-06 "Data classifications identified" (source check ``dataClassifications``)
  REQ-08 "Regulatory frameworks mapped"   (source check ``frameworks``)

Each of those four ``unmeasurable_reason`` strings also names the field somebody would
reach for instead and says why it is a DIFFERENT fact. This module holds the vocabularies
and the boundary coercions for the four new fields; ``models/prioritization.py`` declares
them, and ``core/use_case_scope.DeclaredGovernance`` is what a gate evaluator reads them
off.

WHY THE COERCIONS LIVE HERE AND NOT IN THE MODEL
------------------------------------------------
``models/prioritization.py`` is the PLAN module and is shared. Keeping the vocabularies,
the regexes and the validation here means the Plan file gains only four field declarations
plus an import - an additive diff a reviewer can read in one screen - and it keeps the
coercion in one place for ``UseCaseBase`` and ``UseCaseUpdate``, which re-declares every
field rather than inheriting (two hand-written validators is how the two would drift; the
same reasoning as ``FoundrySlug`` in that file).

Purity rule, same as ``core/use_case_scope.py``: this module imports ``re``,
``dataclasses``, ``typing`` and the sibling ``core.compliance_catalog`` (itself only
``json`` / ``pathlib`` / ``typing``). No ``boto3``, no ``from models...``, no
``from services...`` - ``models/prioritization.py`` imports this, so anything heavier
would be an import cycle rather than a style preference.

THE UNSET / EMPTY DISTINCTION, WHICH IS THE WHOLE POINT
-------------------------------------------------------
Every one of these fields is ``None`` until an operator declares it, and ``None`` is NOT
the same claim as "declared, and the answer is nothing". A gate has to tell those apart:

  * ``None``                -> NOT DECLARED. The gate reports ``unmet`` with work for a
                               person to do, or ``unmeasurable`` if the registry read
                               itself failed.
  * ``[DECLARED_NONE]``     -> DECLARED, and none apply. A real GRC determination.
  * ``["eu-ai-act", ...]``  -> DECLARED, and these apply.

An empty list is NEVER stored for any of them. A blank, a whitespace-only string and an
empty list all coerce to ``None``, because ``[]`` would read as the middle case - a
determination nobody made. This is the ``Incident.scope_use_case_id`` contract in
``models/govern_operations.py`` ("omitted entirely - never null and never an empty string -
when the record has not been attributed ... a sentinel in a join key is a fabricated
join"), applied to a multi-valued declaration.

``DECLARED_NONE`` exists because without it the middle case is INEXPRESSIBLE, and that
absence is already a live defect in the gate table. ``REQ-19`` "Fair lending analysis (if
applicable)" records the source platform's version of it verbatim: *"`needs_fl` tests
whether ECOA/FCRA/FHA/HMDA is among the mapped frameworks. A use case with NO frameworks
mapped therefore PASSES: the absence of the mapping is read as the absence of the
obligation."* An explicit "assessed, none apply" token is what lets a gate say "the
obligation does not apply" on the strength of a decision rather than on the strength of an
empty field. It is EXCLUSIVE - combining it with any other term raises - because
``["none-apply", "eu-ai-act"]`` is a contradiction, not a list.

WHY CONTROLLED VOCABULARIES FOR TWO OF THEM AND NOT THE OTHER TWO
-----------------------------------------------------------------
Split on whether the value space is CLOSED and OWNED here:

  * ``data_classifications`` and ``regulatory_frameworks`` are closed sets a GRC team
    calibrates, so they are controlled - and the vocabulary is DATA, not logic, exactly as
    ``APPROVER_SENIORITY`` in ``models/govern_use_case_approver.py`` and
    ``_REVALIDATION_PARTS`` / ``_CALIBRATION_EXAMPLES`` in
    ``models/govern_use_case_tiering.py`` are ("it is data so it can be calibrated - the
    operator's own note says 'calibrate factors, tiers and controls to your risk appetite
    and policy'"). Adding a term is a one-line edit to a dict here.
  * ``deployment_regions`` and ``selected_model_id`` name things AWS owns and keeps
    adding to. A closed enum would refuse a region or a model that launched after this
    build, and an operator who cannot declare the truth declares nothing - which puts the
    gate straight back to ``unmeasurable``. So both are SHAPE-validated free text.

Neither of the two free-text fields is NORMALISED beyond case and whitespace, and that is
deliberate on this repo's own evidence. ``core/model_id.canonical_model_id`` strips ARNs
and cross-region prefixes, which is correct on a READ path where several spellings of one
model must collapse to one key; doing it on a WRITE path would store something other than
what the operator declared. ``core/inference_profiles.bare_model_id`` carries the sharper
version of the warning - a profile wraps exactly ONE model, so a prefix or version-trimming
match changes which model serves a request. And no abbreviation is ever expanded into a
region: ``APS3`` is ``ap-south-1``, not ``ap-southeast-3``, and a table that got that wrong
would hand back a confident wrong answer.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Annotated, Dict, Iterable, List, Optional, Sequence, Tuple

from pydantic import BaseModel, BeforeValidator, Field

from core.compliance_catalog import CATALOG_FRAMEWORK_META

# ───────────────────────── the "assessed, none apply" token ─────────────────────────

#: The one explicit way to declare that a controlled-vocabulary question was ASKED and the
#: answer is nothing. A member of both vocabularies below, and EXCLUSIVE in both.
#:
#: Spelled as a vocabulary term rather than as a separate boolean field per list, because a
#: parallel ``frameworks_assessed: bool`` beside ``regulatory_frameworks`` is two facts that
#: nothing keeps in agreement - the duplicated-registry shape this repo keeps getting burned
#: by. One list, one read, and a gate that reads the list has the whole answer.
DECLARED_NONE = "none-apply"


# ───────────────────────────── data classifications ─────────────────────────────

#: The two kinds of member the data-classification vocabulary carries. Recorded ON THE TERM
#: rather than split into two fields on the use case.
#:
#: WHY ONE FIELD AND NOT TWO. The requirement is one requirement - REQ-06, source check
#: ``dataClassifications``, plural - and splitting it across a ``sensitivity`` field and a
#: ``regulated_categories`` field would force a gate to decide which of the two satisfies
#: it. That is precisely the two-maps-one-axis problem ``govern_use_case_approver.py`` was
#: written to resolve, and it resolved it by keeping both facts and publishing which one
#: won, not by collapsing them. So: one list, and each term says which scheme it belongs
#: to, so a consumer that only wants the sensitivity tier filters on ``scheme`` instead of
#: reading a second field that may disagree.
SCHEME_SENSITIVITY = "sensitivity"
SCHEME_REGULATED_CATEGORY = "regulated-category"
SCHEME_DECLARED_NONE = "declared-none"


@dataclass(frozen=True)
class DataClassificationTerm:
    """One data class a use case can declare it handles.

    ``anchor`` is what an assessor MATCHES, and it is term-specific for the same reason
    ``RiskFactor``'s anchor is in ``govern_use_case_tiering.py``: a shared Low/Moderate/High
    ladder is what makes a form unanswerable, because two assessors reading "High" disagree
    about whether internal-only customer data qualifies. A label alone would leave
    "confidential" meaning whatever the person filling in the form thought it meant.
    """

    label: str
    scheme: str
    anchor: str


#: THE VOCABULARY. Insertion order is the order a renderer should list it in and the order a
#: stored declaration is sorted into - declaration order IS data here, the same way
#: ``APPROVER_SENIORITY``'s order is the seniority ladder.
#:
#: THE FOUR SENSITIVITY TERMS ARE REUSED VERBATIM, NOT INVENTED. ``public | internal |
#: confidential | restricted`` is the set already documented on
#: ``models/govern_marketplace.ListingBase.data_classification`` and already rendered by
#: ``components/govern/A2AGovernance.tsx`` and
#: ``components/govern/operations/AgentResourceInventory.tsx``. A fifth spelling of a
#: four-level ladder is how ``osfi-e-23`` and ``osfi-e23`` came to both ship.
#:
#: THE REGULATED CATEGORIES ARE NOT REUSED, BECAUSE THERE IS NOTHING TO REUSE. REQ-06's own
#: reason says PII/PHI/PCI detection exists here only as a GUARDRAIL configuration
#: (``sensitiveInformationPolicy``) - and ``models/govern_pii_posture.py`` reads its entity
#: types back off whatever AWS has configured rather than from a fixed list, so the platform
#: holds no declarative category vocabulary at all. These terms are therefore authored here,
#: which is the calibration seam: a GRC team adds, renames or removes a row and nothing else
#: changes. ``cardholder-data`` is deliberately NOT spelled ``pci-dss`` - that is the
#: FRAMEWORK id in the compliance catalog's namespace, and a data class is not a framework.
DATA_CLASSIFICATIONS: Dict[str, DataClassificationTerm] = {
    "public": DataClassificationTerm(
        label="Public",
        scheme=SCHEME_SENSITIVITY,
        anchor="Already published, or approved for publication, with no restriction on "
               "redistribution.",
    ),
    "internal": DataClassificationTerm(
        label="Internal",
        scheme=SCHEME_SENSITIVITY,
        anchor="Routine business data for employees; disclosure is embarrassing rather "
               "than harmful.",
    ),
    "confidential": DataClassificationTerm(
        label="Confidential",
        scheme=SCHEME_SENSITIVITY,
        anchor="Disclosure causes material commercial or customer harm; access is "
               "need-to-know within the firm.",
    ),
    "restricted": DataClassificationTerm(
        label="Restricted",
        scheme=SCHEME_SENSITIVITY,
        anchor="Disclosure is a reportable event; access is individually authorised and "
               "logged.",
    ),
    "pii": DataClassificationTerm(
        label="PII",
        scheme=SCHEME_REGULATED_CATEGORY,
        anchor="Identifies a natural person on its own or in combination - name, address, "
               "government id, email, device id.",
    ),
    "phi": DataClassificationTerm(
        label="PHI",
        scheme=SCHEME_REGULATED_CATEGORY,
        anchor="Health or treatment information tied to an identifiable individual.",
    ),
    "cardholder-data": DataClassificationTerm(
        label="Cardholder data",
        scheme=SCHEME_REGULATED_CATEGORY,
        anchor="Primary account number, or PAN plus any of cardholder name, expiry or "
               "service code - i.e. in PCI DSS scope.",
    ),
    "npi": DataClassificationTerm(
        label="Nonpublic personal information",
        scheme=SCHEME_REGULATED_CATEGORY,
        anchor="Nonpublic personal FINANCIAL information about a consumer of a financial "
               "institution - balances, transactions, application data.",
    ),
    "mnpi": DataClassificationTerm(
        label="Material nonpublic information",
        scheme=SCHEME_REGULATED_CATEGORY,
        anchor="Information a reasonable investor would act on that has not been "
               "disclosed - i.e. inside information.",
    ),
    "biometric": DataClassificationTerm(
        label="Biometric identifiers",
        scheme=SCHEME_REGULATED_CATEGORY,
        anchor="Face, voice, fingerprint or gait templates used to identify a person.",
    ),
    "credentials": DataClassificationTerm(
        label="Credentials and secrets",
        scheme=SCHEME_REGULATED_CATEGORY,
        anchor="Passwords, API keys, private keys or session tokens reaching the use "
               "case's prompts, tools or logs.",
    ),
    DECLARED_NONE: DataClassificationTerm(
        label="None apply (assessed)",
        scheme=SCHEME_DECLARED_NONE,
        anchor="The classification question was asked and this use case handles none of "
               "the classes above. NOT the same as leaving the field unset.",
    ),
}


# ───────────────────────────── regulatory frameworks ─────────────────────────────


@dataclass(frozen=True)
class RegulatoryFrameworkTerm:
    """One framework a use case can declare it is in scope of.

    ``catalog_framework`` is the compliance catalog's own framework id when the catalog
    carries controls for this framework, and ``None`` when it does not. That null is a
    PUBLISHED FINDING, not a gap to paper over: declaring a framework AVA holds no controls
    for creates an obligation AVA cannot evidence, and a consumer can see that directly
    instead of discovering it when a coverage percentage comes back empty.

    The shape is taken from ``WIZARD_TO_CATALOG_FRAMEWORK`` in
    ``frontend/src/components/govern/assessment/assessmentFrameworkCatalog.ts``, which is
    already a total map from a local framework vocabulary onto ``catalog id | null`` for
    exactly this reason - four of its twelve wizard frameworks have no catalog entry and the
    map says so rather than dropping them.
    """

    label: str
    catalog_framework: Optional[str]


#: Frameworks a GRC team has to be able to declare that the compliance catalog carries NO
#: controls for. Hand-authored because no data source for them exists here - and kept as
#: SMALL as the evidence justifies rather than padded out with every instrument an FSI might
#: name:
#:
#:   * ``ecoa`` / ``fcra`` / ``fha`` / ``hmda`` are named IN THE GATE TABLE.
#:     ``govern_use_case_gates.py`` REQ-19 records that the source platform's fair-lending
#:     applicability test is "does the use case map to ECOA/FCRA/FHA/HMDA", so without these
#:     four terms the one gate that consumes a framework mapping still cannot establish
#:     applicability and REQ-19 stays wholly unmeasurable.
#:   * ``soc2`` / ``glba`` / ``ccpa`` are the remainder of
#:     ``BROADER_REGULATORY_FRAMEWORKS`` in ``frontend/src/components/govern/mockData.ts``,
#:     which already ships as the non-AI half of the framework picker
#:     ``risk/RiskControls.tsx`` renders. ``soc2`` is spelled as
#:     ``models/govern_compliance_evidence.ComplianceFramework.SOC2`` already spells it, so
#:     this is not a third spelling of SOC 2.
#:
#: Anything beyond those has no consumer in this repo, and inventing scope is how a picker
#: fills up with terms no gate reads.
_OFF_CATALOG_FRAMEWORKS: Dict[str, str] = {
    "ecoa": "ECOA (Reg B)",
    "fcra": "FCRA",
    "fha": "Fair Housing Act",
    "hmda": "HMDA (Reg C)",
    "soc2": "SOC 2",
    "glba": "GLBA",
    "ccpa": "CCPA",
}

# A term that is BOTH hand-authored above and present in the catalog would silently keep
# `catalog_framework=None` and go on reporting "no catalog controls" after the controls
# arrived. Refusing at import is the only shape that cannot be missed - the fix is to delete
# the hand-authored row, not to reorder the merge.
_shadowed: Tuple[str, ...] = tuple(
    sorted(set(_OFF_CATALOG_FRAMEWORKS) & set(CATALOG_FRAMEWORK_META))
)
if _shadowed:
    raise ValueError(
        "core/use_case_declarations: "
        f"{', '.join(_shadowed)} is hand-authored in _OFF_CATALOG_FRAMEWORKS and is now "
        "also in the compliance catalog. Delete the hand-authored row so the term carries "
        "the catalog's framework id and stops reporting that no controls exist for it."
    )

#: THE VOCABULARY. The fifteen catalog frameworks are DERIVED from
#: ``core.compliance_catalog.CATALOG_FRAMEWORK_META`` - never retyped - because that module
#: exists specifically to end the two-hand-maintained-catalogs state its own docstring
#: describes, and a hand-typed copy here would be the third.
#:
#: THE THREE REGISTERED ALIASES ARE DELIBERATELY NOT ACCEPTED. ``api/routes/
#: govern_compliance.FRAMEWORK_ALIAS_TO_CANONICAL`` maps ``osfi-e-23 -> osfi-e23``,
#: ``naic-model-bulletin -> naic-ai`` and ``colorado-sb-205 -> colorado-ai-act``, and that
#: route accepts both sides so stored attestations keep resolving. A DECLARATION has no such
#: history to honour, and admitting a synonym set here would mean two spellings a use case
#: can be in scope of one framework under, with nothing to resolve a disagreement between
#: them - the rule ``AGENT_USE_CASE_TAG`` states ("deliberately ONE key, with no synonym
#: set") after two services read two spellings of it. ``osfi-e-23`` is refused by name, with
#: the canonical spelling in the error.
REGULATORY_FRAMEWORKS: Dict[str, RegulatoryFrameworkTerm] = {
    **{
        framework_id: RegulatoryFrameworkTerm(
            label=str(meta.get("name") or framework_id),
            catalog_framework=framework_id,
        )
        for framework_id, meta in CATALOG_FRAMEWORK_META.items()
    },
    **{
        framework_id: RegulatoryFrameworkTerm(label=label, catalog_framework=None)
        for framework_id, label in _OFF_CATALOG_FRAMEWORKS.items()
    },
    DECLARED_NONE: RegulatoryFrameworkTerm(
        label="None apply (assessed)", catalog_framework=None
    ),
}


# ───────────────────────────── deployment regions ─────────────────────────────

#: An AWS region code. SHAPE-validated, not enumerated: AWS adds regions, and a closed set
#: baked into a release would refuse a region that launched after it - at which point an
#: operator cannot declare the truth and declares nothing, putting REQ-04 back where it
#: started.
#:
#: The leading token is 2 to 4 characters because ``eusc-de-east-1`` (European Sovereign
#: Cloud) exists alongside ``us-east-1``; the middle is one or more lowercase words so
#: ``us-gov-west-1`` and ``ap-southeast-4`` both match; the tail is the ordinal.
#:
#: NOTHING IS EXPANDED. A Cost Explorer style abbreviation (``USW2``, ``APS3``) is REFUSED
#: rather than mapped, because ``APS3`` is ``ap-south-1`` and not ``ap-southeast-3`` - a
#: mapping table that got that wrong would read the wrong region's resources and publish a
#: confident wrong answer, which is the failure recorded against exactly this translation.
AWS_REGION_RE: re.Pattern[str] = re.compile(r"^[a-z]{2,4}(-[a-z]+)+-\d{1,2}$")

#: A bound on the stored list. Larger than the number of AWS regions, so it cannot refuse a
#: true declaration; present so arbitrary operator input cannot grow the record without
#: limit, since every one of these values reaches an API response.
MAX_DEPLOYMENT_REGIONS = 64


# ───────────────────────────── the selected model ─────────────────────────────

#: The charset of a declared model identifier. Loose ON PURPOSE - it has to admit a Bedrock
#: model id (``anthropic.claude-sonnet-4-5-20250929-v1:0``), a cross-region id
#: (``us.anthropic.claude-opus-4-8``), a LiteLLM provider-qualified id
#: (``openai/gpt-4o``) and an application inference profile NAME
#: (``ava-evaluation_judge-us-anthropic-claude-sonnet-4-6``). A structural regex that
#: required a ``provider.model`` shape would refuse the last of those, which is the one
#: spelling that makes Tier 1 cost attribution possible.
DECLARED_MODEL_RE: re.Pattern[str] = re.compile(r"^[a-z0-9][a-z0-9._:/-]{0,168}[a-z0-9]$")

#: An ARN is REFUSED, and this check is load-bearing rather than redundant: an
#: ``arn:aws:bedrock:us-east-1:<account>:inference-profile/...`` string satisfies
#: DECLARED_MODEL_RE's charset in full. Two reasons to refuse it rather than reduce it:
#: a profile ARN embeds the ACCOUNT ID, and this value is stored and then rendered in gate
#: evidence and API responses where account ids must not appear; and reducing it with
#: ``core/model_id.canonical_model_id`` would store something other than what was declared.
#: So the operator is asked for the profile's id instead, which identifies the same profile
#: and carries no account.
_ARN_RE: re.Pattern[str] = re.compile(r"\barn:")

#: A bare 12-digit run is an AWS account id by shape. Checked separately from _ARN_RE
#: because a non-ARN string can carry one.
_ACCOUNT_ID_RE: re.Pattern[str] = re.compile(r"\b\d{12}\b")

MAX_DECLARED_MODEL_LENGTH = 170


# ───────────────────────────── the coercions ─────────────────────────────


def _vocabulary_order(vocabulary: Dict[str, object]) -> Dict[str, int]:
    """Term id -> its position in the vocabulary's declaration order."""
    return {term_id: index for index, term_id in enumerate(vocabulary)}


def _coerce_vocabulary_list(
    value: object,
    *,
    vocabulary: Dict[str, object],
    field_name: str,
) -> Optional[List[str]]:
    """Validate a multi-valued declaration against a controlled vocabulary.

    Outcomes, deliberately distinct and in this order:

      * ``None``, or a list that is empty once blanks are dropped -> ``None``. NOT
        DECLARED. An empty list is never returned, so no caller can store the "assessed,
        none apply" claim by accident.
      * a list of known terms -> deduplicated and sorted into the vocabulary's own
        declaration order.
      * ``DECLARED_NONE`` together with any other term -> ``ValueError``. A contradiction.
      * anything else -> ``ValueError``. An unknown term is REFUSED, never dropped:
        silently discarding it would store a shorter declaration than the operator made and
        report the gate as satisfied over a list missing the framework that mattered.

    Sorted rather than stored in the order supplied, because order carries no meaning here -
    nothing declares a primary classification or a lead framework - and a stable order makes
    two identical declarations compare equal. If a primary ever matters it needs its own
    field, not position zero.
    """
    if value is None:
        return None
    if isinstance(value, (str, bytes)):
        raise ValueError(
            f"{field_name} must be a list of terms, not a single string; got {value!r}"
        )
    if not isinstance(value, (list, tuple, set, frozenset)):
        raise ValueError(f"{field_name} must be a list of terms; got {type(value).__name__}")

    terms: List[str] = []
    for raw in value:  # type: ignore[union-attr]
        if not isinstance(raw, str):
            raise ValueError(
                f"{field_name} entries must be strings; got {type(raw).__name__}"
            )
        term = raw.strip().lower()
        if not term:
            continue
        if term not in vocabulary:
            # `raw`, not the lower-cased `term`. The message has to quote what the caller
            # SUPPLIED or they cannot find it in their own input - a 422 naming
            # 'nist_ai_rmf' for a payload containing 'NIST_AI_RMF' reads as a value nobody
            # sent. Same convention as `_coerce_foundry_slug`'s `got {value!r}`.
            raise ValueError(
                f"{raw!r} is not a recognised {field_name} term. Accepted terms: "
                f"{', '.join(sorted(vocabulary))}."
            )
        terms.append(term)

    if not terms:
        return None

    unique = set(terms)
    if DECLARED_NONE in unique and len(unique) > 1:
        others = ", ".join(sorted(unique - {DECLARED_NONE}))
        raise ValueError(
            f"{field_name} cannot combine {DECLARED_NONE!r} with {others}: "
            f"{DECLARED_NONE!r} declares that none apply, so it is exclusive. Drop it, or "
            "drop the other terms."
        )

    order = _vocabulary_order(vocabulary)
    return sorted(unique, key=lambda term: order[term])


def coerce_data_classifications(value: object) -> Optional[List[str]]:
    """REQ-06's field. See ``_coerce_vocabulary_list`` for the outcomes."""
    return _coerce_vocabulary_list(
        value,
        vocabulary=DATA_CLASSIFICATIONS,  # type: ignore[arg-type]
        field_name="data_classifications",
    )


def coerce_regulatory_frameworks(value: object) -> Optional[List[str]]:
    """REQ-08's field. See ``_coerce_vocabulary_list`` for the outcomes."""
    return _coerce_vocabulary_list(
        value,
        vocabulary=REGULATORY_FRAMEWORKS,  # type: ignore[arg-type]
        field_name="regulatory_frameworks",
    )


def coerce_deployment_regions(value: object) -> Optional[List[str]]:
    """REQ-04's field: a list of AWS region codes, shape-validated and never expanded.

    Same three-outcome contract as the vocabulary lists - ``None`` for not declared, a
    sorted deduplicated list for declared, ``ValueError`` for a malformed entry. There is
    deliberately no ``DECLARED_NONE`` member here: a use case that runs nowhere has no
    deployment to declare regions for, which is a different statement from "assessed, none
    apply" and belongs to ``status`` / ``deployment_environment`` rather than to this field.
    """
    if value is None:
        return None
    if isinstance(value, (str, bytes)):
        raise ValueError(
            "deployment_regions must be a list of AWS region codes, not a single string; "
            f"got {value!r}. One region is a one-element list."
        )
    if not isinstance(value, (list, tuple, set, frozenset)):
        raise ValueError(
            f"deployment_regions must be a list of AWS region codes; got "
            f"{type(value).__name__}"
        )

    regions: List[str] = []
    for raw in value:  # type: ignore[union-attr]
        if not isinstance(raw, str):
            raise ValueError(
                f"deployment_regions entries must be strings; got {type(raw).__name__}"
            )
        region = raw.strip().lower()
        if not region:
            continue
        if not AWS_REGION_RE.match(region):
            raise ValueError(
                f"{raw!r} is not an AWS region code matching {AWS_REGION_RE.pattern} "
                "(e.g. us-east-1, ap-southeast-4, us-gov-west-1, eusc-de-east-1). An "
                "abbreviation such as 'USW2' is refused rather than expanded: 'APS3' is "
                "ap-south-1, not ap-southeast-3, so a mapping would read the wrong region."
            )
        regions.append(region)

    if not regions:
        return None

    unique = sorted(set(regions))
    if len(unique) > MAX_DEPLOYMENT_REGIONS:
        raise ValueError(
            f"deployment_regions carries {len(unique)} distinct regions, above the "
            f"{MAX_DEPLOYMENT_REGIONS} this field stores."
        )
    return unique


def coerce_selected_model_id(value: object) -> Optional[str]:
    """REQ-03's field: the model this use case selected, stored as declared.

    Four outcomes:

      * ``None`` / blank -> ``None``. NOT DECLARED. REQ-03's reason says why no read can
        substitute: ``GetAgent.foundationModel`` answers for classic Bedrock agents only,
        and an AgentCore runtime's model lives inside the container image with no field on
        ``GetAgentRuntime`` at all, so there is nothing to roll up.
      * a well-formed identifier -> stripped and lower-cased, and otherwise UNTOUCHED. Not
        reduced to a canonical id: ``core/model_id.canonical_model_id`` is the right thing
        on a read path that has to collapse ``global.x``, ``us.x`` and an ARN onto one key,
        and the wrong thing here, where the value IS the declaration. A gate or a join that
        wants the canonical key calls that function itself.
      * an ARN, or anything carrying a 12-digit account id -> ``ValueError``. See
        ``_ARN_RE``.
      * anything else -> ``ValueError``, never a silent ``None``. ``None`` reads downstream
        as "no model declared", which is a different and reassuring fact, and would hide the
        typo that produced it - the rule ``_coerce_foundry_slug`` states for the Foundry
        slug.

    Lower-cased rather than preserved because ``core/model_id._REGION_PREFIX`` matches
    ``us.`` / ``global.`` CASE-SENSITIVELY, so a declaration stored with capitals would fail
    the prefix strip at join time and mint a second key for one model - the exact
    double-counting ``core/model_id.py`` exists to prevent. Every Bedrock, LiteLLM and
    inference-profile identifier on this estate is already lower-case.
    """
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(
            f"selected_model_id must be a string; got {type(value).__name__}"
        )
    candidate = value.strip()
    if not candidate:
        return None
    if _ARN_RE.search(candidate.lower()):
        raise ValueError(
            "selected_model_id must not be an ARN. An inference-profile ARN embeds the AWS "
            "account id, and this value is rendered in gate evidence and API responses. "
            "Declare the profile's id or the model id instead (e.g. "
            "'anthropic.claude-sonnet-4-5-20250929-v1:0')."
        )
    if _ACCOUNT_ID_RE.search(candidate):
        raise ValueError(
            "selected_model_id contains a 12-digit run, which is an AWS account id by "
            "shape. Declare the model id or the inference-profile id, neither of which "
            "carries an account."
        )
    if len(candidate) > MAX_DECLARED_MODEL_LENGTH:
        raise ValueError(
            f"selected_model_id is {len(candidate)} characters, above the "
            f"{MAX_DECLARED_MODEL_LENGTH} this field stores."
        )
    lowered = candidate.lower()
    if not DECLARED_MODEL_RE.match(lowered):
        raise ValueError(
            f"{value!r} is not a model identifier matching {DECLARED_MODEL_RE.pattern}. "
            "Accepted shapes: a Bedrock model id "
            "('anthropic.claude-sonnet-4-5-20250929-v1:0'), a cross-region id "
            "('us.anthropic.claude-opus-4-8'), a LiteLLM provider-qualified id "
            "('openai/gpt-4o'), or an application inference profile id."
        )
    return lowered


# ───────────────────────────── the annotated field types ─────────────────────────────
#
# THE TYPES CARRY THE COERCION, not the declaration sites. ``UseCaseUpdate`` in
# ``models/prioritization.py`` re-declares every field instead of inheriting from
# ``UseCaseBase``, so a validator attached per declaration would exist twice for each of
# these four fields and the two copies are what drift. Same device, same reason, as
# ``FoundrySlug`` in that file.
#
# ``BeforeValidator`` rather than ``AfterValidator`` because the coercions take raw input -
# a value off a form, a spreadsheet paste, a DynamoDB blob - and decide between None, a
# normalised value and a refusal. An AfterValidator would run only once pydantic had
# already accepted the shape, which is too late to turn a blank into None.

SelectedModelId = Annotated[Optional[str], BeforeValidator(coerce_selected_model_id)]
DeploymentRegions = Annotated[
    Optional[List[str]], BeforeValidator(coerce_deployment_regions)
]
DataClassifications = Annotated[
    Optional[List[str]], BeforeValidator(coerce_data_classifications)
]
RegulatoryFrameworks = Annotated[
    Optional[List[str]], BeforeValidator(coerce_regulatory_frameworks)
]


# ───────────────────────────── published vocabulary ─────────────────────────────


class DataClassificationOption(BaseModel):
    """One data-classification term, on the wire."""

    id: str
    label: str
    scheme: str = Field(
        description=f"{SCHEME_SENSITIVITY} | {SCHEME_REGULATED_CATEGORY} | "
                    f"{SCHEME_DECLARED_NONE}"
    )
    anchor: str = Field(description="What an assessor matches to pick this term.")


class RegulatoryFrameworkOption(BaseModel):
    """One framework term, on the wire."""

    id: str
    label: str
    catalog_framework: Optional[str] = Field(
        default=None,
        description=(
            "The compliance catalog's framework id, or null when the catalog carries NO "
            "controls for this framework. The null is the finding: declaring such a "
            "framework creates an obligation AVA cannot yet evidence."
        ),
    )


class DeclarationVocabulary(BaseModel):
    """The two controlled vocabularies, plus the shapes the two free-text fields accept.

    SERVED RATHER THAN DUPLICATED IN TYPESCRIPT. A picker built from a hand-kept TS copy of
    these terms is the hand-maintained-list defect this repo has 29 recorded instances of,
    and the specific failure here would be silent in the worst direction: the form would
    offer a term the validator refuses (a 422 the operator cannot act on) or omit one the
    validator accepts (a declaration nobody can make). One list, fetched, and a GRC
    calibration edit reaches the form with no second edit.

    The regexes are published as strings so the form can pre-validate without a round trip
    and still be describing the server's actual rule rather than a TS approximation of it.
    """

    data_classifications: Tuple[DataClassificationOption, ...]
    regulatory_frameworks: Tuple[RegulatoryFrameworkOption, ...]
    declared_none_term: str = Field(
        description=(
            "The exclusive term meaning 'assessed, and none apply'. Distinct from leaving "
            "the field unset, which means not declared."
        )
    )
    aws_region_pattern: str
    selected_model_pattern: str
    catalog_framework_count: int = Field(
        description="How many of the framework terms the compliance catalog backs."
    )


def declaration_vocabulary() -> DeclarationVocabulary:
    """The vocabulary a form must render and the server will validate against.

    Built from the same dicts the coercions read, so there is no second source to drift.
    """
    return DeclarationVocabulary(
        data_classifications=tuple(
            DataClassificationOption(
                id=term_id, label=term.label, scheme=term.scheme, anchor=term.anchor
            )
            for term_id, term in DATA_CLASSIFICATIONS.items()
        ),
        regulatory_frameworks=tuple(
            RegulatoryFrameworkOption(
                id=term_id,
                label=term.label,
                catalog_framework=term.catalog_framework,
            )
            for term_id, term in REGULATORY_FRAMEWORKS.items()
        ),
        declared_none_term=DECLARED_NONE,
        aws_region_pattern=AWS_REGION_RE.pattern,
        selected_model_pattern=DECLARED_MODEL_RE.pattern,
        catalog_framework_count=sum(
            1 for term in REGULATORY_FRAMEWORKS.values() if term.catalog_framework
        ),
    )


def catalog_backed_frameworks(declared: Optional[Sequence[str]]) -> Tuple[str, ...]:
    """The catalog framework ids among ``declared``. Empty for None or for ``DECLARED_NONE``.

    The join a compliance read should go through, so no caller has to know that seven of the
    terms map to nothing. Returns a tuple and never raises: it is handed values that already
    passed ``coerce_regulatory_frameworks``.
    """
    if not declared:
        return ()
    out: List[str] = []
    for term_id in declared:
        term = REGULATORY_FRAMEWORKS.get(term_id)
        if term is not None and term.catalog_framework:
            out.append(term.catalog_framework)
    return tuple(out)


def frameworks_without_catalog_controls(
    declared: Optional[Iterable[str]],
) -> Tuple[str, ...]:
    """Declared framework terms the compliance catalog carries NO controls for.

    The other half of ``catalog_backed_frameworks``, published rather than inferred from the
    difference, so a caller reporting "this use case declares 3 frameworks and AVA can
    evidence 1" names the other two instead of leaving a reader to subtract.
    """
    if not declared:
        return ()
    return tuple(
        term_id
        for term_id in declared
        if term_id != DECLARED_NONE
        and (term := REGULATORY_FRAMEWORKS.get(term_id)) is not None
        and not term.catalog_framework
    )
