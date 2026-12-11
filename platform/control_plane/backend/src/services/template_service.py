"""
Template service for loading and selecting templates
"""

import os
from pathlib import Path
from typing import Dict, List
import logging

logger = logging.getLogger(__name__)


class TemplateService:
    """Service for managing project templates"""

    def __init__(self, templates_dir: str = "templates"):
        """
        Initialize template service

        Args:
            templates_dir: Path to templates directory
        """
        self.templates_dir = Path(templates_dir)
        if not self.templates_dir.is_absolute():
            # Relative to backend/src directory
            self.templates_dir = Path(__file__).parent.parent.parent / templates_dir

    # Framework -> template directory, for the project-download path
    # (POST /api/v1/projects). The request vocabulary is still "langraph"/"strands"
    # (see schemas/project.py), but the directories these used to name,
    # `langraph-agentcore` and `strands-agentcore`, were DELETED in commit ba6fbb2f
    # along with seven other monolithic templates when the catalog was rebuilt into
    # modular templates. The map was never updated, so every call raised
    # `FileNotFoundError: Template not found: langraph-agentcore`.
    #
    # Keep this in sync with the directories under platform/control_plane/templates/.
    # tests/test_iac_filtering.py::test_select_template_resolves_to_a_template_that_exists
    # fails if a target is renamed or removed again.
    FRAMEWORK_TEMPLATES = {
        "langraph": "agent-scaffold-langgraph",
        "strands": "agent-scaffold-strands",
    }

    def select_template(self, framework: str) -> str:
        """
        Select template name based on framework

        Args:
            framework: Framework name ('langraph' or 'strands')

        Returns:
            Template name

        Raises:
            ValueError: If framework is invalid
        """
        template_name = self.FRAMEWORK_TEMPLATES.get(framework)
        if not template_name:
            raise ValueError(f"Invalid framework: {framework}")

        return template_name

    def load_template(self, template_name: str, iac_type: str = "terraform") -> Dict[str, bytes]:
        """
        Load template files from disk, filtering by IaC type

        Args:
            template_name: Name of the template
            iac_type: Infrastructure as Code type ('terraform', 'cdk', or 'cloudformation')

        Returns:
            Dictionary mapping relative paths to file contents (bytes)

        Raises:
            FileNotFoundError: If template not found
            ValueError: If invalid IaC type
        """
        if iac_type not in ["terraform", "cdk", "cloudformation"]:
            raise ValueError(f"Invalid IaC type: {iac_type}")

        template_path = self.templates_dir / template_name

        if not template_path.exists():
            raise FileNotFoundError(f"Template not found: {template_name}")

        logger.info(f"Loading template: {template_name} (IaC: {iac_type}) from {template_path}")

        files = {}
        for file_path in template_path.rglob("*"):
            if file_path.is_file():
                # Get relative path from template root.
                #
                # as_posix(), not str(): str() uses the host separator, so on Windows
                # every key was `iac\terraform\main.tf`, which does not start with
                # "iac/" — the filter below matched nothing and shipped all three
                # IaC variants. The same string becomes the ZIP entry name, and ZIP
                # entry names are forward-slash separated by specification, so a
                # backslash key also produced one flat file named
                # "iac\terraform\main.tf" instead of a directory tree.
                relative_path = file_path.relative_to(template_path)
                relative_str = relative_path.as_posix()

                # Filter IaC files: only include the selected IaC type
                parts = relative_str.split("/")
                if parts[0] == "iac":
                    # Check if this is the selected IaC type directory
                    iac_dir = parts[1] if len(parts) > 1 else None
                    if iac_dir != iac_type:
                        # Skip files from other IaC types
                        continue

                # Read file as bytes
                with open(file_path, "rb") as f:
                    files[relative_str] = f.read()

        logger.info(f"Loaded {len(files)} files from template {template_name} (IaC: {iac_type})")

        return files

    def list_templates(self) -> List[str]:
        """
        List available templates

        Returns:
            List of template names
        """
        if not self.templates_dir.exists():
            return []

        templates = [
            d.name for d in self.templates_dir.iterdir()
            if d.is_dir() and not d.name.startswith(".")
        ]

        return sorted(templates)

    def validate_template(self, template_name: str) -> bool:
        """
        Validate that a template exists and has required files

        Args:
            template_name: Name of the template

        Returns:
            True if valid, False otherwise
        """
        template_path = self.templates_dir / template_name

        if not template_path.exists():
            return False

        # Check for required files/directories
        required_items = [
            "iac",
            "src",
            "requirements.txt",
            "Dockerfile",
            "README.md"
        ]

        for item in required_items:
            if not (template_path / item).exists():
                logger.warning(f"Template {template_name} missing required item: {item}")
                return False

        return True
