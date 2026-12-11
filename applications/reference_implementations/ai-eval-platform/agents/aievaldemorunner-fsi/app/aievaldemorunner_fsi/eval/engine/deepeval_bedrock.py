# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""A DeepEval judge model backed by Amazon Bedrock.

DeepEval's LLM-backed metrics need a model to do the judging. Handing them a
STRING does not select Bedrock: ``initialize_model`` in
``deepeval/metrics/utils.py`` routes any ``str`` to ``GPTModel``, so
``model="bedrock/us.amazon.nova-pro-v1:0"`` was parsed as an OpenAI model name
and rejected with "Invalid model. Available GPT models: gpt-3.5-turbo, ...".
The ``bedrock/`` prefix is a LiteLLM convention that DeepEval 2.9.3 does not
implement -- ``parse_model_name`` merely strips it. Every LLM-backed DeepEval
metric therefore failed, and only the deterministic ToolCorrectnessMetric worked.

DeepEval does ship a native ``AmazonBedrockModel``, but it imports
``aiobotocore``, which is not in this image, so it would only trade the
ValueError for an ImportError. Adding aiobotocore means a second botocore
version constraint next to the pinned boto3/botocore, so this class talks to
Bedrock through the ``boto3`` client already present and configured the same way
as ``eval.adapters.bedrock.BedrockModelAdapter``.

IMPORT SITE MATTERS: this module imports ``deepeval`` at module scope, which
registers signal handlers and only works on the main thread. It must be imported
inside the DeepEval worker process (see
``eval.engine.judge_deepeval._measure_in_process``), never at the top of a module
the AgentCore request handler imports.

Because DeepEval only recognises its own classes as "native", this is a
non-native model, and the non-native path asks for structured output by calling
``generate(prompt, schema=SomeModel)`` and expecting a validated instance back.
Converse has no JSON-schema mode, so the prompt (which DeepEval already writes to
ask for JSON) is answered as text and parsed here with DeepEval's own
``trim_and_load_json`` -- the same leniency its native models get.
"""

from __future__ import annotations

import asyncio
from typing import Any

import boto3
from botocore.config import Config
from deepeval.models import DeepEvalBaseLLM
from deepeval.models.llms.utils import trim_and_load_json
from pydantic import BaseModel

from eval.config.region import default_region

__all__ = ["BedrockJudgeModel"]

# Matches eval.adapters.bedrock: adaptive retries absorb throttling and the
# intermittent ModelErrorException that Bedrock returns under load. A judge run
# issues many small calls in a burst, which is exactly when throttling appears.
_RETRY_CONFIG = Config(retries={"max_attempts": 6, "mode": "adaptive"}, read_timeout=120)

# Models that reject temperature/top_p entirely, mirroring the list in
# eval.adapters.bedrock so a judge model does not fail on a request the rest of
# the platform knows to omit.
_NO_TEMPERATURE_MODELS = ("claude-opus-4-7", "claude-opus-4-8")


class BedrockJudgeModel(DeepEvalBaseLLM):
    """Judge DeepEval metrics with a Bedrock model over the Converse API.

    Parameters
    ----------
    model_id:
        Bedrock model id. In regions such as us-west-2 this must be a
        cross-region inference profile id (``us.``/``eu.``/``apac.`` prefix);
        bare on-demand ids are rejected with a ValidationException.
    region_name:
        Region for the bedrock-runtime client. ``None`` defers to
        ``default_region()`` and then to boto3's own resolution.
    temperature:
        Sampling temperature. Defaults to 0 so a judge gives the same verdict on
        the same evidence; a judge that varies run to run cannot be used to
        compare runs.
    max_tokens:
        Cap on the judge's own response. DeepEval's replies are short JSON
        objects, but a reason field can run long, and truncated JSON surfaces as
        an unhelpful parse error.
    """

    def __init__(
        self,
        model_id: str,
        region_name: str | None = None,
        temperature: float = 0.0,
        max_tokens: int = 2048,
    ) -> None:
        # These are read by load_model(), which the base __init__ calls, so they
        # have to exist before delegating upwards.
        self.model_id = model_id
        self.region_name = region_name or default_region()
        self.temperature = temperature
        self.max_tokens = max_tokens
        super().__init__(model_id)

    # ------------------------------------------------------------------
    # DeepEvalBaseLLM interface
    # ------------------------------------------------------------------

    def load_model(self) -> Any:
        """Return the bedrock-runtime client DeepEval will judge through."""
        return boto3.client(
            "bedrock-runtime",
            region_name=self.region_name,
            config=_RETRY_CONFIG,
        )

    def get_model_name(self) -> str:
        """Name shown in DeepEval's output and verbose logs."""
        return f"Amazon Bedrock ({self.model_id})"

    def generate(self, prompt: str, schema: type[BaseModel] | None = None) -> Any:
        """Answer *prompt*, as a validated ``schema`` instance or plain text.

        Returning the instance itself (rather than an ``(instance, cost)`` tuple)
        is what the non-native path expects; the tuple form is only for models
        DeepEval considers native.
        """
        text = self._converse(prompt)
        if schema is None:
            return text
        return schema.model_validate(trim_and_load_json(text))

    async def a_generate(self, prompt: str, schema: type[BaseModel] | None = None) -> Any:
        """Async form of :meth:`generate`.

        The Converse call is blocking, so it goes to a worker thread instead of
        stalling the loop. DeepEval's ``measure()`` path is synchronous and does
        not reach this, but ``a_measure()`` does, and an abstract method left
        unimplemented would make the class impossible to instantiate.
        """
        return await asyncio.to_thread(self.generate, prompt, schema)

    # ------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------

    def _converse(self, prompt: str) -> str:
        """Send one prompt through the Converse API and return the text reply."""
        inference_config: dict[str, Any] = {"maxTokens": self.max_tokens}
        if not any(fragment in self.model_id for fragment in _NO_TEMPERATURE_MODELS):
            inference_config["temperature"] = self.temperature

        response = self.model.converse(
            modelId=self.model_id,
            messages=[{"role": "user", "content": [{"text": prompt}]}],
            inferenceConfig=inference_config,
        )
        return response["output"]["message"]["content"][0]["text"]
