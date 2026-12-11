"""A failure to EVALUATE must never render as "nothing to do".

WHAT WAS WRONG, measured 2026-11-13. `approval_policy_engine._load_active_policies`
returned a bare list, and it returned `[]` for three unrelated situations:

  1. the approval-policies table is not provisioned,
  2. the DynamoDB scan raised a `ClientError`,
  3. there genuinely is no matching active policy.

`evaluate()` could not tell them apart, so all three fell through to a single
`PolicyVerdict(mode=MODE_AUTO_APPROVE)`. Two consequences:

* **A DynamoDB blip silently disabled the approval gate.** Every registration
  auto-approved, and the result was byte-identical to an estate with no policies authored.
* **An unmatched policy was indistinguishable from an approval.** "Auto-approved because
  policy `prod-allow` permits it" and "auto-approved because no rule mentions this
  resource kind" were the same mode with no way to tell which. The measured instance: a
  model self-approved and the recorded approval carried `policy_id: ""`.

THE FIX IS SHAPED BY THE CALL SITES, which is why it is a mode rather than a flag. All six
consumers are `"APPROVED" if verdict.mode == MODE_AUTO_APPROVE else "PENDING_APPROVAL"`, so
a new `MODE_UNDETERMINED` routes an unreadable store to human approval with **no call-site
change**. The fail-closed behaviour comes from the value being honest. A flag would have
repeated this module's own history: `policy_id` already carried the gap/approval
distinction and nothing read it.

NOT A GLOBAL FAIL-CLOSED, deliberately. An unmatched policy still auto-approves — making
it block would turn a governance gap into an outage. What changed is that the record now
says which case it was.
"""

from __future__ import annotations

from typing import Any, Dict, List, Tuple

import pytest

from services import approval_policy_engine as policy


def _stub_loader(monkeypatch, policies: List[Dict[str, Any]], read_ok: bool, why: str = ""):
    monkeypatch.setattr(
        policy, "_load_active_policies", lambda: (policies, read_ok, why)
    )


# ───────────────────── the three outcomes are distinguishable ─────────────────────

def test_an_unreadable_policy_store_does_NOT_auto_approve(monkeypatch) -> None:
    """The defect: a ClientError on the scan approved everything."""
    _stub_loader(monkeypatch, [], False, "the table could not be read (ThrottlingException)")
    v = policy.evaluate("agent", "my-agent", "register")

    assert v.mode != policy.MODE_AUTO_APPROVE, (
        "an unreadable policy store must not produce an approval"
    )
    assert v.policy_read_ok is False
    assert v.governed is False
    # The reason must say it is neither an approval nor a measured absence, because those
    # are the two things a reader would otherwise assume.
    assert "NOT an approval" in v.reason
    assert "ThrottlingException" in v.reason


def test_an_unreadable_store_traverses_ALL_THREE_call_site_branches(monkeypatch) -> None:
    """THE TEST THAT CAUGHT A BUG IN THIS FIX. Not status alone — the enqueue too.

    The first version of this fix returned a bespoke `MODE_UNDETERMINED`, and this test
    only reproduced the SECOND of the three comparisons every call site makes. It passed,
    and the change was still broken: a fourth mode satisfies

        if verdict.mode == MODE_DENY            -> not refused, correct
        ... == MODE_AUTO_APPROVE                -> PENDING_APPROVAL, correct

    and fails

        if verdict.mode == MODE_REQUIRE_APPROVAL -> enqueue_approval() NEVER RUNS

    leaving a record marked pending with no queue row behind it — permanently stuck, and
    worse than the auto-approve it replaced. So all three branches are evaluated here,
    exactly as the routes express them.
    """
    _stub_loader(monkeypatch, [], False, "not provisioned")
    v = policy.evaluate("mcp", "srv-1", "register")

    refused = v.mode == policy.MODE_DENY
    final_status = "APPROVED" if v.mode == policy.MODE_AUTO_APPROVE else "PENDING_APPROVAL"
    would_enqueue = v.mode == policy.MODE_REQUIRE_APPROVAL

    assert refused is False, "an unreadable gate should queue, not hard-refuse"
    assert final_status == "PENDING_APPROVAL"
    assert would_enqueue is True, (
        "the approval row must actually be ENQUEUED. A mode that lands on "
        "PENDING_APPROVAL without enqueueing leaves the resource stuck with nothing for a "
        "human to approve."
    )


def test_an_unreadable_gate_requires_ADMIN_rather_than_the_default_role(monkeypatch) -> None:
    """No rule authorised this, so an unevaluated gate is not grounds for a lower bar."""
    _stub_loader(monkeypatch, [], False, "not provisioned")
    v = policy.evaluate("agent", "a", "register")
    assert v.required_role == "ADMIN"


