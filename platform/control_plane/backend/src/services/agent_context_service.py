"""Per-agent context for the registry expand panel: nine sections, nine triples.

WHY NINE TRIPLES AND NOT ONE. The envelope's `live` describes the REGISTRY-RECORD READ AND
NOTHING ELSE. Each section is computed in its own try/except and carries its own
`live` / `source` / `note`, so Cedar being unreadable leaves `network` fully populated and
Live-badgeable. The frontend badges from the section, never from the envelope - its
`sectionBadge()` deliberately takes no envelope parameter so the mistake is unrepresentable
rather than merely discouraged. This module is the other half of that contract: if it
collapsed the sections into one triple, that design would be defeated from the backend.

THE DISTINCTIONS THIS MODULE EXISTS TO PRESERVE. All four are live defects this product has
shipped before, so none of them is theoretical:

  * MEASURED vs DECLARED. `ava_control_metadata` is a snapshot AVA wrote at reconcile time,
    not a reading. It is a separate section from `control` on purpose: `avaKillSwitch` and a
    live IAM `armed` CAN disagree, and they must never share a visual group. One is an
    assertion with an age; the other is a reading taken now.
  * AGENT vs GATEWAY scope. Cedar attaches to a GATEWAY. There is no per-agent binding, so
    `gateway_cedar` reports `per_agent_attributable: False` with the reason, and the panel
    labels it "Gateway-wide - not specific to this agent". Rendering a gateway fact as a
    property of one agent would be a fabricated attribution.
  * ABSENT vs UNREADABLE vs ZERO. `armed=None` means IAM could not be read and MUST render
    UNKNOWN - rendering it as "not armed" is a false all-clear on the one control an
    operator checks during an incident. Likewise a missing `platformVersion` is
    "not reported", never `V1`.
  * MEASURED ZERO IS REAL. `authorizer_configured=False` across 0 of 31 runtimes is a
    genuine Live-badgeable finding, not a gap. It must survive as False, not become None.
  * UNREADABLE vs NOTHING-TO-READ. A section can be empty because a read did not answer
    (`_unmeasured`, bucket `sections_unmeasured`) or because AWS has no such field set for
    this record type (`_not_applicable`, bucket `sections_not_applicable`). Same empty
    payload, opposite conclusions: the first is unknown and retryable, the second is a
    measured, permanent absence. Both are distinct again from DECLARED, which means AVA
    asserted something. The envelope publishes FOUR buckets for that reason and they
    partition SECTION_IDS exactly; `tests/test_agent_context_service.py` gates the
    partition and the classifier.

EVERY RULE IN THIS DOCSTRING IS GATED, which it was not until 2026-10-29. This module had
zero tests, and an audit ran seven mutations against it - including `armed=False` on an
unreadable IAM read, and three unmasked account ids - and all seven survived a 132-test
run. See `tests/test_agent_context_service.py`; each mutation is named there and was
re-run against its gate to confirm the gate reddens.

NOTHING HERE IS SYNTHESISED. Every value is either read from AWS in this request or omitted.
There is no default, no fallback literal, and no `or 0` - because `or 0` turns "I could not
measure this" into "the measurement is zero", which is the reading that stops an operator
looking.
"""

from __future__ import annotations

import logging
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from botocore.exceptions import ClientError

from core import aws_clients, region_config
from core.security_utils import mask_account_id, mask_arn, mask_aws_error
from core.agent_id import fleet_agent_id
from services import agent_registry_client as reg
from services.agent_registry_control_metadata import (
    CONTROL_STATE_FIELDS,
    agent_id_from_runtime_arn,
    strip_agent_prefix,
)

logger = logging.getLogger(__name__)

#: Section ids, in the order the panel renders them. Kept in lockstep with
#: `components/agents/agentContextDerive.ts::SECTION_ORDER`. This comment claimed "a gate
#: asserts they match" for a while before one existed; it does now, in
#: `tests/test_agent_context_service.py::TestMutation5SectionIdsAreClosed`, which reads the
#: TS module and compares the two orders (and skips loudly in the backend container, whose
#: image carries no frontend tree).
SECTION_IDS: Tuple[str, ...] = (
    "identity",
    "ava_control_metadata",
    "join",
    "runtime",
    "network",
    "control",
    "role_occupancy",
    "gateway_cedar",
    "discovery",
)

