"""Every template the product ships must pass its own schema.

THE GATE WHOSE ABSENCE LET THIS SHIP. `schemas/template_metadata_schema.json` is the
schema `POST /api/v1/templates/{id}/validate` validates against, and nothing anywhere
checked it against the templates the product actually ships. When this module was
written it rejected ALL 32 of them, eight distinct ways:

  required: pattern_type                23 templates had no pattern_type at all
  parameters[].type enum                22 parameter definitions (number, list(string),
                                        list(object), map(string))
  type enum                             10 templates (reference, module)
  frameworks[].path ^src/...            8 templates (agent, agents, agent-backend,
                                        agentcore_sars, concierge_agent, sample-agent,
                                        agent/use_cases/.../src/langchain_langgraph)
  parameters[].name ^[a-z]...           7 definitions (MODEL_ID, AWS_REGION, LOG_LEVEL,
                                        APPROVAL_TABLE_NAME)
  deployment_patterns[].path ^iac/...   7 templates ('.' and 'infrastructure')
  pattern_type enum                     2 templates (multi-agent-demo, human-in-the-loop)
  parameters required: type             1 definition with no declared type

The 32 templates are what customers receive, so the data was taken as authoritative and
the schema widened to match it, value set by value set, derived from a survey of all 32
rather than from the handful anyone happened to notice. `test_the_schema_still_rejects_
what_it_should` is the other half of that bargain: a schema that accepts everything is
as useless as one that accepts nothing, so the widening is pinned against the shapes it
must still refuse.

Two halves of "valid" are checked separately and for different reasons:

* the JSON schema, which is the published contract, and
* `TemplateMetadata`, the Pydantic union of both template.json generations, which is
  what `TemplateCatalog` actually loads. A template that fails that one is not merely
  invalid, it is INVISIBLE - `_load_template` logs and returns None, so it drops out of
  the catalog and reads as "that template does not exist".

THE ELEVEN MODULAR FIELDS ARE NOW DECLARED TOO. `tier`, `category`, `iac_options`,
`includes`, `aws_services`, `frameworks_list`, `built_with`, `resources`, `learn_more`,
`pattern_description` and `hidden` were on disk and in the schema's `description` as
deliberately UNCHECKED. That was defensible while the schema was being repaired and is
not defensible now: they are the fields that drive the catalog UI, and two of them
(`tier`, `includes`) are what `validate_structure` reads to decide what a template's
directory must contain — so they went from unchecked to load-bearing. Each was surveyed
across all 32 manifests before being added, enumerated where the value space is finite
and typed without an enum where it is genuinely open; all eleven are optional, because no
template declares all of them. The value sets are pinned in MEASURED_MODULAR below.

`TemplateValidator.validate_structure` is checked by
`tests/test_shipped_templates_pass_structure_validation.py`. This docstring used to record
that all 32 shipped templates failed it as well — it required `src/`, `iac/`, `README.md`,
`requirements.txt` and `Dockerfile` of every template — and deferred the question of which
of those five is genuinely required of a template that ships only IaC, or only agent code.
That decision has been made the same way this one was, by deriving the requirement from
the catalog: `requirements.txt` was removed (nothing satisfies it), `README.md` was
downgraded to a warning (30 of 32), and `src/`, `iac/` and `Dockerfile` became dependent
on the template's own declared `includes` and `tier`. All 32 now pass, so
`POST /templates/{id}/validate` returns valid=true for the whole catalog instead of
valid=false for the whole catalog.

The directories are resolved from the repo layout, not from `settings.TEMPLATES_DIR`.
That setting resolves to `backend/templates` on a host checkout and is only correct when
`TEMPLATES_PATH`/`REFERENCE_IMPLEMENTATIONS_DIR` are set, as the Dockerfile sets them -
so reading it here would make this gate pass vacuously over an empty directory, which is
precisely the failure this module exists to prevent. The count assertions are the
backstop for the same reason.
"""

import json
from pathlib import Path

import jsonschema
import pytest

from models.template import TemplateMetadata
from services.template_catalog import TemplateCatalog
from services.template_validator import TemplateValidator

# tests -> backend -> control_plane -> platform -> repo root
REPO_ROOT = Path(__file__).resolve().parents[4]
MODULAR_DIR = REPO_ROOT / "platform" / "control_plane" / "templates"
REFERENCE_DIR = REPO_ROOT / "applications" / "reference_implementations"

# Both generations, loaded into the SAME catalog by TemplateCatalog.__init__.
EXPECTED_MODULAR = 23
# 10 -> 11 on 2026-11-25: origin/main added the secure-agentcore-app reference
# implementation (commit 154a133f, 2026-11-20) and these pins were never re-derived, so
# four cardinality gates across four files had been failing on main since that date. The
# gates were right - the catalog changed and nobody looked. Every delta in this file and
# in the three others traces to that one template.
EXPECTED_REFERENCE = 11
EXPECTED_TOTAL = EXPECTED_MODULAR + EXPECTED_REFERENCE


def _manifests(directory: Path) -> list:
    return sorted(directory.glob("*/template.json"))


MODULAR = _manifests(MODULAR_DIR)
REFERENCE = _manifests(REFERENCE_DIR)
ALL_MANIFESTS = MODULAR + REFERENCE

# Parametrize on the directory name, not on the path: a pytest id that starts with "/"
# is read by rich as a closing markup tag and kills the run's terminal summary (see
# tests/conftest.py).
ALL_IDS = [p.parent.name for p in ALL_MANIFESTS]


def _load(path: Path) -> dict:
    # encoding is explicit: this repo has had real cp1252 corruption on Windows, and this
    # module reads 32 JSON files.
    return json.loads(path.read_text(encoding="utf-8"))


