# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Abstract base class for evaluation result storage backends."""

from abc import ABC, abstractmethod

from eval.models.results import EvaluationJobRecord


class ResultStore(ABC):
    """Abstract interface for evaluation result persistence.

    Implementations must support saving and querying evaluation jobs,
    trajectories, baselines, and time-series metric data.
    """

    @abstractmethod
    def save_job(self, job: EvaluationJobRecord) -> str:
        """Persist an evaluation job record and return its job_id."""
        ...

    @abstractmethod
    def save_trajectory(
        self, job_id: str, trajectory_json: str, system_type: str, scenario_index: int
    ) -> None:
        """Persist a compressed trajectory JSON linked to a job."""
        ...

    @abstractmethod
    def get_job(self, job_id: str) -> EvaluationJobRecord | None:
        """Retrieve an evaluation job by its ID, or None if not found."""
        ...

    @abstractmethod
    def list_jobs(
        self,
        limit: int = 50,
        system_type: str | None = None,
        model: str | None = None,
    ) -> list[dict]:
        """List job summaries ordered by timestamp DESC with optional filters."""
        ...

    @abstractmethod
    def count_jobs(self) -> int:
        """Return the total number of stored evaluation jobs."""
        ...

    @abstractmethod
    def get_trajectory(self, job_id: str, scenario_index: int = 0) -> str | None:
        """Retrieve and decompress a trajectory JSON for a job and scenario index."""
        ...

    @abstractmethod
    def query(
        self,
        system_type: str | None = None,
        system_id: str | None = None,
        dataset_id: str | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
        limit: int = 50,
    ) -> list[dict]:
        """Flexible query with filters on system_type, system_id, dataset_id, and date range."""
        ...

    @abstractmethod
    def get_time_series(
        self, system_id: str, metric_name: str, limit: int = 20
    ) -> list[dict]:
        """Return historical metric values for a system_id + metric_name, ordered by timestamp."""
        ...

    @abstractmethod
    def save_baseline(
        self,
        system_id: str,
        dataset_id: str,
        metric_scores: dict,
        branch: str = "main",
    ) -> None:
        """Upsert a baseline for system_id + dataset_id."""
        ...

    @abstractmethod
    def get_baseline(self, system_id: str, dataset_id: str) -> dict | None:
        """Retrieve the current baseline for system_id + dataset_id."""
        ...

    @abstractmethod
    def compare_jobs(self, job_id_1: str, job_id_2: str) -> dict:
        """Fetch two jobs and produce a side-by-side comparison with percentage differences."""
        ...
