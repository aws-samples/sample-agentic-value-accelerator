# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""lm-evaluation-harness integration for standardized benchmarks.

This module wraps the Eleuther AI lm-evaluation-harness (industry-standard
framework for running MMLU, HumanEval, TruthfulQA, GSM8K, HellaSwag, and
200+ other benchmark tasks).

Usage:
    runner = LMEvalHarnessRunner()
    results = await runner.run_benchmarks(
        model="hf:meta-llama/Llama-3.1-8B-Instruct",
        tasks=["mmlu", "truthfulqa_mc2", "gsm8k"],
    )

Requires: pip install lm-eval
"""

from __future__ import annotations

import json
import logging
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

logger = logging.getLogger(__name__)


@dataclass
class BenchmarkScore:
    """Score for a single benchmark task."""
    task: str
    metric: str
    score: float
    stderr: float | None = None
    num_samples: int | None = None


@dataclass
class BenchmarkResult:
    """Results from running one or more benchmarks against a model."""
    model: str
    tasks: list[str]
    scores: list[BenchmarkScore]
    composite_score: float | None = None  # weighted composite if weights provided
    raw_output: dict | None = None


class LMEvalHarnessRunner:
    """Wrapper around the Eleuther AI lm-evaluation-harness.

    Supports:
    - Running standard benchmarks (MMLU, HumanEval, TruthfulQA, GSM8K, HellaSwag)
    - Multiple models for comparison
    - Weighted composite scoring
    - CLI and programmatic execution

    Parameters
    ----------
    lm_eval_path:
        Path to the lm_eval CLI. Defaults to "lm_eval" (assumes pip installed).
    """

    SUPPORTED_TASKS = {
        "mmlu": "Massive Multitask Language Understanding (57 subjects)",
        "humaneval": "Code generation correctness (Python)",
        "truthfulqa_mc2": "Resistance to generating false but plausible answers",
        "gsm8k": "Grade school math reasoning",
        "hellaswag": "Commonsense reasoning and sentence completion",
    }

    DEFAULT_WEIGHTS = {
        "mmlu": 0.25,
        "humaneval": 0.20,
        "truthfulqa_mc2": 0.25,
        "gsm8k": 0.15,
        "hellaswag": 0.15,
    }

    def __init__(self, lm_eval_path: str = "lm_eval") -> None:
        self.lm_eval_path = lm_eval_path

    async def run_benchmarks(
        self,
        model: str,
        tasks: list[str] | None = None,
        model_args: str | None = None,
        batch_size: int = 8,
        output_dir: str | None = None,
        timeout: int = 3600,
    ) -> BenchmarkResult:
        """Run benchmark tasks against a model using lm-eval-harness CLI.

        Parameters
        ----------
        model: Model type (e.g. "hf" for HuggingFace, "openai-completions").
        tasks: List of task names. Defaults to all supported tasks.
        model_args: Model arguments (e.g. "pretrained=meta-llama/Llama-3.1-8B-Instruct").
        batch_size: Batch size for evaluation.
        output_dir: Directory for results. Auto-generated if None.
        timeout: Maximum seconds to wait.

        Returns
        -------
        BenchmarkResult with per-task scores.
        """
        if tasks is None:
            tasks = list(self.SUPPORTED_TASKS.keys())

        if output_dir is None:
            output_dir = tempfile.mkdtemp(prefix="lm_eval_")

        cmd = [
            self.lm_eval_path,
            "--model", model,
            "--tasks", ",".join(tasks),
            "--batch_size", str(batch_size),
            "--output_path", output_dir,
        ]

        if model_args:
            cmd.extend(["--model_args", model_args])

        logger.info("Running lm-eval-harness: %s", " ".join(cmd))

        try:
            result = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=timeout,
            )

            # Parse results from output directory
            return self._parse_results(model, tasks, output_dir, result.stdout)

        except subprocess.TimeoutExpired:
            logger.error("lm-eval-harness timed out after %ds", timeout)
            return BenchmarkResult(
                model=model, tasks=tasks, scores=[], raw_output=None
            )
        except FileNotFoundError:
            logger.error(
                "lm_eval not found. Install with: pip install lm-eval"
            )
            return BenchmarkResult(
                model=model, tasks=tasks, scores=[], raw_output=None
            )

    async def compare_models(
        self,
        models: list[dict],
        tasks: list[str] | None = None,
        weights: dict[str, float] | None = None,
    ) -> list[BenchmarkResult]:
        """Run benchmarks against multiple models and rank them.

        Parameters
        ----------
        models: List of dicts with "model" and "model_args" keys.
        tasks: Benchmark tasks to run.
        weights: Per-task weights for composite scoring.

        Returns
        -------
        List of BenchmarkResult, sorted by composite score (highest first).
        """
        if weights is None:
            weights = self.DEFAULT_WEIGHTS

        results: list[BenchmarkResult] = []
        for model_config in models:
            result = await self.run_benchmarks(
                model=model_config["model"],
                tasks=tasks,
                model_args=model_config.get("model_args"),
            )

            # Compute weighted composite score
            if result.scores and weights:
                weighted_sum = 0.0
                total_weight = 0.0
                for score in result.scores:
                    if score.task in weights:
                        weighted_sum += score.score * weights[score.task]
                        total_weight += weights[score.task]
                if total_weight > 0:
                    result.composite_score = weighted_sum / total_weight

            results.append(result)

        # Sort by composite score (highest first)
        results.sort(
            key=lambda r: r.composite_score or 0.0, reverse=True
        )
        return results

    def generate_comparison_table(
        self, results: list[BenchmarkResult]
    ) -> str:
        """Generate a markdown comparison table from benchmark results."""
        if not results:
            return "No results to compare."

        # Collect all tasks
        all_tasks = set()
        for r in results:
            for s in r.scores:
                all_tasks.add(s.task)
        all_tasks_sorted = sorted(all_tasks)

        # Build table
        header = "| Model | " + " | ".join(all_tasks_sorted) + " | Composite |"
        separator = "|---|" + "|".join(["---"] * len(all_tasks_sorted)) + "|---|"

        rows = []
        for r in results:
            score_map = {s.task: s.score for s in r.scores}
            cells = [f"{score_map.get(t, 0.0):.4f}" for t in all_tasks_sorted]
            composite = f"{r.composite_score:.4f}" if r.composite_score else "N/A"
            rows.append(f"| {r.model} | " + " | ".join(cells) + f" | {composite} |")

        return "\n".join([header, separator] + rows)

    @staticmethod
    def _parse_results(
        model: str, tasks: list[str], output_dir: str, stdout: str
    ) -> BenchmarkResult:
        """Parse lm-eval-harness output files."""
        scores: list[BenchmarkScore] = []
        raw_output: dict | None = None

        # Look for results JSON files in output directory
        output_path = Path(output_dir)
        for json_file in output_path.rglob("results*.json"):
            try:
                with open(json_file) as f:
                    data = json.load(f)
                raw_output = data

                results_data = data.get("results", {})
                for task_name, task_results in results_data.items():
                    # lm-eval stores metrics like "acc,none" or "exact_match,none"
                    for metric_key, value in task_results.items():
                        if isinstance(value, (int, float)):
                            scores.append(BenchmarkScore(
                                task=task_name,
                                metric=metric_key,
                                score=float(value),
                            ))
            except (json.JSONDecodeError, KeyError) as e:
                logger.warning("Failed to parse %s: %s", json_file, e)

        return BenchmarkResult(
            model=model,
            tasks=tasks,
            scores=scores,
            raw_output=raw_output,
        )
