# Mainframe Migration Use Case

## Overview

The Mainframe Migration application reads a mainframe project profile and runs three agents
over it: one characterizes the COBOL and JCL estate, one extracts the business rules embedded
in the procedural code, and one describes the cloud-native equivalent it would generate.

Two things need stating before the detail. First, no code is generated and no rules are
extracted into a durable artifact — all three agents hold a single read-only tool,
`s3_retriever_tool`. Second, and more consequential: **the `business_rules` and `cloud_code`
blocks of the response are always `null` in both frameworks.** The agents run and their prose
is returned under `raw_analysis`, but the structured blocks are never assembled. Details
below.

## Architecture

```mermaid
graph TB
    Start[Project Profile] --> Router{migration_scope}
    Router -->|mainframe_analysis| Analyzer[Mainframe Analyzer]
    Router -->|full / rule_extraction / code_generation| Parallel[Parallel Assessment]
    Parallel --> Analyzer
    Parallel --> Extractor[Business Rule Extractor]
    Parallel --> Generator[Cloud Code Generator]
    Analyzer --> Synth[Synthesize]
    Extractor --> Synth
    Generator --> Synth
    Synth --> Final[Migration Response]
```

The Mainframe Analyzer always runs. `rule_extraction` pairs it with the Business Rule
Extractor; `full` and `code_generation` both run all three agents — they are not
distinguishable in behaviour, since the code generator needs the analysis and rules as
context. Only `mainframe_analysis` runs a single agent.

In the LangGraph arm the graph has just three nodes (`parallel_assessment`,
`mainframe_analyzer`, `synthesize`). The Business Rule Extractor and Cloud Code Generator are
not graph nodes; they are awaited inside the parallel node.

Two framework implementations live under `src/`, selected by `AGENT_FRAMEWORK`
(`langchain_langgraph` default, `strands` alternative). Both expose
`run_mainframe_migration(request)` and the agent prompts and tool sets are identical.

## Agents

### Mainframe Analyzer

Characterizes the estate:
- COBOL program structure (divisions, sections, paragraphs, data definitions)
- JCL job steps, DD statements, procedure calls
- Copybook discovery and cross-program usage
- Data flow across programs, files and databases (DB2, VSAM, IMS)
- Complexity metrics and mainframe-specific patterns (CICS, batch, MQ)

Tool: `s3_retriever_tool` (`data_type='profile'`). Temperature 0.1.

### Business Rule Extractor

Reads logic out of the procedural code:
- Business rules from the PROCEDURE DIVISION
- Decision tables from nested IF and EVALUATE statements
- Validation rules from data editing routines
- Computational formulas from COMPUTE and arithmetic statements
- Self-assigned extraction confidence score

Tool: `s3_retriever_tool` (`data_type='profile'`). Temperature 0.1.

### Cloud Code Generator

Describes the target implementation:
- COBOL data structures mapped to modern language types
- Batch JCL mapped to cloud orchestration patterns
- CICS transactions mapped to API endpoints
- DB2 and VSAM access mapped to cloud database patterns
- Self-assigned generation quality and functional equivalence scores

Tool: `s3_retriever_tool` (`data_type='profile'`). Temperature 0.1. Emits no files.

### Synthesis

The LangGraph arm requests structured output against `MainframeMigrationSynthesisSchema`
(`complexity_level`, `programs_analyzed`, `jcl_jobs_analyzed`, `dependencies`, `risks`,
`rules_extracted`, `extraction_confidence`, `files_generated`, `generation_quality_score`,
`services_mapped`, `summary`). On exception it falls back to free-text and keeps only
`{"summary": ...}`.

The Strands arm does not request a schema at all. Its synthesis prompt asks in prose for
"overall complexity, migration readiness, key risks, and actionable recommendations", and the
response is then run through `extract_json`. There is no instruction to emit JSON, so the
parse is opportunistic.

Both arms then assemble only `mainframe_analysis` from the result, and only when
`complexity_level` is present.

## Deployment

```bash
USE_CASE_ID=mainframe_migration FRAMEWORK=langchain_langgraph ./scripts/deploy/full/deploy_agentcore.sh
```

## Testing

```bash
./scripts/use_cases/mainframe_migration/test/test_agentcore.sh
```

Six invocations against `PROJECT001`: `full`, `mainframe_analysis`, `rule_extraction`,
`code_generation`, an `additional_context` case, and an invalid-id case.

## Sample Data

Located at `data/samples/mainframe_migration/`

