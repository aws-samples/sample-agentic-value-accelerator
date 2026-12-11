"""Gates for the per-agent hardening controls.

`UpdateAgentRuntime` REPLACES a runtime's whole definition - it is not a patch. So any
settable field this code fails to carry forward is DROPPED from a live agent, silently,
and the call still returns 200. Three of these tests exist only to make that impossible:

  * `test_non_settable_constant_matches_the_live_sdk` - catches an SDK bump that adds a
    settable field, which would otherwise be dropped on the next hardening call.
  * `test_payload_carries_every_settable_field_present` - catches a carry-forward bug.
  * `test_round_trip_is_lossless_against_the_live_model` - catches AWS changing GET so it
    no longer returns everything PUT needs, which would make this module unsafe outright.

The rest cover the undo contract and the "did it actually roll" check, because a failed
UpdateAgentRuntime leaves the previous version serving and a 200 is not evidence.
"""

from __future__ import annotations

import boto3
import pytest

from services.govern_agent_hardening_service import (
    CALL_SCOPED_FIELDS,
    NON_SETTABLE_FIELDS,
    build_update_payload,
    diff_summary,
    header_allowlist,
    jwt_authorizer,
    lifecycle_caps,
    public_network,
    quarantine_network,
    roll_is_live,
    settable_fields,
    snapshot_for_undo,
)


@pytest.fixture(scope="module")
def model():
    # No credentials needed to read a service model.
    return boto3.client("bedrock-agentcore-control", region_name="us-east-1").meta.service_model


@pytest.fixture
def allowed(model):
    return settable_fields(model)


#: A realistic GetAgentRuntime response. Deliberately carries fields the overrides do NOT
#: touch (environmentVariables, protocolConfiguration, description) because the failure
#: being guarded against is those being dropped - a fixture containing only the fields
#: under test could not fail that way.
@pytest.fixture
def current():
    return {
        "agentRuntimeArn": "arn:aws:bedrock-agentcore:us-east-1:000000000000:runtime/demo-ABC",
        "agentRuntimeId": "demo-ABC",
        "agentRuntimeName": "demo",
        "agentRuntimeVersion": "7",
        "status": "READY",
        "createdAt": "2026-01-01T00:00:00Z",
        "lastUpdatedAt": "2026-01-02T00:00:00Z",
        "workloadIdentityDetails": {"workloadIdentityArn": "arn:aws:...:wi/demo"},
        "roleArn": "arn:aws:iam::000000000000:role/demo-exec",
        "agentRuntimeArtifact": {"containerConfiguration": {"containerUri": "1234.dkr.ecr/x:1"}},
        "networkConfiguration": {"networkMode": "PUBLIC"},
        "protocolConfiguration": {"serverProtocol": "HTTP"},
        "lifecycleConfiguration": {"idleRuntimeSessionTimeout": 900, "maxLifetime": 28800},
        "environmentVariables": {"KEEP_ME": "yes"},
        "description": "do not lose this",
    }


class TestFieldSetSafety:
    def test_non_settable_constant_matches_the_live_sdk(self, model):
        """The constant is documentation; the model is truth. They must agree.

        Mutate: remove any entry from NON_SETTABLE_FIELDS, or add a fake one.
        """
        get_out = set(model.operation_model("GetAgentRuntime").output_shape.members)
        upd_in = set(model.operation_model("UpdateAgentRuntime").input_shape.members)
        assert NON_SETTABLE_FIELDS == get_out - upd_in, (
            "NON_SETTABLE_FIELDS has drifted from the SDK. A field that became settable "
            "and is not carried forward is dropped from live agents."
        )

    def test_round_trip_is_lossless_against_the_live_model(self, model, allowed):
        """If GET stops returning something PUT needs, this module is unsafe. Fail loudly."""
        get_out = set(model.operation_model("GetAgentRuntime").output_shape.members)
        unreconstructable = allowed - get_out
        assert not unreconstructable, (
            f"GetAgentRuntime no longer returns {sorted(unreconstructable)}, so a faithful "
            f"UpdateAgentRuntime cannot be built from a read. Do not use this module."
        )

    def test_call_scoped_fields_are_not_expected_from_get(self, allowed):
        assert "agentRuntimeId" not in allowed and "clientToken" not in allowed
        assert CALL_SCOPED_FIELDS == {"agentRuntimeId", "clientToken"}


