"""
Template metadata models

ONE MODEL, TWO GENERATIONS OF template.json. Read this before narrowing a type here.

Two template schemas ship simultaneously and are loaded into the SAME catalog
(`TemplateCatalog.__init__` scans `TEMPLATES_DIR` plus `REFERENCE_IMPLEMENTATIONS_DIR`):

  * the modular catalog under `platform/control_plane/templates/` (23 templates) uses
    `tier` / `category` / `iac_options` / `includes` / `frameworks_list` / `built_with`;
  * the reference implementations under `applications/reference_implementations/`
    (9 templates) use `pattern_type` / `frameworks[]` / `deployment_patterns[]` /
    `parameters[]` / `jobs[]` / `example_use_cases` / `author` / `license`.

`backend/schemas/template_metadata_schema.json` now declares BOTH generations: the 11
modular fields used to be absent from it, which meant they were validated by nothing, and
they are the fields that drive the catalog UI. Their value sets there were surveyed across
all 32 manifests and are enumerated where the value space is finite (`tier`, `category`,
`iac_options`, `frameworks_list`, `includes`' key set) and left open where it is not
(`aws_services`, `built_with`, `pattern_description`). Absence is optional everywhere: no
template declares all of them and an undeclared field is unchecked, not failed.

So this module is the UNION of both, and every field is optional. Commit ac791af1
replaced the typed sub-models below with bare `Dict[str, Any]` and deleted
`Template.get_framework()`, which silently broke every consumer that had not been
migrated: `BootstrapEngine` (POST /api/bootstrap), `DocumentationGenerator`,
`TemplateValidator.validate_structure`, and `PipelineService`. They are typed again.

WHY THE ENUMS ARE NOT USED AS FIELD TYPES. `PatternType`, `TemplateType` and
`ParameterType` document the canonical vocabularies, but the fields are plain `str`,
because the data on disk is wider than the enums: `pattern_type` also holds
`multi-agent-demo` and `human-in-the-loop`, and parameter `type` also holds `number`,
`list(string)`, `list(object)` and `map(string)`. Typing the fields as the enums drops
10 of 32 templates out of the catalog at load time, which reads as "those templates do
not exist".

`template_metadata_schema.json` now accepts the on-disk union rather than the canonical
subset — it was surveyed against all 32 shipped `template.json` files, which it
previously rejected in their entirety, and `tests/test_shipped_templates_match_their_schema.py`
is the gate. So the enums here are a narrower, documentary vocabulary and NOT the
schema's value set; read the schema's own field descriptions for that.

There are also NO id/name-normalising validators on the sub-models. The old
`Parameter.validate_name` lower-cased the name it validated, which would rewrite the
real on-disk parameters `MODEL_ID`, `AWS_REGION`, `LOG_LEVEL` and
`APPROVAL_TABLE_NAME` into names that no `${PLACEHOLDER}` in any template matches.
"""

from pydantic import BaseModel, Field, validator
from typing import List, Optional, Dict, Any
from enum import Enum


class PatternType(str, Enum):
    """Canonical architectural pattern types.

    A documentary subset, NOT the full set `template_metadata_schema.json` accepts (that
    one also carries the shipped `multi-agent-demo` and `human-in-the-loop`), and NOT used
    as the type of `TemplateMetadata.pattern_type` — see the module docstring.
    """
    SINGLE_AGENT = "single_agent"
    ORCHESTRATION = "orchestration"
    RAG = "rag"
    TOOL_CALLING = "tool_calling"
    CONVERSATIONAL = "conversational"
    BATCH_PROCESSING = "batch_processing"
    # Added 2026-10-29 for the ai-eval-platform reference implementation that arrived on
    # origin/main. It shipped declaring pattern_type "evaluation", which the schema did not
    # accept - so POST /templates/{id}/validate returned valid=false for it, and the
    # structure gate in test_shipped_templates_pass_structure_validation caught it on the
    # merge. The authoritative list is schemas/template_metadata_schema.json; this enum
    # remains the documentary subset the docstring above describes.
    EVALUATION = "evaluation"


class TemplateType(str, Enum):
    """Canonical template types for layering."""
    FOUNDATION = "foundation"
    USECASE = "usecase"
    REFERENCE = "reference"


class ParameterType(str, Enum):
    """Canonical parameter data types."""
    STRING = "string"
    INTEGER = "integer"
    BOOLEAN = "boolean"
    ARRAY = "array"
    OBJECT = "object"


