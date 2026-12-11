"""A template the CodeCommit seeder writes must be valid the moment it is written.

`platform/control_plane/infrastructure/scripts/seed-codecommit-templates.py` synthesizes
a `template.json` for each of the 35 FSI Foundry use cases in the offerings registry and
commits it to a CodeCommit repository. Nothing validated that output, and it was invalid
four separate ways — every seeded template was invalid from birth, and two of the four
meant `TemplateCatalog` could never load it at all, so it would have read as "that
template does not exist":

    no `version`                    required by the schema
    `id` = the registry's snake_case `use_case_name` (e.g. "kyc_banking")
                                    the schema's id pattern is ^[a-z][a-z0-9-]*$ and
                                    TemplateMetadata.validate_id additionally rejects a
                                    non-alphanumeric character, so an underscore fails
                                    BOTH -> unloadable
    `type` = "fsi_foundry_use_case" outside the schema's enum; the canonical value for
                                    this kind is "usecase", and `_source` already carried
                                    the provenance that string was really expressing
    frameworks[] / deployment_patterns[] entries with no `name`
                                    `name` is required on both

The script now validates its own output against the real schema before writing and
raises `SynthesizedTemplateInvalid` rather than committing, so this cannot silently
return. This module is the offline half of that: it runs the synthesizer over every entry
in the registry with no AWS credentials and no network.

Also pinned here: `encoding="utf-8"` on every read and write in the script. The default
is the locale codec, which on Windows is cp1252; it cannot decode the several
`template.json` files containing an em dash, and it cannot ENCODE the README the script
generates, which carries U+2713 and U+25CB. This repo has had real cp1252 corruption.
"""

import ast
import importlib.util
import json
import re
from pathlib import Path

import jsonschema
import pytest

from models.template import TemplateMetadata

# tests -> backend -> control_plane -> platform -> repo root
REPO_ROOT = Path(__file__).resolve().parents[4]
SEEDER_PATH = (
    REPO_ROOT / "platform" / "control_plane" / "infrastructure" / "scripts"
    / "seed-codecommit-templates.py"
)
REGISTRY_PATH = (
    REPO_ROOT / "applications" / "fsi_foundry" / "data" / "registry" / "offerings.json"
)
SCHEMA_PATH = (
    REPO_ROOT / "platform" / "control_plane" / "backend" / "schemas"
    / "template_metadata_schema.json"
)


def _load_seeder():
    """Import the script by path. It is a hyphenated filename outside any package, so it
    is not importable by name; `boto3` is imported at module scope but no client is
    constructed until CodeCommitSeeder.__init__, which this module never calls."""
    spec = importlib.util.spec_from_file_location("seed_codecommit_templates", SEEDER_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


seeder = _load_seeder()

REGISTRY = json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))
USE_CASES = REGISTRY.get("use_cases", [])
USE_CASE_IDS = [uc["use_case_name"] for uc in USE_CASES]


def _registry_template(use_case: dict) -> dict:
    """Reproduce exactly the in-memory dict `discover_templates` builds for a Foundry use
    case, so this tests the real input shape rather than a convenient one."""
    return {
        "id": use_case["use_case_name"],
        "name": use_case["name"],
        "description": use_case.get("description", ""),
        "type": "usecase",
        "frameworks": [
            {"id": fw, "path": "."} for fw in use_case.get("supported_frameworks", [])
        ],
        "deployment_patterns": [
            {"id": p, "path": "."} for p in use_case.get("supported_patterns", [])
        ],
        "parameters": [],
        "_source": "fsi_foundry",
        "_registry_id": use_case["id"],
    }


# --- the gate cannot pass vacuously ----------------------------------------------------


def test_the_script_the_registry_and_the_schema_were_all_found():
    assert SEEDER_PATH.is_file(), SEEDER_PATH
    assert REGISTRY_PATH.is_file(), REGISTRY_PATH
    assert SCHEMA_PATH.is_file(), SCHEMA_PATH
    assert len(USE_CASES) == 35, len(USE_CASES)


def test_the_script_points_at_the_real_schema():
    """If this drifts, the script would be validating against something that is not what
    the control plane enforces, which is worse than not validating."""
    assert seeder.TEMPLATE_METADATA_SCHEMA.resolve() == SCHEMA_PATH.resolve()


# --- the gate itself -------------------------------------------------------------------


