# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Enumeration types for the evaluation platform."""

from enum import Enum


class SystemType(str, Enum):
    """Type of AI system being evaluated."""

    MODEL = "model"
    RAG = "rag"
    AGENT = "agent"
    MULTI_AGENT = "multi-agent"
    PROMPT = "prompt"
    SAFETY = "safety"


class RatingMethod(str, Enum):
    """Human evaluation rating method."""

    LIKERT = "likert"
    PAIRWISE = "pairwise"
    THUMBS = "thumbs"
