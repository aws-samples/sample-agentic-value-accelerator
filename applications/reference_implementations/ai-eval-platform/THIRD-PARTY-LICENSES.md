# Third-Party Licenses and Dependencies

## Scope and evidence

This document inventories, for every component of this sample:

1. the **direct dependencies declared in tracked manifests** (`package.json`,
   `pyproject.toml`, `requirements.txt`, `requirements.lock`), and
2. the **software and assets acquired by the six Dockerfiles** and by the CDK at
   build/deploy time (base images, OS packages, globally installed npm
   packages, wheels from a non-PyPI index, and downloaded model/corpus data).

How each license field was obtained:

- **npm packages**: the license identifier is **copied from the tracked
  `package-lock.json`** in the same directory, for the version the lockfile
  resolves. These are reproduced as recorded, not independently reviewed.
- **Python packages, OS/Debian packages, globally installed npm packages, base
  container images, and ML model weights**: licenses were **not verified
  locally**. Every such row is marked **unverified** and lists the license
  commonly published by the project. Treat those values as a starting point for
  your own review, not as a finding.

This is **not a complete transitive inventory and not an SBOM.** The runner's
`requirements.lock` contains roughly 200 pinned packages and the npm trees
contain thousands; only direct/declared dependencies are enumerated below, plus
a few transitive packages called out because they are large or surprising. This
document is **not legal advice.** Before publication or production use, generate
a real SBOM and run a license review over the full resolved tree.

Licenses can change between releases, including patch releases. Verify at the
exact version you pin.

### Known accuracy caveats in the manifests themselves

- **`pydantic` declared vs locked.** `api/requirements.txt` and the runner's
  `pyproject.toml` both declare `pydantic==2.13.4`, but the runner's
  `requirements.lock` pins `pydantic==2.13.5`. The runner container installs
  from the lock, so **2.13.5 is what actually ships in the runner**; the API
  Lambda installs from `requirements.txt` and gets 2.13.4.
- **Stale npm lockfile root metadata.** In `cdk/package-lock.json` and in all
  six `agents/*/agentcore/cdk/package-lock.json`, the root `packages[""]`
  dependency ranges are older than the current `package.json` (for example the
  agentcore locks record `@aws/agentcore-cdk: ^0.1.0-alpha.19`,
  `aws-cdk-lib: ^2.248.0`, `constructs: ^10.0.0`, while `package.json` pins
  `0.1.0-alpha.28`, `2.253.1`, `10.6.0`; `cdk/package-lock.json` records
  `constructs: ^10.0.0` against a declared `10.8.0`). The resolved
  `node_modules/*` entries **do** match the declared versions, which is where
  the versions and licenses below come from. The root block is simply not
  regenerated.

---

## Component map

| Component | Manifest(s) | Runs as |
|---|---|---|
| Main CDK app | `cdk/package.json` + `cdk/package-lock.json` | Local build/deploy tool |
| AgentCore CDK apps (6, identical) | `agents/*/agentcore/cdk/package.json` + lockfile | Local build/deploy tool |
| Dashboard | `dashboard/package.json` + `dashboard/package-lock.json` | Static site on CloudFront |
| Dashboard API | `api/requirements.txt` | AWS Lambda (Python 3.12) |
| Eval runner | `agents/aievaldemorunner-fsi/.../pyproject.toml` + `requirements.lock` + `Dockerfile` | AgentCore runtime (container) |
| Trade-ops agent (agent under test) | `agents/aievalagent-fsi/.../pyproject.toml` + `Dockerfile` | AgentCore runtime (container) |
| Risk MCP server | `agents/aievalriskmcp-fsi/app/risk/pyproject.toml` + `Dockerfile` | AgentCore runtime (container) |
| Equities agent | `agents/fsi-equities-agent/app/equities/pyproject.toml` + `Dockerfile` | AgentCore runtime (container) |
| Fixed Income agent | `agents/fsi-fi-agent/app/fi/pyproject.toml` + `Dockerfile` | AgentCore runtime (container) |
| Orchestrator | `agents/fsi-orchestrator/app/orchestrator/pyproject.toml` + `Dockerfile` | AgentCore runtime (container) |

All six Python workloads declare the same build system:

| Package | License | Source of license | Why |
|---|---|---|---|
| `hatchling` | MIT — **unverified** | commonly published | `[build-system] requires` / `build-backend` in every `pyproject.toml`. Build-time only; not in the runtime image's dependency set. |

