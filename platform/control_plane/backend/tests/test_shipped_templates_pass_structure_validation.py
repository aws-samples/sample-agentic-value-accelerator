"""Every template the product ships must pass `TemplateValidator.validate_structure`.

THE SECOND HALF OF THE SAME BARGAIN AS test_shipped_templates_match_their_schema.py.
That module fixed the metadata schema, which had been rejecting all 32 shipped
templates, and recorded in its own docstring that `validate_structure` still rejected
all 32 as well — for a different reason, and one it deliberately left open. This module
closes it.

WHAT validate_structure USED TO DEMAND, AND WHAT THE CATALOG ACTUALLY CONTAINS:

    requirements.txt    0 of 32 carry it      REMOVED. A requirement that nothing
                                             satisfies is a bug in the requirement, not
                                             32 bugs in the catalog. The catalog's Python
                                             dependency manifest is pyproject.toml, which
                                             is present in exactly the 15 templates that
                                             ship src/ — the same 15, not a coincidence.
    src/               15 of 32              KIND-DEPENDENT
    iac/               19 of 32              KIND-DEPENDENT
    Dockerfile         11 of 32, 0 of the 9  KIND-DEPENDENT
                       infrastructure modules
    README.md          30 of 32              DOWNGRADED to a warning
    template.json      32 of 32              KEPT as the one universal requirement

A validator that rejects its entire input is measuring itself, so the catalog was taken
as authoritative and the requirement derived from it — exactly as the schema fix was.
What makes the requirement derivable at all is that the manifests already say what they
ship: `includes` ({infra, agent_code, ui, tests}, the same four keys in all 23 templates
that declare it) and `tier` (infrastructure 9 / starter 8 / code 6). So the rule is read
off the template's own declaration rather than imposed globally:

    includes.infra = true      -> an IaC directory (iac/ or infrastructure/)   17/17
    includes.agent_code = true -> src/, or a directory the template names in
                                  frameworks[].path                            14/14
    includes.ui / .tests       -> UNCHECKED. No directory convention exists in the data:
                                  `ui` has one declaring template, and `tests` has one
                                  (agent-test-harness) which ships NO tests/ directory,
                                  so the obvious rule is refuted by the only evidence for
                                  it.
    tier = starter             -> Dockerfile                                     8/8
    tier = code                -> nothing (2/6)
    tier = infrastructure      -> nothing (0/9 — requiring one would be a second
                                  requirement that nothing satisfies)
    anything undeclared        -> UNCHECKED, which is neither a pass nor a failure.

That last line is the point of `test_an_undeclared_kind_is_unchecked_not_passed_and_not_
failed`, and it follows a precedent this subsystem already set twice: a parameter with no
declared `type` is reported as unchecked by `validate_parameters`, and a parameter with an
explicitly null type is tolerated.

`test_the_validator_still_rejects_what_it_should` is the counter-gate. Deriving
requirements from the data is not the same as having no requirements, and the shapes
pinned there are the ones that would make this a validator that approves anything.

Directories are resolved from the repo layout rather than from `settings.TEMPLATES_DIR`
for the same reason as the sibling module: a gate that reads a configurable path can pass
vacuously over an empty one.
"""

import ast
import json
import shutil
import tempfile
from pathlib import Path

import pytest

from models.template import TemplateMetadata
from services.template_validator import (
    AGENT_CODE_DIRECTORY_NAMES,
    IAC_DIRECTORY_NAMES,
    INCLUDES_KEYS_WITH_A_MEASURED_LAYOUT,
    INCLUDES_KEYS_WITHOUT_A_MEASURED_LAYOUT,
    RECOMMENDED_FILES,
    TIER_REQUIRED_FILES,
    UNIVERSAL_REQUIRED_FILES,
    TemplateValidator,
)

# tests -> backend -> control_plane -> platform -> repo root
REPO_ROOT = Path(__file__).resolve().parents[4]
MODULAR_DIR = REPO_ROOT / "platform" / "control_plane" / "templates"
REFERENCE_DIR = REPO_ROOT / "applications" / "reference_implementations"

EXPECTED_MODULAR = 23
# 9 -> 10 on 2026-10-29: origin/main added the ai-eval-platform reference implementation
# (commit 8f6a4f5f). Its pattern_type "evaluation" was absent from
# schemas/template_metadata_schema.json, so it shipped failing its own validator and this
# file's structure gate caught it on the merge - the enum was widened rather than the gate.
EXPECTED_REFERENCE = 11
EXPECTED_TOTAL = EXPECTED_MODULAR + EXPECTED_REFERENCE

MODULAR = sorted(MODULAR_DIR.glob("*/template.json"))
REFERENCE = sorted(REFERENCE_DIR.glob("*/template.json"))
ALL_MANIFESTS = MODULAR + REFERENCE

