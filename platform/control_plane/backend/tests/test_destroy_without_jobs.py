"""Destroying a template that has no destroy path.

`POST /deployments/{id}/destroy` used to call `start_destroy_pipeline` unconditionally.
That function raises without an `offboarding` job, and 22 of the 32 shipped templates
declare no jobs at all, so destroying any of them produced the same opaque failure the
CREATE path used to produce before `has_pipeline_jobs` gated it: a generic 500 "Destroy
pipeline failed", raised AFTER the bundle had been repackaged over the top of the
deployment's S3 key, and with the deployment record mutated to FAILED on the way out.

THE FIX IS NOT THE MIRROR OF THE CREATE GATE, and that is the point of this module.
`create_deployment` answers "no jobs" by skipping the pipeline, because a jobless
template's deployment genuinely IS the S3 bundle delivery. Destroy has no such
fallback - packaging a bundle to S3 deletes nothing - so skipping would return 200
while deleting nothing and leaving real AWS resources running and unowned. A silent
non-deletion is worse than a loud failure. So the path still fails; it fails
*informatively*, before touching anything, and it distinguishes three outcomes:

  PROVISIONED        the record says resources exist      -> "Cannot destroy"
  NEVER_PROVISIONED  the record says none ever did        -> "Nothing to destroy"
  UNKNOWN            the record cannot say which          -> "Cannot determine"

UNKNOWN is deliberately not folded into NEVER_PROVISIONED. An unmeasured input is
excluded, not resolved to the benign reading, and the benign reading here is the one
that orphans a live resource.

Nothing in this module touches AWS. Every service the destroy path reaches is a
MagicMock, and several tests exist purely to assert that those mocks were never called.
"""

import logging
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

import api.routes.deployments as deployments
from models.deployment import (
    POST_PROVISION_STATUSES,
    PRE_PROVISION_STATUSES,
    Deployment,
    DeploymentStatus,
    ProvisioningEvidence,
    StatusHistoryEntry,
    classify_provisioning_evidence,
)
from models.template import DeploymentPattern, Job, Template, TemplateMetadata

# A server-minted deployment id has this shape; the route interpolates it into the 409.
DEPLOYMENT_ID = "11111111-2222-3333-4444-555555555555"

# Never a real account id in a test. 123456789012 is the documentation placeholder.
FAKE_ACCOUNT = "123456789012"
FAKE_ARN = f"arn:aws:states:us-east-1:{FAKE_ACCOUNT}:execution:ava-deploy:zq7-granite-ferret"


def _history(*statuses: str) -> list:
    return [StatusHistoryEntry(status=s, timestamp="2026-10-23T00:00:00") for s in statuses]


def _deployment(**overrides) -> Deployment:
    """A destroyable (FAILED) record. FAILED and DEPLOYED are the only statuses that get
    past the route's first gate, and DEPLOYED is PROVISIONED by definition, so FAILED is
    the status under which all three outcomes are reachable."""
    fields = dict(
        deployment_id=DEPLOYMENT_ID,
        deployment_name="my-deployment",
        template_id="agent-scaffold-strands",
        iac_type="terraform",
        status=DeploymentStatus.FAILED,
    )
    fields.update(overrides)
    return Deployment(**fields)


def _template(template_id: str = "agent-scaffold-strands", jobs=None) -> Template:
    return Template(
        metadata=TemplateMetadata(
            id=template_id,
            name="Strands Agent Scaffold",
            description="a description long enough for the schema",
            jobs=jobs or [],
            deployment_patterns=[DeploymentPattern(id="terraform", path="iac/terraform")],
        ),
        path="/tmp/does-not-matter",
    )


_WITH_JOBS = [
    Job(name="onboarding", incoming_event="a_request", outgoing_event="a_success"),
    Job(name="offboarding", incoming_event="b_request", outgoing_event="b_success"),
]


