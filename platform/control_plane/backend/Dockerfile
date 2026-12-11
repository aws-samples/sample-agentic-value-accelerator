# Build stage
FROM python:3.11-slim AS builder

WORKDIR /app

# Install build dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    && rm -rf /var/lib/apt/lists/*

# Copy requirements and install dependencies
COPY platform/control_plane/backend/requirements.txt .
RUN pip install --no-cache-dir --user -r requirements.txt

# Runtime stage
FROM python:3.11-slim

# BUILD PROVENANCE. Measured 2026-12-09: the running image carried NO sha tag, NO labels and
# no build id, so "which commit is the backend running" had no answer from AWS at all - while
# a fresh push timestamp and a completed CloudFront invalidation both read as "current" over
# code that was ~12 days old.
#
# This label is the answer that travels WITH the image, so it survives a tag being moved
# (the ECR repo is MUTABLE) and survives `latest` being repointed. Pass it at build time:
#   docker build --build-arg AVA_BUILD_COMMIT="$(git rev-parse HEAD)" ...
# `scripts/verify_deployed_provenance.py` reads exactly this label.
#
# DELIBERATELY NOT SURFACED ON `/health`. That endpoint is unauthenticated and reachable
# directly on the API Gateway origin, OUTSIDE the WAF - a plain curl gets 200 - so a commit
# sha there would tell any caller precisely which code to target. Reading provenance already
# requires AWS credentials (ECR, S3), and that is the right bar for it. If a UI needs to show
# the build, put it behind an authenticated route, not here.
#
# An UNSET value stays empty on purpose. An absent stamp must read as absent; a default like
# "unknown-but-probably-main" or a reused APP_VERSION is worse than nothing, because it reads
# as provenance while carrying none - which is the exact defect this whole change exists to
# remove.
ARG AVA_BUILD_COMMIT=""
LABEL org.opencontainers.image.revision="${AVA_BUILD_COMMIT}"

WORKDIR /app