# Parametrize on the directory name, not the path: a pytest id starting with "/" is read
# by rich as a closing markup tag and kills the run's terminal summary (see conftest.py).
ALL_IDS = [p.parent.name for p in ALL_MANIFESTS]


def _load(path: Path) -> dict:
    # Explicit encoding: this repo has had real cp1252 corruption on Windows and this
    # module reads 32 JSON files.
    return json.loads(path.read_text(encoding="utf-8"))


def _metadata(manifest: Path) -> TemplateMetadata:
    return TemplateMetadata(**_load(manifest))


# --- the gate cannot pass vacuously ----------------------------------------------------


def test_both_template_directories_were_found_and_are_the_expected_size():
    assert MODULAR_DIR.is_dir(), MODULAR_DIR
    assert REFERENCE_DIR.is_dir(), REFERENCE_DIR
    assert len(MODULAR) == EXPECTED_MODULAR, [p.parent.name for p in MODULAR]
    assert len(REFERENCE) == EXPECTED_REFERENCE, [p.parent.name for p in REFERENCE]
    assert len(ALL_MANIFESTS) == EXPECTED_TOTAL


# --- the gate itself -------------------------------------------------------------------


@pytest.mark.parametrize("manifest", ALL_MANIFESTS, ids=ALL_IDS)
def test_every_shipped_template_passes_structure_validation(manifest):
    result = TemplateValidator().validate_structure(manifest.parent, _metadata(manifest))
    assert result.valid, f"{manifest.parent.name}: {result.errors}"


@pytest.mark.parametrize("manifest", ALL_MANIFESTS, ids=ALL_IDS)
def test_every_shipped_template_passes_the_whole_validate_endpoint(manifest):
    """The structure pass and the metadata pass together, which is what
    `POST /api/v1/templates/{id}/validate` reaches via
    `TemplateCatalog.validate_template`. This returned valid=false for all 32."""
    result = TemplateValidator().validate_template(manifest.parent)
    assert result.valid, f"{manifest.parent.name}: {result.errors}"


# --- the requirement that was removed --------------------------------------------------


def test_no_shipped_template_carries_a_requirements_txt():
    """The measurement that condemned the old requirement. If a template ever does ship
    one, that is the moment to reconsider — not before."""
    carriers = [m.parent.name for m in ALL_MANIFESTS if (m.parent / "requirements.txt").is_file()]
    assert carriers == [], carriers


def test_requirements_txt_is_required_of_nothing_anywhere_in_the_validator():
    required = set(UNIVERSAL_REQUIRED_FILES) | set(RECOMMENDED_FILES)
    for files in TIER_REQUIRED_FILES.values():
        required |= set(files)
    assert "requirements.txt" not in required


def test_the_catalogs_real_python_manifest_is_pyproject_and_it_tracks_src():
    """Why `requirements.txt` was the wrong filename rather than the wrong idea: the
    templates that ship Python code do declare their dependencies, in pyproject.toml, and
    the two sets are identical rather than merely similar."""
    with_src = {m.parent.name for m in ALL_MANIFESTS if (m.parent / "src").is_dir()}
    with_pyproject = {m.parent.name for m in ALL_MANIFESTS if (m.parent / "pyproject.toml").is_file()}
    assert with_src == with_pyproject, with_src.symmetric_difference(with_pyproject)
    assert len(with_src) == 15


# --- per-kind assertions, measured -----------------------------------------------------


def _declaring(key: str, value: bool = True) -> list:
    out = []
    for m in ALL_MANIFESTS:
        includes = _load(m).get("includes") or {}
        if key in includes and includes[key] is value:
            out.append(m)
    return out


def test_the_kind_declarations_are_the_sets_this_module_was_derived_from():
    """Asserted as equalities so a new or retagged template forces a deliberate look at
    the rules below rather than silently changing what they cover."""
    assert len(_declaring("infra")) == 17
    assert len(_declaring("agent_code")) == 14
    assert len(_declaring("ui")) == 1
    assert len(_declaring("tests")) == 1
    tiers = {}
    for m in ALL_MANIFESTS:
        tiers[_load(m).get("tier")] = tiers.get(_load(m).get("tier"), 0) + 1
    # None: 9 -> 10 on 2026-10-29. ai-eval-platform (from origin/main) declares no tier, which
    # is the same shape as the other nine reference implementations - only the untiered count
    # moved, so the modular tiers are untouched and this is not a reclassification.
    # None: 10 -> 11 on 2026-11-25. secure-agentcore-app declares no tier, the same
    # shape as the other ten reference implementations, so ONLY the untiered count
    # moved - the three modular tiers are untouched and this is not a
    # reclassification. Same reasoning as the 9 -> 10 note above it.
    assert tiers == {"infrastructure": 9, "starter": 8, "code": 6, None: 11}


