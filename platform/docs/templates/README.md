# AVA Starter Templates

The AVA Control Plane ships **32 templates**: 23 modular templates under
`platform/control_plane/templates/` and 9 reference implementations under
`applications/reference_implementations/`. Both locations load into the same catalog.
Templates are deployed directly from the Control Plane UI with one click.

## How Templates Work

1. Browse templates in the **Control Plane UI** under Templates
2. Click **Deploy** and configure parameters (project name, region, etc.)
3. The CI/CD pipeline provisions all infrastructure via Terraform/CDK
4. Your agent application is ready to use

The 23 modular templates declare a **tier**, which is what the UI's three tabs filter on:

| Tier | Count | What it is | Ships |
|---|:--:|---|---|
| `infrastructure` | 9 | A single AWS capability, deployed and then reused | IaC only — no `src/`, no `Dockerfile` |
| `starter` | 8 | A runnable end-to-end agent application | IaC, agent code and a `Dockerfile` |
| `code` | 6 | A code library or scaffold to build on | agent code only |

The 9 reference implementations **declare no tier**, which is a measured fact and not a
default: they are full sample applications with their own layouts, and they are reported
separately rather than being filed under a tier they never asserted. `GET
/api/v1/templates/stats` returns them as `tiers_undeclared`, so
`sum(tiers) + tiers_undeclared == total_templates`.

Templates also carry a **category** (11 values: `agent_pattern`, `agent_scaffold`, `api`,
`auth`, `compute`, `integration`, `knowledge`, `memory`, `observability`, `security`,
`tools`), which drives the catalog's category filter.

The one true deploy-order dependency is the Foundation Stack: it is the sole Langfuse
deployment path and every other template and use case sends traces to it.

**Authoring a template?** The manifest contract is
`platform/control_plane/backend/schemas/template_metadata_schema.json` and the
directory contract — which depends on what the template declares it ships — is tabulated
in `platform/control_plane/README.md` under "Adding a new template".

---

## Foundation Template

The Foundation Stack is the sole Langfuse deployment path. Deploy it first, once per account/region.

| Template | Description | Deploy Order |
|----------|-------------|:------------:|
| [**Foundation Stack**](foundation-stack.md) | **Langfuse deployment** — provisions the Langfuse v4 observability server (plus required networking) that every other template and use case sends traces to. Accessible afterwards from the Observability tab. | 1st |

---

## Agent Templates

Agent templates deploy application patterns on top of the Foundation Stack.

| Template | Framework | Description |
|----------|-----------|-------------|
| [**Strands AgentCore**](strands-agentcore.md) | Strands Agents SDK | Single agent on Bedrock AgentCore with Langfuse observability |
| [**LangGraph AgentCore**](langgraph-agentcore.md) | LangGraph / LangChain | Single agent on Bedrock AgentCore with Langfuse observability |
| [**Tool-Calling Agent**](tool-calling-agent.md) | Framework-agnostic | Agent with dynamic tool invocation, registration, and error handling |
| [**RAG Application**](rag-application.md) | Framework-agnostic | Retrieval-augmented generation with vector search and knowledge base |
| [**Multi-Agent Orchestration**](multi-agent-orchestration.md) | Framework-agnostic | Orchestrator pattern with configurable number of specialized sub-agents |

---

## Deployment Flow

```mermaid
flowchart LR
    subgraph Foundation["Step 1: Foundation"]
        FS["Foundation Stack<br/>(Langfuse + networking)"]
    end

    subgraph Agents["Step 2: Agent Template"]
        Strands["Strands AgentCore"]
        LG["LangGraph AgentCore"]
        Tool["Tool-Calling Agent"]
        RAG["RAG Application"]
        Multi["Multi-Agent<br/>Orchestration"]
    end

    FS --> Strands
    FS --> LG
    FS --> Tool
    FS --> RAG
    FS --> Multi
```

---

## Common Parameters

All templates share these parameters:

| Parameter | Required | Description |
|-----------|:--------:|-------------|
| `project_name` | Yes | Unique name for the deployment (used in resource naming) |
| `aws_region` | Yes | Target AWS region |

Agent templates additionally accept (auto-injected by the control plane when a Foundation Stack is live):

| Parameter | Required | Description |
|-----------|:--------:|-------------|
| `langfuse_host` | No | Langfuse server URL (from Foundation Stack) |
| `langfuse_secret_name` | No | AWS Secrets Manager secret with Langfuse API keys |
| `llm_model` | No | Bedrock model ID (defaults to Claude Sonnet) |