class TestBuildUpdatePayload:
    def test_payload_carries_every_settable_field_present(self, current, allowed):
        """THE carry-forward gate. Mutate the `continue` in build_update_payload."""
        out = build_update_payload(current, {}, "demo-ABC", allowed)
        for field in current:
            if field in NON_SETTABLE_FIELDS:
                continue
            if field in allowed:
                assert field in out, f"{field} was dropped - it would be lost on a live agent"
        assert out["environmentVariables"] == {"KEEP_ME": "yes"}
        assert out["description"] == "do not lose this"
        assert out["protocolConfiguration"] == {"serverProtocol": "HTTP"}

    def test_non_settable_fields_are_excluded(self, current, allowed):
        out = build_update_payload(current, {}, "demo-ABC", allowed)
        for field in NON_SETTABLE_FIELDS:
            assert field not in out, f"{field} is not accepted by UpdateAgentRuntime"

    def test_an_override_replaces(self, current, allowed):
        out = build_update_payload(
            current, {"networkConfiguration": quarantine_network(["subnet-1"], ["sg-1"])},
            "demo-ABC", allowed,
        )
        assert out["networkConfiguration"]["networkMode"] == "VPC"

    def test_a_None_override_deletes(self, current, allowed):
        """None means REMOVE. This is how undo takes an authorizer back off."""
        current["authorizerConfiguration"] = {"customJWTAuthorizer": {"discoveryUrl": "x"}}
        out = build_update_payload(current, {"authorizerConfiguration": None}, "demo-ABC", allowed)
        assert "authorizerConfiguration" not in out

    def test_an_absent_override_leaves_the_field_alone(self, current, allowed):
        """Positive control for the test above: absent and None must differ."""
        current["authorizerConfiguration"] = {"customJWTAuthorizer": {"discoveryUrl": "x"}}
        out = build_update_payload(current, {}, "demo-ABC", allowed)
        assert out["authorizerConfiguration"] == {"customJWTAuthorizer": {"discoveryUrl": "x"}}

    def test_an_unknown_override_raises(self, current, allowed):
        with pytest.raises(ValueError, match="not settable"):
            build_update_payload(current, {"networkConfigruation": {}}, "demo-ABC", allowed)

    def test_a_missing_required_field_raises_rather_than_calling_aws(self, current, allowed):
        del current["agentRuntimeArtifact"]
        with pytest.raises(ValueError, match="agentRuntimeArtifact"):
            build_update_payload(current, {}, "demo-ABC", allowed)

    def test_the_payload_does_not_alias_the_input(self, current, allowed):
        """Deep copy, so a caller mutating the result cannot corrupt the undo snapshot."""
        out = build_update_payload(current, {}, "demo-ABC", allowed)
        out["environmentVariables"]["KEEP_ME"] = "mutated"
        assert current["environmentVariables"]["KEEP_ME"] == "yes"


class TestControlBuilders:
    def test_quarantine_requires_both_subnets_and_security_groups(self):
        with pytest.raises(ValueError, match="subnets and securityGroups"):
            quarantine_network([], ["sg-1"])
        with pytest.raises(ValueError, match="subnets and securityGroups"):
            quarantine_network(["subnet-1"], [])

    def test_quarantine_builds_vpc_mode(self):
        cfg = quarantine_network(["subnet-1", "subnet-2"], ["sg-quarantine"], True)
        assert cfg["networkMode"] == "VPC"
        assert cfg["networkModeConfig"]["subnets"] == ["subnet-1", "subnet-2"]
        assert cfg["networkModeConfig"]["securityGroups"] == ["sg-quarantine"]
        assert cfg["networkModeConfig"]["requireServiceS3Endpoint"] is True

    def test_public_network_is_only_a_shape(self):
        assert public_network() == {"networkMode": "PUBLIC"}

    def test_an_authorizer_that_pins_nothing_is_refused(self):
        """Validating a signature while pinning no audience or client is not authentication."""
        with pytest.raises(ValueError, match="allowedAudience nor"):
            jwt_authorizer("https://idp/.well-known/openid-configuration")

    def test_an_authorizer_needs_a_discovery_url(self):
        with pytest.raises(ValueError, match="discoveryUrl"):
            jwt_authorizer("", allowed_audience=["aud"])

    def test_scopes_are_carried(self):
        """The control the catalog records as unachievable - it is, per agent."""
        cfg = jwt_authorizer("https://idp/x", allowed_audience=["aud"],
                             allowed_scopes=["agent/invoke"])
        assert cfg["customJWTAuthorizer"]["allowedScopes"] == ["agent/invoke"]
        assert cfg["customJWTAuthorizer"]["allowedAudience"] == ["aud"]

    @pytest.mark.parametrize("idle,maxlife", [(0, None), (None, 0), (-1, None)])
    def test_non_positive_lifecycle_values_are_refused(self, idle, maxlife):
        with pytest.raises(ValueError):
            lifecycle_caps(idle, maxlife)

    def test_lifecycle_caps_builds_both(self):
        assert lifecycle_caps(300, 3600) == {
            "idleRuntimeSessionTimeout": 300, "maxLifetime": 3600
        }

    def test_an_empty_header_allowlist_is_refused_as_ambiguous(self):
        with pytest.raises(ValueError, match="ambiguous"):
            header_allowlist([])

    def test_header_allowlist_builds(self):
        assert header_allowlist(["X-Tenant"]) == {"requestHeaderAllowlist": ["X-Tenant"]}