@pytest.mark.parametrize(
    "manifest", _declaring("infra"), ids=[m.parent.name for m in _declaring("infra")]
)
def test_a_template_that_declares_infra_ships_an_iac_directory(manifest):
    assert any((manifest.parent / name).is_dir() for name in IAC_DIRECTORY_NAMES), (
        f"{manifest.parent.name} declares includes.infra=true"
    )


@pytest.mark.parametrize(
    "manifest", _declaring("agent_code"), ids=[m.parent.name for m in _declaring("agent_code")]
)
def test_a_template_that_declares_agent_code_ships_src(manifest):
    assert (manifest.parent / "src").is_dir(), (
        f"{manifest.parent.name} declares includes.agent_code=true"
    )


_STARTERS = [m for m in ALL_MANIFESTS if _load(m).get("tier") == "starter"]


@pytest.mark.parametrize("manifest", _STARTERS, ids=[m.parent.name for m in _STARTERS])
def test_a_starter_ships_a_dockerfile(manifest):
    assert (manifest.parent / "Dockerfile").is_file(), manifest.parent.name


def test_no_dockerfile_is_required_of_an_infrastructure_module_because_none_has_one():
    """0 of 9. Requiring it would be a second requirement that nothing satisfies."""
    infra = [m for m in ALL_MANIFESTS if _load(m).get("tier") == "infrastructure"]
    assert len(infra) == 9
    assert [m.parent.name for m in infra if (m.parent / "Dockerfile").is_file()] == []
    assert TIER_REQUIRED_FILES["infrastructure"] == ()


def test_every_shipped_template_now_carries_a_readme():
    """32 of 32. This test used to be named for the TWO that did not — `foundation-stack`
    and `merchant-onboarding` — and asserted their names as a two-item list. Both READMEs
    were written on 2026-10-26, so that assertion became a gate pinning a gap that had been
    closed, and it failed with `[] == ['foundation-stack', 'merchant-onboarding']`.

    It is kept, inverted, because the useful thing to gate is the INVARIANT and not the
    exception: a new template arriving without a README should be noticed here.
    """
    missing = sorted(
        m.parent.name for m in ALL_MANIFESTS if not (m.parent / "README.md").is_file()
    )
    assert missing == [], f"shipped templates with no README.md: {missing}"
    # PAIRED presence check: an empty-list assertion over an empty catalog passes
    # trivially, so prove the catalog was actually enumerated and the files are real.
    # 33 -> 34 on 2026-11-25 (secure-agentcore-app). This is the PAIRED presence
    # check, not the README assertion above it - no template is missing a README;
    # this number going stale is what failed the test.
    assert len(ALL_MANIFESTS) == 34
    assert all((m.parent / "README.md").is_file() for m in ALL_MANIFESTS)


def test_a_missing_readme_warns_and_stays_valid_rather_than_failing_the_catalog():
    """A README has no bearing on whether a template can be delivered or deployed, so the
    validator must WARN and keep the template valid rather than fail the whole catalog.

    Asserted against a synthetic directory because no shipped template lacks a README any
    more. Previously this behaviour was only ever exercised by the two real templates that
    happened to be missing one, which means closing that documentation gap silently removed
    the only coverage of this branch."""
    manifest = ALL_MANIFESTS[0]
    with tempfile.TemporaryDirectory() as tmp:
        bare = Path(tmp) / manifest.parent.name
        bare.mkdir()
        # Copy everything the structure validator looks for EXCEPT the README, so the only
        # finding is the one under test.
        for child in manifest.parent.iterdir():
            if child.name == "README.md":
                continue
            if child.is_dir():
                shutil.copytree(child, bare / child.name)
            else:
                shutil.copy2(child, bare / child.name)
        assert not (bare / "README.md").exists()
        result = TemplateValidator().validate_structure(bare, _metadata(manifest))
        assert result.valid, result.errors
        assert any("README.md" in w for w in result.warnings), result.warnings


# --- the third bucket ------------------------------------------------------------------


_UNDECLARED_KIND = [m for m in REFERENCE]


@pytest.mark.parametrize(
    "manifest", _UNDECLARED_KIND, ids=[m.parent.name for m in _UNDECLARED_KIND]
)
def test_an_undeclared_kind_is_unchecked_not_passed_and_not_failed(manifest):
    """All 9 reference implementations declare neither `includes` nor `tier`. Their
    kind-dependent requirements must appear in `unchecked` — reporting nothing would make
    "not evaluated" indistinguishable from "evaluated and fine"."""
    result = TemplateValidator().validate_structure(manifest.parent, _metadata(manifest))
    assert result.valid, result.errors
    joined = " ".join(result.unchecked)
    assert "`includes`" in joined, result.unchecked
    assert "`tier`" in joined, result.unchecked


