"""Gates for the AWS Agent Registry control-state schema.

The headline gate is `test_schema_uses_only_api_allowed_constructs`. It exists because the
first version of this schema was REJECTED by CreateRegistry with a meta-schema `oneOf`
failure that named nothing:

    ValidationException: Schema for record type 'AGENT': Schema does not conform to the
    allowed structure: must be valid to one and only one schema, but 0 are valid

Nothing in the repo could have caught that before an AWS call. The service permits only
four field shapes - Text, Enum, URL, Boolean - with no nesting and no other keywords
(https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/registry-custom-metadata-schema.html,
"Schema rules and limits"). That gate encodes those rules so the next addition fails here,
in milliseconds, rather than against a live registry.

The second reason these gates matter more than usual: the schema is effectively
APPEND-ONLY. You may add a field and add an enum value; you may never rename, remove,
retype or un-require one, and a registry can never drop its schema. A mistake shipped here
is permanent for that registry.
"""

from __future__ import annotations

import json

import pytest

from models.govern_fleet_actions import ActionOutcome
from services.agent_registry_control_metadata import (
    CONTROL_STATE_FIELDS,
    MAX_SCHEMA_CHARS,
    NOT_ASSESSED,
    VERIFIED_AVAILABLE,
    agent_id_from_runtime_arn,
    agent_schema,
    agent_schema_json,
    assert_schema_fits,
    build_control_state,
    control_state_values,
    record_name_for_agent,
    runtime_provenance,
    strip_agent_prefix,
)

#: The only four field shapes AWS Agent Registry accepts in a declared schema.
_ALLOWED_FIELD_SHAPES = (
    {"type": "string"},                      # Text
    {"type": "boolean"},                     # Boolean
    {"type": "string", "format": "uri"},     # URL
    # Enum is {"type": "string", "enum": [...]} - checked structurally below because the
    # value list varies.
)
_ALLOWED_KEYS = {"type", "enum", "format"}


def test_schema_uses_only_api_allowed_constructs():
    """Every property must be Text, Enum, URL or Boolean - flat, with no other keywords.

    This is the gate that would have caught the rejected first schema, which used nested
    objects, an array, an integer, `description`, `additionalProperties` and `$schema`.
    """
    schema = agent_schema()
    assert schema["type"] == "object"
    # No stray top-level keywords: the service accepts `type`, `properties` and `required`.
    assert set(schema) <= {"type", "properties", "required"}, (
        f"top-level keys {sorted(set(schema) - {'type', 'properties', 'required'})} are not "
        f"accepted by the API"
    )

    for name, prop in schema["properties"].items():
        stray = set(prop) - _ALLOWED_KEYS
        assert not stray, f"{name}: keyword(s) {sorted(stray)} are not allowed by the API"
        assert prop.get("type") in ("string", "boolean"), (
            f"{name}: type {prop.get('type')!r} is not allowed - only string and boolean "
            f"exist (no integer, no array, no object)"
        )
        if "enum" in prop:
            assert prop["type"] == "string", f"{name}: enum requires type string"
            assert 1 <= len(prop["enum"]) <= 25, (
                f"{name}: {len(prop['enum'])} enum values, API allows 1-25"
            )
            for v in prop["enum"]:
                assert isinstance(v, str) and len(v) <= 64, (
                    f"{name}: enum value {v!r} must be a string of <= 64 chars"
                )
        if "format" in prop:
            assert prop["format"] == "uri", (
                f"{name}: format {prop['format']!r} is not allowed - only 'uri' exists "
                f"(so there is no validated date type)"
            )
        # Flatness: a nested schema would show up as these keys.
        assert "properties" not in prop and "items" not in prop, f"{name}: must be flat"


def test_field_names_match_the_api_pattern():
    """Start with a letter; letters, digits, _ or -; <= 64 chars; no case-only clashes."""
    import re

    names = list(agent_schema()["properties"])
    for n in names:
        assert re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,63}", n), f"{n!r} is not a legal name"
    lowered = [n.lower() for n in names]
    assert len(set(lowered)) == len(lowered), "two fields differ only by capitalisation"


def test_control_state_enum_is_derived_from_action_outcome():
    """The registry vocabulary must not drift from the code's.

    Mutation-checked: adding a member to ActionOutcome without regenerating, or adding a
    registry-only value without listing it here, fails this test.
    """
    values = control_state_values()
    outcome_values = [m.value for m in ActionOutcome]
    for v in outcome_values:
        assert v in values, f"ActionOutcome.{v} is unrepresentable in the registry"
    registry_only = set(values) - set(outcome_values)
    assert registry_only == {NOT_ASSESSED, VERIFIED_AVAILABLE}, (
        f"unexpected registry-only state(s): {sorted(registry_only)}. Add it to this "
        f"assertion deliberately - every value is permanent once a registry declares it."
    )
    # 'planned' and 'applied' must both exist and be distinct: a dry run must never be
    # representable as an enforcement.
    assert "planned" in values and "applied" in values


def test_every_control_field_carries_the_full_state_enum():
    props = agent_schema()["properties"]
    for field in CONTROL_STATE_FIELDS:
        assert props[field]["enum"] == control_state_values(), (
            f"{field} has a divergent state vocabulary"
        )


