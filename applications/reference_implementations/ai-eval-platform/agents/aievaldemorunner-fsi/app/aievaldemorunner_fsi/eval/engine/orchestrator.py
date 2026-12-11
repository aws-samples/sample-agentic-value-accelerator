# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Job orchestration for multi-phase evaluation pipelines.

Executes evaluation phases sequentially with parallel metric computation
within each phase.  Early termination occurs when a phase fails its
configured thresholds.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone

from eval.engine.metrics import MetricCalculator, MetricResult
from eval.models.config import PhaseConfig, PipelineConfig, ThresholdConfig
from eval.models.datasets import EvaluationDataset
from eval.models.enums import SystemType
from eval.models.results import EvaluationReport, MetricScore


# ---------------------------------------------------------------------------
# Result dataclasses
# ---------------------------------------------------------------------------


@dataclass
class PhaseResult:
    """Result of a single evaluation phase."""

    phase_name: str
    metrics: dict[str, float]  # metric_name → mean score
    passed: bool
    execution_time_ms: float


# ---------------------------------------------------------------------------
# JobOrchestrator
# ---------------------------------------------------------------------------


class JobOrchestrator:
    """Orchestrates multi-phase evaluation pipelines.

    Phases execute sequentially.  Within each phase, metrics are computed
    in parallel via ``asyncio.gather``.  If a phase fails its thresholds
    the pipeline terminates early.

    Parameters
    ----------
    metric_calculator:
        Required.  Computes automatic NLP metrics.
    judge_evaluator:
        Optional LLM-as-judge evaluator.
    rag_evaluator:
        Optional RAG evaluator.
    agent_evaluator:
        Optional single-agent evaluator.
    multi_agent_evaluator:
        Optional multi-agent evaluator.
    store:
        Optional ``ResultStore`` for persisting results.
    """

    def __init__(
        self,
        metric_calculator: MetricCalculator,
        judge_evaluator=None,
        rag_evaluator=None,
        agent_evaluator=None,
        multi_agent_evaluator=None,
        store=None,
    ) -> None:
        self.metric_calculator = metric_calculator
        self.judge_evaluator = judge_evaluator
        self.rag_evaluator = rag_evaluator
        self.agent_evaluator = agent_evaluator
        self.multi_agent_evaluator = multi_agent_evaluator
        self.store = store

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    async def run_pipeline(
        self, config: PipelineConfig, dataset: EvaluationDataset
    ) -> EvaluationReport:
        """Execute phases sequentially with early termination on failure.

        Returns a consolidated :class:`EvaluationReport` combining results
        from all executed phases.
        """
        pipeline_start = time.perf_counter()

        outputs = [r.prompt for r in dataset.records]
        references = [
            r.reference_response
            for r in dataset.records
            if r.reference_response is not None
        ]
        if len(references) != len(dataset.records):
            references = None  # type: ignore[assignment]

        all_metric_scores: list[MetricScore] = []
        per_phase_times: dict[str, float] = {}
        total_inference_count = 0
        overall_passed = True

        for phase in config.phases:
            phase_result = await self.run_phase(phase, outputs, references)
            per_phase_times[phase_result.phase_name] = phase_result.execution_time_ms
            total_inference_count += len(outputs) * len(phase.metrics)

            # Convert phase metrics to MetricScore entries
            for metric_name, mean_val in phase_result.metrics.items():
                all_metric_scores.append(
                    MetricScore(
                        name=metric_name,
                        per_sample=[],
                        mean=mean_val,
                        median=mean_val,
                        min_val=mean_val,
                        max_val=mean_val,
                        std_dev=0.0,
                    )
                )

            if not phase_result.passed:
                overall_passed = False
                break  # early termination

        pipeline_end = time.perf_counter()
        total_ms = (pipeline_end - pipeline_start) * 1000

        job_id = str(uuid.uuid4())
        report = EvaluationReport(
            job_id=job_id,
            system_type=config.system_type,
            system_id=config.adapter.model_id or config.adapter.adapter_type,
            dataset_id=dataset.id,
            timestamp=datetime.now(timezone.utc),
            metric_scores=all_metric_scores,
            pass_fail=overall_passed,
            total_execution_time_ms=total_ms,
            per_phase_execution_times=per_phase_times,
            total_inference_count=total_inference_count,
        )

        # Persist if a store is available
        if self.store is not None:
            try:
                from eval.models.results import EvaluationJobRecord

                job_record = EvaluationJobRecord(
                    job_id=report.job_id,
                    system_type=report.system_type,
                    system_id=report.system_id,
                    dataset_id=report.dataset_id,
                    timestamp=report.timestamp,
                    metric_scores=report.metric_scores,
                    config={},
                    pass_fail=report.pass_fail,
                )
                self.store.save_job(job_record)
            except Exception:
                pass  # best-effort persistence

        return report

    async def run_phase(
        self,
        phase: PhaseConfig,
        outputs: list[str],
        references: list[str] | None,
    ) -> PhaseResult:
        """Run a single phase with parallel metric computation.

        Parameters
        ----------
        phase:
            Phase configuration including metric names and thresholds.
        outputs:
            Model-generated texts (or prompts when no adapter is used).
        references:
            Ground-truth texts, or ``None`` if unavailable.

        Returns
        -------
        PhaseResult
            Aggregated metrics, pass/fail status, and execution time.
        """
        phase_start = time.perf_counter()

        # Launch all metric computations in parallel
        tasks = [
            self.metric_calculator.compute(metric_name, outputs, references)
            for metric_name in phase.metrics
        ]
        results: list[MetricResult] = await asyncio.gather(*tasks)

        metrics: dict[str, float] = {}
        for result in results:
            metrics[result.name] = result.mean

        # Check thresholds
        passed = self._check_thresholds(metrics, phase.thresholds)

        phase_end = time.perf_counter()
        execution_time_ms = (phase_end - phase_start) * 1000

        return PhaseResult(
            phase_name=phase.name,
            metrics=metrics,
            passed=passed,
            execution_time_ms=execution_time_ms,
        )

    # ------------------------------------------------------------------
    # Threshold checking
    # ------------------------------------------------------------------

    @staticmethod
    def _check_thresholds(
        metrics: dict[str, float],
        thresholds: ThresholdConfig | None,
    ) -> bool:
        """Return ``True`` if all metrics pass their thresholds."""
        if thresholds is None:
            return True

        for metric_name, value in metrics.items():
            # Check per-metric overrides (minimum acceptable value)
            if metric_name in thresholds.metric_overrides:
                min_val = thresholds.metric_overrides[metric_name]
                if value < min_val:
                    return False

        return True