def test_a_template_that_declares_its_kind_has_nothing_left_unchecked_about_it():
    """The converse, so `unchecked` cannot quietly become a place everything goes. A
    modular template declares all four `includes` keys and a tier, so the only entries it
    may carry are the two keys the catalog establishes no layout for."""
    manifest = MODULAR_DIR / "agent-api-gateway" / "template.json"
    result = TemplateValidator().validate_structure(manifest.parent, _metadata(manifest))
    assert result.valid, result.errors
    assert result.unchecked == [], result.unchecked


def test_declaring_ui_or_tests_is_recorded_as_an_unconfirmed_claim():
    """`agent-test-harness` declares tests=true and ships no tests/ directory; its tests
    live under src/. So the claim cannot be confirmed from the layout, and saying nothing
    would present it as confirmed."""
    manifest = MODULAR_DIR / "agent-test-harness" / "template.json"
    assert _load(manifest)["includes"]["tests"] is True
    assert not (manifest.parent / "tests").is_dir()

    result = TemplateValidator().validate_structure(manifest.parent, _metadata(manifest))
    assert result.valid, result.errors
    assert any("includes.tests=true" in u for u in result.unchecked), result.unchecked


# --- deriving requirements is not the same as having none -------------------------------


_BASE_METADATA = {
    "id": "demo-template",
    "name": "Demo",
    "description": "a description long enough to satisfy minLength",
    "version": "1.0.0",
}


def _template_dir(tmp_path: Path, **extra) -> Path:
    """A minimal template directory that passes, so each case below removes exactly one
    thing. Without this the cases could pass for the wrong reason."""
    d = tmp_path / "demo-template"
    # parents=True: the coverage tests below build one of these per case under a
    # per-case subdirectory of tmp_path, so the parent does not exist yet.
    d.mkdir(parents=True, exist_ok=True)
    (d / "template.json").write_text(json.dumps(dict(_BASE_METADATA, **extra)), encoding="utf-8")
    (d / "README.md").write_text("# Demo ${PROJECT_NAME}", encoding="utf-8")
    return d


# --- the independent population: every branch that can produce a finding ----------------
#
# WHY THIS BLOCK EXISTS. The three fixture dicts below are hand-written, and until
# 2026-11-09 every assertion about them was parametrized over the dict ITSELF. So
# DELETING a case deleted its own check and the file stayed green — the list looked like a
# gate and was really a memo. Mutation-confirmed, both of these at 150 -> 149 passed with
# no failure anywhere:
#
#   * removing MUST_STILL_REJECT's "a starter with no Dockerfile" — the only thing
#     asserting that TIER_REQUIRED_FILES["starter"] is enforced at all;
#   * removing MUST_BE_UNCHECKED's `tier: "module"` case, which that test's own docstring
#     calls "the specific regression guarded here". The claim survived; the guard did not.
#
# The population is therefore read from the VALIDATOR'S SOURCE instead of from the
# fixtures: every `result.add_error(...)` and `result.add_unchecked(...)` call reachable
# from `validate_structure`. That set is derived independently of anything in this file,
# so it closes both directions at once — a fixture deleted stops covering its branch and
# fails, and a branch added to src/ with no fixture behind it fails too.
#
# It immediately found four branches that were exercised by NOTHING: the
# directory-not-found early return, `Deployment pattern '...' declares no path` (while its
# framework twin was covered), `includes.infra is undeclared` (while its agent_code twin
# was covered), and the ui/tests "no directory convention" claim. All four now have a case,
# so the identity below holds with no exemption list.

VALIDATOR_SOURCE = Path(__file__).resolve().parents[1] / "src" / "services" / "template_validator.py"

#: The functions that make up the structure pass. Named rather than discovered, so adding a
#: helper to the chain is a deliberate edit here. `_validate_common_issues` is excluded
#: because it only ever adds WARNINGS, which are not part of either contract below.
_STRUCTURE_FUNCTIONS = (
    "validate_structure",
    "_validate_declared_contents",
    "_validate_tier_requirements",
)


def _static_signature(node: ast.AST):
    """The literal text of a message argument, with each interpolation as a NUL.

    Line numbers would be a cheaper site id and are the wrong one: they move whenever
    anything above them in the file moves, so the gate would fail on reformatting and
    teach people to re-pin it rather than read it.
    """
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        return "".join(
            part.value if isinstance(part, ast.Constant) and isinstance(part.value, str) else "\x00"
            for part in node.values
        )
    return None


