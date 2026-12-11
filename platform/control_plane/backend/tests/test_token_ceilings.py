"""Ceilings: the graduated bands, and the asymmetry between proving a breach and proving
compliance.

THE PROPERTY THIS FILE EXISTS FOR. Measured usage from spans is a FLOOR whenever token
coverage is partial or the span row limit was hit. A floor can PROVE a breach — if the
floor already exceeds the ceiling, the real figure does too — but it can NEVER prove
compliance, because the unmeasured remainder could be any size.

So `ok` and `breached` are not symmetric verdicts. A surface that renders a floor-derived
`ok` as a green "within budget" row is asserting something the data cannot support, and
that is the specific failure these tests guard.

Second property: there is no DEFAULT ceiling, on purpose. An invented number renders
beside measured usage and acquires the same authority. An unconfigured agent reports
`UNCONFIGURED`, which is deliberately not a pass.
"""

from __future__ import annotations

import pytest

from core.token_ceilings import (
    CRITICAL_FRACTION,
    WARN_FRACTION,
    CeilingStatus,
    cost_ceiling_for,
    evaluate,
    invocation_ceiling_for,
    token_ceiling_for,
    token_ceiling_for_model,
)


class TestTheGradedBands:
    """Four bands, and the two boundaries the code branches on are crossed from both sides."""

    @pytest.mark.parametrize(
        "measured,expected",
        [
            (0, CeilingStatus.OK),
            (100, CeilingStatus.OK),
            (799, CeilingStatus.OK),
            # WARN opens exactly AT the fraction, not above it.
            (800, CeilingStatus.WARN),
            (801, CeilingStatus.WARN),
            (949, CeilingStatus.WARN),
            # CRITICAL likewise.
            (950, CeilingStatus.CRITICAL),
            (999, CeilingStatus.CRITICAL),
            # BREACHED at 100%, inclusive: spending exactly the ceiling has used it up.
            (1000, CeilingStatus.BREACHED),
            (1001, CeilingStatus.BREACHED),
            (50_000, CeilingStatus.BREACHED),
        ],
    )
    def test_each_band_and_both_sides_of_each_boundary(self, measured, expected):
        verdict = evaluate(measured, 1000, measurement_is_complete=True)
        assert verdict.status is expected, f"{measured}/1000 -> {verdict.status}"

    def test_the_boundary_constants_are_the_ones_the_bands_use(self):
        """Guards against the constants drifting away from the behaviour they name."""
        assert evaluate(WARN_FRACTION * 1000, 1000, measurement_is_complete=True).status is CeilingStatus.WARN
        assert evaluate(CRITICAL_FRACTION * 1000, 1000, measurement_is_complete=True).status is CeilingStatus.CRITICAL

    def test_fraction_is_not_clamped(self):
        """An unclamped fraction is how a 4x overspend stays legible as 4x."""
        assert evaluate(4000, 1000, measurement_is_complete=True).fraction == pytest.approx(4.0)

    def test_a_measured_zero_is_ok_not_unmeasured(self):
        verdict = evaluate(0, 1000, measurement_is_complete=True)
        assert verdict.status is CeilingStatus.OK
        assert verdict.measured == 0
        assert verdict.fraction == 0.0


class TestTheAsymmetryBetweenBreachAndCompliance:
    """The core property. A floor proves a breach; it never proves compliance."""

    def test_a_breach_is_sound_even_on_an_incomplete_measurement(self):
        """If the floor already exceeds the ceiling, the real figure does too."""
        verdict = evaluate(1500, 1000, measurement_is_complete=False)
        assert verdict.status is CeilingStatus.BREACHED
        assert verdict.provable is True
        assert "floor is still a breach" in verdict.note

    def test_a_non_breach_is_NOT_sound_on_an_incomplete_measurement(self):
        """The case a green row would misrepresent."""
        for measured, expected in [(100, CeilingStatus.OK), (850, CeilingStatus.WARN), (960, CeilingStatus.CRITICAL)]:
            verdict = evaluate(measured, 1000, measurement_is_complete=False)
            assert verdict.status is expected
            assert verdict.provable is False
            assert verdict.is_a_compliance_statement is False, (
                f"{measured}/1000 on a floor must not be presentable as compliance"
            )
            assert "AT LEAST" in verdict.note

    def test_a_non_breach_IS_sound_on_a_complete_measurement(self):
        verdict = evaluate(100, 1000, measurement_is_complete=True)
        assert verdict.provable is True
        assert verdict.is_a_compliance_statement is True
        assert "complete for this window" in verdict.note

    def test_unconfigured_and_unmeasured_are_never_compliance_statements(self):
        assert evaluate(500, None, measurement_is_complete=True).is_a_compliance_statement is False
        assert evaluate(None, 1000, measurement_is_complete=True).is_a_compliance_statement is False


