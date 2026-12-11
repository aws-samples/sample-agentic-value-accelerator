"""The template directories must resolve on a host checkout, and a bad path must be loud.

A DEFAULT THAT SILENTLY YIELDED AN EMPTY CATALOG. `settings.TEMPLATES_DIR` defaulted to
the relative string "templates" and was resolved against the BACKEND directory, so it
produced `backend/templates` — a directory that has never existed in this repo. The 23
modular templates live at `platform/control_plane/templates`.
`settings.REFERENCE_IMPLEMENTATIONS_DIR` defaulted to "" and `api/routes/templates.py`
reads an empty value as "do not scan", which hid the other 9. So every host checkout
served a catalog of ZERO templates, and only the container was correct, because its
Dockerfile sets TEMPLATES_PATH=/app/templates and
REFERENCE_IMPLEMENTATIONS_DIR=/app/reference_implementations.

Nothing surfaced, because the symptom was silence: `TemplateCatalog._load_templates`
logged a warning for the missing directory and continued, and an empty catalog is
indistinguishable from a catalog that genuinely holds no templates. That is the
measured-zero-versus-unmeasured-zero bug in configuration form, and it is why
`TemplateCatalog` now RAISES `TemplateDirectoryNotFound` instead of returning nothing.

The two halves are tested separately because they fail in opposite directions: the first
would regress to an empty catalog, the second to a loud catalog that refuses to start.
"""

import os
from pathlib import Path

import pytest

from core.config import Settings, settings
from services.template_catalog import TemplateCatalog, TemplateDirectoryNotFound

# tests -> backend -> control_plane -> platform -> repo root
REPO_ROOT = Path(__file__).resolve().parents[4]
MODULAR_DIR = REPO_ROOT / "platform" / "control_plane" / "templates"
REFERENCE_DIR = REPO_ROOT / "applications" / "reference_implementations"

# 32 -> 33 on 2026-10-29: ai-eval-platform arrived from origin/main (commit 8f6a4f5f).
# 33 -> 34 on 2026-11-25: secure-agentcore-app (154a133f).
EXPECTED_TOTAL = 34


# --- the default resolves to the real layout -------------------------------------------


def test_the_default_templates_dir_resolves_to_the_modular_catalog():
    assert Path(settings.TEMPLATES_DIR).resolve() == MODULAR_DIR.resolve(), settings.TEMPLATES_DIR
    assert Path(settings.TEMPLATES_DIR).is_dir()


def test_the_default_reference_implementations_dir_resolves_and_is_not_empty_string():
    """Empty was read as "do not scan" by api/routes/templates.py, which is how 9
    templates went missing without anything logging a path at all."""
    assert settings.REFERENCE_IMPLEMENTATIONS_DIR != ""
    assert Path(settings.REFERENCE_IMPLEMENTATIONS_DIR).resolve() == REFERENCE_DIR.resolve()
    assert Path(settings.REFERENCE_IMPLEMENTATIONS_DIR).is_dir()


def test_a_host_checkout_serves_the_whole_catalog_and_not_zero():
    """The end-to-end statement of the bug. This used to be 0."""
    extra = [settings.REFERENCE_IMPLEMENTATIONS_DIR] if settings.REFERENCE_IMPLEMENTATIONS_DIR else []
    catalog = TemplateCatalog(settings.TEMPLATES_DIR, extra_dirs=extra)
    assert len(catalog.list_templates()) == EXPECTED_TOTAL


def test_the_resolved_default_is_absolute():
    """A relative path would be resolved against the process working directory, which for
    this app is whatever the operator happened to `cd` into."""
    assert os.path.isabs(settings.TEMPLATES_DIR)
    assert os.path.isabs(settings.REFERENCE_IMPLEMENTATIONS_DIR)


def test_templates_path_env_still_wins_because_the_dockerfile_sets_it(monkeypatch, tmp_path):
    """The container's configuration must keep overriding the repo-layout default, or the
    fix for the host breaks the image."""
    container_like = tmp_path / "app" / "templates"
    container_like.mkdir(parents=True)
    monkeypatch.setenv("TEMPLATES_PATH", str(container_like))
    assert Path(Settings().TEMPLATES_DIR) == container_like


def test_an_explicitly_configured_relative_path_is_still_resolved_against_the_backend(monkeypatch):
    """Unchanged behaviour for an operator who sets the value on purpose. Only the
    DEFAULT moved; a deliberate relative path keeps its old meaning."""
    monkeypatch.delenv("TEMPLATES_PATH", raising=False)
    resolved = Path(Settings(TEMPLATES_DIR="some/where").TEMPLATES_DIR)
    backend_dir = Path(__file__).resolve().parents[1]
    assert resolved == (backend_dir / "some" / "where").resolve()


# --- a bad path is loud ----------------------------------------------------------------


def test_a_nonexistent_templates_dir_raises_instead_of_producing_an_empty_catalog(tmp_path):
    missing = tmp_path / "not-a-directory"
    with pytest.raises(TemplateDirectoryNotFound) as exc:
        TemplateCatalog(str(missing))
    assert "not-a-directory" in str(exc.value)


def test_a_nonexistent_extra_dir_raises_too(tmp_path):
    """The reference implementations are half the catalog; losing them silently is the
    same failure as losing all of it."""
    real = tmp_path / "real"
    real.mkdir()
    with pytest.raises(TemplateDirectoryNotFound):
        TemplateCatalog(str(real), extra_dirs=[str(tmp_path / "absent")])


def test_the_error_names_every_missing_directory_not_just_the_first(tmp_path):
    with pytest.raises(TemplateDirectoryNotFound) as exc:
        TemplateCatalog(str(tmp_path / "gone-a"), extra_dirs=[str(tmp_path / "gone-b")])
    message = str(exc.value)
    assert "gone-a" in message and "gone-b" in message


def test_a_file_where_a_directory_belongs_also_raises(tmp_path):
    """`.exists()` was the old test and is true for a regular file, which would then
    iterate to nothing. `is_dir()` is the question actually being asked."""
    not_a_dir = tmp_path / "templates"
    not_a_dir.write_text("not a directory", encoding="utf-8")
    with pytest.raises(TemplateDirectoryNotFound):
        TemplateCatalog(str(not_a_dir))


def test_an_empty_but_real_directory_is_a_measured_zero_and_does_not_raise(tmp_path):
    """The other side of the distinction. A directory that exists and holds no templates
    is a legitimate answer; the point is only that it must not be reachable by
    misconfiguration."""
    empty = tmp_path / "templates"
    empty.mkdir()
    catalog = TemplateCatalog(str(empty))
    assert catalog.list_templates() == []
    assert catalog.get_statistics()["total_templates"] == 0


def test_the_exception_is_a_filenotfounderror_so_existing_handlers_still_catch_it():
    """`src/cli/validate_template.py` already maps FileNotFoundError to exit code 2."""
    assert issubclass(TemplateDirectoryNotFound, FileNotFoundError)