#: Sections whose fields are ASSERTIONS AVA wrote, not readings taken now. They carry
#: live=False by design - a declared section with live=True would claim AVA measured its own
#: snapshot - so the envelope must not fold them in with genuine read failures.
DECLARED_SECTIONS: Tuple[str, ...] = ("ava_control_metadata",)

#: THE TWO NOTE PREFIXES THAT CLASSIFY A SECTION, and the only two reasons a section can
#: carry no data. They are constants rather than inline literals because the envelope
#: classifier keys off them, so a reworded degrade must not be able to silently reclassify
#: a section. `_unmeasured()` and `_not_applicable()` are the ONLY producers.
#:
#: The distinction is not cosmetic and the bucket names are not interchangeable:
#:   NOT MEASURED  - a read did not answer. The value is UNKNOWN and might be learnable on
#:                   a retry. Nothing may be inferred about it.
#:   NOT APPLICABLE - there was nothing to read. AWS exposes no equivalent field set for
#:                   this record type, so the absence is MEASURED and permanent. Labelling
#:                   it "not measured" puts a retry-shaped label on a permanent fact;
#:                   labelling it "declared" attributes an AVA assertion to a record AVA
#:                   never asserted anything about.
NOT_MEASURED_PREFIX = "Not measured:"
NOT_APPLICABLE_PREFIX = "Not applicable:"

#: The kill switch's inline policy name, and the honest scope of what it denies.
KILLSWITCH_POLICY_NAME = "AvaAgentKillSwitchDeny"

#: NOT a per-agent reading - a property of AVA's policy DOCUMENT. Surfaced as a section
#: caveat so the panel cannot imply the deny is broader than it is. Measured: the live proof
#: was denied on `Converse`, which IS covered; these four are not.
DENY_SCOPE_CAVEAT = (
    "Denies 5 literal Bedrock actions plus bedrock-agentcore:*. Does NOT cover "
    "InvokeFlow, InvokeInlineAgent, RetrieveAndGenerate or "
    "InvokeModelWithBidirectionalStream, so an agent reached by those paths still answers "
    "while armed."
)

#: Role occupancy is the highest-value field in the panel ("denying this role stops N
#: agents, not 1") and also the most volatile: 11 agents changed execution role in one day
#: and the number moved again mid-probe. A stale occupancy under a Live badge is worse than
#: no occupancy, so the cache ceiling is deliberately short and `measured_at` is returned so
#: the frontend can age it independently.
_OCCUPANCY_TTL_S = 45
_occupancy_cache: Dict[str, Any] = {"at": 0.0, "value": None}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _triple(live: bool, source: str, note: Optional[str] = None) -> Dict[str, Any]:
    out: Dict[str, Any] = {"live": live, "source": source}
    if note:
        out["note"] = note
    return out


def _unmeasured(source: str, err: Exception) -> Dict[str, Any]:
    """A section that could not be read. NEVER returns partial data alongside live=False."""
    code = (
        err.response.get("Error", {}).get("Code", type(err).__name__)
        if isinstance(err, ClientError)
        else type(err).__name__
    )
    return _triple(
        False,
        source,
        f"{NOT_MEASURED_PREFIX} {code}. This is NOT a statement that the underlying value "
        f"is absent or zero - the read did not answer.",
    )


def _not_applicable(source: str, why: str) -> Dict[str, Any]:
    """A section with nothing to read - a MEASURED absence, not a failed read.

    Distinct from `_unmeasured()` because the two support opposite conclusions. An
    unmeasured section says "I do not know"; this one says "there is no such thing to
    know". Same empty payload, different claim, so the envelope buckets them separately.
    Like `_unmeasured()` it returns the triple and NO fields, which is also what the
    frontend's `hasSectionData()` discriminates on.
    """
    return _triple(False, source, f"{NOT_APPLICABLE_PREFIX} {why}")


def _govern_region() -> str:
    return region_config.get_governed_regions()[0]


# ─────────────────────────── sections ───────────────────────────


def _identity(record: Dict[str, Any]) -> Dict[str, Any]:
    """MEASURED - agent-registry-control:GetRegistryRecord.

    `record_arn` is masked: it embeds the 12-digit account id, and this endpoint's sibling
    `/agents/list` published that id unmasked until 2026-10-28.
    """
    out = _triple(True, "agent-registry-control:GetRegistryRecord")
    out.update(
        {
            "record_id": record.get("recordId"),
            "record_arn": mask_arn(record.get("recordArn")),
            "record_name": record.get("name"),
            "display_name": record.get("displayName"),
            "record_type": record.get("recordType"),
            "record_version": record.get("recordVersion"),
            "status": record.get("status"),
            "created_at": _iso(record.get("createdAt")),
            "updated_at": _iso(record.get("updatedAt")),
            "created_by": mask_account_id(record.get("createdBy")),
            # TRI-STATE: absent means AWS did not report it, which is not False.
            "created_by_auto_detection": record.get("createdByAutoDetection"),
            # AWS's verdict on AVA's metadata, not AVA's own.
            "schema_compliance": record.get("customMetadataSchemaComplianceStatus"),
        }
    )
    return out


