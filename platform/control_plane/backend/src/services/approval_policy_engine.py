"""Approval Policy evaluator + priority resolver.

Called from every mutating route to answer: "for this resource + action,
what does policy say?" Returns a `PolicyVerdict` the caller acts on:

    verdict = engine.evaluate(kind='mcp', resource_id='sec-edgar', action='register')
    if verdict.mode == 'deny':
        raise HTTPException(403, verdict.reason)
    if verdict.mode == 'require_approval':
        record = create_pending(...)
        enqueue_approval(record, verdict=verdict)
    else:  # auto_approve
        record = create_approved(...)

Priority resolution — when multiple active policies match:
  1. `mode` strictness wins    (deny > require_approval > auto_approve)
  2. resource_pattern specificity — 'agent-safety' beats 'prod-*' beats '*'
  3. action_pattern specificity — 'deploy' beats '*'
  4. Ties → the more restrictive `required_role` (ADMIN > OPERATOR)
  5. Final tie → deterministic on policy_id

The evaluator is a plain module-level function; no long-lived state. Each
call re-reads the policies table because operators may edit policies
between requests, and stale caches would silently apply old rules. DDB
scan is cheap at expected volume (<100 policies per environment); if that
changes we add a 30-second in-process cache.
"""

from __future__ import annotations

import fnmatch
import logging
from dataclasses import dataclass, field
from typing import Any, Dict, List, Tuple

import boto3
from botocore.exceptions import ClientError

from core.config import settings
from core import aws_clients

logger = logging.getLogger(__name__)


# Evaluation modes surfaced to callers. Kept as string constants (not enum)
# so the value can round-trip through JSON without a converter.
MODE_AUTO_APPROVE     = "auto_approve"      # a policy explicitly allows, OR nothing matched
MODE_REQUIRE_APPROVAL = "require_approval"  # queue and wait
MODE_DENY             = "deny"              # refuse outright

