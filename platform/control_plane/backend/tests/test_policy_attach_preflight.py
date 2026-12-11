"""Cedar attach preflight — the hazard that kept Cedar off every request path.

Attaching the reference policy engine to its gateway took that gateway from 9 advertised
tools to 0 (measured 2026-10-07, NR-18). The cause is statically detectable: two of the
three policies forbid when a context attribute is ABSENT, so if the gateway does not
supply it the forbid fires on every request including `tools/list`.

These tests use the REAL Cedar text read from the live engine, not invented examples, so
a regression in the matcher shows up against the statement that actually caused the
outage.
"""

from __future__ import annotations

import pytest

from models.policy import HazardSeverity, PolicyRule, RuleAction, RuleCategory, RuleType
from services.policy_service import analyze_cedar_hazards, rules_to_cedar

# Verbatim from `get_policy` on engine PolicyEngine_P1 (account masked by virtue of these
# statements carrying no account id).
_REQUIRE_GUARDRAIL = (
    "forbid(principal, action, resource is AgentCore::Gateway) when { "
    "(!(context has guardrail_attached) || context.guardrail_attached == false) };"
)
_MODEL_RESTRICTION = (
    "forbid(principal, action, resource is AgentCore::Gateway) when { "
    '(context has model_id && context.model_id like "*opus*") || '
    "(!(context has guardrail_attached) || context.guardrail_attached == false) };"
)
_RESTRICTED_OPS = (
    "forbid(principal, action, resource is AgentCore::Gateway) when { "
    '(context has tool_name && context.tool_name == "bash_executor") || '
    '(context has tool_name && context.tool_name == "file_write") };'
)


def test_the_policy_that_caused_the_outage_is_flagged():
    hazards = analyze_cedar_hazards("rg-1", _REQUIRE_GUARDRAIL, "Require_Guardrail")

    assert len(hazards) == 1
    h = hazards[0]
    assert h.severity == HazardSeverity.TOTAL_DENY
    assert h.attribute == "guardrail_attached"
    assert "0 tools" in h.detail or "advertise 0" in h.detail
    assert "LOG_ONLY" in h.remediation


def test_a_compound_policy_is_flagged_on_its_absence_clause():
    """Model_Restriction's first clause is a safe value match; its second is the hazard.
    An analyzer that only looked at simple statements would pass this one."""
    hazards = analyze_cedar_hazards("mr-1", _MODEL_RESTRICTION, "Model_Restriction")
    assert len(hazards) == 1
    assert hazards[0].attribute == "guardrail_attached"


def test_a_value_matching_policy_is_not_flagged():
    """The false-positive guard. Restricted_Operations denies named tools and is safe to
    enforce; flagging it would teach operators to ignore the preflight."""
    assert analyze_cedar_hazards("ro-1", _RESTRICTED_OPS, "Restricted_Operations") == []


def test_a_permit_is_never_flagged_as_total_deny():
    """A permit whose condition needs an absent attribute simply fails to permit - it
    cannot cause a deny-all, so it is out of scope."""
    stmt = (
        "permit(principal, action, resource is AgentCore::Gateway) when { "
        "!(context has guardrail_attached) };"
    )
    assert analyze_cedar_hazards("p-1", stmt, "Odd_Permit") == []


@pytest.mark.parametrize("stmt", ["", None])
def test_an_empty_statement_yields_no_hazards(stmt):
    assert analyze_cedar_hazards("e-1", stmt) == []


def test_whitespace_and_newlines_do_not_hide_the_hazard():
    """Cedar read back from the API is not normalized, and a matcher that only worked on
    one-line statements would silently pass the multi-line form."""
    stmt = (
        "forbid(principal, action, resource is AgentCore::Gateway)\n"
        "when {\n"
        "   ! ( context has guardrail_attached )\n"
        "   || context.guardrail_attached == false\n"
        "};"
    )
    hazards = analyze_cedar_hazards("ws-1", stmt)
    assert len(hazards) == 1
    assert hazards[0].attribute == "guardrail_attached"


def test_a_require_rule_still_generates_the_hazardous_shape_on_purpose():
    """The generator is fail-CLOSED and stays that way: `context has X && X == false`
    would be fail-open, so a dropped attribute would silently disable the control. The
    pairing is fail-closed generation PLUS a preflight that names the consequence - so
    this test asserts the generator keeps emitting the shape the analyzer flags.
    """
    rules = [PolicyRule(
        id="1", type=RuleType.REQUIRE, category=RuleCategory.COMPLIANCE,
        target="guardrail_attached", condition="always", value="",
        action=RuleAction.ENFORCE,
    )]
    cedar = rules_to_cedar(rules, "arn:aws:bedrock-agentcore:us-east-1:000000000000:gateway/g")

    assert "!(context has guardrail_attached)" in cedar
    hazards = analyze_cedar_hazards("gen-1", cedar)
    assert len(hazards) == 1, (
        "the generator and the analyzer must stay in agreement; if this fails, one of "
        "them changed without the other"
    )


def test_a_deny_rule_generates_no_hazard():
    rules = [PolicyRule(
        id="1", type=RuleType.DENY, category=RuleCategory.TOOLS,
        target="bash_executor", condition="always", value="",
        action=RuleAction.ENFORCE,
    )]
    cedar = rules_to_cedar(rules, "arn:aws:bedrock-agentcore:us-east-1:000000000000:gateway/g")
    assert analyze_cedar_hazards("gen-2", cedar) == []
