# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""LLM-as-Judge evaluator for scoring AI outputs on qualitative dimensions.

Uses a secondary LLM (via a ModelAdapter) to score model/agent outputs on
configurable dimensions such as relevance, correctness, helpfulness, coherence,
goal_drift, reasoning_quality, and role_adherence.
"""

from __future__ import annotations

import json
import statistics
from dataclasses import dataclass, field

from eval.adapters.base import ModelAdapter

# ---------------------------------------------------------------------------
# Result dataclasses
# ---------------------------------------------------------------------------


@dataclass
class JudgeResult:
    """Per-sample judge evaluation result."""

    scores: dict[str, float]       # dimension → score
    explanations: dict[str, str]   # dimension → explanation text


@dataclass
class JudgeBatchResult:
    """Batch judge evaluation result with per-sample and aggregate scores."""

    per_sample: list[JudgeResult]
    aggregates: dict[str, dict]    # dimension → {"mean": x, "median": x, "std_dev": x}


# ---------------------------------------------------------------------------
# Dimension definitions
# ---------------------------------------------------------------------------

# Quality dimensions scored 1-5
QUALITY_DIMENSIONS = frozenset({"relevance", "correctness", "helpfulness", "coherence"})

# Agent dimensions scored 0.0-1.0
AGENT_DIMENSIONS = frozenset({"goal_drift", "reasoning_quality", "role_adherence"})

ALL_DIMENSIONS = QUALITY_DIMENSIONS | AGENT_DIMENSIONS


# ---------------------------------------------------------------------------
# JudgeEvaluator
# ---------------------------------------------------------------------------


class JudgeEvaluator:
    """Uses a secondary LLM to score outputs on qualitative dimensions.

    Parameters
    ----------
    judge_adapter:
        A ``ModelAdapter`` instance used as the judge (e.g. ``BedrockModelAdapter``).
    dimensions:
        List of dimensions to score (e.g. ``["relevance", "correctness"]``).
    """

    def __init__(self, judge_adapter: ModelAdapter, dimensions: list[str]) -> None:
        self.judge_adapter = judge_adapter
        self.dimensions = dimensions

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    async def evaluate(
        self,
        prompt: str,
        output: str,
        reference: str | None = None,
        rubric: str | None = None,
        context: dict | None = None,
    ) -> JudgeResult:
        """Score a single output on all configured dimensions."""
        judge_prompt = self._build_prompt(prompt, output, reference, rubric, context)
        return await self._evaluate_with_retry(judge_prompt)

    async def evaluate_batch(
        self,
        prompts: list[str],
        outputs: list[str],
        references: list[str] | None = None,
        rubric: str | None = None,
    ) -> JudgeBatchResult:
        """Score multiple outputs and return per-sample + aggregate scores."""
        per_sample: list[JudgeResult] = []

        for i, (prompt, output) in enumerate(zip(prompts, outputs)):
            reference = references[i] if references else None
            result = await self.evaluate(prompt, output, reference, rubric)
            per_sample.append(result)

        aggregates = self._compute_aggregates(per_sample)
        return JudgeBatchResult(per_sample=per_sample, aggregates=aggregates)

    # ------------------------------------------------------------------
    # Prompt building
    # ------------------------------------------------------------------

    def _build_prompt(
        self,
        prompt: str,
        output: str,
        reference: str | None = None,
        rubric: str | None = None,
        context: dict | None = None,
    ) -> str:
        """Build the judge prompt from the template."""
        dimensions_str = ", ".join(self.dimensions)

        quality_dims = [d for d in self.dimensions if d in QUALITY_DIMENSIONS]
        agent_dims = [d for d in self.dimensions if d in AGENT_DIMENSIONS]

        parts: list[str] = [
            f"You are an expert AI evaluator. Score the following AI response on these dimensions: {dimensions_str}.",
            "",
            f"User Question: {prompt}",
        ]

        if reference:
            parts.append(f"Expected Answer: {reference}")

        parts.append(f"AI Response: {output}")

        if rubric:
            parts.append(f"Scoring Rubric: {rubric}")

        if context:
            parts.append(f"Additional Context: {json.dumps(context)}")

        parts.append("")
        parts.append("For each dimension, provide a score and a brief explanation.")

        if quality_dims:
            parts.append(
                f"{', '.join(quality_dims)}: Score 1-5 (1=poor, 5=excellent)"
            )

        if agent_dims:
            parts.append(f"{', '.join(agent_dims)}: Score 0.0-1.0")

        parts.append("")
        parts.append("Return ONLY valid JSON in this exact format:")

        example_entries: list[str] = []
        for dim in self.dimensions:
            example_entries.append(f'"{dim}": {{"score": N, "explanation": "..."}}')
        example_json = "{" + ", ".join(example_entries) + "}"
        parts.append(example_json)

        return "\n".join(parts)

    def _build_retry_prompt(self, original_prompt: str) -> str:
        """Build a clarified retry prompt asking for valid JSON only."""
        return (
            "Your previous response could not be parsed as valid JSON. "
            "Please respond with ONLY valid JSON, no additional text.\n\n"
            + original_prompt
        )

    # ------------------------------------------------------------------
    # Evaluation with retry
    # ------------------------------------------------------------------

    async def _evaluate_with_retry(self, judge_prompt: str) -> JudgeResult:
        """Call the judge, parse the response. Retry once on parse failure."""
        # First attempt
        response = await self.judge_adapter.generate(judge_prompt)
        result = self._parse_response(response)
        if result is not None:
            return result

        # Retry with clarified prompt
        retry_prompt = self._build_retry_prompt(judge_prompt)
        response = await self.judge_adapter.generate(retry_prompt)
        result = self._parse_response(response)
        if result is not None:
            return result

        # Both attempts failed — mark as unevaluated
        return self._unevaluated_result()

    # ------------------------------------------------------------------
    # Response parsing
    # ------------------------------------------------------------------

    def _parse_response(self, response: str) -> JudgeResult | None:
        """Parse the judge response JSON into a JudgeResult.

        Returns ``None`` if parsing fails.
        """
        try:
            # Try to extract JSON from the response (handle markdown fences)
            json_str = self._extract_json(response)
            data = json.loads(json_str)

            if not isinstance(data, dict):
                return None

            scores: dict[str, float] = {}
            explanations: dict[str, str] = {}

            for dim in self.dimensions:
                if dim not in data:
                    return None

                dim_data = data[dim]
                if not isinstance(dim_data, dict):
                    return None
                if "score" not in dim_data or "explanation" not in dim_data:
                    return None

                score = float(dim_data["score"])
                explanation = str(dim_data["explanation"])

                # Validate score ranges
                if dim in QUALITY_DIMENSIONS:
                    if not (1 <= score <= 5):
                        return None
                elif dim in AGENT_DIMENSIONS:
                    if not (0.0 <= score <= 1.0):
                        return None

                scores[dim] = score
                explanations[dim] = explanation

            return JudgeResult(scores=scores, explanations=explanations)

        except (json.JSONDecodeError, ValueError, TypeError, KeyError):
            return None

    @staticmethod
    def _extract_json(text: str) -> str:
        """Extract JSON from text that may contain markdown code fences."""
        text = text.strip()

        # Handle ```json ... ``` fences
        if text.startswith("```"):
            lines = text.split("\n")
            # Remove first line (```json) and last line (```)
            json_lines = []
            for line in lines[1:]:
                if line.strip() == "```":
                    break
                json_lines.append(line)
            return "\n".join(json_lines)

        return text

    # ------------------------------------------------------------------
    # Unevaluated result
    # ------------------------------------------------------------------

    def _unevaluated_result(self) -> JudgeResult:
        """Return a result marking all dimensions as unevaluated."""
        return JudgeResult(
            scores={dim: -1 for dim in self.dimensions},
            explanations={dim: "parse_failed" for dim in self.dimensions},
        )

    # ------------------------------------------------------------------
    # Aggregate computation
    # ------------------------------------------------------------------

    def _compute_aggregates(
        self, results: list[JudgeResult]
    ) -> dict[str, dict]:
        """Compute mean, median, std_dev per dimension across results."""
        aggregates: dict[str, dict] = {}

        for dim in self.dimensions:
            dim_scores = [r.scores[dim] for r in results if r.scores.get(dim, -1) != -1]

            if not dim_scores:
                aggregates[dim] = {"mean": -1, "median": -1, "std_dev": -1}
                continue

            aggregates[dim] = {
                "mean": statistics.mean(dim_scores),
                "median": statistics.median(dim_scores),
                "std_dev": statistics.stdev(dim_scores) if len(dim_scores) > 1 else 0.0,
            }

        return aggregates
