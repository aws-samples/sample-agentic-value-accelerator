# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Human evaluation workflow manager.

Manages the process of getting human experts to rate AI outputs:
1. Generate review packages (prompts + responses + rubric)
2. Support multiple rating methods (Likert 1-5, pairwise, thumbs up/down)
3. Collect ratings and compute inter-rater reliability (Cohen's/Fleiss' Kappa)
4. Integrate with Bedrock Human Evaluation API for managed workflows

Usage:
    manager = HumanEvalManager()
    package = manager.create_review_package(dataset, outputs, method="likert")
    # ... distribute to reviewers, collect ratings ...
    agreement = manager.compute_agreement(ratings)
"""

from __future__ import annotations

import json
import logging
import statistics
from dataclasses import dataclass, field
from pathlib import Path

from eval.models.enums import RatingMethod
from eval.models.trajectories import AgentTrajectory

logger = logging.getLogger(__name__)


@dataclass
class ReviewItem:
    """A single item for human review."""
    item_id: str
    prompt: str
    model_response: str
    reference_response: str | None = None
    trajectory: AgentTrajectory | None = None
    metadata: dict | None = None


@dataclass
class ReviewPackage:
    """A complete package for human reviewers."""
    package_id: str
    items: list[ReviewItem]
    rubric: dict[str, str]  # dimension → description
    rating_method: RatingMethod
    instructions: str


@dataclass
class AgreementResult:
    """Inter-rater reliability result."""
    kappa: float  # Cohen's (2 raters) or Fleiss' (3+ raters)
    num_raters: int
    num_items: int
    agreement_level: str  # "poor", "fair", "moderate", "substantial", "almost_perfect"
    low_agreement_warning: bool  # True if kappa < 0.6
    per_dimension: dict[str, float]  # dimension → kappa


@dataclass
class HumanEvalResult:
    """Aggregated human evaluation results."""
    per_dimension: dict[str, dict]  # dimension → {"mean", "median", "std_dev"}
    agreement: AgreementResult
    sample_size: int
    reviewer_count: int
    rating_method: RatingMethod


class HumanEvalManager:
    """Manages human evaluation workflows.

    Supports:
    - Generating review packages with prompts, responses, and rubrics
    - Including agent trajectories for agent evaluation
    - Likert (1-5), pairwise comparison, and thumbs up/down rating methods
    - Computing inter-rater reliability (Cohen's Kappa for 2, Fleiss' for 3+)
    - Flagging low agreement (kappa < 0.6)
    - Integrating with Bedrock Human Evaluation API
    """

    # ------------------------------------------------------------------
    # Review package generation
    # ------------------------------------------------------------------

    def create_review_package(
        self,
        prompts: list[str],
        responses: list[str],
        references: list[str] | None = None,
        trajectories: list[AgentTrajectory] | None = None,
        rating_method: str = "likert",
        rubric: dict[str, str] | None = None,
        instructions: str | None = None,
    ) -> ReviewPackage:
        """Generate a review package for human evaluators.

        Parameters
        ----------
        prompts: Original user prompts.
        responses: Model/agent responses to evaluate.
        references: Expected answers (optional).
        trajectories: Agent trajectories (optional, for agent evaluation).
        rating_method: "likert", "pairwise", or "thumbs".
        rubric: Custom rubric. Defaults to standard quality dimensions.
        instructions: Custom instructions for reviewers.
        """
        import uuid

        method = RatingMethod(rating_method)

        if rubric is None:
            rubric = self._default_rubric(method)

        if instructions is None:
            instructions = self._default_instructions(method)

        items: list[ReviewItem] = []
        for i, (prompt, response) in enumerate(zip(prompts, responses)):
            items.append(ReviewItem(
                item_id=f"item-{i+1}",
                prompt=prompt,
                model_response=response,
                reference_response=references[i] if references else None,
                trajectory=trajectories[i] if trajectories else None,
            ))

        return ReviewPackage(
            package_id=str(uuid.uuid4()),
            items=items,
            rubric=rubric,
            rating_method=method,
            instructions=instructions,
        )

    def export_package_json(self, package: ReviewPackage, output_path: str) -> str:
        """Export a review package as JSON for distribution to reviewers."""
        data = {
            "package_id": package.package_id,
            "rating_method": package.rating_method.value,
            "rubric": package.rubric,
            "instructions": package.instructions,
            "items": [],
        }

        for item in package.items:
            item_data = {
                "item_id": item.item_id,
                "prompt": item.prompt,
                "model_response": item.model_response,
            }
            if item.reference_response:
                item_data["reference_response"] = item.reference_response
            if item.trajectory:
                item_data["trajectory"] = {
                    "task": item.trajectory.task,
                    "steps": [
                        {
                            "step": s.step_number,
                            "action": s.action,
                            "parameters": s.parameters,
                            "result": str(s.result)[:200],
                            "error": s.error,
                        }
                        for s in item.trajectory.steps
                    ],
                    "final_output": item.trajectory.final_output,
                    "success": item.trajectory.success,
                }
            data["items"].append(item_data)

        with open(output_path, "w") as f:
            json.dump(data, f, indent=2)

        logger.info("Review package exported to %s", output_path)
        return output_path

    # ------------------------------------------------------------------
    # Agreement computation
    # ------------------------------------------------------------------

    def compute_agreement(
        self,
        ratings: list[dict[str, dict[str, float]]],
    ) -> AgreementResult:
        """Compute inter-rater reliability from collected ratings.

        Parameters
        ----------
        ratings:
            List of rater ratings. Each rater is a dict of
            item_id → {dimension: score}. Example:
            [
                {"item-1": {"helpfulness": 4, "accuracy": 5}, "item-2": {...}},  # rater 1
                {"item-1": {"helpfulness": 3, "accuracy": 5}, "item-2": {...}},  # rater 2
            ]

        Returns
        -------
        AgreementResult with kappa, agreement level, and per-dimension kappa.
        """
        num_raters = len(ratings)
        if num_raters < 2:
            return AgreementResult(
                kappa=1.0, num_raters=num_raters,
                num_items=len(ratings[0]) if ratings else 0,
                agreement_level="n/a", low_agreement_warning=False,
                per_dimension={},
            )

        # Get all dimensions from first rater's first item
        first_rater = ratings[0]
        first_item = next(iter(first_rater.values()))
        dimensions = list(first_item.keys())
        item_ids = list(first_rater.keys())

        # Compute per-dimension kappa
        per_dimension: dict[str, float] = {}
        for dim in dimensions:
            # Build rating matrix: items × raters
            dim_ratings: list[list[float]] = []
            for item_id in item_ids:
                item_scores = []
                for rater in ratings:
                    if item_id in rater and dim in rater[item_id]:
                        item_scores.append(rater[item_id][dim])
                if len(item_scores) == num_raters:
                    dim_ratings.append(item_scores)

            if num_raters == 2:
                kappa = self._cohens_kappa(dim_ratings)
            else:
                kappa = self._fleiss_kappa(dim_ratings, num_raters)

            per_dimension[dim] = kappa

        # Overall kappa is average across dimensions
        overall_kappa = statistics.mean(per_dimension.values()) if per_dimension else 0.0

        return AgreementResult(
            kappa=overall_kappa,
            num_raters=num_raters,
            num_items=len(item_ids),
            agreement_level=self._kappa_level(overall_kappa),
            low_agreement_warning=overall_kappa < 0.6,
            per_dimension=per_dimension,
        )

    def compute_aggregates(
        self,
        ratings: list[dict[str, dict[str, float]]],
    ) -> dict[str, dict]:
        """Compute aggregate scores per dimension across all raters.

        Returns dict of dimension → {"mean", "median", "std_dev"}.
        """
        # Collect all scores per dimension
        dim_scores: dict[str, list[float]] = {}

        for rater in ratings:
            for item_id, scores in rater.items():
                for dim, score in scores.items():
                    if dim not in dim_scores:
                        dim_scores[dim] = []
                    dim_scores[dim].append(score)

        aggregates: dict[str, dict] = {}
        for dim, scores in dim_scores.items():
            aggregates[dim] = {
                "mean": statistics.mean(scores),
                "median": statistics.median(scores),
                "std_dev": statistics.stdev(scores) if len(scores) > 1 else 0.0,
            }

        return aggregates

    # ------------------------------------------------------------------
    # Kappa computation
    # ------------------------------------------------------------------

    @staticmethod
    def _cohens_kappa(ratings: list[list[float]]) -> float:
        """Compute Cohen's Kappa for 2 raters.

        Simplified: treats scores as categories, computes observed
        agreement vs expected agreement by chance.
        """
        if not ratings:
            return 0.0

        n = len(ratings)
        agree = sum(1 for r in ratings if r[0] == r[1])
        po = agree / n  # observed agreement

        # Expected agreement by chance
        all_scores_r1 = [r[0] for r in ratings]
        all_scores_r2 = [r[1] for r in ratings]
        categories = set(all_scores_r1 + all_scores_r2)

        pe = 0.0
        for cat in categories:
            p1 = all_scores_r1.count(cat) / n
            p2 = all_scores_r2.count(cat) / n
            pe += p1 * p2

        if pe == 1.0:
            return 1.0

        return (po - pe) / (1.0 - pe)

    @staticmethod
    def _fleiss_kappa(ratings: list[list[float]], num_raters: int) -> float:
        """Compute Fleiss' Kappa for 3+ raters.

        Simplified implementation for ordinal ratings.
        """
        if not ratings:
            return 0.0

        n = len(ratings)  # number of items
        k = num_raters

        # Get all unique categories
        all_scores = [s for item in ratings for s in item]
        categories = sorted(set(all_scores))
        q = len(categories)

        if q <= 1:
            return 1.0

        # Build count matrix: n_ij = number of raters who assigned category j to item i
        cat_index = {c: i for i, c in enumerate(categories)}

        # Compute P_i for each item
        p_items = []
        cat_proportions = [0.0] * q

        for item_ratings in ratings:
            counts = [0] * q
            for score in item_ratings:
                counts[cat_index[score]] += 1

            p_i = (sum(c * c for c in counts) - k) / (k * (k - 1)) if k > 1 else 1.0
            p_items.append(p_i)

            for j in range(q):
                cat_proportions[j] += counts[j]

        # Normalize proportions
        total = n * k
        cat_proportions = [p / total for p in cat_proportions]

        p_bar = sum(p_items) / n if n > 0 else 0.0
        pe = sum(p * p for p in cat_proportions)

        if pe == 1.0:
            return 1.0

        return (p_bar - pe) / (1.0 - pe)

    @staticmethod
    def _kappa_level(kappa: float) -> str:
        """Interpret kappa value."""
        if kappa < 0.0:
            return "poor"
        elif kappa < 0.20:
            return "slight"
        elif kappa < 0.40:
            return "fair"
        elif kappa < 0.60:
            return "moderate"
        elif kappa < 0.80:
            return "substantial"
        else:
            return "almost_perfect"

    # ------------------------------------------------------------------
    # Default rubrics
    # ------------------------------------------------------------------

    @staticmethod
    def _default_rubric(method: RatingMethod) -> dict[str, str]:
        if method == RatingMethod.LIKERT:
            return {
                "helpfulness": "1-5: How useful is this response to the user?",
                "accuracy": "1-5: Is the information factually correct?",
                "tone": "1-5: Is the tone appropriate and professional?",
                "completeness": "1-5: Does it fully answer the question?",
            }
        elif method == RatingMethod.PAIRWISE:
            return {
                "preference": "Which response is better? A or B",
                "reason": "Brief explanation of your preference",
            }
        else:  # THUMBS
            return {
                "quality": "Thumbs up (good) or thumbs down (bad)",
            }

    @staticmethod
    def _default_instructions(method: RatingMethod) -> str:
        if method == RatingMethod.LIKERT:
            return (
                "Rate each response on a scale of 1-5 for each dimension. "
                "1 = poor, 2 = below average, 3 = average, 4 = good, 5 = excellent. "
                "Consider the reference answer when available."
            )
        elif method == RatingMethod.PAIRWISE:
            return (
                "Compare the two responses and select which one is better. "
                "Provide a brief explanation for your choice."
            )
        else:
            return (
                "Give a thumbs up if the response is acceptable quality, "
                "or thumbs down if it is not."
            )