def _finding_sites(kind: str) -> dict:
    """``{"<function>:<line>": signature}`` for every ``result.<kind>(...)`` in the pass."""
    tree = ast.parse(VALIDATOR_SOURCE.read_text(encoding="utf-8"))
    sites = {}
    for function in ast.walk(tree):
        if not isinstance(function, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if function.name not in _STRUCTURE_FUNCTIONS:
            continue
        for node in ast.walk(function):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == kind
                and node.args
            ):
                signature = _static_signature(node.args[0])
                assert signature is not None, (
                    f"{function.name}:{node.lineno} builds its {kind} message in a shape "
                    f"this extractor cannot read. Teach it the new shape — returning None "
                    f"here would silently drop a branch out of the population."
                )
                sites[f"{function.name}:{node.lineno}"] = signature
    return sites


def _site_produced(signature: str, message: str) -> bool:
    """Did the site with this signature produce ``message``?

    The literal chunks either side of each interpolation must appear IN ORDER. Plain
    containment of the first chunk is not enough: the two `includes.infra` messages and
    the two `Required file missing` messages differ only in their tails.
    """
    position = 0
    for chunk in (c for c in signature.split("\x00") if c):
        found = message.find(chunk, position)
        if found < 0:
            return False
        position = found + len(chunk)
    return True


#: Below these the extractor has stopped finding branches rather than the branches having
#: gone, and a coverage assertion over an empty population passes without measuring
#: anything. Same device as `_MIN_EXTRACTED_AUTODETECT_IDS` in
#: test_govern_compliance_catalog.py. Floors rather than equalities because the removal
#: direction is already closed: a branch deleted from src/ breaks the case that covered it.
_MIN_ERROR_SITES = 9
_MIN_UNCHECKED_SITES = 7


MUST_STILL_REJECT = {
    "a template with no manifest at all": (
        {},
        lambda d: (d / "template.json").unlink(),
        "template.json",
    ),
    # Added 2026-11-09. The early return in validate_structure was exercised by nothing;
    # found by the branch-coverage identity above, not by reading.
    "a template directory that is not there at all": (
        {},
        lambda d: shutil.rmtree(d),
        "Template directory not found",
    ),
    "declares infra and ships no IaC directory": (
        {"includes": {"infra": True}},
        lambda d: None,
        "includes.infra=true",
    ),
    "declares agent_code and ships no src": (
        {"includes": {"agent_code": True}},
        lambda d: None,
        "includes.agent_code=true",
    ),
    "declares agent_code and ships neither src nor its own framework path": (
        {
            "includes": {"agent_code": True},
            "frameworks": [{"id": "strands", "name": "Strands", "path": "sample-agent"}],
        },
        lambda d: None,
        "includes.agent_code=true",
    ),
    "a starter with no Dockerfile": (
        {"tier": "starter"},
        lambda d: None,
        "Dockerfile",
    ),
    "a declared framework path that does not exist": (
        {"frameworks": [{"id": "strands", "name": "Strands", "path": "src/strands"}]},
        lambda d: None,
        "Framework path does not exist",
    ),
    "a framework that declares no path": (
        {"frameworks": [{"id": "strands", "name": "Strands"}]},
        lambda d: None,
        "declares no path",
    ),
    "a declared deployment pattern path that does not exist": (
        {"deployment_patterns": [{"id": "terraform", "name": "Terraform", "path": "iac/terraform"}]},
        lambda d: None,
        "Deployment pattern path does not exist",
    ),
    # Added 2026-11-09. The framework twin of this ("a framework that declares no path")
    # was covered and this one was not, so the asymmetry was invisible: a deployment
    # pattern with no path would have been resolved against the template root, which
    # always exists.
    "a deployment pattern that declares no path": (
        {"deployment_patterns": [{"id": "bash", "name": "Bash"}]},
        lambda d: None,
        "Deployment pattern 'bash' declares no path",
    ),
}


@pytest.mark.parametrize("label", sorted(MUST_STILL_REJECT))
def test_the_validator_still_rejects_what_it_should(label, tmp_path):
    extra, mutate, expected_fragment = MUST_STILL_REJECT[label]
    d = _template_dir(tmp_path, **extra)
    mutate(d)

    result = TemplateValidator().validate_structure(d, TemplateMetadata(**dict(_BASE_METADATA, **extra)))
    assert not result.valid, f"the validator now accepts {label}; derivation has become surrender"
    assert any(expected_fragment in e for e in result.errors), result.errors


