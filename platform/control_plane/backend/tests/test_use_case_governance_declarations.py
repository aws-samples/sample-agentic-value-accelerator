"""The four governance declarations: unset is not empty, and the vocabulary is derived.

WHAT THIS PINS, AND WHY EACH PIN EARNS ITS PLACE
------------------------------------------------
``models/govern_use_case_gates.py`` grades four approval-gate requirements as
``unmeasurable`` for one reason only - the use-case record carries no field to read:
REQ-03 ``model``, REQ-04 ``deploymentRegions``, REQ-06 ``dataClassifications``,
REQ-08 ``frameworks``. The four fields added to ``UseCaseBase`` close that, and three
properties have to hold or the fields make the gate table WORSE rather than better:

1. **UNSET IS NOT EMPTY, AND BOTH DIFFER FROM "NONE APPLY".** Three states, and a gate
   reports a different verdict for each. ``[]`` is never stored, never returned and never
   read as the assessed-none case. The failure this prevents is already recorded on REQ-19:
   the source platform's fair-lending test reads an absent framework mapping as an absent
   obligation, so every unassessed use case PASSES it.

2. **THE VOCABULARY IS DERIVED FROM THE COMPLIANCE CATALOG, NOT RETYPED.** ``15``
   framework ids already exist in ``core/compliance_catalog.py``, which exists specifically
   to end a two-hand-maintained-catalogs state. A third copy here would be the same defect,
   so the tests below compare against ``CATALOG_FRAMEWORK_META`` itself and go red if a
   term is hand-typed.

3. **NOTHING COMPUTES FROM AN UNSET FIELD.** This file's model defaults all 25 sub-scores
   to 3, so an unscored use case computes risk 9 of 25 and 'CONDITIONAL GO'. Adding a
   fifth field that behaved that way would repeat exactly the defect ``scoring_is_default``
   exists to expose, so ``compute()`` is asserted byte-identical with and without the
   declarations.

MUTATION-TESTED. Every assertion here was checked against a deliberately broken source -
see the module's own notes where a pin exists because the obvious weaker version passed
over the mutation.
"""

from __future__ import annotations

import importlib
import json
import re
from typing import Any, Dict, List, Optional

import pytest
from pydantic import ValidationError

from core import ttl_cache
from core.compliance_catalog import CATALOG_FRAMEWORK_META
from core.use_case_declarations import (
    AWS_REGION_RE,
    DATA_CLASSIFICATIONS,
    DECLARED_MODEL_RE,
    DECLARED_NONE,
    MAX_DEPLOYMENT_REGIONS,
    REGULATORY_FRAMEWORKS,
    SCHEME_DECLARED_NONE,
    SCHEME_REGULATED_CATEGORY,
    SCHEME_SENSITIVITY,
    catalog_backed_frameworks,
    coerce_data_classifications,
    coerce_deployment_regions,
    coerce_regulatory_frameworks,
    coerce_selected_model_id,
    declaration_vocabulary,
    frameworks_without_catalog_controls,
)
from models.govern_compliance_evidence import ComplianceFramework
from models.govern_marketplace import ListingBase
from models.prioritization import (
    DimensionWeights,
    Scores,
    UseCase,
    UseCaseCreate,
    UseCaseUpdate,
    compute,
)
from services.prioritization_service import PrioritizationService
from services.use_case_scope_resolver import (
    DECLARABLE_GOVERNANCE_FIELDS,
    UseCaseScopeResolver,
    _NON_DECLARED_FIELDS,
)

TABLE = "test-prioritization"
REGION = "us-east-1"

#: The three framework spellings `api/routes/govern_compliance.FRAMEWORK_ALIAS_TO_CANONICAL`
#: registers. Written out rather than imported: importing the route constant would make this
#: test pass for the wrong reason if the alias map were ever merged into the declaration
#: vocabulary - the point is that these strings are NOT accepted, whatever that map says.
_REGISTERED_ALIASES = ("osfi-e-23", "naic-model-bulletin", "colorado-sb-205")


@pytest.fixture(autouse=True)
def _isolate_cache():
    """The resolver caches its governance map process-wide; clear it around every test."""
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


# --------------------------------------------------------------------------------------
# Fakes
# --------------------------------------------------------------------------------------


class _FakeTable:
    """Records writes and answers get_item/scan from scripted items."""

    def __init__(self, stored: Optional[Dict[str, Any]] = None, items: Optional[List] = None):
        self.stored = stored
        self.items = items or []
        self.puts: List[Dict[str, Any]] = []

    def put_item(self, Item):  # noqa: N803 - boto3's keyword, matched deliberately
        self.puts.append(Item)
        return {}

    def get_item(self, Key):  # noqa: N803 - boto3's keyword, matched deliberately
        return {"Item": self.stored} if self.stored is not None else {}

    def scan(self, **kwargs):
        return {"Items": self.items}


