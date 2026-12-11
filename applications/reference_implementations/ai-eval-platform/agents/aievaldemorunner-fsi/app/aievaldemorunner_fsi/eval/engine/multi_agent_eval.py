# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Multi-agent evaluator for scoring multi-agent system coordination.

Evaluates multi-agent trajectories against scenarios using per-agent evaluation
(via AgentEvaluator), deterministic coordination metrics, and LLM-judged
role adherence (via JudgeEvaluator).
"""

from __future__ import annotations

import statistics
from dataclasses import dataclass, field

from eval.engine.agent_eval import AgentEvaluator
from eval.engine.judge import JudgeEvaluator, JudgeResult
from eval.models.datasets import AgentScenario, MultiAgentScenario
from eval.models.results import AgentEvalResult, MultiAgentEvalResult
from eval.models.trajectories import MultiAgentTrajectory


# ---------------------------------------------------------------------------
# Batch result dataclass
# ---------------------------------------------------------------------------


@dataclass
class MultiAgentBatchResult:
    """Batch multi-agent evaluation result with per-scenario and aggregate scores."""

    per_scenario: list[MultiAgentEvalResult]
    system_aggregates: dict[str, dict]  # metric → {"mean", "median", "std_dev"}


# ---------------------------------------------------------------------------
# MultiAgentEvaluator
# ---------------------------------------------------------------------------


class MultiAgentEvaluator:
    """Evaluates multi-agent system coordination on top of individual agent performance.

    Parameters
    ----------
    agent_evaluator:
        An ``AgentEvaluator`` instance for evaluating each agent individually.
    judge:
        A ``JudgeEvaluator`` instance configured with the ``role_adherence``
        dimension for LLM-judged scoring.
    """

    def __init__(self, agent_evaluator: AgentEvaluator, judge: JudgeEvaluator) -> None:
        self.agent_evaluator = agent_evaluator
        self.judge = judge

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    async def evaluate(
        self,
        trajectory: MultiAgentTrajectory,
        scenario: MultiAgentScenario,
    ) -> MultiAgentEvalResult:
        """Evaluate a multi-agent execution."""

        # 1. Per-agent evaluation
        per_agent_results = await self._evaluate_per_agent(trajectory, scenario)

        # 2. Handoff quality
        handoff_quality = self._compute_handoff_quality(trajectory, scenario)

        # 3. Coordination efficiency
        coordination_efficiency = self._compute_coordination_efficiency(
            trajectory, scenario
        )

        # 4. Delegation accuracy
        delegation_accuracy = self._compute_delegation_accuracy(trajectory, scenario)

        # 5. Redundancy rate
        redundancy_rate = self._compute_redundancy_rate(trajectory)

        # 6. Failure cascade rate
        failure_cascade_rate = self._compute_failure_cascade_rate(
            trajectory, per_agent_results
        )

        # 7. Role adherence (LLM-judged)
        role_adherence = await self._compute_role_adherence(trajectory, scenario)

        # 8. Bottleneck agent
        bottleneck_agent = self._identify_bottleneck_agent(
            trajectory, per_agent_results
        )

        # 9. End-to-end success
        end_to_end_success = 1.0 if trajectory.success else 0.0

        # 10. Totals
        total_latency_ms = sum(
            agent_traj.total_latency_ms
            for agent_traj in trajectory.agent_trajectories.values()
        )
        total_steps_all_agents = sum(
            len(agent_traj.steps)
            for agent_traj in trajectory.agent_trajectories.values()
        )

        return MultiAgentEvalResult(
            scenario_task=scenario.task,
            end_to_end_success=end_to_end_success,
            handoff_quality=handoff_quality,
            coordination_efficiency=coordination_efficiency,
            delegation_accuracy=delegation_accuracy,
            redundancy_rate=redundancy_rate,
            failure_cascade_rate=failure_cascade_rate,
            role_adherence=role_adherence,
            bottleneck_agent=bottleneck_agent,
            per_agent_results=per_agent_results,
            total_latency_ms=total_latency_ms,
            total_steps_all_agents=total_steps_all_agents,
        )

    async def evaluate_batch(
        self,
        trajectories: list[MultiAgentTrajectory],
        scenarios: list[MultiAgentScenario],
    ) -> MultiAgentBatchResult:
        """Evaluate multiple multi-agent executions with aggregates."""

        per_scenario: list[MultiAgentEvalResult] = []
        for trajectory, scenario in zip(trajectories, scenarios):
            result = await self.evaluate(trajectory, scenario)
            per_scenario.append(result)

        system_aggregates = self._compute_aggregates(per_scenario)
        return MultiAgentBatchResult(
            per_scenario=per_scenario,
            system_aggregates=system_aggregates,
        )

    # ------------------------------------------------------------------
    # Per-agent evaluation
    # ------------------------------------------------------------------

    async def _evaluate_per_agent(
        self,
        trajectory: MultiAgentTrajectory,
        scenario: MultiAgentScenario,
    ) -> dict[str, AgentEvalResult]:
        """Evaluate each agent's trajectory individually."""
        per_agent_results: dict[str, AgentEvalResult] = {}

        for agent_name, agent_traj in trajectory.agent_trajectories.items():
            # Build an AgentScenario from the multi-agent scenario for this agent
            agent_scenario = AgentScenario(
                task=scenario.task,
                expected_tools=scenario.expected_tools,
                expected_params=scenario.expected_params,
                optimal_steps=scenario.optimal_steps,
                milestones=scenario.milestones,
            )
            result = await self.agent_evaluator.evaluate(agent_traj, agent_scenario)
            per_agent_results[agent_name] = result

        return per_agent_results

    # ------------------------------------------------------------------
    # Handoff quality
    # ------------------------------------------------------------------

    @staticmethod
    def _compute_handoff_quality(
        trajectory: MultiAgentTrajectory,
        scenario: MultiAgentScenario,
    ) -> float:
        """Compute handoff quality.

        For each handoff, compute the ratio of expected context fields
        present in the handoff's context_passed. Average across all handoffs.

        A missing handoff is a finding, not a free pass. This used to return 1.0
        whenever no handoff was observed, which made the metric one that could not
        fail: a system whose agents never passed anything to each other scored
        perfect handoff quality, and the score improved precisely as the evidence
        thinned. The absence of a handoff now scores 1.0 only when there was
        nothing to hand off -- a single agent, or a scenario expecting no context
        to cross.
        """
        if not trajectory.handoffs:
            agents_involved = len(trajectory.agent_trajectories or {})
            if agents_involved > 1 and scenario.expected_handoff_context:
                # Several agents ran and the scenario named context that had to
                # cross between them, yet no handoff was observed at all.
                return 0.0
            return 1.0

        if not scenario.expected_handoff_context:
            return 1.0

        scores: list[float] = []
        for handoff in trajectory.handoffs:
            present = sum(
                1
                for field_name in scenario.expected_handoff_context
                if field_name in handoff.context_passed
            )
            scores.append(present / len(scenario.expected_handoff_context))

        return sum(scores) / len(scores)

    # ------------------------------------------------------------------
    # Coordination efficiency
    # ------------------------------------------------------------------

    @staticmethod
    def _compute_coordination_efficiency(
        trajectory: MultiAgentTrajectory,
        scenario: MultiAgentScenario,
    ) -> float:
        """Compute coordination efficiency: work done relative to the optimal path.

        ``optimal_steps / actual_steps``, capped at 1.0, where actual steps are the
        tool calls the agents were observed to make across every role. Taking more
        steps than the scenario's optimal path lowers the score; taking none scores
        zero, because a system that did nothing did not coordinate efficiently.

        This replaces ``min((num_agents - 1) / max(num_handoffs, 1), 1.0)``, which
        measured only the shape of the topology. For any two-agent, one-handoff
        pipeline that expression is always exactly 1.0, so the metric could never
        fail and told you nothing about the agents' behaviour.
        """
        actual_steps = sum(
            len(agent_trajectory.steps)
            for agent_trajectory in trajectory.agent_trajectories.values()
        )
        if actual_steps == 0:
            return 0.0

        optimal_steps = getattr(scenario, "optimal_steps", 0) or 0
        if optimal_steps <= 0:
            # No optimal path declared, so efficiency cannot be judged. Report a
            # neutral pass rather than inventing a penalty.
            return 1.0

        return min(optimal_steps / actual_steps, 1.0)

    # ------------------------------------------------------------------
    # Delegation accuracy
    # ------------------------------------------------------------------

    @staticmethod
    def _compute_delegation_accuracy(
        trajectory: MultiAgentTrajectory,
        scenario: MultiAgentScenario,
    ) -> float:
        """Did the system route the work to the agents it was supposed to?

        Scored by comparing the agents that were actually delegated to -- the
        ``to_agent`` of every observed handoff -- against the set of agents the
        scenario says should have handled the task, which is
        ``expected_delegation.values()``. The keys are free-form labels for the
        kind of work ("investigation", "resolution"); they document the ground
        truth for a human reader and are deliberately not matched on.

        The score is the Jaccard overlap of expected and observed, so it is
        lowered by BOTH failure directions: never reaching a specialist the task
        required, and pulling in one it did not. Routing an equities settlement
        question to the fixed income desk is a real defect, and a metric that only
        measured recall would score that 1.0 as long as equities was also called.

        WHY THIS REPLACED THE PREVIOUS IMPLEMENTATION: it used to infer a "task
        type" as the first key of ``handoff.context_passed`` that also appeared in
        ``expected_delegation``, then compare ``to_agent`` to the value under that
        key. Those two vocabularies can never intersect. ``context_passed`` is
        built by the trace reader from the scenario's HANDOFF FIELDS, so its keys
        are always field names such as ``trade_id``/``notional``, while
        ``expected_delegation`` was keyed by work labels. So the inferred type was
        always None, nothing was ever checked, and the function returned
        ``0 / max(0, 1)`` -- a hard 0.0 on every run that observed a handoff, and
        1.0 on every run that observed none. Confirmed against all 28 stored
        multi-agent results: 27 scored exactly 0.0, and the single 1.0 was the run
        with zero handoffs. The metric had never once measured delegation.
        """
        expected_agents = {
            str(agent) for agent in (scenario.expected_delegation or {}).values() if agent
        }
        if not expected_agents:
            # No delegation declared, so there is nothing to be right or wrong
            # about. Neutral pass rather than an invented penalty.
            return 1.0

        observed_agents = {
            str(handoff.to_agent) for handoff in trajectory.handoffs if handoff.to_agent
        }
        if not observed_agents:
            # The scenario named agents that should have been delegated to and none
            # were. That is a finding, not an absence of evidence: the handoffs are
            # read from the same trace that proved the agents ran.
            return 0.0

        union = expected_agents | observed_agents
        return len(expected_agents & observed_agents) / len(union)

    # ------------------------------------------------------------------
    # Redundancy rate
    # ------------------------------------------------------------------

    @staticmethod
    def _compute_redundancy_rate(
        trajectory: MultiAgentTrajectory,
    ) -> float:
        """Compute redundancy rate.

        Find steps with identical (action, parameters) across different agents.
        redundancy_rate = duplicates / max(total_unique_actions, 1)
        """
        # Collect all (action, params_key) tuples per agent
        action_to_agents: dict[tuple, set[str]] = {}

        for agent_name, agent_traj in trajectory.agent_trajectories.items():
            for step in agent_traj.steps:
                # Create a hashable key from action and sorted parameters
                params_key = tuple(sorted(step.parameters.items()))
                action_key = (step.action, params_key)

                if action_key not in action_to_agents:
                    action_to_agents[action_key] = set()
                action_to_agents[action_key].add(agent_name)

        total_unique_actions = len(action_to_agents)
        duplicates = sum(
            1
            for agents in action_to_agents.values()
            if len(agents) > 1
        )

        return duplicates / max(total_unique_actions, 1)

    # ------------------------------------------------------------------
    # Failure cascade rate
    # ------------------------------------------------------------------

    @staticmethod
    def _compute_failure_cascade_rate(
        trajectory: MultiAgentTrajectory,
        per_agent_results: dict[str, AgentEvalResult],
    ) -> float:
        """Compute failure cascade rate.

        Find agents with task_completion < 0.5. For each, check if their
        downstream handoff recipient also has task_completion < 0.5.
        failure_cascade_rate = cascaded / max(total_failed, 1)
        Returns 0.0 if no failed agents.
        """
        failed_agents = {
            name
            for name, result in per_agent_results.items()
            if result.task_completion < 0.5
        }

        if not failed_agents:
            return 0.0

        # Build downstream map: agent -> set of agents they hand off to
        downstream: dict[str, set[str]] = {}
        for handoff in trajectory.handoffs:
            if handoff.from_agent not in downstream:
                downstream[handoff.from_agent] = set()
            downstream[handoff.from_agent].add(handoff.to_agent)

        cascaded = 0
        for failed_agent in failed_agents:
            recipients = downstream.get(failed_agent, set())
            for recipient in recipients:
                if recipient in failed_agents:
                    cascaded += 1
                    break  # Count each failed agent at most once

        return cascaded / max(len(failed_agents), 1)

    # ------------------------------------------------------------------
    # Role adherence (LLM-judged)
    # ------------------------------------------------------------------

    async def _compute_role_adherence(
        self,
        trajectory: MultiAgentTrajectory,
        scenario: MultiAgentScenario,
    ) -> float:
        """Compute role adherence using the JudgeEvaluator.

        Pass agent_roles and per-agent action lists to the judge.
        """
        # Build context with agent roles and their actions
        agent_actions: dict[str, list[str]] = {}
        for agent_name, agent_traj in trajectory.agent_trajectories.items():
            agent_actions[agent_name] = [step.action for step in agent_traj.steps]

        context = {
            "agent_roles": scenario.agent_roles,
            "agent_actions": agent_actions,
        }

        roles_summary = "\n".join(
            f"{name}: role={scenario.agent_roles.get(name, 'unknown')}, "
            f"actions={agent_actions.get(name, [])}"
            for name in trajectory.agent_trajectories
        )

        result: JudgeResult = await self.judge.evaluate(
            prompt=scenario.task,
            output=roles_summary,
            context=context,
        )

        return result.scores.get("role_adherence", 0.0)

    # ------------------------------------------------------------------
    # Bottleneck agent
    # ------------------------------------------------------------------

    @staticmethod
    def _identify_bottleneck_agent(
        trajectory: MultiAgentTrajectory,
        per_agent_results: dict[str, AgentEvalResult],
    ) -> str:
        """Identify the bottleneck agent.

        The agent with the highest total_latency_ms. If there's a tie,
        pick the one with the lowest task_completion.
        Returns empty string if no agents.
        """
        if not trajectory.agent_trajectories:
            return ""

        bottleneck = max(
            trajectory.agent_trajectories.keys(),
            key=lambda name: (
                trajectory.agent_trajectories[name].total_latency_ms,
                -(per_agent_results[name].task_completion if name in per_agent_results else 1.0),
            ),
        )
        return bottleneck

    # ------------------------------------------------------------------
    # Aggregate computation
    # ------------------------------------------------------------------

    @staticmethod
    def _compute_aggregates(
        results: list[MultiAgentEvalResult],
    ) -> dict[str, dict]:
        """Compute mean, median, std_dev for each system-level metric."""
        if not results:
            return {}

        numeric_fields = [
            "end_to_end_success",
            "handoff_quality",
            "coordination_efficiency",
            "delegation_accuracy",
            "redundancy_rate",
            "failure_cascade_rate",
            "role_adherence",
            "total_latency_ms",
            "total_steps_all_agents",
        ]

        aggregates: dict[str, dict] = {}
        for field_name in numeric_fields:
            values = [float(getattr(r, field_name)) for r in results]
            aggregates[field_name] = {
                "mean": statistics.mean(values),
                "median": statistics.median(values),
                "std_dev": (
                    statistics.stdev(values) if len(values) > 1 else 0.0
                ),
            }

        return aggregates
