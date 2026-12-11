"""Per-agent controls applied through `UpdateAgentRuntime`.

WHY THIS EXISTS. Every control AVA had was scoped to something wider than one agent: the
IAM kill switch writes to an execution ROLE (one role in this estate carries 13 agents),
and Cedar, WAF, rate limits and the gateway interceptor are all GATEWAY-scoped. The
AgentCore runtime itself, by contrast, carries eight independently settable controls, and
a survey of the live fleet on 2026-10-28 found 0 of 31 runtimes using any of the
authorization ones:

    authorizerConfiguration.customJWTAuthorizer   inbound identity   0 of 31 set
      .allowedScopes / .customClaims              scope enforcement  0 of 31
      .allowedAudience / .allowedClients          audience pinning   0 of 31
    networkConfiguration.networkMode              PUBLIC | VPC       31 of 31 PUBLIC
      .networkModeConfig.securityGroups           egress L3/L4       n/a while PUBLIC
      .networkModeConfig.subnets                  routing            n/a while PUBLIC
    lifecycleConfiguration.idleRuntimeSessionTimeout / .maxLifetime   31 of 31 set
    requestHeaderConfiguration.requestHeaderAllowlist                 unset

So "scope-auth" was reported as blocked because the GATEWAY is `authorizerType=NONE`.
That is true of the gateway and false of the runtime: `allowedScopes` is available per
agent today, without touching the gateway.

THE ONE DANGEROUS PROPERTY. `UpdateAgentRuntime` is not a patch - it REQUIRES
`agentRuntimeArtifact` and `roleArn` and replaces the whole definition, producing a new
runtime version. Any settable field omitted from the call is therefore DROPPED, silently,
on a live agent. That makes `build_update_payload` the most safety-critical function here,
and it is why the field set is derived from the botocore model rather than hand-listed -
see `settable_fields()` and the gate that compares it against the live model.

Verified 2026-10-28 before writing any of this: the read-modify-write round trip is
LOSSLESS. Every input `UpdateAgentRuntime` accepts (other than `agentRuntimeId` and
`clientToken`) is returned by `GetAgentRuntime`, so a faithful reconstruction is possible
without access to the original deploy-time definition. If that ever stops being true, the
gate fails and this module must not be used.

A FAILED UPDATE KEEPS SERVING THE OLD VERSION, which means "the call returned" is not
"the control is in force". Verification reads `liveVersion` rather than trusting status.

UNDO IS A SNAPSHOT, NOT A DEFAULT. Every apply returns the exact prior configuration.
Restoring a guessed default would be a second unplanned change to a live agent, and the
fields here include an authorizer whose absence is itself meaningful.
"""

from __future__ import annotations

import copy
from typing import Any, Dict, List, Optional, Set, Tuple

#: Returned by GetAgentRuntime but NOT accepted by UpdateAgentRuntime. Measured against
#: botocore 1.43.118 on 2026-10-28; `settable_fields()` recomputes the real answer from the
#: model at call time, and the gate asserts this constant still matches it, so a service
#: update that adds a settable field fails the gate instead of silently dropping it.
NON_SETTABLE_FIELDS: Set[str] = {
    "agentRuntimeArn",
    "agentRuntimeName",
    "agentRuntimeVersion",
    "createdAt",
    "failureReason",
    "lastUpdatedAt",
    "status",
    "workloadIdentityDetails",
}

#: Supplied per call, never carried over from the previous definition.
CALL_SCOPED_FIELDS: Set[str] = {"agentRuntimeId", "clientToken"}


def settable_fields(service_model) -> Set[str]:
    """Fields UpdateAgentRuntime accepts, minus the per-call ones, from the LIVE model.

    Derived rather than hard-coded: this is the set `build_update_payload` must carry, and
    a hand-maintained copy is exactly how a new field gets dropped from a live agent after
    an SDK bump.
    """
    members = set(service_model.operation_model("UpdateAgentRuntime").input_shape.members)
    return members - CALL_SCOPED_FIELDS


