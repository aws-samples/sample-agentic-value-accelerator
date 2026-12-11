# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""OpenTelemetry setup — configures tracer provider and exporters.

Supports multiple backends:
- "auto": Auto-detects based on endpoint (default — uses "otlp_http" if an
  endpoint is provided, else "none")
- "otlp_http": Exports to any OTLP-compatible collector over HTTP
- "xray": Exports to AWS X-Ray via OTLP gRPC
- "otlp": Exports to any OTLP-compatible collector over gRPC
- "console": Prints spans to stdout (for debugging)
- "none": No-op tracer (telemetry disabled)

This sample does not deploy a trace collector — LLM tracing goes to Langfuse and
CloudWatch GenAI Observability instead. These exporters are here so you can point
the runner at your own collector if you have one.
"""

from __future__ import annotations

import logging
import os

from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace.export import (
    BatchSpanProcessor,
    SimpleSpanProcessor,
    ConsoleSpanExporter,
)

logger = logging.getLogger(__name__)

_SERVICE_NAME = "fsi-agent-evaluation"
_initialized = False


def init_telemetry(
    backend: str = "auto",
    service_name: str = _SERVICE_NAME,
    endpoint: str | None = None,
) -> None:
    """Initialize OpenTelemetry with the specified backend.

    Parameters
    ----------
    backend:
        One of "auto", "otlp_http", "xray", "otlp", "console", "none".
        "auto" (default): uses "otlp_http" if endpoint is provided, else "none".
        Can also be overridden via OTEL_BACKEND env var.
    service_name:
        Service name for traces. Defaults to "fsi-agent-evaluation".
    endpoint:
        Custom endpoint URL. If provided with backend="auto", enables otlp_http.
    """
    global _initialized
    if _initialized:
        return

    backend = os.environ.get("OTEL_BACKEND", backend).lower()

    # Auto-detect: if an endpoint is provided, default to OTLP over HTTP
    if backend == "auto":
        backend = "otlp_http" if endpoint else "none"

    if backend == "none":
        logger.info("Telemetry disabled (backend=none)")
        _initialized = True
        return

    resource = Resource.create({
        "service.name": service_name,
        "service.version": "0.1.0",
        "deployment.environment": os.environ.get("ENV", "development"),
    })

    provider = TracerProvider(resource=resource)

    if backend == "otlp_http":
        _setup_otlp_http(provider, endpoint)
    elif backend == "xray":
        _setup_xray(provider, endpoint)
    elif backend == "otlp":
        _setup_otlp(provider, endpoint)
    elif backend == "console":
        provider.add_span_processor(SimpleSpanProcessor(ConsoleSpanExporter()))
        logger.info("Telemetry: exporting to console")
    else:
        logger.warning("Unknown telemetry backend '%s', using none", backend)
        _initialized = True
        return

    trace.set_tracer_provider(provider)
    _initialized = True
    logger.info("Telemetry initialized: backend=%s, service=%s", backend, service_name)


def _setup_otlp_http(provider: TracerProvider, endpoint: str | None) -> None:
    """Configure an OTLP-over-HTTP exporter for any OTLP-compatible collector."""
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

    ep = endpoint or "http://localhost:4318/v1/traces"
    exporter = OTLPSpanExporter(endpoint=ep)
    provider.add_span_processor(BatchSpanProcessor(exporter))
    logger.info("Telemetry: exporting via OTLP/HTTP to %s", ep)


def _setup_xray(provider: TracerProvider, endpoint: str | None) -> None:
    """Configure AWS X-Ray via OTLP exporter to X-Ray daemon."""
    from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import OTLPSpanExporter

    ep = endpoint or "http://localhost:4317"
    exporter = OTLPSpanExporter(endpoint=ep)
    provider.add_span_processor(BatchSpanProcessor(exporter))
    logger.info("Telemetry: exporting to X-Ray via OTLP at %s", ep)


def _setup_otlp(provider: TracerProvider, endpoint: str | None) -> None:
    """Configure generic OTLP exporter."""
    from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import OTLPSpanExporter

    ep = endpoint or "http://localhost:4317"
    exporter = OTLPSpanExporter(endpoint=ep)
    provider.add_span_processor(BatchSpanProcessor(exporter))
    logger.info("Telemetry: exporting to OTLP collector at %s", ep)


def get_tracer(name: str = _SERVICE_NAME) -> trace.Tracer:
    """Get a tracer instance. Safe to call before init (returns no-op tracer)."""
    return trace.get_tracer(name)


def shutdown_telemetry() -> None:
    """Flush and shut down the tracer provider."""
    global _initialized
    provider = trace.get_tracer_provider()
    if hasattr(provider, "shutdown"):
        provider.shutdown()
    _initialized = False
    logger.info("Telemetry shut down")