def _svc(table: _FakeTable) -> PrioritizationService:
    svc = PrioritizationService(table_name=TABLE, region=REGION)
    svc.table = table
    return svc


def _create_req(**kwargs: Any) -> UseCaseCreate:
    kwargs.setdefault("scores", Scores())
    kwargs.setdefault("weights", DimensionWeights())
    return UseCaseCreate(**kwargs)


def _resolver(items: List[Dict[str, Any]]) -> UseCaseScopeResolver:
    r = UseCaseScopeResolver(table_name=TABLE, region=REGION)
    r.table = _FakeTable(items=items)
    return r


def _stored(uc_id: str, **declarations: Any) -> Dict[str, Any]:
    """A stored item whose `data` blob carries exactly the named keys plus a name."""
    body: Dict[str, Any] = {"use_case_id": uc_id, "name": f"UC {uc_id}"}
    body.update(declarations)
    return {"use_case_id": uc_id, "data": json.dumps(body)}


# ======================================================================================
# 1. The vocabulary is DERIVED, not retyped
# ======================================================================================


def test_every_catalog_framework_is_a_term_carrying_its_own_catalog_id():
    """The 15 catalog ids must each be a term, and each must map to ITSELF.

    MUTATION NOTE: an earlier version asserted only `set(CATALOG_FRAMEWORK_META) <=
    set(REGULATORY_FRAMEWORKS)`, which passed over a mutation that hand-typed one id into
    `_OFF_CATALOG_FRAMEWORKS` - the key was still present, with `catalog_framework=None`,
    so the term reported "no controls exist for this framework" about a framework with 274
    of them. Asserting the MAPPING is what catches it.
    """
    assert CATALOG_FRAMEWORK_META, "the compliance catalog loaded no frameworks"
    for framework_id in CATALOG_FRAMEWORK_META:
        term = REGULATORY_FRAMEWORKS.get(framework_id)
        assert term is not None, f"{framework_id} is in the catalog but not a declarable term"
        assert term.catalog_framework == framework_id, (
            f"{framework_id} is a catalog framework but its term maps to "
            f"{term.catalog_framework!r}, so a compliance join through it finds nothing"
        )


def test_the_term_set_accounts_for_every_term_exactly_once():
    """An accounting identity over the vocabulary: catalog + off-catalog + the sentinel.

    A cardinality pin AND a partition, because either alone is weak: the count alone
    tolerates a term moving between the two groups, and the partition alone tolerates a
    term being dropped from both.
    """
    catalog = {k for k, v in REGULATORY_FRAMEWORKS.items() if v.catalog_framework}
    off_catalog = {
        k
        for k, v in REGULATORY_FRAMEWORKS.items()
        if not v.catalog_framework and k != DECLARED_NONE
    }
    assert catalog == set(CATALOG_FRAMEWORK_META)
    assert len(catalog) == 15, f"the catalog has {len(catalog)} frameworks, not 15"
    assert off_catalog == {"ecoa", "fcra", "fha", "hmda", "soc2", "glba", "ccpa"}
    assert DECLARED_NONE in REGULATORY_FRAMEWORKS
    assert len(REGULATORY_FRAMEWORKS) == len(catalog) + len(off_catalog) + 1 == 23


def test_the_four_fair_lending_frameworks_are_declarable_and_have_no_catalog_controls():
    """REQ-19's applicability test needs ECOA/FCRA/FHA/HMDA by name, and the catalog has none.

    Both halves matter. Without the terms, the one gate that consumes a framework mapping
    still cannot establish applicability. And each must report `catalog_framework=None`,
    because declaring it creates an obligation AVA holds no controls to evidence - a
    non-null here would claim coverage that does not exist.
    """
    for framework_id in ("ecoa", "fcra", "fha", "hmda"):
        term = REGULATORY_FRAMEWORKS[framework_id]
        assert term.catalog_framework is None
        assert framework_id not in CATALOG_FRAMEWORK_META


def test_soc2_reuses_the_spelling_the_evidence_chain_already_ships():
    """Not a third spelling of SOC 2. Compared against the enum, not against a literal."""
    assert ComplianceFramework.SOC2.value in REGULATORY_FRAMEWORKS
    assert ComplianceFramework.SOC2.value == "soc2"


@pytest.mark.parametrize("alias", _REGISTERED_ALIASES)
def test_a_registered_compliance_alias_is_refused_not_canonicalised(alias: str):
    """ONE spelling per framework, with no synonym set.

    `govern_compliance.py` accepts these three so STORED ATTESTATIONS keep resolving. A
    DECLARATION has no such history, and admitting a synonym would mean two spellings a use
    case can be in scope of one framework under, with nothing to resolve a disagreement
    between them. `osfi-e-23` differs from `osfi-e23` by one hyphen, which is precisely why
    it must raise rather than be guessed at.
    """
    assert alias not in REGULATORY_FRAMEWORKS
    with pytest.raises(ValueError) as exc:
        coerce_regulatory_frameworks([alias])
    assert alias in str(exc.value)


