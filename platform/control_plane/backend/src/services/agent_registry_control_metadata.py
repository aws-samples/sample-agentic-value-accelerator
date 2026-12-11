"""The governance payload AVA stores on an AWS Agent Registry record.

Why this exists: until now the fleet-control catalog and the Agent Registry were separate
universes. Fleet controls key an agent as ``agentcore-{agentRuntimeId}``
(`govern_agent_killswitch_service.py:555`); registry records key on ``recordId``. Nothing
translated between them, so no registry record could say which controls applied to the
agent it described. AWS supplies both halves of the fix and AVA was using neither:

  * ``provenance[]`` with ``relation=DETECTED_FROM`` and
    ``sourceType=AWS::BedrockAgentCore::Runtime`` carries a ``sourceId``, which the API
    requires to be the runtime's full ARN (NOT the bare id - see `runtime_provenance`,
    where assuming otherwise cost a rejected write). `agent_id_from_runtime_arn` converts
    it to the `agentcore-<id>` form fleet controls use, so the join is ARN-to-id.
    ``provenanceSummaryList`` comes back on the cheap ``ListRegistryRecords`` call, so a
    fleet-wide governance read is one list rather than N gets.
  * ``customMetadata``, validated against a schema declared once on the registry, which
    AWS then reports per record as ``customMetadataSchemaComplianceStatus``.

That second point is why this module emits a SCHEMA: AVA does not get to grade its own
governance metadata. A record either conforms to the declared schema as judged by AWS, or
it comes back NON_COMPLIANT.

WHAT THE API ACTUALLY ALLOWS - and it is far less than JSON Schema
-----------------------------------------------------------------
Learned by having CreateRegistry reject a first attempt with
``ValidationException: Schema for record type 'AGENT': Schema does not conform to the
allowed structure: must be valid to one and only one schema, but 0 are valid`` - a
meta-schema `oneOf` failure that names nothing. The rules are in
https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/registry-custom-metadata-schema.html
under "Schema rules and limits":

  * A field is exactly one of: Text ``{"type":"string"}``, Enum
    ``{"type":"string","enum":[...]}``, URL ``{"type":"string","format":"uri"}``, or
    Boolean ``{"type":"boolean"}``.
  * Fields CANNOT be nested and CANNOT use any other keyword - no ``description``, no
    ``additionalProperties``, no ``minimum``, no ``pattern``, no ``default``, no
    ``$schema``, no ``title``. No arrays. No integers.
  * Enum: 1-25 values, each <= 64 chars. Field names start with a letter, then letters,
    digits, ``_`` or ``-``, <= 64 chars, and cannot differ only by capitalisation.

So the original design here - a ``controls`` array of per-action objects carrying
``appliedAt``/``appliedBy``/``note``, plus an integer ``coTenantCount`` - is not
expressible. It was rewritten rather than shrunk: a flat enum per control is actually the
better fit, because the registry's job is the agent's CURRENT governance posture, not an
event log. The per-action history stays where it already lives, in the fleet-action
response and the audit trail; duplicating it here would create a second copy that drifts.

THE SCHEMA IS EFFECTIVELY IMMUTABLE, so this is deliberately small
-----------------------------------------------------------------
Per the same page, you MAY add fields and add enum values. You may NOT rename a field,
remove a field, change a field's type, remove an allowed value, make a required field
optional, or remove the schema at all ("Once a registry has a schema, it keeps one").
Every field below is therefore permanent. Two consequences shaped the design:

  * NOTHING is marked ``required``. A required field cannot later be made optional, and
    an agent record written before its controls were assessed would be permanently
    NON_COMPLIANT for a reason that is about AVA's rollout rather than the agent. Absence
    means NOT ASSESSED - which is the honest reading and the one this codebase already
    uses everywhere ("an unmeasured value is not zero").
  * Achievability is NOT stored per record. Whether AWS offers a mechanism for an action
    is a property of the AWS API surface, not of this agent, and it already lives in the
    fleet-action catalog. Writing it onto all 38 records would be 38 copies of one fact.

Only the controls AVA can actually act on get a field. `logonly`, `restart`,
`block-account`, `scope-auth`, `agent-federation` and `cross-account` are omitted on
purpose; adding a field later is permitted, so omission costs nothing and declaring a
permanent field for a control that returns UNAVAILABLE buys nothing.
"""

from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

from models.govern_fleet_actions import ActionOutcome

#: Written into `avaSchemaVersion` so a reader can tell which field set a record was
#: written under. Bumped only when fields are ADDED (the only change the API permits).
CONTROL_STATE_SCHEMA_VERSION = "1"

#: The API field accepts up to 16384 chars (botocore 1.43.118 shape metadata); the
#: CloudFormation resource documents 1-10240 for the same property. Where two AWS surfaces
#: disagree, assume the smaller is real - a schema that creates via the SDK but cannot be
#: expressed in CFN is a schema the next deployment path cannot reproduce.
MAX_SCHEMA_CHARS = 10240

#: Explicit "assessed, and there is nothing to report" - distinct from the field being
#: absent, which means never assessed. Both readings exist and conflating them is how an
#: unmeasured control acquires a clean verdict.
NOT_ASSESSED = "not_assessed"

