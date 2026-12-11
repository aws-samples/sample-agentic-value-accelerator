"""token_ceilings — per-agent token and cost ceilings, and what AVA can do about them.

WHY A SEPARATE MODULE, AND WHAT IT DELIBERATELY DOES NOT DO
-----------------------------------------------------------
Amazon Bedrock has NO per-tenant or per-application hard cap. Its native quotas (TPM,
RPM) are per account, per Region and per model, so they cannot express "this agent may
spend this much". That is a platform fact, not a gap in this file, and it is the reason
everything here is an OBSERVATION against a configured number rather than an enforced
limit.

WHAT CAN ACTUALLY STOP TRAFFIC IN THIS PRODUCT, measured rather than assumed:

  LiteLLM gateway traffic   CAN be capped. `services/budget_enforcement.py` already
                            builds the gateway's own budget config - an alert at 80% and
                            an HTTP 429 at 100% - plus per-key RPM/TPM limits.
  The AgentCore fleet       CANNOT. Those agents call `bedrock-runtime` directly with
                            boto3 from inside the runtime, so no gateway sees the call
                            and no budget applies to it. The only stop available is the
                            agent kill switch, which stops the AGENT, not its spend.

So a ceiling here is an alerting threshold for the fleet, and a genuine hard limit only
for whatever is routed through the gateway. Any surface built on this must say which.

CEILINGS ARE AN INPUT, NOT A MEASUREMENT
----------------------------------------
There is deliberately NO default ceiling. An invented number would be rendered beside
measured usage, acquire the same authority, and produce "83% of budget" figures whose
denominator nobody chose. An agent with no configured ceiling therefore reports
`UNCONFIGURED`, which is a different verdict from `OK` and must render differently.

Configured via environment, so a deployment sets its own:

    GOVERN_TOKEN_CEILING_DEFAULT      tokens/day/agent, applied to any agent without
                                      a specific ceiling
    GOVERN_COST_CEILING_USD_DEFAULT   USD/day/agent, same
    GOVERN_TOKEN_CEILINGS             per-agent overrides, `agent=tokens,agent=tokens`
    GOVERN_COST_CEILINGS_USD          per-agent overrides, `agent=usd,agent=usd`

THE ASYMMETRY THAT MATTERS MOST
-------------------------------
Measured usage from spans is a FLOOR whenever token coverage is partial - some model
calls report no counts, and spans past the query's row limit are not there at all. A
floor can PROVE a breach (if the floor already exceeds the ceiling, the real figure does
too) but can NEVER prove compliance (the unmeasured remainder could be any size).

So `ok` and `breached` are not symmetric verdicts, and `ok` derived from a floor is not a
compliance statement. `CeilingVerdict.provable` carries exactly that distinction, because
a reader will otherwise take a green row as assurance.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from enum import Enum
from typing import Dict, Optional

#: Graduated bands, per the multi-tenant observability guidance that a binary
#: under/over alert gives an operator nowhere to act before the breach. Fractions of the
#: ceiling, not absolute figures.
WARN_FRACTION = 0.80
CRITICAL_FRACTION = 0.95


class CeilingStatus(str, Enum):
    """Where measured usage sits against a ceiling.

    `UNCONFIGURED` is first and is NOT a pass. An agent with no ceiling has not been
    assessed, which is a different fact from an agent measured to be within one, and
    collapsing the two is how an unmonitored agent reads as a healthy one.
    """

    UNCONFIGURED = "unconfigured"
    UNMEASURED = "unmeasured"
    OK = "ok"
    WARN = "warn"
    CRITICAL = "critical"
    BREACHED = "breached"


@dataclass(frozen=True)
class CeilingVerdict:
    """One agent against one ceiling, with the strength of the claim attached."""

    status: CeilingStatus
    #: The configured ceiling, or None when none is set. Never a stand-in default.
    ceiling: Optional[float]
    #: Measured usage. None means nothing was measured, which is not zero usage.
    measured: Optional[float]
    #: measured / ceiling, or None when either side is missing. Not clamped - a value
    #: above 1.0 is the whole point of the breached status.
    fraction: Optional[float]
    #: True when the measured side is COMPLETE, so the verdict is a claim about reality
    #: rather than about a floor.
    #:
    #: Read together with `status`: `BREACHED` is sound even when this is False (a floor
    #: that already exceeds the ceiling proves the real figure does too), while `OK`,
    #: `WARN` and `CRITICAL` are NOT sound when it is False, because the unmeasured
    #: remainder could move them in either direction.
    provable: bool
    #: Why, in one sentence a reader can act on.
    note: str

    @property
    def is_a_compliance_statement(self) -> bool:
        """Whether this verdict may be presented as "this agent is within its ceiling".

        False for every status except a PROVABLE non-breach. A floor-derived `OK` is the
        exact thing this property exists to stop a surface from claiming.
        """
        return self.provable and self.status in (CeilingStatus.OK, CeilingStatus.WARN, CeilingStatus.CRITICAL)


def _parse_per_agent(raw: Optional[str]) -> Dict[str, float]:
    """`agent=number,agent=number` -> dict. Unparseable entries are DROPPED, not guessed.

    A malformed ceiling must not silently become a real one: dropping it leaves the agent
    `UNCONFIGURED`, which renders as "not assessed" rather than as a pass against a
    number nobody wrote.
    """
    out: Dict[str, float] = {}
    for chunk in (raw or "").split(","):
        name, _, value = chunk.partition("=")
        name = name.strip()
        if not name or not value.strip():
            continue
        try:
            parsed = float(value.strip())
        except ValueError:
            continue
        if parsed > 0:
            out[name] = parsed
    return out


def _env_float(key: str) -> Optional[float]:
    """A positive float from the environment, or None. Zero and negatives are rejected.

    A ceiling of 0 would make every agent permanently breached, which looks like a
    finding rather than a misconfiguration, so it is treated as absent.
    """
    raw = (os.environ.get(key) or "").strip()
    if not raw:
        return None
    try:
        value = float(raw)
    except ValueError:
        return None
    return value if value > 0 else None


def token_ceiling_for(agent_id: Optional[str]) -> Optional[float]:
    """Daily token ceiling for an agent, or None when none is configured."""
    per_agent = _parse_per_agent(os.environ.get("GOVERN_TOKEN_CEILINGS"))
    if agent_id and agent_id in per_agent:
        return per_agent[agent_id]
    return _env_float("GOVERN_TOKEN_CEILING_DEFAULT")


def cost_ceiling_for(agent_id: Optional[str]) -> Optional[float]:
    """Daily USD ceiling for an agent, or None when none is configured."""
    per_agent = _parse_per_agent(os.environ.get("GOVERN_COST_CEILINGS_USD"))
    if agent_id and agent_id in per_agent:
        return per_agent[agent_id]
    return _env_float("GOVERN_COST_CEILING_USD_DEFAULT")


def token_ceiling_for_model(model_id: Optional[str]) -> Optional[float]:
    """Hourly token ceiling for a MODEL, or None when none is configured.

    SEPARATE CONFIGURATION FROM THE PER-AGENT CEILING, and the separation is the point.
    A CloudWatch token alarm can only be scoped per model - no metric joins an agent
    dimension to token counts - so the alarm needs a model-level number. Reusing
    `GOVERN_TOKEN_CEILING_DEFAULT` here would silently reinterpret a per-agent-per-day
    figure as a per-model-per-hour one: a different quantity over a different window and a
    different denominator, which is exactly the class of substitution this module refuses
    elsewhere.

    So there is no fallback to the agent ceiling and no built-in default. An unconfigured
    model yields None, and the alarm planner proposes nothing for it and says why.

        GOVERN_TOKEN_CEILING_MODEL_DEFAULT=250000           tokens/hour/model
        GOVERN_TOKEN_CEILINGS_BY_MODEL=us.amazon.nova-pro-v1:0=100000,...

    Note the per-model keys contain dots and colons (`us.amazon.nova-pro-v1:0`), which
    `_parse_per_agent` handles because it splits on the FIRST `=` only.
    """
    per_model = _parse_per_agent(os.environ.get("GOVERN_TOKEN_CEILINGS_BY_MODEL"))
    if model_id and model_id in per_model:
        return per_model[model_id]
    return _env_float("GOVERN_TOKEN_CEILING_MODEL_DEFAULT")


def invocation_ceiling_for(agent_id: Optional[str]) -> Optional[float]:
    """Hourly invocation ceiling for an agent, or None when none is configured.

    The one per-agent alarm CloudWatch can express watches call COUNT, so it needs its own
    number rather than a token or dollar figure. Same rule as everywhere here: no default,
    and a malformed entry is dropped rather than honoured.

        GOVERN_INVOCATION_CEILING_DEFAULT=100               invocations/hour/agent
        GOVERN_INVOCATION_CEILINGS=agent_a=20,agent_b=500
    """
    per_agent = _parse_per_agent(os.environ.get("GOVERN_INVOCATION_CEILINGS"))
    if agent_id and agent_id in per_agent:
        return per_agent[agent_id]
    return _env_float("GOVERN_INVOCATION_CEILING_DEFAULT")


def evaluate(
    measured: Optional[float],
    ceiling: Optional[float],
    *,
    measurement_is_complete: bool,
    unit: str = "tokens",
) -> CeilingVerdict:
    """Place measured usage in a band, and state how strong the resulting claim is.

    Order of the guards is deliberate: no ceiling outranks no measurement, because
    "nobody set a limit" is actionable by a different person than "we could not measure".
    """
    if ceiling is None:
        return CeilingVerdict(
            status=CeilingStatus.UNCONFIGURED,
            ceiling=None,
            measured=measured,
            fraction=None,
            provable=False,
            note=(
                "No ceiling is configured for this agent, so its usage has not been "
                "assessed against one. This is not a pass."
            ),
        )
    if measured is None:
        return CeilingVerdict(
            status=CeilingStatus.UNMEASURED,
            ceiling=ceiling,
            measured=None,
            fraction=None,
            provable=False,
            note=(
                f"A ceiling of {ceiling:g} {unit} is configured, but no usage was "
                f"measured for this agent in the window. That is not zero usage."
            ),
        )

    fraction = measured / ceiling
    if fraction >= 1.0:
        # Sound on a floor as well: if the floor already exceeds the ceiling, so does the
        # real figure. This is the one verdict partial measurement cannot weaken.
        return CeilingVerdict(
            status=CeilingStatus.BREACHED,
            ceiling=ceiling,
            measured=measured,
            fraction=fraction,
            provable=True,
            note=(
                f"Measured {measured:g} {unit} against a ceiling of {ceiling:g} "
                f"({fraction:.0%}). A breach proven from a floor is still a breach: the "
                f"unmeasured remainder can only increase it."
            ),
        )

    if fraction >= CRITICAL_FRACTION:
        status = CeilingStatus.CRITICAL
    elif fraction >= WARN_FRACTION:
        status = CeilingStatus.WARN
    else:
        status = CeilingStatus.OK

    if measurement_is_complete:
        note = f"Measured {measured:g} of {ceiling:g} {unit} ({fraction:.0%}). Measurement is complete for this window."
    else:
        note = (
            f"Measured AT LEAST {measured:g} of {ceiling:g} {unit} ({fraction:.0%}). "
            f"The measurement is a floor, so this is NOT evidence the agent is within "
            f"its ceiling - only that it has not been shown to exceed it."
        )
    return CeilingVerdict(
        status=status,
        ceiling=ceiling,
        measured=measured,
        fraction=fraction,
        provable=measurement_is_complete,
        note=note,
    )
