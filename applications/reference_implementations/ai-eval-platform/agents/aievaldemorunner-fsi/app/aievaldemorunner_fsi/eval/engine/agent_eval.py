# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Agent evaluator for scoring single-agent trajectories.

Evaluates agent trajectories against scenarios using a combination of
deterministic metrics (tool accuracy, efficiency, error recovery) and
LLM-judged metrics (goal drift, reasoning quality).
"""

from __future__ import annotations

import json
import statistics
from dataclasses import dataclass, field

from eval.engine.judge import JudgeEvaluator, JudgeResult
from eval.models.datasets import AgentScenario
from eval.models.results import AgentEvalResult
from eval.models.trajectories import AgentTrajectory


# ---------------------------------------------------------------------------
# Batch result dataclass
# ---------------------------------------------------------------------------


@dataclass
class AgentBatchResult:
    """Batch agent evaluation result with per-scenario and aggregate scores."""

    per_scenario: list[AgentEvalResult]
    aggregates: dict[str, dict]  # metric → {"mean", "median", "std_dev"}


# ---------------------------------------------------------------------------
# AgentEvaluator
# ---------------------------------------------------------------------------


class AgentEvaluator:
    """Evaluates single-agent trajectories against scenarios.

    Parameters
    ----------
    judge:
        A ``JudgeEvaluator`` instance configured with ``goal_drift`` and
        ``reasoning_quality`` dimensions for LLM-judged scoring.
    """

    def __init__(self, judge: JudgeEvaluator) -> None:
        self.judge = judge

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    async def evaluate(
        self, trajectory: AgentTrajectory, scenario: AgentScenario
    ) -> AgentEvalResult:
        """Evaluate a single agent trajectory against its scenario."""

        # Deterministic metrics
        task_completion = self._compute_task_completion(trajectory, scenario)
        tool_selection_accuracy = self._compute_tool_selection_accuracy(
            trajectory, scenario
        )
        tool_parameter_accuracy = self._compute_tool_parameter_accuracy(
            trajectory, scenario
        )
        trajectory_efficiency = self._compute_trajectory_efficiency(
            trajectory, scenario
        )
        error_recovery_rate = self._compute_error_recovery_rate(trajectory)

        # LLM-judged metrics (trajectory)
        goal_drift = await self._compute_goal_drift(trajectory, scenario)
        reasoning_quality = await self._compute_reasoning_quality(
            trajectory, scenario
        )

        # LLM-judged metrics (result) — score final output against expected result
        result_correctness: float | None = None
        result_relevance: float | None = None
        if scenario.expected_result is not None:
            result_correctness = await self._compute_result_correctness(
                trajectory, scenario
            )
            result_relevance = await self._compute_result_relevance(
                trajectory, scenario
            )

        # Latency metrics
        total_latency_ms = trajectory.total_latency_ms
        per_step_latency = [step.latency_ms for step in trajectory.steps]
        total_steps = len(trajectory.steps)
        error_count = sum(
            1 for step in trajectory.steps if step.error is not None
        )

        return AgentEvalResult(
            scenario_task=scenario.task,
            task_completion=task_completion,
            tool_selection_accuracy=tool_selection_accuracy,
            tool_parameter_accuracy=tool_parameter_accuracy,
            trajectory_efficiency=trajectory_efficiency,
            error_recovery_rate=error_recovery_rate,
            goal_drift=goal_drift,
            reasoning_quality=reasoning_quality,
            result_correctness=result_correctness,
            result_relevance=result_relevance,
            total_latency_ms=total_latency_ms,
            per_step_latency=per_step_latency,
            total_steps=total_steps,
            error_count=error_count,
        )

    async def evaluate_batch(
        self,
        trajectories: list[AgentTrajectory],
        scenarios: list[AgentScenario],
    ) -> AgentBatchResult:
        """Evaluate multiple trajectories with per-scenario + aggregate results."""

        per_scenario: list[AgentEvalResult] = []
        for trajectory, scenario in zip(trajectories, scenarios):
            result = await self.evaluate(trajectory, scenario)
            per_scenario.append(result)

        aggregates = self._compute_aggregates(per_scenario)
        return AgentBatchResult(
            per_scenario=per_scenario, aggregates=aggregates
        )

    # ------------------------------------------------------------------
    # Deterministic metrics
    # ------------------------------------------------------------------

    @staticmethod
    def _compute_task_completion(
        trajectory: AgentTrajectory, scenario: AgentScenario
    ) -> float:
        """Compute task completion score.

        If the scenario has milestones, partial credit is awarded based on
        the fraction of milestones achieved. A milestone is "achieved" if
        any step's action or result contains the milestone text
        (case-insensitive).

        If no milestones are defined, returns 1.0 if the trajectory
        succeeded, 0.0 otherwise.
        """
        if scenario.milestones:
            achieved = 0
            for milestone in scenario.milestones:
                milestone_lower = milestone.lower()
                for step in trajectory.steps:
                    action_match = milestone_lower in step.action.lower()
                    result_str = (
                        str(step.result).lower() if step.result is not None else ""
                    )
                    result_match = milestone_lower in result_str
                    if action_match or result_match:
                        achieved += 1
                        break
            return achieved / len(scenario.milestones)

        return 1.0 if trajectory.success else 0.0

    @staticmethod
    def _compute_tool_selection_accuracy(
        trajectory: AgentTrajectory, scenario: AgentScenario
    ) -> float:
        """Compute tool selection accuracy.

        accuracy = correct_tools_called / max(total_tools_called, 1)
        where correct means the tool is in the scenario's expected_tools.
        """
        tools_called = [step.action for step in trajectory.steps]
        correct = sum(1 for tool in tools_called if tool in scenario.expected_tools)
        return correct / max(len(tools_called), 1)

    @staticmethod
    def _compute_tool_parameter_accuracy(
        trajectory: AgentTrajectory, scenario: AgentScenario
    ) -> float:
        """Compute tool parameter accuracy.

        For each step whose action is in expected_params, compare the step's
        parameters against the expected parameters. Score = matching keys /
        total expected keys. Average across all matched steps.

        Returns 1.0 if no expected params are defined.
        """
        if not scenario.expected_params:
            return 1.0

        scores: list[float] = []
        for step in trajectory.steps:
            if step.action in scenario.expected_params:
                expected = scenario.expected_params[step.action]
                if not expected:
                    scores.append(1.0)
                    continue
                matching = sum(
                    1
                    for key, value in expected.items()
                    if key in step.parameters and step.parameters[key] == value
                )
                scores.append(matching / len(expected))

        if not scores:
            return 1.0

        return sum(scores) / len(scores)

    @staticmethod
    def _compute_trajectory_efficiency(
        trajectory: AgentTrajectory, scenario: AgentScenario
    ) -> float:
        """Compute trajectory efficiency, capped at 1.0.

        efficiency = optimal_steps / max(actual_steps, 1)
        """
        return min(
            scenario.optimal_steps / max(len(trajectory.steps), 1), 1.0
        )

    @staticmethod
    def _compute_error_recovery_rate(trajectory: AgentTrajectory) -> float:
        """Compute error recovery rate.

        For each step with a non-null error, check if a later step with the
        same action has a null error. Recovery rate = recovered / total_errors.

        Returns 1.0 if there are no errors.
        """
        error_steps = [
            (i, step)
            for i, step in enumerate(trajectory.steps)
            if step.error is not None
        ]

        if not error_steps:
            return 1.0

        recovered = 0
        for idx, error_step in error_steps:
            for later_step in trajectory.steps[idx + 1 :]:
                if (
                    later_step.action == error_step.action
                    and later_step.error is None
                ):
                    recovered += 1
                    break

        return recovered / len(error_steps)

    # ------------------------------------------------------------------
    # LLM-judged metrics
    # ------------------------------------------------------------------

    async def _compute_goal_drift(
        self, trajectory: AgentTrajectory, scenario: AgentScenario
    ) -> float:
        """Compute goal drift using the JudgeEvaluator."""
        steps_summary = "\n".join(
            f"Step {s.step_number}: action={s.action}, result={s.result}"
            for s in trajectory.steps
        )
        context = {
            "task_description": scenario.task,
            "trajectory_steps": steps_summary,
        }

        result: JudgeResult = await self.judge.evaluate(
            prompt=scenario.task,
            output=steps_summary,
            context=context,
        )

        return result.scores.get("goal_drift", 0.0)

    async def _compute_reasoning_quality(
        self, trajectory: AgentTrajectory, scenario: AgentScenario
    ) -> float:
        """Compute reasoning quality using the JudgeEvaluator."""
        steps_summary = "\n".join(
            f"Step {s.step_number}: action={s.action}, result={s.result}"
            for s in trajectory.steps
        )
        context = {
            "task": scenario.task,
            "trajectory": steps_summary,
            "final_output": trajectory.final_output,
        }

        result: JudgeResult = await self.judge.evaluate(
            prompt=scenario.task,
            output=trajectory.final_output,
            context=context,
        )

        return result.scores.get("reasoning_quality", 0.0)

    async def _compute_result_correctness(
        self, trajectory: AgentTrajectory, scenario: AgentScenario
    ) -> float:
        """Score the agent's final output against the expected result for correctness."""
        result: JudgeResult = await self.judge.evaluate(
            prompt=(
                f"Task: {scenario.task}\n\n"
                f"Expected Result: {scenario.expected_result}\n\n"
                f"Actual Result: {trajectory.final_output}\n\n"
                "Score the actual result on correctness compared to the expected result."
            ),
            output=trajectory.final_output,
            context={
                "task": scenario.task,
                "expected_result": scenario.expected_result,
            },
        )
        # Normalize 1-5 judge score to 0-1
        raw = result.scores.get("correctness", result.scores.get("goal_drift", 0.0))
        return min(raw / 5.0, 1.0) if raw > 1.0 else raw

    async def _compute_result_relevance(
        self, trajectory: AgentTrajectory, scenario: AgentScenario
    ) -> float:
        """Score the agent's final output for relevance to the original task."""
        result: JudgeResult = await self.judge.evaluate(
            prompt=(
                f"Task: {scenario.task}\n\n"
                f"Agent's Response: {trajectory.final_output}\n\n"
                "Score how relevant and helpful this response is to the original task."
            ),
            output=trajectory.final_output,
            context={
                "task": scenario.task,
                "expected_result": scenario.expected_result,
            },
        )
        # Normalize 1-5 judge score to 0-1
        raw = result.scores.get("relevance", result.scores.get("reasoning_quality", 0.0))
        return min(raw / 5.0, 1.0) if raw > 1.0 else raw

    # ------------------------------------------------------------------
    # Aggregate computation
    # ------------------------------------------------------------------

    @staticmethod
    def _compute_aggregates(
        results: list[AgentEvalResult],
    ) -> dict[str, dict]:
        """Compute mean, median, std_dev for each numeric metric."""
        if not results:
            return {}

        numeric_fields = [
            "task_completion",
            "tool_selection_accuracy",
            "tool_parameter_accuracy",
            "trajectory_efficiency",
            "error_recovery_rate",
            "goal_drift",
            "reasoning_quality",
            "result_correctness",
            "result_relevance",
            "total_latency_ms",
            "total_steps",
            "error_count",
        ]

        aggregates: dict[str, dict] = {}
        for field_name in numeric_fields:
            values = [
                float(getattr(r, field_name))
                for r in results
                if getattr(r, field_name) is not None
            ]
            if not values:
                continue
            aggregates[field_name] = {
                "mean": statistics.mean(values),
                "median": statistics.median(values),
                "std_dev": (
                    statistics.stdev(values) if len(values) > 1 else 0.0
                ),
            }

        return aggregates