# (manifest fields, directories on disk, files on disk). Each case ships exactly what it
# declares and nothing more, which is the whole claim: a template is not required to carry
# what another kind of template carries.
MUST_STILL_PASS = {
    "an infrastructure-only module, with no src/ and no Dockerfile": (
        {
            "tier": "infrastructure",
            "includes": {"infra": True, "agent_code": False, "ui": False, "tests": False},
        },
        ["iac"],
        [],
    ),
    "an infrastructure module that spells its IaC directory `infrastructure`": (
        {"includes": {"infra": True, "agent_code": False, "ui": False, "tests": False}},
        ["infrastructure"],
        [],
    ),
    "a code-only library, with no iac/ and no Dockerfile": (
        {
            "tier": "code",
            "includes": {"infra": False, "agent_code": True, "ui": False, "tests": False},
        },
        ["src"],
        [],
    ),
    "a starter, which ships everything": (
        {
            "tier": "starter",
            "includes": {"infra": True, "agent_code": True, "ui": False, "tests": False},
        },
        ["iac", "src"],
        ["Dockerfile"],
    ),
    "agent code in a directory the template names itself": (
        {
            "includes": {"agent_code": True},
            "frameworks": [{"id": "strands", "name": "Strands", "path": "sample-agent"}],
        },
        ["sample-agent"],
        [],
    ),
    "a template that declares nothing about its kind": ({}, [], []),
    "a template whose declared contents are all false": (
        {"includes": {"infra": False, "agent_code": False, "ui": False, "tests": False}},
        [],
        [],
    ),
}


@pytest.mark.parametrize("label", sorted(MUST_STILL_PASS))
def test_the_validator_accepts_the_kinds_that_ship(label, tmp_path):
    extra, dirs, files = MUST_STILL_PASS[label]
    d = _template_dir(tmp_path, **extra)
    for name in dirs:
        (d / name).mkdir(parents=True, exist_ok=True)
    for name in files:
        (d / name).write_text("FROM python:3.12", encoding="utf-8")

    result = TemplateValidator().validate_structure(d, TemplateMetadata(**dict(_BASE_METADATA, **extra)))
    assert result.valid, f"{label} is rejected: {result.errors}"


MUST_BE_UNCHECKED = {
    "no includes block": ({}, "`includes`"),
    "no tier": ({}, "`tier`"),
    "a tier nobody ships": ({"tier": "module"}, "not one of the measured tiers"),
    "a partially declared includes block": ({"includes": {"infra": False}}, "`includes.agent_code`"),
    # Both added 2026-11-09, by the branch-coverage identity above. The first is the
    # mirror of the case above it — `infra` undeclared rather than `agent_code` — and the
    # two branches are separate code paths, so covering one said nothing about the other.
    "a partially declared includes block that omits infra": (
        {"includes": {"agent_code": False}},
        "`includes.infra`",
    ),
    # The ui/tests arm was reached only via the real `agent-test-harness` template, in
    # test_declaring_ui_or_tests_is_recorded_as_an_unconfirmed_claim. That made this list's
    # coverage of it accidental: retagging one shipped template would have removed it.
    "a declared ui the catalog establishes no layout for": (
        {"includes": {"ui": True}},
        "no directory convention",
    ),
}


@pytest.mark.parametrize("label", sorted(MUST_BE_UNCHECKED))
def test_what_cannot_be_evaluated_is_reported_as_unchecked(label, tmp_path):
    """Neither a pass nor a failure. `tier: "module"` is the specific regression guarded
    here: it is the value TemplateMetadata.tier used to default to, and a validator that
    silently accepted it would be the same bug one layer down."""
    extra, fragment = MUST_BE_UNCHECKED[label]
    d = _template_dir(tmp_path, **extra)
    result = TemplateValidator().validate_structure(d, TemplateMetadata(**dict(_BASE_METADATA, **extra)))
    assert result.valid, result.errors
    assert any(fragment in u for u in result.unchecked), result.unchecked


# --- the accounting identity: no branch uncovered, no case uncounted -------------------


def test_every_structural_rejection_branch_is_exercised_by_a_case(tmp_path):
    """Every ``add_error`` branch of the structure pass must be reached by MUST_STILL_REJECT.

    This is what makes that dict a gate rather than a memo. Deleting a case leaves its
    branch uncovered and fails HERE even though the case's own parametrized test went away
    with it, and adding an error branch to the validator with no fixture behind it fails
    here too.
    """
    sites = _finding_sites("add_error")
    assert len(sites) >= _MIN_ERROR_SITES, (
        f"only {len(sites)} add_error branches were read from {VALIDATOR_SOURCE.name}; the "
        f"extractor is broken, so this test was about to pass without measuring anything"
    )

    covered = set()
    for index, label in enumerate(sorted(MUST_STILL_REJECT)):
        extra, mutate, _fragment = MUST_STILL_REJECT[label]
        directory = _template_dir(tmp_path / str(index), **extra)
        mutate(directory)
        result = TemplateValidator().validate_structure(
            directory, TemplateMetadata(**dict(_BASE_METADATA, **extra))
        )
        for message in result.errors:
            covered |= {key for key, sig in sites.items() if _site_produced(sig, message)}

    uncovered = sorted(set(sites) - covered)
    assert uncovered == [], (
        "these structure-validation error branches are exercised by no case in "
        "MUST_STILL_REJECT, so each can be broken or deleted with this file green:\n  "
        + "\n  ".join(f"{key}  {sites[key]!r}" for key in uncovered)
    )