def _ava_control_metadata(record: Dict[str, Any]) -> Dict[str, Any]:
    """DECLARED - every field. Snapshots AVA wrote, not readings taken now.

    `live=False` even on a fully successful record read, because liveness here would claim
    these are measurements. The panel Demo-badges the whole section for that reason.
    """
    meta = record.get("customMetadata") or {}
    out = _triple(
        False,
        "registry customMetadata (declared by AVA at reconcile time)",
        "Declared, not measured. These are values AVA wrote when it last reconciled this "
        "agent; avaExecutionRoleShared in particular is a snapshot of a number that "
        "changed twice during the probes that measured it. Compare against the live "
        "control section rather than trusting agreement.",
    )
    for key in (
        "avaSchemaVersion",
        "avaExecutionRoleArn",
        "avaExecutionRoleShared",
        "avaKillSwitch",
        "avaLastReconciledAt",
        "avaControlEvidenceUrl",
    ) + tuple(CONTROL_STATE_FIELDS):
        if key in meta:
            value = meta[key]
            out[key] = mask_arn(value) if key.endswith("RoleArn") else value
    return out


def _join(record: Dict[str, Any]) -> Dict[str, Any]:
    """How this record resolves to a fleet agent id.

    `provenance` is AWS-written and caller-immutable, so a provenance join is MEASURED.
    A `descriptors` join is AVA's own convention, so it is DECLARED - AWS neither refreshes
    it when the runtime changes nor removes it when the runtime is deleted.
    """
    prov = record.get("provenance") or []
    runtime_arn = None
    basis = "unresolved"
    for entry in prov:
        if entry.get("sourceType") == "AWS::BedrockAgentCore::Runtime" and entry.get("sourceId"):
            runtime_arn = entry["sourceId"]
            basis = "provenance"
            break
    if runtime_arn is None:
        data = (((record.get("descriptors") or {}).get("custom") or {}).get("dataParsed")) or {}
        if data.get("runtime_arn"):
            runtime_arn = data["runtime_arn"]
            basis = "descriptor"
        elif data.get("agent_id"):
            out = _triple(False, "descriptors.custom.data.agent_id (declared by AVA)")
            out.update({"fleet_agent_id": data["agent_id"], "join_basis": "descriptor"})
            return out

    agent_id = agent_id_from_runtime_arn(runtime_arn) if runtime_arn else None
    if basis == "provenance":
        out = _triple(True, "registry provenance[] (written by AWS auto-detection)")
    elif basis == "descriptor":
        out = _triple(
            False,
            "descriptors.custom.data.runtime_arn (declared by AVA)",
            "AVA's own convention, not an AWS-maintained link: AWS does not refresh it when "
            "the runtime changes and does not remove the record when the runtime is deleted.",
        )
    else:
        out = _triple(
            True,
            "registry provenance[] + descriptors",
            "Measured absence: this record carries no provenance entry and no runtime ARN, "
            "so it cannot be joined to a fleet agent. Actions are unavailable, which is a "
            "measured fact rather than a failed read.",
        )
    out.update(
        {
            "fleet_agent_id": agent_id,
            "join_basis": basis,
            "source_runtime_arn": mask_arn(runtime_arn),
        }
    )
    return out


