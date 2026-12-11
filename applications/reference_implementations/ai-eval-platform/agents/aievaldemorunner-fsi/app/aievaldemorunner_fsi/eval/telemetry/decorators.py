# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Tracing decorators for evaluation components.

These decorators add OpenTelemetry spans to evaluation functions
without modifying the original code. They capture:
- Function name, arguments, and return values as span attributes
- Timing (automatic via span start/end)
- Errors (automatic via span status)
- Custom attributes for eval-specific context

Usage:
    @trace_eval("bleu")
    async def compute_bleu(outputs, references):
        ...

    @trace_model_call("bedrock")
    async def generate(prompt):
        ...

    @trace_agent_step("lookup_order")
    async def execute_tool(params):
        ...
"""

from __future__ import annotations

import functools
import json
from typing import Any, Callable

from opentelemetry import trace
from opentelemetry.trace import StatusCode

from .setup import get_tracer


def trace_eval(metric_name: str) -> Callable:
    """Decorator that traces an evaluation metric computation.

    Creates a span named "eval.{metric_name}" with attributes:
    - eval.metric: metric name
    - eval.num_samples: number of samples evaluated
    - eval.score_mean: mean score (if available in result)
    """
    def decorator(func: Callable) -> Callable:
        @functools.wraps(func)
        async def wrapper(*args, **kwargs):
            tracer = get_tracer()
            with tracer.start_as_current_span(
                f"eval.{metric_name}",
                attributes={"eval.metric": metric_name},
            ) as span:
                try:
                    result = await func(*args, **kwargs)

                    # Try to extract sample count and mean score
                    if hasattr(result, "per_sample"):
                        span.set_attribute("eval.num_samples", len(result.per_sample))
                    if hasattr(result, "mean"):
                        span.set_attribute("eval.score_mean", result.mean)

                    span.set_status(StatusCode.OK)
                    return result
                except Exception as exc:
                    span.set_status(StatusCode.ERROR, str(exc))
                    span.record_exception(exc)
                    raise

        return wrapper
    return decorator


def trace_model_call(provider: str) -> Callable:
    """Decorator that traces a model inference call — LangSmith-style.

    Creates a span named "model.{provider}.generate" with full details:
    - model.provider, model.id, model.region
    - input.prompt (full text), input.system_prompt
    - input.temperature, input.max_tokens, input.top_p
    - output.response (full text), output.response_length
    - tokens.input, tokens.output, tokens.total
    - cost.estimated_usd
    - timing.latency_ms, timing.retry_count
    - output.stop_reason
    """
    def decorator(func: Callable) -> Callable:
        @functools.wraps(func)
        async def wrapper(self, prompt: str, params: dict | None = None, **kwargs):
            tracer = get_tracer()
            model_id = getattr(self, "model_id", "unknown")
            region = getattr(self, "region_name", "unknown")
            system_prompt = getattr(self, "system_prompt", None)

            with tracer.start_as_current_span(
                f"model.{provider}.generate",
                attributes={
                    "model.provider": provider,
                    "model.id": model_id,
                    "model.region": region,
                    "input.prompt": prompt[:4000],  # truncate very long prompts
                    "input.prompt_length": len(prompt),
                },
            ) as span:
                if system_prompt:
                    span.set_attribute("input.system_prompt", system_prompt[:2000])
                if params:
                    span.set_attribute("input.temperature", params.get("temperature", -1))
                    span.set_attribute("input.max_tokens", params.get("max_tokens", -1))
                    span.set_attribute("input.top_p", params.get("top_p", -1))

                try:
                    result = await func(self, prompt, params, **kwargs)

                    # Log full response
                    span.set_attribute("output.response", result[:4000])
                    span.set_attribute("output.response_length", len(result))

                    # Log token usage and cost from last_call metadata
                    last_call = getattr(self, "last_call", None)
                    if last_call and isinstance(last_call, dict):
                        span.set_attribute("tokens.input", last_call.get("input_tokens", 0))
                        span.set_attribute("tokens.output", last_call.get("output_tokens", 0))
                        span.set_attribute("tokens.total", last_call.get("total_tokens", 0))
                        span.set_attribute("cost.estimated_usd", last_call.get("estimated_cost_usd", 0.0))
                        span.set_attribute("timing.latency_ms", last_call.get("latency_ms", 0.0))
                        span.set_attribute("timing.retry_count", last_call.get("retry_count", 0))
                        span.set_attribute("output.stop_reason", last_call.get("stop_reason", "unknown"))

                    span.set_status(StatusCode.OK)
                    return result
                except Exception as exc:
                    span.set_attribute("output.error", str(exc)[:1000])
                    span.set_attribute("output.error_type", type(exc).__name__)

                    last_call = getattr(self, "last_call", None)
                    if last_call and isinstance(last_call, dict):
                        span.set_attribute("timing.retry_count", last_call.get("retry_count", 0))

                    span.set_status(StatusCode.ERROR, str(exc))
                    span.record_exception(exc)
                    raise
                    span.set_status(StatusCode.OK)
                    return result
                except Exception as exc:
                    span.set_status(StatusCode.ERROR, str(exc))
                    span.record_exception(exc)
                    raise

        return wrapper
    return decorator


def trace_agent_step(step_name: str | None = None) -> Callable:
    """Decorator that traces an agent tool call or execution step.

    Creates a span named "agent.step.{step_name}" with attributes:
    - agent.step.name: tool/action name
    - agent.step.parameters: JSON-serialized parameters
    - agent.step.success: whether the step succeeded
    - agent.step.latency_ms: step latency
    """
    def decorator(func: Callable) -> Callable:
        @functools.wraps(func)
        async def wrapper(*args, **kwargs):
            tracer = get_tracer()
            name = step_name or func.__name__

            with tracer.start_as_current_span(
                f"agent.step.{name}",
                attributes={"agent.step.name": name},
            ) as span:
                try:
                    result = await func(*args, **kwargs)

                    if hasattr(result, "success"):
                        span.set_attribute("agent.step.success", result.success)
                    if hasattr(result, "total_latency_ms"):
                        span.set_attribute("agent.step.latency_ms", result.total_latency_ms)
                    if hasattr(result, "steps"):
                        span.set_attribute("agent.step.count", len(result.steps))

                    span.set_status(StatusCode.OK)
                    return result
                except Exception as exc:
                    span.set_status(StatusCode.ERROR, str(exc))
                    span.record_exception(exc)
                    raise

        return wrapper
    return decorator


def trace_eval_run(run_name: str | None = None) -> Callable:
    """Decorator that traces an entire evaluation run (pipeline).

    Creates a root span named "eval.run.{run_name}" that contains
    all child spans (metrics, model calls, agent steps) as a tree.
    """
    def decorator(func: Callable) -> Callable:
        @functools.wraps(func)
        async def wrapper(*args, **kwargs):
            tracer = get_tracer()
            name = run_name or func.__name__

            with tracer.start_as_current_span(
                f"eval.run.{name}",
                attributes={"eval.run.name": name},
            ) as span:
                try:
                    result = await func(*args, **kwargs)

                    if hasattr(result, "pass_fail"):
                        span.set_attribute("eval.run.passed", bool(result.pass_fail))
                    if hasattr(result, "total_execution_time_ms"):
                        span.set_attribute("eval.run.duration_ms", result.total_execution_time_ms)

                    span.set_status(StatusCode.OK)
                    return result
                except Exception as exc:
                    span.set_status(StatusCode.ERROR, str(exc))
                    span.record_exception(exc)
                    raise

        return wrapper
    return decorator


def trace_agent_trajectory() -> Callable:
    """Decorator that traces an entire agent execution as nested spans.

    Creates a parent span for the agent run, with child spans for each
    tool call in the trajectory, producing a timeline of every decision
    the agent made.
    """
    def decorator(func: Callable) -> Callable:
        @functools.wraps(func)
        async def wrapper(self, task: str, params: dict | None = None, **kwargs):
            tracer = get_tracer()
            agent_name = getattr(self, "model_id", None) or type(self).__name__

            with tracer.start_as_current_span(
                f"agent.execute.{agent_name}",
                attributes={
                    "agent.name": agent_name,
                    "agent.task": task[:500],  # truncate long tasks
                },
            ) as parent_span:
                try:
                    trajectory = await func(self, task, params, **kwargs)

                    # Record trajectory metadata on parent span
                    parent_span.set_attribute("agent.success", trajectory.success)
                    parent_span.set_attribute("agent.total_steps", len(trajectory.steps))
                    parent_span.set_attribute("agent.total_latency_ms", trajectory.total_latency_ms)
                    parent_span.set_attribute(
                        "agent.final_output", trajectory.final_output[:500]
                    )

                    # Create child spans for each tool call
                    for step in trajectory.steps:
                        with tracer.start_as_current_span(
                            f"agent.tool.{step.action}",
                            attributes={
                                "agent.tool.name": step.action,
                                "agent.tool.step_number": step.step_number,
                                "agent.tool.latency_ms": step.latency_ms,
                                "agent.tool.has_error": step.error is not None,
                            },
                        ) as tool_span:
                            if step.error:
                                tool_span.set_status(StatusCode.ERROR, step.error)
                                tool_span.set_attribute("agent.tool.error", step.error)
                            else:
                                tool_span.set_status(StatusCode.OK)

                            # Record parameters (truncated for large payloads)
                            params_str = json.dumps(step.parameters, default=str)
                            if len(params_str) <= 1000:
                                tool_span.set_attribute("agent.tool.parameters", params_str)

                    parent_span.set_status(StatusCode.OK)
                    return trajectory

                except Exception as exc:
                    parent_span.set_status(StatusCode.ERROR, str(exc))
                    parent_span.record_exception(exc)
                    raise

        return wrapper
    return decorator
