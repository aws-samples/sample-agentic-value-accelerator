# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Evaluation engine components.

Provides both custom implementations and industry-standard tool integrations:

Custom (always available):
- MetricCalculator: BLEU, ROUGE, BERTScore, F1, toxicity
- JudgeEvaluator: Custom LLM-as-judge with JSON parsing
- RAGEvaluator: Custom RAG evaluation with judge prompts
- AgentEvaluator: Single-agent trajectory evaluation
- MultiAgentEvaluator: Multi-agent coordination evaluation

Industry-standard integrations (require additional packages):
- RagasEvaluator: RAGAS library for RAG evaluation (pip install ragas)
- DeepEvalJudge: DeepEval for LLM testing (pip install deepeval)
- BedrockEvaluator: AWS Bedrock Evaluations API
- BedrockGuardrails: AWS Bedrock Guardrails API
- PromptfooEvaluator: Promptfoo for prompt testing (requires npx)
- LMEvalHarnessRunner: lm-eval-harness for benchmarks (pip install lm-eval)
"""

# Custom implementations (always available)
from .agent_eval import AgentBatchResult, AgentEvaluator
from .benchmark import BenchmarkRunner, ComparisonScorecard, ModelScore
from .cicd_gate import CICDGate, GateResult
from .human_eval import HumanEvalManager, ReviewPackage, AgreementResult, HumanEvalResult
from .judge import JudgeBatchResult, JudgeEvaluator, JudgeResult
from .metrics import MetricCalculator, MetricResult
from .multi_agent_eval import MultiAgentBatchResult, MultiAgentEvaluator
from .orchestrator import JobOrchestrator, PhaseResult
from .rag import RAGBatchResult, RAGEvalResult, RAGEvaluator

# Industry-standard integrations
from .rag_ragas import RagasConfig, RagasEvaluator
from .judge_deepeval import DeepEvalConfig, DeepEvalJudge
from .bedrock_eval import BedrockEvalConfig, BedrockEvaluator
from .bedrock_guardrails import BedrockGuardrails, GuardrailResult, GuardrailScorecard
from .promptfoo_eval import PromptfooEvaluator, PromptfooTestCase, PromptfooResult
from .lm_eval_harness import LMEvalHarnessRunner, BenchmarkResult, BenchmarkScore

__all__ = [
    # Custom implementations
    "AgentBatchResult",
    "AgentEvaluator",
    "BenchmarkRunner",
    "CICDGate",
    "ComparisonScorecard",
    "GateResult",
    "ModelScore",
    "HumanEvalManager",
    "ReviewPackage",
    "AgreementResult",
    "HumanEvalResult",
    "JudgeBatchResult",
    "JudgeEvaluator",
    "JudgeResult",
    "JobOrchestrator",
    "MetricCalculator",
    "MetricResult",
    "MultiAgentBatchResult",
    "MultiAgentEvaluator",
    "PhaseResult",
    "RAGBatchResult",
    "RAGEvalResult",
    "RAGEvaluator",
    # RAGAS integration
    "RagasConfig",
    "RagasEvaluator",
    # DeepEval integration
    "DeepEvalConfig",
    "DeepEvalJudge",
    # Bedrock Evaluations API
    "BedrockEvalConfig",
    "BedrockEvaluator",
    # Bedrock Guardrails
    "BedrockGuardrails",
    "GuardrailResult",
    "GuardrailScorecard",
    # Promptfoo
    "PromptfooEvaluator",
    "PromptfooTestCase",
    "PromptfooResult",
    # lm-eval-harness
    "LMEvalHarnessRunner",
    "BenchmarkResult",
    "BenchmarkScore",
]