def _runtime_and_network(
    agent_id: str, region: str
) -> Tuple[Dict, Dict, Optional[str]]:
    """MEASURED - bedrock-agentcore-control:GetAgentRuntime. Two sections, one call.

    THE EXECUTION ROLE COMES BACK FROM THIS CALL, which is why it is returned here rather
    than re-read by the caller. `build_agent_context` used to issue a SECOND
    `GetAgentRuntime` for the same runtime solely to pick up `roleArn`; the response
    round-trips every settable input, so the first read already had it. Beyond the wasted
    call, the two reads could disagree - and the second one silently won for `control` and
    `role_occupancy` while the first one's values were what the runtime section published,
    so a mid-request role change produced a panel whose sections described two different
    states of the agent. `None` means the read did not answer, which is the same condition
    the caller used to test for.
    """
    src = "bedrock-agentcore-control:GetAgentRuntime"
    try:
        cc = aws_clients.client("bedrock-agentcore-control", region)
        d = cc.get_agent_runtime(agentRuntimeId=strip_agent_prefix(agent_id))
    except Exception as e:  # noqa: BLE001 - per-section degrade is the contract
        # mask_aws_error, not str(e): a botocore AccessDenied message quotes the CALLER's
        # full assumed-role ARN and the resource ARN, and a log is not exempt from the
        # no-account-id rule - log sinks are shipped, searched and shared.
        logger.info(
            "agent context: runtime read failed for %s: %s",
            agent_id,
            mask_aws_error(str(e)),
        )
        return _unmeasured(src, e), _unmeasured(src, e), None

    artifact = d.get("agentRuntimeArtifact") or {}
    code = (artifact.get("codeConfiguration") or {}).get("code") or {}
    s3 = code.get("s3") or {}
    rt = _triple(True, src)
    rt.update(
        {
            "status": d.get("status"),
            "version": d.get("agentRuntimeVersion"),
            "created_at": _iso(d.get("createdAt")),
            "last_updated_at": _iso(d.get("lastUpdatedAt")),
            "artifact_kind": "container" if artifact.get("containerConfiguration") else (
                "code" if artifact.get("codeConfiguration") else None
            ),
            # The bucket NAME can embed the account id even when the ARN's account
            # segment is empty, so mask rather than pass through.
            "code_bucket": mask_account_id(s3.get("bucket")),
            "code_prefix": s3.get("prefix"),
            "code_entrypoint": (code.get("entryPoint") or [None])[0]
            if isinstance(code.get("entryPoint"), list)
            else code.get("entryPoint"),
            "workload_identity_arn": mask_arn(
                (d.get("workloadIdentityDetails") or {}).get("workloadIdentityArn")
            ),
            # A PRESENT value is a real failure. Absent is not "healthy" - it is absent.
            #
            # MASKED, NOT TRUNCATED. This is the one field here whose text AWS composes
            # rather than AVA, and AWS composes it out of identifiers: a role that cannot
            # be assumed, an image that cannot be pulled, a bucket that cannot be read -
            # all quoted as full ARNs carrying the account id. Measured against this
            # fixture set, a single `failureReason` carried TWO 12-digit runs (the ARN's
            # account segment and the account id baked into a CDK role NAME).
            # `mask_aws_error` is the right helper rather than `sanitize_error_message`:
            # it keeps the whole message and the AWS error code, which is what an operator
            # diagnoses from, and removes only the identifiers. It preserves None, so an
            # absent failure reason stays absent rather than becoming "".
            "failure_reason": mask_aws_error(d.get("failureReason")),
            # NEVER default to V1. Absent on 16 of 31 means AWS did not report it.
            "platform_version": d.get("platformVersion"),
            "server_protocol": (d.get("protocolConfiguration") or {}).get("serverProtocol"),
        }
    )

    net_cfg = d.get("networkConfiguration") or {}
    nm_cfg = net_cfg.get("networkModeConfig")
    nw = _triple(True, src)
    nw.update(
        {
            "network_mode": net_cfg.get("networkMode"),
            # Absent on every PUBLIC runtime - VPC mode only. Not a gap.
            "network_mode_config": (
                f"subnets={len(nm_cfg.get('subnets') or [])}, "
                f"securityGroups={len(nm_cfg.get('securityGroups') or [])}"
                if nm_cfg
                else None
            ),
            # Measured FALSE is the finding here (0 of 31 configured), so it must survive
            # as False rather than collapsing to None.
            "authorizer_configured": bool(d.get("authorizerConfiguration")),
            "request_header_allowlist": (
                (d.get("requestHeaderConfiguration") or {}).get("requestHeaderAllowlist")
            ),
        }
    )
    return rt, nw, d.get("roleArn")


