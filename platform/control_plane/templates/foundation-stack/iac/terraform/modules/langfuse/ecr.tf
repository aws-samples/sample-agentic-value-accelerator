variable "langfuse_version" {
  description = "Langfuse image version to pull and push"
  type        = string
  default     = "4.79.0"
}

# Langfuse v4 requires ClickHouse 25.12 at minimum (26.4 recommended) for
# lightweight updates, the JSON type, and full-text search. Do not drop below
# 25.12 while langfuse_version is on v4.
variable "clickhouse_version" {
  description = "ClickHouse image version to pull and push"
  type        = string
  default     = "26.4.5.143"
}

variable "patch_os_packages" {
  description = <<-EOT
    Rebuild each upstream image with a thin layer that applies the OS security
    updates it ships without. The Langfuse and ClickHouse images only pin the
    application; their base layers (Alpine / Ubuntu) go stale between releases,
    which is what container vulnerability scanners flag. Leave this on unless
    you need a byte-identical copy of the upstream image.
  EOT
  type        = bool
  default     = true
}

variable "force_image_rebuild" {
  description = <<-EOT
    Re-pull, re-patch and re-push even when the tag already exists in ECR.
    Needed to pick up newly published OS advisories, since the image tag itself
    never changes when only the base layers are patched. Deployments created
    before patch_os_packages existed also need one run with this set to true.
  EOT
  type        = bool
  default     = false
}

locals {
  ecr_base = "${data.aws_caller_identity.current.account_id}.dkr.ecr.${data.aws_region.current.region}.amazonaws.com"

  # hold_packages: anything apt must NOT upgrade. The ClickHouse image enables
  # the upstream ClickHouse apt repo, so a bare `apt-get upgrade` silently
  # carries the server to the newest release instead of clickhouse_version.
  ecr_repos = {
    langfuse        = { source = "langfuse/langfuse", tag = var.langfuse_version }
    langfuse-worker = { source = "langfuse/langfuse-worker", tag = var.langfuse_version }
    clickhouse = {
      source        = "clickhouse/clickhouse-server"
      tag           = var.clickhouse_version
      hold_packages = "clickhouse-client clickhouse-common-static clickhouse-common-static-dbg clickhouse-keeper clickhouse-server"
    }
  }
}

resource "aws_ecr_repository" "images" {
  for_each = local.ecr_repos

  name                 = "${var.name}-${each.key}"
  image_tag_mutability = "MUTABLE"
  force_delete         = true

  image_scanning_configuration {
    scan_on_push = true
  }

  tags = {
    Name = "${local.tag_name} ${each.key}"
  }
}