# --- the gate cannot pass vacuously ----------------------------------------------------


def test_both_template_directories_were_found_and_are_the_expected_size():
    assert MODULAR_DIR.is_dir(), MODULAR_DIR
    assert REFERENCE_DIR.is_dir(), REFERENCE_DIR
    assert len(MODULAR) == EXPECTED_MODULAR, [p.parent.name for p in MODULAR]
    assert len(REFERENCE) == EXPECTED_REFERENCE, [p.parent.name for p in REFERENCE]
    assert len(ALL_MANIFESTS) == EXPECTED_TOTAL


def test_the_catalog_loads_every_manifest_that_exists_on_disk():
    """A template.json that parses as JSON but fails TemplateMetadata is not invalid, it
    is absent: _load_template logs the exception and returns None."""
    catalog = TemplateCatalog(
        templates_dir=str(MODULAR_DIR), extra_dirs=[str(REFERENCE_DIR)]
    )
    loaded = {t.metadata.id for t in catalog.list_templates()}
    on_disk = {_load(p)["id"] for p in ALL_MANIFESTS}

    assert on_disk - loaded == set(), f"on disk but not in the catalog: {sorted(on_disk - loaded)}"
    assert len(loaded) == EXPECTED_TOTAL


# --- the gate itself -------------------------------------------------------------------


@pytest.mark.parametrize("manifest", ALL_MANIFESTS, ids=ALL_IDS)
def test_every_shipped_template_passes_the_json_schema(manifest):
    """iter_errors, not validate: `validate` stops at the first failure, and the whole
    reason this went unnoticed is that nobody saw the second one."""
    validator = TemplateValidator()
    errors = sorted(
        jsonschema.Draft7Validator(validator.schema).iter_errors(_load(manifest)),
        key=lambda e: list(e.absolute_path),
    )
    rendered = [
        f"{'/'.join(str(x) for x in e.absolute_path) or '(root)'}: {e.message}" for e in errors
    ]
    assert not errors, f"{manifest.parent.name} fails its own schema:\n  " + "\n  ".join(rendered)


@pytest.mark.parametrize("manifest", ALL_MANIFESTS, ids=ALL_IDS)
def test_every_shipped_template_passes_the_validator_the_endpoint_uses(manifest):
    """The same check through `TemplateValidator.validate_metadata`, which is the
    function `POST /templates/{id}/validate` reaches, including its semantic pass
    (duplicate paths, duplicate parameter names, empty job events)."""
    result = TemplateValidator().validate_metadata(_load(manifest))
    assert result.valid, f"{manifest.parent.name}: {result.errors}"


@pytest.mark.parametrize("manifest", ALL_MANIFESTS, ids=ALL_IDS)
def test_every_shipped_template_parses_into_the_pydantic_union(manifest):
    metadata = TemplateMetadata(**_load(manifest))
    assert metadata.id == manifest.parent.name or metadata.id, metadata.id


# --- the value sets, derived from the data rather than quoted ---------------------------
#
# Each expected set below is the set MEASURED across all 32 manifests. They are asserted
# as equalities, not subsets, so adding a template with a new value for a constrained
# field fails here and makes someone widen the schema deliberately rather than discover
# six months later that the validate endpoint has been returning 400 for it.


def _collected(field: str) -> set:
    values = set()
    for manifest in ALL_MANIFESTS:
        metadata = _load(manifest)
        if field in ("pattern_type", "type"):
            values.add(metadata.get(field))
        elif field == "frameworks.path":
            values.update(f.get("path") for f in metadata.get("frameworks") or [])
        elif field == "frameworks.id":
            values.update(f.get("id") for f in metadata.get("frameworks") or [])
        elif field == "deployment_patterns.path":
            values.update(p.get("path") for p in metadata.get("deployment_patterns") or [])
        elif field == "deployment_patterns.id":
            values.update(p.get("id") for p in metadata.get("deployment_patterns") or [])
        elif field == "parameters.type":
            values.update(p.get("type") for p in metadata.get("parameters") or [])
        elif field == "jobs.name":
            values.update(j.get("name") for j in metadata.get("jobs") or [])
        else:  # pragma: no cover - a typo in a test parametrisation
            raise AssertionError(f"unhandled field {field}")
    return values