def _control(role_arn: Optional[str]) -> Dict[str, Any]:
    """MEASURED - iam:ListRolePolicies. `armed` is TRI-STATE; None renders UNKNOWN."""
    src = "iam:ListRolePolicies"
    if not role_arn:
        return _triple(
            False,
            src,
            "Not measured: no execution role resolved for this agent, so there is nothing "
            "to read. Not a statement that the kill switch is off.",
        )
    role_name = role_arn.rsplit("/", 1)[-1]
    try:
        iam = aws_clients.client("iam", "us-east-1")
        names = iam.list_role_policies(RoleName=role_name).get("PolicyNames") or []
    except Exception as e:  # noqa: BLE001
        out = _unmeasured(src, e)
        # armed stays absent, NOT False. A false all-clear here is the worst value in the
        # whole payload.
        out.update(
            {"role_arn": mask_account_id(role_name), "policy_name": KILLSWITCH_POLICY_NAME}
        )
        return out
    out = _triple(True, src)
    out.update(
        {
            "armed": KILLSWITCH_POLICY_NAME in names,
            # Role NAME only, never the ARN - the ARN carries the account id. AND THE NAME
            # IS MASKED TOO: an AWS-generated role name embeds the account id routinely, a
            # CDK bootstrap exec role being `cdk-<qualifier>-cfn-exec-role-<account>-<region>`
            # verbatim. This is the same shape that defeated an ARN-segment-only mask in
            # `mask_arn` (see its docstring). `mask_account_id` is length-preserving and
            # substitutes only the digit run, so every role AVA itself creates
            # (`AvaAgentRuntime-<agent>`) renders exactly as before. Masked at PUBLICATION
            # only - the IAM read above uses the real name.
            "role_arn": mask_account_id(role_name),
            "policy_name": KILLSWITCH_POLICY_NAME,
            "inline_policy_count": len(names),
            "deny_scope_caveat": DENY_SCOPE_CAVEAT,
        }
    )
    return out


def _role_occupancy(role_arn: Optional[str], region: str) -> Dict[str, Any]:
    """MEASURED - a full-fleet walk across BOTH agent types, with its own timestamp.

    Both AgentCore runtimes and classic Bedrock agents share one IAM role namespace, and the
    kill switch writes to the ROLE - so an occupancy computed over runtimes alone would
    under-report the blast radius. `fleet_agents_read` vs `fleet_agents_total` is returned
    because a partial walk must not be presented as a complete one.
    """
    src = "bedrock-agentcore-control:ListAgentRuntimes + bedrock-agent:ListAgents"
    if not role_arn:
        return _triple(
            False, src,
            "Not measured: no execution role resolved, so blast radius is unknown. "
            "Unknown is not 1.",
        )
    try:
        fleet = _fleet_roles(region)
    except Exception as e:  # noqa: BLE001
        return _unmeasured(src, e)

    occupants = [a for a in fleet["agents"] if a["role"] == role_arn]
    # Matched on the FULL ARN above, published as a masked NAME - see `_control` for why
    # the name needs masking as well as the ARN.
    role_name = mask_account_id(role_arn.rsplit("/", 1)[-1])
    out = _triple(True, src)
    out.update(
        {
            "role_name": role_name,
            "agents_on_this_role": len(occupants),
            "agent_ids": sorted(a["id"] for a in occupants),
            # A dedicated role means a deny reaches exactly this agent.
            "dedicated": len(occupants) == 1,
            "measured_at": fleet["measured_at"],
            "fleet_agents_read": fleet["read"],
            "fleet_agents_total": fleet["total"],
        }
    )
    if fleet["read"] < fleet["total"]:
        out["note"] = (
            f"Partial walk: {fleet['read']} of {fleet['total']} agents readable, so this "
            f"occupancy is a FLOOR, not a count. The true blast radius may be higher."
        )
    return out


def _fleet_roles(region: str) -> Dict[str, Any]:
    """Role-occupancy walk, cached for 45s. See _OCCUPANCY_TTL_S for why it is short."""
    now = time.time()
    cached = _occupancy_cache.get("value")
    if cached and (now - _occupancy_cache["at"]) < _OCCUPANCY_TTL_S:
        return cached

    agents: List[Dict[str, Any]] = []
    total = 0
    cc = aws_clients.client("bedrock-agentcore-control", region)
    token = None
    while True:
        kw = {"maxResults": 100}
        if token:
            kw["nextToken"] = token
        resp = cc.list_agent_runtimes(**kw)
        for a in resp.get("agentRuntimes") or []:
            total += 1
            try:
                d = cc.get_agent_runtime(agentRuntimeId=a["agentRuntimeId"])
            except ClientError:
                continue  # counted in total, absent from read - the denominator gap
            agents.append(
                {"id": fleet_agent_id("agentcore-runtime", a["agentRuntimeId"]), "role": d.get("roleArn")}
            )
        token = resp.get("nextToken")
        if not token:
            break

    ba = aws_clients.client("bedrock-agent", region)
    token = None
    while True:
        kw = {"maxResults": 100}
        if token:
            kw["nextToken"] = token
        resp = ba.list_agents(**kw)
        for s in resp.get("agentSummaries") or []:
            total += 1
            try:
                d = ba.get_agent(agentId=s["agentId"])["agent"]
            except ClientError:
                continue
            agents.append(
                {"id": fleet_agent_id("bedrock-agent", s["agentId"]), "role": d.get("agentResourceRoleArn")}
            )
        token = resp.get("nextToken")
        if not token:
            break

    value = {
        "agents": agents,
        "read": len(agents),
        "total": total,
        "measured_at": _now_iso(),
    }
    _occupancy_cache.update({"at": now, "value": value})
    return value


