# Legacy Migration Use Case

## Overview

The Legacy Migration application assesses a legacy codebase profile and produces a migration
readiness view: languages and complexity, a phased plan with an effort estimate, and a
conversion confidence score.

As with the other migration use cases here, nothing is converted. All three agents hold one
read-only tool, `s3_retriever_tool`. The "conversion agent" describes conversions it would
perform and assigns itself a confidence score; it does not transform source, and no file is
written.

## Architecture

```mermaid
graph TB
    Start[Project Profile] --> Router{migration_scope}
    Router -->|full| Parallel[Parallel Assessment]
    Router -->|code_analysis| Analyzer[Code Analyzer]
    Router -->|planning| Parallel
    Router -->|conversion| Parallel
    Parallel --> Analyzer
    Parallel --> Planner[Migration Planner]
    Parallel --> Converter[Conversion Agent]
    Analyzer --> Synth[Synthesize]
    Planner --> Synth
    Converter --> Synth
    Synth --> Final[Migration Response]
```

The Code Analyzer always runs. `planning` pairs it with the Migration Planner, `conversion`
pairs it with the Conversion Agent, and `full` runs all three; each of these three scopes is
routed through the same parallel node, which branches internally on scope. Only
`code_analysis` runs a single agent on its own node.

Two framework implementations live under `src/`, selected by `AGENT_FRAMEWORK`
(`langchain_langgraph` default, `strands` alternative). Both expose
`run_legacy_migration(request)` with identical models, and the agent prompts and tool sets
are the same in both arms.

## Agents

### Code Analyzer

Reads the project profile and characterizes the codebase:
- Languages, frameworks and libraries present
- Dependency mapping between modules and external systems
- Complexity assessment (described in the prompt as cyclomatic complexity, coupling, cohesion)
- Technology patterns and anti-patterns, technical debt

Tool: `s3_retriever_tool` (`data_type='profile'`). Temperature 0.1.

### Migration Planner

Produces the plan:
- Phased approach with dependency ordering
- Per-phase risk assessment
- Effort and resource estimates
- Rollback strategy design
- Target architecture recommendation

Tool: `s3_retriever_tool` (`data_type='profile'`). Temperature 0.1.

### Conversion Agent

Describes the conversion:
- Legacy patterns mapped to modern equivalents
- Items requiring manual review
- Self-assessed conversion confidence score

Tool: `s3_retriever_tool` (`data_type='profile'`). Temperature 0.1. Converts no source.

### Synthesis

Both arms synthesize against the same seven-field shape: `complexity_level`,
`languages_detected`, `estimated_effort_days`, `conversion_confidence`, `risks`,
`recommendations`, `summary`. The LangGraph arm uses `with_structured_output` against
`LegacyMigrationSynthesisSchema` and deliberately rejects an all-defaults result — if both
`risks` and `recommendations` come back empty it raises and falls through to the free-text
path. The Strands arm uses `build_structured_synthesis_prompt` plus `extract_json`.

That seven-field shape is narrower than the response models, which is the source of most of
the gaps listed below.

## Deployment

```bash
USE_CASE_ID=legacy_migration FRAMEWORK=langchain_langgraph ./scripts/deploy/full/deploy_agentcore.sh
```

## Testing

```bash
./scripts/use_cases/legacy_migration/test/test_agentcore.sh
```

**This script runs no tests.** It is 62 lines that resolve the CloudFormation stack and the
runtime ARN, define a `check()` helper and an `invoke_agentcore()` helper, and then end. Neither
helper is ever called, no payload is ever sent, and `PASSED`/`FAILED` stay at zero. It exits 0
on a healthy stack, so it reads as a pass without having exercised anything. This is the only
one of the four migration and generation use-case test scripts in this state — the
`code_generation` and `mainframe_migration` scripts each send five or six real invocations.

## Sample Data

Located at `data/samples/legacy_migration/`

| Directory | `project_id` field | Description |
|-----------|--------------------|-------------|
| MIG001 | PROJ001 | Core Banking COBOL System: source and target language, codebase size, dependencies, complexity metrics and migration constraints |

