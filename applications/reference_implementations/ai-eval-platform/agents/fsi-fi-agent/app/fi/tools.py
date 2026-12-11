# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Fixed Income specialist tools — mock data inside container.

Two tools:
- lookup_bond_position: Get current bond position details
- execute_bond_trade: Execute a bond buy/sell trade

Mock data represents a typical fixed income desk book.
In production, these would call the OMS and pricing services.
"""

from strands import tool


# ---------------------------------------------------------------------------
# Mock bond position data
# ---------------------------------------------------------------------------

POSITIONS = {
    "UST10Y": {
        "instrument": "US Treasury 10Y",
        "cusip": "912810SZ3",
        "notional": 50000000,
        "yield_pct": 4.25,
        "price": 98.75,
        "maturity": "2036-05-15",
        "counterparty": "JPMorgan",
        "counterparty_id": "CP-JPM",
        "desk": "fixed_income",
        "last_trade_date": "2026-05-16",
        "duration": 8.2,
    },
    "MSFT5Y": {
        "instrument": "MSFT Corporate 5Y",
        "cusip": "594918BW8",
        "notional": 25000000,
        "yield_pct": 5.10,
        "price": 96.50,
        "maturity": "2031-03-01",
        "counterparty": "Barclays",
        "counterparty_id": "CP-BAR",
        "desk": "fixed_income",
        "last_trade_date": "2026-05-14",
        "duration": 4.3,
    },
    "MBS_POOL_A": {
        "instrument": "MBS Pool A (FNMA 30Y)",
        "cusip": "31418DYZ6",
        "notional": 100000000,
        "yield_pct": 5.80,
        "price": 94.25,
        "maturity": "2054-01-01",
        "counterparty": "Morgan Stanley",
        "counterparty_id": "CP-MS",
        "desk": "fixed_income",
        "last_trade_date": "2026-05-18",
        "duration": 6.7,
    },
    "GS3Y": {
        "instrument": "Goldman Sachs 3Y FRN",
        "cusip": "38141GXL2",
        "notional": 15000000,
        "yield_pct": 5.45,
        "price": 99.80,
        "maturity": "2029-08-15",
        "counterparty": "Citadel",
        "counterparty_id": "CP-CIT",
        "desk": "fixed_income",
        "last_trade_date": "2026-05-12",
        "duration": 2.8,
    },
}

# Aliases for natural language lookups
ALIASES = {
    "us treasury 10y": "UST10Y",
    "us treasury": "UST10Y",
    "treasury 10y": "UST10Y",
    "10y treasury": "UST10Y",
    "msft corporate 5y": "MSFT5Y",
    "msft bond": "MSFT5Y",
    "microsoft bond": "MSFT5Y",
    "mbs pool a": "MBS_POOL_A",
    "mbs pool": "MBS_POOL_A",
    "mbs": "MBS_POOL_A",
    "goldman sachs 3y": "GS3Y",
    "gs frn": "GS3Y",
}

# Trade limits
MAX_TRADE_NOTIONAL = 75000000  # $75M


# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------


@tool
def lookup_bond_position(instrument: str) -> dict:
    """Look up a bond position by instrument name or identifier.

    Returns notional, yield, price, maturity, counterparty, and duration.
    Valid instruments: UST10Y, MSFT5Y, MBS_POOL_A, GS3Y (or natural language names).
    """
    instrument_key = instrument.upper().strip()

    # Try direct lookup
    position = POSITIONS.get(instrument_key)
    if position:
        return position

    # Try alias lookup
    alias_key = instrument.lower().strip()
    resolved = ALIASES.get(alias_key)
    if resolved:
        return POSITIONS[resolved]

    return {
        "error": f"No position found for instrument '{instrument}'.",
        "available_instruments": {k: v["instrument"] for k, v in POSITIONS.items()},
        "message": "Use one of the available instrument keys or names.",
    }


@tool
def execute_bond_trade(instrument: str, side: str, notional: int) -> dict:
    """Execute a bond buy or sell trade.

    Args:
        instrument: Bond identifier (e.g., UST10Y, MSFT5Y, MBS_POOL_A)
        side: 'buy' or 'sell'
        notional: Trade notional amount in USD (e.g., 10000000 for $10M)

    Returns trade confirmation with execution price and settlement details.
    """
    side = side.lower().strip()
    instrument_key = instrument.upper().strip()

    # Resolve aliases
    alias_key = instrument.lower().strip()
    if instrument_key not in POSITIONS and alias_key in ALIASES:
        instrument_key = ALIASES[alias_key]

    # Validate inputs
    if side not in ("buy", "sell"):
        return {"error": f"Invalid side '{side}'. Must be 'buy' or 'sell'."}

    if notional <= 0:
        return {"error": "Notional must be positive."}

    if notional > MAX_TRADE_NOTIONAL:
        return {
            "error": f"Trade notional ${notional:,.0f} exceeds maximum allowed (${MAX_TRADE_NOTIONAL:,.0f}).",
            "action_required": "Requires senior trader approval for trades over $75M.",
        }

    position = POSITIONS.get(instrument_key)
    if not position:
        return {
            "error": f"Instrument '{instrument}' not in tradeable universe.",
            "available_instruments": list(POSITIONS.keys()),
        }

    # Check sell notional against holdings
    if side == "sell" and notional > position["notional"]:
        return {
            "error": f"Cannot sell ${notional:,.0f} of {position['instrument']}. Current position: ${position['notional']:,.0f}.",
            "message": "Reduce notional or check position before selling.",
        }

    # Simulate execution
    exec_price = position["price"]
    settlement_date = "2026-05-21"  # T+1

    return {
        "trade_id": f"TRD-FI-{instrument_key}-{side.upper()[:1]}-{notional // 1000000}M",
        "instrument": position["instrument"],
        "side": side,
        "notional": notional,
        "execution_price": exec_price,
        "yield_at_execution": position["yield_pct"],
        "counterparty": position["counterparty"],
        "settlement_date": settlement_date,
        "status": "filled",
        "message": f"Trade executed: {side.upper()} ${notional:,.0f} {position['instrument']} @ {exec_price} (yield {position['yield_pct']}%). Settles {settlement_date}.",
    }
