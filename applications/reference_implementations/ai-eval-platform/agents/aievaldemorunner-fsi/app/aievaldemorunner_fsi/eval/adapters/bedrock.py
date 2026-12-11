# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Amazon Bedrock model adapter using the Converse API.

Captures LangSmith-style telemetry on every call:
- Full prompt text and response text
- Input/output token counts
- Estimated cost per call
- Model parameters (temperature, max_tokens, top_p)
- Latency, retry count, error details

Tracing is built into the adapter — every generate() call emits an
OpenTelemetry span with full LangSmith-style attributes. No ad-hoc
tracing needed in callers.
"""

import asyncio
import json
import logging
import time

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from .base import ModelAdapter
from eval.config.region import default_region
from eval.telemetry.setup import get_tracer

logger = logging.getLogger(__name__)

logger = logging.getLogger(__name__)

# Transient error codes that warrant a retry.
_TRANSIENT_ERROR_CODES = frozenset(
    {
        "ThrottlingException",
        "ServiceUnavailableException",
        "RequestTimeoutException",
    }
)

# Fatal error codes that trip the circuit breaker — no retry, no further calls.
_FATAL_ERROR_CODES = frozenset(
    {
        "ValidationException",
        "AccessDeniedException",
        "UnauthorizedClientException",
        "ResourceNotFoundException",
        "ModelNotReadyException",
        "ModelTimeoutException",
        "ModelErrorException",
    }
)

_MAX_RETRIES = 3
_BACKOFF_BASE_SECONDS = 1

# Models that do NOT support temperature/top_p sampling parameters.
# These use adaptive thinking instead of temperature-based sampling.
# Source: Opus 4.7 model card explicitly states "Starting with Claude Opus 4.7,
# temperature, top_p, and top_k parameters are no longer supported."
_NO_TEMPERATURE_MODELS = (
    "claude-opus-4-7",
    "claude-opus-4-8",
)

# Approximate pricing per 1K tokens (input/output) for common models
# Per-1K-token pricing used for the cost estimates reported alongside each run.
#
# Keys must match the model id the adapter is actually called with. Nova and
# Claude are invoked through cross-region inference profiles (the "us." prefix),
# so bare ids alone would never match and every cost would silently report as
# zero. _price_for() below normalizes the prefix before lookup, which keeps this
# table to one entry per model regardless of which region prefix is in use.
#
# These are illustrative rates for the sample; confirm current pricing at
# https://aws.amazon.com/bedrock/pricing/ before relying on the figures.
_PRICING = {
    "anthropic.claude-3-sonnet": {"input": 0.003, "output": 0.015},
    "anthropic.claude-3-haiku": {"input": 0.00025, "output": 0.00125},
    "anthropic.claude-sonnet-4-5-20250929-v1:0": {"input": 0.003, "output": 0.015},
    "anthropic.claude-haiku-4-5-20251001-v1:0": {"input": 0.0008, "output": 0.004},
    "amazon.nova-pro-v1:0": {"input": 0.0008, "output": 0.0032},
    "amazon.nova-lite-v1:0": {"input": 0.00006, "output": 0.00024},
    "amazon.nova-micro-v1:0": {"input": 0.000035, "output": 0.00014},
    "meta.llama3-1-70b-instruct-v1:0": {"input": 0.00099, "output": 0.00099},
}

# Region prefixes used by cross-region inference profiles and global endpoints.
_MODEL_ID_PREFIXES = ("us.", "eu.", "apac.", "global.")


def _price_for(model_id: str) -> dict | None:
    """Look up pricing for a model id, ignoring any region/profile prefix."""
    if model_id in _PRICING:
        return _PRICING[model_id]
    for prefix in _MODEL_ID_PREFIXES:
        if model_id.startswith(prefix):
            return _PRICING.get(model_id[len(prefix):])
    return None


class CircuitBreakerOpen(Exception):
    """Raised when the circuit breaker is open — adapter refuses further calls.

    This happens after a fatal error (auth, validation, access denied).
    No point retrying — the error won't resolve itself.
    """

    def __init__(self, model_id: str, reason: str) -> None:
        self.model_id = model_id
        self.reason = reason
        super().__init__(
            f"Circuit breaker OPEN for model '{model_id}': {reason}. "
            f"Fix the issue and create a new adapter instance."
        )


class BedrockModelAdapter(ModelAdapter):
    """Model adapter that calls the Amazon Bedrock Converse API.

    Captures full telemetry on every call — prompt, response, tokens,
    cost, latency, retries — similar to LangSmith tracing.

    Includes a circuit breaker: if a fatal error occurs (auth failure,
    invalid model, access denied), the adapter trips open and refuses
    all further calls immediately. No point burning time and money on
    calls that will never succeed.

    Parameters
    ----------
    model_id:
        The Bedrock model identifier.
    region_name:
        AWS region for the bedrock-runtime client. Defaults to the ambient region
        (``AWS_REGION``), and to boto3's own resolution if that is unset.
    system_prompt:
        Optional system prompt prepended to every call.
    """

    def __init__(
        self,
        model_id: str,
        region_name: str | None = None,
        system_prompt: str | None = None,
    ) -> None:
        self.model_id = model_id
        self.region_name = region_name or default_region()
        self.system_prompt = system_prompt
        # Adaptive retries absorb transient Bedrock errors (throttling and the
        # intermittent ModelErrorException "unexpected error ... try again").
        self.client = boto3.client(
            "bedrock-runtime",
            region_name=self.region_name,
            config=Config(retries={"max_attempts": 6, "mode": "adaptive"}, read_timeout=120),
        )

        # Last call metadata (LangSmith-style) — updated after every generate()
        self.last_call: dict | None = None

        # Circuit breaker state
        self._circuit_open = False
        self._circuit_reason: str | None = None

    # ------------------------------------------------------------------
    # Public interface
    # ------------------------------------------------------------------

    async def generate(self, prompt: str, params: dict | None = None) -> str:
        """Send *prompt* to Bedrock and return the text response.

        Every call emits an OpenTelemetry span with full LangSmith-style
        attributes: prompt, response, tokens, cost, latency, model info.

        Raises ``CircuitBreakerOpen`` immediately if a previous call hit
        a fatal error (auth, validation, access denied).
        """
        # Circuit breaker check — fail fast
        if self._circuit_open:
            raise CircuitBreakerOpen(self.model_id, self._circuit_reason or "unknown")

        tracer = get_tracer()
        with tracer.start_as_current_span(
            f"model.bedrock.generate",
            attributes={
                "model.provider": "bedrock",
                "model.id": self.model_id,
                "model.region": self.region_name,
                "input.prompt": prompt[:4000],
                "input.prompt_length": len(prompt),
            },
        ) as span:
            if self.system_prompt:
                span.set_attribute("input.system_prompt", self.system_prompt[:2000])
            if params:
                for key in ("temperature", "max_tokens", "top_p"):
                    if key in params:
                        span.set_attribute(f"input.{key}", params[key])

            try:
                text = await self._call_with_retry(prompt, params)

                # Enrich span with response metadata from last_call
                span.set_attribute("output.response", text[:4000])
                span.set_attribute("output.response_length", len(text))

                meta = self.last_call or {}
                span.set_attribute("tokens.input", meta.get("input_tokens", 0))
                span.set_attribute("tokens.output", meta.get("output_tokens", 0))
                span.set_attribute("tokens.total", meta.get("total_tokens", 0))
                span.set_attribute("cost.estimated_usd", meta.get("estimated_cost_usd", 0.0))
                span.set_attribute("timing.latency_ms", meta.get("latency_ms", 0.0))
                span.set_attribute("timing.retry_count", meta.get("retry_count", 0))
                span.set_attribute("output.stop_reason", meta.get("stop_reason", "unknown"))
                span.set_attribute("verdict", "COMPLETE")

                from opentelemetry.trace import StatusCode
                span.set_status(StatusCode.OK)
                return text

            except Exception as exc:
                span.set_attribute("output.error", str(exc)[:1000])
                span.set_attribute("output.error_type", type(exc).__name__)
                span.set_attribute("verdict", "FAILED")

                meta = self.last_call or {}
                span.set_attribute("timing.retry_count", meta.get("retry_count", 0))

                from opentelemetry.trace import StatusCode
                span.set_status(StatusCode.ERROR, str(exc))
                span.record_exception(exc)
                raise

    async def validate_connection(self) -> bool:
        """Send a simple test prompt and return ``True`` if the model responds."""
        try:
            await self.generate("Hello")
            return True
        except Exception:
            return False

    def get_last_call_metadata(self) -> dict | None:
        """Return metadata from the most recent generate() call.

        This is the LangSmith-style data you'd want to log or trace.
        """
        return self.last_call

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    async def _call_with_retry(self, prompt: str, params: dict | None = None) -> str:
        """Invoke the Converse API with retry logic for transient errors."""
        last_exception: Exception | None = None
        retry_count = 0
        start_time = time.perf_counter()

        for attempt in range(_MAX_RETRIES):
            try:
                text, raw_response = self._invoke_converse(prompt, params)
                latency_ms = (time.perf_counter() - start_time) * 1000

                # Build LangSmith-style metadata
                usage = raw_response.get("usage", {})
                input_tokens = usage.get("inputTokens", 0)
                output_tokens = usage.get("outputTokens", 0)
                total_tokens = input_tokens + output_tokens

                self.last_call = {
                    "model_id": self.model_id,
                    "region": self.region_name,
                    "prompt": prompt,
                    "system_prompt": self.system_prompt,
                    "response": text,
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                    "total_tokens": total_tokens,
                    "estimated_cost_usd": self._estimate_cost(input_tokens, output_tokens),
                    "latency_ms": round(latency_ms, 2),
                    "retry_count": retry_count,
                    "temperature": (params or {}).get("temperature"),
                    "max_tokens": (params or {}).get("max_tokens"),
                    "top_p": (params or {}).get("top_p"),
                    "stop_reason": raw_response.get("stopReason", "unknown"),
                }

                return text

            except (ClientError, ConnectionError) as exc:
                if self._is_fatal(exc):
                    # Trip the circuit breaker — no retries, no further calls
                    error_code = self._get_error_code(exc)
                    self._circuit_open = True
                    self._circuit_reason = f"{error_code}: {str(exc)[:200]}"
                    latency_ms = (time.perf_counter() - start_time) * 1000
                    self.last_call = {
                        "model_id": self.model_id,
                        "prompt": prompt,
                        "response": None,
                        "error": str(exc),
                        "error_type": error_code,
                        "fatal": True,
                        "circuit_breaker": "OPEN",
                        "latency_ms": round(latency_ms, 2),
                        "retry_count": retry_count,
                    }
                    logger.error(
                        "CIRCUIT BREAKER OPEN for model %s: %s — %s. "
                        "All further calls will be rejected.",
                        self.model_id, error_code, str(exc)[:200],
                    )
                    raise

                if not self._is_transient(exc):
                    # Log the failed call
                    latency_ms = (time.perf_counter() - start_time) * 1000
                    self.last_call = {
                        "model_id": self.model_id,
                        "prompt": prompt,
                        "response": None,
                        "error": str(exc),
                        "error_type": type(exc).__name__,
                        "latency_ms": round(latency_ms, 2),
                        "retry_count": retry_count,
                    }
                    raise

                last_exception = exc
                retry_count += 1
                backoff = _BACKOFF_BASE_SECONDS * (2 ** attempt)
                logger.warning(
                    "Transient error on attempt %d/%d for model %s: %s. "
                    "Retrying in %ds …",
                    attempt + 1,
                    _MAX_RETRIES,
                    self.model_id,
                    exc,
                    backoff,
                )
                await asyncio.sleep(backoff)

        # All retries exhausted
        latency_ms = (time.perf_counter() - start_time) * 1000
        self.last_call = {
            "model_id": self.model_id,
            "prompt": prompt,
            "response": None,
            "error": str(last_exception),
            "error_type": "MaxRetriesExhausted",
            "latency_ms": round(latency_ms, 2),
            "retry_count": retry_count,
        }
        raise last_exception  # type: ignore[misc]

    def _invoke_converse(self, prompt: str, params: dict | None = None) -> tuple[str, dict]:
        """Synchronous call to the Bedrock Converse API.

        Returns (response_text, raw_response_dict) so caller can extract
        token usage and stop reason.
        """
        kwargs: dict = {
            "modelId": self.model_id,
            "messages": [
                {
                    "role": "user",
                    "content": [{"text": prompt}],
                }
            ],
        }

        # Add system prompt if configured
        if self.system_prompt:
            kwargs["system"] = [{"text": self.system_prompt}]

        if params:
            inference_config: dict = {}
            if "max_tokens" in params:
                inference_config["maxTokens"] = params["max_tokens"]

            # Strip temperature/top_p for models that don't support them
            supports_temperature = not any(
                fragment in self.model_id for fragment in _NO_TEMPERATURE_MODELS
            )
            if "temperature" in params and supports_temperature:
                inference_config["temperature"] = params["temperature"]
            if "top_p" in params and supports_temperature:
                inference_config["topP"] = params["top_p"]

            if inference_config:
                kwargs["inferenceConfig"] = inference_config

        response = self.client.converse(**kwargs)

        # Extract the assistant's text
        text = response["output"]["message"]["content"][0]["text"]
        return text, response

    def _estimate_cost(self, input_tokens: int, output_tokens: int) -> float:
        """Estimate cost in USD based on token usage and model pricing."""
        # Exact match, else strip a known region/profile prefix and retry.
        # (Substring matching was previously used here, which could pair a model
        # with the wrong rate — "anthropic.claude-3-sonnet" is not a substring of
        # "us.anthropic.claude-sonnet-4-5-...", so that lookup silently missed.)
        pricing = _price_for(self.model_id)

        if not pricing:
            return 0.0  # unknown model

        input_cost = (input_tokens / 1000) * pricing["input"]
        output_cost = (output_tokens / 1000) * pricing["output"]
        return round(input_cost + output_cost, 6)

    @staticmethod
    def _is_transient(exc: Exception) -> bool:
        """Return ``True`` if *exc* is a transient error that should be retried."""
        if isinstance(exc, ConnectionError):
            return True
        if isinstance(exc, ClientError):
            error_code = exc.response.get("Error", {}).get("Code", "")
            return error_code in _TRANSIENT_ERROR_CODES
        return False

    @staticmethod
    def _is_fatal(exc: Exception) -> bool:
        """Return ``True`` if *exc* is a fatal error that should trip the circuit breaker.

        Fatal errors: auth failures, invalid model, access denied, model not found.
        These will never succeed on retry — stop immediately.
        """
        if isinstance(exc, ClientError):
            error_code = exc.response.get("Error", {}).get("Code", "")
            return error_code in _FATAL_ERROR_CODES
        return False

    @staticmethod
    def _get_error_code(exc: Exception) -> str:
        """Extract the AWS error code from an exception."""
        if isinstance(exc, ClientError):
            return exc.response.get("Error", {}).get("Code", "UnknownError")
        return type(exc).__name__
