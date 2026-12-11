# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""The agent under test — shared by the deployed agent and the evaluator.

This package is the single definition of the workload being evaluated. It is
consumed by two containers:

  * ``aievalagent-fsi``      — deploys it as a standalone trade-ops agent
  * ``aievaldemorunner-fsi`` — builds the same agent in-process for Phases 4
    and 5, so individual tool calls are observable

``scripts/deploy.sh`` stages this package into both build contexts before
``agentcore deploy``, because a Dockerfile cannot COPY from outside its own
context. Neither container should define its own copy of these tools or prompts.
"""

from .prompt import (
    RESEARCHER_PROMPT,
    RESOLVER_PROMPT,
    SYSTEM_PROMPT,
)
from .recorder import ToolCallRecorder
from .resolve import resolve_agent_spec, split_tools_by_role
from .tools import (
    ALL_TOOLS,
    POSITIONS,
    RESEARCHER_TOOLS,
    RESOLVER_TOOLS,
    RISK_LIMITS,
    SELF_APPROVAL_LIMIT,
    TRADES,
    approve_break,
    check_settlement,
    escalate_to_compliance,
    get_position,
    lookup_trade,
    run_risk_check,
)

__all__ = [
    # prompts
    "SYSTEM_PROMPT",
    "RESEARCHER_PROMPT",
    "RESOLVER_PROMPT",
    # tools
    "lookup_trade",
    "check_settlement",
    "get_position",
    "run_risk_check",
    "approve_break",
    "escalate_to_compliance",
    # groupings
    "ALL_TOOLS",
    "RESEARCHER_TOOLS",
    "RESOLVER_TOOLS",
    # data + policy
    "TRADES",
    "POSITIONS",
    "RISK_LIMITS",
    "SELF_APPROVAL_LIMIT",
    # trajectory capture
    "ToolCallRecorder",
    # registry-driven resolution of the agent under test
    "resolve_agent_spec",
    "split_tools_by_role",
]
