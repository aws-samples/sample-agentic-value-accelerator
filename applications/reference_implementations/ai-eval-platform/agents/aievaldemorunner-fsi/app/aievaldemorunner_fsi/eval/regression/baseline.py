# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Baseline management for regression detection.

Provides save, load, and conditional-update operations for evaluation
baselines stored in a :class:`ResultStore`.
"""

from __future__ import annotations

from eval.regression.detector import Regression
from eval.storage.base import ResultStore


class BaselineManager:
    """Manages evaluation baselines backed by a :class:`ResultStore`.

    A baseline is a snapshot of metric scores representing the accepted
    quality level for a given system + dataset combination.  The manager
    supports saving, loading, and conditionally updating baselines based
    on regression detection results.
    """

    def __init__(self, store: ResultStore) -> None:
        self._store = store

    def save(
        self,
        system_id: str,
        dataset_id: str,
        metric_scores: dict,
        branch: str = "main",
    ) -> None:
        """Persist a baseline for the given system and dataset.

        Parameters
        ----------
        system_id:
            Identifier of the evaluated system (model, agent, etc.).
        dataset_id:
            Identifier of the evaluation dataset.
        metric_scores:
            Mapping of metric name to aggregate score value.
        branch:
            Git branch or environment label (default ``"main"``).
        """
        self._store.save_baseline(system_id, dataset_id, metric_scores, branch)

    def load(self, system_id: str, dataset_id: str) -> dict | None:
        """Load the current baseline for a system + dataset.

        Returns
        -------
        dict | None
            The baseline record (with ``metric_scores``, ``timestamp``,
            ``branch``, etc.) or ``None`` if no baseline exists.
        """
        return self._store.get_baseline(system_id, dataset_id)

    def should_update(self, regressions: list[Regression]) -> bool:
        """Determine whether it is safe to update the baseline.

        Returns ``True`` if no regressions were detected, meaning the
        current evaluation results are at least as good as the baseline.
        """
        return len(regressions) == 0

    def update_if_passed(
        self,
        system_id: str,
        dataset_id: str,
        metric_scores: dict,
        regressions: list[Regression],
        branch: str = "main",
    ) -> bool:
        """Update the baseline only if no regressions were detected.

        Parameters
        ----------
        system_id:
            Identifier of the evaluated system.
        dataset_id:
            Identifier of the evaluation dataset.
        metric_scores:
            New metric scores to store as the baseline.
        regressions:
            List of detected regressions from :class:`RegressionDetector`.
        branch:
            Git branch or environment label.

        Returns
        -------
        bool
            ``True`` if the baseline was updated, ``False`` otherwise.
        """
        if not self.should_update(regressions):
            return False
        self.save(system_id, dataset_id, metric_scores, branch)
        return True
