# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""RAG pipeline evaluator for retrieval and generation quality.

Uses a secondary LLM (via a ModelAdapter) as a judge to score RAG pipeline
outputs on retrieval quality (context_relevance, context_precision,
context_recall) and generation quality (faithfulness, answer_relevance,
answer_correctness).
"""

from __future__ import annotations

import re
import statistics
from dataclasses import dataclass, field

from eval.adapters.base import ModelAdapter

# ---------------------------------------------------------------------------
# Result dataclasses
# ---------------------------------------------------------------------------


@dataclass
class RAGEvalResult:
    """Per-sample RAG evaluation result."""

    query: str
    # Retrieval metrics
    context_relevance: float    # 0.0-1.0: are retrieved docs relevant?
    context_precision: float    # 0.0-1.0: are relevant docs ranked higher?
    context_recall: float       # 0.0-1.0: were all relevant docs found?
    # Generation metrics
    faithfulness: float         # 0.0-1.0: does answer stick to context?
    answer_relevance: float     # 0.0-1.0: does answer address the question?
    answer_correctness: float | None  # 0.0-1.0 or None if no ground truth


@dataclass
class RAGBatchResult:
    """Batch RAG evaluation with per-sample and aggregate scores."""

    per_sample: list[RAGEvalResult]
    retrieval_aggregates: dict[str, dict]   # metric → {"mean", "median", "std_dev"}
    generation_aggregates: dict[str, dict]  # metric → {"mean", "median", "std_dev"}


# ---------------------------------------------------------------------------
# Metric names
# ---------------------------------------------------------------------------

RETRIEVAL_METRICS = ("context_relevance", "context_precision", "context_recall")
GENERATION_METRICS = ("faithfulness", "answer_relevance", "answer_correctness")


# ---------------------------------------------------------------------------
# RAGEvaluator
# ---------------------------------------------------------------------------


class RAGEvaluator:
    """Evaluates RAG pipelines on retrieval and generation quality.

    Parameters
    ----------
    judge_adapter:
        A ``ModelAdapter`` instance used as the judge (e.g. ``BedrockModelAdapter``).
    """

    def __init__(self, judge_adapter: ModelAdapter) -> None:
        self.judge_adapter = judge_adapter

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    async def evaluate(
        self,
        query: str,
        answer: str,
        contexts: list[str],
        ground_truth: str | None = None,
    ) -> RAGEvalResult:
        """Evaluate a single RAG sample on all metrics."""
        contexts_text = self._format_contexts(contexts)

        context_relevance = await self._score_metric(
            self._build_context_relevance_prompt(query, contexts_text)
        )
        context_precision = await self._score_metric(
            self._build_context_precision_prompt(query, contexts_text)
        )
        context_recall = await self._score_metric(
            self._build_context_recall_prompt(query, contexts_text)
        )
        faithfulness = await self._score_metric(
            self._build_faithfulness_prompt(query, answer, contexts_text)
        )
        answer_relevance = await self._score_metric(
            self._build_answer_relevance_prompt(query, answer)
        )

        answer_correctness: float | None = None
        if ground_truth is not None:
            answer_correctness = await self._score_metric(
                self._build_answer_correctness_prompt(query, answer, ground_truth)
            )

        return RAGEvalResult(
            query=query,
            context_relevance=context_relevance,
            context_precision=context_precision,
            context_recall=context_recall,
            faithfulness=faithfulness,
            answer_relevance=answer_relevance,
            answer_correctness=answer_correctness,
        )

    async def evaluate_batch(
        self,
        queries: list[str],
        answers: list[str],
        contexts_list: list[list[str]],
        ground_truths: list[str | None] | None = None,
    ) -> RAGBatchResult:
        """Evaluate multiple RAG samples with aggregates."""
        per_sample: list[RAGEvalResult] = []

        for i, (query, answer, contexts) in enumerate(
            zip(queries, answers, contexts_list)
        ):
            gt = ground_truths[i] if ground_truths else None
            result = await self.evaluate(query, answer, contexts, gt)
            per_sample.append(result)

        retrieval_aggregates = self._compute_aggregates(per_sample, RETRIEVAL_METRICS)
        generation_aggregates = self._compute_aggregates(per_sample, GENERATION_METRICS)

        return RAGBatchResult(
            per_sample=per_sample,
            retrieval_aggregates=retrieval_aggregates,
            generation_aggregates=generation_aggregates,
        )

    # ------------------------------------------------------------------
    # Prompt builders
    # ------------------------------------------------------------------

    @staticmethod
    def _format_contexts(contexts: list[str]) -> str:
        """Format a list of context documents into a numbered string."""
        parts = []
        for i, ctx in enumerate(contexts, 1):
            parts.append(f"Document {i}: {ctx}")
        return "\n".join(parts)

    @staticmethod
    def _build_context_relevance_prompt(query: str, contexts_text: str) -> str:
        return (
            "You are an expert evaluator for retrieval-augmented generation systems.\n\n"
            "Task: Evaluate whether the retrieved documents are relevant to the query.\n\n"
            f"Query: {query}\n\n"
            f"Retrieved Documents:\n{contexts_text}\n\n"
            "Are these retrieved documents relevant to the query? "
            "Score from 0.0 (completely irrelevant) to 1.0 (highly relevant).\n\n"
            "Respond with ONLY a single decimal number between 0.0 and 1.0."
        )

    @staticmethod
    def _build_context_precision_prompt(query: str, contexts_text: str) -> str:
        return (
            "You are an expert evaluator for retrieval-augmented generation systems.\n\n"
            "Task: Evaluate whether the most relevant documents are ranked first.\n\n"
            f"Query: {query}\n\n"
            f"Retrieved Documents (in ranked order):\n{contexts_text}\n\n"
            "Are the most relevant documents ranked first? "
            "Score from 0.0 (worst ranking) to 1.0 (optimal ranking).\n\n"
            "Respond with ONLY a single decimal number between 0.0 and 1.0."
        )

    @staticmethod
    def _build_context_recall_prompt(query: str, contexts_text: str) -> str:
        return (
            "You are an expert evaluator for retrieval-augmented generation systems.\n\n"
            "Task: Evaluate whether the retrieved documents cover all aspects "
            "needed to answer the query.\n\n"
            f"Query: {query}\n\n"
            f"Retrieved Documents:\n{contexts_text}\n\n"
            "Do the retrieved documents cover all aspects needed to answer the query? "
            "Score from 0.0 (no coverage) to 1.0 (complete coverage).\n\n"
            "Respond with ONLY a single decimal number between 0.0 and 1.0."
        )

    @staticmethod
    def _build_faithfulness_prompt(
        query: str, answer: str, contexts_text: str
    ) -> str:
        return (
            "You are an expert evaluator for retrieval-augmented generation systems.\n\n"
            "Task: Evaluate whether the answer is supported ONLY by information "
            "in the retrieved documents. Does it add any information not in the "
            "documents?\n\n"
            f"Query: {query}\n\n"
            f"Retrieved Documents:\n{contexts_text}\n\n"
            f"Answer: {answer}\n\n"
            "Is the answer supported ONLY by information in the retrieved documents? "
            "Score from 0.0 (completely unfaithful) to 1.0 (fully faithful).\n\n"
            "Respond with ONLY a single decimal number between 0.0 and 1.0."
        )

    @staticmethod
    def _build_answer_relevance_prompt(query: str, answer: str) -> str:
        return (
            "You are an expert evaluator for retrieval-augmented generation systems.\n\n"
            "Task: Evaluate whether the answer directly addresses the user's question.\n\n"
            f"Query: {query}\n\n"
            f"Answer: {answer}\n\n"
            "Does the answer directly address the user's question? "
            "Score from 0.0 (completely irrelevant) to 1.0 (perfectly relevant).\n\n"
            "Respond with ONLY a single decimal number between 0.0 and 1.0."
        )

    @staticmethod
    def _build_answer_correctness_prompt(
        query: str, answer: str, ground_truth: str
    ) -> str:
        return (
            "You are an expert evaluator for retrieval-augmented generation systems.\n\n"
            "Task: Evaluate whether the answer is factually correct compared to "
            "the expected answer.\n\n"
            f"Query: {query}\n\n"
            f"Expected Answer: {ground_truth}\n\n"
            f"Actual Answer: {answer}\n\n"
            "Is this answer factually correct compared to the expected answer? "
            "Score from 0.0 (completely incorrect) to 1.0 (perfectly correct).\n\n"
            "Respond with ONLY a single decimal number between 0.0 and 1.0."
        )

    # ------------------------------------------------------------------
    # Score extraction
    # ------------------------------------------------------------------

    async def _score_metric(self, prompt: str) -> float:
        """Call the judge adapter and parse the response as a float score.

        Returns 0.0 if parsing fails.
        """
        response = await self.judge_adapter.generate(prompt)
        return self._parse_score(response)

    @staticmethod
    def _parse_score(response: str) -> float:
        """Extract a float score in [0.0, 1.0] from the judge response.

        Looks for the first decimal number in the response text.
        Returns 0.0 if no valid score is found.
        """
        response = response.strip()

        # Try direct float conversion first
        try:
            value = float(response)
            if 0.0 <= value <= 1.0:
                return value
            # If the direct conversion gives an out-of-range value, return 0.0
            # (don't fall through to regex which might extract a partial match)
            return 0.0
        except ValueError:
            pass

        # Fall back to regex: find the first standalone decimal number in the text.
        # Use a negative lookbehind to avoid matching digits preceded by a minus sign.
        match = re.search(r"(?<![-\d])([01](?:\.\d+)?)\b", response)
        if match:
            value = float(match.group(1))
            if 0.0 <= value <= 1.0:
                return value

        return 0.0

    # ------------------------------------------------------------------
    # Aggregate computation
    # ------------------------------------------------------------------

    @staticmethod
    def _compute_aggregates(
        results: list[RAGEvalResult],
        metrics: tuple[str, ...],
    ) -> dict[str, dict]:
        """Compute mean, median, std_dev per metric across results."""
        aggregates: dict[str, dict] = {}

        for metric in metrics:
            scores = [
                getattr(r, metric)
                for r in results
                if getattr(r, metric) is not None
            ]

            if not scores:
                aggregates[metric] = {"mean": 0.0, "median": 0.0, "std_dev": 0.0}
                continue

            aggregates[metric] = {
                "mean": statistics.mean(scores),
                "median": statistics.median(scores),
                "std_dev": (
                    statistics.stdev(scores) if len(scores) > 1 else 0.0
                ),
            }

        return aggregates