# None is a member wherever it appears: it means "no template declares this", and that is
# a measured fact about the catalog, not a hole in the survey.
MEASURED = {
    # "evaluation" added 2026-10-29: ai-eval-platform arrived from origin/main declaring it,
    # and the schema did not accept the value until this merge widened it.
    "pattern_type": {None, "orchestration", "rag", "human-in-the-loop", "multi-agent-demo", "evaluation"},
    "type": {None, "reference", "foundation", "module"},
    # "infrastructure" and "src/infrastructure" are GONE, and their removal was the point.
    # `foundation-stack` and `llm-gateway` each declared a single framework
    # {id: "infrastructure", name: "Infrastructure Only", path: "src/infrastructure"} —
    # and neither ships a `src/` directory at all, so the declared path pointed at
    # nothing. There was no real directory to repoint it at either: foundation-stack ships
    # only `iac/` and `template.json`, and `iac/` is already declared by
    # deployment_patterns[0].path, so aiming a framework entry at it would make the IaC
    # directory masquerade as agent-framework code.
    #
    # The entry was removed rather than corrected, because both manifests already assert
    # in two other places that they ship no agent code (`includes.agent_code: false` and
    # `frameworks_list: []`) — the frameworks[] entry contradicted its own siblings. Its
    # only other effect was a phantom facet: Template.supports_framework returned True for
    # these two, so GET /api/v1/templates?framework=infrastructure returned them and
    # get_statistics published "infrastructure" alongside strands and langgraph as if it
    # were an agent framework.
    #
    # The irony worth recording: "src/infrastructure" was the ONLY value the old
    # ^src/[a-z][a-z0-9_]*$ pattern on frameworks[].path accepted, so the constraint that
    # rejected 8 valid templates was enforcing a prefix used solely by the two broken
    # entries.
    "frameworks.id": {"strands", "langchain_langgraph"},
    # "ai-agent/src" added 2026-11-25 by secure-agentcore-app (154a133f). The value
    # set is pinned as an equality precisely so a new path cannot appear unnoticed -
    # see the src/infrastructure note above, where a dangling path survived because
    # nothing compared the whole set.
    "frameworks.path": {
        "ai-agent/src",
        "agent",
        "agents",
        "agent-backend",
        "agentcore_sars",
        "concierge_agent",
        "sample-agent",
        "src/strands",
        "agent/use_cases/kyc_governance_insights/src/langchain_langgraph",
    },
    # "cloudformation" added 2026-11-25 by secure-agentcore-app, which ships a
    # CloudFormation deployment pattern - the first template to do so, where the other
    # three patterns were terraform, cdk and bash.
    "deployment_patterns.id": {"terraform", "cdk", "bash", "cloudformation"},
    "deployment_patterns.path": {".", "iac/terraform", "infrastructure"},
    "parameters.type": {
        None,
        "string",
        "boolean",
        "number",
        "list(string)",
        "list(object)",
        "map(string)",
    },
    "jobs.name": {"onboarding", "offboarding"},
}


@pytest.mark.parametrize("field", sorted(MEASURED))
def test_the_shipped_value_set_for_each_constrained_field_is_unchanged(field):
    assert _collected(field) == MEASURED[field]


# --- the value-set tables are pinned to the schema, not to themselves -------------------
#
# WHY. Every assertion about MEASURED, MEASURED_MODULAR and DECLARING_COUNTS is
# parametrized over the dict ITSELF, so deleting a key deleted its own check and this file
# stayed green. Mutation-confirmed 2026-11-09, all three:
#
#   * `MEASURED["deployment_patterns.id"]` removed -> 211 to 210 passed, and that value set
#     was then checked by nothing;
#   * `DECLARING_COUNTS["resources"]` removed -> 211 to 209, and `resources` lost its
#     optionality and no-default checks too;
#   * MUST_STILL_REJECT's "a traversing framework path" (`../../secrets`) removed ->
#     211 to 210, with a path-traversal shape no longer refused by anything;
#   * MUST_STILL_ACCEPT's "a parameter with an explicitly null type" removed -> 211 to 210.
#
# The schema is the external artifact these tables describe, so it is the population. Two
# identities are derived from it below, and what cannot be derived gets a cardinality pin.


def _enum_locations(node, path=()) -> set:
    """Every location in the schema that closes a value space with an ``enum``.

    Returned as the dotted names `_collected` uses, so the two sides are directly
    comparable. `items` does not extend the path: a list-valued field and a scalar one are
    the same field as far as the survey is concerned.
    """
    found = set()
    if not isinstance(node, dict):
        return found
    if "enum" in node:
        found.add(".".join(path))
    for container in ("properties", "patternProperties"):
        for name, sub in (node.get(container) or {}).items():
            found |= _enum_locations(sub, path + (name,))
    if isinstance(node.get("items"), dict):
        found |= _enum_locations(node["items"], path)
    for combinator in ("allOf", "anyOf", "oneOf"):
        for sub in node.get(combinator) or []:
            found |= _enum_locations(sub, path)
    return found - {""}


def test_every_enum_in_the_schema_has_its_shipped_value_set_pinned():
    """THE IDENTITY THAT MAKES THE TABLES ABOVE A GATE.

    An `enum` is a closed decision about what the product accepts. If one exists with no
    measured value set behind it, nobody is checking that the shipped data still fits it —
    which is the exact failure this module was written for: the schema rejected all 32
    templates and no gate could say so.

    Asserted with NO exemption list, because none is needed: all 8 enum locations are
    pinned today. An enum added to the schema without a survey of the catalog fails here.
    """
    locations = _enum_locations(TemplateValidator().schema)
    assert len(locations) >= 8, (
        f"only {len(locations)} enum locations were read from the schema; the walker is "
        f"broken, so this test was about to pass without measuring anything"
    )

    pinned = set(MEASURED) | set(MEASURED_MODULAR)
    unpinned = sorted(locations - pinned)
    assert unpinned == [], (
        f"these schema enums have no measured value set in MEASURED or MEASURED_MODULAR, "
        f"so the shipped data is no longer surveyed against them: {unpinned}"
    )


#: CARDINALITY PIN for the three value-set tables.
#:
#: The enum identity above binds the 8 keys that correspond to a schema `enum`. It cannot
#: bind the other four — `frameworks.id`, `frameworks.path`, `deployment_patterns.id`,
#: `deployment_patterns.path` — because the schema constrains those with a PATTERN rather
#: than an enum, and a pattern has no finite value set to compare against. They are pinned
#: here as equalities anyway, deliberately: `src/infrastructure` was removed from
#: `frameworks.path` and the whole point of that fix was that the value set is small,
#: known, and must not silently grow. DECLARING_COUNTS is a count table and has no
#: external population at all — "how many of the 33 declare each field" is a measurement,
#: so its membership is asserted literally and its values by the tests above.
MEASURED_KEYS = frozenset(
    {
        "pattern_type",
        "type",
        "frameworks.id",
        "frameworks.path",
        "deployment_patterns.id",
        "deployment_patterns.path",
        "parameters.type",
        "jobs.name",
    }
)
MEASURED_MODULAR_KEYS = frozenset({"tier", "category", "iac_options", "frameworks_list"})
DECLARING_COUNTS_KEYS = frozenset(
    {
        "tier",
        "category",
        "iac_options",
        "includes",
        "aws_services",
        "frameworks_list",
        "built_with",
        "resources",
        "learn_more",
        "pattern_description",
        "hidden",
    }
)