@pytest.mark.parametrize("use_case", USE_CASES, ids=USE_CASE_IDS)
def test_every_synthesized_manifest_passes_the_real_schema(use_case):
    metadata = seeder.build_synthesized_template_metadata(_registry_template(use_case))
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    errors = sorted(
        jsonschema.Draft7Validator(schema).iter_errors(metadata),
        key=lambda e: list(e.absolute_path),
    )
    rendered = [
        f"{'/'.join(str(x) for x in e.absolute_path) or '(root)'}: {e.message}" for e in errors
    ]
    assert not errors, f"{use_case['use_case_name']}:\n  " + "\n  ".join(rendered)


@pytest.mark.parametrize("use_case", USE_CASES, ids=USE_CASE_IDS)
def test_every_synthesized_manifest_loads_into_the_catalog_model(use_case):
    """Schema-valid is not enough. `TemplateCatalog._load_template` logs and returns None
    on a TemplateMetadata failure, so a manifest that fails this one is not invalid, it is
    INVISIBLE."""
    metadata = seeder.build_synthesized_template_metadata(_registry_template(use_case))
    parsed = TemplateMetadata(**metadata)
    assert parsed.id == metadata["id"]


@pytest.mark.parametrize("use_case", USE_CASES, ids=USE_CASE_IDS)
def test_the_scripts_own_validator_agrees(use_case):
    """The in-script check is what actually stops a bad commit, so it is exercised too —
    not just the schema it is supposed to be reading."""
    metadata = seeder.build_synthesized_template_metadata(_registry_template(use_case))
    assert seeder.validate_synthesized_metadata(metadata) == []


# --- each of the four defects, pinned individually -------------------------------------


def test_the_manifest_carries_a_version_because_the_schema_requires_one():
    metadata = seeder.build_synthesized_template_metadata(_registry_template(USE_CASES[0]))
    assert metadata["version"] == seeder.SYNTHESIZED_TEMPLATE_VERSION
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    assert "version" in schema["required"]


def test_the_registry_name_is_translated_into_the_template_id_namespace():
    """And the raw value is not lost: it is preserved verbatim alongside the registry id,
    so the join back to offerings.json still works."""
    assert seeder.normalize_template_id("kyc_banking") == "kyc-banking"
    metadata = seeder.build_synthesized_template_metadata(_registry_template(USE_CASES[0]))
    assert metadata["_registry_use_case_name"] == USE_CASES[0]["use_case_name"]
    assert metadata["id"] == USE_CASES[0]["use_case_name"].replace("_", "-")


def test_the_registry_really_does_use_underscores_so_the_translation_is_not_hypothetical():
    underscored = [name for name in USE_CASE_IDS if "_" in name]
    assert len(underscored) == len(USE_CASE_IDS), USE_CASE_IDS


@pytest.mark.parametrize("use_case", USE_CASES, ids=USE_CASE_IDS)
def test_the_id_matches_the_pattern_both_gates_enforce(use_case):
    template_id = seeder.build_synthesized_template_metadata(_registry_template(use_case))["id"]
    assert re.fullmatch(r"^[a-z][a-z0-9-]*$", template_id), template_id
    # the second, independent gate: TemplateMetadata.validate_id
    assert template_id.replace("-", "").isalnum() and template_id[0].isalpha()


def test_the_type_is_the_schemas_canonical_value_not_a_provenance_string():
    metadata = seeder.build_synthesized_template_metadata(_registry_template(USE_CASES[0]))
    assert metadata["type"] == "usecase"
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    assert metadata["type"] in schema["properties"]["type"]["enum"]
    assert "fsi_foundry_use_case" not in schema["properties"]["type"]["enum"]
    # the provenance is still recorded, in the field that is for it
    assert metadata["_source"] == "fsi_foundry"


def test_discover_templates_no_longer_stamps_the_out_of_enum_type():
    """Fixed at the source rather than translated at the write site, so the README the
    script generates (which renders `type`) agrees with the manifest."""
    source = SEEDER_PATH.read_text(encoding="utf-8")
    assert '"type": "fsi_foundry_use_case"' not in source


@pytest.mark.parametrize("use_case", USE_CASES, ids=USE_CASE_IDS)
def test_every_framework_and_pattern_entry_carries_the_required_name(use_case):
    metadata = seeder.build_synthesized_template_metadata(_registry_template(use_case))
    for entry in metadata.get("frameworks", []):
        assert entry.get("name"), entry
    for entry in metadata.get("deployment_patterns", []):
        assert entry.get("name"), entry


