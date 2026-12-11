# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""AWS Bedrock Evaluations API integration.

This module wraps the Amazon Bedrock Evaluations API for:
- Automatic evaluation (Accuracy, Robustness, Toxicity)
- LLM-as-Judge evaluation (Relevance, Correctness, Helpfulness, Coherence)
- RAG evaluation (ContextRelevance, ContextCoverage, Faithfulness, AnswerRelevance)
- Human evaluation workflows

Usage:
    evaluator = BedrockEvaluator(BedrockEvalConfig())
    job_arn = await evaluator.create_automatic_eval(
        model_id="us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        dataset_s3_uri="s3://bucket/dataset.jsonl",
        metrics=["Builtin.Accuracy", "Builtin.Toxicity"],
    )
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

import boto3

from eval.config.region import default_region

logger = logging.getLogger(__name__)


@dataclass
class BedrockEvalConfig:
    """Configuration for Bedrock Evaluations."""
    # None means "let boto3 resolve the region", which is the deployed region.
    region_name: str | None = None
    role_arn: str = ""  # IAM role for Bedrock eval jobs
    output_s3_uri: str = ""  # S3 URI for eval results


class BedrockEvaluator:
    """Wrapper around the Amazon Bedrock Evaluations API.

    Supports three evaluation types:
    1. Automatic (programmatic metrics): Accuracy, Robustness, Toxicity
    2. LLM-as-Judge: Relevance, Correctness, Helpfulness, Coherence
    3. RAG: ContextRelevance, ContextCoverage, Faithfulness, AnswerRelevance

    Parameters
    ----------
    config:
        Bedrock evaluation configuration.
    """

    def __init__(self, config: BedrockEvalConfig) -> None:
        self.config = config
        self.client = boto3.client(
            "bedrock", region_name=config.region_name or default_region()
        )

    # ------------------------------------------------------------------
    # Automatic Evaluation
    # ------------------------------------------------------------------

    async def create_automatic_eval(
        self,
        job_name: str,
        model_id: str,
        dataset_s3_uri: str,
        metrics: list[str] | None = None,
        task_type: str = "General",
    ) -> str:
        """Create an automatic evaluation job using Bedrock built-in metrics.

        Parameters
        ----------
        job_name: Unique name for the evaluation job.
        model_id: Bedrock model identifier to evaluate.
        dataset_s3_uri: S3 URI of the JSONL evaluation dataset.
        metrics: List of metric names (e.g. ["Builtin.Accuracy", "Builtin.Toxicity"]).
        task_type: One of "General", "Summarization", "QuestionAndAnswer", "Classification".

        Returns
        -------
        The job ARN.
        """
        if metrics is None:
            metrics = ["Builtin.Accuracy", "Builtin.Robustness", "Builtin.Toxicity"]

        response = self.client.create_evaluation_job(
            jobName=job_name,
            roleArn=self.config.role_arn,
            applicationType="ModelEvaluation",
            evaluationConfig={
                "automated": {
                    "datasetMetricConfigs": [
                        {
                            "taskType": task_type,
                            "dataset": {
                                "name": f"{job_name}_dataset",
                                "datasetLocation": {
                                    "s3Uri": dataset_s3_uri,
                                },
                            },
                            "metricNames": metrics,
                        },
                    ]
                }
            },
            inferenceConfig={
                "models": [
                    {
                        "bedrockModel": {
                            "modelIdentifier": model_id,
                            "inferenceParams": '{"temperature": 0.3, "maxTokens": 1024}',
                        }
                    }
                ]
            },
            outputDataConfig={
                "s3Uri": self.config.output_s3_uri,
            },
        )

        job_arn = response["jobArn"]
        logger.info("Automatic eval job created: %s", job_arn)
        return job_arn

    # ------------------------------------------------------------------
    # LLM-as-Judge Evaluation
    # ------------------------------------------------------------------

    async def create_judge_eval(
        self,
        job_name: str,
        model_id: str,
        judge_model_id: str,
        dataset_s3_uri: str,
        metrics: list[str] | None = None,
        task_type: str = "General",
    ) -> str:
        """Create an LLM-as-Judge evaluation job.

        Parameters
        ----------
        job_name: Unique name for the evaluation job.
        model_id: Bedrock model to evaluate.
        judge_model_id: Bedrock model to use as the judge.
        dataset_s3_uri: S3 URI of the JSONL evaluation dataset.
        metrics: Judge metrics (e.g. ["Builtin.Relevance", "Builtin.Helpfulness"]).

        Returns
        -------
        The job ARN.
        """
        if metrics is None:
            metrics = [
                "Builtin.Relevance",
                "Builtin.Correctness",
                "Builtin.Helpfulness",
                "Builtin.Coherence",
            ]

        response = self.client.create_evaluation_job(
            jobName=job_name,
            roleArn=self.config.role_arn,
            applicationType="ModelEvaluation",
            evaluationConfig={
                "automated": {
                    "datasetMetricConfigs": [
                        {
                            "taskType": task_type,
                            "dataset": {
                                "name": f"{job_name}_dataset",
                                "datasetLocation": {
                                    "s3Uri": dataset_s3_uri,
                                },
                            },
                            "metricNames": metrics,
                            "evaluationConfig": {
                                "automated": {
                                    "evaluatorModelConfig": {
                                        "bedrockEvaluatorModels": [
                                            {"modelIdentifier": judge_model_id}
                                        ]
                                    }
                                }
                            },
                        },
                    ]
                }
            },
            inferenceConfig={
                "models": [
                    {
                        "bedrockModel": {
                            "modelIdentifier": model_id,
                        }
                    }
                ]
            },
            outputDataConfig={
                "s3Uri": self.config.output_s3_uri,
            },
        )

        job_arn = response["jobArn"]
        logger.info("Judge eval job created: %s", job_arn)
        return job_arn

    # ------------------------------------------------------------------
    # RAG Evaluation
    # ------------------------------------------------------------------

    async def create_rag_eval(
        self,
        job_name: str,
        knowledge_base_id: str,
        model_arn: str,
        dataset_s3_uri: str,
        metrics: list[str] | None = None,
    ) -> str:
        """Create a RAG evaluation job using Bedrock Knowledge Base.

        Parameters
        ----------
        job_name: Unique name for the evaluation job.
        knowledge_base_id: Bedrock Knowledge Base ID.
        model_arn: ARN of the model for generation.
        dataset_s3_uri: S3 URI of the JSONL evaluation dataset.
        metrics: RAG metrics (e.g. ["Builtin.Faithfulness", "Builtin.ContextRelevance"]).

        Returns
        -------
        The job ARN.
        """
        if metrics is None:
            metrics = [
                "Builtin.ContextRelevance",
                "Builtin.ContextCoverage",
                "Builtin.Faithfulness",
                "Builtin.AnswerRelevance",
            ]

        response = self.client.create_evaluation_job(
            jobName=job_name,
            roleArn=self.config.role_arn,
            applicationType="RagEvaluation",
            evaluationConfig={
                "automated": {
                    "datasetMetricConfigs": [
                        {
                            "taskType": "RetrieveAndGenerate",
                            "dataset": {
                                "name": f"{job_name}_dataset",
                                "datasetLocation": {
                                    "s3Uri": dataset_s3_uri,
                                },
                            },
                            "metricNames": metrics,
                        },
                    ]
                }
            },
            inferenceConfig={
                "ragConfigs": [
                    {
                        "knowledgeBaseConfig": {
                            "retrieveAndGenerateConfig": {
                                "type": "KNOWLEDGE_BASE",
                                "knowledgeBaseConfiguration": {
                                    "knowledgeBaseId": knowledge_base_id,
                                    "modelArn": model_arn,
                                },
                            }
                        }
                    }
                ]
            },
            outputDataConfig={
                "s3Uri": self.config.output_s3_uri,
            },
        )

        job_arn = response["jobArn"]
        logger.info("RAG eval job created: %s", job_arn)
        return job_arn

    # ------------------------------------------------------------------
    # Job Management
    # ------------------------------------------------------------------

    async def get_job_status(self, job_arn: str) -> dict:
        """Get the status of an evaluation job."""
        response = self.client.get_evaluation_job(jobIdentifier=job_arn)
        return {
            "status": response.get("status"),
            "job_arn": response.get("jobArn"),
            "job_name": response.get("jobName"),
            "creation_time": str(response.get("creationTime", "")),
        }

    async def list_jobs(self, max_results: int = 10) -> list[dict]:
        """List recent evaluation jobs."""
        response = self.client.list_evaluation_jobs(maxResults=max_results)
        return [
            {
                "job_arn": job.get("jobArn"),
                "job_name": job.get("jobName"),
                "status": job.get("status"),
                "creation_time": str(job.get("creationTime", "")),
            }
            for job in response.get("jobSummaries", [])
        ]
