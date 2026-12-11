"""
Template job extraction and validation helpers.

Reads the onboarding/offboarding lifecycle jobs out of a template's metadata and
reports whether a template drives the Step Functions deployment pipeline at all.

WHY THIS MATTERS: `jobs` is the switch between the two deployment paths.
`PipelineService.start_pipeline` raises if the template declares no onboarding job,
so a template without jobs must take the plain S3 packaging path instead. Only 10 of
the 32 shipped templates declare jobs — `has_pipeline_jobs` is what keeps the other
22 deployable.

IT IS NOT SYMMETRIC ON DESTROY. `start_destroy_pipeline` raises the same way without an
offboarding job, but there is no S3-only destroy path to fall back to: packaging a bundle
to S3 deletes nothing. `destroy_deployment` therefore uses this same gate to REFUSE
rather than to skip the pipeline, because reporting success there would leave real
resources running and unowned. See `_no_destroy_path_refusal` in
`api/routes/deployments.py` for the three outcomes it distinguishes.

The import below is absolute on purpose: `src/` is on `pythonpath`, so this module is
imported as `services.template_job_service` and `..models` would be a relative import
past the top-level package.
"""

from typing import Optional

from models.template import Job, Template


def extract_job(template: Template, job_name: str) -> Optional[Job]:
    """Return the job entry with the given name, or None if not found."""
    for job in template.metadata.jobs:
        if job.name == job_name:
            return job
    return None


def extract_onboarding_job(template: Template) -> Optional[Job]:
    """Return the job entry with name == 'onboarding', or None if not found."""
    return extract_job(template, "onboarding")


def extract_offboarding_job(template: Template) -> Optional[Job]:
    """Return the job entry with name == 'offboarding', or None if not found."""
    return extract_job(template, "offboarding")


def validate_template_jobs(template: Template) -> bool:
    """Validate that a template with jobs has both onboarding and offboarding.

    Returns True if the template has both jobs or has no jobs at all.
    Raises ValueError if only one of onboarding/offboarding is present.
    """
    if not template.metadata.jobs:
        return True

    has_onboarding = extract_onboarding_job(template) is not None
    has_offboarding = extract_offboarding_job(template) is not None

    if has_onboarding and has_offboarding:
        return True

    missing = []
    if not has_onboarding:
        missing.append("onboarding")
    if not has_offboarding:
        missing.append("offboarding")

    raise ValueError(
        f"Template '{template.metadata.id}' has jobs but is missing: {', '.join(missing)}"
    )


def has_pipeline_jobs(template: Template) -> bool:
    """Return True if the template has a non-empty jobs array."""
    return len(template.metadata.jobs) > 0