def test_nothing_is_required():
    """A required field can never be made optional again, and absence means NOT ASSESSED."""
    assert "required" not in agent_schema(), (
        "declaring a field required is permanent and would make every agent registered "
        "before its controls were assessed NON_COMPLIANT forever"
    )


def test_schema_fits_the_cap():
    assert len(agent_schema_json()) <= MAX_SCHEMA_CHARS
    assert_schema_fits()


def test_schema_json_is_stable():
    """Byte-stable output, so an UpdateRegistry diff reflects intent and not key order."""
    assert agent_schema_json() == agent_schema_json()
    assert json.loads(agent_schema_json()) == agent_schema()


class TestBuildControlState:
    def test_unknown_field_is_refused_not_dropped(self):
        with pytest.raises(ValueError, match="not a declared control-state field"):
            build_control_state(states={"avaNotAThing": "applied"})

    def test_unknown_value_is_refused(self):
        with pytest.raises(ValueError, match="not a valid control state"):
            build_control_state(states={"avaKillSwitch": "contained"})

    def test_a_declared_field_and_value_is_accepted(self):
        """Positive control: without it, a blanket-raise would pass the two tests above."""
        out = build_control_state(states={"avaKillSwitch": VERIFIED_AVAILABLE})
        assert out["avaKillSwitch"] == VERIFIED_AVAILABLE
        assert out["avaSchemaVersion"]

    def test_unmeasured_shared_role_is_omitted_not_false(self):
        assert "avaExecutionRoleShared" not in build_control_state()

    def test_measured_false_shared_role_is_kept(self):
        """The distinction the omission exists for: measured-solo vs never-measured."""
        out = build_control_state(execution_role_shared=False)
        assert out["avaExecutionRoleShared"] is False

    def test_measured_true_shared_role_is_kept(self):
        assert build_control_state(execution_role_shared=True)["avaExecutionRoleShared"] is True

    def test_every_emitted_key_is_declared_in_the_schema(self):
        """An undeclared key is rejected AT WRITE by the service (measured 2026-10-28),
        so a payload carrying one fails the whole update rather than being ignored."""
        declared = set(agent_schema()["properties"])
        out = build_control_state(
            states={f: VERIFIED_AVAILABLE for f in CONTROL_STATE_FIELDS},
            execution_role_arn="arn:aws:iam::000000000000:role/x",
            execution_role_shared=True,
            last_reconciled_at="2026-10-28T00:00:00+00:00",
            control_evidence_url="https://example.com/evidence",
        )
        assert set(out) <= declared, f"undeclared key(s): {sorted(set(out) - declared)}"


class TestIdentifierJoin:
    def test_strip_prefix(self):
        assert strip_agent_prefix("agentcore-foo-ABC") == "foo-ABC"
        assert strip_agent_prefix("bedrock-XYZ") == "XYZ"
        assert strip_agent_prefix("plain") == "plain"
        assert strip_agent_prefix("") == ""

    def test_provenance_requires_an_arn(self):
        """sourceId is ARN-patterned; a bare id was rejected by the API."""
        assert runtime_provenance("foo-ABC") == []
        assert runtime_provenance("") == []

    def test_provenance_from_an_arn(self):
        arn = "arn:aws:bedrock-agentcore:us-east-1:000000000000:runtime/foo-ABC"
        out = runtime_provenance(arn)
        assert out == [{
            "relation": "DETECTED_FROM",
            "sourceId": arn,
            "sourceType": "AWS::BedrockAgentCore::Runtime",
        }]

    def test_arn_round_trips_to_the_fleet_control_id(self):
        arn = "arn:aws:bedrock-agentcore:us-east-1:000000000000:runtime/foo-ABC"
        agent_id = agent_id_from_runtime_arn(arn)
        assert agent_id == "agentcore-foo-ABC"
        assert strip_agent_prefix(agent_id) == "foo-ABC"

    def test_a_non_arn_yields_no_agent_id(self):
        """A wrong agent id passed to the kill switch is a write against the wrong role."""
        assert agent_id_from_runtime_arn("foo-ABC") == ""
        assert agent_id_from_runtime_arn("") == ""
        assert agent_id_from_runtime_arn("arn:aws:iam::000000000000:role") == ""


class TestRecordName:
    def test_deterministic(self):
        a = record_name_for_agent("hallucinator_guardian", "agentcore-hallucinator_guardian-k5TFhb47tF")
        b = record_name_for_agent("hallucinator_guardian", "agentcore-hallucinator_guardian-k5TFhb47tF")
        assert a == b

    def test_does_not_duplicate_the_agent_name(self):
        """An AgentCore runtime id already contains the name."""
        out = record_name_for_agent("hallucinator_guardian", "agentcore-hallucinator_guardian-k5TFhb47tF")
        assert out == "hallucinator-guardian-k5tfhb47tf"
        assert out.count("hallucinator") == 1

    def test_opaque_bedrock_id_gets_the_name_prepended(self):
        out = record_name_for_agent("DDQ_Agent_One", "bedrock-TFQSBWHEJ8")
        assert out == "ddq-agent-one-tfqsbwhej8"

    def test_distinct_agents_do_not_collide(self):
        a = record_name_for_agent("x", "agentcore-x-AAAAAAAAAA")
        b = record_name_for_agent("x", "agentcore-x-BBBBBBBBBB")
        assert a != b