def build_update_payload(
    current: Dict[str, Any],
    overrides: Dict[str, Any],
    agent_runtime_id: str,
    allowed: Set[str],
) -> Dict[str, Any]:
    """Faithful read-modify-write payload for UpdateAgentRuntime.

    `current` is a GetAgentRuntime response. `allowed` is `settable_fields(model)` - passed
    in rather than computed here so this function stays pure and unit-testable with no
    boto3 session.

    Carries EVERY settable field present in `current`, then applies `overrides`. An
    override whose value is None DELETES the field, which is how an authorizer is removed
    on undo - distinct from an override that is simply absent, which leaves it untouched.

    Raises on an unknown override key rather than ignoring it: a mistyped control name
    that silently does nothing would report success while changing no behaviour.
    """
    unknown = set(overrides) - allowed
    if unknown:
        raise ValueError(
            f"not settable on UpdateAgentRuntime: {sorted(unknown)}. Settable: "
            f"{sorted(allowed)}"
        )

    payload: Dict[str, Any] = {"agentRuntimeId": agent_runtime_id}
    for key, value in current.items():
        if key in NON_SETTABLE_FIELDS or key not in allowed:
            continue
        payload[key] = copy.deepcopy(value)

    for key, value in overrides.items():
        if value is None:
            payload.pop(key, None)
        else:
            payload[key] = copy.deepcopy(value)

    # The API requires both regardless of what we are changing. Fail here, naming the
    # field, rather than letting botocore raise a ParamValidationError that reads like a
    # client bug.
    for required in ("agentRuntimeArtifact", "roleArn"):
        if not payload.get(required):
            raise ValueError(
                f"UpdateAgentRuntime requires {required!r} and GetAgentRuntime did not "
                f"supply it. Refusing to call: a partial definition replaces the live one."
            )
    return payload


def quarantine_network(subnets: List[str], security_groups: List[str],
                       require_s3_endpoint: bool = False) -> Dict[str, Any]:
    """`networkConfiguration` that places a runtime in a controlled VPC.

    Both `subnets` and `securityGroups` are REQUIRED by `networkModeConfig` (verified in
    the model), so there is no "VPC mode with defaults" - the caller must supply the
    quarantine topology. That is a feature: a quarantine whose egress is whatever the
    default security group permits is not a quarantine.

    This is the only PER-RUNTIME containment AgentCore offers, which is why it matters:
    the IAM deny reaches every agent sharing an execution role, this reaches exactly one.
    It is also broader in what it stops - the deny covers five Bedrock actions plus
    bedrock-agentcore, while a non-routable subnet cuts S3, DynamoDB and everything else
    the role still permits.
    """
    if not subnets or not security_groups:
        raise ValueError(
            "quarantine requires both subnets and securityGroups; networkModeConfig "
            "declares both as required and a quarantine with a permissive default SG "
            "would isolate nothing"
        )
    cfg: Dict[str, Any] = {
        "networkMode": "VPC",
        "networkModeConfig": {
            "subnets": list(subnets),
            "securityGroups": list(security_groups),
        },
    }
    if require_s3_endpoint:
        cfg["networkModeConfig"]["requireServiceS3Endpoint"] = True
    return cfg


def public_network() -> Dict[str, Any]:
    """The pre-quarantine default. Only correct as an undo when the snapshot says so."""
    return {"networkMode": "PUBLIC"}


