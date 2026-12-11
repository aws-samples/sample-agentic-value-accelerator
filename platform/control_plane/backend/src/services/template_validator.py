"""
Template validator service for validating template structure and metadata
"""

import json
import jsonschema
from pathlib import Path
from typing import Dict, Any
import logging

from models.template import TemplateMetadata, ValidationResult

logger = logging.getLogger(__name__)


#: Files every one of the 32 shipped templates carries. `template.json` is the only
#: member: it is the manifest, so its absence is not a defective template but the
#: absence of a template.
UNIVERSAL_REQUIRED_FILES = ("template.json",)

#: Near-universal but still NOT required: all 32 now carry a README, as of 2026-10-26.
#: This comment read "30 of 32 ... (`foundation-stack` and `merchant-onboarding` do not)"
#: until those two were written. It stays RECOMMENDED rather than becoming required,
#: because a missing README is a documentation gap, not a structural one — it has no
#: bearing on whether the template can be delivered or deployed — so it is reported as a
#: warning. Promoting it to UNIVERSAL_REQUIRED_FILES would fail a whole catalog over a
#: docs gap, which is the opposite of what this split is for. The existing README check in
#: `_validate_common_issues` (placeholders) is already warning-level for the same reason.
RECOMMENDED_FILES = ("README.md",)

#: The directory names the shipped catalog actually uses for IaC. All 17 templates that
#: declare `includes.infra` use `iac/`; `infrastructure/` is the reference
#: implementations' spelling (4 templates, none of which declares `includes`), and is
#: accepted so the rule stays true if one of them starts declaring its kind.
IAC_DIRECTORY_NAMES = ("iac", "infrastructure")

#: All 14 templates that declare `includes.agent_code` ship `src/`. A template may also
#: satisfy the requirement with a directory it names itself in `frameworks[].path`,
#: which is how the reference implementations lay their agent code out (`agent/`,
#: `agents/`, `agent-backend/`, `sample-agent/`, `concierge_agent/`, `agentcore_sars/`).
AGENT_CODE_DIRECTORY_NAMES = ("src",)

#: Per-tier file requirements, measured. `starter` is 8/8 for `Dockerfile` — a starter is
#: a runnable application and ships an image build. `code` is 2/6 and `infrastructure` is
#: 0/9, so neither kind has a Dockerfile requirement; requiring one of the 9
#: infrastructure modules would be a requirement that nothing satisfies.
#:
#: A tier that is absent, or present but not a key here, yields UNCHECKED. It does not
#: fall through to the strictest or the laxest entry: both would be an answer nobody
#: measured.
TIER_REQUIRED_FILES = {
    "starter": ("Dockerfile",),
    "code": (),
    "infrastructure": (),
}

#: `includes` keys whose on-disk meaning is established by the data, and the ones whose
#: is not. `ui` has exactly one declaring template, and `tests` has one declaring
#: template (`agent-test-harness`) that ships NO `tests/` directory — its tests live
#: under `src/`. So "tests: true" demonstrably does not mean "there is a tests/
#: directory", and encoding that would fail a shipped template. Both are reported as
#: unchecked: the template asserts it ships them, and this validator cannot confirm it.
INCLUDES_KEYS_WITH_A_MEASURED_LAYOUT = ("infra", "agent_code")
INCLUDES_KEYS_WITHOUT_A_MEASURED_LAYOUT = ("ui", "tests")


