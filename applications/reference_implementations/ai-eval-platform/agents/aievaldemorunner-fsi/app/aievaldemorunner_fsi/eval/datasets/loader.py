# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""JSONL dataset loader for evaluation data."""

import json
import logging
import tempfile
import uuid
from datetime import datetime
from pathlib import Path

import boto3
from pydantic import ValidationError

from eval.models import EvaluationDataset, EvaluationRecord, SystemType

logger = logging.getLogger(__name__)


class DatasetLoader:
    """Loads evaluation datasets from local JSONL files or S3 URIs."""

    def load_from_file(self, path: str) -> EvaluationDataset:
        """Load an evaluation dataset from a local JSONL file.

        Reads each line as JSON, validates into EvaluationRecord objects.
        Malformed lines are logged and skipped. Raises ValueError if no
        valid records are found.

        Args:
            path: Path to a local JSONL file.

        Returns:
            An EvaluationDataset with all valid records.

        Raises:
            ValueError: If the file contains zero valid records.
        """
        records: list[EvaluationRecord] = []
        file_path = Path(path)

        with open(file_path, "r", encoding="utf-8") as f:
            for line_number, line in enumerate(f, start=1):
                line = line.strip()
                if not line:
                    continue
                try:
                    data = json.loads(line)
                except json.JSONDecodeError as e:
                    logger.warning(
                        "Line %d: malformed JSON — %s", line_number, e
                    )
                    continue

                try:
                    record = EvaluationRecord.model_validate(data)
                except ValidationError as e:
                    logger.warning(
                        "Line %d: validation error — %s", line_number, e
                    )
                    continue

                records.append(record)

        if not records:
            raise ValueError(
                f"Dataset at '{path}' contains zero valid records"
            )

        dataset_type = self._detect_dataset_type(records)

        return EvaluationDataset(
            id=str(uuid.uuid4()),
            file_path=str(path),
            record_count=len(records),
            dataset_type=dataset_type,
            load_timestamp=datetime.now(),
            records=records,
        )

    def load_from_s3(self, uri: str) -> EvaluationDataset:
        """Load an evaluation dataset from an S3 URI.

        Downloads the object to a temporary file, parses it with
        load_from_file, then cleans up the temp file.

        Args:
            uri: An S3 URI in the form s3://bucket/key.

        Returns:
            An EvaluationDataset with file_path set to the original S3 URI.
        """
        bucket, key = self._parse_s3_uri(uri)
        s3_client = boto3.client("s3")

        with tempfile.NamedTemporaryFile(
            mode="wb", suffix=".jsonl", delete=False
        ) as tmp:
            tmp_path = tmp.name
            s3_client.download_file(bucket, key, tmp_path)

        try:
            dataset = self.load_from_file(tmp_path)
            dataset.file_path = uri
            return dataset
        finally:
            Path(tmp_path).unlink(missing_ok=True)

    def load(self, path: str) -> EvaluationDataset:
        """Load an evaluation dataset from a local path or S3 URI.

        Convenience method that delegates to load_from_s3 for s3:// URIs
        and load_from_file for everything else.

        Args:
            path: A local file path or an S3 URI (s3://bucket/key).

        Returns:
            An EvaluationDataset.
        """
        if path.startswith("s3://"):
            return self.load_from_s3(path)
        return self.load_from_file(path)

    @staticmethod
    def _detect_dataset_type(records: list[EvaluationRecord]) -> SystemType:
        """Detect the dataset type from field presence in records.

        Priority order:
        1. If any record has multi_agent_scenario → MULTI_AGENT
        2. Elif any record has scenario → AGENT
        3. Elif any record has contexts → RAG
        4. Else → MODEL
        """
        for record in records:
            if record.multi_agent_scenario is not None:
                return SystemType.MULTI_AGENT
        for record in records:
            if record.scenario is not None:
                return SystemType.AGENT
        for record in records:
            if record.contexts is not None:
                return SystemType.RAG
        return SystemType.MODEL

    @staticmethod
    def _parse_s3_uri(uri: str) -> tuple[str, str]:
        """Parse an S3 URI into (bucket, key).

        Args:
            uri: An S3 URI like s3://my-bucket/path/to/file.jsonl.

        Returns:
            A tuple of (bucket_name, object_key).

        Raises:
            ValueError: If the URI is not a valid S3 URI.
        """
        if not uri.startswith("s3://"):
            raise ValueError(f"Invalid S3 URI: {uri}")
        without_prefix = uri[len("s3://"):]
        parts = without_prefix.split("/", 1)
        if len(parts) < 2 or not parts[1]:
            raise ValueError(f"Invalid S3 URI (missing key): {uri}")
        return parts[0], parts[1]