def jwt_authorizer(
    discovery_url: str,
    allowed_audience: Optional[List[str]] = None,
    allowed_clients: Optional[List[str]] = None,
    allowed_scopes: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Per-agent inbound identity, and the control the fleet is missing entirely.

    `allowedScopes` is the part worth noting: the fleet-action catalog records `scope-auth`
    as unachievable because the GATEWAY is `authorizerType=NONE`. That reasoning does not
    transfer to the runtime, which carries its own authorizer. Scope enforcement is
    available per agent today.

    At least one of audience/clients should be set. An authorizer that validates the
    signature but pins neither accepts any token the IdP issued for anything, which looks
    like authentication and is closer to a signature check.
    """
    if not discovery_url:
        raise ValueError("customJWTAuthorizer requires a discoveryUrl")
    inner: Dict[str, Any] = {"discoveryUrl": discovery_url}
    if allowed_audience:
        inner["allowedAudience"] = list(allowed_audience)
    if allowed_clients:
        inner["allowedClients"] = list(allowed_clients)
    if allowed_scopes:
        inner["allowedScopes"] = list(allowed_scopes)
    if not allowed_audience and not allowed_clients:
        raise ValueError(
            "refusing to build an authorizer that pins neither allowedAudience nor "
            "allowedClients: it would accept any token the issuer minted for any purpose"
        )
    return {"customJWTAuthorizer": inner}


def lifecycle_caps(idle_timeout_s: Optional[int] = None,
                   max_lifetime_s: Optional[int] = None) -> Dict[str, Any]:
    """Per-agent session duration caps.

    All 31 runtimes already carry a `lifecycleConfiguration`, so this is the one control
    in this module that is set everywhere - which makes its VALUES worth auditing rather
    than its presence. A long idle timeout is a long window in which a compromised session
    stays usable.
    """
    cfg: Dict[str, Any] = {}
    if idle_timeout_s is not None:
        if idle_timeout_s <= 0:
            raise ValueError("idleRuntimeSessionTimeout must be positive")
        cfg["idleRuntimeSessionTimeout"] = int(idle_timeout_s)
    if max_lifetime_s is not None:
        if max_lifetime_s <= 0:
            raise ValueError("maxLifetime must be positive")
        cfg["maxLifetime"] = int(max_lifetime_s)
    if not cfg:
        raise ValueError("lifecycle_caps called with nothing to set")
    return cfg


def header_allowlist(headers: List[str]) -> Dict[str, Any]:
    """Which request headers reach the agent. An allowlist, so omission is denial."""
    if not headers:
        raise ValueError(
            "an empty requestHeaderAllowlist is ambiguous - pass the headers to permit, "
            "or omit the control entirely to leave the current configuration alone"
        )
    return {"requestHeaderAllowlist": list(headers)}


def snapshot_for_undo(current: Dict[str, Any], touching: Set[str]) -> Dict[str, Any]:
    """Capture exactly the fields an apply will change, so undo restores rather than guesses.

    A field ABSENT from `current` is recorded as None, because None means "delete" in
    `build_update_payload`. Without that distinction, undoing the addition of an authorizer
    to an agent that never had one would leave the authorizer in place - the undo would
    report success and change nothing.
    """
    return {field: copy.deepcopy(current.get(field)) for field in sorted(touching)}


def diff_summary(before: Dict[str, Any], after: Dict[str, Any]) -> List[str]:
    """Human-readable field-level diff, for the dry-run output and the audit record."""
    lines: List[str] = []
    for field in sorted(set(before) | set(after)):
        was, now = before.get(field), after.get(field)
        if was == now:
            continue
        if was is None:
            lines.append(f"+ {field}: ADDED")
        elif now is None:
            lines.append(f"- {field}: REMOVED")
        else:
            lines.append(f"~ {field}: CHANGED")
    return lines


def roll_is_live(before_version: Optional[str], get_after: Dict[str, Any]) -> Tuple[bool, str]:
    """Did the new version actually become the one being served?

    A failed `UpdateAgentRuntime` leaves the PREVIOUS version serving, so a call that
    returned 200 and a runtime whose status is READY are both consistent with the control
    not being in force. The version having advanced is the check that distinguishes them.
    """
    status = get_after.get("status") or ""
    version = get_after.get("agentRuntimeVersion")
    if status in ("UPDATING", "CREATING"):
        return False, f"status={status}: roll still in progress"
    if status in ("UPDATE_FAILED", "CREATE_FAILED"):
        return False, (
            f"status={status}: {get_after.get('failureReason') or 'no reason given'}. "
            f"The PREVIOUS version is still serving, so the control is NOT in force."
        )
    if before_version is not None and version == before_version:
        return False, (
            f"status={status} but agentRuntimeVersion is unchanged at {version!r}. "
            f"Nothing rolled; treat the control as NOT applied."
        )
    return True, f"status={status}, version {before_version!r} -> {version!r}"
