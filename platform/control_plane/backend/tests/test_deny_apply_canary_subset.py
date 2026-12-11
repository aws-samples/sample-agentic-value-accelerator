"""`only_roles`: the canary subset on the model-deny apply arm.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THIS EXISTS
══════════════════════════════════════════════════════════════════════════════════════════

Before this, the apply arm wrote to EVERY in-plan role or to none. Measured on this account
that is ten roles in one call. So the safest possible first use of a brand-new
identity-layer write -- one role, observe, then widen -- was unreachable through the
product, and the only way to do it was raw `aws iam put-role-policy`, which bypasses the
idempotency check, the refusal list and the audit record. That is most of what makes this a
control rather than a command.

══════════════════════════════════════════════════════════════════════════════════════════
THE TWO PROPERTIES THAT MAKE IT SAFE
══════════════════════════════════════════════════════════════════════════════════════════

1. **APPLIED AFTER EXCLUSIONS.** Naming an excluded role must not resurrect it. The
   exclusions are capability and self-sealing facts (`outside_write_grant`, `never_deny`),
   so a caller cannot opt into writing a role this deployment is not permitted to write, or
   into denying the evaluation probe role that would then be unable to produce the verdict
   that clears the denial.

2. **AN UNKNOWN NAME REFUSES THE WHOLE APPLY.** Writing the subset that matched and
   dropping the rest is the partial-apply-reads-as-complete failure this module guards
   elsewhere -- and the likeliest cause of an unknown name is a plan the estate has moved
   under, which is exactly what `idempotency_key` exists to catch.

Excluded-by-subset roles are reported as `skipped`, not dropped, so the outcome count still
reconciles with the plan's target count. A role that VANISHES between plan and result is how
a partial apply reads as a complete one.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from models.govern_model_enforcement import (  # noqa: E402
    ApplyRefusal,
    ModelDenyApplyRequest,
)

SVC = (
    Path(__file__).resolve().parents[1]
    / "src" / "services" / "govern_model_enforcement_service.py"
)
ROUTE = (
    Path(__file__).resolve().parents[1]
    / "src" / "api" / "routes" / "govern_model_enforcement.py"
)


def _code(path: Path) -> str:
    """Source with docstrings and full-line comments stripped.

    Required in both directions here: the implementation's comments QUOTE the strings this
    file asserts are absent (they explain why a bare string would be wrong), so a raw-source
    check would be satisfied by the prose describing the defect.
    """
    import re

    src = path.read_text(encoding="utf-8")
    src = re.sub(r'"""[\s\S]*?"""', "", src)
    return "\n".join(
        line for line in src.splitlines() if not line.strip().startswith("#")
    )


# ───────────────────────────── the request contract ─────────────────────────────


def test_only_roles_defaults_to_None_meaning_every_in_plan_role():
    """The default must preserve the previous behaviour exactly.

    `None` and `[]` are different: `[]` would be "write to no roles", which is a silent
    no-op dressed as a successful apply. A default of `None` keeps every existing caller
    writing the full set.
    """
    req = ModelDenyApplyRequest(rule="gate_verdict_fail", reason="a sufficiently long reason here")
    assert req.only_roles is None
    assert req.dry_run is True, "dry_run must still default TRUE"


def test_an_empty_list_is_distinguishable_from_None():
    """`[]` is accepted by the schema but means something different from `None`.

    Pinned so a future refactor cannot collapse them into a falsy check -- `if not
    only_roles` would treat an explicit empty subset as "write everything", which is the
    inversion most likely to be written by accident.
    """
    req = ModelDenyApplyRequest(
        rule="gate_verdict_fail", reason="a sufficiently long reason here", only_roles=[],
    )
    assert req.only_roles == []
    assert req.only_roles is not None


def test_the_refusal_code_exists_and_is_named_for_the_cause():
    assert ApplyRefusal.CANARY_ROLES_NOT_IN_PLAN.value == "canary_roles_not_in_plan"


# ───────────────────────────── the service contract ─────────────────────────────


def test_the_subset_is_applied_AFTER_exclusions():
    """Naming an excluded role must not resurrect it.

    Asserted on ORDER in the source: the exclusion filter that produces `target_roles` must
    run before the `only_roles` narrowing, or a caller could opt into writing a role the
    deployment has no grant for.
    """
    code = _code(SVC)
    apply_body = code[code.index("def apply("):]
    excl = apply_body.index("target_roles = [t.role for t in estimate.targets if t.excluded_reason is None]")
    narrow = apply_body.index("if only_roles is not None:")
    assert excl < narrow, (
        "only_roles is being applied before the exclusion filter, so a caller could name a "
        "role this deployment is not permitted to write"
    )


def test_an_unknown_role_refuses_rather_than_being_skipped():
    """The whole apply must refuse, not quietly write the subset that matched."""
    code = _code(SVC)
    assert "canary_unknown" in code
    assert "CANARY_ROLES_NOT_IN_PLAN" in code, (
        "an unknown canary role must produce the named refusal"
    )
    # And the narrowing must be guarded by there being no unknowns, so a partial match
    # cannot proceed.
    assert "if not canary_unknown:" in code


def test_subset_excluded_roles_are_reported_as_skipped_not_dropped():
    """The outcome count must still reconcile with the plan's target count.

    A role that disappears between plan and result is how a partial apply reads as a
    complete one, which is the failure this module has already corrected once.
    """
    code = _code(SVC)
    assert 'not_in_canary_subset' in code, (
        "roles excluded by the canary subset must carry an explicit exclusion reason so "
        "they still appear in the outcome list"
    )
    # `skipped` must be recomputed after the reason is stamped, or the newly-excluded roles
    # are absent from it.
    narrow = code[code.index("if only_roles is not None:"):]
    stamp = narrow.index("not_in_canary_subset")
    recompute = narrow.index("skipped = [t for t in estimate.targets if t.excluded_reason is not None]")
    assert stamp < recompute, "skipped must be recomputed after the subset reason is stamped"


def test_the_refusal_is_a_tuple_matching_apply_refusals_shape():
    """A bare string would iterate its characters into the refusal-code list.

    `apply_refusals` returns `(code, detail)` pairs and the caller unpacks
    `[c for c, _ in refusals]`. The first version of this change appended a plain string,
    which type-checks fine and would have published 24 single-character refusal codes.
    """
    code = _code(SVC)
    seg = code[code.index("if canary_unknown:"):]
    seg = seg[: seg.index("if refusals:")]
    assert "ApplyRefusal.CANARY_ROLES_NOT_IN_PLAN.value" in seg, (
        "the refusal must be appended as a (code, detail) tuple using the enum value"
    )
    # A detail sentence must accompany it -- a code with no explanation is what the
    # refusal_detail list exists to prevent.
    assert "only_roles names" in seg


def test_the_route_passes_only_roles_through():
    """A parameter the route drops is a silent full-estate write.

    This is the failure mode that matters most: the caller asks for one role, the route
    omits the argument, and ten roles get written while the response says what was asked
    for.
    """
    code = _code(ROUTE)
    apply_call = code[code.index("def post_model_deny_apply"):]
    assert "only_roles=body.only_roles" in apply_call, (
        "the route must forward only_roles, or a canary request writes the whole estate"
    )