def test_the_sensitivity_terms_are_the_set_the_marketplace_already_documents():
    """REUSE, VERIFIED - parsed out of the other field's own description, not retyped here.

    `govern_marketplace.ListingBase.data_classification` documents
    `public | internal | confidential | restricted`, and `A2AGovernance.tsx` /
    `AgentResourceInventory.tsx` render the same four. A fifth spelling of a four-level
    ladder is how `osfi-e-23` and `osfi-e23` came to both ship, so this derives the
    expected set from that field rather than stating it.
    """
    description = ListingBase.model_fields["data_classification"].description or ""
    documented = {t for t in re.findall(r"[a-z]+", description) if t != "or"}
    ours = {k for k, v in DATA_CLASSIFICATIONS.items() if v.scheme == SCHEME_SENSITIVITY}
    assert documented, "the marketplace field no longer documents its vocabulary"
    assert ours == documented, (
        f"the sensitivity terms {sorted(ours)} have drifted from the set the marketplace "
        f"field documents, {sorted(documented)}"
    )


def test_every_data_classification_term_carries_a_scheme_and_an_anchor():
    """An anchor per term, because a label alone is unanswerable.

    Two assessors reading 'Confidential' disagree about whether internal-only customer data
    qualifies; the anchor is what they match. Same reasoning as `RiskFactor.anchor`.
    """
    schemes = {SCHEME_SENSITIVITY, SCHEME_REGULATED_CATEGORY, SCHEME_DECLARED_NONE}
    assert len(DATA_CLASSIFICATIONS) == 12
    for term_id, term in DATA_CLASSIFICATIONS.items():
        assert term.scheme in schemes, f"{term_id} has an unknown scheme {term.scheme!r}"
        assert len(term.anchor) > 20, f"{term_id} has no usable anchor"
        assert term.label.strip()
    assert DATA_CLASSIFICATIONS[DECLARED_NONE].scheme == SCHEME_DECLARED_NONE
    # Exactly one term is the sentinel, in each vocabulary.
    assert [
        t for t in DATA_CLASSIFICATIONS.values() if t.scheme == SCHEME_DECLARED_NONE
    ] == [DATA_CLASSIFICATIONS[DECLARED_NONE]]


def test_cardholder_data_is_not_spelled_as_the_pci_framework_id():
    """A data class is not a framework. `pci-dss` is the catalog's framework id."""
    assert "cardholder-data" in DATA_CLASSIFICATIONS
    assert "pci-dss" not in DATA_CLASSIFICATIONS
    assert ComplianceFramework.PCI_DSS.value == "pci-dss"


def test_a_hand_authored_term_that_enters_the_catalog_refuses_to_import():
    """The shadow guard, exercised rather than asserted from its source text.

    Reloading the module with a catalog that now contains `ecoa` must RAISE. Without the
    guard the merge order silently wins and the term keeps `catalog_framework=None`, so it
    goes on reporting that no controls exist for a framework that has them - a wrong answer
    with no symptom.
    """
    import core.compliance_catalog as catalog_module
    import core.use_case_declarations as declarations_module

    original = catalog_module.CATALOG_FRAMEWORK_META
    try:
        catalog_module.CATALOG_FRAMEWORK_META = {
            **original,
            "ecoa": {"name": "ECOA", "full_name": "ECOA", "total_controls": 3},
        }
        with pytest.raises(ValueError) as exc:
            importlib.reload(declarations_module)
        assert "ecoa" in str(exc.value)
    finally:
        catalog_module.CATALOG_FRAMEWORK_META = original
        importlib.reload(declarations_module)

    # And the reload left a working module behind, so the rest of the suite is honest.
    assert importlib.import_module("core.use_case_declarations").DECLARED_NONE == DECLARED_NONE


def test_the_catalog_join_helpers_split_the_declaration_both_ways():
    """Both halves are PUBLISHED, so a reader never has to subtract to find the gap."""
    declared = ["eu-ai-act", "ecoa", "sr26-2"]
    assert catalog_backed_frameworks(declared) == ("eu-ai-act", "sr26-2")
    assert frameworks_without_catalog_controls(declared) == ("ecoa",)
    # The sentinel is a declaration, not a framework, so it is in neither half.
    assert catalog_backed_frameworks([DECLARED_NONE]) == ()
    assert frameworks_without_catalog_controls([DECLARED_NONE]) == ()
    # And NOT DECLARED is not an empty declaration.
    assert catalog_backed_frameworks(None) == ()
    assert frameworks_without_catalog_controls(None) == ()


