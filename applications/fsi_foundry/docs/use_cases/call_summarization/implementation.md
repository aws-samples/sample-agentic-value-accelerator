# Call Summarization Use Case

## Overview

The Call Summarization application turns banking customer service call transcripts into structured summaries. Two agents run over the same transcript: one extracts key points with confidence scores and a call outcome, the other writes an executive summary with action items and a sentiment assessment. An orchestrator LLM synthesizes both into a single combined summary.

Both agents are LLM-only. Their sole tool is `s3_retriever_tool`, so every number they emit (including each key point's `confidence`) is produced by the model from the transcript text, not measured.

## Architecture

```mermaid
graph TB
    Start[Call Transcript] --> Router{summarization_type}
    Router -->|full| Parallel[Parallel Assessment]
    Router -->|key_points_only| Extractor[Key Point Extractor]
    Router -->|summary_only| Generator[Summary Generator]
    Parallel --> Extractor
    Parallel --> Generator
    Extractor --> Synth[Synthesize]
    Generator --> Synth
    Synth --> Final[Summarization Response]
```

Two framework implementations exist under `src/`, selected by the `AGENT_FRAMEWORK`
environment variable (`langchain_langgraph` is the default; `strands` is the alternative).
Both expose the same `run_call_summarization(request)` entry point and the same models.
The LangGraph arm uses a compiled `StateGraph` with a conditional entry point; the Strands
arm calls `run_parallel` / `run_agent` directly. The agent prompts and tool sets are
identical between the two.

## Agents

### Key Point Extractor

Identifies discussion topics and extracts key points from the transcript:
- Topic identification and per-point detail extraction
- Confidence score per key point (model-assigned, 0.0-1.0)
- Call outcome classification (resolved, escalated, follow_up, unresolved)
- Topics discussed list

Tool: `s3_retriever_tool` (`data_type='profile'`). Temperature 0.1.

### Summary Generator

Writes the narrative summary and tracks follow-up:
- Executive summary (the 500-character cap is prose guidance in the system prompt only)
- Action item extraction
- Customer sentiment assessment (positive, neutral, negative)

Tool: `s3_retriever_tool` (`data_type='profile'`). Temperature 0.1.

### Synthesis

The orchestrator requests structured output against a schema covering key points, call
outcome, topics discussed, executive summary, action items, customer sentiment and an
overall summary. If structured output raises, both arms fall back to free-text generation
and then recover JSON from the response: the LangGraph arm with a `re.search(r'\{[\s\S]*\}')`
match, the Strands arm with `extract_json`. If that also fails, `overall_summary` carries the
raw model text and `key_points` / `summary` stay `None`.

## Deployment

```bash
USE_CASE_ID=call_summarization FRAMEWORK=langchain_langgraph ./scripts/deploy/full/deploy_agentcore.sh
```

## Testing

```bash
./scripts/use_cases/call_summarization/test/test_agentcore.sh
```

The script invokes the deployed runtime four times: `full`, `key_points_only`,
`summary_only`, and an invalid-id case. All four send `"call_id":"CALL001"` — see the
Sample Data note below, because no object exists under that id.

## Sample Data

Located at `data/samples/call_summarization/`

| Directory | `call_id` field | Description |
|-----------|-----------------|-------------|
| SUM001 | CALL001 | Inbound mortgage application status call, with transcript, resolution status, follow-up actions and compliance flags |

The directory name and the `call_id` inside the file disagree, and the directory name is the
one that matters. `S3Retriever` builds its key as `{data_prefix}/{customer_id}/profile.json`,
so a request for `CALL001` resolves to `samples/call_summarization/CALL001/profile.json`,
which does not exist; the only profile on disk is under `SUM001`. The test script and the
use-case README both use `CALL001`.

## API Reference

### Request

`SummarizationRequest`

```json
{
  "call_id": "SUM001",
  "summarization_type": "full",
  "additional_context": null
}
```

`summarization_type` is one of `full`, `key_points_only`, `summary_only` (default `full`).

### Response

`SummarizationResponse`

```json
{
  "call_id": "SUM001",
  "summarization_id": "uuid",
  "timestamp": "2026-03-25T00:00:00Z",
  "key_points": {
    "key_points": [
      {"topic": "Mortgage Status", "detail": "Application in underwriting review", "confidence": 0.92}
    ],
    "call_outcome": "resolved",
    "topics_discussed": ["mortgage application", "documentation requirements"]
  },
  "summary": {
    "executive_summary": "Customer called regarding mortgage application status.",
    "action_items": ["Submit last 2 pay stubs by Friday"],
    "customer_sentiment": "neutral",
    "audience_level": "manager"
  },
  "overall_summary": "Routine mortgage inquiry resolved with clear next steps.",
  "raw_analysis": {"key_points": {}, "summary": {}}
}
```

`key_points` is populated only when the synthesis returns a non-empty `key_points` list, and
`summary` only when it returns a non-empty `executive_summary`; otherwise each is `null`.
Both are also `null` for the mode that did not run.

## Not Implemented

These are gaps in the current code, recorded so the doc does not imply more than exists.

- **`audience_level` is never set.** `SummaryResult.audience_level` exists and the agent
  prompt asks for it, but the field is absent from the synthesis schema and from the
  `SummaryResult(...)` construction in both frameworks. It is always the model default,
  `"manager"`. The `AudienceLevel` enum is declared in `models.py` and referenced nowhere.
- **`OutcomeType` is unused.** `call_outcome` is typed as a plain `str` with default
  `"resolved"`, so the enum does not constrain it and any string the model returns is
  accepted unvalidated.
- **The settings class is inert.** `CallSummarizationSettings` and
  `get_call_summarization_settings()` are defined but never called anywhere in the
  repository. `max_summary_length`, `key_point_confidence_threshold` and `min_key_points` are
  therefore not enforced by any code path. No code filters key points by confidence and no
  code requires a minimum count.
- **Per-agent model settings are not wired.** `key_point_extractor_model` and
  `summary_generator_model` are never read. The base framework resolves the model as
  `self.config.model_id or settings.bedrock_model_id or settings.effective_bedrock_model_id`,
  and neither agent class sets `model_id`, so both agents use the shared platform model
  rather than the per-agent value in `config.py`.
- **Sample data id mismatch.** Described under Sample Data above. Requesting the id used by
  the README and the test script will not find a profile.

## Related Documentation

- [FSI Foundry Overview](../../../README.md)
- [Architecture Patterns](../../foundations/architecture/architecture_patterns.md)
- [Deployment Guide](../../foundations/deployment/deployment_patterns.md)