resource "null_resource" "push_images" {
  for_each = local.ecr_repos

  triggers = {
    repo_url = aws_ecr_repository.images[each.key].repository_url
    tag      = each.value.tag
    patched  = var.patch_os_packages
    rebuild  = var.force_image_rebuild
  }

  provisioner "local-exec" {
    command = <<-EOT
      set -e
      aws ecr get-login-password --region ${data.aws_region.current.region} | \
        docker login --username AWS --password-stdin ${local.ecr_base}

      TARGET_REPO="${aws_ecr_repository.images[each.key].repository_url}"
      SOURCE_IMAGE="${each.value.source}:${each.value.tag}"
      if [ "${var.force_image_rebuild}" = "true" ]; then
        echo "force_image_rebuild is set — rebuilding $TARGET_REPO:${each.value.tag}"
      elif aws ecr describe-images --repository-name "${var.name}-${each.key}" --image-ids imageTag="${each.value.tag}" --region ${data.aws_region.current.region} >/dev/null 2>&1; then
        echo "Image already exists in ECR: $TARGET_REPO:${each.value.tag} — skipping pull"
        exit 0
      fi

      # Optional Docker Hub auth (doubles rate limit from 100 to 200 pulls/6hrs)
      # Reads from Secrets Manager secret "dockerhub-credentials" if it exists
      # Secret format: {"username":"...","token":"..."}
      DOCKERHUB_SECRET=$(aws secretsmanager get-secret-value --secret-id dockerhub-credentials --region ${data.aws_region.current.region} --query SecretString --output text 2>/dev/null || true)
      if [ -n "$DOCKERHUB_SECRET" ]; then
        DH_USER=$(echo "$DOCKERHUB_SECRET" | python3 -c "import sys,json; print(json.load(sys.stdin).get('username',''))" 2>/dev/null)
        DH_TOKEN=$(echo "$DOCKERHUB_SECRET" | python3 -c "import sys,json; print(json.load(sys.stdin).get('token',''))" 2>/dev/null)
        if [ -n "$DH_USER" ] && [ -n "$DH_TOKEN" ]; then
          echo "$DH_TOKEN" | docker login --username "$DH_USER" --password-stdin 2>/dev/null && echo "Docker Hub: authenticated" || echo "Docker Hub: auth failed, continuing unauthenticated"
        fi
      fi

      PULLED=false
      for i in 1 2 3 4 5; do
        if docker pull --platform linux/amd64 $SOURCE_IMAGE; then
          PULLED=true
          break
        fi
        echo "Pull attempt $i failed, waiting 60s before retry..."
        sleep 60
      done
      if [ "$PULLED" = "false" ]; then
        echo "ERROR: Failed to pull image after 5 attempts"
        exit 1
      fi

      if [ "${var.patch_os_packages}" != "true" ]; then
        docker tag $SOURCE_IMAGE $TARGET_REPO:${each.value.tag}
        docker push $TARGET_REPO:${each.value.tag}
        exit 0
      fi

      # --- OS patch layer -----------------------------------------------------
      # Restore whatever user the upstream image ran as. Both Langfuse images
      # drop to an unprivileged account (nextjs / expressjs) that the package
      # manager cannot write as, so the patch has to step up to root and back.
      # Read it rather than hardcode it — upstream has changed it before.
      ORIG_USER=$(docker inspect --format '{{.Config.User}}' $SOURCE_IMAGE)
      [ -n "$ORIG_USER" ] || ORIG_USER=root
      echo "Patching OS packages in $SOURCE_IMAGE (restoring USER $ORIG_USER)"

      # Register QEMU/binfmt handlers when the build host is not x86_64.
      # SOURCE_IMAGE is pulled --platform linux/amd64, so the subsequent
      # `docker build … RUN` executes an amd64 /bin/sh. On the arm64 (Graviton)
      # deployment CodeBuild runner that fails with "exec /bin/sh: exec format
      # error" (BuildKit exit code 255) because no cross-arch emulation is
      # registered by default. tonistiigi/binfmt installs the kernel binfmt_misc
      # handlers for every architecture; it is idempotent, is a no-op on
      # x86_64 hosts, and needs privileged_mode=true on the CodeBuild env
      # (already set in modules/codebuild/main.tf).
      HOST_ARCH=$(uname -m)
      if [ "$HOST_ARCH" != "x86_64" ] && [ "$HOST_ARCH" != "amd64" ]; then
        echo "Build host is $HOST_ARCH; registering QEMU binfmt handlers for linux/amd64"
        docker run --privileged --rm tonistiigi/binfmt --install all
      fi

      # Attestations turn the result into a manifest list, which the ECS agent
      # will not pull. Classic `docker build` has no such flag, hence the probe.
      PROVENANCE=""
      if docker build --help 2>/dev/null | grep -q -- '--provenance'; then
        PROVENANCE="--provenance=false"
      fi

      # Empty build context: the Dockerfile arrives on stdin and copies nothing,
      # so there is no reason to ship the Terraform directory to the daemon.
      BUILD_CTX=$(mktemp -d)
      trap 'rm -rf "$BUILD_CTX"' EXIT

      docker build \
        --platform linux/amd64 \
        $PROVENANCE \
        --build-arg BASE="$SOURCE_IMAGE" \
        --build-arg ORIG_USER="$ORIG_USER" \
        --build-arg HOLD="${lookup(each.value, "hold_packages", "")}" \
        -t $TARGET_REPO:${each.value.tag} \
        -f - "$BUILD_CTX" <<'DOCKERFILE'
      ARG BASE
      FROM $${BASE}
      ARG ORIG_USER
      ARG HOLD
      USER root
      RUN set -eu; \
          if command -v apk >/dev/null 2>&1; then \
            apk --no-cache upgrade; \
          elif command -v apt-get >/dev/null 2>&1; then \
            apt-get update; \
            if [ -n "$HOLD" ]; then apt-mark hold $HOLD; fi; \
            DEBIAN_FRONTEND=noninteractive apt-get upgrade -y; \
            apt-get clean; \
            rm -rf /var/lib/apt/lists/*; \
          else \
            echo "no apk or apt-get in base image — nothing to patch"; \
          fi
      USER $${ORIG_USER}
      LABEL dev.ava.os-patched="true"
      DOCKERFILE

      docker push $TARGET_REPO:${each.value.tag}
    EOT
  }

  depends_on = [aws_ecr_repository.images]
}

# Resolve each tag to the digest that is actually in ECR right now.
#
# The OS patch layer pushes back over the same tag, so the tag alone carries no
# information about whether the image changed: Terraform would see no diff, the
# task definitions would not be replaced, and the services would keep running
# the unpatched image until someone forced a deployment by hand. It also dodges
# a second trap — ECS resolves a tag once per deployment and caches it, so even
# scaling a service to 0 and back brings the task up on the stale digest.
#
# depends_on defers the read until after push_images has run, so an apply that
# repatches an image reads the new digest, the task definitions churn, and ECS
# rolls the services on its own.
data "aws_ecr_image" "images" {
  for_each = local.ecr_repos

  repository_name = aws_ecr_repository.images[each.key].name
  image_tag       = each.value.tag

  depends_on = [null_resource.push_images]
}

locals {
  # Pinned by digest, not tag — see data.aws_ecr_image.images above.
  image_refs = {
    for key, repo in local.ecr_repos :
    key => "${aws_ecr_repository.images[key].repository_url}@${data.aws_ecr_image.images[key].image_digest}"
  }
}