# ======================================================================================
# 2. Unset / empty / "none apply" are three states
# ======================================================================================


@pytest.mark.parametrize(
    "coerce",
    [coerce_data_classifications, coerce_regulatory_frameworks, coerce_deployment_regions],
    ids=["data_classifications", "regulatory_frameworks", "deployment_regions"],
)
@pytest.mark.parametrize(
    "unset", [None, [], (), ["  "], ["", "   "]], ids=["none", "empty", "tuple", "blank", "blanks"]
)
def test_an_unset_multi_valued_declaration_is_none_and_never_an_empty_list(coerce, unset):
    """Every "nothing supplied" shape collapses to None, so `[]` is never stored.

    Asserted with `is None` rather than a falsy check: `[] == []` is falsy too, and a
    falsy assertion here would pass over the exact mutation this test exists to catch.
    """
    assert coerce(unset) is None


@pytest.mark.parametrize(
    "coerce", [coerce_data_classifications, coerce_regulatory_frameworks],
    ids=["data_classifications", "regulatory_frameworks"],
)
def test_declared_none_survives_as_itself_and_is_not_folded_to_unset(coerce):
    """The middle state. If this folded to None the field could not express an assessment."""
    assert coerce([DECLARED_NONE]) == [DECLARED_NONE]
    assert coerce([f"  {DECLARED_NONE.upper()}  "]) == [DECLARED_NONE]


@pytest.mark.parametrize(
    ("coerce", "other"),
    [(coerce_data_classifications, "pii"), (coerce_regulatory_frameworks, "ecoa")],
    ids=["data_classifications", "regulatory_frameworks"],
)
def test_declared_none_cannot_be_combined_with_a_real_term(coerce, other):
    """`['none-apply', 'pii']` is a contradiction, not a list. Both orders raise."""
    for value in ([DECLARED_NONE, other], [other, DECLARED_NONE]):
        with pytest.raises(ValueError) as exc:
            coerce(value)
        assert DECLARED_NONE in str(exc.value)
        assert other in str(exc.value)


@pytest.mark.parametrize(
    ("coerce", "bad"),
    [
        (coerce_data_classifications, "PERSONALLY_IDENTIFIABLE"),
        (coerce_regulatory_frameworks, "gdpr"),
        (coerce_regulatory_frameworks, "NIST_AI_RMF"),
    ],
)
def test_an_unknown_term_is_refused_and_never_silently_dropped(coerce, bad):
    """Dropping it would store a SHORTER declaration than the operator made.

    `NIST_AI_RMF` is the governance-assessment wizard's SCREAMING_SNAKE spelling and `gdpr`
    is close to the evidence chain's `gdpr-ai` - both are the near-misses a lenient
    validator would swallow, leaving a gate reporting a framework mapping that omits the
    framework that mattered.
    """
    with pytest.raises(ValueError) as exc:
        coerce([bad])
    assert bad in str(exc.value)


@pytest.mark.parametrize(
    "coerce",
    [coerce_data_classifications, coerce_regulatory_frameworks, coerce_deployment_regions],
)
def test_a_bare_string_is_refused_rather_than_iterated_into_characters(coerce):
    """`'pii'` would otherwise iterate to `['p','i','i']` and raise an unreadable error."""
    with pytest.raises(ValueError) as exc:
        coerce("pii")
    assert "list" in str(exc.value)


def test_a_declaration_is_deduplicated_and_sorted_into_the_vocabularys_own_order():
    """Order is DATA - the vocabulary's declaration order - not alphabetical, not as supplied.

    So two identical declarations compare equal, and a renderer gets the GRC team's order.
    """
    order = list(DATA_CLASSIFICATIONS)
    supplied = ["credentials", "pii", "public", "pii"]
    result = coerce_data_classifications(supplied)
    assert result == sorted(set(supplied), key=order.index)
    assert result == ["public", "pii", "credentials"]
    assert result != sorted(set(supplied)), "sorted alphabetically, not by vocabulary order"


# ======================================================================================
# 3. Deployment regions: shape-validated, never expanded
# ======================================================================================


@pytest.mark.parametrize(
    "region",
    [
        "us-east-1",
        "eu-west-3",
        "ap-southeast-4",
        "ca-central-1",
        "il-central-1",
        "cn-north-1",
        "us-gov-west-1",      # four segments
        "eusc-de-east-1",     # a FOUR-character leading token; European Sovereign Cloud
    ],
)
def test_a_real_aws_region_code_is_accepted(region: str):
    assert coerce_deployment_regions([region]) == [region]


