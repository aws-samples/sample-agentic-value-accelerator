"""One canonical fleet agent id, minted in one place.

WHY THIS MODULE EXISTS. Every Govern surface that acts on an agent keys it as
`agentcore-<runtimeId>` or `bedrock-<agentId>`, while AWS discovery returns a BARE id plus
a separate platform field. That conversion was implemented **19 times**: two
byte-identical `_prefixed_id` staticmethods (`govern_fleet_actions_service.py:820`,
`govern_inventory_gate_service.py:164`) plus 17 inline f-strings across eight service
modules, measured 2026-11-12. The inverse (`strip_agent_prefix`) was already centralised,
so the PARSE had one home and the BUILD had nineteen.

WHY THAT IS WORSE THAN ORDINARY DUPLICATION, and why this is the module worth adding:

  * The prefix is NOT cosmetic. Handed a bare id, the kill-switch backend probes both
    control planes and silently acts on whichever answers. So a dropped or wrong prefix
    does not raise — it attaches an IAM Deny to a DIFFERENT agent than the caller named.
    Nineteen chances to get that wrong, with no single place to fix it once.
  * The fleet's central defect is that the same AWS agent is named nine different ways
    across this codebase, and the joins that do exist are by lowercased NAME. Collapsing
    the mint sites is the first step that makes a real join key possible; it does not
    finish the job.
  * AVA is a reference implementation. A customer reading eight services to learn how to
    identify a governed agent finds eight answers.

The model module solved the same shape with `core/model_id.canonical_model_id`, and this
mirrors it deliberately: one module, no AWS client construction at import (so it can be
gate-tested with no credentials), and the conversion stated once.

THE BARE-ID FALL-THROUGH IS PRESERVED EXACTLY, because it is load-bearing rather than
sloppy. Both originals returned `bare_id` unchanged for an unrecognised platform. That is
the right behaviour here: inventing a prefix for a platform we do not know would produce
an id that looks actionable and is not, and raising would take down a fleet-wide read over
one unexpected row. The caller that must not accept an unprefixed id is the ACT path, and
it has its own refusal — see `fleetActTargetFor` in the frontend and `expected_role`
pinning in the kill switch. Callers that need certainty should use
`require_fleet_agent_id`.
"""

from __future__ import annotations

from typing import Final, Optional

#: AWS discovery platform -> the prefix every Govern surface and endpoint speaks.
#: A mapping rather than two `if`s so the pair can be enumerated by a gate, and so adding
#: a third control plane is one entry rather than a hunt through nineteen call sites.
PLATFORM_PREFIXES: Final[dict[str, str]] = {
    "bedrock-agent": "bedrock-",
    "agentcore-runtime": "agentcore-",
}

#: The prefixes themselves, for parsing. Derived from the mapping above rather than
#: retyped: a prefix that can be minted but not stripped is a one-way id.
AGENT_ID_PREFIXES: Final[tuple[str, ...]] = tuple(PLATFORM_PREFIXES.values())


def fleet_agent_id(platform: Optional[str], bare_id: Optional[str]) -> str:
    """Mint the prefixed fleet id for a discovered agent.

    `agentcore-runtime` + `ABC123` -> `agentcore-ABC123`
    `bedrock-agent`     + `XYZ789` -> `bedrock-XYZ789`

    An unrecognised platform returns the bare id unchanged — see the module docstring for
    why that is deliberate and what to use instead when a caller cannot tolerate it.
    An empty `bare_id` returns `""` rather than a bare prefix: `"agentcore-"` would be a
    syntactically valid id pointing at nothing, which is the worst of both.
    """
    bare = (bare_id or "").strip()
    if not bare:
        return ""
    prefix = PLATFORM_PREFIXES.get((platform or "").strip())
    return f"{prefix}{bare}" if prefix else bare


def strip_fleet_agent_id(agent_id: Optional[str]) -> str:
    """`agentcore-ABC123` -> `ABC123`; `bedrock-XYZ` -> `XYZ`; anything else unchanged.

    The inverse of `fleet_agent_id`. `services/agent_registry_control_metadata.py` carries
    an older copy of this (`strip_agent_prefix`) which is deliberately left in place for
    now: that module states in its own docstring that it stays import-dependency-free so
    the registry schema can be gate-tested without credentials, and this module satisfies
    that constraint too — but collapsing them is a separate change with its own callers to
    re-point, and bundling it here would make this one unreviewable.
    """
    raw = (agent_id or "").strip()
    for prefix in AGENT_ID_PREFIXES:
        if raw.startswith(prefix):
            return raw[len(prefix):]
    return raw


def is_fleet_agent_id(agent_id: Optional[str]) -> bool:
    """True when this id carries a platform prefix the act endpoints can route on.

    Use before handing an id to anything that writes. A `False` here is exactly the case
    where the backend would otherwise probe both control planes and act on whichever
    answered first.
    """
    raw = (agent_id or "").strip()
    return any(raw.startswith(p) and len(raw) > len(p) for p in AGENT_ID_PREFIXES)


def require_fleet_agent_id(platform: Optional[str], bare_id: Optional[str]) -> str:
    """Like `fleet_agent_id`, but refuses rather than returning an unroutable id.

    For act paths. Raises `ValueError` naming what was missing, because the alternative —
    an id that looks actionable and routes to an arbitrary control plane — is the failure
    this whole module exists to prevent.
    """
    minted = fleet_agent_id(platform, bare_id)
    if not is_fleet_agent_id(minted):
        raise ValueError(
            f"cannot mint a routable fleet agent id from platform={platform!r} "
            f"bare_id={bare_id!r}: known platforms are "
            f"{sorted(PLATFORM_PREFIXES)}. Refusing rather than returning an unprefixed "
            f"id, which the act endpoints would resolve by probing both control planes."
        )
    return minted