# Records whose provisioning verdict is a known fact, one per outcome plus the variants
# that reach each verdict by a different route.
RECORDS = {
    # 1. Nothing was ever provisioned. This is the exact shape the original bug left
    #    behind: create_deployment packaged and delivered, start_pipeline then raised
    #    "no onboarding job", and _fail_deployment flipped the record to FAILED without
    #    setting failed_stage.
    "never_provisioned": (
        ProvisioningEvidence.NEVER_PROVISIONED,
        _deployment(status_history=_history("packaged", "delivered", "failed")),
    ),
    # 2a-2d. Four independent kinds of positive evidence.
    "provisioned_by_status": (
        ProvisioningEvidence.PROVISIONED,
        _deployment(status=DeploymentStatus.DEPLOYED, status_history=_history("deployed")),
    ),
    "provisioned_by_history": (
        ProvisioningEvidence.PROVISIONED,
        _deployment(status_history=_history("packaged", "deploying", "failed")),
    ),
    "provisioned_by_execution": (
        ProvisioningEvidence.PROVISIONED,
        _deployment(execution_arn=FAKE_ARN, status_history=_history("delivered", "failed")),
    ),
    "provisioned_by_build": (
        ProvisioningEvidence.PROVISIONED,
        _deployment(build_id="ava-deploy:abc-123", status_history=_history("delivered", "failed")),
    ),
    "provisioned_by_outputs": (
        ProvisioningEvidence.PROVISIONED,
        _deployment(outputs={"runtime_id": "r-1"}, status_history=_history("delivered", "failed")),
    ),
    # 3a-3c. Three independent ways the record cannot say.
    "unknown_no_history": (
        ProvisioningEvidence.UNKNOWN,
        _deployment(status_history=[]),
    ),
    "unknown_unrecognised_status": (
        ProvisioningEvidence.UNKNOWN,
        _deployment(status_history=_history("delivered", "reticulating_splines")),
    ),
    "unknown_failed_stage": (
        ProvisioningEvidence.UNKNOWN,
        _deployment(failed_stage="MonitorBuild", status_history=_history("delivered", "failed")),
    ),
}


# --- the classification itself ----------------------------------------------------------


@pytest.mark.parametrize("key", list(RECORDS))
def test_each_record_shape_classifies_to_its_known_verdict(key):
    expected, deployment = RECORDS[key]
    verdict, reason = classify_provisioning_evidence(deployment)
    assert verdict is expected
    assert reason, "a verdict with no stated evidence is not auditable"


def test_the_three_buckets_partition_every_status():
    """measured + unmeasured == total, enforced structurally.

    FAILED is in neither set on purpose: it says nothing about how far the deployment
    got, so it is resolved from the status history instead. Any status added to the enum
    without being classified fails here rather than silently landing in the "nothing was
    provisioned" bucket, which is the bucket that orphans resources.
    """
    classified = PRE_PROVISION_STATUSES | POST_PROVISION_STATUSES | {DeploymentStatus.FAILED}
    assert not PRE_PROVISION_STATUSES & POST_PROVISION_STATUSES
    assert DeploymentStatus.FAILED not in PRE_PROVISION_STATUSES | POST_PROVISION_STATUSES
    unclassified = set(DeploymentStatus) - classified
    assert not unclassified, f"unclassified DeploymentStatus members: {sorted(s.value for s in unclassified)}"


def test_a_measured_absence_of_outputs_is_not_evidence_of_provisioning():
    """An empty outputs dict is a measured "no outputs", not a missing read. It must not
    be upgraded to positive evidence, and must not be the thing that decides the
    verdict either way."""
    deployment = _deployment(outputs={}, status_history=_history("delivered", "failed"))
    assert classify_provisioning_evidence(deployment)[0] is ProvisioningEvidence.NEVER_PROVISIONED


def test_classification_reads_no_free_text_field_into_its_reason():
    """`deployment_name`, `error_message` and `failed_stage` are caller- or
    pipeline-supplied and reach a 409 body and a log line. A CR/LF in one forges a log
    record, so the reason is composed only from enum values and counts."""
    token = "Zq7GraniteFerret"
    deployment = _deployment(
        deployment_name=f"name-{token}",
        error_message=f"error-{token}",
        failed_stage=f"stage-{token}",
        status_history=_history("delivered", "failed"),
    )
    _, reason = classify_provisioning_evidence(deployment)
    assert token not in reason


# --- the route: three distinguishable 409s ----------------------------------------------


def _call_destroy(deployment, template):
    """Drive the route with every outbound service replaced by a mock, and hand back the
    mocks so a test can assert they were never used."""
    svc = MagicMock()
    svc.get_deployment.return_value = deployment
    catalog = MagicMock()
    catalog.get_template.return_value = template
    s3_svc = MagicMock()
    pipeline_svc = MagicMock()

    with patch.object(deployments, "get_deploy_svc", return_value=svc), \
            patch.object(deployments, "get_catalog", return_value=catalog), \
            patch.object(deployments, "get_s3_svc", return_value=s3_svc), \
            patch.object(deployments, "get_pipeline_svc", return_value=pipeline_svc):
        try:
            result = deployments.destroy_deployment(deployment.deployment_id)
        except HTTPException as exc:
            return exc, svc, s3_svc, pipeline_svc
    return result, svc, s3_svc, pipeline_svc


@pytest.mark.parametrize("key", list(RECORDS))
def test_a_jobless_template_is_refused_with_409_not_a_generic_500(key):
    _, deployment = RECORDS[key]
    exc, _svc, _s3, _pipe = _call_destroy(deployment, _template())
    assert isinstance(exc, HTTPException)
    assert exc.status_code == 409, "a 500 reads as 'the server broke', not 'this cannot be done'"


