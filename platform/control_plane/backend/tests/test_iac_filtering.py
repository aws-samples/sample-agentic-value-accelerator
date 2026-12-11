"""
Integration tests for IaC type filtering in template generation.

Tests that TemplateService correctly filters template files by IaC type — the code
path behind `POST /api/v1/projects` (api/routes/projects.py: select_template ->
load_template -> substitute -> zip -> S3).

WHY THIS FILE WAS REWRITTEN. Every test here used to call
`load_template("langraph-agentcore", ...)` and assert that the shipped template
directory held `iac/terraform`, `iac/cdk` AND `iac/cloudformation` plus
`requirements.txt`, `Dockerfile` and `README.md`. `langraph-agentcore` and
`strands-agentcore` were deleted in commit ba6fbb2f, together with six other
monolithic templates, when the catalog was rebuilt into 23 modular templates — and
no surviving template carries all three IaC variants (only `agent-runtime-agentcore`
has even two). Those assertions describe a catalog that no longer ships, so they
could not be repaired by pointing them at a different template id.

What they were really exercising — `load_template`'s `iac/<type>` filter — is still
live, so it is tested here against a fixture the test builds itself. That is a
stronger test of the same function: it pins the filtering rule instead of pinning
one template's directory listing.

The one assertion about the shipped catalog that IS still meaningful is kept, as
`test_select_template_resolves_to_a_template_that_exists`: the deleted directories
stayed in `TemplateService.FRAMEWORK_TEMPLATES` for five months, so every
`POST /api/v1/projects` raised `FileNotFoundError: Template not found:
langraph-agentcore`. Nothing noticed, because the only test that would have
noticed was asserting the same dead names.
"""

import sys
from pathlib import Path

import pytest

# Add src to path for imports
sys.path.insert(0, str(Path(__file__).parent.parent / "src"))

from services.template_service import TemplateService


IAC_TYPES = ["terraform", "cdk", "cloudformation"]


@pytest.fixture
def templates_dir(tmp_path: Path) -> Path:
    """A templates directory holding one template with all three IaC variants.

    Mirrors the layout `load_template` filters on: an `iac/<type>/` subtree per
    variant plus common files at the template root.
    """
    template = tmp_path / "multi-iac-template"

    tf = template / "iac" / "terraform"
    tf.mkdir(parents=True)
    (tf / "main.tf").write_text('resource "null_resource" "x" {}\n', encoding="utf-8")
    (tf / "variables.tf").write_text('variable "project_name" {}\n', encoding="utf-8")
    (tf / "outputs.tf").write_text('output "name" { value = "${PROJECT_NAME}" }\n', encoding="utf-8")

    cdk = template / "iac" / "cdk"
    (cdk / "bin").mkdir(parents=True)
    (cdk / "lib").mkdir(parents=True)
    (cdk / "package.json").write_text('{"name": "${PROJECT_NAME}"}\n', encoding="utf-8")
    (cdk / "tsconfig.json").write_text("{}\n", encoding="utf-8")
    (cdk / "cdk.json").write_text('{"app": "npx ts-node bin/app.ts"}\n', encoding="utf-8")
    (cdk / "bin" / "app.ts").write_text("// ${PROJECT_NAME}\n", encoding="utf-8")
    (cdk / "lib" / "stack.ts").write_text("// stack\n", encoding="utf-8")

    cfn = template / "iac" / "cloudformation"
    cfn.mkdir(parents=True)
    (cfn / "template.yaml").write_text(
        "AWSTemplateFormatVersion: '2010-09-09'\nResources: {}\n", encoding="utf-8"
    )
    (cfn / "README.md").write_text("# CloudFormation\n", encoding="utf-8")

    (template / "src").mkdir()
    (template / "src" / "agent.py").write_text("# ${PROJECT_NAME}\n", encoding="utf-8")
    (template / "requirements.txt").write_text("fastapi\n", encoding="utf-8")
    (template / "Dockerfile").write_text("FROM python:3.11\n", encoding="utf-8")
    (template / "README.md").write_text("# ${PROJECT_NAME}\n", encoding="utf-8")

    return tmp_path


