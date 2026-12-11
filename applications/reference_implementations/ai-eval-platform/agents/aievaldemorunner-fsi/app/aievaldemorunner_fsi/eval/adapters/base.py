# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Abstract base class for model adapters."""

from abc import ABC, abstractmethod


class ModelAdapter(ABC):
    """Uniform interface for all model providers."""

    @abstractmethod
    async def generate(self, prompt: str, params: dict | None = None) -> str:
        """Generate a response for the given prompt."""
        ...

    @abstractmethod
    async def validate_connection(self) -> bool:
        """Verify the model endpoint is reachable."""
        ...