@pytest.mark.parametrize("key", list(RECORDS))
def test_the_409_names_why_and_names_the_deployment_and_the_template(key):
    _, deployment = RECORDS[key]
    exc, *_ = _call_destroy(deployment, _template())
    detail = exc.detail
    assert "declares no pipeline jobs" in detail
    assert "no S3-only destroy path" in detail
    assert DEPLOYMENT_ID in detail
    assert "agent-scaffold-strands" in detail


@pytest.mark.parametrize("key", list(RECORDS))
def test_the_log_line_and_the_response_report_the_same_verdict(key, caplog):
    """One call, one classification. The log says which bucket the record fell into and
    the body says what to do about it; computed separately they could come to disagree
    about the same record, and the log is what an operator diffs against."""
    expected, deployment = RECORDS[key]
    with caplog.at_level(logging.WARNING, logger=deployments.logger.name):
        exc, *_ = _call_destroy(deployment, _template())

    assert f"provisioning evidence: {expected.value}" in caplog.text
    assert DEPLOYMENT_ID in caplog.text
    assert isinstance(exc, HTTPException)


def test_the_three_outcomes_are_three_different_messages():
    """The whole point of the change: an operator must be able to tell "remove these
    resources yourself" from "there was never anything here" from "find out first"."""
    openings = {}
    for key, (verdict, deployment) in RECORDS.items():
        exc, *_ = _call_destroy(deployment, _template())
        openings.setdefault(verdict, set()).add(exc.detail.split(":")[0])

    assert openings[ProvisioningEvidence.PROVISIONED] == {f"Cannot destroy deployment {DEPLOYMENT_ID}"}
    assert openings[ProvisioningEvidence.NEVER_PROVISIONED] == {
        f"Nothing to destroy for deployment {DEPLOYMENT_ID}"
    }
    assert openings[ProvisioningEvidence.UNKNOWN] == {
        f"Cannot determine what deployment {DEPLOYMENT_ID} provisioned, so refusing to destroy it"
    }
    assert len(openings) == 3


def test_the_provisioned_message_says_the_resources_must_be_removed_another_way():
    _, deployment = RECORDS["provisioned_by_status"]
    exc, *_ = _call_destroy(deployment, _template())
    assert "would leave those resources running and unowned" in exc.detail
    assert "terraform destroy / cdk destroy" in exc.detail
    assert "offboarding job" in exc.detail, "the message must name the fix, not just the symptom"


def test_the_never_provisioned_message_does_not_claim_a_teardown_happened():
    _, deployment = RECORDS["never_provisioned"]
    exc, *_ = _call_destroy(deployment, _template())
    assert "no infrastructure was ever provisioned" in exc.detail
    assert "left in its current status rather than reported as destroyed" in exc.detail


def test_the_unknown_message_refuses_rather_than_assuming_the_benign_reading():
    for key in ("unknown_no_history", "unknown_unrecognised_status", "unknown_failed_stage"):
        _, deployment = RECORDS[key]
        exc, *_ = _call_destroy(deployment, _template())
        assert "cannot say whether any infrastructure was provisioned" in exc.detail
        assert "unknown is not nothing" in exc.detail
        assert "Nothing to destroy" not in exc.detail


# --- the refusal must happen BEFORE anything destructive --------------------------------


@pytest.mark.parametrize("key", list(RECORDS))
def test_the_refusal_takes_no_destructive_action(key):
    """Detected before any teardown step, so the call fails cleanly rather than
    part-way. The repackage is the first mutation in this branch: it overwrites the
    deployment's own bundle at its recorded S3 key."""
    _, deployment = RECORDS[key]
    _exc, svc, s3_svc, pipeline_svc = _call_destroy(deployment, _template())

    s3_svc.deliver_template.assert_not_called()
    pipeline_svc.start_destroy_pipeline.assert_not_called()
    pipeline_svc.sfn_client.start_execution.assert_not_called()


@pytest.mark.parametrize("key", list(RECORDS))
def test_the_refusal_does_not_mutate_the_deployment_record(key):
    """The old path ran this through `_fail_deployment`, which marked the deployment
    FAILED. A request that did nothing must not rewrite the record - and for a DEPLOYED
    deployment that transition is not even legal (DEPLOYED -> DESTROYING only), so the
    update raised and was swallowed, logging a spurious error."""
    _, deployment = RECORDS[key]
    status_before = deployment.status
    history_before = len(deployment.status_history)
    _exc, svc, _s3, _pipe = _call_destroy(deployment, _template())

    svc.update_status.assert_not_called()
    svc.table.put_item.assert_not_called()
    assert deployment.status == status_before
    assert len(deployment.status_history) == history_before


# --- no identifier leaks into the 409 ---------------------------------------------------