@pytest.mark.parametrize(
    "bad",
    [
        "USW2",           # a Cost Explorer style abbreviation
        "APS3",           # ap-south-1, NOT ap-southeast-3 - the recorded wrong mapping
        "us_east_1",
        "us-east",        # no ordinal
        "useast1",
        "us-east-1a",     # an availability zone is not a region
        "arn:aws:iam::1:x",
    ],
)
def test_a_non_region_is_refused_rather_than_expanded_or_dropped(bad: str):
    """`APS3` is the one that matters: a map would read the WRONG region's resources."""
    with pytest.raises(ValueError) as exc:
        coerce_deployment_regions([bad])
    assert bad in str(exc.value)
    assert "APS3" in str(exc.value) or "ap-south-1" in str(exc.value)


def test_regions_are_lowercased_deduplicated_and_sorted():
    assert coerce_deployment_regions(
        ["  US-EAST-1 ", "eu-west-1", "us-east-1"]
    ) == ["eu-west-1", "us-east-1"]


def test_the_region_list_is_bounded_and_the_test_crosses_the_boundary():
    """BOTH SIDES of the bound, because a fixture that never crosses it proves nothing.

    The bound is above every count of AWS regions, so it can never refuse a true
    declaration - which is also what makes a naive fixture vacuous. These two lists sit
    exactly either side of it.
    """
    assert MAX_DEPLOYMENT_REGIONS >= 36, "the bound could refuse a real estate"
    at_limit = [f"us-east-{n}" for n in range(1, MAX_DEPLOYMENT_REGIONS + 1)]
    assert len(coerce_deployment_regions(at_limit)) == MAX_DEPLOYMENT_REGIONS
    over_limit = at_limit + ["eu-west-1"]
    with pytest.raises(ValueError) as exc:
        coerce_deployment_regions(over_limit)
    assert str(MAX_DEPLOYMENT_REGIONS) in str(exc.value)


def test_the_region_pattern_is_the_one_the_vocabulary_publishes():
    """The form pre-validates with this string, so it has to be the server's actual rule."""
    assert declaration_vocabulary().aws_region_pattern == AWS_REGION_RE.pattern
    assert re.compile(declaration_vocabulary().aws_region_pattern).match("us-east-1")


# ======================================================================================
# 4. The selected model: declared, never normalised, never an ARN
# ======================================================================================


@pytest.mark.parametrize(
    "model",
    [
        "anthropic.claude-sonnet-4-5-20250929-v1:0",
        "us.anthropic.claude-opus-4-8",
        "global.anthropic.claude-opus-5",
        "amazon.nova-pro-v1:0",
        "openai/gpt-4o",                                        # LiteLLM provider-qualified
        "ava-evaluation_judge-us-anthropic-claude-sonnet-4-6",  # an inference profile id
    ],
)
def test_every_model_identifier_shape_this_estate_uses_is_accepted(model: str):
    """The profile id is the load-bearing case: it has no `provider.model` structure.

    A structural regex requiring a dot would refuse it, and that is the one spelling that
    makes Tier 1 cost attribution possible.
    """
    assert coerce_selected_model_id(model) == model


def test_a_declared_model_is_lowercased_and_stripped_but_NOT_canonicalised():
    """The declaration is the value. `canonical_model_id` is for READ-path joins.

    `us.` must survive: reducing it here would store something other than what the operator
    declared, and `core/inference_profiles.bare_model_id` records the sharp version of why -
    a profile wraps exactly one model, so a version-trimming match changes which model
    serves a request.
    """
    assert coerce_selected_model_id("  US.Anthropic.Claude-Opus-4-8 ") == (
        "us.anthropic.claude-opus-4-8"
    )
    from core.model_id import canonical_model_id

    stored = coerce_selected_model_id("us.anthropic.claude-opus-4-8")
    assert stored.startswith("us."), "the cross-region prefix was stripped at WRITE time"
    assert canonical_model_id(stored) == "anthropic.claude-opus-4-8"


@pytest.mark.parametrize(
    "arn",
    [
        "arn:aws:bedrock:us-east-1:123456789012:inference-profile/ava-judge",
        "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0",
        "ARN:AWS:BEDROCK:us-east-1:123456789012:inference-profile/x",
    ],
)
def test_an_arn_is_refused_because_it_carries_an_account_id_into_every_response(arn):
    """Load-bearing, not redundant: an ARN satisfies the model-id CHARSET in full.

    The first assertion proves that claim rather than asserting it in prose - delete the
    `arn:` guard and the charset regex alone would ACCEPT every one of these, so the two
    checks are not interchangeable and neither is redundant.
    """
    charset_ok = DECLARED_MODEL_RE.match(arn.lower().replace("::", ":"))
    assert charset_ok, (
        f"{arn!r} no longer satisfies the model-id charset, so this test has stopped "
        "demonstrating why the explicit arn: guard is needed"
    )
    with pytest.raises(ValueError) as exc:
        coerce_selected_model_id(arn)
    assert "ARN" in str(exc.value)
    assert "account" in str(exc.value)


