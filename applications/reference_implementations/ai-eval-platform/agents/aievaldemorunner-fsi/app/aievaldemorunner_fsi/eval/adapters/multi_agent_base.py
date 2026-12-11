# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Abstract base class for multi-agent adapters."""

from abc import ABC, abstractmethod

from eval.models import MultiAgentTrajectory


class MultiAgentAdapter(ABC):
    """Uniform interface for multi-agent systems."""

    @abstractmethod
    async def execute(self, task: str, params: dict | None = None) -> MultiAgentTrajectory:
        """Execute a task across multiple agents and return the composite trajectory."""
        ...