@pytest.mark.parametrize("key", list(RECORDS))
def test_no_arn_or_account_id_reaches_the_409_body(key):
    """Every field the record carries that could hold one is stuffed with a placeholder
    ARN and account id. The message interpolates only `deployment_id` (a server-minted
    uuid) and `template.metadata.id` (alphanumeric plus hyphens, enforced by
    TemplateMetadata.validate_id), so it needs no mask call - this test is what keeps
    that true if someone adds `deployment_name` to the text later."""
    _, template_record = RECORDS[key]
    deployment = template_record.model_copy(update={
        "deployment_name": f"deploy-{FAKE_ARN}",
        "s3_bucket": f"ava-bundles-{FAKE_ACCOUNT}",
        "error_message": f"User: {FAKE_ARN} is not authorized to perform: states:StopExecution",
        "target_account_id": FAKE_ACCOUNT,
        "target_role_arn": f"arn:aws:iam::{FAKE_ACCOUNT}:role/ava-cross-account",
    })
    exc, *_ = _call_destroy(deployment, _template())

    assert "arn:aws" not in exc.detail
    assert FAKE_ACCOUNT not in exc.detail
    assert "not authorized" not in exc.detail


# --- the 10 templates that DO declare jobs are unaffected -------------------------------


def test_a_template_with_jobs_still_reaches_the_destroy_pipeline():
    """The regression guard. The gate must not cost the 10 shipped templates that have an
    offboarding job their working destroy."""
    deployment = _deployment(status=DeploymentStatus.DEPLOYED, status_history=_history("deployed"))
    destroying = _deployment(
        status=DeploymentStatus.DESTROYING,
        status_history=_history("deployed", "destroying"),
    )

    svc = MagicMock()
    svc.get_deployment.return_value = deployment
    svc.update_status.return_value = destroying
    catalog = MagicMock()
    catalog.get_template.return_value = _template(jobs=_WITH_JOBS)
    s3_svc = MagicMock()
    s3_svc.deliver_template.return_value = "bundles/key.zip"
    pipeline_svc = MagicMock()
    pipeline_svc.start_destroy_pipeline.return_value = FAKE_ARN

    with patch.object(deployments, "get_deploy_svc", return_value=svc), \
            patch.object(deployments, "get_catalog", return_value=catalog), \
            patch.object(deployments, "get_s3_svc", return_value=s3_svc), \
            patch.object(deployments, "get_pipeline_svc", return_value=pipeline_svc):
        response = deployments.destroy_deployment(DEPLOYMENT_ID)

    pipeline_svc.start_destroy_pipeline.assert_called_once()
    assert response.status == DeploymentStatus.DESTROYING.value


def test_the_wrong_status_gate_still_fires_before_the_jobs_gate():
    """A DELIVERED deployment of a jobless template must still be refused on its status,
    with the status message - not reclassified as a destroy-path problem."""
    deployment = _deployment(
        status=DeploymentStatus.DELIVERED,
        status_history=_history("packaged", "delivered"),
    )
    exc, _svc, _s3, _pipe = _call_destroy(deployment, _template())
    assert exc.status_code == 409
    assert "Only DEPLOYED or FAILED deployments can be destroyed" in exc.detail
    assert "declares no pipeline jobs" not in exc.detail


# --- the shipped catalog, so the counts in the comments stay true -----------------------


def test_the_shipped_catalog_still_splits_the_way_the_gate_assumes():
    """22 of 32 declare no jobs. Asserted against the real catalog rather than quoted,
    because the comments on both gates cite the split and a stale count is how the
    previous docstring came to claim 11 and 21."""
    from pathlib import Path

    from services.template_job_service import has_pipeline_jobs
    from services.template_catalog import TemplateCatalog

    # tests -> backend -> control_plane -> platform -> repo root
    root = Path(__file__).resolve().parents[4]
    catalog = TemplateCatalog(
        templates_dir=str(root / "platform" / "control_plane" / "templates"),
        extra_dirs=[str(root / "applications" / "reference_implementations")],
    )
    templates = catalog.list_templates()
    with_jobs = [t for t in templates if has_pipeline_jobs(t)]

    # 2026-10-29: ai-eval-platform (origin/main) ships pipeline jobs, so with_jobs went
    # 10 -> 11 and the catalog 32 -> 33. The remainder is unchanged at 22 BY COINCIDENCE -
    # both sides moved by one - so all three numbers are asserted rather than derived, and
    # a future template that adds no jobs will still redden the middle assertion.
    # 33 -> 34 on 2026-11-25: secure-agentcore-app (154a133f).
    assert len(templates) == 34
    # 11 -> 12 on 2026-11-25: secure-agentcore-app ships pipeline jobs too, so BOTH
    # sides moved by one again and the remainder is unchanged at 22 - the second time
    # that coincidence has held, which is why all three are asserted rather than
    # derived from each other.
    assert len(with_jobs) == 12
    assert len(templates) - len(with_jobs) == 22
