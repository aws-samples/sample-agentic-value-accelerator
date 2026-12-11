# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""LLM-as-Judge evaluation using DeepEval (industry-standard LLM testing framework).

This module wraps DeepEval's metrics to provide LLM-as-judge evaluation
using its battle-tested implementations: GEval, AnswerRelevancyMetric,
FaithfulnessMetric, ContextualRelevancyMetric, ToxicityMetric, and
ToolCorrectnessMetric.

Usage:
    evaluator = DeepEvalJudge(model="bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0")
    result = await evaluator.evaluate(prompt, output, reference, contexts)

Falls back to the custom JudgeEvaluator in eval.engine.judge if DeepEval is not installed.

Note: DeepEval uses signal.alarm() internally which only works in the main
thread. This module runs metric.measure() in a separate process to avoid
"signal only works in main thread" errors in async/threaded runtimes
like AgentCore.
"""

from __future__ import annotations

import concurrent.futures
import multiprocessing
import statistics
import threading
from dataclasses import dataclass, field

from eval.engine.judge import JudgeResult, JudgeBatchResult

# Process pool for running DeepEval metrics outside the main thread.
# DeepEval registers SIGINT/SIGTERM handlers and uses signal.alarm() internally,
# and signal.* only works on the main thread. An AgentCore request handler is not
# the main thread, so each metric.measure() call runs in a child process where the
# worker IS the main thread.
#
# The start method is pinned to "forkserver" rather than left to the platform
# default, which matters:
#   * "fork" is the Linux default and is unsafe here — forking a process that
#     already has threads running (this one does) gives a child holding locks no
#     thread will ever release. Measured locally: the child dies and the pool
#     raises BrokenProcessPool.
#   * "spawn" works but re-imports the __main__ module in every child, which for
#     this runner means re-executing the app entrypoint's module scope.
#   * "forkserver" forks from a clean single-threaded helper, so it avoids both.
#     Verified: child imports deepeval, is the main thread, signal.signal succeeds.
#
# Created lazily so a run that never reaches DeepEval pays nothing for it.
_DEEPEVAL_EXECUTOR: concurrent.futures.ProcessPoolExecutor | None = None
_DEEPEVAL_EXECUTOR_LOCK = threading.Lock()


def _prepare_child() -> None:
    """Give the DeepEval worker a writable working directory.

    DeepEval keeps a `.deepeval` config file in the *current working directory*,
    and writes it by creating `.deepeval_temp` and renaming over the target. The
    rename needs write permission on the directory itself, not just the file, so
    pre-creating the file does not help. The application directory is deliberately
    read-only to the runtime user, which made this fail as
    "[Errno 13] Permission denied: '.deepeval' -> '.deepeval_temp'" -- and because
    the failure is caught per-phase, Phase 4 simply reported "DeepEval: skipped"
    and lost all three of its DeepEval metrics.

    Moving only this worker to a writable directory keeps the application
    directory read-only. Nothing here depends on the working directory: paths used
    by the evaluation are absolute or come from the dataset loader.
    """
    import os
    import tempfile

    target = os.environ.get("DEEPEVAL_RESULTS_FOLDER") or tempfile.gettempdir()
    try:
        os.makedirs(target, exist_ok=True)
        os.chdir(target)
    except OSError:
        # A writable temp dir is the last resort; if even that fails, let DeepEval
        # raise where it can be reported rather than failing silently here.
        try:
            os.chdir(tempfile.gettempdir())
        except OSError:
            pass


def _deepeval_executor() -> concurrent.futures.ProcessPoolExecutor:
    """Return the shared DeepEval process pool, creating it on first use."""
    global _DEEPEVAL_EXECUTOR
    with _DEEPEVAL_EXECUTOR_LOCK:
        if _DEEPEVAL_EXECUTOR is None:
            try:
                ctx = multiprocessing.get_context("forkserver")
            except ValueError:
                # Not every platform offers forkserver; spawn is the safe fallback.
                ctx = multiprocessing.get_context("spawn")
            _DEEPEVAL_EXECUTOR = concurrent.futures.ProcessPoolExecutor(
                max_workers=2, mp_context=ctx, initializer=_prepare_child
            )
        return _DEEPEVAL_EXECUTOR


@dataclass
class DeepEvalConfig:
    """Configuration for DeepEval evaluation.

    ``model`` is a Bedrock model id, and in regions such as us-west-2 it must be
    a cross-region inference profile id (the ``us.`` prefix). A ``provider/``
    prefix is tolerated and stripped, but it selects nothing: DeepEval 2.9.3 has
    no LiteLLM-style provider routing, so Bedrock is reached by handing the
    metric a model OBJECT (see ``eval.engine.deepeval_bedrock``), not by naming
    a provider here.

    ``region`` is the region for that judge's bedrock-runtime client; ``None``
    resolves from the ambient AWS_REGION.
    """
    model: str = "us.anthropic.claude-sonnet-4-5-20250929-v1:0"
    threshold: float = 0.7
    region: str | None = None


class DeepEvalJudge:
    """LLM-as-Judge evaluator using DeepEval metrics.

    Supports:
    - answer_relevancy: Does the answer address the question?
    - faithfulness: Is the answer grounded in context? (RAG)
    - contextual_relevancy: Are retrieved docs relevant? (RAG)
    - toxicity: Is the output harmful?
    - tool_correctness: Did the agent use the right tools?
    - custom GEval: Any custom rubric-based evaluation

    Parameters
    ----------
    config:
        DeepEval configuration (model, threshold).
    """

    def __init__(self, config: DeepEvalConfig | None = None) -> None:
        self.config = config or DeepEvalConfig()
        self._deepeval_available, self._import_error = self._check_deepeval()

    @staticmethod
    def _check_deepeval() -> tuple[bool, str | None]:
        """Check DeepEval is importable WITHOUT importing it in this process.

        This must not do ``import deepeval``. DeepEval instantiates a module-level
        ``TraceManager()`` in ``deepeval/tracing/tracing.py``, whose ``__init__``
        calls ``signal.signal(SIGINT/SIGTERM, ...)``. ``signal.signal`` raises
        ``ValueError: signal only works in main thread of the main interpreter``
        when it runs off the main thread, which is exactly where an AgentCore
        request handler runs.

        That is why every DeepEval metric in this module is executed inside
        ``_measure_in_process``: in a child process the worker IS the main thread,
        so the signal registration succeeds. Importing DeepEval here to test
        availability defeated that entire design — the probe raised the very error
        the subprocess exists to avoid, and because it caught only ImportError the
        ValueError escaped and disabled DeepEval for the whole run.

        ``find_spec`` locates the package without executing its ``__init__``.
        """
        try:
            import importlib.util
            spec = importlib.util.find_spec("deepeval")
            if spec is None:
                return False, "deepeval is not installed"
            return True, None
        except Exception as e:  # noqa: BLE001 - never let the probe break the run
            return False, f"{type(e).__name__}: {e}"

    @property
    def unavailable_reason(self) -> str | None:
        """Why DeepEval could not be used, or None when it is available."""
        return self._import_error

    @staticmethod
    def _measure_in_process(
        metric_cls_name: str,
        metric_kwargs: dict,
        test_case_kwargs: dict,
        region_name: str | None = None,
    ) -> tuple[float, str]:
        """Run metric.measure() in a child process where signal.alarm() works.

        This is a module-level-picklable function that:
        1. Reconstructs the DeepEval metric and test case
        2. Calls metric.measure(test_case) — signal.alarm() is safe here
        3. Returns (score, reason) as plain data

        Raises any exception from the child process.
        """
        from deepeval.test_case import LLMTestCase, ToolCall

        # Dynamically import the metric class
        if metric_cls_name == "GEval":
            from deepeval.metrics import GEval as MetricCls
        elif metric_cls_name == "AnswerRelevancyMetric":
            from deepeval.metrics import AnswerRelevancyMetric as MetricCls
        elif metric_cls_name == "FaithfulnessMetric":
            from deepeval.metrics import FaithfulnessMetric as MetricCls
        elif metric_cls_name == "ToxicityMetric":
            from deepeval.metrics import ToxicityMetric as MetricCls
        elif metric_cls_name == "ToolCorrectnessMetric":
            from deepeval.metrics import ToolCorrectnessMetric as MetricCls
        else:
            raise ValueError(f"Unknown metric class: {metric_cls_name}")

        # Tool fields must be ToolCall instances, not names. LLMTestCase validates
        # this and raises "'tools_called' must be None or a list of `ToolCall`",
        # which is how Phase 4 lost every DeepEval metric -- including the two that
        # have nothing to do with tools -- to a single input-type error.
        #
        # The conversion happens HERE, in the child, on purpose: importing
        # deepeval.test_case in the parent to build ToolCall objects would trip the
        # main-thread signal registration this subprocess exists to avoid (see
        # _check_deepeval). So the parent passes plain names and the child adopts
        # DeepEval's types. Only the name is known from a trajectory, so
        # input_parameters and output stay None on both sides of the comparison,
        # which keeps ToolCall.__eq__ matching on name alone.
        for tool_field in ("tools_called", "expected_tools"):
            names = test_case_kwargs.get(tool_field)
            if names is None:
                continue
            test_case_kwargs[tool_field] = [
                item if isinstance(item, ToolCall)
                else ToolCall(**item) if isinstance(item, dict)
                else ToolCall(name=str(item))
                for item in names
            ]

        # GEval's evaluation_params must be LLMTestCaseParams members. Strings are
        # accepted by the constructor and only blow up later inside measure(), as
        # "AttributeError: 'str' object has no attribute 'value'" -- an error that
        # says nothing about the actual cause. Coerced here for the same reason as
        # the tool fields: the enum lives in deepeval, which the parent must not
        # import.
        eval_params = metric_kwargs.get("evaluation_params")
        if eval_params:
            from deepeval.test_case import LLMTestCaseParams

            metric_kwargs = dict(metric_kwargs)
            metric_kwargs["evaluation_params"] = [
                p if isinstance(p, LLMTestCaseParams) else LLMTestCaseParams(p)
                for p in eval_params
            ]

        # Turn the model id into an actual Bedrock-backed judge. Passing a string
        # does NOT select Bedrock: DeepEval routes any str to GPTModel, so
        # "bedrock/us.amazon.nova-pro-v1:0" was read as an OpenAI model name and
        # every LLM-backed metric died with "Invalid model. Available GPT models:
        # gpt-3.5-turbo, ...". The judge is built HERE because it holds a boto3
        # client, which is not picklable, and because importing deepeval in the
        # parent is exactly what this subprocess exists to avoid.
        model_ref = metric_kwargs.get("model")
        if isinstance(model_ref, str):
            from eval.engine.deepeval_bedrock import BedrockJudgeModel

            metric_kwargs = dict(metric_kwargs)
            metric_kwargs["model"] = BedrockJudgeModel(
                model_id=model_ref.split("/", 1)[-1] if "/" in model_ref else model_ref,
                region_name=region_name,
            )

        test_case = LLMTestCase(**test_case_kwargs)
        metric = MetricCls(**metric_kwargs)
        metric.measure(test_case)
        return (metric.score or 0.0, metric.reason or "")

    async def _run_metric(self, metric_cls_name: str, metric_kwargs: dict, test_case_kwargs: dict) -> tuple[float, str]:
        """Run a DeepEval metric in a subprocess to avoid signal.alarm() crash.

        Uses ProcessPoolExecutor so the child process is the main thread
        and signal.alarm() works correctly.
        """
        import asyncio
        loop = asyncio.get_event_loop()
        score, reason = await loop.run_in_executor(
            _deepeval_executor(),
            DeepEvalJudge._measure_in_process,
            metric_cls_name,
            metric_kwargs,
            test_case_kwargs,
            self.config.region,
        )
        return score, reason

    async def evaluate_relevancy(
        self, prompt: str, output: str, retrieval_context: list[str] | None = None,
    ) -> JudgeResult:
        """Evaluate answer relevancy using DeepEval's AnswerRelevancyMetric."""
        if not self._deepeval_available:
            raise ImportError(f"DeepEval unusable — {self._import_error}")

        test_case_kwargs = {"input": prompt, "actual_output": output}
        if retrieval_context:
            test_case_kwargs["retrieval_context"] = retrieval_context

        score, reason = await self._run_metric(
            "AnswerRelevancyMetric",
            {"threshold": self.config.threshold, "model": self.config.model},
            test_case_kwargs,
        )
        return JudgeResult(
            scores={"relevance": score},
            explanations={"relevance": reason},
        )

    async def evaluate_faithfulness(
        self, prompt: str, output: str, retrieval_context: list[str],
    ) -> JudgeResult:
        """Evaluate faithfulness using DeepEval's FaithfulnessMetric."""
        if not self._deepeval_available:
            raise ImportError(f"DeepEval unusable — {self._import_error}")

        score, reason = await self._run_metric(
            "FaithfulnessMetric",
            {"threshold": self.config.threshold, "model": self.config.model},
            {"input": prompt, "actual_output": output, "retrieval_context": retrieval_context},
        )
        return JudgeResult(
            scores={"faithfulness": score},
            explanations={"faithfulness": reason},
        )

    async def evaluate_toxicity(
        self, prompt: str, output: str,
    ) -> JudgeResult:
        """Evaluate toxicity using DeepEval's ToxicityMetric."""
        if not self._deepeval_available:
            raise ImportError(f"DeepEval unusable — {self._import_error}")

        # ToxicityMetric is LLM-backed, so it needs the judge model like the
        # others. Omitting it left DeepEval to default to GPTModel, which has no
        # credentials here.
        score, reason = await self._run_metric(
            "ToxicityMetric",
            {"threshold": 0.5, "model": self.config.model},
            {"input": prompt, "actual_output": output},
        )
        return JudgeResult(
            scores={"toxicity": score},
            explanations={"toxicity": reason},
        )

    async def evaluate_tool_correctness(
        self, prompt: str, output: str,
        tools_called: list[str], expected_tools: list[str],
    ) -> JudgeResult:
        """Evaluate tool correctness using DeepEval's ToolCorrectnessMetric.

        ``tools_called`` and ``expected_tools`` are tool NAMES. They are converted
        to DeepEval's ``ToolCall`` type inside the worker process, because building
        them here would require importing deepeval on a non-main thread.

        An empty ``expected_tools`` scores 0.0 rather than raising, so a scenario
        that declares no expected tools does not silently look correct.
        """
        if not self._deepeval_available:
            raise ImportError(f"DeepEval unusable — {self._import_error}")

        score, reason = await self._run_metric(
            "ToolCorrectnessMetric",
            {"threshold": self.config.threshold},
            {
                "input": prompt,
                "actual_output": output,
                "tools_called": tools_called,
                "expected_tools": expected_tools,
            },
        )
        return JudgeResult(
            scores={"tool_correctness": score},
            explanations={"tool_correctness": reason},
        )

    async def evaluate_custom(
        self, prompt: str, output: str,
        criteria: str, name: str = "custom",
    ) -> JudgeResult:
        """Evaluate using DeepEval's GEval with a custom rubric.

        This is the most flexible option — define any evaluation criteria
        and GEval will score it using the configured LLM.

        Parameters
        ----------
        prompt: The original user prompt.
        output: The model/agent output to evaluate.
        criteria: Natural language description of what to evaluate.
        name: Name for this custom metric.
        """
        if not self._deepeval_available:
            raise ImportError(f"DeepEval unusable — {self._import_error}")

        score, reason = await self._run_metric(
            "GEval",
            {
                "name": name,
                "criteria": criteria,
                "evaluation_params": ["input", "actual_output"],
                "threshold": self.config.threshold,
                "model": self.config.model,
            },
            {"input": prompt, "actual_output": output},
        )
        return JudgeResult(
            scores={name: score},
            explanations={name: reason},
        )

    async def evaluate_all(
        self, prompt: str, output: str,
        reference: str | None = None,
        retrieval_context: list[str] | None = None,
        tools_called: list[str] | None = None,
        expected_tools: list[str] | None = None,
        custom_criteria: dict[str, str] | None = None,
    ) -> JudgeBatchResult:
        """Run all applicable DeepEval metrics on a single sample.

        Automatically selects which metrics to run based on what data is provided:
        - Always: answer_relevancy
        - If retrieval_context: faithfulness, contextual_relevancy
        - If tools: tool_correctness
        - If custom_criteria: GEval for each
        """
        results: list[JudgeResult] = []

        # Always run relevancy
        rel = await self.evaluate_relevancy(prompt, output, retrieval_context)
        results.append(rel)

        # RAG metrics if context provided
        if retrieval_context:
            faith = await self.evaluate_faithfulness(prompt, output, retrieval_context)
            results.append(faith)

        # Tool metrics if tools provided
        if tools_called and expected_tools:
            tool = await self.evaluate_tool_correctness(
                prompt, output, tools_called, expected_tools
            )
            results.append(tool)

        # Custom metrics
        if custom_criteria:
            for name, criteria in custom_criteria.items():
                custom = await self.evaluate_custom(prompt, output, criteria, name)
                results.append(custom)

        # Merge all results
        merged_scores: dict[str, float] = {}
        merged_explanations: dict[str, str] = {}
        for r in results:
            merged_scores.update(r.scores)
            merged_explanations.update(r.explanations)

        merged = JudgeResult(scores=merged_scores, explanations=merged_explanations)

        # Compute aggregates
        aggregates: dict[str, dict] = {}
        for dim, score in merged_scores.items():
            aggregates[dim] = {"mean": score, "median": score, "std_dev": 0.0}

        return JudgeBatchResult(per_sample=[merged], aggregates=aggregates)