def test_the_value_set_tables_have_not_been_quietly_shrunk():
    """A deleted key used to take its own only assertion with it."""
    assert set(MEASURED) == MEASURED_KEYS, set(MEASURED).symmetric_difference(MEASURED_KEYS)
    assert set(MEASURED_MODULAR) == MEASURED_MODULAR_KEYS, set(
        MEASURED_MODULAR
    ).symmetric_difference(MEASURED_MODULAR_KEYS)
    assert set(DECLARING_COUNTS) == DECLARING_COUNTS_KEYS, set(
        DECLARING_COUNTS
    ).symmetric_difference(DECLARING_COUNTS_KEYS)
    # "the eleven modular fields" is load-bearing prose in this module's docstring.
    assert len(DECLARING_COUNTS) == 11
    assert len(MEASURED) == 8
    assert len(MEASURED_MODULAR) == 4


def test_the_collector_is_not_vacuous():
    """`_collected` and `_collected_modular` gutted to return an empty set would satisfy
    every equality above that happens to expect an empty set, and there is one (`None`-only
    sets are not empty, but a future one could be). Proven against real fields instead."""
    assert _collected("pattern_type"), "the survey collected nothing for pattern_type"
    assert _collected_modular("tier"), "the modular survey collected nothing for tier"
    assert _collected("frameworks.id") != _collected("frameworks.path")


def test_no_framework_declares_a_path_that_is_not_on_disk():
    """What made `src/infrastructure` a defect rather than a style question. Every
    remaining declared path resolves, which is also what `validate_structure` enforces
    per-template — asserted here as a set-level fact so a new manifest cannot reintroduce
    a dangling path and have it noticed only by one parametrized case."""
    dangling = []
    for manifest in ALL_MANIFESTS:
        for framework in _load(manifest).get("frameworks") or []:
            path = framework.get("path")
            if path and not (manifest.parent / path).exists():
                dangling.append(f"{manifest.parent.name}: {path}")
    assert dangling == [], dangling


def test_infrastructure_is_no_longer_published_as_an_agent_framework():
    """The phantom facet. `get_statistics` unions frameworks[].id with frameworks_list,
    so the removed entry was appearing in the API's framework list."""
    catalog = TemplateCatalog(
        templates_dir=str(MODULAR_DIR), extra_dirs=[str(REFERENCE_DIR)]
    )
    assert "infrastructure" not in catalog.get_statistics()["frameworks"]
    assert catalog.list_templates(framework="infrastructure") == []


# --- the eleven modular fields ----------------------------------------------------------
#
# Surveyed the same way and asserted the same way. Where a set is finite it is asserted as
# an EQUALITY, so a new value fails here and forces a deliberate schema decision rather
# than a 400 from the validate endpoint six months later. Where the value space is
# genuinely open (aws_services, built_with, pattern_description) only the shape is pinned.

MEASURED_MODULAR = {
    "tier": {"infrastructure", "starter", "code"},
    "category": {
        "agent_pattern",
        "agent_scaffold",
        "api",
        "auth",
        "compute",
        "integration",
        "knowledge",
        "memory",
        "observability",
        "security",
        "tools",
    },
    "iac_options": {"terraform", "cdk"},
    "frameworks_list": {"langgraph", "strands"},
}

#: How many of the 32 declare each field at all. Absence is a measured fact, so it is
#: measured: every one of the eleven is optional precisely because these are not 32.
DECLARING_COUNTS = {
    "tier": 23,
    "category": 23,
    "iac_options": 23,
    "includes": 23,
    "aws_services": 23,
    "frameworks_list": 23,
    # 25 -> 26 on 2026-11-25: secure-agentcore-app declares built_with, and it is the
    # ONLY key in this table that it declares - measured with this gate's own
    # predicate (key PRESENCE, not truthiness; a truthiness count reports 12 and
    # would have sent me "fixing" six pins that were never stale).
    "built_with": 26,
    "resources": 19,
    "learn_more": 23,
    "pattern_description": 8,
    # 3 -> 4 on 2026-10-29: ai-eval-platform (origin/main) declares `hidden`.
    "hidden": 4,
}


def _collected_modular(field: str) -> set:
    values = set()
    for manifest in ALL_MANIFESTS:
        metadata = _load(manifest)
        if field not in metadata:
            continue
        value = metadata[field]
        if isinstance(value, list):
            values.update(value)
        else:
            values.add(value)
    return values


@pytest.mark.parametrize("field", sorted(MEASURED_MODULAR))
def test_the_shipped_value_set_for_each_new_enum_is_unchanged(field):
    assert _collected_modular(field) == MEASURED_MODULAR[field]


@pytest.mark.parametrize("field", sorted(DECLARING_COUNTS))
def test_how_many_templates_declare_each_new_field_is_unchanged(field):
    declaring = [m.parent.name for m in ALL_MANIFESTS if field in _load(m)]
    assert len(declaring) == DECLARING_COUNTS[field], sorted(declaring)


@pytest.mark.parametrize("field", sorted(DECLARING_COUNTS))
def test_every_new_field_is_optional(field):
    """None of the eleven is declared by all 32, so requiring any of them would reject a
    shipped template. Absence is unchecked, not failed."""
    schema = TemplateValidator().schema
    assert field in schema["properties"], field
    assert field not in schema["required"], field
    assert DECLARING_COUNTS[field] < EXPECTED_TOTAL