| Project ID | Profile | Description |
|-----------|---------|-------------|
| PROJECT001 | Core Banking Transaction Processing System | Source platform and languages, target platform and language, codebase metrics, mainframe artifacts and migration constraints |

The directory name and the `project_id` field agree here, so the test script's `PROJECT001`
resolves correctly. This is the only one of these use cases where they do.

## API Reference

### Request

`MainframeMigrationRequest`

```json
{
  "project_id": "PROJECT001",
  "migration_scope": "full",
  "additional_context": null
}
```

`migration_scope` is one of `full`, `mainframe_analysis`, `rule_extraction`,
`code_generation` (default `full`).

### Response

`MainframeMigrationResponse`

```json
{
  "project_id": "PROJECT001",
  "migration_id": "uuid",
  "timestamp": "2026-03-25T00:00:00Z",
  "mainframe_analysis": {
    "programs_analyzed": 340,
    "jcl_jobs_analyzed": 125,
    "copybooks_found": 0,
    "total_lines": 0,
    "complexity_level": "high",
    "dependencies": ["DB2", "CICS", "IMS"],
    "risks": ["Complex CICS transaction flows"]
  },
  "business_rules": null,
  "cloud_code": null,
  "summary": "High-complexity mainframe with 340 programs.",
  "raw_analysis": {
    "mainframe_analyzer": {"agent": "mainframe_analyzer", "analysis": "..."},
    "business_rule_extractor": {"agent": "business_rule_extractor", "analysis": "..."},
    "cloud_code_generator": {"agent": "cloud_code_generator", "analysis": "..."}
  }
}
```

`business_rules: null` and `cloud_code: null` are not an artifact of this example — that is
what every invocation returns. The rule extraction and code generation findings are only
available as unparsed prose under `raw_analysis`.

## Not Implemented

- **`business_rules` and `cloud_code` are never assembled.** In both
  `langchain_langgraph/orchestrator.py` and `strands/orchestrator.py`, the response assembly
  initializes `mainframe_analysis = business_rules = cloud_code = None` and then assigns only
  `mainframe_analysis`. `BusinessRuleResult` and `CloudCodeResult` are imported in both files
  and never constructed. Every field they would carry — `rules_extracted`,
  `validation_rules`, `computational_formulas`, `extraction_confidence`,
  `manual_review_items`, `files_generated`, `target_language`,
  `generation_quality_score`, `functional_equivalence_score`, `services_mapped` — is therefore
  unreachable through the typed response. The LangGraph synthesis schema does request four of
  those values (`rules_extracted`, `extraction_confidence`, `files_generated`,
  `generation_quality_score`, `services_mapped`), so the model is asked for them and the
  answers are then discarded.
- **No code is generated and no rules are persisted.** Covered in the Overview.
- **`copybooks_found` and `total_lines` are never populated.** Both are declared on
  `MainframeAnalysisResult`, absent from the synthesis schema, and omitted from the
  construction call. Always `0`.
- **`functional_equivalence_score` and `target_language` are not even requested.** Beyond
  being unreachable via the `null` `cloud_code` block, neither appears in the LangGraph
  synthesis schema, so the orchestrator never asks for them.
- **A failed structured-output call loses everything but the summary.** On the LangGraph
  exception path `structured` becomes `{"summary": ...}`, which has no `complexity_level`, so
  `mainframe_analysis` also falls to `None` and the response carries nothing but prose.
- **The Strands arm requests no schema.** Described under Synthesis above. Its
  `extract_json` call is parsing a response that was never asked to be JSON, so
  `mainframe_analysis` being populated at all is incidental on that arm.
- **The settings class is inert.** `MainframeMigrationSettings` and
  `get_mainframe_migration_settings()` are never called anywhere in the repository.
  `extraction_confidence_threshold`, `code_generation_quality_target` and
  `max_analysis_time_seconds` are not enforced by any code path.
- **Per-agent model settings are not wired.** `mainframe_analyzer_model`,
  `business_rule_extractor_model` and `cloud_code_generator_model` are never read. The base
  framework resolves the model from `settings.bedrock_model_id` /
  `effective_bedrock_model_id`, and no agent class sets `model_id`, so all three agents use
  the shared platform model.

## Related Documentation

- [FSI Foundry Overview](../../../README.md)
- [Architecture Patterns](../../foundations/architecture/architecture_patterns.md)
- [Deployment Guide](../../foundations/deployment/deployment_patterns.md)