@pytest.fixture
def service(templates_dir: Path) -> TemplateService:
    return TemplateService(str(templates_dir))


@pytest.mark.parametrize("iac_type", IAC_TYPES)
def test_only_the_selected_iac_subtree_is_included(service: TemplateService, iac_type: str):
    """Exactly one `iac/<type>/` subtree survives the filter: the selected one."""
    files = service.load_template("multi-iac-template", iac_type=iac_type)

    for candidate in IAC_TYPES:
        included = [f for f in files if f.startswith(f"iac/{candidate}/")]
        if candidate == iac_type:
            assert included, f"no {candidate} files survived with iac_type={iac_type}"
        else:
            assert not included, (
                f"{len(included)} {candidate} files leaked through with iac_type={iac_type}: "
                f"{included}"
            )


@pytest.mark.parametrize("iac_type", IAC_TYPES)
def test_common_files_are_always_included(service: TemplateService, iac_type: str):
    """Files outside `iac/` are never filtered out, whatever the IaC selection."""
    files = set(service.load_template("multi-iac-template", iac_type=iac_type))

    for expected in ("requirements.txt", "Dockerfile", "README.md", "src/agent.py"):
        assert expected in files, f"{expected} missing with iac_type={iac_type}"


def test_terraform_selection_keeps_every_terraform_file(service: TemplateService):
    files = set(service.load_template("multi-iac-template", iac_type="terraform"))
    tf_files = {Path(f).name for f in files if f.startswith("iac/terraform/")}

    assert tf_files == {"main.tf", "variables.tf", "outputs.tf"}


def test_cdk_selection_keeps_nested_cdk_files(service: TemplateService):
    """The filter is prefix-based, so it must keep `iac/cdk/bin/app.ts`, not just
    the files directly under `iac/cdk/`."""
    files = set(service.load_template("multi-iac-template", iac_type="cdk"))
    cdk_files = {f[len("iac/cdk/"):] for f in files if f.startswith("iac/cdk/")}

    assert cdk_files == {
        "package.json", "tsconfig.json", "cdk.json", "bin/app.ts", "lib/stack.ts",
    }


def test_cloudformation_selection_keeps_the_template_body(service: TemplateService):
    files = service.load_template("multi-iac-template", iac_type="cloudformation")
    names = {Path(f).name for f in files if f.startswith("iac/cloudformation/")}

    assert "template.yaml" in names


def test_file_contents_are_returned_verbatim(service: TemplateService):
    """`load_template` reads bytes and does NOT substitute — substitution is a
    separate stage in the project pipeline, so placeholders must survive."""
    files = service.load_template("multi-iac-template", iac_type="terraform")
    by_name = dict(files)

    assert b"${PROJECT_NAME}" in by_name["iac/terraform/outputs.tf"]


def test_invalid_iac_type_raises_value_error(service: TemplateService):
    with pytest.raises(ValueError, match="Invalid IaC type"):
        service.load_template("multi-iac-template", iac_type="invalid")


def test_missing_template_raises_file_not_found(service: TemplateService):
    with pytest.raises(FileNotFoundError, match="Template not found"):
        service.load_template("no-such-template", iac_type="terraform")


@pytest.mark.parametrize("framework", sorted(TemplateService.FRAMEWORK_TEMPLATES))
def test_select_template_resolves_to_a_template_that_exists(framework: str):
    """Every framework the project API accepts must map to a directory that ships.

    This is the regression that went unnoticed for five months: the map still named
    `langraph-agentcore` / `strands-agentcore` after both were deleted, so
    `POST /api/v1/projects` raised FileNotFoundError for every request.
    """
    service = TemplateService(
        str(Path(__file__).parent.parent.parent / "templates")
    )
    template_name = service.select_template(framework)
    template_path = service.templates_dir / template_name

    assert template_path.is_dir(), (
        f"framework '{framework}' maps to '{template_name}', which is not a directory "
        f"under {service.templates_dir}"
    )
    # And it must be loadable, not merely present.
    assert service.load_template(template_name, iac_type="terraform")


def test_select_template_rejects_an_unknown_framework():
    service = TemplateService("templates")

    with pytest.raises(ValueError, match="Invalid framework"):
        service.select_template("not-a-framework")