@pytest.mark.parametrize("field", sorted(MEASURED_MODULAR))
def test_the_new_enums_cover_the_shipped_values(field):
    schema = TemplateValidator().schema
    prop = schema["properties"][field]
    enum = prop["enum"] if "enum" in prop else prop["items"]["enum"]
    assert MEASURED_MODULAR[field] <= set(enum), MEASURED_MODULAR[field] - set(enum)


def test_no_new_field_carries_a_schema_default():
    """Same rule that removed "default": "usecase" from `type`. A consumer applying schema
    defaults would turn nine undeclared tiers into nine asserted ones."""
    schema = TemplateValidator().schema
    for field in DECLARING_COUNTS:
        assert "default" not in schema["properties"][field], field


def test_includes_carries_exactly_the_four_keys_and_nothing_else():
    """`additionalProperties: false` is the one hard new constraint added here, and it is
    load-bearing rather than tidy: validate_structure derives directory requirements from
    these keys, so a fifth key would be a declaration this validator silently never
    evaluates."""
    schema = TemplateValidator().schema
    includes = schema["properties"]["includes"]
    assert set(includes["properties"]) == {"infra", "agent_code", "ui", "tests"}
    assert includes["additionalProperties"] is False
    # and the data agrees: all 23 declaring templates carry all four, as booleans
    for manifest in ALL_MANIFESTS:
        declared = _load(manifest).get("includes")
        if declared is None:
            continue
        assert set(declared) == {"infra", "agent_code", "ui", "tests"}, manifest.parent.name
        assert all(isinstance(v, bool) for v in declared.values()), manifest.parent.name


def test_the_sub_keys_of_includes_are_individually_optional():
    """A partial declaration is honest and is handled per-key by validate_structure, so
    failing it would be stricter than the data warrants."""
    schema = TemplateValidator().schema
    assert "required" not in schema["properties"]["includes"]


def test_the_open_value_spaces_are_typed_but_not_enumerated():
    """Stated explicitly so a later tidying pass does not close them. aws_services grows
    whenever AWS ships a service; built_with holds two vocabularies in the shipped data
    (template ids and prose product names); pattern_description is 224 to 297 characters
    of free text."""
    schema = TemplateValidator().schema
    assert "enum" not in schema["properties"]["aws_services"]["items"]
    assert "enum" not in schema["properties"]["built_with"]["items"]
    assert "enum" not in schema["properties"]["pattern_description"]


def test_built_with_holds_three_vocabularies_not_two():
    """The reason it is not enumerated. Recorded as a measurement so the data defect is
    visible rather than inferred from the absence of an enum.

    RENAMED FROM `..._really_does_hold_two_vocabularies` ON 2026-11-25, because the claim
    became false rather than stale. It asserted that everything in `built_with` which is
    NOT a shipped template id is a free-text product name - four of them. secure-agentcore-app
    (154a133f) added five values that are neither: `cedar-policy-engine`,
    `cloudwatch-observability`, `bedrock-agentcore-runtime`, `bedrock-agentcore-gateway`,
    `amazon-cognito` are AWS capability slugs, in the slug SHAPE of a template id but naming
    no template.

    So the field now holds THREE shapes, and bumping the set without saying so would have
    preserved a sentence that no longer described the data. That is the distinction this
    repo keeps paying for: a pin going stale is arithmetic, a CLAIM going false is a
    different edit.

    (`_collected_modular` iterates ALL_MANIFESTS despite its name - "modular" means the
    field was introduced by the modular generation, not that the population is the modular
    directory. I reasoned that a reference implementation could not reach it and was wrong.)
    """
    ids = {_load(m)["id"] for m in ALL_MANIFESTS}
    members = _collected_modular("built_with")

    naming_a_template = members & ids
    assert naming_a_template, members

    product_names = {
        "Amazon Bedrock",
        "Aurora PostgreSQL",
        "ElastiCache Valkey",
        "LiteLLM",
    }
    capability_slugs = {
        "amazon-cognito",
        "bedrock-agentcore-gateway",
        "bedrock-agentcore-runtime",
        "cedar-policy-engine",
        "cloudwatch-observability",
    }
    assert members - ids == product_names | capability_slugs, members - ids

    # THE THREE SHAPES ARE DISJOINT AND NON-EMPTY, which is the actual claim. Without this
    # the equality above would still pass if every capability slug were reclassified as a
    # product name, and the sentence in the docstring would quietly stop being true again.
    assert product_names & capability_slugs == set()
    assert naming_a_template & product_names == set()
    assert naming_a_template & capability_slugs == set()
    for shape in (naming_a_template, product_names, capability_slugs):
        assert shape, "a vocabulary went empty, so the three-way split is no longer real"
    # WHAT ACTUALLY SEPARATES THE SHAPES IS CASE, NOT SPACING. The first version of this
    # asserted "a product name contains a space" and failed on `LiteLLM` - a product name
    # in one word - which is a good argument for stating a shape rule as an assertion
    # rather than as a comment: the wrong rule died on the first run instead of becoming
    # received wisdom. A slug is lowercase and hyphenated; a product name carries capitals.
    assert all(v != v.lower() for v in product_names), product_names
    assert all(v == v.lower() for v in capability_slugs | naming_a_template)


def test_the_two_framework_spellings_still_disagree_and_the_schema_records_both():
    """`frameworks_list` says langgraph; `frameworks[].id` says langchain_langgraph. Both
    are shipped and Template.supports_framework reads both, so normalising one would
    change which templates an existing ?framework= query returns."""
    assert "langgraph" in MEASURED_MODULAR["frameworks_list"]
    assert "langchain_langgraph" in MEASURED["frameworks.id"]
    assert "langgraph" not in MEASURED["frameworks.id"]