def test_a_bare_account_id_is_refused_separately_from_an_arn():
    """A non-ARN string can still carry one, so the two checks are not interchangeable."""
    with pytest.raises(ValueError) as exc:
        coerce_selected_model_id("custom-model-123456789012")
    assert "account" in str(exc.value)
    # 11 and 13 digits are not account ids by shape and must not be refused.
    assert coerce_selected_model_id("custom-model-12345678901") is not None


@pytest.mark.parametrize("blank", [None, "", "   "])
def test_a_blank_model_is_not_declared_rather_than_a_sentinel(blank):
    assert coerce_selected_model_id(blank) is None


@pytest.mark.parametrize("bad", ["Bad Model!", "has space", "model#1", "a", "x" * 200])
def test_a_malformed_model_raises_rather_than_collapsing_to_none(bad: str):
    """None would read downstream as 'no model declared' and hide the typo permanently."""
    with pytest.raises(ValueError):
        coerce_selected_model_id(bad)


# ======================================================================================
# 5. The model: additive, backward compatible, nothing computed
# ======================================================================================


def test_the_four_fields_are_on_the_create_payload_and_the_partial_update():
    """`UseCaseUpdate` does NOT inherit `UseCaseBase`, so a field can be on one and not the other.

    A field missing from `UseCaseUpdate` is dropped by FastAPI before the service sees it,
    so a PUT carrying it succeeds and changes nothing - the quietest possible failure.
    Asserted as a SUBSET relation over every declarable field rather than four `in` checks,
    so a FIFTH field added to the base and forgotten on the update also goes red.
    """
    fields = ("selected_model_id", "deployment_regions", "data_classifications",
              "regulatory_frameworks")
    for field in fields:
        assert field in UseCaseCreate.model_fields, f"{field} missing from UseCaseCreate"
        assert field in UseCaseUpdate.model_fields, f"{field} missing from UseCaseUpdate"
    # The general relation: everything on the record except its server-owned attributes
    # must be settable through a partial update.
    server_owned = {"use_case_id", "created_at", "updated_at", "created_by", "computed"}
    assert set(UseCase.model_fields) - server_owned <= set(UseCaseUpdate.model_fields)


def test_a_record_stored_before_the_fields_existed_still_loads():
    """Backward compatibility against 10 real rows, not a hypothetical.

    `_from_item` rehydrates from `data` alone, so a blob with none of the four keys must
    load and read as undeclared - not raise, and not acquire a value.
    """
    body = UseCase(use_case_id="uc-0123456789", name="KYC triage").model_dump(mode="json")
    for field in ("selected_model_id", "deployment_regions", "data_classifications",
                  "regulatory_frameworks"):
        body.pop(field)
    item = {"data": json.dumps(body)}
    loaded = _svc(_FakeTable())._from_item(item)
    assert loaded.selected_model_id is None
    assert loaded.deployment_regions is None
    assert loaded.data_classifications is None
    assert loaded.regulatory_frameworks is None


def test_the_declarations_round_trip_through_the_stored_item():
    table = _FakeTable()
    uc = _svc(table).create(
        _create_req(
            name="KYC triage",
            selected_model_id="anthropic.claude-sonnet-4-5-20250929-v1:0",
            deployment_regions=["us-east-1", "eu-west-1"],
            data_classifications=["pii", "confidential"],
            regulatory_frameworks=["eu-ai-act", "ecoa"],
        )
    )
    body = json.loads(table.puts[0]["data"])
    assert body["selected_model_id"] == "anthropic.claude-sonnet-4-5-20250929-v1:0"
    assert body["deployment_regions"] == ["eu-west-1", "us-east-1"]
    assert body["data_classifications"] == ["confidential", "pii"]
    assert body["regulatory_frameworks"] == ["eu-ai-act", "ecoa"]
    reloaded = _svc(_FakeTable())._from_item(table.puts[0])
    assert reloaded.model_dump(mode="json")["deployment_regions"] == uc.deployment_regions


def test_the_declarations_are_not_promoted_to_top_level_attributes():
    """Not join keys, so they stay inside `data` - and a NULL attribute is never written.

    The promoted set is allowlisted in `_to_item`; four new NULL attributes on every
    use case is what an unguarded promotion would produce.
    """
    table = _FakeTable()
    _svc(table).create(_create_req(name="x"))
    item = table.puts[0]
    for field in ("selected_model_id", "deployment_regions", "data_classifications",
                  "regulatory_frameworks"):
        assert field not in item, f"{field} was promoted to a top-level attribute"
    assert [k for k, v in item.items() if v is None] == []