def test_there_is_no_fourth_mode_for_a_call_site_to_mishandle() -> None:
    """Pins the design decision, because the obvious implementation is the broken one.

    Any new mode constant is an unhandled state at six equality-comparing call sites.
    """
    modes = {
        v for k, v in vars(policy).items()
        if k.startswith("MODE_") and isinstance(v, str)
    }
    assert modes == {
        policy.MODE_AUTO_APPROVE,
        policy.MODE_REQUIRE_APPROVAL,
        policy.MODE_DENY,
    }, (
        f"a new MODE_* constant was added ({modes}). Every call site switches on mode "
        f"equality across three branches, so a new value is silently unhandled by at "
        f"least one of them — see the block comment in approval_policy_engine.py."
    )


def test_a_readable_store_with_no_match_QUEUES_and_is_UNGOVERNED(monkeypatch) -> None:
    """RE-POINTED 2026-11-16: the gap now blocks, and `governed` still says it is a gap.

    This read `..._still_auto_approves_but_is_UNGOVERNED`, with the docstring *"Behaviour
    unchanged, record changed. Making this block would be an outage, not a fix."* The
    outage half was the untested part and it is now measured as false: 0 of the 7 reachable
    `(kind, action)` pairs are uncovered, so blocking an unmatched request queues nothing
    on current code.

    What the change buys is the case this file is NAMED for. `seed_defaults()` fails
    non-fatally at boot; a DDB blip leaves the table empty; `_load_active_policies` then
    returns `read_ok=True` for a genuinely-empty table -- correctly, since an empty-but-read
    result is a measured zero -- and every path matched nothing. Under the old mode that was
    a SILENT TOTAL BYPASS. This file already covered the unreadable store; the empty one
    looked identical to a healthy one and was not covered by anything.

    An outage is recoverable and loud. A silent bypass is neither.
    """
    _stub_loader(monkeypatch, [{"status": "active", "resource_kind": "mcp"}], True)
    v = policy.evaluate("agent", "my-agent", "register")

    assert v.mode == policy.MODE_REQUIRE_APPROVAL, "an unmatched request must now queue"
    assert v.governed is False, "no rule matched, so this is still a GAP, not an approval"
    assert v.policy_read_ok is True, "the store WAS read; this is a measured absence"
    assert "GAP" in v.reason
    # Strictest role, matching the unreadable-store branch: the absence of a rule is not an
    # argument for a lower bar than the presence of one would have set.
    assert v.required_role == "ADMIN"
    # The reason names the subject, so a queue row is self-explanatory to an auditor.
    assert "agent/my-agent/register" in v.reason


def test_an_EMPTY_but_readable_store_queues_everything_rather_than_approving_it(monkeypatch) -> None:
    """The seed-never-ran case, which is why the change above was worth making.

    Distinct from the unreadable-store test: here the store answers perfectly and is empty.
    `read_ok` is True, so every guard that checks it passes honestly, and the only tell was
    `governed=False` -- the field nothing read until 2026-11-16. This is the exact state a
    non-fatal `seed_defaults()` failure produces at boot.
    """
    _stub_loader(monkeypatch, [], True)
    for kind, action in [
        ("agent", "register"), ("mcp", "register"), ("a2a", "register"),
        ("skill", "register"), ("custom", "register"), ("identity", "register"),
        ("application", "deploy"), ("model", "deploy"),
    ]:
        v = policy.evaluate(kind, "res-1", action)
        assert v.mode == policy.MODE_REQUIRE_APPROVAL, f"{kind}/{action} auto-approved"
        assert v.governed is False, f"{kind}/{action}"
        assert v.policy_read_ok is True, f"{kind}/{action} - the store DID answer"


def test_a_matching_policy_is_GOVERNED(monkeypatch) -> None:
    _stub_loader(monkeypatch, [{
        "status": "active", "resource_kind": "agent", "resource_pattern": "*",
        "action_pattern": "*", "policy_id": "pol-1", "name": "agents-need-approval",
        "mode": policy.MODE_REQUIRE_APPROVAL, "required_role": "ADMIN",
    }], True)
    v = policy.evaluate("agent", "my-agent", "register")

    assert v.governed is True
    assert v.policy_read_ok is True
    assert v.policy_id == "pol-1"
    assert v.mode == policy.MODE_REQUIRE_APPROVAL


