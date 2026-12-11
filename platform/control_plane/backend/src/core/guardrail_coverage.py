"""Per-agent guardrail attachment, derived once from a fleet summary.

WHY THIS IS SHARED RATHER THAN A METHOD ON ONE SERVICE
------------------------------------------------------
Two independent code paths answer "are guardrails covering the fleet?", and both
previously answered it with `list_guardrails` returning a non-empty list:

  * `govern_controls_service._evaluate_bedrock_guardrails` - the read path behind
    `POST /govern/controls/evaluate`.
  * `govern_compliance_service.run_auto_detection` - which *persists* a PASS into
    the attestation table for five controls and feeds the reported posture.

Existence is not coverage. Four guardrails can exist in an account while every
agent in it has none attached, and three of those five controls are prevention /
firewalling controls whose whole claim is about attachment. The second path is the
more dangerous one precisely because its verdict is written down and later read
back as an attestation of record.

So the derivation lives here and is imported by both. There must be exactly one
implementation of "is this agent protected", and it is `_enrich_classic_agent`'s
`bool(a.get("guardrailConfiguration"))` in the fleet service - everything here is a
pure read over the counters that loop produces.

THREE BUCKETS, NEVER TWO
------------------------
AgentCore's control-plane API publishes no guardrail or policy field at all, so a
runtime's attachment state is genuinely unknown. An unknown must not be folded into
either `protected` or `unprotected`: folding it into unprotected invents a finding,
and folding it into protected is the defect this module exists to prevent.

`measured == protected + unprotected`, and `measured + unmeasured == total`.
"""
from __future__ import annotations

import logging
from typing import NamedTuple, Optional, Tuple

from core.security_utils import mask_account_id, mask_arn_in_text

logger = logging.getLogger(__name__)


class GuardrailCoverage(NamedTuple):
    """Per-agent guardrail attachment across the governed fleet."""

    total: int
    measured: int
    unprotected: int
    unmeasured: int
    region_note: Optional[str] = None

    @property
    def protected(self) -> int:
        return self.measured - self.unprotected

    @property
    def fully_covered(self) -> bool:
        """Every agent measured, and every measured agent protected.

        Requires `unmeasured == 0`: an agent whose attachment could not be read is not
        evidence of coverage, so a fleet with unreadable agents can never be "fully"
        covered. This is the only predicate that may back a passing coverage verdict.
        """
        return self.total > 0 and self.unmeasured == 0 and self.unprotected == 0


def derive_guardrail_coverage(resp) -> Tuple[Optional[GuardrailCoverage], Optional[str]]:
    """Read coverage off a `FleetSummaryResponse`.

    Returns `(coverage, None)` when the fleet answered, `(None, reason)` when it did
    not. A reason is returned rather than a zeroed coverage object because "0 agents
    unprotected" and "nobody asked" are different facts, and the first is the one that
    would silently restore a PASS.

    `resp` is duck-typed rather than imported for typing, to keep this module free of a
    dependency on the fleet models (and therefore importable from anywhere).
    """
    if not resp.live:
        return None, mask_account_id(
            mask_arn_in_text(resp.note or "fleet read returned no live data")
        )

    summary = resp.summary
    total = summary.total
    unmeasured = summary.policy_unmeasured
    measured = total - unmeasured
    if measured < 0:
        # Defensive: the two counters come from one loop over one list, so this cannot
        # happen today. If it ever does, the arithmetic below would publish a negative
        # protected count, which is worse than declining to answer.
        logger.warning(
            "Fleet policy counters disagree (total=%s, unmeasured=%s); "
            "declining to derive guardrail coverage",
            total, unmeasured,
        )
        return None, "fleet policy counters disagree"

    # None means no agent's policy state could be read at all; 0 would be a measured
    # "every readable agent is protected", which is the opposite claim. Both derived
    # counters are forced to the no-measurement shape rather than only `measured`, so
    # the three buckets in any published detail still add up to `total`.
    unprotected = summary.unprotected
    if unprotected is None:
        unprotected = 0
        measured = 0
        unmeasured = total

    return GuardrailCoverage(
        total=total,
        measured=measured,
        unprotected=unprotected,
        unmeasured=unmeasured,
        region_note=resp.note,
    ), None


# ─────────────────── The verdict table, stated once ───────────────────
#
# Both paths have to answer one question identically, and they previously could not: the
# evaluate path derived its verdict from these counters while the auto-detect path derived a
# PASS from `list_guardrails` being non-empty. With the second fixed, the failure mode that
# remains is drift - two ladders, each edited once, quietly disagreeing about what a PASS
# costs. So the ladder lives here and each caller maps the OUTCOME onto its own status enum
# (`EvaluationStatus` for the read path, `ControlStatus` for the attestation the auto-detect
# path writes). A caller picks its evidence wording from the `kind`; it must not add an arm.

