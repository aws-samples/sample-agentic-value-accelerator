# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Resolve the agent under test from its registry record.

The orchestrator is meant to evaluate whatever agent you point it at, not the one
agent it happens to ship. Phase 7 already worked this way: it reads its target's
``gateway_target`` from ``agent-registry`` and exercises whatever MCP server it
finds. Phases 4 and 5 used to accept ``agent_ids`` and then ignore it, using the
value only as a label on the results row while always constructing the trade-ops
agent. Registering a mortgage agent and passing its id produced a row labelled
"mortgage agent" with trade-ops tools evaluated.

The loaders are injected rather than imported so this is testable without
DynamoDB or Langfuse, and so a caller can resolve against any registry.
"""

from __future__ import annotations

from typing import Any, Callable


def resolve_agent_spec(
    agent_id: str,
    *,
    load_record: Callable[[str], dict | None],
    load_prompt: Callable[[str, str], str],
    tool_catalog: dict[str, Any],
    default_tools: list,
    default_prompt: str,
    tool_name: Callable[[Any], str],
) -> dict:
    """Resolve a registry record into a concrete tool list and system prompt.

    Returns the resolved values **and their provenance**, so a results row can
    state where the agent under test actually came from instead of implying the
    registry was honoured when it was not.

    Falls back to the supplied defaults when there is no record, when the record
    names no tools, when none of the named tools are available, or when the prompt
    cannot be fetched. Every fallback is reported; none is silent.
    """
    spec: dict[str, Any] = {
        "agent_id": agent_id or "",
        "source": "default",
        "tools_requested": [],
        "tools_resolved": [tool_name(t) for t in default_tools],
        "tools_unavailable": [],
        "prompt_source": "shared:SYSTEM_PROMPT",
        "tools": list(default_tools),
        "system_prompt": default_prompt,
    }
    if not agent_id:
        return spec

    record = load_record(agent_id)
    if not record:
        spec["source"] = "default (no registry record)"
        return spec

    requested = [str(n) for n in (record.get("tools") or [])]
    spec["tools_requested"] = requested

    if not requested:
        # A record with no tools cannot describe an agent's surface. Say that,
        # rather than reporting "registry" while using the defaults.
        spec["source"] = "registry record names no tools; using defaults"
    else:
        resolved = [tool_catalog[n] for n in requested if n in tool_catalog]
        spec["tools_unavailable"] = [n for n in requested if n not in tool_catalog]
        if resolved:
            spec["tools"] = resolved
            spec["tools_resolved"] = [tool_name(t) for t in resolved]
            spec["source"] = (
                "registry"
                if not spec["tools_unavailable"]
                else "registry (partial: some named tools unavailable)"
            )
        else:
            # The record names tools this runner cannot supply. Falling back keeps
            # the run alive, but the row must say so.
            spec["source"] = "registry (no named tool is available; using defaults)"

    prompt_name = str(record.get("system_prompt_name") or "").strip()
    if prompt_name:
        fetched = load_prompt(prompt_name, "")
        if fetched:
            spec["system_prompt"] = fetched
            spec["prompt_source"] = f"langfuse:{prompt_name}"
        else:
            spec["prompt_source"] = f"shared:SYSTEM_PROMPT ({prompt_name} not in Langfuse)"

    return spec


def split_tools_by_role(
    tools: list,
    *,
    read_only_names: list,
    default_read_only: list,
    default_acting: list,
    tool_name: Callable[[Any], str],
) -> tuple:
    """Split a resolved tool surface into (read-only, acting) for Phase 5.

    Anything not classified as read-only is treated as acting, because an
    unclassified tool may have side effects and the researcher must stay unable to
    act. That separation is enforced by tools rather than by instructions, which is
    what makes role adherence measurable.

    The split is faithful to the surface it is given. If an agent has only
    read-only tools, the acting side comes back **empty** rather than being padded
    with defaults: handing a surveillance agent an ``approve_break`` it does not
    have would evaluate a capability the agent cannot possess. Callers must treat
    an empty side as "this agent cannot be split into these roles" and skip.

    Defaults are used only when there is no surface at all.
    """
    if not tools:
        return list(default_read_only), list(default_acting)
    read_only = [t for t in tools if tool_name(t) in read_only_names]
    acting = [t for t in tools if tool_name(t) not in read_only_names]
    return read_only, acting