def test_every_unchecked_branch_is_exercised_by_a_case(tmp_path):
    """The same identity for ``add_unchecked``, and it matters more.

    `unchecked` is the record of what the validator does NOT evaluate. A branch of it that
    nothing exercises is a claim about coverage that nobody is checking — the third bucket
    quietly becoming a place things go.
    """
    sites = _finding_sites("add_unchecked")
    assert len(sites) >= _MIN_UNCHECKED_SITES, (
        f"only {len(sites)} add_unchecked branches were read from {VALIDATOR_SOURCE.name}; "
        f"the extractor is broken and this test measures nothing"
    )

    covered = set()
    for index, label in enumerate(sorted(MUST_BE_UNCHECKED)):
        extra, _fragment = MUST_BE_UNCHECKED[label]
        directory = _template_dir(tmp_path / f"u{index}", **extra)
        result = TemplateValidator().validate_structure(
            directory, TemplateMetadata(**dict(_BASE_METADATA, **extra))
        )
        for message in result.unchecked:
            covered |= {key for key, sig in sites.items() if _site_produced(sig, message)}

    uncovered = sorted(set(sites) - covered)
    assert uncovered == [], (
        "these `unchecked` branches are reported by the validator but exercised by no case "
        "in MUST_BE_UNCHECKED:\n  "
        + "\n  ".join(f"{key}  {sites[key]!r}" for key in uncovered)
    )


def test_the_site_matcher_can_actually_fail():
    """Non-vacuity for the matcher itself. If `_site_produced` returned True for anything,
    both identities above would be satisfied by a single case."""
    signature = "Tier \x00 is not one of the measured tiers (\x00), so no tier-dependent file"
    assert _site_produced(signature, "Tier 'module' is not one of the measured tiers "
                                     "(code, infrastructure, starter), so no tier-dependent file")
    assert not _site_produced(signature, "Template declares no `tier`")
    # ORDER is load-bearing, not just containment: both chunks are present here, reversed.
    assert not _site_produced(
        "first\x00second", "second and then first"
    )


def test_the_passing_cases_cover_every_kind_the_validator_knows_about():
    """MUST_STILL_PASS is pinned to the validator's OWN constants, not to its own length.

    Each assertion is a subset check against something imported from `src/`, so widening a
    constant there without adding a case here fails, and deleting the case that was the
    only cover for one of its members fails too.
    """
    declared_tiers = {extra.get("tier") for extra, _dirs, _files in MUST_STILL_PASS.values()}
    assert set(TIER_REQUIRED_FILES) <= declared_tiers, set(TIER_REQUIRED_FILES) - declared_tiers
    assert None in declared_tiers, "no case covers the undeclared-tier arm"

    shipped = {name for _extra, dirs, _files in MUST_STILL_PASS.values() for name in dirs}
    assert set(IAC_DIRECTORY_NAMES) <= shipped, set(IAC_DIRECTORY_NAMES) - shipped
    assert set(AGENT_CODE_DIRECTORY_NAMES) <= shipped, set(AGENT_CODE_DIRECTORY_NAMES) - shipped

    # All three declaration states of each measured `includes` key — the three
    # _validate_declared_contents distinguishes in its own docstring. `None` means the key
    # is absent, which is a different branch from False.
    for key in INCLUDES_KEYS_WITH_A_MEASURED_LAYOUT:
        states = {
            (extra.get("includes") or {}).get(key) if "includes" in extra else None
            for extra, _dirs, _files in MUST_STILL_PASS.values()
        }
        assert states == {True, False, None}, f"includes.{key} is covered only in states {states}"

    # A template may satisfy agent_code with a directory it names itself; that is a
    # separate branch from AGENT_CODE_DIRECTORY_NAMES and needs its own cover.
    assert any(
        extra.get("frameworks") and extra["frameworks"][0]["path"] in dirs
        for extra, dirs, _files in MUST_STILL_PASS.values()
    ), "no passing case satisfies includes.agent_code via a frameworks[].path directory"

    # The keys with no measured layout must never be a reason to REJECT, so at least one
    # passing case declares them.
    assert any(
        set(INCLUDES_KEYS_WITHOUT_A_MEASURED_LAYOUT) <= set(extra.get("includes") or {})
        for extra, _dirs, _files in MUST_STILL_PASS.values()
    ), f"no passing case declares {INCLUDES_KEYS_WITHOUT_A_MEASURED_LAYOUT}"


