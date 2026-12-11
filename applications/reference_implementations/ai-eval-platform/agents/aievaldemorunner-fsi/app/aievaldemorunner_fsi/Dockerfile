# Pinned to the exact patch validated in testing (see requirements.lock header).
FROM public.ecr.aws/docker/library/python:3.13.14-slim

WORKDIR /app

# System deps + Node.js 20 + Promptfoo (pinned) for the Phase 2 prompt eval.
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    g++ \
    make \
    python3-dev \
    curl \
    ca-certificates \
    gnupg \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_20.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update \
    && apt-get install -y nodejs \
    && npm install -g promptfoo@0.121.20 \
    && rm -rf /var/lib/apt/lists/*

# Guarantee the AWS SDK that promptfoo's `bedrock:` provider needs.
#
# promptfoo declares @aws-sdk/client-bedrock-runtime as an OPTIONAL dependency,
# so a normal install does pull it in. Optional means it can also be skipped
# silently -- by `--omit=optional`, a registry hiccup, or a constrained builder --
# and the failure mode is opaque: every Phase 2 test errors before reaching the
# model, promptfoo emits no results, and the phase reports a 0.00 pass rate that
# looks like a prompt-quality signal.
#
# Installing it explicitly makes the dependency non-optional, and the resolve
# check turns a silent runtime failure into a build failure. It must be resolvable
# from promptfoo's OWN directory: NODE_PATH does not apply to ESM imports.
#
# It is installed globally and then symlinked into promptfoo's node_modules rather
# than installed with `npm install --prefix /usr/lib/node_modules/promptfoo`. That
# form asks npm to graft a dependency onto the tree of an already-globally-installed
# package, and npm's resolver does not reliably survive it -- it fails with
# "Cannot read properties of null (reading 'edgesOut')", which is an internal
# arborist error rather than anything about this dependency. A plain global install
# is a path npm handles predictably; the symlink then puts it where Node will look.
# Node resolves through the symlink to the real directory, whose own dependencies
# sit alongside it in /usr/lib/node_modules, so they resolve too.
RUN npm install -g @aws-sdk/client-bedrock-runtime \
    && mkdir -p /usr/lib/node_modules/promptfoo/node_modules/@aws-sdk \
    && ln -sfn /usr/lib/node_modules/@aws-sdk/client-bedrock-runtime \
               /usr/lib/node_modules/promptfoo/node_modules/@aws-sdk/client-bedrock-runtime \
    && node -e "require.resolve('@aws-sdk/client-bedrock-runtime', {paths:['/usr/lib/node_modules/promptfoo']}); console.log('OK: bedrock runtime SDK resolvable from promptfoo')"

# Python deps: torch CPU-only (pinned) first to avoid pulling CUDA, then the
# fully-pinned lock (exact transitive versions captured from the tested build).
COPY requirements.lock .
RUN pip install --no-cache-dir torch==2.13.0 --index-url https://download.pytorch.org/whl/cpu \
    && pip install --no-cache-dir -r requirements.lock \
    && python -c "import nltk; nltk.download('punkt_tab', download_dir='/usr/local/nltk_data')"

# Promptfoo runtime settings. The runner has no outbound internet path, and
# promptfoo's default config/cache location is under $HOME, which may not be
# writable in the runtime sandbox. Both would surface as an opaque Phase 2
# failure, so pin them to /tmp and switch off the calls that need the network.
ENV PROMPTFOO_DISABLE_TELEMETRY=1 \
    PROMPTFOO_DISABLE_UPDATE=1 \
    PROMPTFOO_DISABLE_SHARING=1 \
    PROMPTFOO_CONFIG_DIR=/tmp/.promptfoo \
    PROMPTFOO_CACHE_PATH=/tmp/.promptfoo/cache

# Eval engine (copied into build context before deploy)
COPY eval/ /app/eval/

# App code
COPY . .

# Run unprivileged. /app is left owned by root and read-only to this user:
# nothing is written there at runtime. The paths that ARE written need to be
# writable by this user, and all of them are -- reports and configs go to /tmp
# (PROMPTFOO_CONFIG_DIR above, tempfile elsewhere), and DeepEval keeps its local
# state under $HOME, which useradd --create-home makes appuser-owned.
# PYTHONDONTWRITEBYTECODE stops Python trying to write __pycache__ into /app.
#
# DeepEval also keeps a `.deepeval` config file in the WORKING DIRECTORY, which
# would be this read-only /app. That is handled in code, not here: the DeepEval
# worker process chdirs to DEEPEVAL_RESULTS_FOLDER before running a metric (see
# eval/engine/judge_deepeval.py:_prepare_child). Pre-creating the file here
# cannot work -- DeepEval writes it by renaming `.deepeval_temp` over the target,
# and rename needs write permission on the DIRECTORY, not just the file.
RUN useradd --create-home --uid 10001 appuser

USER 10001
ENV HOME=/home/appuser \
    PYTHONDONTWRITEBYTECODE=1

# AgentCore Runtime entrypoint
CMD ["python", "main.py"]