def test_the_three_outcomes_are_pairwise_DISTINGUISHABLE(monkeypatch) -> None:
    """The whole defect was that two of these were one value. Compare them directly.

    Independently-constructed cases, so this is not a derived-vs-derived comparison that
    would mutate together.
    """
    _stub_loader(monkeypatch, [], False, "unreadable")
    unreadable = policy.evaluate("agent", "a", "register")

    _stub_loader(monkeypatch, [{"status": "active", "resource_kind": "mcp"}], True)
    gap = policy.evaluate("agent", "a", "register")

    _stub_loader(monkeypatch, [{
        "status": "active", "resource_kind": "agent", "resource_pattern": "*",
        "action_pattern": "*", "policy_id": "pol-1", "mode": policy.MODE_AUTO_APPROVE,
    }], True)
    allowed = policy.evaluate("agent", "a", "register")

    # RE-POINTED 2026-11-16: THE SHARED-MODE PAIR MOVED, and the move is the improvement.
    #
    # It was `gap` and `allowed` sharing `auto_approve` and differing only on `governed` --
    # which is why `governed` had to exist. Now the only outcome that auto-approves is the
    # one a policy decided, so the shared-mode pair is `gap` and `unreadable`: both queue,
    # and `policy_read_ok` tells them apart.
    #
    # That is a strictly better arrangement. The two cases that now share a mode share an
    # OUTCOME an operator wants in both ("a human looks at it"), whereas the old pair shared
    # an outcome that was right for one and wrong for the other.
    assert allowed.mode == policy.MODE_AUTO_APPROVE
    assert gap.mode == unreadable.mode == policy.MODE_REQUIRE_APPROVAL
    assert gap.policy_read_ok is True and unreadable.policy_read_ok is False
    assert gap.policy_read_ok != unreadable.policy_read_ok

    # `allowed` must differ from BOTH on mode, since mode is what the callers read.
    assert allowed.mode != gap.mode
    assert allowed.mode != unreadable.mode

    # `governed` still separates "a rule decided" from "no rule covered it", which is the
    # distinction `acd77a6c` added and which the mode change must not have collapsed.
    assert gap.governed is False and allowed.governed is True

    # And all three must be tellable apart by the (mode, governed, read_ok) triple.
    triples = {
        (unreadable.mode, unreadable.governed, unreadable.policy_read_ok),
        (gap.mode, gap.governed, gap.policy_read_ok),
        (allowed.mode, allowed.governed, allowed.policy_read_ok),
    }
    assert len(triples) == 3, f"outcomes collapsed: {triples}"


# ───────────────────── the loader's own contract ─────────────────────

def test_the_loader_reports_a_missing_table_as_NOT_read(monkeypatch) -> None:
    monkeypatch.setattr(policy, "_policies_table", lambda: None)
    items, read_ok, why = policy._load_active_policies()
    assert items == []
    assert read_ok is False, "an absent table is not a measured zero"
    assert "not provisioned" in why


def test_the_loader_reports_a_ClientError_as_NOT_read_and_names_the_code(monkeypatch) -> None:
    from botocore.exceptions import ClientError

    class _Tbl:
        def scan(self):
            raise ClientError(
                {"Error": {"Code": "ProvisionedThroughputExceededException", "Message": "x"}},
                "Scan",
            )

    monkeypatch.setattr(policy, "_policies_table", lambda: _Tbl())
    items, read_ok, why = policy._load_active_policies()
    assert items == [] and read_ok is False
    assert "ProvisionedThroughputExceededException" in why


def test_the_loader_reports_a_genuinely_empty_table_as_READ(monkeypatch) -> None:
    """The branch that must NOT be confused with the two above — a real measured zero."""
    class _Tbl:
        def scan(self):
            return {"Items": []}

    monkeypatch.setattr(policy, "_policies_table", lambda: _Tbl())
    items, read_ok, why = policy._load_active_policies()
    assert items == []
    assert read_ok is True, "an empty-but-readable table IS a measured zero"
    assert why == ""


def test_inactive_policies_are_filtered_but_the_read_still_counts_as_ok(monkeypatch) -> None:
    class _Tbl:
        def scan(self):
            return {"Items": [{"status": "inactive", "resource_kind": "agent"}]}

    monkeypatch.setattr(policy, "_policies_table", lambda: _Tbl())
    items, read_ok, _ = policy._load_active_policies()
    assert items == [] and read_ok is True


# ───────────────────── the priority sort stays intact ─────────────────────

def test_the_strictness_table_covers_exactly_the_three_modes() -> None:
    """Every mode must be sortable, and nothing that is not a mode may be.

    This replaced a test asserting `MODE_UNDETERMINED not in _STRICTNESS`, which became
    meaningless when that constant was removed — see
    `test_there_is_no_fourth_mode_for_a_call_site_to_mishandle` for why it went. A mode
    missing from this table would fall to `_score`'s default of 1 and sort as though it
    were `require_approval`, which would let an `auto_approve` policy tie with a `deny`.
    """
    assert set(policy._STRICTNESS) == {
        policy.MODE_AUTO_APPROVE, policy.MODE_REQUIRE_APPROVAL, policy.MODE_DENY,
    }
    # Strictly ordered, since the sort depends on the ordering and not merely on presence.
    assert (
        policy._STRICTNESS[policy.MODE_AUTO_APPROVE]
        < policy._STRICTNESS[policy.MODE_REQUIRE_APPROVAL]
        < policy._STRICTNESS[policy.MODE_DENY]
    )


def test_a_deny_still_outranks_an_auto_approve_when_both_match(monkeypatch) -> None:
    """Guards the sort from the change above — the strictest matching policy must win."""
    _stub_loader(monkeypatch, [
        {"status": "active", "resource_kind": "agent", "resource_pattern": "*",
         "action_pattern": "*", "policy_id": "allow", "mode": policy.MODE_AUTO_APPROVE},
        {"status": "active", "resource_kind": "agent", "resource_pattern": "*",
         "action_pattern": "*", "policy_id": "deny", "mode": policy.MODE_DENY},
    ], True)
    v = policy.evaluate("agent", "a", "register")
    assert v.mode == policy.MODE_DENY
    assert v.policy_id == "deny"
    assert v.governed is True
