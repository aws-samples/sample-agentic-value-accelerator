# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""RAG evaluation using RAGAS (industry-standard RAG evaluation framework).

This module wraps the RAGAS library to provide RAG pipeline evaluation
using its battle-tested metrics: faithfulness, answer_relevancy,
context_precision, context_recall, and answer_correctness.

Usage:
    evaluator = RagasEvaluator()
    result = await evaluator.evaluate(query, answer, contexts, ground_truth)

Falls back to the custom RAGEvaluator in eval.engine.rag if RAGAS is not installed.
"""

from __future__ import annotations

import asyncio
import os
import statistics
from dataclasses import dataclass, field

# Opt out of RAGAS's (and its dependencies') usage analytics and disk caches
# BEFORE ragas is imported anywhere, because these are read at import time.
#
# This is not a privacy nicety, it is a latency fix. Measured on a 4-row x
# 5-metric batch: Bedrock served 26 calls averaging 0.88s — about 23 seconds of
# model time — inside a phase that ran for 15 minutes. The model was never the
# bottleneck; blocking out-of-band calls and writes to a home directory the
# unprivileged runtime user cannot write were. DeepEval needed exactly the same
# treatment in this runner (DEEPEVAL_TELEMETRY_OPT_OUT, DEEPEVAL_RESULTS_FOLDER),
# and RAGAS ships the same machinery with none of it disabled by default.
#
# setdefault, so a deployment can still turn any of it back on.
for _var, _value in (
    ("RAGAS_DO_NOT_TRACK", "true"),
    ("DO_NOT_TRACK", "true"),
    ("HF_HUB_DISABLE_TELEMETRY", "1"),
    ("HF_HUB_OFFLINE", "1"),
    # ragas/datasets/huggingface all resolve cache locations from these and
    # fall back to $HOME, which is not writable in the runtime container.
    ("HF_HOME", "/tmp/.cache/huggingface"),
    ("XDG_CACHE_HOME", "/tmp/.cache"),
):
    os.environ.setdefault(_var, _value)

from eval.engine.rag import RAGEvalResult, RAGBatchResult


def _default_region() -> str:
    """The deployment region, so RAGAS scores where the rest of the run happens."""
    return os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-west-2"


def _default_judge() -> str:
    """The model RAGAS itself uses to score.

    Deliberately NOT the platform's primary judge. RAGAS's calls are mechanical
    — extract an answer's claims, give an NLI verdict per claim, classify
    ground-truth claims as TP/FP/FN — so a small model is the right size for the
    job, and a cheaper model matters a great deal here because RAGAS issues
    dozens of calls per row.

    The previous default, Claude Sonnet 4.5, was not slow per call (~2s) but was
    throttled under RAGAS's concurrency: metric jobs took ~90s each and raising
    the worker count only redistributed the same aggregate rate. Nova Lite draws
    on a much larger on-demand pool, which is what actually unblocks the phase.

    One caveat this default accepts knowingly: Nova Lite shares a family with
    Nova models that users put under test, so the cross-check is not fully
    independent of them. That is why the chosen judge is recorded on every
    Phase 3 result row rather than assumed — see main.py's ragas_judge_model.
    """
    return os.environ.get("RAGAS_JUDGE_MODEL") or "bedrock/us.amazon.nova-lite-v1:0"


@dataclass
class RagasConfig:
    """Configuration for RAGAS evaluation."""
    llm_model: str = field(default_factory=_default_judge)
    embeddings_model: str = "bedrock/amazon.titan-embed-text-v2:0"
    # Follows the deployment region rather than a hardcoded one. A fixed default
    # sent every RAGAS call cross-region, which costs latency and needs model
    # access in a region the platform may not be deployed to.
    region: str = field(default_factory=_default_region)
    # Executor bounds for RAGAS. See RagasEvaluator._run_config for why these
    # replace RAGAS's defaults (max_workers=16), which made Phase 3 time out and
    # retry until it exceeded the API worker's Lambda budget.
    ragas_timeout_s: int = field(
        default_factory=lambda: int(os.environ.get("RAGAS_TIMEOUT_S", "180"))
    )
    ragas_max_workers: int = field(
        default_factory=lambda: int(os.environ.get("RAGAS_MAX_WORKERS", "4"))
    )
    ragas_max_retries: int = field(
        default_factory=lambda: int(os.environ.get("RAGAS_MAX_RETRIES", "1"))
    )


class RagasEvaluator:
    """RAG evaluator using the RAGAS library.

    Uses RAGAS metrics:
    - faithfulness: Is the answer grounded in the retrieved context?
    - answer_relevancy: Does the answer address the question?
    - context_precision: Are relevant docs ranked higher?
    - context_recall: Were all relevant docs retrieved?
    - answer_correctness: Is the answer factually correct? (needs ground truth)

    Parameters
    ----------
    config:
        RAGAS configuration (LLM model, embeddings model, region).
    """

    def __init__(self, config: RagasConfig | None = None) -> None:
        self.config = config or RagasConfig()
        self._ragas_available, self._import_error = self._check_ragas()

    @staticmethod
    def _check_ragas() -> tuple[bool, str | None]:
        """Try to import RAGAS, keeping the real reason it failed.

        This deliberately reports *why* the import failed rather than assuming the
        package is absent. RAGAS pulls a large dependency tree, and the common
        failure is not a missing package but a version conflict inside that tree
        raising ImportError partway through ``import ragas`` — for example RAGAS
        top-level-importing ``langchain_community.chat_models.vertexai``, which
        langchain-community 0.4.x removed. Reporting that as "not installed" sends
        you looking in the wrong place, so the message carries the exception.
        """
        try:
            import ragas  # noqa: F401
            return True, None
        except Exception as e:  # noqa: BLE001 - any import-time failure disables RAGAS
            return False, f"{type(e).__name__}: {e}"

    @property
    def unavailable_reason(self) -> str | None:
        """Why RAGAS could not be used, or None when it is available."""
        return self._import_error

    async def evaluate(
        self,
        query: str,
        answer: str,
        contexts: list[str],
        ground_truth: str | None = None,
    ) -> RAGEvalResult:
        """Evaluate a single RAG sample using RAGAS metrics.

        The RAGAS call itself is synchronous and blocking, so it runs in a worker
        thread. This method used to be ``async`` in name only: it awaited nothing
        and therefore never returned control to the event loop, which meant a
        caller wrapping it in ``asyncio.wait_for`` could never actually time out.
        Running it off the loop is what makes the caller's deadline enforceable.
        """
        if not self._ragas_available:
            raise ImportError(f"RAGAS unusable — {self._import_error}")

        return await asyncio.to_thread(
            self._evaluate_sync, query, answer, contexts, ground_truth
        )

    def _evaluate_sync(
        self,
        query: str,
        answer: str,
        contexts: list[str],
        ground_truth: str | None = None,
    ) -> RAGEvalResult:
        """The blocking RAGAS call. Always invoke via ``evaluate``."""
        from ragas import evaluate as ragas_evaluate
        from ragas.metrics import (
            faithfulness,
            answer_relevancy,
            context_precision,
            context_recall,
            answer_correctness,
        )
        from datasets import Dataset

        # Build the dataset in RAGAS format
        data = {
            "question": [query],
            "answer": [answer],
            "contexts": [contexts],
        }

        metrics = [
            faithfulness,
            answer_relevancy,
            context_precision,
            context_recall,
        ]

        if ground_truth is not None:
            data["ground_truth"] = [ground_truth]
            metrics.append(answer_correctness)

        dataset = Dataset.from_dict(data)

        # Configure RAGAS to use Bedrock
        llm, embeddings = self._get_bedrock_models()

        result = ragas_evaluate(
            dataset=dataset,
            metrics=metrics,
            llm=llm,
            embeddings=embeddings,
            run_config=self._run_config(),
        )

        # Extract scores from RAGAS result
        scores = result.to_pandas().iloc[0].to_dict()

        return RAGEvalResult(
            query=query,
            context_relevance=scores.get("context_precision", 0.0),
            context_precision=scores.get("context_precision", 0.0),
            context_recall=scores.get("context_recall", 0.0),
            faithfulness=scores.get("faithfulness", 0.0),
            answer_relevance=scores.get("answer_relevancy", 0.0),
            answer_correctness=scores.get("answer_correctness") if ground_truth else None,
        )

    async def evaluate_batch(
        self,
        queries: list[str],
        answers: list[str],
        contexts_list: list[list[str]],
        ground_truths: list[str | None] | None = None,
    ) -> RAGBatchResult:
        """Evaluate multiple RAG samples using RAGAS in a single batch.

        This is not just a convenience over looping ``evaluate``: RAGAS's
        executor parallelises every (row x metric) job across the whole dataset,
        so one batch call is the difference between the cross-check completing
        and only the first row ever being scored. Measured on four rows and five
        metrics, a per-row loop cost ~7.5 minutes PER ROW.

        Like ``evaluate``, the blocking RAGAS call runs in a worker thread so a
        caller's ``asyncio.wait_for`` deadline can actually fire.
        """
        if not self._ragas_available:
            raise ImportError(f"RAGAS unusable — {self._import_error}")

        return await asyncio.to_thread(
            self._evaluate_batch_sync, queries, answers, contexts_list, ground_truths
        )

    def _evaluate_batch_sync(
        self,
        queries: list[str],
        answers: list[str],
        contexts_list: list[list[str]],
        ground_truths: list[str | None] | None = None,
    ) -> RAGBatchResult:
        """The blocking batch RAGAS call. Always invoke via ``evaluate_batch``."""
        from ragas import evaluate as ragas_evaluate
        from ragas.metrics import (
            faithfulness,
            answer_relevancy,
            context_precision,
            context_recall,
            answer_correctness,
        )
        from datasets import Dataset

        data = {
            "question": queries,
            "answer": answers,
            "contexts": contexts_list,
        }

        metrics = [
            faithfulness,
            answer_relevancy,
            context_precision,
            context_recall,
        ]

        has_ground_truth = ground_truths is not None and any(
            gt is not None for gt in ground_truths
        )
        if has_ground_truth:
            data["ground_truth"] = [gt or "" for gt in ground_truths]
            metrics.append(answer_correctness)

        dataset = Dataset.from_dict(data)

        llm, embeddings = self._get_bedrock_models()

        result = ragas_evaluate(
            dataset=dataset,
            metrics=metrics,
            llm=llm,
            embeddings=embeddings,
            run_config=self._run_config(),
        )

        df = result.to_pandas()

        # Build per-sample results.
        #
        # A metric RAGAS could not compute for a row comes back as NaN, not as a
        # missing key — so `row.get(name, 0.0)` returns NaN and a failed metric
        # would be reported as the score 0.0 or, once averaged, poison every
        # aggregate. NaN also serialises to bare `NaN`, which is not valid JSON
        # and breaks the dashboard's parse. Coerce it to None: not measured.
        def _score(row, name: str) -> float | None:
            value = row.get(name)
            if value is None:
                return None
            try:
                value = float(value)
            except (TypeError, ValueError):
                return None
            return None if value != value else value  # NaN != NaN

        per_sample: list[RAGEvalResult] = []
        for i, row in df.iterrows():
            gt = ground_truths[i] if ground_truths else None
            per_sample.append(RAGEvalResult(
                query=queries[i],
                context_relevance=_score(row, "context_precision"),
                context_precision=_score(row, "context_precision"),
                context_recall=_score(row, "context_recall"),
                faithfulness=_score(row, "faithfulness"),
                answer_relevance=_score(row, "answer_relevancy"),
                answer_correctness=_score(row, "answer_correctness") if gt else None,
            ))

        # Compute aggregates
        retrieval_aggregates = self._compute_aggregates(
            per_sample, ("context_relevance", "context_precision", "context_recall")
        )
        generation_aggregates = self._compute_aggregates(
            per_sample, ("faithfulness", "answer_relevance", "answer_correctness")
        )

        return RAGBatchResult(
            per_sample=per_sample,
            retrieval_aggregates=retrieval_aggregates,
            generation_aggregates=generation_aggregates,
        )

    def _run_config(self):
        """Bound RAGAS's executor so Phase 3 cannot run away.

        Fewer workers is deliberately the fix rather than more, because the
        limit is Bedrock throughput and not local parallelism. Measured on the
        same 4-row x 5-metric batch: 4 workers completed a job every ~90s and 8
        workers every ~204s — more than double the per-job latency for the same
        aggregate rate, so raising concurrency only redistributes the same
        throughput and brings each job closer to its own timeout.

        The per-job ceiling is kept SHORT for the same reason. It was raised to
        600s while the judge was a throttled model, which let one stuck job hold
        a worker for ten minutes; the phase-level wall-clock budget in main.py is
        what actually bounds Phase 3, so a job that is going nowhere should fail
        fast and free its worker. All three values are overridable.
        """
        from ragas.run_config import RunConfig

        return RunConfig(
            timeout=self.config.ragas_timeout_s,
            max_workers=self.config.ragas_max_workers,
            max_retries=self.config.ragas_max_retries,
        )

    def _get_bedrock_models(self):
        """Get RAGAS-compatible LLM and embeddings using Bedrock.

        Uses ChatBedrockConverse (Converse API) which properly supports
        inference profiles (us.* model IDs).

        Both are handed to RAGAS already wrapped and already carrying the run
        config. Passing raw LangChain objects leaves RAGAS to wrap them with its
        own defaults, so the executor bounds in ``_run_config`` applied to the
        job scheduler but not to the clients actually making the calls — the
        per-call timeout and retry policy were whatever the wrapper defaulted to.
        """
        try:
            from langchain_aws import ChatBedrockConverse, BedrockEmbeddings
        except ImportError:
            # Fallback for older langchain_aws versions
            from langchain_aws import ChatBedrock as ChatBedrockConverse, BedrockEmbeddings

        import botocore.config
        bedrock_config = botocore.config.Config(
            # Shorter than the per-job ceiling on purpose: a call that is going
            # nowhere should fail inside its job rather than consume the job's
            # whole budget and take the worker with it.
            read_timeout=60,
            connect_timeout=10,
            retries={"max_attempts": 3, "mode": "adaptive"},
        )

        llm = ChatBedrockConverse(
            model_id=self.config.llm_model.replace("bedrock/", ""),
            region_name=self.config.region,
            config=bedrock_config,
        )
        embeddings = BedrockEmbeddings(
            model_id=self.config.embeddings_model.replace("bedrock/", ""),
            region_name=self.config.region,
            config=bedrock_config,
        )

        run_config = self._run_config()
        try:
            from ragas.llms import LangchainLLMWrapper
            from ragas.embeddings import LangchainEmbeddingsWrapper
        except ImportError:
            # Older/newer RAGAS without these wrappers: hand back the raw
            # clients and let RAGAS wrap them as it sees fit.
            return llm, embeddings

        return (
            LangchainLLMWrapper(llm, run_config=run_config),
            LangchainEmbeddingsWrapper(embeddings, run_config=run_config),
        )

    @staticmethod
    def _compute_aggregates(
        results: list[RAGEvalResult],
        metrics: tuple[str, ...],
    ) -> dict[str, dict]:
        aggregates: dict[str, dict] = {}
        for metric in metrics:
            scores = [
                getattr(r, metric)
                for r in results
                if getattr(r, metric) is not None
            ]
            if not scores:
                aggregates[metric] = {"mean": 0.0, "median": 0.0, "std_dev": 0.0}
                continue
            aggregates[metric] = {
                "mean": statistics.mean(scores),
                "median": statistics.median(scores),
                "std_dev": statistics.stdev(scores) if len(scores) > 1 else 0.0,
            }
        return aggregates
