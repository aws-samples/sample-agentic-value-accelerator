"""Why per-agent Bedrock cost is pro-rata, and whether each prerequisite is met.

THE PROPERTY THESE TESTS DEFEND. "Identity capture is automatic, no code change" makes
IAM-principal attribution sound free. Three ACCOUNT-level gates stand between that and any
number reaching a report, and each fails in a way that resembles the others. A surface that
reports "not available" instead of naming the missing gate sends someone hunting.

The second property: an UNKNOWN gate must never read as a met one. A gate AVA could not
read is a fact about AVA's permissions; a gate it read and found unmet is a fact about the
account. Collapsing them reports AVA's blindness as the customer's gap - and in the
optimistic direction, which is the dangerous one.

Measured account state at the time of writing (us-east-1): payer account YES; `agent`,
`model`, `ava:managed`, `user` tags NOT PRESENT and `team` Inactive; 0 CUR 2.0 exports;
0 APPLICATION inference profiles; $1,179.22 of Bedrock spend over 30 days, all pro-rata.
"""

from __future__ import annotations

import pytest

from core.cost_attribution_readiness import (
    AttributionReadiness,
    Gate,
    GateState,
    build_gates,
)

REQUIRED = ["agent", "ava:managed"]


def _gates(**over):
    kwargs = dict(
        is_payer_account=True,
        active_tag_keys={"agent": "Active", "ava:managed": "Active"},
        required_tag_keys=REQUIRED,
        cur_export_count=0,
        application_profiles=0,
        profile_metric_series=0,
    )
    kwargs.update(over)
    return build_gates(**kwargs)


def _by_key(gates):
    return {g.key: g for g in gates}


class TestUnknownNeverReadsAsMet:
    """The asymmetry that matters: a gate AVA could not read is not a satisfied gate."""

    @pytest.mark.parametrize("unknown_arg,key", [
        ({"is_payer_account": None}, "payer_account"),
        ({"active_tag_keys": None}, "tags_active"),
        ({"cur_export_count": None}, "cur_export"),
    ])
    def test_an_unread_gate_is_unknown_and_still_blocks(self, unknown_arg, key):
        gate = _by_key(_gates(**unknown_arg))[key]
        assert gate.state is GateState.UNKNOWN
        assert gate.blocking is True, "an unread gate must not be assumed satisfied"
        assert gate.remedy, "an unknown gate must say how to make it readable"

    def test_an_unknown_gate_keeps_the_whole_thing_not_ready(self):
        readiness = AttributionReadiness(gates=_gates(
            is_payer_account=None,
            cur_export_count=1,
            application_profiles=2,
            profile_metric_series=5,
        ))
        assert readiness.ready is False


class TestThePayerAccountGate:
    def test_the_payer_account_can_activate(self):
        gate = _by_key(_gates(is_payer_account=True))["payer_account"]
        assert gate.state is GateState.MET
        assert gate.blocking is False

    def test_a_member_account_cannot_and_says_why(self):
        """Activation is refused outright and cannot be scoped to one member, so this is a
        hard stop rather than a slow path."""
        gate = _by_key(_gates(is_payer_account=False))["payer_account"]
        assert gate.state is GateState.UNMET
        assert "MEMBER account" in gate.detail
        assert "payer account" in gate.remedy


class TestTheTagGate:
    def test_all_required_tags_active_is_met(self):
        gate = _by_key(_gates())["tags_active"]
        assert gate.state is GateState.MET

    def test_an_absent_tag_is_distinguished_from_an_inactive_one(self):
        """Different remedies: an absent key appears only after something carrying it is
        used, while an inactive one just needs activating. Reporting them identically
        sends someone to the wrong console page."""
        gate = _by_key(_gates(active_tag_keys={"agent": "Inactive"}))["tags_active"]
        assert gate.state is GateState.UNMET
        assert "present but not Active: agent" in gate.detail
        assert "absent entirely: ava:managed" in gate.detail

    def test_every_tag_present_but_none_activated(self):
        """The likeliest real scenario, and the branch coverage flagged unexercised: the
        tags exist because something carrying them has been used, and nobody activated
        them. The detail must say ONLY that, with no "absent entirely" clause to send a
        reader looking for tags that are right there.
        """
        gate = _by_key(_gates(active_tag_keys={
            "agent": "Inactive", "ava:managed": "Inactive",
        }))["tags_active"]
        assert gate.state is GateState.UNMET
        assert "present but not Active: agent, ava:managed" in gate.detail
        assert "absent entirely" not in gate.detail

    def test_every_tag_absent_mentions_no_inactive_clause(self):
        """The mirror case, so neither clause can leak into the other's scenario."""
        gate = _by_key(_gates(active_tag_keys={}))["tags_active"]
        assert "absent entirely: agent, ava:managed" in gate.detail
        assert "present but not Active" not in gate.detail

    def test_the_non_retroactive_warning_is_carried(self):
        """Only costs incurred AFTER activation are tagged, so activating today does not
        explain yesterday's pro-rata figure."""
        gate = _by_key(_gates(active_tag_keys={}))["tags_active"]
        assert "NOT retroactive" in gate.detail
        assert "24h" in gate.remedy

    def test_a_partially_active_set_is_unmet(self):
        gate = _by_key(_gates(active_tag_keys={"agent": "Active"}))["tags_active"]
        assert gate.state is GateState.UNMET