The directory name and the `project_id` inside the file disagree, and the directory name is
the one that matters: `S3Retriever` keys on `{data_prefix}/{customer_id}/profile.json`, so a
request for `PROJ001` resolves to a path that does not exist. The use-case README documents
`PROJ001`. Use `MIG001`.

## API Reference

### Request

`MigrationRequest`

```json
{
  "project_id": "MIG001",
  "migration_scope": "full",
  "additional_context": null
}
```

`migration_scope` is one of `full`, `code_analysis`, `planning`, `conversion`
(default `full`).

### Response

`MigrationResponse`

```json
{
  "project_id": "MIG001",
  "migration_id": "uuid",
  "timestamp": "2026-03-25T00:00:00Z",
  "code_analysis": {
    "languages_detected": ["COBOL", "JCL", "SQL"],
    "total_files": 0,
    "total_lines": 0,
    "complexity_level": "high",
    "dependencies": [],
    "patterns_identified": [],
    "risks": ["Tightly coupled batch jobs", "Undocumented business rules"]
  },
  "migration_plan": {
    "phases": [],
    "estimated_effort_days": 180,
    "risk_assessment": ["Tightly coupled batch jobs", "Undocumented business rules"],
    "dependency_order": [],
    "rollback_strategy": ""
  },
  "conversion_output": {
    "files_converted": 0,
    "conversion_confidence": 0.72,
    "patterns_converted": [],
    "manual_review_needed": [],
    "target_framework": ""
  },
  "summary": "High-complexity COBOL system. 72% conversion confidence, 180-day estimate.",
  "raw_analysis": {}
}
```

The zeros and empty values shown above are not placeholder prose for this example — they are
what the fields actually return. See below. `risk_assessment` is populated from the same
`risks` key as `code_analysis.risks`, so the two are always identical.

## Not Implemented

- **Nothing is converted.** Covered in the Overview.
- **Seven response fields can never be populated.** `total_files`, `total_lines`,
  `patterns_identified`, `phases`, `dependency_order`, `files_converted` and
  `manual_review_needed` are declared on the result models but are omitted from every
  construction call in both frameworks and are absent from the synthesis shape. They always
  return their model defaults (`0` or `[]`).
- **Four more are read from keys the synthesis never emits.** `dependencies`,
  `rollback_strategy`, `patterns_converted` and `target_framework` are read with
  `structured.get(...)` in both arms, but none of the four is in the seven-field synthesis
  shape. On the structured-output path they are therefore always the default (`[]` or `""`).
  They can only ever carry a value on the free-text fallback path, if the model happens to
  volunteer those exact keys unprompted.
- **`MigrationStatus` is unused.** The enum (`not_started`, `in_progress`, `completed`,
  `failed`, `blocked`) is declared in `models.py` and referenced nowhere; the response has no
  status field.
- **`code_analysis` is returned for every scope.** The scope guard lists all four scope
  values, so a `conversion`-only request still gets a `code_analysis` block. That is
  defensible since the Code Analyzer does always run, but it means scope does not narrow the
  response shape the way the other three blocks do.
- **The test script exercises nothing.** Described under Testing above. Treat this use case
  as having no end-to-end coverage.
- **The settings class is inert.** `LegacyMigrationSettings` and
  `get_legacy_migration_settings()` are never called anywhere in the repository.
  `complexity_threshold`, `conversion_confidence_target` and `max_analysis_time_seconds` are
  not enforced — nothing compares the returned `conversion_confidence` against the target.
- **Per-agent model settings are not wired.** `code_analyzer_model`,
  `migration_planner_model` and `conversion_agent_model` are never read. The base framework
  resolves the model from `settings.bedrock_model_id` / `effective_bedrock_model_id`, and no
  agent class sets `model_id`, so all three agents use the shared platform model.
- **Sample data id mismatch.** Described under Sample Data above.

## Related Documentation

- [FSI Foundry Overview](../../../README.md)
- [Architecture Patterns](../../foundations/architecture/architecture_patterns.md)
- [Deployment Guide](../../foundations/deployment/deployment_patterns.md)