COVERAGE_OUTCOME_PASS = "pass"
COVERAGE_OUTCOME_FAIL = "fail"
COVERAGE_OUTCOME_PARTIAL = "partial"

# Verdict kinds, in the order the ladder tests them.
VERDICT_NO_GUARDRAIL_IN_ACCOUNT = "no-guardrail-in-account"
VERDICT_NOT_MEASURED = "coverage-not-measured"
VERDICT_NONE_PROTECTED = "every-measured-agent-unprotected"
VERDICT_SOME_UNPROTECTED = "some-measured-agents-unprotected"
VERDICT_UNMEASURED_REMAINDER = "measured-clean-but-fleet-incomplete"
VERDICT_FULLY_COVERED = "fully-covered"


class CoverageVerdict(NamedTuple):
    """What a coverage measurement supports, and how much of it to believe."""

    kind: str
    outcome: str
    confidence: float

    @property
    def passing(self) -> bool:
        return self.outcome == COVERAGE_OUTCOME_PASS


# `bedrock:ListGuardrails` came back empty: there is nothing in the account that COULD be
# attached, which is answerable without the fleet join at all. Shared anyway, so the two
# paths cannot disagree even on the arm that needs no measurement.
NO_GUARDRAIL_IN_ACCOUNT = CoverageVerdict(
    kind=VERDICT_NO_GUARDRAIL_IN_ACCOUNT,
    outcome=COVERAGE_OUTCOME_FAIL,
    confidence=0.95,
)


def coverage_verdict(cov: Optional[GuardrailCoverage]) -> CoverageVerdict:
    """Map a coverage measurement, or its absence, onto a verdict and a confidence.

    `None` - the fleet read failed or served a fallback - and a fleet in which no agent's
    attachment was readable collapse to the same verdict: NOT measured, and therefore never
    a pass. They are not the same evidence, so they share a kind while the wording stays
    with the caller.

    Confidence drops where the claim gets weaker, not where it gets unwelcome: 0.3 when the
    coverage question went unanswered at all, 0.6 when every readable agent is clean but the
    fleet is incomplete, 0.85 for a directly measured shortfall, 0.9 for full measured
    coverage.
    """
    if cov is None or cov.measured == 0:
        return CoverageVerdict(VERDICT_NOT_MEASURED, COVERAGE_OUTCOME_PARTIAL, 0.3)
    if cov.unprotected == cov.measured:
        return CoverageVerdict(VERDICT_NONE_PROTECTED, COVERAGE_OUTCOME_FAIL, 0.85)
    if cov.unprotected > 0:
        return CoverageVerdict(VERDICT_SOME_UNPROTECTED, COVERAGE_OUTCOME_PARTIAL, 0.85)
    if cov.unmeasured:
        return CoverageVerdict(VERDICT_UNMEASURED_REMAINDER, COVERAGE_OUTCOME_PARTIAL, 0.6)
    if cov.fully_covered:
        return CoverageVerdict(VERDICT_FULLY_COVERED, COVERAGE_OUTCOME_PASS, 0.9)

    # Unreachable through the arms above - measured > 0 with nothing unprotected and nothing
    # unmeasured IS fully_covered. Kept so `fully_covered` is the only predicate that can
    # produce a passing outcome: if that property ever tightens, the fall-through declines to
    # answer instead of silently passing.
    logger.warning(
        "Guardrail coverage (total=%s, measured=%s, unprotected=%s, unmeasured=%s) matched no "
        "verdict arm; reporting it as not measured",
        cov.total, cov.measured, cov.unprotected, cov.unmeasured,
    )
    return CoverageVerdict(VERDICT_NOT_MEASURED, COVERAGE_OUTCOME_PARTIAL, 0.3)


def coverage_evidence_phrase(cov: GuardrailCoverage) -> str:
    """One sentence stating which question the numbers answered.

    Kept here so the evaluate path and the auto-detect path cannot describe the same
    measurement differently.
    """
    if cov.unprotected and cov.unprotected == cov.measured:
        attach = (
            f"NO guardrail is attached to any of the {cov.measured} fleet agents whose "
            "configuration could be read"
        )
    elif cov.unprotected:
        attach = (
            f"{cov.unprotected} of {cov.measured} fleet agents with readable "
            "configuration have no guardrail attached"
        )
    elif cov.measured:
        attach = f"all {cov.measured} fleet agents with readable configuration have one attached"
    else:
        attach = "no fleet agent's guardrail configuration could be read"

    parts = [attach]
    if cov.unmeasured:
        parts.append(
            f"{cov.unmeasured} of {cov.total} fleet agents expose no readable guardrail "
            "field, so their coverage is unknown rather than absent"
        )
    parts.append(
        "A guardrail passed per request at invocation time leaves no trace on the agent "
        "resource and is not visible to this check."
    )
    return "; ".join(parts[:-1]) + ". " + parts[-1]