def test_an_empty_list_supplied_at_create_is_stored_as_unset_not_as_assessed_none():
    """The whole point, at the write boundary. `[]` in, `null` stored, and NOT `[]`."""
    table = _FakeTable()
    _svc(table).create(
        _create_req(name="x", data_classifications=[], regulatory_frameworks=[])
    )
    body = json.loads(table.puts[0]["data"])
    assert body["data_classifications"] is None
    assert body["regulatory_frameworks"] is None


def test_an_update_that_does_not_mention_a_declaration_leaves_it_alone():
    """`model_dump(exclude_none=True)` drops the unmentioned fields, so nothing is cleared."""
    table = _FakeTable()
    created = _svc(table).create(
        _create_req(name="x", data_classifications=["pii"], selected_model_id="amazon.nova-pro-v1:0")
    )
    stored = table.puts[0]
    svc = _svc(_FakeTable(stored=stored))
    updated = svc.update(created.use_case_id, UseCaseUpdate(name="renamed"))
    assert updated.data_classifications == ["pii"]
    assert updated.selected_model_id == "amazon.nova-pro-v1:0"


def test_an_update_can_change_a_declaration_including_to_assessed_none():
    table = _FakeTable()
    created = _svc(table).create(_create_req(name="x", regulatory_frameworks=["ecoa"]))
    svc = _svc(_FakeTable(stored=table.puts[0]))
    updated = svc.update(
        created.use_case_id, UseCaseUpdate(regulatory_frameworks=[DECLARED_NONE])
    )
    assert updated.regulatory_frameworks == [DECLARED_NONE]


def test_nothing_computes_from_the_declarations():
    """The defect this file's scoring model already has, deliberately not repeated.

    25 sub-scores default to 3, so an unscored use case computes risk 9 of 25 and
    'CONDITIONAL GO'. A declaration that moved any of those numbers would be a fifth way
    for an unset field to produce a confident-looking value.
    """
    bare = UseCase(name="x")
    declared = UseCase(
        name="x",
        selected_model_id="amazon.nova-pro-v1:0",
        deployment_regions=["us-east-1"],
        data_classifications=["pii", "restricted"],
        regulatory_frameworks=["eu-ai-act"],
    )
    assert compute(bare).model_dump() == compute(declared).model_dump()
    # And the known-defect baseline is unchanged, so this test fails if the scoring moves.
    assert compute(bare).risk_score == 9
    assert compute(bare).go_no_go.value == "CONDITIONAL GO"


def test_a_malformed_declaration_is_a_422_shaped_refusal_not_a_silent_drop():
    with pytest.raises(ValidationError):
        UseCaseCreate(name="x", deployment_regions=["USW2"])
    with pytest.raises(ValidationError):
        UseCaseUpdate(regulatory_frameworks=["osfi-e-23"])


# ======================================================================================
# 6. The read path: governance_map carries all four
# ======================================================================================


def test_the_governance_map_carries_every_declaration():
    resolver = _resolver([
        _stored(
            "uc-0123456789",
            selected_model_id="amazon.nova-pro-v1:0",
            deployment_regions=["us-east-1"],
            data_classifications=["pii"],
            regulatory_frameworks=["eu-ai-act"],
        )
    ])
    declared, live, note = resolver.governance_map()
    assert live is True
    row = declared["uc-0123456789"]
    assert row.selected_model_id == "amazon.nova-pro-v1:0"
    assert row.deployment_regions == ["us-east-1"]
    assert row.data_classifications == ["pii"]
    assert row.regulatory_frameworks == ["eu-ai-act"]
    assert "1 registered use case(s) read" in note


@pytest.mark.parametrize(
    "stored_value", [[], None, "pii", {"a": 1}, 3, ["", "  "]],
    ids=["empty", "null", "string", "dict", "number", "blanks"],
)
def test_a_blob_value_that_is_not_a_populated_list_reads_as_undeclared(stored_value):
    """An `[]` left by a hand edit must NOT read as the assessed-none case.

    Crediting a record with a determination nobody made is the alarming direction, so the
    read folds every non-list and the empty list to None.
    """
    resolver = _resolver([_stored("uc-0123456789", data_classifications=stored_value)])
    declared, _live, _note = resolver.governance_map()
    assert declared["uc-0123456789"].data_classifications is None


def test_assessed_none_survives_the_read():
    resolver = _resolver([_stored("uc-0123456789", regulatory_frameworks=[DECLARED_NONE])])
    declared, _live, _note = resolver.governance_map()
    assert declared["uc-0123456789"].regulatory_frameworks == [DECLARED_NONE]


