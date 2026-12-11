# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""OpenTelemetry instrumentation for the evaluation runner.

Provides optional span tracing for evaluation runs, model calls, metric
computation, and agent trajectories.

This sample does not deploy a trace collector — LLM tracing goes to Langfuse and
CloudWatch GenAI Observability. Telemetry stays disabled unless you supply an
OTLP endpoint, in which case spans are exported to your own collector.

Usage:
    from eval.telemetry import init_telemetry, get_tracer

    init_telemetry(backend="otlp_http", endpoint="http://my-collector:4318/v1/traces")
    tracer = get_tracer()
"""

from .setup import init_telemetry, get_tracer, shutdown_telemetry
from .decorators import trace_eval, trace_model_call, trace_agent_step

__all__ = [
    "init_telemetry",
    "get_tracer",
    "shutdown_telemetry",
    "trace_eval",
    "trace_model_call",
    "trace_agent_step",
]
