# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Evaluation report generation in JSON and Markdown formats.

Produces structured reports from evaluation results that can be:
- Saved to disk for audit trail
- Displayed in the dashboard
- Attached to CI/CD pipeline outputs
- Shared with stakeholders
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

from eval.models.results import EvaluationJobRecord, EvaluationReport


class ReportGenerator:
    """Generates evaluation reports in JSON and Markdown formats.

    Usage:
        generator = ReportGenerator()
        generator.to_json(report, "results/report.json")
        generator.to_markdown(report, "results/report.md")
    """

    def to_json(self, report: EvaluationReport, output_path: str) -> str:
        """Write an EvaluationReport as formatted JSON."""
        data = report.model_dump(by_alias=True, mode="json")
        Path(output_path).parent.mkdir(parents=True, exist_ok=True)
        with open(output_path, "w") as f:
            json.dump(data, f, indent=2, default=str)
        return output_path

    def to_markdown(self, report: EvaluationReport, output_path: str) -> str:
        """Write an EvaluationReport as a Markdown document."""
        lines: list[str] = []

        # Header
        lines.append(f"# Evaluation Report: {report.job_id}")
        lines.append("")
        lines.append(f"**System Type:** {report.system_type.value}")
        lines.append(f"**System ID:** {report.system_id}")
        lines.append(f"**Dataset:** {report.dataset_id}")
        lines.append(f"**Timestamp:** {report.timestamp}")
        lines.append(f"**Verdict:** {'✅ PASSED' if report.pass_fail else '❌ FAILED'}")
        lines.append(f"**Total Execution Time:** {report.total_execution_time_ms:.0f}ms")
        lines.append(f"**Total Inferences:** {report.total_inference_count}")
        lines.append("")

        # Metric scores
        if report.metric_scores:
            lines.append("## Metric Scores")
            lines.append("")
            lines.append("| Metric | Mean | Median | Min | Max | Std Dev |")
            lines.append("|---|---|---|---|---|---|")
            for ms in report.metric_scores:
                lines.append(
                    f"| {ms.name} | {ms.mean:.4f} | {ms.median:.4f} | "
                    f"{ms.min_val:.4f} | {ms.max_val:.4f} | {ms.std_dev:.4f} |"
                )
            lines.append("")

        # Judge scores
        if report.judge_scores:
            lines.append("## Judge Scores")
            lines.append("")
            lines.append("| Dimension | Score | Explanation |")
            lines.append("|---|---|---|")
            for js in report.judge_scores:
                lines.append(f"| {js.dimension} | {js.score:.2f} | {js.explanation} |")
            lines.append("")

        # RAG scores
        if report.rag_scores:
            lines.append("## RAG Scores")
            lines.append("")
            lines.append("| Metric | Mean | Median | Min | Max |")
            lines.append("|---|---|---|---|---|")
            for name, ms in report.rag_scores.items():
                lines.append(
                    f"| {name} | {ms.mean:.4f} | {ms.median:.4f} | "
                    f"{ms.min_val:.4f} | {ms.max_val:.4f} |"
                )
            lines.append("")

        # Agent results
        if report.agent_results:
            lines.append("## Agent Evaluation Results")
            lines.append("")
            for ar in report.agent_results:
                lines.append(f"### Scenario: {ar.scenario_task}")
                lines.append("")
                lines.append(f"- **Task Completion:** {ar.task_completion:.2f}")
                lines.append(f"- **Tool Selection Accuracy:** {ar.tool_selection_accuracy:.2f}")
                lines.append(f"- **Tool Parameter Accuracy:** {ar.tool_parameter_accuracy:.2f}")
                lines.append(f"- **Trajectory Efficiency:** {ar.trajectory_efficiency:.2f}")
                lines.append(f"- **Error Recovery Rate:** {ar.error_recovery_rate:.2f}")
                lines.append(f"- **Goal Drift:** {ar.goal_drift:.2f}")
                lines.append(f"- **Reasoning Quality:** {ar.reasoning_quality:.2f}")
                lines.append(f"- **Total Steps:** {ar.total_steps}")
                lines.append(f"- **Total Latency:** {ar.total_latency_ms:.0f}ms")
                lines.append(f"- **Errors:** {ar.error_count}")
                lines.append("")

        # Multi-agent results
        if report.multi_agent_results:
            lines.append("## Multi-Agent Evaluation Results")
            lines.append("")
            for mar in report.multi_agent_results:
                lines.append(f"### Scenario: {mar.scenario_task}")
                lines.append("")
                lines.append(f"- **End-to-End Success:** {mar.end_to_end_success:.2f}")
                lines.append(f"- **Handoff Quality:** {mar.handoff_quality:.2f}")
                lines.append(f"- **Coordination Efficiency:** {mar.coordination_efficiency:.2f}")
                lines.append(f"- **Delegation Accuracy:** {mar.delegation_accuracy:.2f}")
                lines.append(f"- **Redundancy Rate:** {mar.redundancy_rate:.2f}")
                lines.append(f"- **Failure Cascade Rate:** {mar.failure_cascade_rate:.2f}")
                lines.append(f"- **Role Adherence:** {mar.role_adherence:.2f}")
                lines.append(f"- **Bottleneck Agent:** {mar.bottleneck_agent}")
                lines.append("")

        # Phase execution times
        if report.per_phase_execution_times:
            lines.append("## Phase Execution Times")
            lines.append("")
            lines.append("| Phase | Duration |")
            lines.append("|---|---|")
            for phase, ms in report.per_phase_execution_times.items():
                lines.append(f"| {phase} | {ms:.0f}ms |")
            lines.append("")

        # Footer
        lines.append("---")
        lines.append(f"*Generated at {datetime.now(timezone.utc).isoformat()}*")

        content = "\n".join(lines)
        Path(output_path).parent.mkdir(parents=True, exist_ok=True)
        with open(output_path, "w") as f:
            f.write(content)
        return output_path

    def from_job_record(
        self,
        job: EvaluationJobRecord,
        total_execution_time_ms: float = 0.0,
        total_inference_count: int = 0,
        per_phase_times: dict[str, float] | None = None,
    ) -> EvaluationReport:
        """Convert an EvaluationJobRecord into an EvaluationReport."""
        return EvaluationReport(
            job_id=job.job_id,
            system_type=job.system_type,
            system_id=job.system_id,
            dataset_id=job.dataset_id,
            timestamp=job.timestamp,
            metric_scores=job.metric_scores,
            judge_scores=job.judge_scores,
            agent_results=job.agent_results,
            multi_agent_results=job.multi_agent_results,
            pass_fail=job.pass_fail,
            total_execution_time_ms=total_execution_time_ms,
            per_phase_execution_times=per_phase_times,
            total_inference_count=total_inference_count,
        )