def test_display_names_are_the_ones_measured_from_the_shipped_catalog():
    """Not invented: these are the names the 32 shipped manifests use for these ids."""
    assert seeder.FRAMEWORK_DISPLAY_NAMES["strands"] == "Strands Agents SDK"
    assert seeder.FRAMEWORK_DISPLAY_NAMES["langchain_langgraph"] == "LangGraph"
    assert seeder.DEPLOYMENT_PATTERN_DISPLAY_NAMES["terraform"] == "Terraform"
    assert seeder.DEPLOYMENT_PATTERN_DISPLAY_NAMES["cdk"] == "AWS CDK"


def test_an_id_with_no_measured_display_name_falls_back_to_the_id_itself():
    """`agentcore` is the only deployment pattern the registry uses and no shipped
    manifest carries a display name for it. The id is honest; a guessed title would not
    be."""
    assert "agentcore" not in seeder.DEPLOYMENT_PATTERN_DISPLAY_NAMES
    metadata = seeder.build_synthesized_template_metadata(_registry_template(USE_CASES[0]))
    agentcore = [p for p in metadata["deployment_patterns"] if p["id"] == "agentcore"]
    assert agentcore and agentcore[0]["name"] == "agentcore"


# --- the self-check cannot silently pass -----------------------------------------------


def test_the_scripts_validator_catches_a_manifest_that_is_actually_broken():
    """A validator nobody has seen fail is a validator nobody has tested."""
    problems = seeder.validate_synthesized_metadata({"id": "x", "name": "y"})
    assert problems
    assert not any(p.startswith("UNCHECKED:") for p in problems), problems


def test_an_empty_array_is_omitted_rather_than_written():
    """Both arrays carry minItems=1, and an empty one would additionally be a claim that
    the use case supports no framework at all."""
    bare = {"id": "x_y", "name": "Name", "description": "a description long enough", "type": "usecase"}
    metadata = seeder.build_synthesized_template_metadata(bare)
    assert "frameworks" not in metadata
    assert "deployment_patterns" not in metadata


def test_a_missing_dependency_reports_unchecked_rather_than_clean(monkeypatch):
    """"Nothing was checked" must not be reported as "nothing was wrong". The seeder
    prints the UNCHECKED marker as a warning and proceeds; it does not treat it as a
    pass."""
    monkeypatch.setattr(seeder, "TEMPLATE_METADATA_SCHEMA", Path("no/such/schema.json"))
    problems = seeder.validate_synthesized_metadata({"id": "x"})
    assert problems
    assert all(p.startswith("UNCHECKED:") for p in problems), problems


# --- encoding ---------------------------------------------------------------------------


def test_every_file_read_and_write_in_the_script_declares_utf8():
    """cp1252 cannot encode the U+2713 and U+25CB the generated README carries, so an
    undeclared encoding is a crash on Windows, not merely a corruption risk.

    Walked with `ast`, not matched with a regex: a call like
    `write_text(json.dumps(x, indent=2), encoding="utf-8")` contains nested parentheses,
    and a regex that stops at the first `)` reports it as an offender. A checker whose
    false positives have to be explained away stops being read.
    """
    tree = ast.parse(SEEDER_PATH.read_text(encoding="utf-8"))
    targets = {"open", "write_text", "read_text"}

    offenders = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", None)
        if name not in targets:
            continue
        if not any(kw.arg == "encoding" for kw in node.keywords):
            offenders.append(f"{name}() at line {node.lineno}")

    assert offenders == [], offenders


def test_that_checker_can_actually_fail():
    """The encoding check above is only worth having if it catches the thing it names."""
    tree = ast.parse('from pathlib import Path\nPath("x").write_text("y")\n')
    calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call)]
    bare = [
        n for n in calls
        if isinstance(n.func, ast.Attribute)
        and n.func.attr == "write_text"
        and not any(kw.arg == "encoding" for kw in n.keywords)
    ]
    assert len(bare) == 1


def test_the_generated_readme_really_does_contain_characters_cp1252_cannot_encode():
    """Proves the previous test is guarding something real rather than a style rule."""
    source = SEEDER_PATH.read_text(encoding="utf-8")
    assert "✓" in source or "○" in source
    with pytest.raises(UnicodeEncodeError):
        "✓".encode("cp1252")