class TestTheCurExportGate:
    def test_no_export_is_unmet_and_explains_the_consequence(self):
        gate = _by_key(_gates(cur_export_count=0))["cur_export"]
        assert gate.state is GateState.UNMET
        assert "nowhere to land" in gate.detail

    def test_an_existing_export_is_UNKNOWN_not_met(self):
        """The count is readable; whether an export carries the caller-identity COLUMN is
        not. Claiming MET from the count alone would be a guess, and the docs warn that an
        export created earlier never backfills."""
        gate = _by_key(_gates(cur_export_count=3))["cur_export"]
        assert gate.state is GateState.UNKNOWN
        assert gate.blocking is True
        assert "never" in gate.remedy and "backfill" in gate.remedy


class TestTheApplicationProfileGate:
    def test_no_profiles_names_the_platform_constraint(self):
        """Projects are AWS's recommended method and do NOT support bedrock-runtime, so a
        reader must not be sent to try them for this fleet."""
        gate = _by_key(_gates(application_profiles=0))["application_profiles"]
        assert gate.state is GateState.UNMET
        assert "do NOT support bedrock-runtime" in gate.detail

    def test_profiles_with_no_traffic_is_the_half_built_state(self):
        """The failure this gate exists for: profiles created, nothing invoking through
        them, so they attribute nothing while LOOKING like progress."""
        gate = _by_key(_gates(application_profiles=12, profile_metric_series=0))["application_profiles"]
        assert gate.state is GateState.UNMET
        assert "attribute nothing" in gate.detail
        assert "profile ARN" in gate.remedy

    def test_traffic_through_profiles_is_met(self):
        gate = _by_key(_gates(application_profiles=12, profile_metric_series=34))["application_profiles"]
        assert gate.state is GateState.MET

    def test_counting_profiles_is_never_the_evidence(self):
        for n in (1, 50, 1000):
            gate = _by_key(_gates(application_profiles=n, profile_metric_series=0))["application_profiles"]
            assert gate.state is GateState.UNMET, f"{n} profiles with no traffic read as met"


class TestTheVerdictNamesTheFirstThingToFix:
    def test_the_verdict_names_the_first_blocking_gate_only(self):
        """Sequential gates: telling someone three things are wrong when the first blocks
        the other two wastes their time."""
        readiness = AttributionReadiness(
            gates=_gates(is_payer_account=False, active_tag_keys={}),
            unattributed_spend_usd=1179.22,
            window_days=30,
        )
        verdict = readiness.verdict
        assert "PRO-RATA" in verdict
        assert "$1,179.22 over 30 days" in verdict
        # The payer gate is first, so it is the one named.
        assert "payer" in verdict.lower() or "activation is possible" in verdict

    def test_a_fully_met_set_says_so(self):
        readiness = AttributionReadiness(gates=_gates(
            cur_export_count=None,
        ))
        # cur_export is UNKNOWN here, so not ready - prove the happy path separately.
        assert readiness.ready is False

        ready = AttributionReadiness(gates=[
            Gate("a", "A", GateState.MET, "ok"),
            Gate("b", "B", GateState.MET, "ok"),
        ])
        assert ready.ready is True
        assert "can be attributed" in ready.verdict

    def test_no_gates_at_all_is_unknown_not_impossible(self):
        readiness = AttributionReadiness(gates=[])
        assert readiness.ready is False
        assert "not assessed" in readiness.verdict
        assert "not the same as it being impossible" in readiness.verdict

    def test_the_verdict_survives_an_unmeasured_spend(self):
        readiness = AttributionReadiness(gates=_gates(), unattributed_spend_usd=None)
        # tags are Active and payer is True here, so the blocker is the CUR export.
        assert "The Bedrock spend" in readiness.verdict

    def test_ready_is_derived_from_the_gates_not_set(self):
        """So a gate added later cannot be forgotten in the verdict."""
        readiness = AttributionReadiness(gates=[Gate("x", "X", GateState.UNMET, "no")])
        assert readiness.ready is False
        readiness.gates.append(Gate("y", "Y", GateState.MET, "ok"))
        assert readiness.ready is False       # still blocked by x
        readiness.gates = [Gate("y", "Y", GateState.MET, "ok")]
        assert readiness.ready is True
