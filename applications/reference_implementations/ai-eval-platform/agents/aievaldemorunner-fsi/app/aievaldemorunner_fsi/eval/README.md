# Evaluation Engine

This directory contains the evaluation logic that `aievaldemorunner-fsi/main.py`
imports and calls during each evaluation phase. It is not a standalone package or
a reusable library — it is the sample's implementation, kept in its own modules
so each phase is easy to read in isolation. It ships inside the runner's
container image.

## Structure

```
eval/
├── __init__.py
├── adapters/          # Framework adapters (invoke the system under test)
│   ├── base.py                       # Base adapter interface
│   ├── agent_base.py                 # Single-agent adapter base
│   ├── multi_agent_base.py           # Multi-agent adapter base
│   ├── bedrock.py                    # Bedrock model adapter + model/pricing registry
│   ├── strands_adapter.py            # Strands single-agent adapter
│   └── strands_multi_agent_adapter.py # Strands multi-agent adapter
├── engine/            # Core evaluation logic
│   ├── metrics.py            # BLEU, ROUGE, F1, BERTScore, toxicity
│   ├── judge.py              # LLM-as-Judge (relevance, correctness, helpfulness)
│   ├── judge_deepeval.py     # DeepEval wrapper
│   ├── rag.py                # Custom RAG evaluator (faithfulness, relevance)
│   ├── rag_ragas.py          # RAGAS wrapper
│   ├── promptfoo_eval.py     # Promptfoo wrapper (Node.js subprocess)
│   ├── agent_eval.py         # Agent trajectory scoring
│   ├── multi_agent_eval.py   # Multi-agent coordination scoring
│   ├── bedrock_eval.py       # Bedrock model-quality evaluation
│   ├── bedrock_guardrails.py # Safety checks via Bedrock Guardrails
│   ├── benchmark.py          # Multi-model comparison run
│   ├── human_eval.py         # Human-in-the-loop review hooks
│   ├── lm_eval_harness.py    # lm-evaluation-harness wrapper
│   ├── cicd_gate.py          # Pass/fail gate helper (see CI/CD note below)
│   └── orchestrator.py       # Runs the phases end-to-end
├── models/            # Pydantic data models (shapes, not ML models)
│   ├── config.py
│   ├── datasets.py
│   ├── enums.py
│   ├── results.py
│   └── trajectories.py
├── datasets/          # Dataset loader + sample data
│   ├── loader.py
│   └── samples/       # Sample JSONL datasets (model QA, RAG, agent, multi-agent)
├── regression/        # Baseline comparison + regression detection
│   ├── baseline.py
│   ├── detector.py
│   └── alerts.py
├── storage/           # Result persistence
│   ├── base.py
│   ├── sqlite_store.py
│   └── report.py
├── telemetry/         # Span export, plus reading trajectories back out of traces
│   ├── setup.py              # OTEL exporter wiring (off unless an endpoint is set)
│   ├── decorators.py         # Tracing decorators (trace_eval, trace_model_call, …)
│   ├── remote_agent.py       # Invoke a deployed agent with a caller-generated
│   │                         #   W3C traceparent, so the evaluator controls which
│   │                         #   trace the agent is judged on
│   └── trace_trajectory.py   # Rebuild the agent's trajectory from its spans
│                             #   rather than from the agent's own response
└── config/            # Sample run configuration
    └── sample.yaml
```

## How It Works

There is no service and no CLI here. `main.py` imports these modules directly
and calls them as it walks through the phases:

```python
from eval.engine.metrics import MetricCalculator
from eval.engine.judge import JudgeEvaluator
from eval.engine.rag_ragas import RagasEvaluator
from eval.engine.agent_eval import AgentEvaluator
from eval.engine.multi_agent_eval import MultiAgentEvaluator
```

## Bundling

The runner's Dockerfile copies this directory into the container image at build time:

```dockerfile
COPY eval/ /app/eval/
```

## Note on CI/CD

`engine/cicd_gate.py` provides a helper to turn phase results into a pass/fail
decision, so you can gate a release on evaluation scores. This sample does
**not** include a wired-up CI/CD pipeline — integrating the gate into a
deployment workflow (for example AWS CodePipeline or AWS Step Functions) is
left as an extension.