#: "AVA proved this control works against THIS agent, and it is not currently applied."
#:
#: Added because the live proof run exposed a gap the first schema could not express. After
#: an arm -> disarm cycle, none of the ActionOutcome values is honest: `applied` claims the
#: agent is contained when the deny has been removed, `no_change` says the end state holds
#: by other means, `failed` is false, and omitting the field denies that anyone measured.
#: What a governance reader actually wants to know is "is this control demonstrated to work
#: here" - which is a different axis from "is it on right now", and the single most useful
#: thing the registry can carry about a control.
#:
#: Adding an enum value is one of the few schema changes the API permits (you may add
#: fields and add allowed values; you may never rename, remove, retype or un-require).
#: Writing this value requires UpdateRegistry to have been run with the new schema first,
#: or the record is NON_COMPLIANT.
VERIFIED_AVAILABLE = "verified_available"

PROVENANCE_SOURCE_TYPE_RUNTIME = "AWS::BedrockAgentCore::Runtime"
PROVENANCE_RELATION = "DETECTED_FROM"

#: Enum domain for every control-state field: ActionOutcome verbatim, plus NOT_ASSESSED.
#: Derived from the enum rather than restated, so a new outcome cannot appear in the code
#: and be silently unrepresentable in the registry. ActionOutcome already keeps 'planned'
#: and 'applied' apart precisely so a dry run cannot be read as an enforcement, and
#: already has 'no_change' for "the end state holds but this call did not produce it" -
#: a fresh vocabulary here would lose both distinctions.
def control_state_values() -> List[str]:
    return [NOT_ASSESSED, VERIFIED_AVAILABLE] + [m.value for m in ActionOutcome]


#: field name -> the control it reports. Only the actions AVA can perform; see module
#: docstring for why the other six are absent.
CONTROL_STATE_FIELDS: Dict[str, str] = {
    "avaKillSwitch": "kill",
    "avaRestrictRole": "restrict-role",
    "avaGuardrail": "pattern-match",
    "avaRequireFields": "require-fields",
}


def agent_schema() -> Dict[str, Any]:
    """The `recordTypeSchemaOverrides` schema for AGENT records.

    Flat by necessity and small by choice. No `required` list - see module docstring.
    """
    props: Dict[str, Any] = {
        name: {"type": "string", "enum": control_state_values()}
        for name in CONTROL_STATE_FIELDS
    }
    props["avaSchemaVersion"] = {"type": "string"}
    # The ROLE is the unit of enforcement, not the agent: an IAM Deny written for one
    # named agent reaches every agent sharing its execution role. Recording the role here
    # is what lets a reader see that two records share a blast radius.
    props["avaExecutionRoleArn"] = {"type": "string"}
    # Boolean rather than the co-tenant COUNT, because integers are not an allowed field
    # type. True means "measured, and other agents share this role". Absent means
    # unmeasured - which is emphatically not False.
    props["avaExecutionRoleShared"] = {"type": "boolean"}
    # Text, not a date-time: `format` is restricted to `uri`, so there is no validated
    # date type available. ISO-8601 UTC by convention, unenforced by AWS.
    props["avaLastReconciledAt"] = {"type": "string"}
    # URL type exists, so the evidence pointer gets real validation.
    props["avaControlEvidenceUrl"] = {"type": "string", "format": "uri"}
    return {"type": "object", "properties": props}


def agent_schema_json() -> str:
    return json.dumps(agent_schema(), separators=(",", ":"), sort_keys=True)


def assert_schema_fits() -> None:
    size = len(agent_schema_json())
    if size > MAX_SCHEMA_CHARS:
        raise ValueError(
            f"AGENT customMetadata schema is {size} chars, over the {MAX_SCHEMA_CHARS} "
            f"cap. Fields cannot be removed once declared, so shedding one is not an "
            f"option later - shorten names now or reconsider what belongs here."
        )


def strip_agent_prefix(agent_id: str) -> str:
    """`agentcore-ABC123` -> `ABC123`; `bedrock-XYZ` -> `XYZ`; anything else unchanged.

    Mirrors the parsing in `govern_agent_killswitch_service.py` rather than importing it:
    that module builds AWS clients at import time, and this one stays dependency-free so
    the schema can be gate-tested with no credentials.
    """
    raw = (agent_id or "").strip()
    for prefix in ("agentcore-", "bedrock-"):
        if raw.startswith(prefix):
            return raw[len(prefix):]
    return raw