class TestUnconfiguredIsNotAPass:
    def test_no_ceiling_reports_unconfigured_rather_than_ok(self):
        verdict = evaluate(999_999, None, measurement_is_complete=True)
        assert verdict.status is CeilingStatus.UNCONFIGURED
        assert verdict.ceiling is None
        assert verdict.fraction is None
        assert "not a pass" in verdict.note

    def test_no_measurement_reports_unmeasured_rather_than_zero_usage(self):
        verdict = evaluate(None, 1000, measurement_is_complete=True)
        assert verdict.status is CeilingStatus.UNMEASURED
        assert verdict.measured is None
        assert "not zero usage" in verdict.note

    def test_no_ceiling_outranks_no_measurement(self):
        """Two different people act on these, so the order is deliberate."""
        assert evaluate(None, None, measurement_is_complete=True).status is CeilingStatus.UNCONFIGURED


class TestCeilingConfiguration:
    """Ceilings come from the environment, and a malformed one must not become a real one."""

    def test_absent_configuration_yields_no_ceiling(self, monkeypatch):
        for key in ("GOVERN_TOKEN_CEILING_DEFAULT", "GOVERN_TOKEN_CEILINGS",
                    "GOVERN_COST_CEILING_USD_DEFAULT", "GOVERN_COST_CEILINGS_USD"):
            monkeypatch.delenv(key, raising=False)
        assert token_ceiling_for("any_agent") is None
        assert cost_ceiling_for("any_agent") is None

    def test_a_default_applies_to_every_agent(self, monkeypatch):
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_DEFAULT", "5000")
        monkeypatch.delenv("GOVERN_TOKEN_CEILINGS", raising=False)
        assert token_ceiling_for("agent_a") == 5000
        assert token_ceiling_for("agent_b") == 5000

    def test_a_per_agent_override_beats_the_default(self, monkeypatch):
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_DEFAULT", "5000")
        monkeypatch.setenv("GOVERN_TOKEN_CEILINGS", "agent_a=100,agent_b=200")
        assert token_ceiling_for("agent_a") == 100
        assert token_ceiling_for("agent_b") == 200
        assert token_ceiling_for("agent_c") == 5000

    @pytest.mark.parametrize("raw", ["0", "-5", "", "   ", "not-a-number", "abc123"])
    def test_an_invalid_default_is_treated_as_absent(self, monkeypatch, raw):
        """A ceiling of 0 would make every agent permanently breached, which reads as a
        finding rather than as the misconfiguration it is."""
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_DEFAULT", raw)
        monkeypatch.delenv("GOVERN_TOKEN_CEILINGS", raising=False)
        assert token_ceiling_for("agent_a") is None

    def test_a_malformed_per_agent_entry_is_dropped_not_guessed(self, monkeypatch):
        monkeypatch.delenv("GOVERN_TOKEN_CEILING_DEFAULT", raising=False)
        monkeypatch.setenv("GOVERN_TOKEN_CEILINGS", "good=500,bad=xyz,=900,alsobad=,worse=-3,zero=0")
        assert token_ceiling_for("good") == 500
        # Every malformed entry leaves its agent UNCONFIGURED, which renders as
        # "not assessed" rather than as a pass against a number nobody wrote.
        for name in ("bad", "alsobad", "worse", "zero", ""):
            assert token_ceiling_for(name) is None, f"{name!r} acquired a ceiling"

    def test_token_and_cost_ceilings_are_configured_independently(self, monkeypatch):
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_DEFAULT", "5000")
        monkeypatch.delenv("GOVERN_COST_CEILING_USD_DEFAULT", raising=False)
        monkeypatch.delenv("GOVERN_COST_CEILINGS_USD", raising=False)
        monkeypatch.delenv("GOVERN_TOKEN_CEILINGS", raising=False)
        assert token_ceiling_for("a") == 5000
        assert cost_ceiling_for("a") is None

    def test_a_model_ceiling_does_NOT_fall_back_to_the_agent_ceiling(self, monkeypatch):
        """The substitution this function exists to refuse.

        A CloudWatch token alarm can only be scoped per MODEL, so it needs a model-level
        number. Reusing `GOVERN_TOKEN_CEILING_DEFAULT` would silently reinterpret a
        per-agent-per-DAY figure as a per-model-per-HOUR one: different quantity, window
        and denominator. An unconfigured model must yield None so the alarm planner
        proposes nothing and says why.
        """
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_DEFAULT", "250000")
        monkeypatch.delenv("GOVERN_TOKEN_CEILINGS", raising=False)
        monkeypatch.delenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", raising=False)
        monkeypatch.delenv("GOVERN_TOKEN_CEILINGS_BY_MODEL", raising=False)

        assert token_ceiling_for("some_agent") == 250000      # the agent ceiling is set
        assert token_ceiling_for_model("us.amazon.nova-pro-v1:0") is None   # and unused here

    def test_a_model_ceiling_reads_its_own_variables(self, monkeypatch):
        monkeypatch.delenv("GOVERN_TOKEN_CEILING_DEFAULT", raising=False)
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", "100000")
        monkeypatch.setenv("GOVERN_TOKEN_CEILINGS_BY_MODEL", "us.amazon.nova-pro-v1:0=50000")
        assert token_ceiling_for_model("us.amazon.nova-pro-v1:0") == 50000
        assert token_ceiling_for_model("us.anthropic.claude-sonnet-5") == 100000

    def test_a_model_key_containing_dots_and_colons_parses(self, monkeypatch):
        """Real model ids are `us.amazon.nova-pro-v1:0` and full foundation-model ARNs, so
        the parser must split on the FIRST `=` only and leave the rest of the key alone."""
        monkeypatch.delenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", raising=False)
        monkeypatch.setenv(
            "GOVERN_TOKEN_CEILINGS_BY_MODEL",
            "us.amazon.nova-pro-v1:0=1234,"
            "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0=99",
        )
        assert token_ceiling_for_model("us.amazon.nova-pro-v1:0") == 1234
        assert token_ceiling_for_model(
            "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0"
        ) == 99

    def test_an_invocation_ceiling_is_its_own_quantity_too(self, monkeypatch):
        """Call count is neither tokens nor dollars, so it gets its own variables and must
        not inherit either."""
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_DEFAULT", "250000")
        monkeypatch.setenv("GOVERN_COST_CEILING_USD_DEFAULT", "5.0")
        monkeypatch.delenv("GOVERN_INVOCATION_CEILING_DEFAULT", raising=False)
        monkeypatch.delenv("GOVERN_INVOCATION_CEILINGS", raising=False)
        assert invocation_ceiling_for("agent_a") is None

        monkeypatch.setenv("GOVERN_INVOCATION_CEILING_DEFAULT", "100")
        monkeypatch.setenv("GOVERN_INVOCATION_CEILINGS", "agent_a=20")
        assert invocation_ceiling_for("agent_a") == 20
        assert invocation_ceiling_for("agent_b") == 100

    @pytest.mark.parametrize("raw", ["0", "-5", "", "nope"])
    def test_the_new_ceilings_reject_invalid_values_like_the_others(self, monkeypatch, raw):
        for key, fn in (
            ("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", token_ceiling_for_model),
            ("GOVERN_INVOCATION_CEILING_DEFAULT", invocation_ceiling_for),
        ):
            monkeypatch.setenv(key, raw)
            monkeypatch.delenv("GOVERN_TOKEN_CEILINGS_BY_MODEL", raising=False)
            monkeypatch.delenv("GOVERN_INVOCATION_CEILINGS", raising=False)
            assert fn("subject") is None, f"{key}={raw!r} produced a ceiling"

    def test_a_fractional_cost_ceiling_survives(self, monkeypatch):
        """Sessions cost fractions of a cent, so an int-only parse would be useless here."""
        monkeypatch.setenv("GOVERN_COST_CEILING_USD_DEFAULT", "0.004")
        monkeypatch.delenv("GOVERN_COST_CEILINGS_USD", raising=False)
        assert cost_ceiling_for("a") == pytest.approx(0.004)

    def test_a_per_agent_COST_override_beats_the_cost_default(self, monkeypatch):
        """The cost twin of the token override test.

        Added after coverage showed this branch was never taken: only the TOKEN per-agent
        path had a test, so `cost_ceiling_for`'s override could have returned the default
        for every agent and nothing would have failed. The two functions read DIFFERENT
        env vars, so one test does not cover both.
        """
        monkeypatch.setenv("GOVERN_COST_CEILING_USD_DEFAULT", "5.00")
        monkeypatch.setenv("GOVERN_COST_CEILINGS_USD", "agent_a=0.25,agent_b=1.75")
        assert cost_ceiling_for("agent_a") == pytest.approx(0.25)
        assert cost_ceiling_for("agent_b") == pytest.approx(1.75)
        assert cost_ceiling_for("agent_c") == pytest.approx(5.00)

    def test_the_two_ceiling_kinds_read_different_env_vars(self, monkeypatch):
        """Guards against one function being wired to the other's variable."""
        monkeypatch.delenv("GOVERN_TOKEN_CEILING_DEFAULT", raising=False)
        monkeypatch.delenv("GOVERN_COST_CEILING_USD_DEFAULT", raising=False)
        monkeypatch.setenv("GOVERN_TOKEN_CEILINGS", "shared=4242")
        monkeypatch.setenv("GOVERN_COST_CEILINGS_USD", "shared=0.99")
        assert token_ceiling_for("shared") == 4242
        assert cost_ceiling_for("shared") == pytest.approx(0.99)