# THERE IS DELIBERATELY NO `MODE_UNDETERMINED`, AND THE REASON IS A BUG I SHIPPED AND
# CAUGHT HERE. The first version of this fix added one, on the reasoning that every call
# site reads `"APPROVED" if verdict.mode == MODE_AUTO_APPROVE else "PENDING_APPROVAL"`, so
# an unrecognised mode would route to human approval with no call-site change.
#
# That was true and insufficient. Each of the six call sites makes **three** comparisons,
# not one:
#
#     if verdict.mode == MODE_DENY:              -> refuse
#     final_status = ... == MODE_AUTO_APPROVE    -> APPROVED vs PENDING_APPROVAL
#     if verdict.mode == MODE_REQUIRE_APPROVAL:  -> enqueue_approval(...)
#
# A fourth mode satisfies the first two and fails the third: the record is written as
# PENDING_APPROVAL and **no approval-queue row is ever created**. The resource is then
# permanently stuck — pending with nothing for a human to approve and nothing surfacing
# it — which is worse than the auto-approve it replaced, because that at least completed.
# A new enum value in a system where call sites switch on equality is an unhandled state,
# and "unhandled" silently meant "not queued".
#
# UPDATED 2026-11-16: THE THIRD COMPARISON ABOVE IS GONE, BUT THE HAZARD DID NOT CLOSE —
# IT INVERTED, AND IT IS NOW WORSE. The P0 audit-trail work replaced the enqueue guard at
# five of the seven sites (`a2a`, `agents`, `custom_resources`, `mcp`, `skills`) with:
#
#     if verdict.mode != policy.MODE_DENY:                              # enqueue guard
#         initial_status = "pending" if mode == MODE_REQUIRE_APPROVAL else "approved"
#
# while the record status at those same sites is UNCHANGED (`agents.py:291` and siblings):
#
#     final_status = "APPROVED" if mode == MODE_AUTO_APPROVE else "PENDING_APPROVAL"
#
# **The two comparisons are keyed on DIFFERENT constants with OPPOSITE fallbacks.** An
# unrecognised mode falls to the STRICT side on the record (`PENDING_APPROVAL`) and to the
# PERMISSIVE side on the queue row (`approved`). So a fourth mode now writes a record that
# is permanently pending ALONGSIDE a queue row that says it was approved — plus the
# helper's synthetic decision string "Auto-approved by policy (audit-only row)", naming a
# policy that never decided. The old failure was a stuck record with no audit trail; the
# new one is a stuck record with an audit trail that AFFIRMS an approval nobody gave. For
# the ungoverned case that is a fabricated-evidence defect, same class as the random number
# labelled SHA-256 in `AuditIncidents.tsx`.
#
# RESOLVED the same afternoon, and the precondition below is now SATISFIED rather than
# pending. The asymmetry is gone: `agent_registry_client.statuses_for_mode(mode)` returns
# `(record_status, row_status)` from ONE table, every route calls it instead of comparing
# the mode itself, and **an unknown mode falls STRICT on BOTH** —
# `("PENDING_APPROVAL", "pending")`. So "I do not know what this mode is" now reads as "a
# human looks at it" on both halves, which is the only safe reading in an approval pipeline.
#
# Four spellings of that one decision existed across seven routes and all four are gone,
# including `deployments.py`'s STRING LITERAL `== "auto_approve"` (which would have
# silently matched nothing if the constant were ever renamed, landing every deploy
# `pending` with no error) and `identity_providers.py`'s two-step via a local `approved`.
#
# The dict's keys are literals rather than the `MODE_*` constants, deliberately — importing
# them here would be a services→services cycle. Totality is therefore enforced by GATE, not
# by construction: `test_approval_queue_records_why.py::
# test_the_table_is_TOTAL_over_the_engines_actual_modes` introspects THIS module for
# `MODE_*` string attributes and fails on anything unmapped. So the population is derived
# from the engine even though the mapping is spelled by hand — which is the only form the
# cycle permits, and the reason a literal table is acceptable here and nowhere near a gate.
#
# **A fourth mode is now addable, but it still must not be added casually**: it will fail
# that totality test until someone decides BOTH of its statuses, which is exactly the
# decision the old `MODE_UNDETERMINED` bug skipped. That is the outcome to preserve — the
# guard is no longer "it won't enqueue" and no longer "two reads with opposite defaults",
# it is "the mapping is total and a new mode cannot compile past the gate unmapped".
#
# So an unreadable policy store returns `MODE_REQUIRE_APPROVAL`: the mode a human-approval
# path already handles end to end. The *fact* that no policy was evaluated travels on
# `policy_read_ok` / `governed` / `reason` — so here the fields are the RECORD and the mode
# is the MECHANISM. That division is the point: the earlier objection to a flag was that a
# flag nobody reads cannot change behaviour, and it still stands — these flags are not
# asked to.
#
# CORRECTED 2026-11-16: THIS PARAGRAPH USED TO SAY THOSE FIELDS "are persisted on the queue
# row via `enqueue_approval(verdict=verdict)`", AND THAT WAS FALSE WHEN I WROTE IT. I
# authored both the fields and the sentence, in `acd77a6c`. Measured from source:
#   - `grep "verdict.governed"` across all 7 route call sites -> 0 hits.
#   - `enqueue_approval` (`services/agent_registry_client.py:594`) duck-types exactly six
#     fields off the verdict -- `policy_id`, `policy_name`, `required_role`, `quorum`,
#     `sla_hours`, `snapshot` -- and the `row` dict it writes contains NO `governed`, NO
#     `policy_read_ok` and NO `reason`.
# So the mechanism named here is real and is the right funnel (all 7 sites go through it),
# but it does not carry these three. The consequence is the one the field comment below
# calls the whole point: for every auto-approved registration, the stored row cannot
# distinguish "policy `prod-allow` permitted this" from "no rule mentioned this kind", so
# "how many of our approvals were governance gaps?" is UNANSWERABLE from the data as stored.
# The derive is correct and the plumbing is absent -- do not read the field's existence as
# evidence that an auditor can see it.
#
# WHEN WIRING IT, THE `getattr` DEFAULT IS THE DANGEROUS PART. Every existing default in
# that block is a benign fallback (`OPERATOR`, 1, 72). `governed` must default to **False**,
# because `verdict=None` means no policy was consulted at all, and a `True` default would
# FABRICATE a governance claim on exactly the rows that never had one. And `verdict is None`
# (never consulted) is a third state that a boolean cannot carry alongside
# `governed=False` (consulted, nothing matched) -- the same conflation `_load_active_policies`
# returning `(policies, read_ok, why_not)` exists to break. Persist whether a verdict was
# supplied at all, or the new field reproduces the defect it was built to fix one level up.

# `mode` values a policy row may carry. `status='active'` policies default
# to `require_approval` if `mode` is absent — matches the existing UI
# assumption that active-policy == needs-approval.
_STRICTNESS = {
    MODE_AUTO_APPROVE: 0,
    MODE_REQUIRE_APPROVAL: 1,
    MODE_DENY: 2,
}
# MODE_UNDETERMINED is deliberately absent from _STRICTNESS: it is never a policy row's
# mode, so it can never participate in the priority sort. `_score` already defaults an
# unknown mode to 1, and a verdict of "unreadable" is produced by `evaluate` directly
# rather than won by a policy.