def _gateway_cedar(region: str, fleet_total: Optional[int]) -> Dict[str, Any]:
    """SCOPED: gateway-wide, NOT this agent.

    `policyEngineConfiguration` MUST come from GetGateway. ListGateways items do not carry
    the key at all, so a truthiness test on a list item would publish a fabricated
    "no Cedar attached" under live=True.
    """
    src = "bedrock-agentcore-control:GetGateway + ListPolicies"
    try:
        cc = aws_clients.client("bedrock-agentcore-control", region)
        gateways = cc.list_gateways().get("items") or []
        if not gateways:
            out = _triple(True, src, "Measured: no gateway exists in this region.")
            out.update({"per_agent_attributable": False, "per_agent_reason": "no gateway"})
            return out
        gw = cc.get_gateway(gatewayIdentifier=gateways[0]["gatewayId"])
        pec = gw.get("policyEngineConfiguration") or {}
        engine_arn = pec.get("arn") or ""
        engine_id = engine_arn.rsplit("/", 1)[-1] if engine_arn else None

        policies: List[Dict[str, Any]] = []
        engine_status = None
        if engine_id:
            for e in cc.list_policy_engines().get("policyEngines") or []:
                if e.get("policyEngineId") == engine_id:
                    engine_status = e.get("status")
            policies = cc.list_policies(policyEngineId=engine_id).get("policies") or []

        out = _triple(
            True,
            src,
            "Gateway-wide, not specific to this agent. Cedar attaches to a GATEWAY and "
            "evaluates over principal/action/resource; this gateway's authorizerType is "
            f"{gw.get('authorizerType')!r}, so no caller principal is populated and no "
            "policy can be attributed to one agent.",
        )
        out.update(
            {
                "engine_id": engine_id,
                "engine_status": engine_status,
                "mode": pec.get("mode"),
                "gateway_id": gw.get("gatewayId"),
                "policy_count": len(policies),
                "enforcing_policy_count": sum(
                    1 for p in policies if (p.get("enforcementMode") or "") == "ACTIVE"
                ),
                # True because it came from GetGateway, which does carry the key.
                "attachment_measured": True,
                "policy_names": [p.get("name") for p in policies if p.get("name")],
                "cedar_statements": _cedar_statements(cc, engine_id, policies),
                "per_agent_attributable": False,
                "per_agent_reason": (
                    "Cedar policies bind to the gateway, not to an agent. ResourceType has "
                    "one member (GATEWAY), the gateway's authorizerType is NONE so no "
                    "principal is populated, and CloudWatch publishes no agent dimension on "
                    "any decision series. AVA never calls IsAuthorized - it observes only."
                ),
                "fleet_agents_total": fleet_total,
                "authorizer_type": gw.get("authorizerType"),
            }
        )
        return out
    except Exception as e:  # noqa: BLE001
        return _unmeasured(src, e)