class Job(BaseModel):
    """Lifecycle job definition (onboarding / offboarding)."""
    name: str = Field(..., description="Job name (onboarding or offboarding)")
    incoming_event: Optional[str] = Field(None, description="Event type that triggers this job")
    outgoing_event: Optional[str] = Field(None, description="Event type emitted on completion")


class Framework(BaseModel):
    """Framework configuration."""
    id: str = Field(..., description="Framework identifier")
    name: Optional[str] = Field(None, description="Human-readable name")
    path: Optional[str] = Field(None, description="Relative path in template")
    description: Optional[str] = Field(None, description="Framework description")


class DeploymentPattern(BaseModel):
    """Deployment pattern configuration."""
    id: str = Field(..., description="Pattern identifier")
    name: Optional[str] = Field(None, description="Human-readable name")
    description: Optional[str] = Field(None, description="Pattern description")
    path: Optional[str] = Field(None, description="Relative path in template")
    disabled: Optional[bool] = Field(None, description="Whether this pattern is disabled (coming soon)")


class Parameter(BaseModel):
    """Template parameter configuration.

    `type` is a plain string, not `ParameterType` — the shipped templates use
    Terraform-style type expressions (`list(string)`, `map(string)`, `number`)
    alongside the JSON-schema vocabulary.

    An absent constraint stays absent: `pattern`, `minimum`, `maximum`, `enum` and
    `default` are None when the template does not declare them, and
    `TemplateValidator.validate_parameters` treats None as "not constrained" rather
    than as a constraint with a zero/empty value.
    """
    name: str = Field(..., description="Parameter name")
    type: Optional[str] = Field(None, description="Parameter type")
    description: Optional[str] = Field(None, description="Parameter description")
    required: bool = Field(False, description="Whether parameter is required")
    default: Optional[Any] = Field(None, description="Default value")
    pattern: Optional[str] = Field(None, description="Regex validation pattern")
    minimum: Optional[int] = Field(None, description="Minimum value (integers)")
    maximum: Optional[int] = Field(None, description="Maximum value (integers)")
    enum: Optional[List[Any]] = Field(None, description="Allowed values")
    input_type: Optional[str] = Field(None, description="HTML input type hint (text, email, password)")
    help_url: Optional[str] = Field(None, description="URL to help documentation for this parameter")


class TemplateMetadata(BaseModel):
    """Template metadata from template.json"""
    id: str = Field(..., description="Unique template identifier")
    name: str = Field(..., description="Human-readable template name")
    description: str = Field(..., description="Detailed template description")
    version: str = Field("1.0.0", description="Semantic version")
    # NO DEFAULT TIER. This used to be Field("module"), and "module" is a tier no
    # template on disk declares: the measured set is infrastructure (9), starter (8) and
    # code (6), all in the modular catalog, and the 9 reference implementations declare
    # none at all. So the default made 9 templates report a tier they never asserted,
    # which `GET /api/v1/templates/stats` then published as a real facet and
    # `?tier=module` returned as real matches. An unmeasured input is excluded, not
    # defaulted. Consumers must handle None: TemplateCatalog.get_statistics counts the
    # undeclared separately (`tiers_undeclared`) instead of inventing a bucket for them,
    # and TemplateValidator.validate_structure reports every tier-dependent requirement
    # as UNCHECKED rather than passed or failed.
    tier: Optional[str] = Field(None, description="Template tier (infrastructure, starter, code); None when the template declares none")
    category: str = Field("", description="Template category (compute, api, auth, etc.)")
    iac_options: List[str] = Field(default_factory=list, description="Supported IaC options (terraform, cdk, cloudformation)")
    includes: Dict[str, bool] = Field(default_factory=dict, description="What the template includes (infra, agent_code, ui, tests)")
    tags: List[str] = Field(default_factory=list, description="Searchable tags")
    aws_services: List[str] = Field(default_factory=list, description="AWS services used")
    frameworks_list: List[str] = Field(default_factory=list, description="Supported frameworks as bare ids (strands, langgraph)")
    built_with: List[str] = Field(default_factory=list, description="Module IDs this template is built with")
    resources: List[Dict[str, str]] = Field(default_factory=list, description="AWS resources created by this template")
    parameters: List[Parameter] = Field(default_factory=list, description="Configurable parameters")
    pattern_description: Optional[str] = Field(None, description="Description of the architectural pattern")
    learn_more: List[Dict[str, str]] = Field(default_factory=list, description="Reference links to documentation")
    # Fields used by the deployment pipeline
    type: Optional[str] = Field(None, description="Template type (foundation, usecase, reference)")
    hidden: bool = Field(False, description="Hide from templates catalog listing")
    dependencies: Optional[List[str]] = Field(None, description="Template IDs required before this one")
    jobs: List[Job] = Field(default_factory=list, description="Lifecycle jobs for deployment pipeline")
    outputs: Optional[Dict[str, str]] = Field(None, description="Output keys produced after deployment")
    # Richer framework / pattern declarations. `frameworks_list` is the modular
    # catalog's flat spelling of the same fact; `frameworks` is the structured one
    # that carries the on-disk path the bootstrap engine needs in order to filter
    # a multi-framework template down to one. Both are read — see
    # Template.supports_framework.
    frameworks: List[Framework] = Field(default_factory=list, description="Framework configurations")
    deployment_patterns: List[DeploymentPattern] = Field(default_factory=list, description="Deployment pattern configurations")
    # Declared but unmeasured stays None / empty rather than being invented.
    pattern_type: Optional[str] = Field(None, description="Architectural pattern type (see PatternType for the canonical values)")
    architecture_diagram: Optional[str] = Field(None, description="Architecture diagram URL/path")
    example_use_cases: List[str] = Field(default_factory=list, description="Example use cases")
    author: Optional[str] = Field(None, description="Template author")
    license: Optional[str] = Field(None, description="Template license")

    @validator("id")
    def validate_id(cls, v):
        """Validate template ID format"""
        if not v.replace("-", "").isalnum() or not v[0].isalpha():
            raise ValueError("Template ID must be alphanumeric with hyphens, starting with letter")
        return v.lower()

    class Config:
        extra = "ignore"