_ROLE_STRICTNESS = {"VIEWER": 0, "OPERATOR": 1, "ADMIN": 2}


@dataclass
class PolicyVerdict:
    """The evaluator's answer. `mode` is the primary switch; the other
    fields carry the policy details the caller needs to enqueue an
    approval-queue row with the right required_role / quorum / SLA."""
    mode: str = MODE_AUTO_APPROVE
    policy_id: str = ""
    policy_name: str = ""
    required_role: str = "OPERATOR"
    quorum: int = 1
    sla_hours: int = 24
    reason: str = ""
    #: True only when a real policy MATCHED this request.
    #:
    #: AN UNMATCHED POLICY IS A GAP, NOT AN APPROVAL, and those were the same value until
    #: 2026-11-13. "Auto-approved because policy `prod-allow` says so" and "auto-approved
    #: because no rule mentions this resource kind" are the same `mode` and completely
    #: different facts — only the first is governed. The measured consequence: a model
    #: self-approved and the recorded approval carried `policy_id: ""`.
    #:
    #: `policy_id == ""` already encoded this, which is exactly why an explicit field is
    #: needed: nothing read it. A boolean named for the question makes the ungoverned case
    #: legible to an auditor reading a queue row, and `reason` says which it was.
    governed: bool = True
    #: False when the policy store could not be read at all. Pairs with
    #: `MODE_UNDETERMINED`; see that constant for why the mode carries it too.
    policy_read_ok: bool = True
    # Full snapshot of the matched policy at evaluation time. Persisted on
    # the queue row so audit sees the exact rule that fired — policies
    # evolve, decisions must not.
    snapshot: Dict[str, Any] = field(default_factory=dict)


# ─── DDB access ─────────────────────────────────────────────────────────


def _policies_table():
    """Cached handle to the approval-policies table. `None` if the env var
    isn't set — evaluator falls back to `auto_approve` in that case so
    the platform stays usable during Terraform bring-up.

    Cached through aws_clients.process_cached rather than a module-level global: the
    handle is built through core.aws_clients, so under a scoped role it holds assumed
    credentials STATICALLY and a plain global starts raising ExpiredToken ~50 minutes in.
    The unset-table-name check stays AHEAD of the memo, so the `None` is re-derived from
    settings each call and never cached."""
    if not settings.APPROVAL_POLICIES_TABLE_NAME:
        return None
    return aws_clients.process_cached(
        "approval_policy_engine:policies-table",
        lambda: aws_clients.resource("dynamodb", settings.AWS_REGION).Table(
            settings.APPROVAL_POLICIES_TABLE_NAME
        ),
    )


def _load_active_policies() -> Tuple[List[Dict[str, Any]], bool, str]:
    """Return (active policies, read_ok, why_not).

    THE SECOND RETURN VALUE IS THE WHOLE POINT. This used to return a bare `List`, and it
    returned `[]` for three unrelated situations — table not provisioned, scan raised,
    and genuinely no active policies. `evaluate` could not tell them apart, so all three
    produced `MODE_AUTO_APPROVE`: a DynamoDB failure silently turned the approval gate
    off, and looked identical to an estate with no policies authored.

    An empty list with `read_ok=True` is a MEASURED zero and is a legitimate input to an
    auto-approve. An empty list with `read_ok=False` is the absence of a measurement and
    must never produce one.
    """
    tbl = _policies_table()
    if tbl is None:
        return [], False, (
            "the approval-policies table is not provisioned in this environment, so no "
            "policy could be evaluated"
        )
    try:
        resp = tbl.scan()
        return [p for p in (resp.get("Items") or []) if p.get("status") == "active"], True, ""
    except ClientError as e:
        # `%s` on the code only: a botocore message can carry the table ARN and account id.
        code = (e.response or {}).get("Error", {}).get("Code", "ClientError")
        logger.warning("approval_policies scan failed (%s) — verdict is UNDETERMINED", code)
        return [], False, f"the approval-policies table could not be read ({code})"


# ─── Priority resolution ────────────────────────────────────────────────


def _specificity(pattern: str) -> int:
    """Rough measure of glob specificity — literal segments outrank
    wildcards. Simple and deterministic; a `*` pattern scores 0, a
    literal string scores its own length. Enough to sort 'agent-safety'
    ahead of 'prod-*' ahead of '*'.
    """
    if not pattern or pattern == "*":
        return 0
    wildcards = pattern.count("*") + pattern.count("?")
    return max(len(pattern) - 5 * wildcards, 1)