def _cedar_statements(cc, engine_id: Optional[str], policies: List[Dict]) -> Optional[List[str]]:
    """The Cedar text, VERBATIM.

    This is the honest alternative to a fabricated per-agent panel, and it makes its own
    argument: `principal` is visibly unconstrained in the live statements, which is exactly
    why no policy can be attributed to one agent. Nothing in AVA returned this before.
    """
    if not engine_id:
        return None
    out: List[str] = []
    for p in policies:
        pid = p.get("policyId")
        if not pid:
            continue
        try:
            d = cc.get_policy(policyEngineId=engine_id, policyId=pid)
            stmt = ((d.get("definition") or {}).get("cedar") or {}).get("statement")
            if stmt:
                # "VERBATIM" AND "NO ACCOUNT IDS" GENUINELY CONFLICT HERE, and masking the
                # id is the only way to honour both. A live statement scopes its resource as
                # AgentCore::Gateway::"<full gateway ARN>", so passing it through published
                # the real 12-digit account id - measured in the first live response from
                # this endpoint, one match, in cedar_statements[0].
                #
                # mask_account_id substitutes only the digit run, so the Cedar STRUCTURE
                # survives intact - and the structure is where the entire argument lives:
                # `principal` is visibly unconstrained, which is precisely why no policy can
                # be attributed to one agent. The account id contributes nothing to that
                # reading. Masking the whole ARN would be wrong in the other direction: it
                # would hide which resource the policy scopes to.
                out.append(mask_account_id(stmt) or stmt)
        except ClientError:
            continue
    return out or None


def _discovery(record: Dict[str, Any], region: str) -> Dict[str, Any]:
    """MEASURED from the CONTROL plane, deliberately not from a discovery call.

    `discoverable: False` here is a control-plane fact - the record is DRAFT and the
    discovery plane returns only APPROVED records - so it is Live-badgeable. A "0 results"
    empty state from an actual discovery call would be a lie under a Live badge.
    """
    src = "agent-registry-control:GetRegistryRecord + GetRegistry"
    status = record.get("status")
    try:
        client = reg.control_client()
        rid = (record.get("registryArn") or "").rsplit("/", 1)[-1]
        rules = None
        if rid:
            cfg = client.get_registry(registryId=rid).get("approvalConfiguration") or {}
            rules = len(cfg.get("autoApprovalRules") or [])
    except Exception as e:  # noqa: BLE001
        out = _unmeasured(src, e)
        out.update({"status": status})
        return out
    out = _triple(True, src)
    out.update(
        {
            "status": status,
            "discoverable": status == "APPROVED",
            "reason": (
                None
                if status == "APPROVED"
                else f"Record status is {status}; the discovery plane returns only APPROVED "
                     f"records."
            ),
            # [] today, which is WHY every record is DRAFT.
            "auto_approval_rules": rules,
        }
    )
    return out


def _iso(value: Any) -> Optional[str]:
    if value is None:
        return None
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


# ─────────────────────────── envelope ───────────────────────────


