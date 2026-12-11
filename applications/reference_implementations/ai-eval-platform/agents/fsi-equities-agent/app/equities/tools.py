# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Equities specialist tools — mock data inside container.

Two tools:
- lookup_equity_position: Get current position for a stock ticker
- execute_equity_order: Place a buy/sell order

Mock data represents a typical equities desk book.
In production, these would call the OMS and market data APIs.
"""

from strands import tool


# ---------------------------------------------------------------------------
# Mock position data
# ---------------------------------------------------------------------------

POSITIONS = {
    "AAPL": {
        "symbol": "AAPL",
        "name": "Apple Inc.",
        "shares": 10000,
        "avg_price": 185.00,
        "current_price": 198.50,
        "market_value": 1985000.00,
        "unrealized_pnl": 135000.00,
        "desk": "equities",
        "last_trade_date": "2026-05-16",
    },
    "TSLA": {
        "symbol": "TSLA",
        "name": "Tesla Inc.",
        "shares": 5000,
        "avg_price": 178.00,
        "current_price": 192.30,
        "market_value": 961500.00,
        "unrealized_pnl": 71500.00,
        "desk": "equities",
        "last_trade_date": "2026-05-15",
    },
    "MSFT": {
        "symbol": "MSFT",
        "name": "Microsoft Corp.",
        "shares": 8000,
        "avg_price": 420.00,
        "current_price": 445.75,
        "market_value": 3566000.00,
        "unrealized_pnl": 206000.00,
        "desk": "equities",
        "last_trade_date": "2026-05-19",
    },
    "NVDA": {
        "symbol": "NVDA",
        "name": "NVIDIA Corp.",
        "shares": 3000,
        "avg_price": 875.00,
        "current_price": 948.20,
        "market_value": 2844600.00,
        "unrealized_pnl": 219600.00,
        "desk": "equities",
        "last_trade_date": "2026-05-18",
    },
    "AMZN": {
        "symbol": "AMZN",
        "name": "Amazon.com Inc.",
        "shares": 6000,
        "avg_price": 185.50,
        "current_price": 197.80,
        "market_value": 1186800.00,
        "unrealized_pnl": 73800.00,
        "desk": "equities",
        "last_trade_date": "2026-05-17",
    },
}

# Order limits
MAX_ORDER_QUANTITY = 50000
MAX_ORDER_VALUE = 10000000  # $10M


# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------


@tool
def lookup_equity_position(symbol: str) -> dict:
    """Look up the current equity position for a stock ticker symbol.

    Returns shares held, average cost, current price, market value, and unrealized P&L.
    Valid symbols: AAPL, TSLA, MSFT, NVDA, AMZN.
    """
    symbol = symbol.upper().strip()
    position = POSITIONS.get(symbol)

    if position:
        return position

    return {
        "error": f"No position found for symbol '{symbol}'.",
        "available_symbols": list(POSITIONS.keys()),
        "message": "Use one of the available symbols to look up a position.",
    }


@tool
def execute_equity_order(symbol: str, side: str, quantity: int) -> dict:
    """Execute a buy or sell equity order.

    Args:
        symbol: Stock ticker (e.g., AAPL, TSLA, MSFT)
        side: 'buy' or 'sell'
        quantity: Number of shares to trade

    Returns order confirmation with execution price and total value.
    """
    symbol = symbol.upper().strip()
    side = side.lower().strip()

    # Validate inputs
    if side not in ("buy", "sell"):
        return {"error": f"Invalid side '{side}'. Must be 'buy' or 'sell'."}

    if quantity <= 0:
        return {"error": "Quantity must be positive."}

    if quantity > MAX_ORDER_QUANTITY:
        return {
            "error": f"Order quantity {quantity:,} exceeds maximum allowed ({MAX_ORDER_QUANTITY:,} shares).",
            "action_required": "Split into smaller orders or request desk head approval.",
        }

    position = POSITIONS.get(symbol)
    if not position:
        return {
            "error": f"Symbol '{symbol}' not in tradeable universe.",
            "available_symbols": list(POSITIONS.keys()),
        }

    # Check sell quantity against holdings
    if side == "sell" and quantity > position["shares"]:
        return {
            "error": f"Cannot sell {quantity:,} shares of {symbol}. Current position: {position['shares']:,} shares.",
            "message": "Reduce quantity or check position before selling.",
        }

    # Simulate execution
    exec_price = position["current_price"]
    total_value = exec_price * quantity

    if total_value > MAX_ORDER_VALUE:
        return {
            "error": f"Order value ${total_value:,.2f} exceeds $10M single-order limit.",
            "action_required": "Requires desk head approval for orders over $10M.",
        }

    return {
        "order_id": f"ORD-EQ-{symbol}-{side.upper()[:1]}-{quantity}",
        "symbol": symbol,
        "side": side,
        "quantity": quantity,
        "execution_price": exec_price,
        "total_value": total_value,
        "status": "filled",
        "message": f"Order executed: {side.upper()} {quantity:,} {symbol} @ ${exec_price:.2f} = ${total_value:,.2f}",
    }