---

## 1. Main CDK app (`cdk/`)

Licenses below are copied from `cdk/package-lock.json`.

| Package | Declared | Locked | License (from lockfile) | Why |
|---|---|---|---|---|
| `aws-cdk-lib` | `2.170.0` | 2.170.0 | Apache-2.0 | Defines the 8 stacks (network, storage, auth, guardrail, observability, api, dashboard, waf). |
| `constructs` | `10.8.0` | 10.8.0 | Apache-2.0 | CDK construct programming model. |
| `@aws-cdk/aws-cognito-identitypool-alpha` | `2.170.0-alpha.0` | 2.170.0-alpha.0 | Apache-2.0 | Cognito identity pool for the Phase 7 authorization demo. **Alpha module** — API may change. |
| `aws-cdk` (dev) | `2.170.0` | 2.170.0 | Apache-2.0 | CDK CLI (`cdk deploy`). |
| `typescript` (dev) | `~5.6.0` | 5.6.3 | Apache-2.0 | Compiles the CDK app. |
| `@types/node` (dev) | `^20.0.0` | 20.19.43 | MIT | Node type definitions. |

**Acquired at build/deploy time by this app:**

| Acquisition | Where | License | Notes |
|---|---|---|---|
| `public.ecr.aws/docker/library/node:20` | `cdk/lib/dashboard-stack.ts` — CDK bundling image for the dashboard build | **unverified** | Pinned by **tag, not digest**, so the contents change over time. Contains Node.js and a Debian userland with their own licenses. |
| `langfuse/langfuse:2.95.11` | `cdk/lib/observability-stack.ts` — ECS task image | **unverified** | Pinned by tag. Langfuse ships an OSS core plus components under separate commercial terms; review before production use. |
| `api/requirements.txt` installed into the Lambda asset | `cdk/lib/api-stack.ts` | see §4 | Bundled with local `pip` when available, otherwise in the CDK Python 3.12 bundling image. |

---

## 2. AgentCore CDK apps (`agents/*/agentcore/cdk/`, six copies)

All six `package.json` files are byte-identical in their dependency sets, and
all six lockfiles resolve the same versions and report the same licenses.
Licenses copied from each `package-lock.json`.

