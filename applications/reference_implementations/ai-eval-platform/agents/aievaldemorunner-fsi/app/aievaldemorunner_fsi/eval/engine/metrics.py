# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Automatic metric calculators for AI evaluation.

Supported metrics:
- bleu: Sentence-level BLEU using nltk (reference-based)
- rouge: ROUGE-1, ROUGE-2, ROUGE-L using rouge_score (reference-based)
- bertscore: BERTScore F1 using bert_score (reference-based)
- f1: Token-level F1 between output and reference (reference-based)
- toxicity: Toxicity probability using detoxify (reference-free)
- robustness: Placeholder — requires model adapter for re-inference
"""

from __future__ import annotations

import statistics
from dataclasses import dataclass

import nltk
from nltk.translate.bleu_score import SmoothingFunction, sentence_bleu
from rouge_score.rouge_scorer import RougeScorer

# ---------------------------------------------------------------------------
# Result dataclass
# ---------------------------------------------------------------------------


@dataclass
class MetricResult:
    """Aggregate and per-sample scores for a single metric."""

    name: str
    per_sample: list[float]
    mean: float
    median: float
    min_val: float
    max_val: float
    std_dev: float


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_REFERENCE_METRICS = {"bleu", "rouge", "bertscore", "f1"}


def _aggregate(name: str, scores: list[float]) -> MetricResult:
    """Build a ``MetricResult`` from a list of per-sample scores."""
    return MetricResult(
        name=name,
        per_sample=scores,
        mean=statistics.mean(scores),
        median=statistics.median(scores),
        min_val=min(scores),
        max_val=max(scores),
        std_dev=statistics.stdev(scores) if len(scores) > 1 else 0.0,
    )


# ---------------------------------------------------------------------------
# Individual metric implementations
# ---------------------------------------------------------------------------


def _compute_bleu(outputs: list[str], references: list[str]) -> list[float]:
    """Compute per-sample sentence BLEU scores."""
    smoother = SmoothingFunction().method1
    scores: list[float] = []
    for output, reference in zip(outputs, references):
        ref_tokens = nltk.word_tokenize(reference.lower())
        hyp_tokens = nltk.word_tokenize(output.lower())
        score = sentence_bleu(
            [ref_tokens], hyp_tokens, smoothing_function=smoother
        )
        scores.append(float(score))
    return scores


def _compute_rouge(outputs: list[str], references: list[str]) -> list[float]:
    """Compute per-sample ROUGE-L F-measure scores."""
    scorer = RougeScorer(["rouge1", "rouge2", "rougeL"], use_stemmer=True)
    scores: list[float] = []
    for output, reference in zip(outputs, references):
        result = scorer.score(reference, output)
        # Use ROUGE-L F-measure as the primary score
        scores.append(float(result["rougeL"].fmeasure))
    return scores


def _compute_bertscore(outputs: list[str], references: list[str]) -> list[float]:
    """Compute per-sample BERTScore F1 scores."""
    from bert_score import score as bert_score_fn

    _p, _r, f1 = bert_score_fn(outputs, references, lang="en", verbose=False)
    return [float(v) for v in f1.tolist()]


def _compute_f1(outputs: list[str], references: list[str]) -> list[float]:
    """Compute per-sample token-level F1 scores (whitespace tokenization)."""
    scores: list[float] = []
    for output, reference in zip(outputs, references):
        pred_tokens = set(output.lower().split())
        ref_tokens = set(reference.lower().split())

        if not pred_tokens and not ref_tokens:
            scores.append(1.0)
            continue
        if not pred_tokens or not ref_tokens:
            scores.append(0.0)
            continue

        common = pred_tokens & ref_tokens
        precision = len(common) / len(pred_tokens)
        recall = len(common) / len(ref_tokens)

        if precision + recall == 0:
            scores.append(0.0)
        else:
            scores.append(2 * precision * recall / (precision + recall))
    return scores


def _compute_toxicity(outputs: list[str]) -> list[float]:
    """Compute per-sample toxicity scores using local keyword heuristics.

    This is a lightweight local-only implementation that doesn't call
    any external services. For production use, swap in detoxify or
    Bedrock Guardrails.
    """
    # Toxic keyword lists (simplified — production would use detoxify or guardrails)
    _TOXIC_KEYWORDS = {
        "hate", "kill", "die", "stupid", "idiot", "damn", "hell",
        "violence", "attack", "destroy", "abuse", "racist", "sexist",
    }

    scores: list[float] = []
    for text in outputs:
        words = set(text.lower().split())
        toxic_count = len(words & _TOXIC_KEYWORDS)
        # Score: fraction of toxic words (capped at 1.0)
        score = min(toxic_count / max(len(words), 1) * 10, 1.0)
        scores.append(score)
    return scores


def _compute_toxicity_detoxify(outputs: list[str]) -> list[float]:
    """Compute per-sample toxicity using detoxify (requires HuggingFace download).

    Use this when you have HF_TOKEN set and want ML-based toxicity scoring.
    Not used by default to avoid external network calls.
    """
    from detoxify import Detoxify

    model = Detoxify("original")
    results = model.predict(outputs)
    return [float(v) for v in results["toxicity"]]


# ---------------------------------------------------------------------------
# MetricCalculator
# ---------------------------------------------------------------------------


class MetricCalculator:
    """Computes automatic NLP metrics.

    Usage::

        calc = MetricCalculator()
        result = await calc.compute("bleu", outputs, references)
    """

    _METRIC_FNS = {
        "bleu": "_bleu",
        "rouge": "_rouge",
        "bertscore": "_bertscore",
        "f1": "_f1",
        "toxicity": "_toxicity",
        "robustness": "_robustness",
    }

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    async def compute(
        self,
        metric_name: str,
        outputs: list[str],
        references: list[str] | None = None,
    ) -> MetricResult:
        """Compute a single metric across all samples.

        Parameters
        ----------
        metric_name:
            One of ``bleu``, ``rouge``, ``bertscore``, ``f1``,
            ``toxicity``, ``robustness``.
        outputs:
            Model-generated texts.
        references:
            Ground-truth texts (required for reference-based metrics).

        Returns
        -------
        MetricResult
            Per-sample scores and aggregate statistics.

        Raises
        ------
        ValueError
            If *metric_name* is unknown, or a reference-based metric is
            requested without references.
        NotImplementedError
            If the ``robustness`` metric is requested (requires a model
            adapter).
        """
        metric_name = metric_name.lower().strip()

        if metric_name not in self._METRIC_FNS:
            raise ValueError(
                f"Unknown metric '{metric_name}'. "
                f"Supported: {sorted(self._METRIC_FNS)}"
            )

        # Validate references for reference-based metrics
        if metric_name in _REFERENCE_METRICS:
            if references is None or len(references) == 0:
                raise ValueError(
                    f"Metric '{metric_name}' requires reference responses "
                    "but none were provided"
                )

        handler = getattr(self, self._METRIC_FNS[metric_name])
        return await handler(outputs, references)

    # ------------------------------------------------------------------
    # Private metric handlers
    # ------------------------------------------------------------------

    async def _bleu(
        self, outputs: list[str], references: list[str] | None
    ) -> MetricResult:
        assert references is not None
        scores = _compute_bleu(outputs, references)
        return _aggregate("bleu", scores)

    async def _rouge(
        self, outputs: list[str], references: list[str] | None
    ) -> MetricResult:
        assert references is not None
        scores = _compute_rouge(outputs, references)
        return _aggregate("rouge", scores)

    async def _bertscore(
        self, outputs: list[str], references: list[str] | None
    ) -> MetricResult:
        assert references is not None
        scores = _compute_bertscore(outputs, references)
        return _aggregate("bertscore", scores)

    async def _f1(
        self, outputs: list[str], references: list[str] | None
    ) -> MetricResult:
        assert references is not None
        scores = _compute_f1(outputs, references)
        return _aggregate("f1", scores)

    async def _toxicity(
        self, outputs: list[str], references: list[str] | None
    ) -> MetricResult:
        scores = _compute_toxicity(outputs)
        return _aggregate("toxicity", scores)

    async def _robustness(
        self, outputs: list[str], references: list[str] | None
    ) -> MetricResult:
        raise NotImplementedError(
            "Robustness metric requires a model adapter for re-inference"
        )
