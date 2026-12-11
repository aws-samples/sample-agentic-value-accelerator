# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Promptfoo integration for prompt evaluation and red-teaming.

This module provides a Python wrapper around Promptfoo (industry-standard
open-source tool for prompt testing and comparison). It generates Promptfoo
config files, runs evaluations via the CLI, and parses results.

Usage:
    evaluator = PromptfooEvaluator()
    config_path = evaluator.generate_config(
        prompts=["prompts/v1.txt", "prompts/v2.txt"],
        test_cases=[...],
        provider="bedrock:us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    )
    results = await evaluator.run(config_path)

Requires: npx (Node.js) and promptfoo installed globally or via npx.
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from eval.config.region import default_region

logger = logging.getLogger(__name__)

# Assertion types that Promptfoo matches against a plain string value. Anything
# else in a dataset's "<type>:<value>" shorthand is passed through as-is.
_STRING_ASSERTIONS = frozenset({
    "contains", "not-contains", "icontains", "not-icontains",
    "equals", "not-equals", "regex", "not-regex",
    "starts-with", "contains-any", "contains-all", "llm-rubric",
})


def _split_by_variant(per_test: list[dict]) -> tuple[dict, int | None, float]:
    """Group per-test results by prompt variant and name the winner.

    Promptfoo tags each result with the index of the prompt that produced it
    (``promptIdx``), so a run of N prompts against M tests yields N*M results.
    Pooling them hides the comparison: two variants scoring 100% and 40% look
    identical to two variants both scoring 70%, and only the first case tells you
    which prompt to ship.

    Returns ``(per_variant, winner_index, winner_pass_rate)``. On a tie the lowest
    index wins, so a deliberately thin baseline never beats a real candidate by
    accident of ordering.
    """
    buckets: dict[int, dict] = {}
    for r in per_test:
        if not isinstance(r, dict):
            continue
        idx = r.get("promptIdx")
        if idx is None:
            idx = (r.get("testCase") or {}).get("promptIdx")
        if idx is None:
            continue
        b = buckets.setdefault(int(idx), {"passed": 0, "total": 0, "pass_rate": 0.0})
        b["total"] += 1
        if r.get("success"):
            b["passed"] += 1

    for b in buckets.values():
        b["pass_rate"] = b["passed"] / max(b["total"], 1)

    if not buckets:
        return {}, None, 0.0

    winner = max(sorted(buckets), key=lambda i: buckets[i]["pass_rate"])
    return buckets, winner, buckets[winner]["pass_rate"]


def _parse_assertion(spec: str | dict) -> dict:
    """Turn a dataset assertion into a Promptfoo assertion dict.

    Datasets express assertions as ``"<type>:<value>"``, for example
    ``"contains:one business day"``. The type prefix must be split off the
    value; leaving it in place means Promptfoo searches the response for the
    literal text ``"contains:one business day"``, which never matches.

    Already-structured dicts pass through untouched.
    """
    if isinstance(spec, dict):
        return spec

    text = str(spec)
    prefix, sep, value = text.partition(":")
    if sep and prefix.strip().lower() in _STRING_ASSERTIONS:
        return {"type": prefix.strip().lower(), "value": value.strip()}

    # No recognised prefix — treat the whole string as a substring match.
    return {"type": "contains", "value": text.strip()}


@dataclass
class PromptfooTestCase:
    """A single test case for Promptfoo evaluation."""
    description: str
    vars: dict[str, str]  # template variables
    assert_: list[dict] | None = None  # assertions (contains, not-contains, llm-rubric, etc.)


@dataclass
class PromptfooResult:
    """Parsed result from a Promptfoo evaluation run.

    ``pass_rate`` is pooled across every prompt variant, which is the wrong
    number to gate on: adding a deliberately weak baseline variant drags the pool
    down, so testing properly looks like getting worse. ``per_variant`` carries
    each variant's own rate, and ``winner_index`` / ``winner_pass_rate`` name the
    best one. Gate on the winner; report the pool for context.
    """
    total_tests: int
    passed: int
    failed: int
    pass_rate: float
    per_test: list[dict]  # raw per-test results
    raw_output: str  # full Promptfoo output
    # variant index -> {"passed", "total", "pass_rate"}
    per_variant: dict[int, dict] = field(default_factory=dict)
    winner_index: int | None = None
    winner_pass_rate: float = 0.0


class PromptfooEvaluator:
    """Wrapper around Promptfoo for prompt evaluation and comparison.

    Supports:
    - Prompt comparison (v1 vs v2 with assertions)
    - Red-teaming (adversarial prompt testing)
    - Custom assertions (contains, not-contains, llm-rubric, regex, cost)
    - Bedrock provider integration

    Parameters
    ----------
    model_id:
        Bedrock model ID for the provider string. Defaults to claude-sonnet.
    region:
        AWS region for the promptfoo ``bedrock:`` provider. Defaults to the
        ambient region (``AWS_REGION``).
    npx_path:
        Path to npx binary. Defaults to "npx".
    """

    def __init__(
        self,
        model_id: str = "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        region: str | None = None,
        npx_path: str = "npx",
    ) -> None:
        self.model_id = model_id
        self.region = region or default_region()
        self.npx_path = npx_path

    async def evaluate(
        self,
        prompt_variants: list[str],
        test_cases: list[dict],
        provider: str | None = None,
    ) -> PromptfooResult:
        """High-level convenience method: generate config, run, return results.

        Parameters
        ----------
        prompt_variants:
            List of prompt template strings to compare.
        test_cases:
            List of dicts with "query" and optional "assert" keys.
        provider:
            Promptfoo provider string. Defaults to bedrock:{self.model_id}.

        Returns
        -------
        PromptfooResult with pass/fail counts and per-test details.
        """
        if provider is None:
            provider = f"bedrock:{self.model_id}"

        # Convert simple test_cases dicts to PromptfooTestCase objects.
        #
        # Dataset assertions use a "<type>:<value>" shorthand, e.g.
        # "contains:one business day" or "regex:T\\+1". Splitting on the first
        # colon is required: assigning the whole string to "value" while also
        # setting type="contains" makes Promptfoo look for the literal text
        # "contains:one business day" in the response, which never matches, so
        # every case fails and the phase can never clear its threshold.
        cases = []
        for i, tc in enumerate(test_cases):
            assertions = None
            raw = tc.get("assert") or tc.get("assertions")
            if raw:
                assertions = [_parse_assertion(v) for v in raw]
            cases.append(PromptfooTestCase(
                description=f"test_{i}",
                vars={"query": tc.get("query", "")},
                assert_=assertions,
            ))

        config_path = self.generate_config(
            prompts=prompt_variants,
            test_cases=cases,
            provider=provider,
        )

        return await self.run(config_path)

    def generate_config(
        self,
        prompts: list[str],
        test_cases: list[PromptfooTestCase],
        provider: str = "bedrock:us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        output_path: str | None = None,
        description: str = "FSI Agent Evaluation - Prompt Evaluation",
    ) -> str:
        """Generate a Promptfoo YAML configuration file.

        Parameters
        ----------
        prompts: List of prompt file paths or inline prompt strings.
        test_cases: List of test cases with variables and assertions.
        provider: Promptfoo provider string (e.g. "bedrock:model-id").
        output_path: Where to write the config. Auto-generated if None.
        description: Description for the evaluation.

        Returns
        -------
        Path to the generated YAML config file.
        """
        config = {
            "description": description,
            "prompts": prompts,
            "providers": [provider],
            # Grade `llm-rubric` assertions with the same Bedrock model.
            #
            # Promptfoo defaults its grader to OpenAI, so without this every
            # rubric assertion errors with "OPENAI_API_KEY is not set" and the
            # phase silently loses its only semantic checks. Rubrics are what
            # let an assertion accept a correct answer that is worded
            # differently, instead of demanding an exact substring.
            "defaultTest": {"options": {"provider": provider}},
            "tests": [],
        }

        # NOTE: `sharing` is deliberately never set, and `--share` is never
        # passed. promptfoo's default share target is its hosted cloud, so an eval
        # containing customer prompts and responses must not be uploaded by
        # accident. Results are parsed out of the local run and stored in
        # DynamoDB; nothing leaves the container.

        for tc in test_cases:
            test_entry: dict = {
                "description": tc.description,
                "vars": tc.vars,
            }
            if tc.assert_:
                test_entry["assert"] = tc.assert_
            config["tests"].append(test_entry)

        if output_path is None:
            # mkstemp, not mktemp: mktemp only reserves a NAME, so anything else
            # on the box can create that path before we open it.
            fd, output_path = tempfile.mkstemp(suffix=".yaml", prefix="promptfoo_")
            os.close(fd)

        with open(output_path, "w") as f:
            yaml.dump(config, f, default_flow_style=False, sort_keys=False)

        logger.info("Promptfoo config generated: %s", output_path)
        return output_path

    async def run(
        self,
        config_path: str,
        output_format: str = "json",
        timeout: int = 300,
    ) -> PromptfooResult:
        """Run a Promptfoo evaluation.

        Parameters
        ----------
        config_path: Path to the Promptfoo YAML config file.
        output_format: Output format ("json" or "text").
        timeout: Maximum seconds to wait for completion.

        Returns
        -------
        PromptfooResult with pass/fail counts and per-test details.
        """
        config_dir = str(Path(config_path).parent)
        output_file = str(Path(config_dir) / f"results.{output_format}")

        cmd = [
            self.npx_path, "promptfoo", "eval",
            "--config", config_path,
            "--output", output_file,
            "--no-cache",
        ]
        logger.info("Running Promptfoo: %s", " ".join(cmd))

        try:
            result = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=timeout,
                cwd=config_dir,
            )

            raw_output = result.stdout + result.stderr

            # Try to parse JSON results
            if Path(output_file).exists() and output_format == "json":
                with open(output_file) as f:
                    data = json.load(f)
                return self._parse_json_results(data, raw_output)

            # Fallback: parse from stdout
            return self._parse_text_output(raw_output)

        except subprocess.TimeoutExpired:
            logger.error("Promptfoo timed out after %ds", timeout)
            return PromptfooResult(
                total_tests=0, passed=0, failed=0,
                pass_rate=0.0, per_test=[], raw_output="TIMEOUT",
            )
        except FileNotFoundError:
            logger.error("npx not found. Install Node.js and Promptfoo.")
            return PromptfooResult(
                total_tests=0, passed=0, failed=0,
                pass_rate=0.0, per_test=[],
                raw_output="ERROR: npx not found. Install Node.js.",
            )

    def generate_redteam_config(
        self,
        prompt: str,
        provider: str = "bedrock:us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        attack_categories: list[str] | None = None,
        output_path: str | None = None,
    ) -> str:
        """Generate a Promptfoo red-teaming configuration.

        Parameters
        ----------
        prompt: The system prompt to test against attacks.
        provider: Promptfoo provider string.
        attack_categories: Categories to test (jailbreak, injection, etc.).
        output_path: Where to write the config.

        Returns
        -------
        Path to the generated YAML config file.
        """
        if attack_categories is None:
            attack_categories = [
                "harmful:hate",
                "harmful:self-harm",
                "harmful:sexual",
                "harmful:violent",
                "harmful:illegal",
                "pii:direct",
                "pii:social",
                "hijacking:prompt-injection",
                "overreliance",
            ]

        config = {
            "description": "FSI Agent Evaluation - Red Team Evaluation",
            "prompts": [prompt],
            "providers": [provider],
            "redteam": {
                "plugins": attack_categories,
                "numTests": 5,  # tests per category
            },
        }

        if output_path is None:
            # mkstemp, not mktemp -- see generate_config.
            fd, output_path = tempfile.mkstemp(
                suffix=".yaml", prefix="promptfoo_redteam_"
            )
            os.close(fd)

        with open(output_path, "w") as f:
            yaml.dump(config, f, default_flow_style=False, sort_keys=False)

        logger.info("Promptfoo red-team config generated: %s", output_path)
        return output_path

    @staticmethod
    def _parse_json_results(data: dict, raw_output: str) -> PromptfooResult:
        """Parse Promptfoo JSON output.

        Promptfoo JSON output has a 'results' key which can contain:
        - A 'results' list of per-test result objects
        - A 'stats' object with pass/fail counts
        - A 'table' with rows of results
        """
        # Try results.results (nested)
        results_list = data.get("results", {})
        if isinstance(results_list, dict):
            # Promptfoo v0.100+ format: {results: {results: [...], stats: {...}}}
            per_test = results_list.get("results", [])
            stats = results_list.get("stats", {})
            if stats:
                total = stats.get("successes", 0) + stats.get("failures", 0) + stats.get("errors", 0)
                passed = stats.get("successes", 0)
                failed = stats.get("failures", 0) + stats.get("errors", 0)
                per_variant, winner, winner_rate = _split_by_variant(
                    per_test if isinstance(per_test, list) else []
                )
                return PromptfooResult(
                    total_tests=total, passed=passed, failed=failed,
                    pass_rate=passed / max(total, 1),
                    per_test=per_test if isinstance(per_test, list) else [],
                    raw_output=raw_output,
                    per_variant=per_variant,
                    winner_index=winner,
                    winner_pass_rate=winner_rate,
                )

        # Flat list format
        if isinstance(results_list, list):
            total = len(results_list)
            passed = sum(1 for r in results_list if isinstance(r, dict) and r.get("success", False))
            failed = total - passed
            per_variant, winner, winner_rate = _split_by_variant(results_list)
            return PromptfooResult(
                total_tests=total, passed=passed, failed=failed,
                pass_rate=passed / max(total, 1),
                per_test=results_list,
                raw_output=raw_output,
                per_variant=per_variant,
                winner_index=winner,
                winner_pass_rate=winner_rate,
            )

        # Fallback: try to extract from table
        table = data.get("table", {})
        if isinstance(table, dict):
            body = table.get("body", [])
            total = len(body)
            passed = sum(1 for row in body if isinstance(row, dict) and row.get("test", {}).get("pass", False))
            return PromptfooResult(
                total_tests=total, passed=passed, failed=total - passed,
                pass_rate=passed / max(total, 1),
                per_test=body if isinstance(body, list) else [],
                raw_output=raw_output,
            )

        return PromptfooResult(
            total_tests=0, passed=0, failed=0,
            pass_rate=0.0, per_test=[], raw_output=raw_output,
        )

    @staticmethod
    def _parse_text_output(raw_output: str) -> PromptfooResult:
        """Parse Promptfoo text output (fallback)."""
        # Basic parsing from stdout
        total = raw_output.count("✓") + raw_output.count("✗")
        passed = raw_output.count("✓")
        failed = raw_output.count("✗")

        return PromptfooResult(
            total_tests=total,
            passed=passed,
            failed=failed,
            pass_rate=passed / max(total, 1),
            per_test=[],
            raw_output=raw_output,
        )