#: CARDINALITY PIN, and the reason one is needed here rather than a derived population.
#: Every case in MUST_STILL_PASS is a SYNTHETIC directory shape chosen to isolate one
#: rule, and several are shapes no shipped template has — the `infrastructure/` spelling
#: (0 shipped templates declare `includes` and use it), the all-false declaration, the
#: bare undeclared template. That is exactly why they are here, and it is also why no
#: filesystem or schema walk can enumerate them. The identity above binds every case that
#: is the sole cover for a `src/` constant; this pins the remainder, so shrinking the list
#: shows up as a diff against these names instead of as a silently smaller run.
MUST_STILL_PASS_LABELS = frozenset(
    {
        "an infrastructure-only module, with no src/ and no Dockerfile",
        "an infrastructure module that spells its IaC directory `infrastructure`",
        "a code-only library, with no iac/ and no Dockerfile",
        "a starter, which ships everything",
        "agent code in a directory the template names itself",
        "a template that declares nothing about its kind",
        "a template whose declared contents are all false",
    }
)


def test_the_hand_written_case_lists_have_not_been_quietly_shrunk():
    """A deleted case used to take its own only assertion with it. These three dicts are
    the fixtures AND the population, so their membership is asserted literally."""
    assert set(MUST_STILL_PASS) == MUST_STILL_PASS_LABELS, set(MUST_STILL_PASS).symmetric_difference(
        MUST_STILL_PASS_LABELS
    )
    assert len(MUST_STILL_PASS) == 7
    # The other two are bound branch-by-branch by the identities above, so only their
    # counts need pinning — a case added without a new branch is harmless, a case removed
    # uncovers a branch and fails there.
    assert len(MUST_STILL_REJECT) == 10
    assert len(MUST_BE_UNCHECKED) == 6


def test_unchecked_never_makes_a_template_invalid(tmp_path):
    d = _template_dir(tmp_path)
    result = TemplateValidator().validate_structure(d, TemplateMetadata(**_BASE_METADATA))
    assert result.unchecked, "expected the undeclared-kind entries"
    assert result.valid
    assert result.errors == []


# --- the CLI is the other consumer of the same result ----------------------------------


def test_the_cli_prints_nothing_a_windows_console_cannot_encode():
    """`src/cli/validate_template.py` used to print U+2713 and U+2717 as its pass/fail
    markers. A Windows console is cp1252, which can encode neither, so `click.secho`
    raised UnicodeEncodeError on the SUCCESS path, the module's generic `except Exception`
    caught it, and the CLI exited 2 — "validation failed (exception)" — for templates that
    were valid. Verified by running the documented command, not inferred.

    The source is checked rather than the output because a captured stream is utf-8: the
    crash needs a real cp1252 terminal, so the invariant worth pinning is that no literal
    in the module requires one.
    """
    source = (Path(__file__).resolve().parents[1] / "src" / "cli" / "validate_template.py").read_text(
        encoding="utf-8"
    )
    offenders = sorted({ch for ch in source if not _encodable_as_cp1252(ch)})
    assert offenders == [], offenders


def _encodable_as_cp1252(char: str) -> bool:
    try:
        char.encode("cp1252")
        return True
    except UnicodeEncodeError:
        return False


def test_that_encoding_check_can_actually_fail():
    assert not _encodable_as_cp1252("✓")
    assert _encodable_as_cp1252("P")


def test_the_cli_renders_all_three_buckets_and_exits_zero_for_a_valid_template():
    from click.testing import CliRunner

    from cli.validate_template import cli

    target = REFERENCE_DIR / "agent-safety"
    result = CliRunner().invoke(cli, ["validate", str(target)])

    assert result.exit_code == 0, result.output
    assert "PASS" in result.output
    assert "Unchecked" in result.output, result.output


def test_the_cli_json_output_carries_the_third_bucket():
    from click.testing import CliRunner

    from cli.validate_template import cli

    target = REFERENCE_DIR / "agent-safety"
    result = CliRunner().invoke(cli, ["validate", str(target), "--json-output"])

    assert result.exit_code == 0, result.output
    payload = json.loads(result.output)
    assert payload["valid"] is True
    assert payload["unchecked_count"] == len(payload["unchecked"]) > 0
    # as_posix(), never str(): a JSON payload carrying Windows backslashes is a different
    # string on every platform for the same template.
    assert "\\" not in payload["template_path"], payload["template_path"]


def test_the_endpoint_payload_carries_all_three_buckets():
    """`TemplateCatalog.validate_template` is what the route returns, so the third bucket
    has to survive the dict conversion or the API is back to two."""
    from services.template_catalog import TemplateCatalog

    catalog = TemplateCatalog(templates_dir=str(MODULAR_DIR), extra_dirs=[str(REFERENCE_DIR)])
    payload = catalog.validate_template("agent-safety")
    assert set(payload) == {"valid", "errors", "warnings", "unchecked"}
    assert payload["valid"] is True, payload["errors"]
    assert payload["unchecked"], payload

    missing = catalog.validate_template("no-such-template")
    assert set(missing) == {"valid", "errors", "warnings", "unchecked"}
