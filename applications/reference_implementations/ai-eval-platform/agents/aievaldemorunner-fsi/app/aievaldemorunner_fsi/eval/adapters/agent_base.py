# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Abstract base class for single-agent adapters."""

from abc import ABC, abstractmethod

from eval.models import AgentTrajectory


class AgentAdapter(ABC):
    """Uniform interface for single-agent frameworks."""

    @abstractmethod
    async def execute(self, task: str, params: dict | None = None) -> AgentTrajectory:
        """Execute a task and return the full trajectory."""
        ...

    @abstractmethod
    async def validate_connection(self) -> bool:
        """Verify the agent framework is available."""
        ...