def runtime_provenance(runtime_arn: str) -> List[Dict[str, str]]:
    """The `provenance` entry that joins a record to its AgentCore runtime.

    `sourceId` must be the runtime's full ARN. This originally passed the BARE runtime id,
    on the assumption that `sourceId` held the same identifier the kill switch keys on;
    CreateRegistryRecord rejected it:

        ValidationException: Value at 'provenance.1.member.sourceId' failed to satisfy
        constraint: Member must satisfy regular expression pattern:
        arn:aws(-[^:]+)?:[a-zA-Z0-9-]+:[a-z0-9-]*:[0-9]{12}:.+

    So the join is ARN-to-id, not id-to-id, and `agent_id_from_runtime_arn` is the other
    half. The ARN is the better key anyway: it is region- and account-qualified, so two
    runtimes with the same id in different accounts cannot collide, and it is what AWS's
    own auto-detection would populate.
    """
    arn = (runtime_arn or "").strip()
    if not arn.startswith("arn:"):
        return []
    return [{
        "relation": PROVENANCE_RELATION,
        "sourceId": arn,
        "sourceType": PROVENANCE_SOURCE_TYPE_RUNTIME,
    }]


def agent_id_from_runtime_arn(runtime_arn: str) -> str:
    """`arn:...:runtime/foo-ABC` -> `agentcore-foo-ABC`, the id fleet controls use.

    The reverse of the provenance write, and the reason a registry record can be joined
    back to a fleet-control surface. Returns "" for anything that is not a runtime ARN
    rather than guessing, because a wrong agent id passed to the kill switch is a write
    against the wrong role.
    """
    arn = (runtime_arn or "").strip()
    if not arn.startswith("arn:") or "/" not in arn:
        return ""
    tail = arn.rsplit("/", 1)[-1]
    return f"agentcore-{tail}" if tail else ""


def record_name_for_agent(agent_name: str, agent_id: str) -> str:
    """Deterministic registry record name for a fleet agent.

    THE JOIN LIVES HERE, and it lives here because `provenance` - the AWS-maintained link
    - cannot be written by a caller. A manually registered record therefore has no
    service-owned pointer to its resource, so the name has to be reproducible from the
    agent id by every caller that needs to find the record again.

    It is a weaker join than provenance and should be read as one: AWS does not refresh it
    when the runtime changes and does not remove the record when the runtime is deleted.
    `descriptors.custom.data.runtime_arn` carries the full ARN for anything that needs to
    verify rather than merely locate.

    Note `ListRegistryRecords` returns `name` but NOT `descriptors`, so matching on this
    name costs one list call while matching on the ARN costs a list plus N gets. That
    asymmetry is why the name is the lookup key and the ARN is the confirmation.
    """
    import re

    bare = strip_agent_prefix(agent_id)
    safe_bare = re.sub(r"[^a-zA-Z0-9]+", "-", bare).strip("-").lower()
    safe_name = re.sub(r"[^a-zA-Z0-9]+", "-", (agent_name or "agent")).strip("-").lower()
    # An AgentCore runtime id is already `<agentName>-<suffix>`; prefixing the name again
    # yields `foo-bar-foo-bar-ABC`. A classic Bedrock agentId is opaque, so there the name
    # is the only human-readable part and does need prepending.
    if safe_name and safe_bare.startswith(safe_name):
        return safe_bare[:120]
    return f"{safe_name}-{safe_bare}"[:120]


def build_control_state(
    states: Optional[Dict[str, str]] = None,
    execution_role_arn: Optional[str] = None,
    execution_role_shared: Optional[bool] = None,
    last_reconciled_at: Optional[str] = None,
    control_evidence_url: Optional[str] = None,
) -> Dict[str, Any]:
    """Assemble a `customMetadata` payload.

    `states` maps a CONTROL_STATE_FIELDS key to a value from `control_state_values()`.
    Unknown keys and unknown values raise rather than being dropped: a silently discarded
    governance field is worse than a failed write, because the record then reads as
    assessed-and-clean.

    `execution_role_shared=None` is omitted, not written as False. "I could not measure
    the blast radius" and "the blast radius is one agent" are different claims and only
    one of them is safe to act on.
    """
    payload: Dict[str, Any] = {"avaSchemaVersion": CONTROL_STATE_SCHEMA_VERSION}
    allowed = set(control_state_values())
    for field, value in (states or {}).items():
        if field not in CONTROL_STATE_FIELDS:
            raise ValueError(
                f"{field!r} is not a declared control-state field. Declared: "
                f"{sorted(CONTROL_STATE_FIELDS)}. Adding a field to the registry schema "
                f"is permitted but must be done in agent_schema() and applied with "
                f"UpdateRegistry first, or the record will be NON_COMPLIANT."
            )
        if value not in allowed:
            raise ValueError(
                f"{value!r} is not a valid control state for {field!r}. Allowed: "
                f"{sorted(allowed)}."
            )
        payload[field] = value
    if execution_role_arn:
        payload["avaExecutionRoleArn"] = execution_role_arn
    if execution_role_shared is not None:
        payload["avaExecutionRoleShared"] = bool(execution_role_shared)
    if last_reconciled_at:
        payload["avaLastReconciledAt"] = last_reconciled_at
    if control_evidence_url:
        payload["avaControlEvidenceUrl"] = control_evidence_url
    return payload


def outcome_to_state(outcome: Optional[ActionOutcome]) -> str:
    """Map a fleet-action outcome onto the registry vocabulary.

    `None` becomes NOT_ASSESSED rather than a cheerful default. There is deliberately no
    branch that turns a missing outcome into 'applied'.
    """
    return outcome.value if outcome is not None else NOT_ASSESSED
