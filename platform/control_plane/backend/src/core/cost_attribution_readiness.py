"""cost_attribution_readiness — why per-agent Bedrock cost is pro-rata, and what fixes it.

THE MEASURED PROBLEM. An `InvokeModel` call is not a tagged resource, so Bedrock spend
lands on the account with no agent attached. Measured on this account: $1,179.22 of
Bedrock spend over 30 days, 100% of it in the empty-tag-value group under `agent`, under
`project` and under `agentcore:project-name`. So the per-agent cost AVA publishes is a
PRO-RATA share of a fleet total, and `cost_per_invocation` is withheld rather than
published as the fleet rate wearing a per-agent label.

AWS offers three attribution methods and they are NOT interchangeable for this fleet:

  method                          bedrock-runtime   bedrock-mantle   grain
  IAM principal attribution       yes               yes              identity, per day
  Projects (AWS's recommendation) NO                yes              application, per day
  Application inference profiles  yes               NO               application, per day

**Projects do not support `bedrock-runtime`.** The AgentCore fleet calls `bedrock-runtime`
directly, so AWS's own recommended method is unavailable to it and application inference
profiles are the only application-level option. That is a platform constraint, not a
preference, and it is why `core/inference_profiles.py` exists.

WHY "AUTOMATIC, NO CODE CHANGE" IS MISLEADING ABOUT IAM PRINCIPAL ATTRIBUTION. Identity
capture is automatic, which makes the method sound free. Nothing reaches a report until
three ACCOUNT-level things are true, and each one fails in a way that looks like the
others:

  1. the account must be able to activate cost-allocation tags at all - activation is
     PAYER-account only, and a member account is refused outright
  2. the relevant tags must be ACTIVATED, which is not retroactive and takes up to 24h
  3. a CUR 2.0 export must exist that INCLUDES the caller identity ARN - an export created
     before identity attribution was enabled never backfills

This module turns those into separately-reported gates so a surface can name the one that
is missing instead of saying "not available".
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Dict, List, Optional


class GateState(str, Enum):
    """Three states, and `UNKNOWN` is not a failure.

    A gate AVA could not read is different from one it read and found unmet: the first is a
    permissions or availability problem on AVA's side, the second is a real finding about
    the account. Collapsing them would report AVA's blindness as the customer's gap.
    """

    MET = "met"
    UNMET = "unmet"
    UNKNOWN = "unknown"


@dataclass(frozen=True)
class Gate:
    """One prerequisite, its state, and the action that would satisfy it."""

    key: str
    label: str
    state: GateState
    detail: str
    #: What a human would do next. Empty when the gate is already met.
    remedy: str = ""

    @property
    def blocking(self) -> bool:
        """Whether this gate stops attribution working. UNKNOWN blocks too.

        An unread gate cannot be assumed satisfied - that is how a half-configured account
        renders as ready.
        """
        return self.state is not GateState.MET


@dataclass
class AttributionReadiness:
    """Whether per-agent Bedrock cost can be real rather than pro-rata, and what is missing.

    `ready` is deliberately derived from the gates rather than set, so a gate added later
    cannot be forgotten in the verdict.
    """

    gates: List[Gate] = field(default_factory=list)
    #: Bedrock spend in the window, i.e. the figure currently being split pro-rata.
    unattributed_spend_usd: Optional[float] = None
    window_days: int = 30
    #: Application inference profiles that exist. 0 means the only app-level method
    #: available to this fleet is not in place.
    application_profiles: int = 0
    #: Metric series dimensioned by a profile. 0 with profiles > 0 is the half-built state:
    #: profiles exist and nothing invokes through them, so they buy nothing.
    profile_metric_series: int = 0

    @property
    def ready(self) -> bool:
        return bool(self.gates) and all(not g.blocking for g in self.gates)

    @property
    def blocking_gates(self) -> List[Gate]:
        return [g for g in self.gates if g.blocking]

    @property
    def verdict(self) -> str:
        """One sentence a reader can act on, naming the FIRST thing to fix.

        Ordered rather than aggregated: these gates are sequential, and telling someone
        three things are wrong when the first one blocks the other two wastes their time.
        """
        if not self.gates:
            return (
                "Attribution readiness was not assessed, so whether per-agent cost can be "
                "made real is unknown - which is not the same as it being impossible."
            )
        blocking = self.blocking_gates
        if not blocking:
            return (
                "Every prerequisite is met, so Bedrock spend can be attributed rather than "
                "split pro-rata."
            )
        first = blocking[0]
        spend = (
            f"${self.unattributed_spend_usd:,.2f} over {self.window_days} days"
            if self.unattributed_spend_usd is not None
            else "The Bedrock spend"
        )
        return (
            f"{spend} is split PRO-RATA per agent and cannot be attributed yet. "
            f"{len(blocking)} prerequisite(s) unmet; the first is: {first.label}. "
            f"{first.remedy}"
        )


def build_gates(
    *,
    is_payer_account: Optional[bool],
    active_tag_keys: Optional[Dict[str, str]],
    required_tag_keys: List[str],
    cur_export_count: Optional[int],
    application_profiles: int,
    profile_metric_series: int,
) -> List[Gate]:
    """Assemble the gates from measurements, with `None` meaning "not read".

    Every parameter that can be unknown is Optional, and an unknown yields `UNKNOWN`
    rather than a guess in either direction. The module's whole purpose is to name the
    missing prerequisite, which it cannot do if a failed read is indistinguishable from a
    met gate.
    """
    gates: List[Gate] = []

    if is_payer_account is None:
        gates.append(Gate(
            "payer_account", "Cost-allocation tag activation is possible in this account",
            GateState.UNKNOWN,
            "Could not determine whether this is the organisation's payer account.",
            "Check Organizations access; activation is payer-account only.",
        ))
    elif is_payer_account:
        gates.append(Gate(
            "payer_account", "Cost-allocation tag activation is possible in this account",
            GateState.MET,
            "This is the payer (or a standalone) account, so tags can be activated here.",
        ))
    else:
        gates.append(Gate(
            "payer_account", "Cost-allocation tag activation is possible in this account",
            GateState.UNMET,
            "This is a MEMBER account. Activation is refused with 'Cost allocation tags "
            "are managed at the payer account level', and cannot be scoped to one member.",
            "Activate the tags from the organisation's payer account instead.",
        ))

    if active_tag_keys is None:
        gates.append(Gate(
            "tags_active", "The attribution tags are active cost-allocation tags",
            GateState.UNKNOWN,
            "Could not read the cost-allocation tag list.",
            "Grant ce:ListCostAllocationTags and re-check.",
        ))
    else:
        missing = [k for k in required_tag_keys if active_tag_keys.get(k) != "Active"]
        if not missing:
            gates.append(Gate(
                "tags_active", "The attribution tags are active cost-allocation tags",
                GateState.MET,
                f"All {len(required_tag_keys)} required tag key(s) are Active.",
            ))
        else:
            present_but_off = [k for k in missing if k in active_tag_keys]
            absent = [k for k in missing if k not in active_tag_keys]
            bits = []
            if absent:
                bits.append(f"absent entirely: {', '.join(absent)}")
            if present_but_off:
                bits.append(f"present but not Active: {', '.join(present_but_off)}")
            gates.append(Gate(
                "tags_active", "The attribution tags are active cost-allocation tags",
                GateState.UNMET,
                "; ".join(bits) + ". A tag only appears after a principal or resource "
                "carrying it has been used, and activation is NOT retroactive.",
                "Activate them in Billing > Cost allocation tags. Expect up to 24h, and "
                "note that only costs incurred AFTER activation are tagged.",
            ))

    if cur_export_count is None:
        gates.append(Gate(
            "cur_export", "A CUR 2.0 export includes the caller identity",
            GateState.UNKNOWN,
            "Could not list data exports.",
            "Grant bcm-data-exports:ListExports and re-check.",
        ))
    elif cur_export_count > 0:
        gates.append(Gate(
            "cur_export", "A CUR 2.0 export includes the caller identity",
            # Deliberately not MET: the COUNT is readable but whether an export carries the
            # caller-identity column is not, and claiming it would be a guess.
            GateState.UNKNOWN,
            f"{cur_export_count} export(s) exist, but whether any includes the caller "
            f"identity ARN column cannot be read from the export list.",
            "Confirm in Billing > Data Exports that an export selects the caller identity "
            "option. An export created before identity attribution was enabled never "
            "backfills - a new one is required.",
        ))
    else:
        gates.append(Gate(
            "cur_export", "A CUR 2.0 export includes the caller identity",
            GateState.UNMET,
            "No CUR 2.0 data export exists, so identity-level cost has nowhere to land "
            "even once tags are activated.",
            "Create a CUR 2.0 export and select the caller-identity option.",
        ))

    # The application-level half, which is the only one open to a bedrock-runtime fleet.
    if application_profiles == 0:
        gates.append(Gate(
            "application_profiles", "Application inference profiles exist for the fleet",
            GateState.UNMET,
            "No APPLICATION-type inference profile exists. Projects - AWS's recommended "
            "application-level method - do NOT support bedrock-runtime, which is what this "
            "fleet calls, so profiles are the only application-level option available.",
            "Plan them with POST /govern/agentcore/inference-profiles (dry run by default).",
        ))
    elif profile_metric_series == 0:
        gates.append(Gate(
            "application_profiles", "Application inference profiles exist for the fleet",
            GateState.UNMET,
            f"{application_profiles} profile(s) exist but NO CloudWatch metric series is "
            f"dimensioned by one, so nothing is invoking through them and they attribute "
            f"nothing.",
            "Change each agent to pass the profile ARN where it currently passes a model "
            "id, then redeploy. Creating profiles alone buys nothing.",
        ))
    else:
        gates.append(Gate(
            "application_profiles", "Application inference profiles exist for the fleet",
            GateState.MET,
            f"{application_profiles} profile(s) with {profile_metric_series} metric "
            f"series dimensioned by one: traffic is flowing through them.",
        ))

    return gates