def build_agent_context(record_id: str) -> Dict[str, Any]:
    """Assemble the nine sections for one registry record.

    LAZY BY DESIGN: called when an operator expands ONE agent, never for a list. The
    role-occupancy walk alone is ~40 AWS calls, which is affordable per expand and is not
    affordable per row.
    """
    envelope: Dict[str, Any] = {
        "record_id": record_id,
        "read_at": _now_iso(),
        "live": False,
        "source": "agent-registry-control:GetRegistryRecord",
    }

    try:
        record = reg.get_record(record_id)
    except Exception as e:  # noqa: BLE001
        envelope["note"] = (
            f"Not measured: the registry record could not be read "
            f"({type(e).__name__}). Every section is therefore absent; this is not a "
            f"statement about the agent."
        )
        # All four bucket keys are set on this path too. The shape of the envelope must not
        # depend on whether the read succeeded: a client doing `sections_declared.length`
        # would otherwise meet `undefined` exactly when something had already gone wrong.
        # Every section is UNMEASURED here and none is NOT APPLICABLE - without the record
        # we cannot even tell whether this agent HAS a runtime, so "nothing to read" is
        # not a claim this path is entitled to make.
        envelope["sections_measured"] = []
        envelope["sections_declared"] = []
        envelope["sections_unmeasured"] = list(SECTION_IDS)
        envelope["sections_not_applicable"] = []
        return envelope

    envelope["live"] = True
    region = _govern_region()
    sections: Dict[str, Any] = {}

    sections["identity"] = _identity(record)
    sections["ava_control_metadata"] = _ava_control_metadata(record)
    join = _join(record)
    sections["join"] = join

    agent_id = join.get("fleet_agent_id")
    envelope["fleet_agent_id"] = agent_id
    envelope["platform"] = (
        "agentcore-runtime"
        if (agent_id or "").startswith("agentcore-")
        else ("bedrock-agent" if (agent_id or "").startswith("bedrock-") else None)
    )

    role_arn = None
    if agent_id and (agent_id or "").startswith("agentcore-"):
        # ONE GetAgentRuntime, which already carries roleArn. See `_runtime_and_network`.
        rt, nw, role_arn = _runtime_and_network(agent_id, region)
        sections["runtime"] = rt
        sections["network"] = nw
    else:
        why = (
            "this record does not resolve to an AgentCore runtime, so there is no runtime "
            "to read. AWS exposes no equivalent field set for this record type."
        )
        sections["runtime"] = _not_applicable("n/a", why)
        sections["network"] = _not_applicable("n/a", why)

    sections["control"] = _control(role_arn)
    sections["role_occupancy"] = _role_occupancy(role_arn, region)
    fleet_total = (sections["role_occupancy"] or {}).get("fleet_agents_total")
    sections["gateway_cedar"] = _gateway_cedar(region, fleet_total)
    sections["discovery"] = _discovery(record, region)

    # DECLARED IS NOT UNMEASURED, and the first live response got this wrong: it reported
    # `ava_control_metadata` and `join` as unmeasured when both had been read successfully.
    # They carry live=False because they are ASSERTIONS rather than readings - a declared
    # section with live=True would claim AVA measured its own snapshot. Folding them in with
    # genuine read failures is the same conflation this whole module exists to prevent, and
    # it would have told an operator that two sections failed when nothing failed.
    #
    # A section is UNMEASURED only when it has no data because a read did not answer, which
    # is exactly the case where `_unmeasured()` set a note and no fields.
    # `join` cannot be classified by a static set: it is MEASURED on a provenance basis
    # (AWS wrote it, caller-immutable) and DECLARED on a descriptor basis (AVA wrote it).
    # So the discriminator is the note, not the section name - `_unmeasured()` and
    # `_not_applicable()` are the ONLY things in this module that write a note beginning
    # with one of the two classifying prefixes, which makes each the single source of truth
    # for its own claim. Classifying by section name would have to be kept in sync with
    # every conditional branch and would silently drift.
    #
    # THE FOURTH BUCKET IS NOT A CONVENIENCE. Before it existed, the runtime and network
    # sections of a record that does not resolve to an AgentCore runtime fell through to
    # DECLARED, because the classifier was "not measured and not a read failure, therefore
    # an AVA assertion". AVA asserts nothing about a classic Bedrock agent's runtime
    # configuration - there is no such field set in AWS to assert about - so that was a
    # fabricated provenance, and it is the same conflation the rest of this module exists
    # to prevent. Folding them into UNMEASURED instead would be worse: its own envelope
    # sentence promises "a read did not answer", and no read was attempted.
    #
    # The vocabulary is not new. `agentContextDerive.ts` already carries four FIELD-level
    # absence states, the fourth of which (`not-expressible`) is precisely "a field AWS has
    # no concept of ... not a missing reading". This is that state, one level up.
    def _note_of(key: str) -> str:
        return str(((sections.get(key) or {}).get("note") or ""))

    measured = [k for k in SECTION_IDS if (sections.get(k) or {}).get("live")]
    unmeasured = [k for k in SECTION_IDS if _note_of(k).startswith(NOT_MEASURED_PREFIX)]
    not_applicable = [
        k for k in SECTION_IDS if _note_of(k).startswith(NOT_APPLICABLE_PREFIX)
    ]
    classified = set(measured) | set(unmeasured) | set(not_applicable)
    declared = [k for k in SECTION_IDS if k not in classified]
    envelope["sections_measured"] = measured
    envelope["sections_declared"] = declared
    envelope["sections_unmeasured"] = unmeasured
    envelope["sections_not_applicable"] = not_applicable
    # The envelope note enumerates the degraded sections BY NAME so a partial read is
    # visible without opening each one, and keeps the two kinds of empty section in
    # separate sentences because they support opposite conclusions. It describes the record
    # read only - a section's liveness is the section's own business.
    parts: List[str] = []
    if unmeasured:
        parts.append(
            "Section(s) NOT MEASURED (a read did not answer; this is not a statement that "
            "the values are absent or zero): " + ", ".join(unmeasured) + "."
        )
    if not_applicable:
        parts.append(
            "Section(s) NOT APPLICABLE (nothing to read - AWS exposes no equivalent field "
            "set for this record type, so the absence is measured and permanent rather "
            "than a failed read): " + ", ".join(not_applicable) + "."
        )
    if parts:
        envelope["note"] = (
            "Registry record read successfully. "
            + " ".join(parts)
            + " Each section carries its own live/source/note; do not badge a section from "
              "this envelope."
        )
    envelope.update(sections)
    return envelope
