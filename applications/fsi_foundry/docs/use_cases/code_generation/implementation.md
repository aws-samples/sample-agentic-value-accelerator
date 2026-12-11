# Code Generation Use Case

## Overview

The Code Generation application analyzes a project profile and produces a described code
generation plan: extracted functional and non-functional requirements, a proposed project
structure with design patterns, and a proposed test suite with a coverage estimate.

The name invites a specific misreading, so it is worth stating plainly: **no code is
written anywhere.** All three agents have exactly one tool, `s3_retriever_tool`, which is
read-only. There is no file-writing tool, no repository target, no build step and no test
runner. `files_generated`, `unit_tests_generated` and `test_coverage_estimate` are numbers
the model states in prose and the orchestrator parses out — they are not counts of
artifacts that exist, and nothing on disk changes as a result of an invocation.

## Architecture

```mermaid
graph TB
    Start[Project Profile] --> Router{generation_scope}
    Router -->|full| Parallel[Parallel Assessment]
    Router -->|requirements_only| Analyst[Requirement Analyst]
    Router -->|scaffolding_only| Scaffolder[Code Scaffolder]
    Router -->|testing_only| Tester[Test Generator]
    Parallel --> Analyst
    Parallel --> Scaffolder
    Parallel --> Tester
    Analyst --> Synth[Synthesize]
    Scaffolder --> Synth
    Tester --> Synth
    Synth --> Final[Generation Response]
```

Two framework implementations live under `src/`, selected by `AGENT_FRAMEWORK`
(`langchain_langgraph` default, `strands` alternative). Both expose
`run_code_generation(request)` with identical models. Agent prompts and tool sets are the
same in both arms; only the orchestration mechanics and the synthesis parsing differ.

## Agents

### Requirement Analyst

Reads the project profile and extracts specifications:
- Functional and non-functional requirements
- Dependencies and technical specifications
- Data models and API contracts
- Risks, gaps and conflicting requirements

Tool: `s3_retriever_tool` (`data_type='profile'`). Temperature 0.1.

### Code Scaffolder

Describes the project structure it would create:
- File count, directory tree, configuration files
- Design patterns applied (MVC, repository, factory and similar)
- Boilerplate components
- A self-assessed code quality rating (low, medium, high, production_ready)

Tool: `s3_retriever_tool` (`data_type='profile'`). Temperature 0.1. Emits no files.

### Test Generator

Describes the test suite it would create:
- Unit and integration test counts
- Coverage estimate
- Test frameworks and fixtures
- Manual testing notes

Tool: `s3_retriever_tool` (`data_type='profile'`). Temperature 0.1. Emits no test files and
runs no tests.

### Synthesis

The two arms differ here, and the difference is visible in responses.

The Strands arm asks for a nested schema (`requirement_analysis`, `scaffolded_code`,
`test_generation`, `summary`) and constructs each result object only when its key is
present, leaving it `None` otherwise.

The LangGraph arm asks for the same nested shape but then defends heavily against the model
not producing it: for each section it tries the nested key, then a set of alternative key
names (`scaffolding`, `code_scaffolding`, `tests`, `testing`, `test_results`), then flat
prefixed keys (`scaffold_files_generated`, `test_unit_count` and similar), then a re-parse of
the raw agent text via `extract_json`. If all of that fails it substitutes an empty result
object rather than `None`, so an in-scope section is always present in the response even when
nothing was extracted. A response with `files_generated: 0` therefore means "not parsed" and
not "zero files" — the two are indistinguishable in the payload.

## Deployment

```bash
USE_CASE_ID=code_generation FRAMEWORK=langchain_langgraph ./scripts/deploy/full/deploy_agentcore.sh
```

## Testing

```bash
./scripts/use_cases/code_generation/test/test_agentcore.sh
```

Five invocations: `full`, `requirements_only`, `scaffolding_only`, `testing_only`, and an
invalid-id case, all against `PROJ001`.

## Sample Data

Located at `data/samples/code_generation/`

| Project ID | Profile | Description |
|-----------|---------|-------------|
| PROJ001 | Payment Gateway API | Target language and framework, requirements summary, modules, constraints and coding standards |

The directory name and the `project_id` field agree here, so the test script's `PROJ001`
resolves correctly.

## API Reference

### Request

`GenerationRequest`

```json
{
  "project_id": "PROJ001",
  "generation_scope": "full",
  "additional_context": null
}
```

`generation_scope` is one of `full`, `requirements_only`, `scaffolding_only`,
`testing_only` (default `full`).

### Response

`GenerationResponse`

```json
{
  "project_id": "PROJ001",
  "generation_id": "uuid",
  "timestamp": "2026-03-25T00:00:00Z",
  "requirement_analysis": {
    "functional_requirements": ["Payment processing API", "Transaction validation"],
    "non_functional_requirements": ["PCI-DSS compliance", "99.9% uptime"],
    "dependencies": ["FastAPI", "SQLAlchemy", "Pydantic"],
    "technical_specifications": [],
    "data_models": ["Transaction", "PaymentMethod"],
    "api_contracts": [],
    "risks": []
  },
  "scaffolded_code": {
    "files_generated": 12,
    "project_structure": ["src/api/", "src/models/"],
    "design_patterns_applied": ["Repository pattern", "Service layer"],
    "code_quality": "high",
    "boilerplate_components": [],
    "configuration_files": []
  },
  "test_output": {
    "unit_tests_generated": 24,
    "integration_tests_generated": 8,
    "test_coverage_estimate": 87.5,
    "test_frameworks_used": ["pytest", "httpx"],
    "test_fixtures_created": [],
    "manual_testing_notes": []
  },
  "summary": "Payment Gateway API plan with 12 files and 32 tests described.",
  "raw_analysis": {}
}
```

Every count and score above is model-reported. None corresponds to a file, test or coverage
measurement that exists.

## Not Implemented

- **No code or tests are produced.** Covered in the Overview. The three agents share a
  single read-only tool and the response carries descriptions and counts, not artifacts.
- **`configuration_files`, `technical_specifications` and `api_contracts` are never
  populated.** They are declared on the result models but absent from both synthesis schemas
  and from every construction path, so they are always empty lists.
- **`manual_testing_notes` is never populated** on the LangGraph path. The explicit
  `TestGenerationResult(...)` constructions omit it; it can only arrive via the
  `TestGenerationResult(**raw)` fallback, which requires the raw agent text to parse as JSON
  containing that key.
- **`GenerationStatus` is unused.** The enum (`not_started`, `in_progress`, `completed`,
  `failed`, `review_needed`) is declared in `models.py` and referenced nowhere. No status
  field exists on the response.
- **The settings class is inert.** `CodeGenerationSettings` and
  `get_code_generation_settings()` are never called anywhere in the repository.
  `quality_threshold`, `test_coverage_target` and `max_generation_time_seconds` are not
  enforced by any code path — nothing compares the reported coverage estimate against the
  target, and no timeout is applied from this value.
- **Per-agent model settings are not wired.** `requirement_analyst_model`,
  `code_scaffolder_model` and `test_generator_model` are never read. The base framework
  resolves the model from `settings.bedrock_model_id` / `effective_bedrock_model_id`, and no
  agent class sets `model_id`, so all three agents use the shared platform model.
- **Zero is ambiguous in the LangGraph response.** Described under Synthesis above. The
  fallback substitutes empty result objects, so a parse failure and a genuine zero look the
  same on the wire.

## Related Documentation

- [FSI Foundry Overview](../../../README.md)
- [Architecture Patterns](../../foundations/architecture/architecture_patterns.md)
- [Deployment Guide](../../foundations/deployment/deployment_patterns.md)
