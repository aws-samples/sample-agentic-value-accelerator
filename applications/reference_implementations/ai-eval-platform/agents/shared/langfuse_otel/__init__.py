# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Ship OpenTelemetry spans to Langfuse over its own ingestion API.

Why this exists rather than the OTLP exporter everything else uses:

Langfuse v2 has no OTLP receiver. Posting to /api/public/otel/v1/traces returns
404, and the OTLP exporter reports that as "Failed to export span batch code: 404"
in the container log and nowhere else -- so the agent serves traffic normally while
emitting no observable spans at all. Downstream, an evaluation that reconstructs a
trajectory from telemetry then finds an empty trace, which reads as "this agent
called no tools" when the truth is "the spans never arrived".

The OTLP receiver arrived in Langfuse v3, which additionally requires ClickHouse,
Redis, S3 and an encryption key. That is a large change to an observability tier
in exchange for a wire format, so this module keeps the v2 deployment and changes
the transport instead: the same spans, posted as Langfuse ingestion events.

What matters is what is NOT changed. The spans are still the ones the agent
framework emits -- Strands' `execute_tool <name>` spans and whatever the agent
opens itself. Nothing here invents a tool call or asks the agent what it did. The
alternative, having each agent report its own tool calls in its response, makes the
system under test its own witness, which is worth nothing in a regulated review.

Span identity is preserved exactly: OpenTelemetry's 128-bit trace id becomes the
Langfuse trace id, and the 64-bit span id becomes the observation id. That is what
lets a trace started by the evaluator, handed to an orchestrator as a W3C
`traceparent` and continued inside separate specialist containers, come back as one
trace with the parent-child structure intact.
"""

from .exporter import LangfuseSpanExporter, install_langfuse_tracing

__all__ = ["LangfuseSpanExporter", "install_langfuse_tracing"]
