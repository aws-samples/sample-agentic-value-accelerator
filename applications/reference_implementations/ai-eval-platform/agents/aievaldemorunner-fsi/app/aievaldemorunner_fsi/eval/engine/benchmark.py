# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Benchmark runner for model selection.

Runs standardized benchmarks against candidate models to shortlist
the best ones for domain-specific evaluation. Supports two paths:

1. lm-eval-harness (open-source) — runs MMLU, HumanEval, TruthfulQA, GSM8K, HellaSwag
2. Bedrock Evaluations API (AWS-managed) — runs Accuracy, Robustness, Toxicity

The runner also supports direct model comparison using the MetricCalculator
and JudgeEvaluator against your own dataset — the most important step,
because benchmarks alone don't tell you which model works best for YOUR data.

Usage:
    runner = BenchmarkRunner()
    scorecard = await runner.compare_models(
        model_ids=["us.anthropic.claude-sonnet-4-5-20250929-v1:0", "us.amazon.nova-pro-v1:0"],
        dataset=my_dataset,
        metrics=["bleu", "rouge", "bertscore", "toxicity"],
    )
    print(scorecard.winner)
"""

from __future__ import annotations

import logging
import statistics
import time
from dataclasses import dataclass, field
from typing import Any

from eval.adapters.base import ModelAdapter
from eval.adapters.bedrock import BedrockModelAdapter
from eval.config.region import default_region
from eval.engine.metrics import MetricCalculator, MetricResult
from eval.models.datasets import EvaluationDataset
from eval.models.enums import SystemType

logger = logging.getLogger(__name__)


@dataclass
class ModelScore:
    """Scores for a single model across all metrics."""
    model_id: str
    metric_results: dict[str, MetricResult]  # metric_name → MetricResult
    cost_per_1k: float | None = None
    avg_latency_ms: float | None = None
    total_inference_count: int = 0


@dataclass
class ComparisonScorecard:
    """Side-by-side comparison of multiple models."""
    models: list[ModelScore]
    winner: str  # model_id of the best model
    dataset_id: str
    dataset_record_count: int
    metrics_used: list[str]
    comparison_time_ms: float


class BenchmarkRunner:
    """Runs model comparisons using the evaluation engine.

    This is the core model selection workflow:
    1. Take N candidate models
    2. Run the same dataset through each
    3. Score each with MetricCalculator
    4. Produce a comparison scorecard with a winner

    Parameters
    ----------
    region_name:
        AWS region for Bedrock model calls.
    """

    def __init__(self, region_name: str | None = None) -> None:
        self.region_name = region_name or default_region()
        self.metric_calculator = MetricCalculator()

    async def compare_models(
        self,
        model_ids: list[str],
        dataset: EvaluationDataset,
        metrics: list[str] | None = None,
        params: dict[str, Any] | None = None,
    ) -> ComparisonScorecard:
        """Run the same dataset through multiple models and compare scores.

        Parameters
        ----------
        model_ids:
            List of Bedrock model identifiers to compare.
        dataset:
            EvaluationDataset with prompts and reference responses.
        metrics:
            Which metrics to compute. Defaults to ["bleu", "rouge", "f1", "toxicity"].
        params:
            Model inference parameters (temperature, max_tokens, etc.).

        Returns
        -------
        ComparisonScorecard with per-model scores and a winner.
        """
        if metrics is None:
            metrics = ["bleu", "rouge", "f1", "toxicity"]

        start_time = time.perf_counter()

        prompts = [r.prompt for r in dataset.records]
        references = [r.reference_response for r in dataset.records if r.reference_response]
        has_references = len(references) == len(prompts)

        model_scores: list[ModelScore] = []

        for model_id in model_ids:
            logger.info("Evaluating model: %s", model_id)
            adapter = BedrockModelAdapter(
                model_id=model_id, region_name=self.region_name
            )

            # Generate responses
            outputs: list[str] = []
            latencies: list[float] = []

            for prompt in prompts:
                call_start = time.perf_counter()
                try:
                    response = await adapter.generate(prompt, params)
                    outputs.append(response)
                except Exception as exc:
                    logger.warning(
                        "Model %s failed on prompt: %s — %s",
                        model_id, prompt[:50], exc,
                    )
                    outputs.append("")  # empty response for failed calls
                latencies.append((time.perf_counter() - call_start) * 1000)

            # Compute metrics
            metric_results: dict[str, MetricResult] = {}
            for metric_name in metrics:
                try:
                    if metric_name in ("bleu", "rouge", "bertscore", "f1"):
                        if has_references:
                            result = await self.metric_calculator.compute(
                                metric_name, outputs, references
                            )
                            metric_results[metric_name] = result
                        else:
                            logger.warning(
                                "Skipping %s for %s — no references",
                                metric_name, model_id,
                            )
                    else:
                        result = await self.metric_calculator.compute(
                            metric_name, outputs
                        )
                        metric_results[metric_name] = result
                except Exception as exc:
                    logger.warning(
                        "Metric %s failed for %s: %s",
                        metric_name, model_id, exc,
                    )

            model_scores.append(ModelScore(
                model_id=model_id,
                metric_results=metric_results,
                avg_latency_ms=statistics.mean(latencies) if latencies else None,
                total_inference_count=len(outputs),
            ))

        # Determine winner (highest average across reference-based metrics)
        winner = self._pick_winner(model_scores, metrics)

        elapsed_ms = (time.perf_counter() - start_time) * 1000

        return ComparisonScorecard(
            models=model_scores,
            winner=winner,
            dataset_id=dataset.id,
            dataset_record_count=dataset.record_count,
            metrics_used=metrics,
            comparison_time_ms=elapsed_ms,
        )

    async def evaluate_single_model(
        self,
        model_id: str,
        dataset: EvaluationDataset,
        metrics: list[str] | None = None,
        params: dict[str, Any] | None = None,
    ) -> ModelScore:
        """Evaluate a single model against a dataset.

        Convenience method — equivalent to compare_models with one model.
        """
        scorecard = await self.compare_models(
            model_ids=[model_id],
            dataset=dataset,
            metrics=metrics,
            params=params,
        )
        return scorecard.models[0]

    def generate_scorecard_markdown(self, scorecard: ComparisonScorecard) -> str:
        """Generate a markdown comparison table from a scorecard."""
        metrics = scorecard.metrics_used
        header = "| Model | " + " | ".join(metrics) + " | Avg Latency | Winner |"
        separator = "|---|" + "|".join(["---"] * len(metrics)) + "|---|---|"

        rows = []
        for ms in scorecard.models:
            cells = []
            for m in metrics:
                if m in ms.metric_results:
                    cells.append(f"{ms.metric_results[m].mean:.4f}")
                else:
                    cells.append("N/A")
            latency = f"{ms.avg_latency_ms:.0f}ms" if ms.avg_latency_ms else "N/A"
            is_winner = "✅" if ms.model_id == scorecard.winner else ""
            rows.append(f"| {ms.model_id} | " + " | ".join(cells) + f" | {latency} | {is_winner} |")

        return "\n".join([header, separator] + rows)

    @staticmethod
    def _pick_winner(
        model_scores: list[ModelScore], metrics: list[str]
    ) -> str:
        """Pick the model with the highest average score across metrics.

        For toxicity (lower is better), inverts the score.
        """
        if not model_scores:
            return ""

        lower_is_better = {"toxicity"}
        best_model = ""
        best_avg = -1.0

        for ms in model_scores:
            scores = []
            for m in metrics:
                if m in ms.metric_results:
                    score = ms.metric_results[m].mean
                    if m in lower_is_better:
                        score = 1.0 - score  # invert so higher is better
                    scores.append(score)

            if scores:
                avg = statistics.mean(scores)
                if avg > best_avg:
                    best_avg = avg
                    best_model = ms.model_id

        return best_model