def test_resources_and_learn_more_have_the_uniform_shapes_they_are_pinned_to():
    resource_keys, link_keys = set(), set()
    for manifest in ALL_MANIFESTS:
        metadata = _load(manifest)
        for item in metadata.get("resources") or []:
            resource_keys.add(tuple(sorted(item)))
            assert all(isinstance(v, str) and v for v in item.values()), manifest.parent.name
        for item in metadata.get("learn_more") or []:
            link_keys.add(tuple(sorted(item)))
            assert item["url"].startswith("https://"), manifest.parent.name
    assert resource_keys == {("description", "name")}
    assert link_keys == {("title", "url")}


def test_the_eleven_close_the_last_undeclared_top_level_keys():
    """Other than the two the CodeCommit seeder adds to the manifests it synthesizes,
    there is now nothing on disk this schema does not describe — which is what makes the
    open `additionalProperties` a recorded exception rather than a blanket."""
    declared = set(TemplateValidator().schema["properties"])
    undeclared = set()
    for manifest in ALL_MANIFESTS:
        undeclared |= set(_load(manifest)) - declared
    assert undeclared == set(), sorted(undeclared)


def test_the_enums_the_schema_declares_cover_the_shipped_values():
    """The schema's enums intentionally carry canonical values no template uses yet
    (single_agent, tool_calling, conversational, batch_processing, usecase, integer,
    array, object) so the schema and models/template.py agree. What is NOT allowed is
    the reverse: a shipped value missing from an enum."""
    schema = TemplateValidator().schema
    props = schema["properties"]

    assert MEASURED["pattern_type"] - {None} <= set(props["pattern_type"]["enum"])
    assert MEASURED["type"] - {None} <= set(props["type"]["enum"])
    assert MEASURED["parameters.type"] <= set(props["parameters"]["items"]["properties"]["type"]["enum"])
    assert MEASURED["jobs.name"] == set(props["jobs"]["items"]["properties"]["name"]["enum"])


def test_pattern_type_is_optional_because_most_templates_declare_none():
    schema = TemplateValidator().schema
    assert "pattern_type" not in schema["required"]
    assert set(schema["required"]) == {"id", "name", "description", "version"}


def test_an_undeclared_parameter_type_is_unchecked_not_required():
    """One shipped template (human-in-the-loop) declares a parameter with no type, and
    `validate_parameters` reports that as a warning rather than an error. The schema has
    to agree, or the two halves of the same endpoint disagree about the same file."""
    schema = TemplateValidator().schema
    param = schema["properties"]["parameters"]["items"]
    assert "type" not in param["required"]
    assert None in param["properties"]["type"]["enum"]


def test_no_schema_default_turns_an_undeclared_value_into_a_declared_one():
    """`type` used to carry "default": "usecase", which any consumer applying schema
    defaults would read as 21 templates asserting they are use cases. An unmeasured
    input is excluded, not defaulted."""
    schema = TemplateValidator().schema
    assert "default" not in schema["properties"]["type"]
    assert "default" not in schema["properties"]["pattern_type"]


# --- widening is not the same as surrendering ------------------------------------------


_BASE = {
    "id": "demo-template",
    "name": "Demo",
    "description": "a description long enough to satisfy minLength",
    "version": "1.0.0",
}

# Each entry is a shape the schema must still refuse. The path cases are the ones worth
# keeping: a framework/pattern path becomes a ZIP entry name and a `template_path / path`
# filesystem join, so an absolute path, a drive letter, a backslash separator or a `..`
# traversal are all real hazards and none of them is covered by any enum.
MUST_STILL_REJECT = {
    "pattern_type outside the vocabulary": {"pattern_type": "nonsense"},
    "type outside the vocabulary": {"type": "bogus"},
    "a terraform type expression nobody ships": {
        "parameters": [{"name": "p", "description": "d", "type": "list(number)"}]
    },
    "a parameter name with a hyphen": {
        "parameters": [{"name": "my-param", "description": "d", "type": "string"}]
    },
    "a parameter name starting with a digit": {
        "parameters": [{"name": "1abc", "description": "d", "type": "string"}]
    },
    "a parameter with no description": {"parameters": [{"name": "p", "type": "string"}]},
    "an absolute framework path": {"frameworks": [{"id": "f", "name": "F", "path": "/etc/passwd"}]},
    "a traversing framework path": {"frameworks": [{"id": "f", "name": "F", "path": "../../secrets"}]},
    "a traversal buried mid-path": {"frameworks": [{"id": "f", "name": "F", "path": "a/../../b"}]},
    "a bare traversal": {"frameworks": [{"id": "f", "name": "F", "path": ".."}]},
    "a windows drive letter": {"frameworks": [{"id": "f", "name": "F", "path": "C:\\Windows"}]},
    "a backslash separator": {"frameworks": [{"id": "f", "name": "F", "path": "src\\strands"}]},
    "an empty path": {"frameworks": [{"id": "f", "name": "F", "path": ""}]},
    "a framework with no path": {"frameworks": [{"id": "f", "name": "F"}]},
    "a lifecycle job nobody runs": {
        "jobs": [{"name": "sideloading", "incoming_event": "a", "outgoing_event": "b"}]
    },
    "a job with an empty event": {
        "jobs": [{"name": "onboarding", "incoming_event": "", "outgoing_event": "b"}]
    },
    "a non-semver version": {"version": "1.0"},
    "an uppercase template id": {"id": "Demo"},
    # Both added 2026-11-09 by the constrained-property identity below, which found that
    # `name` and `description` were the only two value-constrained properties no case
    # refused anything under. `_BASE` always supplies a valid one of each, so their
    # minLength was enforced by the schema and checked by nothing.
    "a name below the minimum length": {"name": "ab"},
    "a description below the minimum length": {"description": "too short"},
    "a non-string output value": {"outputs": {"a": 1}},
    "a non-boolean disabled flag": {
        "deployment_patterns": [{"id": "bash", "name": "B", "path": ".", "disabled": "yes"}]
    },
    # --- the eleven modular fields. Adding properties ADDS failure modes, so each new
    # constraint is pinned against the shape it is there to refuse.
    "the tier that nothing declares": {"tier": "module"},
    "a tier outside the measured set": {"tier": "advanced"},
    "a category nobody ships": {"category": "misc"},
    "an iac option nobody ships": {"iac_options": ["pulumi"]},
    "a framework spelling that belongs to the other field": {
        "frameworks_list": ["langchain_langgraph"]
    },
    "a fifth includes key": {
        "includes": {"infra": True, "agent_code": False, "ui": False, "tests": False, "docs": True}
    },
    "a non-boolean includes value": {"includes": {"infra": "yes"}},
    "an aws service with an uppercase letter": {"aws_services": ["Bedrock"]},
    "an aws service that is really an ARN": {"aws_services": ["arn:aws:s3:::bucket"]},
    "a resource with no description": {"resources": [{"name": "Aurora"}]},
    "a resource with an empty name": {"resources": [{"name": "", "description": "d"}]},
    "a learn_more entry with no url": {"learn_more": [{"title": "Docs"}]},
    "a learn_more url that is a relative path": {
        "learn_more": [{"title": "Docs", "url": "./README.md"}]
    },
    "a learn_more url with a non-web scheme": {
        "learn_more": [{"title": "Docs", "url": "file:///etc/passwd"}]
    },
    "an empty pattern_description": {"pattern_description": ""},
    "a non-boolean hidden flag": {"hidden": "true"},
    "built_with holding an empty string": {"built_with": [""]},
}


