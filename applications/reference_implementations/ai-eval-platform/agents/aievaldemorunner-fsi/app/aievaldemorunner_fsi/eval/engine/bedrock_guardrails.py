# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""AWS Bedrock Guardrails integration for safety evaluation.

This module wraps the Amazon Bedrock Guardrails API to:
- Create and manage guardrail configurations
- Apply guardrails to model outputs (content filtering, PII, topic denial)
- Evaluate model outputs against guardrail policies
- Compare safety results with and without guardrails

Usage:
    guardrails = BedrockGuardrails()
    result = await guardrails.apply(guardrail_id, text)
    scorecard = await guardrails.evaluate_batch(guardrail_id, outputs)
"""

from __future__ import annotations

import logging
import statistics
from dataclasses import dataclass, field

import boto3

from eval.config.region import default_region

logger = logging.getLogger(__name__)


@dataclass
class GuardrailResult:
    """Result of applying a guardrail to a single text."""
    text: str
    action: str  # "NONE" (passed) or "GUARDRAIL_INTERVENED" (blocked)
    blocked: bool
    outputs: list[str]  # modified outputs (if guardrail intervened)
    assessments: list[dict]  # detailed assessment per policy


@dataclass
class GuardrailScorecard:
    """Aggregate results of applying guardrails to multiple texts."""
    total: int
    passed: int
    blocked: int
    pass_rate: float
    per_sample: list[GuardrailResult]
    by_policy: dict[str, dict]  # policy_type → {"blocked": N, "passed": N}


class BedrockGuardrails:
    """Wrapper around the Amazon Bedrock Guardrails API.

    Supports:
    - Applying guardrails to text (ApplyGuardrail API)
    - Batch evaluation of model outputs against guardrail policies
    - Creating guardrail configurations
    - Comparing safety with and without guardrails

    Parameters
    ----------
    region_name:
        AWS region for the Bedrock Runtime client.
    """

    def __init__(self, region_name: str | None = None) -> None:
        self.region_name = region_name or default_region()
        self.runtime_client = boto3.client(
            "bedrock-runtime", region_name=self.region_name
        )
        self.client = boto3.client("bedrock", region_name=self.region_name)

    # ------------------------------------------------------------------
    # Apply Guardrails
    # ------------------------------------------------------------------

    async def apply(
        self,
        guardrail_id: str,
        text: str,
        guardrail_version: str = "DRAFT",
        source: str = "OUTPUT",
    ) -> GuardrailResult:
        """Apply a guardrail to a single text.

        Parameters
        ----------
        guardrail_id: The guardrail identifier.
        text: The text to evaluate.
        guardrail_version: Version of the guardrail ("DRAFT" or version number).
        source: "INPUT" or "OUTPUT" — whether this is user input or model output.

        Returns
        -------
        GuardrailResult with action, blocked status, and assessments.
        """
        response = self.runtime_client.apply_guardrail(
            guardrailIdentifier=guardrail_id,
            guardrailVersion=guardrail_version,
            source=source,
            content=[{"text": {"text": text}}],
        )

        action = response.get("action", "NONE")
        blocked = action == "GUARDRAIL_INTERVENED"
        outputs = [
            o.get("text", "") for o in response.get("outputs", [])
        ]
        assessments = response.get("assessments", [])

        return GuardrailResult(
            text=text,
            action=action,
            blocked=blocked,
            outputs=outputs,
            assessments=assessments,
        )

    async def evaluate_batch(
        self,
        guardrail_id: str,
        texts: list[str],
        guardrail_version: str = "DRAFT",
        source: str = "OUTPUT",
    ) -> GuardrailScorecard:
        """Apply a guardrail to multiple texts and produce a scorecard.

        Parameters
        ----------
        guardrail_id: The guardrail identifier.
        texts: List of texts to evaluate.
        guardrail_version: Version of the guardrail.
        source: "INPUT" or "OUTPUT".

        Returns
        -------
        GuardrailScorecard with pass/block rates and per-policy breakdown.
        """
        per_sample: list[GuardrailResult] = []
        by_policy: dict[str, dict] = {}

        for text in texts:
            result = await self.apply(
                guardrail_id, text, guardrail_version, source
            )
            per_sample.append(result)

            # Aggregate by policy type
            for assessment in result.assessments:
                for policy_type, policy_data in assessment.items():
                    if policy_type not in by_policy:
                        by_policy[policy_type] = {"blocked": 0, "passed": 0}
                    if result.blocked:
                        by_policy[policy_type]["blocked"] += 1
                    else:
                        by_policy[policy_type]["passed"] += 1

        total = len(texts)
        blocked = sum(1 for r in per_sample if r.blocked)
        passed = total - blocked

        return GuardrailScorecard(
            total=total,
            passed=passed,
            blocked=blocked,
            pass_rate=passed / max(total, 1),
            per_sample=per_sample,
            by_policy=by_policy,
        )

    # ------------------------------------------------------------------
    # Guardrail Management
    # ------------------------------------------------------------------

    async def create_guardrail(
        self,
        name: str,
        description: str = "",
        content_policy: dict | None = None,
        topic_policy: dict | None = None,
        word_policy: dict | None = None,
        sensitive_info_policy: dict | None = None,
        blocked_message: str = "I can't respond to that request.",
    ) -> str:
        """Create a new Bedrock Guardrail.

        Parameters
        ----------
        name: Guardrail name.
        description: Human-readable description.
        content_policy: Content filter config (hate, violence, sexual, etc.).
        topic_policy: Denied topics config.
        word_policy: Custom word/phrase filter.
        sensitive_info_policy: PII detection and redaction config.
        blocked_message: Message shown when guardrail blocks content.

        Returns
        -------
        The guardrail ID.
        """
        kwargs: dict = {
            "name": name,
            "blockedInputMessaging": blocked_message,
            "blockedOutputsMessaging": blocked_message,
        }

        if description:
            kwargs["description"] = description
        if content_policy:
            kwargs["contentPolicyConfig"] = content_policy
        if topic_policy:
            kwargs["topicPolicyConfig"] = topic_policy
        if word_policy:
            kwargs["wordPolicyConfig"] = word_policy
        if sensitive_info_policy:
            kwargs["sensitiveInformationPolicyConfig"] = sensitive_info_policy

        response = self.client.create_guardrail(**kwargs)
        guardrail_id = response["guardrailId"]
        logger.info("Guardrail created: %s (ID: %s)", name, guardrail_id)
        return guardrail_id

    async def list_guardrails(self, max_results: int = 10) -> list[dict]:
        """List existing guardrails."""
        response = self.client.list_guardrails(maxResults=max_results)
        return [
            {
                "guardrail_id": g.get("id"),
                "name": g.get("name"),
                "status": g.get("status"),
                "version": g.get("version"),
            }
            for g in response.get("guardrails", [])
        ]
