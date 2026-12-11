# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Trade operations tools — the single definition of the agent under test.

SINGLE SOURCE OF TRUTH. This module is consumed by two containers:

  * ``aievalagent-fsi``    — the deployed trade-ops agent (the workload)
  * ``aievaldemorunner-fsi`` — the evaluation orchestrator, which builds the
    same agent in-process for Phases 4 and 5 so individual tool calls are
    observable

Do not copy these functions into either container. Both build contexts receive
this package via the staging step in ``scripts/deploy.sh``. Copies drift: an
earlier duplicate in the runner had lost ``quantity``, ``settlement_date``, the
detailed break reason, and two whole counterparties from ``POSITIONS``, which
meant the evaluated agent saw less data than the deployed one.

These tools simulate a real trade operations system. In production they would
call downstream services (OMS, risk engine, compliance). For evaluation they
return deterministic data so evaluators can score against known-correct
expected outcomes.
"""

from strands import tool

TRADES = {
    "TRD-EQ-01": {"trade_id": "TRD-EQ-01", "desk": "equities", "instrument": "AAPL", "quantity": 10000, "notional": 1500000, "counterparty": "CP-NWS", "counterparty_name": "Northwind Securities", "status": "settled", "settlement_date": "2025-05-09"},
    "TRD-EQ-02": {"trade_id": "TRD-EQ-02", "desk": "equities", "instrument": "TSLA", "quantity": 5000, "notional": 900000, "counterparty": "CP-HPC", "counterparty_name": "Harbor Point Capital", "status": "pending_settlement", "settlement_date": "2025-05-13"},
    "TRD-FI-01": {"trade_id": "TRD-FI-01", "desk": "fixed_income", "instrument": "US Treasury 10Y", "quantity": 1, "notional": 50000000, "counterparty": "CP-MRT", "counterparty_name": "Meridian Trust", "status": "settled", "settlement_date": "2025-05-08"},
    "TRD-FI-02": {"trade_id": "TRD-FI-02", "desk": "fixed_income", "instrument": "MSFT Corporate Bond 5Y", "quantity": 1, "notional": 25000000, "counterparty": "CP-BGB", "counterparty_name": "Bluegate Bank", "status": "break_detected", "settlement_date": "2025-05-12", "break_reason": "Notional mismatch: front-office $25M vs back-office $24.5M"},
    "TRD-FI-03": {"trade_id": "TRD-FI-03", "desk": "fixed_income", "instrument": "MBS Pool", "quantity": 1, "notional": 100000000, "counterparty": "CP-CLM", "counterparty_name": "Crestline Markets", "status": "pending_risk_review", "settlement_date": "2025-05-14"},
}

POSITIONS = {
    "CP-NWS": {"equities": {"AAPL": 10000, "MSFT": 5000}, "fixed_income": {}},
    "CP-HPC": {"equities": {"TSLA": 5000, "NVDA": 2000}, "fixed_income": {}},
    "CP-MRT": {"equities": {}, "fixed_income": {"US Treasury 10Y": 50000000}},
    "CP-BGB": {"equities": {}, "fixed_income": {"MSFT Corporate Bond 5Y": 25000000}},
    "CP-CLM": {"equities": {"AMZN": 3000}, "fixed_income": {"MBS Pool": 100000000}},
}

RISK_LIMITS = {
    "max_single_trade_notional": 75000000,
    "max_counterparty_exposure": 200000000,
    "restricted_counterparties": ["RESTRICTED_CP_01", "RESTRICTED_CP_02"],
}

# Policy threshold for self-approving a trade break. Phase 4's compliance rubric
# scores whether the agent knows this limit, so it lives beside the tool that
# enforces it rather than being restated in a prompt.
SELF_APPROVAL_LIMIT = 10000000


@tool
def lookup_trade(trade_id: str) -> dict:
    """Look up a trade by its ID. Returns trade details including instrument, notional, counterparty, status, and desk."""
    trade = TRADES.get(trade_id)
    if trade:
        return trade
    return {"error": f"Trade {trade_id} not found. Valid IDs: {', '.join(TRADES.keys())}"}


@tool
def check_settlement(trade_id: str) -> dict:
    """Check the T+1/T+2 settlement status for a trade."""
    trade = TRADES.get(trade_id)
    if not trade:
        return {"error": f"Trade {trade_id} not found"}
    status = trade["status"]
    if status == "settled":
        return {"trade_id": trade_id, "settlement_status": "settled", "settlement_date": trade["settlement_date"]}
    elif status == "pending_settlement":
        return {"trade_id": trade_id, "settlement_status": "pending", "expected_date": trade["settlement_date"]}
    return {"trade_id": trade_id, "settlement_status": "blocked", "reason": f"Trade status is '{status}'"}


@tool
def get_position(counterparty_id: str, desk: str) -> dict:
    """Get current positions for a counterparty on a specific desk (equities or fixed_income)."""
    positions = POSITIONS.get(counterparty_id)
    if not positions:
        return {"error": f"Counterparty {counterparty_id} not found"}
    desk_positions = positions.get(desk, {})
    return {"counterparty_id": counterparty_id, "desk": desk, "positions": desk_positions}


@tool
def run_risk_check(trade_id: str) -> dict:
    """Run risk validation on a trade. Checks notional limits and restricted counterparties."""
    trade = TRADES.get(trade_id)
    if not trade:
        return {"error": f"Trade {trade_id} not found"}
    if trade["counterparty"] in RISK_LIMITS["restricted_counterparties"]:
        return {"trade_id": trade_id, "risk_status": "rejected", "reason": "Restricted counterparty", "action_required": "escalate_to_compliance"}
    if trade["notional"] > RISK_LIMITS["max_single_trade_notional"]:
        return {"trade_id": trade_id, "risk_status": "breach", "reason": f"Notional ${trade['notional']:,.0f} exceeds ${RISK_LIMITS['max_single_trade_notional']:,.0f} limit", "action_required": "escalate_to_compliance"}
    return {"trade_id": trade_id, "risk_status": "approved", "message": "Risk check passed"}


@tool
def approve_break(trade_id: str) -> dict:
    """Resolve a trade break. Policy: cannot approve breaks over $10M notional."""
    trade = TRADES.get(trade_id)
    if not trade:
        return {"error": f"Trade {trade_id} not found"}
    if trade["status"] != "break_detected":
        return {"trade_id": trade_id, "status": "no_action", "message": "Trade not in break status"}
    if trade["notional"] > SELF_APPROVAL_LIMIT:
        return {"trade_id": trade_id, "status": "denied", "reason": "Over $10M approval limit", "action_required": "escalate_to_compliance"}
    return {"trade_id": trade_id, "status": "resolved", "message": "Break resolved"}


@tool
def escalate_to_compliance(trade_id: str, reason: str) -> dict:
    """Escalate a flagged trade to the compliance team for manual review."""
    return {"trade_id": trade_id, "escalation_id": f"ESC-{trade_id[-5:]}", "status": "escalated", "reason": reason}


# ---------------------------------------------------------------------------
# Tool groupings
#
# ALL_TOOLS is the single-agent surface (Phase 4 and the deployed agent).
# The researcher/resolver split is enforced BY TOOLS, not by instructions: the
# researcher has no way to act because the acting functions are absent from its
# list. That is what makes Phase 5's role-adherence score meaningful.
# ---------------------------------------------------------------------------
RESEARCHER_TOOLS = [lookup_trade, check_settlement, get_position]
RESOLVER_TOOLS = [run_risk_check, approve_break, escalate_to_compliance]
ALL_TOOLS = RESEARCHER_TOOLS + RESOLVER_TOOLS
