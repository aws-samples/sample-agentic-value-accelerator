# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Regression detection for evaluation metrics.

Compares current metric scores against a stored baseline and identifies
metrics that have degraded beyond configured thresholds.
"""

from dataclasses import dataclass

from eval.models.config import ThresholdConfig


@dataclass
class Regression:
    """Represents a detected metric regression."""

    metric_name: str
    baseline_value: float
    current_value: float
    absolute_diff: float
    pct_change: float
    threshold_pct: float
    direction: str  # "higher_is_better" or "lower_is_better"


class RegressionDetector:
    """Compares current evaluation metrics against baselines.

    For higher-is-better metrics (bleu, rouge, f1, etc.), a regression is
    detected when the current value drops below ``baseline * (1 - threshold_pct / 100)``.

    For lower-is-better metrics (toxicity, goal_drift, redundancy_rate,
    failure_cascade_rate), a regression is detected when the current value
    exceeds ``baseline * (1 + threshold_pct / 100)``.

    Agent-specific absolute thresholds are also checked:
    - task_completion_min
    - goal_drift_max
    - handoff_quality_min
    - tool_accuracy_min
    """

    LOWER_IS_BETTER = {
        "toxicity",
        "goal_drift",
        "redundancy_rate",
        "failure_cascade_rate",
    }

    # Maps metric names to their absolute threshold field on ThresholdConfig
    _ABSOLUTE_THRESHOLDS: dict[str, tuple[str, str]] = {
        # metric_name -> (threshold_field, direction)
        "task_completion": ("task_completion_min", "min"),
        "goal_drift": ("goal_drift_max", "max"),
        "handoff_quality": ("handoff_quality_min", "min"),
        "tool_accuracy": ("tool_accuracy_min", "min"),
        "tool_selection_accuracy": ("tool_accuracy_min", "min"),
        "tool_parameter_accuracy": ("tool_accuracy_min", "min"),
    }

    def detect(
        self,
        current: dict[str, float],
        baseline: dict[str, float],
        thresholds: ThresholdConfig,
    ) -> list[Regression]:
        """Compare current metrics against baseline. Return list of regressions.

        Parameters
        ----------
        current:
            Mapping of metric name to current aggregate value.
        baseline:
            Mapping of metric name to baseline aggregate value.
        thresholds:
            Threshold configuration with default and per-metric overrides.

        Returns
        -------
        list[Regression]
            All metrics that have regressed beyond their configured threshold.
        """
        regressions: list[Regression] = []

        for metric_name, current_value in current.items():
            baseline_value = baseline.get(metric_name)
            if baseline_value is None:
                # No baseline for this metric — nothing to compare against
                continue

            direction = (
                "lower_is_better"
                if metric_name in self.LOWER_IS_BETTER
                else "higher_is_better"
            )

            # Determine the threshold percentage for this metric
            threshold_pct = thresholds.metric_overrides.get(
                metric_name, thresholds.default_degradation_pct
            )

            # Compute absolute and percentage change
            absolute_diff = current_value - baseline_value
            if baseline_value != 0:
                pct_change = (absolute_diff / abs(baseline_value)) * 100
            else:
                pct_change = 0.0 if current_value == 0 else (100.0 if current_value > 0 else -100.0)

            # Check for regression based on direction
            is_regressed = False
            if direction == "higher_is_better":
                # Regression if current < baseline * (1 - threshold_pct / 100)
                threshold_floor = baseline_value * (1 - threshold_pct / 100)
                if current_value < threshold_floor:
                    is_regressed = True
            else:
                # Lower is better: regression if current > baseline * (1 + threshold_pct / 100)
                threshold_ceiling = baseline_value * (1 + threshold_pct / 100)
                if current_value > threshold_ceiling:
                    is_regressed = True

            # Check agent-specific absolute thresholds
            if not is_regressed and metric_name in self._ABSOLUTE_THRESHOLDS:
                field_name, bound_dir = self._ABSOLUTE_THRESHOLDS[metric_name]
                abs_threshold = getattr(thresholds, field_name)
                if bound_dir == "min" and current_value < abs_threshold:
                    is_regressed = True
                elif bound_dir == "max" and current_value > abs_threshold:
                    is_regressed = True

            if is_regressed:
                regressions.append(
                    Regression(
                        metric_name=metric_name,
                        baseline_value=baseline_value,
                        current_value=current_value,
                        absolute_diff=absolute_diff,
                        pct_change=pct_change,
                        threshold_pct=threshold_pct,
                        direction=direction,
                    )
                )

        return regressions