def test_the_declarable_field_set_is_derived_from_the_model_not_hand_typed():
    """So a sixth declaration cannot be left out of the published `declared` count.

    Both directions: the exclusion list has no stale entry (a rename would otherwise widen
    the set silently), and every declarable field is present.
    """
    from core.use_case_scope import DeclaredGovernance

    model_fields = set(DeclaredGovernance.model_fields)
    assert _NON_DECLARED_FIELDS <= model_fields, (
        f"stale exclusions: {sorted(_NON_DECLARED_FIELDS - model_fields)}"
    )
    assert set(DECLARABLE_GOVERNANCE_FIELDS) == model_fields - _NON_DECLARED_FIELDS
    for field in ("selected_model_id", "deployment_regions", "data_classifications",
                  "regulatory_frameworks", "deployment_environment", "autonomy_scope_level"):
        assert field in DECLARABLE_GOVERNANCE_FIELDS
    # The computed pair is excluded on purpose: both are non-null on an unscored record.
    assert "risk_score" not in DECLARABLE_GOVERNANCE_FIELDS
    assert "go_no_go" not in DECLARABLE_GOVERNANCE_FIELDS


def test_a_use_case_declaring_only_a_model_is_counted_as_declaring_something():
    """The field-drop defect, pinned. The old predicate named three fields by hand.

    A use case that declares ONLY a model would have been counted as declaring nothing, and
    the understatement is invisible because the number is plausible either way.
    """
    resolver = _resolver([
        _stored("uc-0000000001", selected_model_id="amazon.nova-pro-v1:0"),
        _stored("uc-0000000002", regulatory_frameworks=["ecoa"]),
        _stored("uc-0000000003", deployment_regions=["us-east-1"]),
        _stored("uc-0000000004", data_classifications=["pii"]),
        _stored("uc-0000000005"),
    ])
    _declared, _live, note = resolver.governance_map()
    assert "4 declare at least one governance attribute" in note


def test_an_unreadable_table_names_how_many_attributes_went_unknown():
    """`live=False` is UNKNOWN, not undeclared, and the note must say so for all of them."""
    from botocore.exceptions import ClientError

    resolver = UseCaseScopeResolver(table_name=TABLE, region=REGION)

    class _Denied:
        def scan(self, **kwargs):
            raise ClientError(
                {"Error": {"Code": "AccessDeniedException", "Message": "no"}}, "Scan"
            )

    resolver.table = _Denied()
    declared, live, note = resolver.governance_map()
    assert declared == {} and live is False
    assert f"all {len(DECLARABLE_GOVERNANCE_FIELDS)} declared" in note
    assert "AccessDeniedException" in note
    # The two words are asserted separately rather than as one phrase: the phrase is a
    # wording choice, the distinction is the contract.
    assert "UNKNOWN" in note and "not undeclared" in note


# ======================================================================================
# 7. The served vocabulary is the one the server validates against
# ======================================================================================


def test_the_served_vocabulary_is_the_same_dicts_the_coercions_read():
    """One source. A served term the coercion refuses is a 422 nobody can act on."""
    v = declaration_vocabulary()
    assert [o.id for o in v.data_classifications] == list(DATA_CLASSIFICATIONS)
    assert [o.id for o in v.regulatory_frameworks] == list(REGULATORY_FRAMEWORKS)
    assert v.declared_none_term == DECLARED_NONE
    assert v.selected_model_pattern == DECLARED_MODEL_RE.pattern
    assert v.catalog_framework_count == len(CATALOG_FRAMEWORK_META) == 15
    # Every served term must actually coerce, in both vocabularies.
    for option in v.data_classifications:
        assert coerce_data_classifications([option.id]) == [option.id]
    for option in v.regulatory_frameworks:
        assert coerce_regulatory_frameworks([option.id]) == [option.id]


def test_the_served_framework_rows_publish_the_catalog_null_rather_than_hiding_it():
    v = declaration_vocabulary()
    nulls = [o.id for o in v.regulatory_frameworks if o.catalog_framework is None]
    assert set(nulls) == {"ecoa", "fcra", "fha", "hmda", "soc2", "glba", "ccpa", DECLARED_NONE}
    assert len(v.regulatory_frameworks) - len(nulls) == v.catalog_framework_count


def test_the_route_is_registered_and_cannot_be_shadowed_by_the_id_route():
    """`/declaration-vocabulary` must be declared BEFORE `/{use_case_id}`.

    FastAPI matches in declaration order, so the reverse would make every request to it
    resolve as a use-case lookup for the literal id 'declaration-vocabulary' - a 404 that
    looks like a missing record rather than a routing mistake.
    """
    import main

    paths = [getattr(r, "path", "") for r in main.app.routes]
    vocab = "/api/v1/prioritization/declaration-vocabulary"
    by_id = "/api/v1/prioritization/{use_case_id}"
    assert vocab in paths, f"{vocab} is not registered"
    assert by_id in paths
    assert paths.index(vocab) < paths.index(by_id)
