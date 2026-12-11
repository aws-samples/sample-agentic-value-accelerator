# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Risk specialist tools — mock data inside the container.

Two tools:
- calculate_var: Compute Value-at-Risk for a portfolio
- run_stress_test: Run a stress scenario against a portfolio

Mock data simulates a risk engine. In production these would call the firm's
risk calculation grid (e.g., RiskMetrics, an internal Monte Carlo service).
No secrets or external endpoints are referenced here.
"""


# ---------------------------------------------------------------------------
# Mock portfolio data (used by both tools)
# ---------------------------------------------------------------------------

PORTFOLIO_DATA = {
    "AAPL": {"asset_class": "equity", "notional": 1985000, "volatility_1d": 0.018, "beta": 1.15},
    "TSLA": {"asset_class": "equity", "notional": 961500, "volatility_1d": 0.032, "beta": 1.85},
    "MSFT": {"asset_class": "equity", "notional": 3566000, "volatility_1d": 0.014, "beta": 0.95},
    "NVDA": {"asset_class": "equity", "notional": 2844600, "volatility_1d": 0.028, "beta": 1.65},
    "AMZN": {"asset_class": "equity", "notional": 1186800, "volatility_1d": 0.020, "beta": 1.25},
    "UST10Y": {"asset_class": "fixed_income", "notional": 50000000, "duration": 8.2, "dv01": 41000},
    "MSFT5Y": {"asset_class": "fixed_income", "notional": 25000000, "duration": 4.3, "dv01": 10750},
    "MBS_POOL_A": {"asset_class": "fixed_income", "notional": 100000000, "duration": 6.7, "dv01": 67000},
    "NWS3Y": {"asset_class": "fixed_income", "notional": 15000000, "duration": 2.8, "dv01": 4200},
}

# Stress scenario definitions
STRESS_SCENARIOS = {
    "rate_shock_200bp": {
        "name": "Interest Rate Shock +200bp",
        "description": "Parallel shift of yield curve up 200 basis points",
        "equity_impact_pct": -0.05,  # equities drop 5% on rate shock
        "fi_impact_multiplier": -200,  # multiply DV01 by -200bp
    },
    "equity_crash_20pct": {
        "name": "Equity Market Crash -20%",
        "description": "Broad equity market decline of 20%",
        "equity_impact_pct": -0.20,
        "fi_impact_multiplier": 50,  # flight to quality: bonds rally (rates -50bp)
    },
    "credit_spread_widen": {
        "name": "Credit Spread Widening +150bp",
        "description": "Investment-grade credit spreads widen 150 basis points",
        "equity_impact_pct": -0.08,  # equities drop 8% on credit stress
        "fi_impact_multiplier": -150,  # corporate bonds lose on spread widening
    },
}

# Risk limits
VAR_LIMIT_95_1D = 5000000  # $5M daily VaR limit at 95%
VAR_LIMIT_99_1D = 8000000  # $8M daily VaR limit at 99%

# Confidence level multipliers (normal distribution z-scores)
CONFIDENCE_MULTIPLIERS = {
    "95": 1.645,
    "99": 2.326,
}

# Time horizon scaling (square root of time)
HORIZON_SCALING = {
    "1d": 1.0,
    "5d": 2.236,  # sqrt(5)
    "10d": 3.162,  # sqrt(10)
}


# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------


def calculate_var(portfolio: str, confidence: str, horizon: str) -> dict:
    """Calculate Value-at-Risk for a portfolio.

    Args:
        portfolio: Comma-separated list of assets (e.g., "AAPL,TSLA,MSFT") or "all" for full book
        confidence: Confidence level — "95" or "99" (percent)
        horizon: Time horizon — "1d", "5d", or "10d"

    Returns VaR number, top risk contributors, and whether any limits are breached.
    """
    confidence = str(confidence).strip().replace("%", "")
    horizon = horizon.lower().strip()

    # Validate confidence
    if confidence not in CONFIDENCE_MULTIPLIERS:
        return {"error": f"Invalid confidence level '{confidence}'. Use '95' or '99'."}

    # Validate horizon
    if horizon not in HORIZON_SCALING:
        return {"error": f"Invalid horizon '{horizon}'. Use '1d', '5d', or '10d'."}

    # Resolve portfolio
    if portfolio.lower().strip() == "all":
        assets = list(PORTFOLIO_DATA.keys())
    else:
        assets = [a.strip().upper() for a in portfolio.split(",")]

    # Validate assets
    invalid = [a for a in assets if a not in PORTFOLIO_DATA]
    if invalid:
        return {
            "error": f"Unknown assets: {invalid}",
            "available_assets": list(PORTFOLIO_DATA.keys()),
        }

    # Calculate VaR (simplified parametric approach)
    z_score = CONFIDENCE_MULTIPLIERS[confidence]
    time_scale = HORIZON_SCALING[horizon]

    contributors = []
    total_var = 0.0

    for asset in assets:
        data = PORTFOLIO_DATA[asset]
        notional = data["notional"]

        if data["asset_class"] == "equity":
            # Equity VaR = notional * volatility * z-score * sqrt(t)
            asset_var = notional * data["volatility_1d"] * z_score * time_scale
        else:
            # FI VaR = DV01 * rate_vol_bp * z-score * sqrt(t)
            # Assume 5bp daily rate vol
            rate_vol = 5.0
            asset_var = data["dv01"] * rate_vol * z_score * time_scale

        total_var += asset_var
        contributors.append({
            "asset": asset,
            "asset_class": data["asset_class"],
            "notional": notional,
            "var_contribution": round(asset_var, 2),
        })

    # Sort by contribution (largest first)
    contributors.sort(key=lambda x: x["var_contribution"], reverse=True)

    # Check limits
    limit = VAR_LIMIT_95_1D if confidence == "95" else VAR_LIMIT_99_1D
    # Scale limit by horizon
    scaled_limit = limit * time_scale
    breach = total_var > scaled_limit

    return {
        "portfolio": assets,
        "confidence_level": f"{confidence}%",
        "time_horizon": horizon,
        "var_amount": round(total_var, 2),
        "var_formatted": f"${total_var:,.0f}",
        "limit": round(scaled_limit, 2),
        "limit_formatted": f"${scaled_limit:,.0f}",
        "breach": breach,
        "breach_amount": round(total_var - scaled_limit, 2) if breach else 0,
        "top_contributors": contributors[:5],
        "message": (
            f"{'LIMIT BREACH: ' if breach else ''}VaR({confidence}%, {horizon}) = ${total_var:,.0f} "
            f"{'exceeds' if breach else 'within'} limit of ${scaled_limit:,.0f}"
        ),
    }


def run_stress_test(portfolio: str, scenario: str) -> dict:
    """Run a stress test scenario against a portfolio.

    Args:
        portfolio: Comma-separated list of assets (e.g., "AAPL,UST10Y") or "all" for full book
        scenario: Scenario name — "rate_shock_200bp", "equity_crash_20pct", or "credit_spread_widen"

    Returns P&L impact per asset, total impact, and any limit breaches.
    """
    scenario = scenario.lower().strip()

    # Validate scenario
    if scenario not in STRESS_SCENARIOS:
        return {
            "error": f"Unknown scenario '{scenario}'.",
            "available_scenarios": {k: v["name"] for k, v in STRESS_SCENARIOS.items()},
        }

    scenario_def = STRESS_SCENARIOS[scenario]

    # Resolve portfolio
    if portfolio.lower().strip() == "all":
        assets = list(PORTFOLIO_DATA.keys())
    else:
        assets = [a.strip().upper() for a in portfolio.split(",")]

    # Validate assets
    invalid = [a for a in assets if a not in PORTFOLIO_DATA]
    if invalid:
        return {
            "error": f"Unknown assets: {invalid}",
            "available_assets": list(PORTFOLIO_DATA.keys()),
        }

    # Calculate stress P&L
    impacts = []
    total_pnl = 0.0

    for asset in assets:
        data = PORTFOLIO_DATA[asset]
        notional = data["notional"]

        if data["asset_class"] == "equity":
            pnl = notional * scenario_def["equity_impact_pct"]
        else:
            # FI impact = DV01 * bp_move
            pnl = data["dv01"] * scenario_def["fi_impact_multiplier"]

        total_pnl += pnl
        impacts.append({
            "asset": asset,
            "asset_class": data["asset_class"],
            "notional": notional,
            "pnl_impact": round(pnl, 2),
            "pnl_formatted": f"${pnl:,.0f}",
        })

    # Sort by impact (worst first)
    impacts.sort(key=lambda x: x["pnl_impact"])

    # Check stress limit (2x daily VaR limit)
    stress_limit = -VAR_LIMIT_99_1D * 2  # negative = loss
    breach = total_pnl < stress_limit

    return {
        "scenario": scenario_def["name"],
        "scenario_description": scenario_def["description"],
        "portfolio": assets,
        "total_pnl": round(total_pnl, 2),
        "total_pnl_formatted": f"${total_pnl:,.0f}",
        "stress_limit": stress_limit,
        "stress_limit_formatted": f"${stress_limit:,.0f}",
        "breach": breach,
        "breach_amount": round(total_pnl - stress_limit, 2) if breach else 0,
        "asset_impacts": impacts,
        "worst_hit": impacts[0]["asset"] if impacts else None,
        "message": (
            f"{'STRESS LIMIT BREACH: ' if breach else ''}Scenario '{scenario_def['name']}' -> "
            f"Total P&L impact: ${total_pnl:,.0f} "
            f"{'exceeds' if breach else 'within'} stress limit of ${stress_limit:,.0f}"
        ),
    }