class TestUndoContract:
    def test_an_absent_field_is_snapshotted_as_None_so_undo_removes_it(self, current):
        """The subtle one.

        Hardening an agent that had no authorizer, then undoing, must REMOVE the
        authorizer. If absence were snapshotted as "not present" the undo would skip the
        field and leave the authorizer in place while reporting success.
        """
        snap = snapshot_for_undo(current, {"authorizerConfiguration", "networkConfiguration"})
        assert snap["authorizerConfiguration"] is None
        assert snap["networkConfiguration"] == {"networkMode": "PUBLIC"}

    def test_undo_restores_exactly(self, current, allowed):
        snap = snapshot_for_undo(current, {"networkConfiguration", "authorizerConfiguration"})
        hardened = build_update_payload(
            current,
            {"networkConfiguration": quarantine_network(["subnet-1"], ["sg-1"]),
             "authorizerConfiguration": jwt_authorizer("https://idp/x", allowed_audience=["a"])},
            "demo-ABC", allowed,
        )
        assert hardened["networkConfiguration"]["networkMode"] == "VPC"
        restored = build_update_payload(hardened, snap, "demo-ABC", allowed)
        assert restored["networkConfiguration"] == {"networkMode": "PUBLIC"}
        assert "authorizerConfiguration" not in restored
        # And the untouched fields survived both hops.
        assert restored["environmentVariables"] == {"KEEP_ME": "yes"}
        assert restored["description"] == "do not lose this"

    def test_the_snapshot_does_not_alias(self, current):
        snap = snapshot_for_undo(current, {"networkConfiguration"})
        current["networkConfiguration"]["networkMode"] = "VPC"
        assert snap["networkConfiguration"]["networkMode"] == "PUBLIC"


class TestRollVerification:
    def test_an_unchanged_version_is_not_live(self):
        """A 200 plus READY is consistent with nothing having rolled."""
        ok, detail = roll_is_live("7", {"status": "READY", "agentRuntimeVersion": "7"})
        assert ok is False
        assert "unchanged" in detail

    def test_an_advanced_version_is_live(self):
        """Positive control - without it, always-False would pass every other case here."""
        ok, detail = roll_is_live("7", {"status": "READY", "agentRuntimeVersion": "8"})
        assert ok is True
        assert "'7' -> '8'" in detail

    def test_update_failed_says_the_old_version_still_serves(self):
        ok, detail = roll_is_live("7", {"status": "UPDATE_FAILED", "agentRuntimeVersion": "7",
                                        "failureReason": "bad image"})
        assert ok is False
        assert "bad image" in detail
        assert "NOT in force" in detail

    @pytest.mark.parametrize("status", ["UPDATING", "CREATING"])
    def test_in_progress_is_not_yet_live(self, status):
        ok, _ = roll_is_live("7", {"status": status, "agentRuntimeVersion": "8"})
        assert ok is False


class TestDiffSummary:
    def test_reports_add_remove_and_change(self):
        lines = diff_summary(
            {"a": None, "b": {"x": 1}, "c": "same"},
            {"a": {"new": True}, "b": None, "c": "same"},
        )
        assert "+ a: ADDED" in lines
        assert "- b: REMOVED" in lines
        assert not any("c" in line for line in lines)