class Template(BaseModel):
    """Template with metadata and file path"""
    metadata: TemplateMetadata = Field(..., description="Template metadata")
    path: str = Field(..., description="Full path to template directory")

    def supports_framework(self, framework_id: str) -> bool:
        """Check if template supports a framework.

        Reads BOTH declarations. The modular catalog states frameworks as bare ids in
        `frameworks_list`; the reference implementations state them as structured
        `frameworks[]` entries. Checking only one of the two hid 8 reference
        implementations from `GET /api/templates?framework=strands`.
        """
        if framework_id in self.metadata.frameworks_list:
            return True
        return any(f.id == framework_id for f in self.metadata.frameworks)

    def supports_deployment_pattern(self, pattern_id: str) -> bool:
        """Check if template supports a deployment pattern.

        Same two-spelling problem as frameworks: `iac_options` is the flat form,
        `deployment_patterns[]` the structured one.
        """
        if pattern_id in self.metadata.iac_options:
            return True
        return any(p.id == pattern_id for p in self.metadata.deployment_patterns)

    def get_framework(self, framework_id: str) -> Optional[Framework]:
        """Get framework configuration by ID, or None if the template has no
        structured entry for it (which includes the case where the template only
        declares the bare id in `frameworks_list`)."""
        for f in self.metadata.frameworks:
            if f.id == framework_id:
                return f
        return None

    def get_deployment_pattern(self, pattern_id: str) -> Optional[DeploymentPattern]:
        """Get deployment pattern configuration by ID, or None."""
        for p in self.metadata.deployment_patterns:
            if p.id == pattern_id:
                return p
        return None


class ValidationResult(BaseModel):
    """Template validation result.

    THREE BUCKETS, NOT TWO. `errors` and `warnings` alone cannot express "this
    requirement could not be evaluated", and silence reads as a pass. `unchecked`
    carries the requirements that were skipped because the template declares nothing
    to evaluate them against — an infrastructure-only reference implementation that
    declares no `includes` and no `tier` has nothing to say about `src/` or a
    `Dockerfile`, and reporting that as a pass would claim a measurement nobody made.

    `unchecked` does NOT affect `valid`: an unevaluated requirement is not a failure.
    """
    valid: bool = Field(..., description="Whether template is valid")
    errors: List[str] = Field(default_factory=list, description="Validation errors")
    warnings: List[str] = Field(default_factory=list, description="Validation warnings")
    unchecked: List[str] = Field(
        default_factory=list,
        description="Requirements that could not be evaluated because the template declares nothing to evaluate them against",
    )

    def add_error(self, error: str):
        self.errors.append(error)
        self.valid = False

    def add_warning(self, warning: str):
        self.warnings.append(warning)

    def add_unchecked(self, reason: str):
        """Record a requirement that was neither passed nor failed. Never sets valid=False."""
        self.unchecked.append(reason)