# Install runtime dependencies
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    curl \
    jq \
    unzip \
    && rm -rf /var/lib/apt/lists/*

# Install AWS CLI v2
RUN curl -sL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o /tmp/awscliv2.zip \
    && unzip -q /tmp/awscliv2.zip -d /tmp \
    && /tmp/aws/install \
    && rm -rf /tmp/awscliv2.zip /tmp/aws

# Copy Python dependencies from builder
COPY --from=builder /root/.local /root/.local

# Make sure scripts in .local are usable
ENV PATH=/root/.local/bin:$PATH

# Copy application code
COPY platform/control_plane/backend/src/ ./src/

# JSON Schema for template metadata. Required at RUNTIME, not just by tests:
# TemplateValidator.__init__ resolves
# Path(__file__).parent.parent.parent / "schemas" / "template_metadata_schema.json"
# -> /app/schemas/template_metadata_schema.json and _load_schema() RAISES FileNotFoundError
# when it is absent. This directory was never copied, so the deployed image could not
# construct a TemplateValidator at all. Verified against the running container:
#   FileNotFoundError: Schema file not found: /app/schemas/template_metadata_schema.json
#
# That took out two reachable endpoints, because both callers build the validator
# unconditionally: bootstrap.py:47 (BootstrapEngine.__init__ -> TemplateValidator()) and
# TemplateCatalog.validate_template() (template_catalog.py:187). Template LISTING was
# unaffected - TemplateCatalog.__init__ does not build a validator - which is why this
# survived: the catalog looked healthy and only validation 500'd.
#
# It also accounted for 34 of the container suite's collection errors in
# test_bootstrap_engine.py and test_template_validator.py, which pass on a host checkout
# because ./schemas is right there. A test that only fails inside the image is easy to
# dismiss as an environment quirk; here the image was the thing that was wrong.
COPY platform/control_plane/backend/schemas/ ./schemas/

# Copy templates directory
COPY platform/control_plane/templates/ ./templates/

# Copy Agent-as-a-Service sources (Frontier Agents + registry)
COPY platform/control_plane/aaas/ ./aaas/

# Copy reference implementations
COPY applications/reference_implementations/ ./reference_implementations/

# Copy FSI Foundry foundations from the actual repo
COPY applications/fsi_foundry/foundations/ ./fsi_foundry/foundations/

# Copy FSI Foundry use case source code
COPY applications/fsi_foundry/use_cases/ ./fsi_foundry/use_cases/

# Copy FSI Foundry sample data for deployment packaging
COPY applications/fsi_foundry/data/ ./fsi_foundry/data/

# Copy FSI Foundry test scripts
COPY applications/fsi_foundry/scripts/ ./fsi_foundry/scripts/

# Copy Docker patterns for CodeBuild image builds (includes pipeline-adapted Dockerfile)
COPY applications/fsi_foundry/foundations/docker/ ./fsi_foundry/docker/

# Copy App Factory builder and UI template
COPY applications/app_factory/ ./app_factory/

# Create symlinks so scripts that reference $PROJECT_ROOT/applications/ work
RUN mkdir -p /app/applications && ln -s /app/fsi_foundry /app/applications/fsi_foundry \
    && ln -s /app/app_factory /app/applications/app_factory
# Copy FSI Foundry per-use-case UI source (for packaging into deployment zips)
COPY applications/fsi_foundry/ui/ ./fsi_foundry/ui/

# Set Python path to find modules
ENV PYTHONPATH=/app/src
# Foundry use-case registry — evaluation auto-enrollment scaffolds suites from it
ENV FOUNDRY_REGISTRY_PATH=/app/fsi_foundry/data/registry/offerings.json

# Set templates path environment variable
ENV TEMPLATES_PATH=/app/templates
ENV REFERENCE_IMPLEMENTATIONS_DIR=/app/reference_implementations

# Arm CPython's faulthandler so a NATIVE crash leaves a readable trace.
#
# WHAT IT BUYS: handlers for the fatal signals only (SIGSEGV, SIGFPE, SIGABRT, SIGBUS,
# SIGILL). When one fires, CPython dumps a Python traceback for EVERY thread to stderr -
# i.e. into `docker logs` - before dying. Without it the process is replaced by a bare
# exit 139 and nothing else, which is exactly what happened on three deaths of the
# host-run backend on 2026-12-03/04 before a fourth finally captured a trace. That trace
# is the only hard evidence anyone has: faulting thread in `ssl.do_handshake`, reached
# through `urllib3.util.ssl_.ssl_wrap_socket` from `botocore.httpsession.send`. 36 threads
# were dumped, carrying 41 FRAMES inside `ssl_wrap_socket` and exactly one in
# `do_handshake` - which is what identified TLS ESTABLISHMENT BREADTH, rather than the
# loudest single frame, as the shared feature of two otherwise unlike deaths (one served
# 2 requests, one served 828). A fault no one can locate costs a whole investigation per
# occurrence; the handler costs nothing.
#
# WHAT IT COSTS: no measurable runtime cost. The handlers are installed once at
# interpreter start and are inert until a fatal signal arrives - this is NOT
# `faulthandler.dump_traceback_later()` and it does not sample, poll or hook anything.
#
# WHY AN ENV AND NOT A CMD FLAG: the CMD below invokes the `uvicorn` CONSOLE SCRIPT, not
# `python`, so there is nowhere to put `-X faulthandler`. `PYTHONFAULTHANDLER` is read by
# the interpreter the console script starts, so it works whatever the entrypoint is - and
# it survives someone overriding the command in compose or in a task definition.
#
# DISCLOSURE JUDGEMENT, recorded rather than left implicit: a faulthandler dump carries
# file paths, function names, line numbers and thread ids. It carries NO argument values,
# no local variables and no request bodies, so it cannot leak a credential, an account id
# or an ARN - the things this repo's secret-scanning rules are about. The paths it does
# reveal (`/app/src/...`) are already in the image and in every application traceback the
# app logs today. Net judgement: safe to enable in production, and the diagnostic value is
# large.
ENV PYTHONFAULTHANDLER=1

# Expose port
EXPOSE 8000

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD curl -f http://localhost:8000/ping || exit 1

# Run the application
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
