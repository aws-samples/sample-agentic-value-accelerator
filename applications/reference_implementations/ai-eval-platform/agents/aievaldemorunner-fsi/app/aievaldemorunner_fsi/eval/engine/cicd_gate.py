# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""CI/CD evaluation gate.

Runs an evaluation suite via the :class:`JobOrchestrator`, compares results
against the stored baseline using :class:`RegressionDetector`, and returns
a pass/fail decision suitable for CI/CD pipeline gating.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field

from eval.engine.orchestrator import JobOrchestrator
from eval.models.config import GateConfig, PhaseConfig, PipelineConfig, ThresholdConfig, AdapterConfig
from eval.models.datasets import EvaluationDataset
from eval.models.enums import SystemType
from eval.models.results import EvaluationReport
from eval.regression.baseline import BaselineManager
from eval.regression.detector import Regression, RegressionDetector


# ---------------------------------------------------------------------------
# Result dataclass
# ---------------------------------------------------------------------------


@dataclass
class GateResult:
    """Outcome of a CI/CD gate evaluation."""

    passed: bool
    failing_metrics: list[dict]  # [{metric, current, threshold, reason}]
    execution_time_ms: float
    exit_code: int  # 0 = pass, 1 = fail


# ---------------------------------------------------------------------------
# CICDGate
# ---------------------------------------------------------------------------


class CICDGate:
    """Runs evaluation suites and returns pass/fail for CI/CD pipelines.

    Parameters
    ----------
    orchestrator:
        The :class:`JobOrchestrator` used to execute the evaluation.
    baseline_manager:
        Manages loading and updating baselines.
    regression_detector:
        Compares current metrics against baselines.
    """

    def __init__(
        self,
        orchestrator: JobOrchestrator,
        baseline_manager: BaselineManager,
        regression_detector: RegressionDetector,
    ) -> None:
        self.orchestrator = orchestrator
        self.baseline_manager = baseline_manager
        self.regression_detector = regression_detector

    async def run(
        self, config: GateConfig, dataset: EvaluationDataset
    ) -> GateResult:
        """Run evaluation suite, compare against baseline, return pass/fail.

        Steps
        -----
        1. Build a :class:`PipelineConfig` from the gate config.
        2. Run the evaluation via the orchestrator.
        3. Load the baseline for the system + dataset.
        4. Compare current metrics against the baseline.
        5. If passed: update baseline, return ``exit_code=0``.
        6. If failed: return ``exit_code=1`` with failing metrics.
        """
        gate_start = time.perf_counter()

        # 1. Build pipeline config from gate config
        pipeline_config = PipelineConfig(
            system_type=SystemType(dataset.dataset_type),
            adapter=AdapterConfig(adapter_type="gate"),
            dataset_path=dataset.file_path,
            phases=[
                PhaseConfig(
                    name=config.suite,
                    metrics=self._suite_metrics(config.suite),
                    thresholds=config.thresholds,
                )
            ],
            timeout_seconds=config.timeout_seconds,
        )

        # 2. Run evaluation
        report: EvaluationReport = await self.orchestrator.run_pipeline(
            pipeline_config, dataset
        )

        # 3. Build current metric scores dict
        current_metrics: dict[str, float] = {
            ms.name: ms.mean for ms in report.metric_scores
        }

        # 4. Load baseline
        system_id = report.system_id
        dataset_id = report.dataset_id
        baseline_record = self.baseline_manager.load(system_id, dataset_id)

        failing_metrics: list[dict] = []
        regressions: list[Regression] = []

        if baseline_record is not None:
            baseline_scores = baseline_record.get("metric_scores", {})
            regressions = self.regression_detector.detect(
                current_metrics, baseline_scores, config.thresholds
            )
            for reg in regressions:
                failing_metrics.append(
                    {
                        "metric": reg.metric_name,
                        "current": reg.current_value,
                        "threshold": reg.threshold_pct,
                        "baseline": reg.baseline_value,
                        "reason": (
                            f"{reg.metric_name} regressed by {reg.pct_change:+.2f}% "
                            f"(baseline={reg.baseline_value:.4f}, "
                            f"current={reg.current_value:.4f})"
                        ),
                    }
                )

        # Also check if the pipeline itself failed thresholds
        if not report.pass_fail:
            # Add any metrics that failed phase thresholds but aren't
            # already captured as regressions
            existing_names = {fm["metric"] for fm in failing_metrics}
            for ms in report.metric_scores:
                if ms.name not in existing_names:
                    failing_metrics.append(
                        {
                            "metric": ms.name,
                            "current": ms.mean,
                            "threshold": 0,
                            "reason": f"{ms.name} failed phase threshold",
                        }
                    )

        passed = len(failing_metrics) == 0

        # 5/6. Update baseline on pass
        if passed:
            self.baseline_manager.update_if_passed(
                system_id, dataset_id, current_metrics, regressions
            )

        gate_end = time.perf_counter()
        execution_time_ms = (gate_end - gate_start) * 1000

        return GateResult(
            passed=passed,
            failing_metrics=failing_metrics,
            execution_time_ms=execution_time_ms,
            exit_code=0 if passed else 1,
        )

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    @staticmethod
    def _suite_metrics(suite: str) -> list[str]:
        """Return default metrics for a given suite type."""
        suites: dict[str, list[str]] = {
            "model": ["bleu", "rouge", "f1"],
            "rag": ["faithfulness", "context_relevance", "answer_relevance"],
            "agent": ["task_completion", "tool_accuracy", "trajectory_efficiency"],
            "multi-agent": [
                "handoff_quality",
                "coordination_efficiency",
                "delegation_accuracy",
            ],
            "pipeline": ["bleu", "rouge", "f1", "toxicity"],
        }
        return suites.get(suite, ["bleu", "rouge", "f1"])