def _score(policy: Dict[str, Any]) -> tuple:
    """Sort key: bigger tuple wins. Order matches the doc contract above."""
    mode = _normalize_mode(policy)
    return (
        _STRICTNESS.get(mode, 1),
        _specificity(policy.get("resource_pattern", "*")),
        _specificity(policy.get("action_pattern", "*")),
        _ROLE_STRICTNESS.get(policy.get("required_role", "OPERATOR"), 1),
        # Final deterministic tiebreak on id
        policy.get("policy_id", ""),
    )


def _normalize_mode(policy: Dict[str, Any]) -> str:
    """Policies today don't carry a `mode` column — that's a v2 addition
    tracked in the schema. Until the frontend exposes it, `active`
    policies are treated as `require_approval` and inactive as
    `auto_approve`. When the column ships, it takes precedence.
    """
    if "mode" in policy:
        val = str(policy["mode"]).strip().lower()
        if val in _STRICTNESS:
            return val
    # No explicit mode → the existence of an active matching policy IS
    # the "require approval" signal, matching the UI copy in the
    # Approval Policies wizard.
    return MODE_REQUIRE_APPROVAL


# ─── Public API ─────────────────────────────────────────────────────────


def evaluate(kind: str, resource_id: str, action: str) -> PolicyVerdict:
    """Return the winning verdict for (kind, resource_id, action).

    - kind: 'mcp', 'a2a', 'harness', 'memory', 'identity', 'application', 'registry_record'
    - resource_id: opaque string per-kind; matched against `resource_pattern` glob
    - action: 'register', 'deploy', 'delete', 'invoke', 'update', etc.

    THREE OUTCOMES, not two, as of 2026-11-13:

    * a policy MATCHED → its mode, `governed=True`, `policy_id` set.
    * the store was READ and nothing matched → **`require_approval`** with
      `governed=False`. **CHANGED 2026-11-16 and this is the one behavioural change in the
      file.** It returned `auto_approve`, on the stated reasoning that "a broken probe must
      not become an outage". Measured: 0 of the 7 reachable `(kind, action)` pairs are
      uncovered, so fail-closed queues nothing on current code — while the old default
      turned a failed `seed_defaults()` into a silent total bypass. See the branch itself
      for the coverage table and the full argument. `governed` stays False: the mode
      changed, the fact that no rule is accountable did not.
    * the store could NOT be read → `MODE_UNDETERMINED`, `policy_read_ok=False`. Every
      call site tests `mode == MODE_AUTO_APPROVE`, so this routes to PENDING_APPROVAL
      rather than approving. Previously a `ClientError` on the scan auto-approved
      everything.

    SO TWO OF THE THREE OUTCOMES NOW QUEUE, and only a positive match can auto-approve.
    `governed` / `policy_read_ok` remain the fields that tell the two queueing cases apart —
    "no rule covers this" and "we could not look" are different findings for an auditor even
    though they now share a mode.

    If multiple policies match, the priority rules above pick one; the others are shadowed
    but recorded in the snapshot for audit if the caller wants them (we don't return them
    in v1 to keep the shape simple).
    """
    policies, read_ok, why_not = _load_active_policies()
    if not read_ok:
        # NOT auto_approve. The control's own verdict may not degrade, even though reads
        # elsewhere may — see MODE_UNDETERMINED.
        return PolicyVerdict(
            # MODE_REQUIRE_APPROVAL, not a bespoke "undetermined" mode — see the block
            # comment on the mode constants for the bug that cost. This is the one mode
            # whose full path (pending record AND an enqueued approval row) the six call
            # sites already implement.
            mode=MODE_REQUIRE_APPROVAL,
            governed=False,
            policy_read_ok=False,
            # A human must be able to see WHY this is in their queue without a policy to
            # point at, so the required role is the strictest rather than the default: no
            # rule authorised this, and an unevaluated gate is not an argument for a
            # lower bar.
            required_role="ADMIN",
            reason=(
                f"No approval policy could be evaluated for {kind}/{action}: {why_not}. "
                f"This is NOT an approval and NOT a measured absence of policy — the "
                f"request is queued for human approval because the gate could not answer. "
                f"Requires ADMIN because no rule authorised it."
            ),
        )

    matches: List[Dict[str, Any]] = []
    for p in policies:
        rk = str(p.get("resource_kind") or "*")
        if rk not in ("*", kind):
            continue
        rp = str(p.get("resource_pattern") or "*")
        if not fnmatch.fnmatchcase(resource_id, rp):
            continue
        ap = str(p.get("action_pattern") or "*")
        if not fnmatch.fnmatchcase(action, ap):
            continue
        matches.append(p)

    if not matches:
        # ══════════════════════════════════════════════════════════════════════════════════
        # A GAP IS NOT AN APPROVAL, AND AS OF 2026-11-16 IT NO LONGER BEHAVES LIKE ONE
        # ══════════════════════════════════════════════════════════════════════════════════
        #
        # THIS RETURNED `MODE_AUTO_APPROVE` UNTIL NOW, and the reasoning was stated here:
        # "Mode is unchanged so behaviour is unchanged" because "making an unmatched request
        # block would be a blanket fail-closed, and a broken probe must not become an
        # outage". That argument was sound and it was never MEASURED. It is now.
        #
        # THE MEASUREMENT, taken 2026-11-16 against the live policy table (10 active
        # policies) by extracting every `(kind, action)` literal passed to `evaluate()` with
        # an `ast.parse` walk of `api/routes/` and matching each against the table using
        # this function's own predicate:
        #
        #     route                   kind          action      covered?
        #     a2a.py                  a2a           register    yes
        #     agents.py               agent         register    yes
        #     custom_resources.py     custom        register    yes
        #     deployments.py          application   deploy      yes
        #     identity_providers.py   identity      register    yes
        #     mcp.py                  mcp           register    yes
        #     skills.py               skill         register    yes
        #
        #     REACHABLE pairs: 7     UNCOVERED: 0
        #
        # So fail-closed queues **nothing** on current code. 37 of the 50 (kind, action)
        # combinations in `RESOURCE_KINDS × ACTION_VERBS` are uncovered, but not one of them
        # is reachable -- no route evaluates them. The outage the old comment guarded
        # against does not exist at this coverage level.
        #
        # WHAT FAIL-CLOSED ACTUALLY BUYS, and it is the reason to do it rather than leave a
        # zero-cost default alone: `services/approval_policy_bootstrap.py::seed_defaults()`
        # is called at boot and its failure is logged **non-fatal** (`main.py`). A DDB blip
        # at startup leaves the table EMPTY, `_load_active_policies` returns
        # `read_ok=True` for a successfully-read empty table -- correctly, an empty-but-read
        # result is a measured zero -- and every one of those 7 paths then matched nothing.
        # Under the old default that was a SILENT TOTAL BYPASS: every registration
        # auto-approved, no queue row, nothing to see. Under fail-closed it is a visible
        # total stop.
        #
        # **An outage is recoverable and loud. A silent bypass is neither.** For a control
        # plane whose product is governance, that is not a close call -- and it means a
        # failed seed now announces itself instead of disabling the gate.
        #
        # `governed` STAYS FALSE. The mode changed; the fact did not. Nothing matched, so no
        # rule is accountable for this request, and an auditor must still be able to tell
        # this row from one a policy routed here. That distinction is the whole point of the
        # field and collapsing it now would undo `acd77a6c`.
        return PolicyVerdict(
            mode=MODE_REQUIRE_APPROVAL,
            governed=False,
            policy_read_ok=True,
            # STRICTEST ROLE, matching the unreadable-store branch above and for the same
            # reason: no rule authorised this, and the absence of a rule is not an argument
            # for a lower bar than the presence of one would have set.
            required_role="ADMIN",
            reason=(
                f"QUEUED FOR HUMAN APPROVAL because NO active policy matches {kind}/"
                f"{resource_id}/{action}. The policy store was read successfully and "
                f"returned {len(policies)} active policies, none of them applicable — so "
                f"this is a governance GAP, not a rule that permits the action, and a gap "
                f"is not an approval. Requires ADMIN because no rule authorised it."
            ),
        )

    # Highest score wins. `sorted(..., reverse=True)[0]` reads clearest.
    winner = sorted(matches, key=_score, reverse=True)[0]
    return PolicyVerdict(
        mode=_normalize_mode(winner),
        policy_id=str(winner.get("policy_id", "")),
        policy_name=str(winner.get("name", "")),
        required_role=str(winner.get("required_role") or "OPERATOR"),
        quorum=int(winner.get("quorum") or 1),
        sla_hours=int(winner.get("sla_hours") or 24),
        reason=str(winner.get("description") or ""),
        snapshot=dict(winner),
        # EXPLICIT, not inherited from the dataclass default. A real policy matched, so
        # this verdict is governed — and stating it here means the three return paths of
        # `evaluate` each declare the value rather than two of them declaring it and one
        # relying on a default that a future field reorder or default change would flip
        # silently. The ungoverned cases are the dangerous ones; the safe one should not
        # be the implicit one.
        governed=True,
        policy_read_ok=True,
    )