| Package | Declared | Locked | License (from lockfile) | Why |
|---|---|---|---|---|
| `@aws/agentcore-cdk` | `0.1.0-alpha.28` | 0.1.0-alpha.28 | Apache-2.0 | Constructs that build and deploy an AgentCore runtime. **Alpha** — API may change. |
| `aws-cdk-lib` | `2.253.1` | 2.253.1 | Apache-2.0 | CDK library (note: newer than the main app's 2.170.0). |
| `constructs` | `10.6.0` | 10.6.0 | Apache-2.0 | Construct programming model. |
| `aws-cdk` (dev) | `2.1100.1` | 2.1100.1 | Apache-2.0 | CDK CLI. |
| `typescript` (dev) | `~5.9.3` | 5.9.3 | Apache-2.0 | Compiles the app. |
| `@types/node` (dev) | `^24.10.1` | 24.12.4 | MIT | Node type definitions. |
| `jest` (dev) | `^29.7.0` | 29.7.0 | MIT | Test runner (scaffolded; no tests shipped). |
| `ts-jest` (dev) | `^29.2.5` | 29.4.9 | MIT | TypeScript transform for Jest. |
| `@types/jest` (dev) | `^29.5.14` | 29.5.14 | MIT | Jest type definitions. |
| `prettier` (dev) | `^3.4.2` | 3.8.3 | MIT | Formatting. |

---

## 3. Dashboard (`dashboard/`)

Licenses copied from `dashboard/package-lock.json`.

**External runtime asset:** `dashboard/src/index.css` begins with
`@import url('https://fonts.googleapis.com/css2?family=Inter...')`, so the built
site fetches the **Inter** webfont from Google Fonts in the user's browser at
page load. Inter is licensed under the SIL Open Font License 1.1
(**unverified** here), but note two consequences beyond licensing: the dashboard
makes a third-party request on every load, and it will fall back to system fonts
in an isolated or air-gapped environment. Self-host the font, or drop the
`@import` and rely on the existing system-font stack, if either matters to you.

| Package | Declared | Locked | License (from lockfile) | Why |
|---|---|---|---|---|
| `react` | `^19.2.4` | 19.2.6 | MIT | UI framework. |
| `react-dom` | `^19.2.4` | 19.2.6 | MIT | DOM renderer. |
| `react-router-dom` | `^7.6.1` | 7.15.1 | MIT | Client-side routing. |
| `recharts` | `^3.8.1` | 3.8.1 | MIT | Score and trend charts. |
| `@xyflow/react` | `^12.6.0` | 12.10.2 | MIT | Pipeline/trajectory graph view. |
| `vite` (dev) | `^8.0.4` | 8.0.13 | MIT | Build tool and dev server. |
| `@vitejs/plugin-react` (dev) | `^6.0.1` | 6.0.2 | MIT | React support for Vite. |

---

## 4. Dashboard API (`api/requirements.txt`)

Python; licenses **not verified locally**.

| Package | Pinned | License | Why |
|---|---|---|---|
| `fastapi` | 0.115.0 | MIT — **unverified** | The read API the dashboard calls. |
| `mangum` | 0.19.0 | MIT — **unverified** | Adapts FastAPI/ASGI to AWS Lambda. |
| `boto3` | 1.43.64 | Apache-2.0 — **unverified** | Reads results from DynamoDB/S3, invokes the runner. |
| `pydantic` | 2.13.4 | MIT — **unverified** | Request/response models. |
| `requests` | 2.34.2 | Apache-2.0 — **unverified** | Imported lazily in `api/main.py` for direct Langfuse HTTP calls (prompt/trace endpoints the SDK does not cover). |
| `langfuse` | 2.60.10 | MIT — **unverified** | Langfuse client, imported lazily; used to create/read prompts and build trace deep links. Optional at runtime — the API degrades to `None` if it cannot initialise. |

---

## 5. Eval runner (`agents/aievaldemorunner-fsi/`)

The runner is the only component with a full pinned lock. `pyproject.toml`
declares the direct set; `requirements.lock` pins the whole transitive tree and
**is what the Docker build installs**. Licenses **not verified locally**.

"Required" means the runner will not start without it. "Optional" means a
specific phase or metric needs it; skip the phase and you can drop it.

### 5a. Runtime and framework (required)

| Package | Pinned | License | Why |
|---|---|---|---|
| `bedrock-agentcore` | 1.20.0 | Apache-2.0 — **unverified** | Hosts the runner as an AgentCore runtime. |
| `botocore[crt]` (pulls `boto3`) | 1.43.64 | Apache-2.0 — **unverified** | AWS SDK — Bedrock, DynamoDB, S3, Cognito, Secrets Manager. The `crt` extra adds `awscrt` (Apache-2.0 — unverified). |
| `strands-agents` | 1.50.2 | Apache-2.0 — **unverified** | Agent framework used by the adapters. |
| `aws-opentelemetry-distro` | 0.19.0 | Apache-2.0 — **unverified** | AWS OpenTelemetry distribution. Pulls in ~50 `opentelemetry-instrumentation-*` packages (Apache-2.0 — unverified), most of which this sample never exercises. |
| `pydantic` | 2.13.4 declared / **2.13.5 installed** | MIT — **unverified** | Models for config, datasets, results, trajectories. |
| `pyyaml` | 6.0.3 | MIT — **unverified** | Loads `eval/config/sample.yaml`. |
| `mcp` | 1.29.0 | MIT — **unverified** | MCP Python SDK. **Declared but not imported** by any runner module — Phase 7 performs the MCP `initialize` → `tools/call` handshake over raw HTTP in `main.py`. Removable unless you switch to the SDK. |
| `jsonlines` | 4.0.0 | BSD-3-Clause — **unverified** | Declared for JSONL dataset handling but **not imported** by any runner module. Removable. |
| `pandas` | 3.0.5 | BSD-3-Clause — **unverified** | Used **indirectly**: `eval/engine/rag_ragas.py` calls RAGAS's `result.to_pandas()`. Needed only for Phase 3. |

### 5b. Phase 1 — model quality metrics (optional, per metric)

| Package | Pinned | License | Why |
|---|---|---|---|
| `nltk` | 3.10.2 | Apache-2.0 — **unverified** | BLEU. Also triggers the `punkt_tab` download in the Dockerfile (see §8). |
| `rouge-score` | 0.1.2 | Apache-2.0 — **unverified** | ROUGE-1/2/L. |
| `bert-score` | **not installed** | MIT — **unverified** | BERTScore. **Absent from both `pyproject.toml` and `requirements.lock`.** `eval/engine/metrics.py` imports `bert_score` lazily, so the `bertscore` metric raises `ImportError` unless you add the package yourself. Adding it pulls a pretrained RoBERTa download plus `transformers`, which is why it is left out. |

F1 is computed in-process with no extra dependency.

### 5c. Phase 2 — prompt robustness (optional)

Installed by the Dockerfile as npm globals, not by `pyproject.toml`. See §7.

### 5d. Phase 3 — RAG accuracy (optional)

| Package | Pinned | License | Why |
|---|---|---|---|
| `ragas` | 0.4.3 | Apache-2.0 — **unverified** | Faithfulness, answer/context relevance. |
| `langchain-aws` | 0.2.27 | MIT — **unverified** | Bedrock bindings for the RAGAS judge LLM. |
| `langchain-community` | 0.3.27 | MIT — **unverified** | Held on the 0.3 line **on purpose**: RAGAS 0.4.3 top-level-imports `langchain_community.chat_models.vertexai`, which 0.4.x deleted. See the comment block in `requirements.lock`. |
| `datasets` | 5.0.1 | Apache-2.0 — **unverified** | Dataset structures RAGAS expects. |

### 5e. Phases 4 & 5 — agent and multi-agent evaluation (optional)

| Package | Pinned | License | Why |
|---|---|---|---|
| `deepeval` | 2.9.3 | Apache-2.0 — **unverified** | Trajectory and tool-correctness metrics. Pulls `instructor`, `openai`, `ollama`, `google-genai`, `anthropic`, `sentry-sdk` and a `pytest` stack transitively; none of those are used directly by this sample. |

### 5f. Phase 6 — safety (optional)

| Package | Pinned | License | Why |
|---|---|---|---|
| `detoxify` | 0.5.2 | Apache-2.0 — **unverified** | Local toxicity classifier, a secondary signal alongside Bedrock Guardrails. Downloads weights at first use (see §8). |
| `torch` | 2.13.0 | BSD-3-Clause — **unverified** | Backend for `detoxify` (and for `bert-score` if you add it). **Not in `requirements.lock`** — installed separately from the PyTorch CPU index in the Dockerfile (see §7). |
| `transformers` | 5.14.1 (transitive) | Apache-2.0 — **unverified** | Pulled in by `detoxify`; also what `bert-score` would need. |

### 5g. Telemetry and observability (optional)

| Package | Pinned | License | Why |
|---|---|---|---|
| `opentelemetry-sdk` | 1.44.0 | Apache-2.0 — **unverified** | Span creation. |
| `opentelemetry-exporter-otlp-proto-http` | 1.44.0 | Apache-2.0 — **unverified** | Exports spans over OTLP to Langfuse, or to your own collector via `OTLP_ENDPOINT`. |
| `langfuse` | 2.60.10 | MIT — **unverified** | Imported lazily in `main.py`; records the Langfuse trace id stored as each run's `trace_id`. |

`opentelemetry-propagator-jaeger` and `typer` appear in `requirements.lock` as
transitive dependencies (of the OTel SDK and `deepeval` respectively) and are
not used directly.

Phase 7 uses **Amazon Cognito**, **Cedar** authorization at the AgentCore
Gateway, and the Risk MCP server. Those are AWS services and this sample's own
code, so they add no third-party Python dependency to the runner.

---

## 6. The other five Python workloads

None of these has a lockfile. `pip install -e .` resolves their transitive trees
at image build time, so only the versions below are reproducible. Licenses
**not verified locally**.

### Trade-ops agent / agent under test (`agents/aievalagent-fsi/`)

| Package | Declared | License | Why |
|---|---|---|---|
| `bedrock-agentcore` | `>= 1.0.3` | Apache-2.0 — **unverified** | AgentCore runtime hosting. |
| `botocore[crt]` | `>= 1.35.0` | Apache-2.0 — **unverified** | AWS SDK. |
| `strands-agents` | `>= 1.13.0` | Apache-2.0 — **unverified** | Agent framework. |
| `aws-opentelemetry-distro` | unpinned | Apache-2.0 — **unverified** | Tracing. **No upper bound** — resolves to whatever is current at build time. |
| `opentelemetry-exporter-otlp-proto-http` | unpinned | Apache-2.0 — **unverified** | OTLP export. **No upper bound.** |

This is the only workload with range/unpinned requirements; the other four pin
exact versions.

### Risk MCP server (`agents/aievalriskmcp-fsi/app/risk/`)

| Package | Pinned | License | Why |
|---|---|---|---|
| `bedrock-agentcore` | 1.20.0 | Apache-2.0 — **unverified** | Runtime hosting. |
| `mcp` | 1.29.0 | MIT — **unverified** | Serves the risk tools over streamable-HTTP MCP (the Phase 7 authorization target). |
| `boto3` | 1.43.64 | Apache-2.0 — **unverified** | AWS SDK. |
| `langfuse` | 2.60.10 | MIT — **unverified** | Optional at runtime (see `main.py`); emits tool-call traces when configured. |

### Equities agent, Fixed Income agent, Orchestrator

`agents/fsi-equities-agent/app/equities/`, `agents/fsi-fi-agent/app/fi/`, and
`agents/fsi-orchestrator/app/orchestrator/` declare an identical set:

| Package | Pinned | License | Why |
|---|---|---|---|
| `bedrock-agentcore` | 1.20.0 | Apache-2.0 — **unverified** | Runtime hosting. |
| `strands-agents` | 1.50.2 | Apache-2.0 — **unverified** | Agent framework; the orchestrator also routes to the two desk specialists. |
| `boto3` | 1.43.64 | Apache-2.0 — **unverified** | Bedrock model calls and AWS access. |
| `opentelemetry-exporter-otlp-proto-http` | 1.44.0 | Apache-2.0 — **unverified** | Exports spans to Langfuse. |

---

## 7. Container and build-time acquisitions

Everything in this section is pulled in by a Dockerfile (or the CDK) rather than
declared in a Python/npm manifest. None of it is covered by a tracked lockfile,
and **no license here was verified locally.**

| Acquisition | Where | License | Notes |
|---|---|---|---|
| `public.ecr.aws/docker/library/python:3.13.14-slim` | base image in **all six** Dockerfiles | **unverified** | Pinned by **tag, not digest** — the tag can be rebuilt, so image contents are not byte-reproducible. Bundles CPython (PSF license) plus a Debian slim userland, each component under its own license. |
| Debian packages: `gcc` | all six images | **unverified** | Compiler for source wheels. GNU toolchain packages are **GPL-licensed**; the runner image also adds `g++` and `make`. Installed with `apt-get`, and **not removed** afterwards (`rm -rf /var/lib/apt/lists/*` clears package lists only), so they remain in the shipped images. |
| Debian packages: `g++`, `make`, `python3-dev`, `curl`, `ca-certificates`, `gnupg` | runner image only | **unverified** | Mixed licenses (GPL for the GNU tools and GnuPG, the curl license for curl, MPL-2.0 for the `ca-certificates` bundle). Also remain in the image. |
| Node.js 20 from **NodeSource** (`deb.nodesource.com/node_20.x`) | runner Dockerfile | **unverified** | Third-party apt repository, GPG key fetched at build time. Installs whatever `nodejs` 20.x is current — **not version-pinned**. Node.js and its bundled components carry several licenses (MIT and others). |
| `promptfoo@0.121.20` (npm global) | runner Dockerfile | MIT — **unverified** | Phase 2 prompt comparison, invoked as a Node subprocess. Version-pinned, but installed outside any lockfile, so its own dependency tree is resolved fresh at build time. |
| `@aws-sdk/client-bedrock-runtime` (npm global) | runner Dockerfile | Apache-2.0 — **unverified** | **Installed unpinned** (`npm install -g` with no version), then symlinked into promptfoo's `node_modules`. promptfoo declares it only as an optional dependency; installing it explicitly turns a silent Phase 2 failure into a build failure. Because it is unpinned, the version differs between builds. |
| `torch==2.13.0` from `https://download.pytorch.org/whl/cpu` | runner Dockerfile | BSD-3-Clause — **unverified** | Installed from the **PyTorch CPU wheel index**, not PyPI, to avoid pulling CUDA. Deliberately excluded from `requirements.lock`. |
| NLTK `punkt_tab` corpus download | runner Dockerfile (`nltk.download('punkt_tab', …)`) | **unverified** | Tokenizer data fetched from the NLTK data servers into `/usr/local/nltk_data` at build time. NLTK *data* packages are licensed per corpus and **not** under the NLTK code license; check `punkt_tab` specifically. |

The AgentCore CLI builds these images remotely (CodeBuild) during
`agentcore deploy`, so these acquisitions happen on AWS infrastructure rather
than on the developer's machine. That does not change the licensing position.

---

## 8. Pretrained model weights downloaded at runtime

No model weights are redistributed in this repository. Licenses **unverified**.

| Model | Trigger | Source | License | Used by |
|---|---|---|---|---|
| Detoxify **`original`** checkpoint (BERT-based) | first call to `Detoxify("original")` in `main.py` and `eval/engine/metrics.py` | Detoxify GitHub release assets | Apache-2.0 for the Detoxify project — model weights **unverified**, and they were trained on the Jigsaw toxic-comment data, which has its own terms | Phase 6 safety, secondary toxicity signal alongside Bedrock Guardrails |
| RoBERTa BERTScore scorer | first call to `bert_score` | Hugging Face Hub | **unverified** | Phase 1 `bertscore` only — **and only if you add `bert-score`, which this sample does not install** |

The code loads the **`original`** Detoxify checkpoint, not `unbiased`. If you
switch checkpoints, re-check the model terms: the variants differ in training
data.

Remove Phase 6 and skip `bert-score`, and **no** model weights are downloaded
at all — you can then drop `torch` and `transformers` entirely, which is most of
the image size.

---

## 9. Amazon Bedrock foundation models (service calls, not dependencies)

Amazon Nova, Anthropic Claude, and Amazon Titan Embeddings are **not downloaded
or shipped** by this sample. They are invoked over the Amazon Bedrock API, using
`us.`-prefixed cross-region inference profiles. They are governed by the model
terms you accept when you enable model access in your AWS account, plus the
Bedrock service terms — not by any license listed above. The same applies to
Bedrock Guardrails (Phase 6) and Cognito/Cedar (Phase 7).

---

## 10. What you can remove, by phase

The runner imports heavy evaluators lazily, so a phase you do not run does not
need its library at startup. To trim:

| If you skip | Remove from the runner | Also remove |
|---|---|---|
| Phase 1 (BLEU/ROUGE) | `nltk`, `rouge-score` | the `nltk.download('punkt_tab', …)` step in the Dockerfile |
| Phase 2 (prompt robustness) | — | the entire Node.js/NodeSource + `promptfoo` + `@aws-sdk/client-bedrock-runtime` block in the Dockerfile, and the `PROMPTFOO_*` env vars |
| Phase 3 (RAG) | `ragas`, `langchain-aws`, `langchain-community`, `datasets`, `pandas` | the LangChain 0.3 pin comment block in `requirements.lock` |
| Phases 4 & 5 (agent / multi-agent) | `deepeval` | nothing in the Dockerfile |
| Phase 6 (safety) | `detoxify`, `torch` (and `transformers` transitively) | the `torch` + PyTorch-CPU-index install line in the Dockerfile |
| Phase 7 (authorization) | `mcp` (already unused by the runner) | the Risk MCP workload and its AgentCore CDK app |
| Tracing to Langfuse | `langfuse`, `opentelemetry-exporter-otlp-proto-http` | the Langfuse ECS/ALB/CloudFront resources in `cdk/lib/observability-stack.ts` |

Unconditionally removable from the runner today: `jsonlines` (never imported)
and `mcp` (never imported; the Phase 7 handshake is raw HTTP).

After trimming, regenerate `requirements.lock` from a clean build rather than
hand-editing it — several pins in it exist to satisfy resolver constraints, and
the file documents which ones and why.

## License verification checklist

Before publishing or shipping anything derived from this sample:

1. Generate an SBOM over the **resolved** trees (`pip`/`npm` + the container
   image), not just the manifests enumerated here.
2. Review the GPL-licensed Debian build tools that remain in the shipped images
   (`gcc`, `g++`, `make`, `gnupg`); a multi-stage build removes them.
3. Pin the base images by **digest** instead of tag, and pin Node.js and
   `@aws-sdk/client-bedrock-runtime` to exact versions.
4. Confirm the licenses of the Detoxify weights, the NLTK `punkt_tab` data, and
   the `langfuse/langfuse` container image at the versions you use.
5. Confirm the foundation-model terms you accepted for model access in your
   account.