@pytest.mark.parametrize("label", sorted(MUST_STILL_REJECT))
def test_the_schema_still_rejects_what_it_should(label):
    candidate = dict(_BASE, **MUST_STILL_REJECT[label])
    errors = list(jsonschema.Draft7Validator(TemplateValidator().schema).iter_errors(candidate))
    assert errors, f"the schema now accepts {label}; widening has become surrender"


MUST_STILL_ACCEPT = {
    "no pattern_type at all": {},
    "the two hyphenated pattern types": {"pattern_type": "multi-agent-demo"},
    "a reference template": {"type": "reference"},
    "an UPPER_SNAKE parameter name": {
        "parameters": [{"name": "MODEL_ID", "description": "d", "type": "string"}]
    },
    "a parameter with no type": {"parameters": [{"name": "p", "description": "d"}]},
    "a parameter with an explicitly null type": {
        "parameters": [{"name": "p", "description": "d", "type": None}]
    },
    "a terraform map type": {"parameters": [{"name": "p", "description": "d", "type": "map(string)"}]},
    "IaC at the template root": {
        "deployment_patterns": [{"id": "bash", "name": "B", "path": "."}]
    },
    "a deeply nested framework path": {
        "frameworks": [
            {
                "id": "langchain_langgraph",
                "name": "LangGraph",
                "path": "agent/use_cases/kyc_governance_insights/src/langchain_langgraph",
            }
        ]
    },
    "a hyphenated framework directory": {
        "frameworks": [{"id": "strands", "name": "Strands", "path": "sample-agent"}]
    },
    # --- the eleven modular fields: the shapes that ship, and the absences that are facts
    "none of the eleven at all": {},
    "every one of the eleven together": {
        "tier": "starter",
        "category": "agent_pattern",
        "iac_options": ["terraform", "cdk"],
        "includes": {"infra": True, "agent_code": True, "ui": False, "tests": False},
        "aws_services": ["bedrock", "bedrock-agentcore", "apigateway-v2", "opensearch-serverless"],
        "frameworks_list": ["strands", "langgraph"],
        "built_with": ["agent-runtime-agentcore", "Amazon Bedrock"],
        "resources": [{"name": "Aurora PostgreSQL", "description": "Managed database"}],
        "learn_more": [{"title": "Docs", "url": "https://example.com/docs"}],
        "pattern_description": "Deterministic sequential pipeline.",
        "hidden": False,
    },
    "an empty iac_options, which six templates ship": {"iac_options": []},
    "an empty frameworks_list, which ten templates ship": {"frameworks_list": []},
    "an empty built_with, which fourteen templates ship": {"built_with": []},
    "an empty resources, which two templates ship": {"resources": []},
    "a partially declared includes block": {"includes": {"infra": True}},
    "an empty includes block": {"includes": {}},
    "an http learn_more url, since that is a fact about someone else's host": {
        "learn_more": [{"title": "Docs", "url": "http://example.com/docs"}]
    },
    "an aws service nobody ships yet": {"aws_services": ["some-new-service"]},
    "a built_with naming a module that does not exist yet": {"built_with": ["agent-future-thing"]},
}


@pytest.mark.parametrize("label", sorted(MUST_STILL_ACCEPT))
def test_the_schema_accepts_the_shapes_that_ship(label):
    candidate = dict(_BASE, **MUST_STILL_ACCEPT[label])
    errors = list(jsonschema.Draft7Validator(TemplateValidator().schema).iter_errors(candidate))
    assert not errors, f"{label} is rejected: {[e.message for e in errors]}"


# --- no constrained property goes unrefused, no case goes uncounted --------------------


