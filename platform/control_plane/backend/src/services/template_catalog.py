"""
Template catalog service for managing available templates
"""

import json
from pathlib import Path
from typing import List, Optional, Dict, Any
import logging

from models.template import Template, TemplateMetadata
from services.template_validator import TemplateValidator

logger = logging.getLogger(__name__)


class TemplateDirectoryNotFound(FileNotFoundError):
    """A configured template directory does not exist.

    RAISED RATHER THAN LOGGED, ON PURPOSE. This used to be a `logger.warning` and a
    `continue`, which turned a misconfigured path into an empty catalog — and an empty
    catalog is indistinguishable from a catalog that genuinely holds no templates. The
    misconfiguration was real and durable: `settings.TEMPLATES_DIR` defaulted to
    `backend/templates`, a directory that has never existed in this repo, so every host
    checkout served 0 templates and only the container worked (its Dockerfile sets
    TEMPLATES_PATH). Nothing surfaced, because the symptom was silence.

    A measured zero and an unmeasured zero must not look alike, so the unmeasured one
    raises.
    """


class TemplateCatalog:
    """Service for managing the template catalog"""

    def __init__(self, templates_dir: str = "templates", extra_dirs: Optional[List[str]] = None):
        """
        Initialize template catalog

        Args:
            templates_dir: Path to templates directory
            extra_dirs: Additional directories to scan for templates

        Raises:
            TemplateDirectoryNotFound: if a configured directory does not exist
        """
        self.templates_dir = Path(templates_dir)
        if not self.templates_dir.is_absolute():
            # Relative to backend directory
            self.templates_dir = Path(__file__).parent.parent.parent.parent / templates_dir

        self.extra_dirs = []
        for d in (extra_dirs or []):
            p = Path(d)
            if not p.is_absolute():
                p = Path(__file__).parent.parent.parent.parent / d
            self.extra_dirs.append(p)

        self._templates: Dict[str, Template] = {}
        self._load_templates()

    def _load_templates(self):
        """Load all templates from directories.

        Raises:
            TemplateDirectoryNotFound: if a configured directory does not exist. See the
            exception's docstring for why this is not a warning.
        """
        dirs_to_scan = [self.templates_dir] + self.extra_dirs

        missing = [d for d in dirs_to_scan if not d.is_dir()]
        if missing:
            raise TemplateDirectoryNotFound(
                "Configured template directories do not exist: "
                + ", ".join(d.as_posix() for d in missing)
                + ". Set TEMPLATES_PATH and REFERENCE_IMPLEMENTATIONS_DIR, or correct "
                "them; an empty catalog would otherwise be reported as if the product "
                "shipped no templates."
            )

        for scan_dir in dirs_to_scan:
            logger.info(f"Loading templates from: {scan_dir}")

            for template_dir in scan_dir.iterdir():
                if not template_dir.is_dir() or template_dir.name.startswith("."):
                    continue

                try:
                    template = self._load_template(template_dir)
                    if template:
                        self._templates[template.metadata.id] = template
                        logger.info(f"Loaded template: {template.metadata.id}")
                except Exception as e:
                    logger.error(f"Failed to load template from {template_dir}: {e}")

        logger.info(f"Loaded {len(self._templates)} templates")

    def _load_template(self, template_path: Path) -> Optional[Template]:
        """
        Load a single template

        Args:
            template_path: Path to template directory

        Returns:
            Template instance or None if invalid
        """
        metadata_path = template_path / "template.json"
        if not metadata_path.exists():
            logger.warning(f"No template.json found in {template_path}")
            return None

        try:
            with open(metadata_path, "r", encoding="utf-8") as f:
                metadata_dict = json.load(f)

            metadata = TemplateMetadata(**metadata_dict)
            return Template(metadata=metadata, path=str(template_path))
        except Exception as e:
            logger.error(f"Failed to parse template metadata: {e}")
            return None

    def list_templates(
        self,
        tier: Optional[str] = None,
        category: Optional[str] = None,
        framework: Optional[str] = None,
        pattern_type: Optional[str] = None,
        deployment_pattern: Optional[str] = None,
        template_type: Optional[str] = None,
    ) -> List[Template]:
        """
        List templates with optional filtering

        Args:
            tier: Filter by tier (infrastructure, starter, code). A template that
                declares no tier — every reference implementation — matches no value of
                this filter, which is the honest outcome: it never asserted one.
            category: Filter by category (compute, api, auth, etc.)
            framework: Filter by framework (strands, langgraph)
            pattern_type: Filter by architectural pattern type (single_agent, rag, ...)
            deployment_pattern: Filter by deployment pattern / IaC option id
            template_type: Filter by template type (foundation, usecase, reference)

        Returns:
            List of matching templates

        Both filter vocabularies are honoured because both are in use: the modular
        catalog is organised by `tier`/`category`, the reference implementations by
        `pattern_type`/`deployment_patterns`. `GET /api/v1/templates` and the frontend
        client (`getTemplates(patternType, framework, deploymentPattern)`) both send
        the second set; before this they were accepted by FastAPI and silently
        ignored, so a filtered request came back unfiltered.
        """
        templates = list(self._templates.values())

        if tier:
            templates = [t for t in templates if t.metadata.tier == tier]

        if category:
            templates = [t for t in templates if t.metadata.category == category]

        if pattern_type:
            templates = [t for t in templates if t.metadata.pattern_type == pattern_type]

        if template_type:
            templates = [t for t in templates if t.metadata.type == template_type]

        # supports_framework / supports_deployment_pattern read BOTH the flat
        # (frameworks_list / iac_options) and the structured (frameworks[] /
        # deployment_patterns[]) declaration, so a template is not invisible to a
        # filter just because it uses the other generation's spelling.
        if framework:
            templates = [t for t in templates if t.supports_framework(framework)]

        if deployment_pattern:
            templates = [t for t in templates if t.supports_deployment_pattern(deployment_pattern)]

        # Sort: starters first, then alphabetically. None-safe by construction — a
        # tier-less template sorts with the non-starters rather than being claimed as one.
        templates.sort(key=lambda t: (t.metadata.tier != "starter", t.metadata.name))

        return templates

    def get_template(self, template_id: str) -> Optional[Template]:
        """
        Get a specific template by ID

        Args:
            template_id: Template identifier

        Returns:
            Template or None if not found
        """
        return self._templates.get(template_id)

    def search_templates(self, query: str) -> List[Template]:
        """
        Search templates by keyword

        Args:
            query: Search query

        Returns:
            List of matching templates
        """
        query_lower = query.lower()
        results = []

        for template in self._templates.values():
            # Search in name, description, tags, example use cases
            searchable = [
                template.metadata.name.lower(),
                template.metadata.description.lower(),
                *[tag.lower() for tag in template.metadata.tags],
                *[uc.lower() for uc in template.metadata.example_use_cases],
            ]

            if any(query_lower in text for text in searchable):
                results.append(template)

        # Sort by relevance (name matches first)
        results.sort(key=lambda t: (
            query_lower not in t.metadata.name.lower(),
            t.metadata.name
        ))

        return results

    def validate_template(self, template_id: str) -> Dict[str, Any]:
        """
        Validate a template

        Args:
            template_id: Template identifier

        Returns:
            Validation result dict
        """
        template = self.get_template(template_id)
        if not template:
            return {
                "valid": False,
                "errors": [f"Template not found: {template_id}"],
                "warnings": [],
                "unchecked": [],
            }

        validator = TemplateValidator()
        result = validator.validate_template(Path(template.path))

        # `unchecked` is part of the contract, not a debug extra: a requirement that was
        # never evaluated must not be indistinguishable from one that passed.
        return {
            "valid": result.valid,
            "errors": result.errors,
            "warnings": result.warnings,
            "unchecked": result.unchecked,
        }

    def reload(self):
        """Reload all templates from disk"""
        self._templates.clear()
        self._load_templates()

    def get_statistics(self) -> Dict[str, Any]:
        """
        Get catalog statistics

        Returns:
            Statistics dict
        """
        templates = list(self._templates.values())

        # Count by tier. THREE BUCKETS: the 9 reference implementations declare no tier,
        # and they are counted in `tiers_undeclared` rather than under a key of their own
        # in `tiers`. Without the guard, `None` became a dict key that json.dumps renders
        # as the string "null", so the API grew a phantom "null" tier facet; before that,
        # TemplateMetadata.tier defaulted to "module" and they were published under a tier
        # no template declares. measured + undeclared == total_templates.
        tiers = {}
        tiers_undeclared = 0
        for t in templates:
            tier = t.metadata.tier
            if tier:
                tiers[tier] = tiers.get(tier, 0) + 1
            else:
                tiers_undeclared += 1

        # Count by category
        categories = {}
        for t in templates:
            cat = t.metadata.category
            if cat:
                categories[cat] = categories.get(cat, 0) + 1

        # Count by architectural pattern type. A template that declares no
        # pattern_type is simply absent from this breakdown — it is not counted
        # under a guessed pattern, and the counts therefore do not have to sum to
        # total_templates.
        pattern_types = {}
        for t in templates:
            pt = t.metadata.pattern_type
            if pt:
                pattern_types[pt] = pattern_types.get(pt, 0) + 1

        # Collect all frameworks and all deployment patterns from BOTH the flat and
        # the structured declaration. Reading only `frameworks_list` / `iac_options`
        # left the 9 reference implementations, which declare neither, out of these
        # facets entirely.
        frameworks = set()
        deployment_patterns = set()
        iac_options = set()
        for t in templates:
            frameworks.update(t.metadata.frameworks_list)
            frameworks.update(f.id for f in t.metadata.frameworks)
            iac_options.update(t.metadata.iac_options)
            iac_options.update(p.id for p in t.metadata.deployment_patterns)
            deployment_patterns.update(p.id for p in t.metadata.deployment_patterns)
            deployment_patterns.update(t.metadata.iac_options)

        return {
            "total_templates": len(templates),
            "tiers": tiers,
            "tiers_undeclared": tiers_undeclared,
            "categories": categories,
            "pattern_types": pattern_types,
            "frameworks": sorted(list(frameworks)),
            "iac_options": sorted(list(iac_options)),
            "deployment_patterns": sorted(list(deployment_patterns)),
        }
