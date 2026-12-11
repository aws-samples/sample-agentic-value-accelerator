"""Deployment-contract tests for the sales-recommend UI image.

These tests prevent the deployment path from regressing to a mutable ``:latest``
reference or a best-effort ECS restart that can silently retain an old image.
"""

from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[4]
APP_ROOT = REPO_ROOT / "applications" / "reference_implementations" / "sales-recommend"
# encoding="utf-8" is REQUIRED, not tidiness: read_text() defaults to the platform
# encoding, which is cp1252 on this host, and deploy.sh carries a byte (0x90 at offset
# 2700) that cp1252 has no mapping for. Without it this module raises UnicodeDecodeError
# at IMPORT time, so the whole file ERRORS during collection and its assertions never
# run - a test that cannot be collected is indistinguishable from one that passes if you
# only read the failure count.
DEPLOY = (APP_ROOT / "deploy.sh").read_text(encoding="utf-8")
DESTROY = (APP_ROOT / "destroy.sh").read_text(encoding="utf-8")
DOCKERFILE = (APP_ROOT / "ui" / "Dockerfile").read_text(encoding="utf-8")
TF_MAIN = (APP_ROOT / "infrastructure" / "main.tf").read_text(encoding="utf-8")
TF_VARIABLES = (APP_ROOT / "infrastructure" / "variables.tf").read_text(encoding="utf-8")
ECR_TF = (APP_ROOT / "infrastructure" / "modules" / "ecr" / "main.tf").read_text(encoding="utf-8")
PACKAGE_JSON = (APP_ROOT / "ui" / "package.json").read_text(encoding="utf-8")


def test_runtime_image_has_required_security_package_floors() -> None:
    assert "'openssl>=3.5.9-r1'" in DOCKERFILE
    assert "'zlib>=1.4-r0'" in DOCKERFILE
    assert "FROM patched-base AS runner" in DOCKERFILE


def test_nextjs_is_pinned_to_patched_release() -> None:
    assert '"next": "16.4.2"' in PACKAGE_JSON


def test_deploy_rebuilds_and_validates_before_push() -> None:
    build = DEPLOY.index("docker build --pull --no-cache")
    verify = DEPLOY.index("Verifying UI runtime security package versions")
    push = DEPLOY.index('docker push "${UI_REPO}:${UI_IMAGE_TAG}"')
    assert build < verify < push
    assert 'apk list --installed openssl' in DEPLOY
    assert 'apk list --installed zlib' in DEPLOY
    assert '[ -n "$openssl_version" ]' in DEPLOY
    assert '[ -n "$zlib_version" ]' in DEPLOY
    assert 'apk version -t "$openssl_version" "3.5.9-r1"' in DEPLOY
    assert 'apk version -t "$zlib_version" "1.4-r0"' in DEPLOY


def test_ecs_task_definition_uses_resolved_immutable_digest() -> None:
    assert 'UI_IMAGE_URI="${UI_REPO}@${UI_IMAGE_DIGEST}"' in DEPLOY
    assert '-var="ui_image_uri=${UI_IMAGE_URI}"' in DEPLOY
    assert 'ui_image_uri            = var.ui_image_uri != "" ? var.ui_image_uri' in TF_MAIN
    assert "repository@sha256:digest" in TF_VARIABLES
    assert 'can(regex("^[^@]+@sha256:[0-9a-f]{64}$", var.ui_image_uri))' in TF_VARIABLES


def test_deploy_fails_if_running_task_digest_does_not_match() -> None:
    verify_start = DEPLOY.index("# ── Step 6: Verify ECS")
    verify_end = DEPLOY.index("# ── Done", verify_start)
    verify_block = DEPLOY[verify_start:verify_end]
    assert "aws ecs wait services-stable" in verify_block
    assert "RUNNING_IMAGE_DIGEST" in verify_block
    assert 'if [ "$RUNNING_IMAGE_DIGEST" != "$UI_IMAGE_DIGEST" ]' in verify_block
    assert "|| true" not in verify_block


def test_deployment_outputs_include_source_and_image_provenance() -> None:
    assert '"ui_dockerfile_sha256": "${UI_DOCKERFILE_SHA256}"' in DEPLOY
    assert '"ui_image_tag": "${UI_IMAGE_TAG}"' in DEPLOY
    assert '"ui_image_digest": "${UI_IMAGE_DIGEST}"' in DEPLOY
    assert '"ui_image_uri": "${UI_IMAGE_URI}"' in DEPLOY


def test_ecr_expires_superseded_untagged_images() -> None:
    assert 'tagStatus   = "untagged"' in ECR_TF
    assert 'countType   = "sinceImagePushed"' in ECR_TF
    assert 'countNumber = 1' in ECR_TF
    assert 'description  = "Keep only the last 5 images"' in ECR_TF


def test_destroy_verifies_and_sweeps_dangling_deployment_resources() -> None:
    assert "${PREFIX}-prod-cluster" not in DESTROY
    assert 'describe-target-groups' in DESTROY
    assert 'delete-target-group' in DESTROY
    assert 'delete-repository' in DESTROY
    assert 'delete-table' in DESTROY
    assert 'Name=tag:Project,Values=${PREFIX}' in DESTROY
    assert 'status": "destroy_incomplete"' in DESTROY
    assert 'if ! SURV="$(list_survivors)"' in DESTROY
    assert DESTROY.count("--output text || return 1") == 8
    assert "list_survivors || true" not in DESTROY