def _constrains_a_value_space(node, seen=()) -> bool:
    """Does this subschema restrict WHICH VALUES are allowed, anywhere beneath it?

    `type` alone does not count: it is structural, every property declares one, and
    requiring a case per `type` keyword would mean ~90 exemptions — a worse hand-kept list
    than the one this identity replaces. What counts is a decision about the value space:
    an enum, a pattern, a non-zero minLength, a required key, a closed object, a `not`.
    """
    if not isinstance(node, dict):
        return False
    for key, value in node.items():
        if key == "$ref" and value not in seen:
            target = TemplateValidator().schema
            for part in value.lstrip("#/").split("/"):
                target = target[part]
            if _constrains_a_value_space(target, seen + (value,)):
                return True
        if key in ("enum", "pattern", "not"):
            return True
        if key in ("minLength", "required") and value:
            return True
        if key == "additionalProperties" and value is False:
            return True
        if key in ("properties", "patternProperties") and isinstance(value, dict):
            if any(_constrains_a_value_space(v, seen) for v in value.values()):
                return True
        if key == "items" and _constrains_a_value_space(value, seen):
            return True
        if key in ("allOf", "anyOf", "oneOf") and isinstance(value, list):
            if any(_constrains_a_value_space(v, seen) for v in value):
                return True
    return False


def test_every_value_constrained_property_is_refused_in_at_least_one_shape():
    """THE IDENTITY THAT MAKES MUST_STILL_REJECT A GATE.

    The population is the schema's own value-space constraints, keyed by the top-level
    property they sit under. A property that constrains its values but that no case ever
    gets an error under is a constraint nothing is holding the schema to — it could be
    deleted, or widened to accept anything, with this file green.

    Keyed by top-level property rather than by full schema pointer on purpose: `$ref` and
    `allOf` mean a constraint's position in the schema and its position in the ERROR are
    different strings (`definitions/relative_path/allOf/1/not` versus
    `properties/frameworks/items/properties/path/allOf/0/allOf/1/not`), so pointer
    identity would need a translation table that is itself a hand-kept list.

    No exemptions: all 20 are covered. Extra coverage is fine — `hidden` and `outputs` are
    refused by cases here and are only type-constrained, so they are not in the population.
    """
    schema = TemplateValidator().schema
    population = {
        name for name, sub in schema["properties"].items() if _constrains_a_value_space(sub)
    }
    assert len(population) >= 20, (
        f"only {len(population)} value-constrained properties were read from the schema; "
        f"the walker is broken and this identity measures nothing"
    )

    refused = set()
    for extra in MUST_STILL_REJECT.values():
        candidate = dict(_BASE, **extra)
        for error in jsonschema.Draft7Validator(schema).iter_errors(candidate):
            path = list(error.absolute_path)
            if path:
                refused.add(str(path[0]))

    unrefused = sorted(population - refused)
    assert unrefused == [], (
        "these properties constrain their value space but no case in MUST_STILL_REJECT "
        "produces an error under them, so each constraint could be widened to accept "
        f"anything with this file green: {unrefused}"
    )


def test_the_value_space_walker_can_actually_fail():
    """Non-vacuity. A walker that returned True for everything would make the identity
    above satisfied by whatever happened to be covered."""
    assert _constrains_a_value_space({"enum": ["a"]})
    assert _constrains_a_value_space({"properties": {"x": {"pattern": "^a$"}}})
    assert not _constrains_a_value_space({"type": "string"})
    assert not _constrains_a_value_space({"type": "array", "items": {"type": "string"}})
    assert not _constrains_a_value_space({"additionalProperties": True})
    assert not _constrains_a_value_space({"minLength": 0})


#: CARDINALITY PIN for the two case lists.
#:
#: MUST_STILL_REJECT is bound property-by-property by the identity above; this pins the
#: COUNT so that removing one of several cases under the same property — the four
#: `frameworks[].path` traversal shapes, say, where deleting `../../secrets` leaves
#: `a/../../b` covering the property — is still a visible diff. That deletion was green
#: before today.
#:
#: MUST_STILL_ACCEPT gets membership AND length, because no external population can
#: enumerate it: each entry is a synthetic shape asserting that an ABSENCE or an empty
#: collection is legitimate, and absence is exactly what a schema walk cannot enumerate.
#: The shipped manifests are already checked one-by-one by
#: `test_every_shipped_template_passes_the_json_schema`, so these 20 are the shapes that
#: are *not* on disk and have no other source.
MUST_STILL_ACCEPT_LABELS = frozenset(
    {
        "no pattern_type at all",
        "the two hyphenated pattern types",
        "a reference template",
        "an UPPER_SNAKE parameter name",
        "a parameter with no type",
        "a parameter with an explicitly null type",
        "a terraform map type",
        "IaC at the template root",
        "a deeply nested framework path",
        "a hyphenated framework directory",
        "none of the eleven at all",
        "every one of the eleven together",
        "an empty iac_options, which six templates ship",
        "an empty frameworks_list, which ten templates ship",
        "an empty built_with, which fourteen templates ship",
        "an empty resources, which two templates ship",
        "a partially declared includes block",
        "an empty includes block",
        "an http learn_more url, since that is a fact about someone else's host",
        "an aws service nobody ships yet",
        "a built_with naming a module that does not exist yet",
    }
)


def test_the_hand_written_case_lists_have_not_been_quietly_shrunk():
    assert set(MUST_STILL_ACCEPT) == MUST_STILL_ACCEPT_LABELS, set(
        MUST_STILL_ACCEPT
    ).symmetric_difference(MUST_STILL_ACCEPT_LABELS)
    assert len(MUST_STILL_ACCEPT) == 21
    assert len(MUST_STILL_REJECT) == 39