class TemplateValidator:
    """Service for validating templates"""

    def __init__(self, schema_path: str = None):
        """
        Initialize template validator

        Args:
            schema_path: Path to template metadata JSON schema
        """
        if schema_path is None:
            # Default to schemas directory
            schema_path = Path(__file__).parent.parent.parent / "schemas" / "template_metadata_schema.json"

        self.schema_path = Path(schema_path)
        self.schema = self._load_schema()

    def _load_schema(self) -> Dict[str, Any]:
        """
        Load JSON schema from file

        Returns:
            JSON schema dict

        Raises:
            FileNotFoundError: If schema file not found
        """
        if not self.schema_path.exists():
            raise FileNotFoundError(f"Schema file not found: {self.schema_path}")

        with open(self.schema_path, "r", encoding="utf-8") as f:
            return json.load(f)

    def validate_metadata(self, metadata: Dict[str, Any]) -> ValidationResult:
        """
        Validate template metadata against JSON schema

        Args:
            metadata: Template metadata dict

        Returns:
            ValidationResult with errors/warnings
        """
        result = ValidationResult(valid=True)

        try:
            # Validate against JSON schema
            jsonschema.validate(instance=metadata, schema=self.schema)
            logger.info("Template metadata passed JSON schema validation")
        except jsonschema.ValidationError as e:
            result.add_error(f"Schema validation failed: {e.message}")
            logger.error(f"Schema validation error: {e.message}")
        except jsonschema.SchemaError as e:
            result.add_error(f"Invalid schema: {e.message}")
            logger.error(f"Schema error: {e.message}")

        # Additional semantic validations
        if result.valid:
            self._validate_semantic(metadata, result)

        return result

    def _validate_semantic(self, metadata: Dict[str, Any], result: ValidationResult):
        """
        Perform semantic validations beyond JSON schema

        Args:
            metadata: Template metadata dict
            result: ValidationResult to populate
        """
        # Check framework paths are unique
        if "frameworks" in metadata:
            paths = [f["path"] for f in metadata["frameworks"]]
            if len(paths) != len(set(paths)):
                result.add_error("Duplicate framework paths found")

        # Check deployment pattern paths are unique
        if "deployment_patterns" in metadata:
            paths = [p["path"] for p in metadata["deployment_patterns"]]
            if len(paths) != len(set(paths)):
                result.add_error("Duplicate deployment pattern paths found")

        # Check parameter names are unique
        if "parameters" in metadata:
            names = [p["name"] for p in metadata["parameters"]]
            if len(names) != len(set(names)):
                result.add_error("Duplicate parameter names found")

        # Warn if no example use cases
        if not metadata.get("example_use_cases"):
            result.add_warning("No example use cases provided")

        # Validate jobs have non-empty event names
        for job in metadata.get("jobs", []):
            if not job.get("incoming_event"):
                result.add_error(f"Job '{job.get('name', 'unknown')}' has empty incoming_event")
            if not job.get("outgoing_event"):
                result.add_error(f"Job '{job.get('name', 'unknown')}' has empty outgoing_event")

        # Warn if usecase has dependencies (validated at catalog level)
        if metadata.get("type") == "usecase" and metadata.get("dependencies"):
            for dep in metadata["dependencies"]:
                result.add_warning(f"Dependency '{dep}' declared — verify it exists in the catalog")

    def validate_structure(self, template_path: Path, metadata: TemplateMetadata) -> ValidationResult:
        """
        Validate template directory structure against what the template says it ships.

        Args:
            template_path: Path to template directory
            metadata: Parsed template metadata

        Returns:
            ValidationResult with errors / warnings / unchecked

        ONE GLOBAL REQUIREMENT LIST CANNOT BE RIGHT, AND WASN'T. This used to demand
        `src/`, `iac/`, `template.json`, `README.md`, `requirements.txt` and `Dockerfile`
        of every template, which returned valid=false for all 32 the product ships:

          requirements.txt   0 of 32 carry it. A requirement that nothing satisfies is a
                             bug in the requirement, not 32 bugs in the catalog. REMOVED.
                             The catalog's Python dependency manifest is pyproject.toml,
                             present in exactly the 15 templates that ship `src/`.
          src/               15 of 32. A template that ships only IaC has no agent code.
          iac/               19 of 32. A template that ships only agent code has no IaC.
          Dockerfile         11 of 32, and 0 of the 9 infrastructure modules.
          README.md          30 of 32.

        A template's requirements depend on what it ships, and the manifest already says
        what it ships. `includes` is the direct expression of it — `{infra, agent_code,
        ui, tests}`, the same four keys in all 23 templates that declare it — and `tier`
        carries the rest. Both are read here, and NEITHER IS DEFAULTED: a template that
        declares no `includes` (all 9 reference implementations) or no `tier` (the same 9)
        has those requirements reported as UNCHECKED, which is neither a pass nor a
        failure. That mirrors how `validate_parameters` already treats a parameter with no
        declared type.

        See the per-kind table in `platform/control_plane/README.md` and the gate in
        `tests/test_shipped_templates_pass_structure_validation.py`.
        """
        result = ValidationResult(valid=True)

        if not template_path.exists():
            result.add_error(f"Template directory not found: {template_path}")
            return result

        # 1. Universal — true of every shipped template.
        for file_name in UNIVERSAL_REQUIRED_FILES:
            if not (template_path / file_name).is_file():
                result.add_error(f"Required file missing: {file_name}")

        # 2. Near-universal — reported, but not a structural failure.
        for file_name in RECOMMENDED_FILES:
            if not (template_path / file_name).is_file():
                result.add_warning(f"Recommended file missing: {file_name}")

        # 3. Kind-dependent, from the template's own `includes` declaration.
        self._validate_declared_contents(template_path, metadata, result)

        # 4. Kind-dependent, from the template's own `tier`.
        self._validate_tier_requirements(template_path, metadata, result)

        # Validate framework paths exist. A framework that declares no path is
        # reported as that — not silently resolved against the template root, which
        # always exists and would make the check pass without measuring anything.
        for framework in metadata.frameworks:
            if not framework.path:
                result.add_error(f"Framework '{framework.id}' declares no path")
                continue
            framework_path = template_path / framework.path
            if not framework_path.exists():
                result.add_error(f"Framework path does not exist: {framework.path}")

        # Validate deployment pattern paths exist
        for pattern in metadata.deployment_patterns:
            if not pattern.path:
                result.add_error(f"Deployment pattern '{pattern.id}' declares no path")
                continue
            pattern_path = template_path / pattern.path
            if not pattern_path.exists():
                result.add_error(f"Deployment pattern path does not exist: {pattern.path}")

        # Check for common mistakes
        self._validate_common_issues(template_path, result)

        return result

    def _validate_declared_contents(
        self, template_path: Path, metadata: TemplateMetadata, result: ValidationResult
    ):
        """Hold the template to what its own `includes` block claims it ships.

        `includes` is a Dict[str, bool] on the model, so three states are distinguishable
        and all three are handled differently:

          key absent / block absent -> UNCHECKED. Nothing was declared, so nothing is
                                       claimed and nothing can be confirmed.
          key present and False     -> nothing to look for. Not a pass and not a
                                       failure either, so it is not reported at all;
                                       the template asserted an absence and the absence
                                       is what is there.
          key present and True      -> the directory must exist.
        """
        includes = metadata.includes or {}

        if not includes:
            result.add_unchecked(
                "Template declares no `includes`, so the directories it ships "
                f"({', '.join(INCLUDES_KEYS_WITH_A_MEASURED_LAYOUT + INCLUDES_KEYS_WITHOUT_A_MEASURED_LAYOUT)}) "
                "were not checked"
            )
            return

        # infra -> an IaC directory.
        if "infra" not in includes:
            result.add_unchecked("`includes.infra` is undeclared; no IaC directory was required")
        elif includes.get("infra"):
            if not any((template_path / name).is_dir() for name in IAC_DIRECTORY_NAMES):
                result.add_error(
                    "Declares includes.infra=true but ships no IaC directory "
                    f"(looked for: {', '.join(n + '/' for n in IAC_DIRECTORY_NAMES)})"
                )

        # agent_code -> `src/`, or a directory the template names itself in frameworks[].
        if "agent_code" not in includes:
            result.add_unchecked(
                "`includes.agent_code` is undeclared; no agent-code directory was required"
            )
        elif includes.get("agent_code"):
            # as_posix(), never str(): a framework path is POSIX-separated by contract
            # (see the schema's `relative_path` definition) and str(path) on Windows
            # produces backslashes that no comparison against it would ever match.
            declared = [f.path for f in metadata.frameworks if f.path]
            candidates = list(AGENT_CODE_DIRECTORY_NAMES) + declared
            if not any((template_path / name).is_dir() for name in candidates):
                result.add_error(
                    "Declares includes.agent_code=true but ships no agent-code directory "
                    f"(looked for: {', '.join(Path(n).as_posix() + '/' for n in candidates)})"
                )

        # ui / tests -> declared, but the catalog establishes no directory convention for
        # either, so the claim is recorded as unconfirmed rather than guessed at.
        for key in INCLUDES_KEYS_WITHOUT_A_MEASURED_LAYOUT:
            if key not in includes:
                result.add_unchecked(f"`includes.{key}` is undeclared; nothing was required")
            elif includes.get(key):
                result.add_unchecked(
                    f"Declares includes.{key}=true; the shipped catalog establishes no "
                    f"directory convention for `{key}`, so the claim was not confirmed"
                )

    def _validate_tier_requirements(
        self, template_path: Path, metadata: TemplateMetadata, result: ValidationResult
    ):
        """Apply the per-tier file requirements, or report that there are none to apply.

        An undeclared tier and an unrecognised tier are both UNCHECKED. Neither is a
        failure — a template is not defective for declining to classify itself — and
        neither is a pass, because no requirement was evaluated.
        """
        tier = metadata.tier

        if tier is None:
            result.add_unchecked(
                "Template declares no `tier`, so no tier-dependent file requirement was applied"
            )
            return

        if tier not in TIER_REQUIRED_FILES:
            result.add_unchecked(
                f"Tier {tier!r} is not one of the measured tiers "
                f"({', '.join(sorted(TIER_REQUIRED_FILES))}), so no tier-dependent file "
                "requirement was applied"
            )
            return

        for file_name in TIER_REQUIRED_FILES[tier]:
            if not (template_path / file_name).is_file():
                result.add_error(f"Required file missing for tier {tier!r}: {file_name}")

    def _validate_common_issues(self, template_path: Path, result: ValidationResult):
        """
        Check for common template issues

        Args:
            template_path: Path to template directory
            result: ValidationResult to populate
        """
        # Warn if .git directory present
        if (template_path / ".git").exists():
            result.add_warning("Template contains .git directory - should be excluded")

        # Warn if __pycache__ present
        if (template_path / "__pycache__").exists():
            result.add_warning("Template contains __pycache__ directory - should be excluded")

        # Check for placeholder files
        placeholder_patterns = ["${", "{{"]
        readme_path = template_path / "README.md"
        if readme_path.exists():
            content = readme_path.read_text(encoding="utf-8")
            has_placeholders = any(p in content for p in placeholder_patterns)
            if not has_placeholders:
                result.add_warning("README.md contains no placeholders - may need parameterization")

    def validate_parameters(
        self,
        parameter_definitions: list,
        provided_values: Dict[str, Any]
    ) -> ValidationResult:
        """
        Validate user-provided parameter values against definitions

        Args:
            parameter_definitions: List of parameter definitions from metadata
            provided_values: Dict of parameter values from user

        Returns:
            ValidationResult with errors/warnings

        Every constraint below is read with `.get()` and tested for a VALUE, not for
        key presence. Callers pass definitions from two sources: raw template.json
        dicts, where an undeclared constraint is an absent key, and
        `Parameter.model_dump()`, where it is a present key holding None. A
        `"pattern" in param_def` test is true for the second shape and sends None
        into `re.match`, so an unconstrained parameter used to raise TypeError
        instead of validating.
        """
        result = ValidationResult(valid=True)

        # Check required parameters are provided
        for param_def in parameter_definitions:
            name = param_def["name"]
            required = param_def.get("required", False)

            if required and name not in provided_values:
                result.add_error(f"Required parameter missing: {name}")
                continue

            # Skip validation if parameter not provided and not required
            if name not in provided_values:
                continue

            value = provided_values[name]

            # Validate type. A parameter that declares no type is NOT a type error —
            # there is nothing to check against, so it is reported as unchecked
            # rather than failed. (One shipped template.json has a parameter with a
            # null type; treating that as a violation failed the whole deploy.)
            param_type = param_def.get("type")
            if param_type is None:
                result.add_warning(f"Parameter '{name}' declares no type; value not type-checked")
            elif not self._validate_parameter_type(value, param_type):
                result.add_error(f"Parameter '{name}' has invalid type (expected {param_type})")
                continue

            # Validate pattern (for strings)
            pattern = param_def.get("pattern")
            if param_type == "string" and pattern:
                import re
                if not re.match(pattern, str(value)):
                    result.add_error(f"Parameter '{name}' does not match pattern: {pattern}")

            # Validate range (for integers)
            if param_type == "integer":
                minimum = param_def.get("minimum")
                maximum = param_def.get("maximum")
                if minimum is not None and value < minimum:
                    result.add_error(f"Parameter '{name}' below minimum: {minimum}")
                if maximum is not None and value > maximum:
                    result.add_error(f"Parameter '{name}' above maximum: {maximum}")

            # Validate enum
            allowed = param_def.get("enum")
            if allowed and value not in allowed:
                result.add_error(f"Parameter '{name}' not in allowed values: {allowed}")

        return result

    def _validate_parameter_type(self, value: Any, expected_type: str) -> bool:
        """
        Validate parameter value type

        Args:
            value: Parameter value
            expected_type: Expected type string

        Returns:
            True if type matches
        """
        type_map = {
            "string": str,
            "integer": int,
            "boolean": bool,
            "array": list,
            "object": dict
        }

        expected_python_type = type_map.get(expected_type)
        if expected_python_type is None:
            return False

        return isinstance(value, expected_python_type)

    def validate_template(self, template_path: Path) -> ValidationResult:
        """
        Perform complete template validation

        Args:
            template_path: Path to template directory

        Returns:
            ValidationResult with all validation results
        """
        result = ValidationResult(valid=True)

        # Load and validate metadata
        metadata_path = template_path / "template.json"
        if not metadata_path.exists():
            result.add_error("template.json not found")
            return result

        try:
            with open(metadata_path, "r", encoding="utf-8") as f:
                metadata_dict = json.load(f)
        except json.JSONDecodeError as e:
            result.add_error(f"Invalid JSON in template.json: {e}")
            return result

        # Validate metadata against schema
        metadata_result = self.validate_metadata(metadata_dict)
        result.errors.extend(metadata_result.errors)
        result.warnings.extend(metadata_result.warnings)
        result.unchecked.extend(metadata_result.unchecked)
        result.valid = result.valid and metadata_result.valid

        if not result.valid:
            return result

        # Parse metadata with Pydantic
        try:
            metadata = TemplateMetadata(**metadata_dict)
        except Exception as e:
            result.add_error(f"Failed to parse metadata: {e}")
            return result

        # Validate structure
        structure_result = self.validate_structure(template_path, metadata)
        result.errors.extend(structure_result.errors)
        result.warnings.extend(structure_result.warnings)
        result.unchecked.extend(structure_result.unchecked)
        result.valid = result.valid and structure_result.valid

        return result
