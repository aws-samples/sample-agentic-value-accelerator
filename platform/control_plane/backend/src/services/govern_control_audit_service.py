"""Control-action audit — write one durable record per fleet-control action, and read it back.

ORDERING: ACT, THEN AUDIT. THE DECISION AND WHY
----------------------------------------------
Every record this service writes describes an action that has ALREADY happened. The two
alternatives were considered and rejected for concrete reasons, not by preference:

  AUDIT-THEN-ACT, BLOCKING. The audit write becomes a precondition of containment. A
  DynamoDB throttle, an expired credential, or a table missing in the resolved region then
  prevents an operator from stopping an agent during an incident. That trades a certain
  safety outcome for a record-keeping one, on a control whose entire purpose is to work on
  the worst day. Rejected outright.

  AUDIT-THEN-ACT, NON-BLOCKING. The write is attempted first and the action proceeds
  regardless. This is strictly worse than act-then-audit rather than a trade: the record
  can only state an INTENT, because the outcome does not exist yet. It cannot carry the
  per-limb outcome, the error code, the measured blast radius, or whether the IAM write
  actually landed - which are the fields an incident reviewer needs most. It also produces
  a row for an action that may then be refused by a precondition, so the log acquires
  containments that never happened.

  ACT-THEN-AUDIT (chosen). The record states what DID happen, including failures. The
  window it opens is real and is named here rather than waved at: a process death between
  the AWS write and the audit write loses AVA's record. That window is covered twice over,
  and neither cover is this code:
    1. The `logger.warning` lines in the route are KEPT, not replaced. They are written
       immediately after the service call returns and are the cheapest possible durable
       trace.
    2. AWS CloudTrail independently records the `iam:PutRolePolicy` / `iam:DeleteRolePolicy`
       / `bedrock:UpdateGuardrail` call itself, in an account AVA does not control the
       retention of. So the ACTION is non-repudiably recorded by AWS; what this service
       adds is the ATTRIBUTION and INTENT layer - the reason string, the resolved
       principal, whether that principal was verifiable, and the blast radius as measured
       at the time - none of which CloudTrail can know.

A WRITE FAILURE CAN NEVER FAIL THE CONTROL, AND IS NEVER SILENT
---------------------------------------------------------------
`record()` catches BaseException-except-the-unrecoverable and always returns a receipt. It
is called after the action, so even a bug in this file cannot stop an operator containing
an agent. The failure is surfaced three ways so it cannot be swallowed:

  * the receipt on the response says `live=False` with a note (`ControlAuditReceipt`),
  * `GovernAuditService.append` already logs at WARNING when it buffers,
  * this module logs at ERROR if the recorder itself raises.

The case to pay attention to is `recorded=True, live=False`: the record exists only in
`GovernAuditService._mem` and dies with the container. HTTP 200 on the control action is
still correct - the agent IS contained - but the audit trail of it is not durable yet.

ONLY LIVE RUNS ARE RECORDED
---------------------------
A dry run calls no AWS API and changes nothing; it is a read. `arm` with `dry_run=True` is
also what the UI calls to RENDER A PLAN, so recording dry runs would write a row of the
examiner-facing log per page load and bury the eight rows that matter. The route's own
existing convention already draws the line in the same place (`if not body.dry_run:
logger.warning(...)`), so this does not introduce a second rule. `dry_run` is still stored
on every record, so a later decision to record plans too cannot silently change what an
existing row means.
"""

from __future__ import annotations

import logging
from typing import Any, List, Optional, Sequence

from core.security_utils import mask_aws_error
from core.ttl_cache import get_or_load
from models.govern_audit import AuditCategory, AuditEventCreate, AuditSeverity
from models.govern_control_audit import (
    ControlAction,
    ControlActionFeed,
    ControlActionLimb,
    ControlActionRecord,
    ControlAuditReceipt,
    PrincipalVerification,
)
from services.govern_audit_service import GovernAuditService

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Principal verification — derived from core.rbac's OWN vocabulary
#
# `core.rbac.authenticated_principal` (rbac.py:405-408) returns, in its dev-bypass arm:
#
#     f"{header} (dev-auth, unverified)" if header else "dev-auth (unverified)"
#
# Both forms end in the literal "(unverified)", and the verified arm returns a bare
# `email` claim. So the suffix is the discriminator, and it is rbac's string rather than
# one invented here - which is the point: a classifier that guessed at the shape would
# drift the moment that function changed, and the direction it would drift in is
# "unverified actor silently relabelled as verified".
#
# tests/test_govern_control_audit.py drives the REAL authenticated_principal through all
# three of its arms and asserts this classifier labels each one correctly, so the coupling
# is gated rather than assumed. If rbac.py's wording changes, that test fails - which is
# the intended outcome, because the alternative is laundering.
#
# TWO MARKERS, BOTH REQUIRED, AND THE FIRST ATTEMPT AT THIS WAS WRONG
# --------------------------------------------------------------------
# The obvious discriminator - `endswith("(unverified)")` - was written here first and is
# BROKEN for the arm that matters more. Measured, not reasoned:
#
#     classify_principal("dev-auth (unverified)")                 -> DEV_BYPASS   correct
#     classify_principal("a@b.example (dev-auth, unverified)")    -> VERIFIED     WRONG
#
# because the header form's text is `... (dev-auth, unverified)` - the open parenthesis
# sits before "dev-auth", so the string ends with "unverified)" and never with
# "(unverified)". The broken arm is precisely the one carrying a CLIENT-SUPPLIED email, so
# the failure laundered the most forgeable actor in the system into "verified". Caught by
# running the function against rbac's two literals rather than by reading it.
#
# WHY THE TEST IS A TRAILING `unverified)` AND NOTHING ELSE
# ---------------------------------------------------------
# A second conjunct (`"dev-auth" in text` AND the suffix) was written here and then
# REMOVED, because mutation testing showed it was both untestable and actively harmful:
#
#   * Untestable: deleting it left every test green. Both of rbac's dev-bypass forms
#     contain "dev-auth" AND end in "unverified)", so no reachable input distinguishes the
#     two-conjunct rule from the one-conjunct rule. An untested branch on an audit path is
#     not defence in depth, it is a branch nobody knows the behaviour of.
#   * Harmful: it inverted the failure direction. If rbac's wording ever changed to, say,
#     "X (bypass, unverified)", the two-conjunct rule would classify it VERIFIED - which is
#     exactly the laundering this field exists to prevent - while the suffix alone
#     classifies it DEV_BYPASS and merely over-reports distrust. When a rule cannot be
#     exhaustively tested against a dependency it does not own, it must fail SAFE.
#
# So the single discriminator is a trailing `unverified)`, which is rbac's own marker. An
# email address cannot contain an unquoted space or parenthesis, so a verified claim
# cannot end this way; and anything that somehow did would be called unverified, which is
# the safe direction for an audit field to be wrong in.
# ---------------------------------------------------------------------------
_UNVERIFIED_SUFFIX = "unverified)"


def classify_principal(principal: Optional[str]) -> PrincipalVerification:
    """Can the recorded actor be believed? See the block above and PrincipalVerification.

    Three outcomes, and UNATTRIBUTED is deliberately distinct from DEV_BYPASS: "no identity
    could be established" and "somebody typed a name into a header" are different findings
    about the same blank.
    """
    if principal is None or not principal.strip():
        return PrincipalVerification.UNATTRIBUTED
    if principal.strip().endswith(_UNVERIFIED_SUFFIX):
        return PrincipalVerification.DEV_BYPASS
    return PrincipalVerification.VERIFIED


# The per-agent kill switch does not measure its own blast radius, and this is the string
# that says so on every record it writes. Spelled out rather than left as a None with no
# explanation, because an absent measurement with no stated reason is indistinguishable
# from an oversight - and because the honest answer names the endpoint that DOES measure
# it, so a reviewer can go and get the number.
_PER_AGENT_RADIUS_NOTE = (
    "Not measured. The per-agent kill switch resolves ONE execution role and deliberately "
    "does not walk the fleet to count that role's other occupants: the walk is a "
    "fleet-wide AWS read, and adding it to the containment path would add latency and a "
    "failure surface to the one control that has to work during an incident. The role "
    "acted on is recorded in `execution_roles`, so the reach can be re-derived after the "
    "fact; `POST /govern/agent-killswitch/fleet/restrict-role` measures it up front. "
    "Execution roles are SHARED by default on this estate - the AgentCore SDK reuses one "
    "per workspace - so the reach of this action may well be greater than one agent. No "
    "occupancy figure is quoted: the one this note used to carry was made false by the "
    "role-isolation migration and went on being WRITTEN INTO EVERY AUDIT RECORD afterwards, "
    "which is the worst place for a stale number to live."
)


class GovernControlAuditService:
    """Writes a ControlActionRecord per live control action; reads them back as a feed.

    Thin by design. It owns the MAPPING from the two control response models to one record
    shape, and nothing else - durability, the in-memory fallback, the retry cool-off and
    the degrade triple all belong to `GovernAuditService` and are not reimplemented here.
    """

    # The read path shares the audit log's 60s TTL. Deliberately not longer: this feed is
    # what an operator refreshes during an incident, and a stale "0 failed" is the wrong
    # thing to show someone deciding whether containment landed.
    _TTL_FEED = 60

    def __init__(self, audit: GovernAuditService) -> None:
        self._audit = audit

    # ───────────────────────────── write path ─────────────────────────────

    def record(
        self,
        *,
        action: ControlAction,
        endpoint: str,
        dry_run: bool,
        principal: Optional[str],
        reason: Optional[str],
        reason_supplied: bool,
        agent_id: Optional[str] = None,
        outcome: str,
        limbs: Optional[Sequence[ControlActionLimb]] = None,
        execution_roles: Optional[Sequence[str]] = None,
        blast_radius_roles: Optional[int] = None,
        blast_radius_agents: Optional[int] = None,
        blast_radius_agents_requested: Optional[int] = None,
        co_occupant_count: Optional[int] = None,
        blast_radius_complete: Optional[bool] = None,
        blast_radius_note: Optional[str] = None,
        region: Optional[str] = None,
    ) -> ControlAuditReceipt:
        """Write one record. NEVER raises, NEVER returns None.

        Call this AFTER the action - see the module docstring for the ordering decision.
        """
        try:
            record = ControlActionRecord(
                action=action,
                endpoint=endpoint,
                agent_id=agent_id,
                execution_roles=list(execution_roles or []),
                dry_run=dry_run,
                outcome=outcome,
                limbs=list(limbs or []),
                blast_radius_roles=blast_radius_roles,
                blast_radius_agents=blast_radius_agents,
                blast_radius_agents_requested=blast_radius_agents_requested,
                co_occupant_count=co_occupant_count,
                blast_radius_complete=blast_radius_complete,
                blast_radius_note=blast_radius_note,
                reason=reason if reason_supplied else None,
                reason_supplied=reason_supplied,
                principal=principal,
                principal_verification=classify_principal(principal),
                region=region,
            )
            event = self._audit.append(
                AuditEventCreate(
                    category=AuditCategory.CONTROL_ACTION,
                    severity=_severity_for(action, outcome, dry_run),
                    # The actor string carries its own `(unverified)` suffix when it has
                    # one, and "unattributed" is a word no principal can be - so this
                    # field is never a plausible-looking name standing in for a blank.
                    actor=principal or "unattributed",
                    summary=_summary_for(action, outcome, agent_id),
                    action=action.value,
                    agent=agent_id,
                    evidence=_evidence_for(record),
                    # Prose for a human, and NOT the place any aggregate reads from. Every
                    # queryable fact is a typed field on `control_action`.
                    decision_context=(
                        f"Reason given: {reason!r}" if reason_supplied
                        else "NO REASON SUPPLIED by the operator for this action."
                    ),
                ),
                created_by=principal,
                control_action=record,
            )
            buffered = self._audit.was_buffered(event.id)
            return ControlAuditReceipt(
                recorded=True,
                record_id=record.record_id,
                audit_event_id=event.id,
                live=not buffered,
                source="memory" if buffered else "dynamodb",
                note=(
                    "Audit record is IN MEMORY ONLY - the DynamoDB write to "
                    f"'{self._audit.table_name}' in {self._audit.region} failed, so this "
                    "record will be LOST when the backend restarts. The control action "
                    "itself DID run and its result is reported above; only the durable "
                    "record of it is missing. Re-record it by hand if it matters, and "
                    "check the table exists in that region."
                    if buffered else None
                ),
            )
        except Exception as exc:  # noqa: BLE001 - see below
            # Deliberately broad, and deliberately not re-raised. This runs AFTER the AWS
            # write, so raising here would turn a successful containment into an HTTP 500
            # and tell the operator their action failed when it did not - the worst
            # possible lie for this endpoint to tell. ERROR rather than WARNING: a bug in
            # the recorder means the examiner-facing log is silently missing rows, which
            # no other signal would reveal.
            logger.error(
                "Control-action audit record FAILED for action=%s endpoint=%s: %s. The "
                "action itself was already performed and its result was returned to the "
                "caller; only the audit record is missing.",
                action.value, endpoint, mask_aws_error(str(exc)),
            )
            return ControlAuditReceipt(
                recorded=False,
                record_id=None,
                audit_event_id=None,
                live=False,
                source="error",
                note=(
                    "The audit record could not be built or written, so this control "
                    "action is NOT in the audit log. The action itself ran and its result "
                    "is reported above - this is a gap in the record, not in the control. "
                    f"Cause: {mask_aws_error(str(exc))}"
                ),
            )

    # ───────────────────── adapters: response model -> record ─────────────────────
    #
    # Two small translators instead of one clever one. The two response models genuinely
    # differ - limbs vs targets, three limb outcomes vs seven action outcomes, a blast
    # radius on one and not the other - and a single generic mapper would have to guess
    # which it was holding. Guessing is how the per-agent path would acquire a zeroed
    # blast radius.

    def record_killswitch(
        self,
        *,
        action: ControlAction,
        endpoint: str,
        agent_id: str,
        response: Any,
        principal: Optional[str],
        reason: Optional[str],
        reason_supplied: bool,
        region: Optional[str] = None,
    ) -> ControlAuditReceipt:
        """Record an `AgentKillSwitchResponse` (arm / disarm).

        The blast radius is left None WITH a note. That is the honest answer, not a gap:
        this path measures one role and does not count its occupants. Writing 0 here would
        be a fabricated all-clear - "this action touched nobody else" - derived from an
        absent measurement, which is the single worst thing this record could claim.
        """
        limbs = [
            ControlActionLimb(
                limb=_enum_value(l.limb),
                outcome=_enum_value(l.outcome),
                limb_source="kill-switch-limb",
                aws_api=l.aws_api,
                target=l.target,
                error_code=l.error_code,
            )
            for l in (response.limbs or [])
        ]
        roles = [l.target for l in limbs if l.target and l.limb == "access_revocation"]
        return self.record(
            action=action,
            endpoint=endpoint,
            agent_id=agent_id,
            dry_run=bool(response.dry_run),
            outcome=_rollup_killswitch(limbs),
            limbs=limbs,
            execution_roles=roles,
            blast_radius_note=_PER_AGENT_RADIUS_NOTE,
            principal=principal,
            reason=reason,
            reason_supplied=reason_supplied,
            region=region,
        )

    def record_fleet_action(
        self,
        *,
        action: ControlAction,
        endpoint: str,
        response: Any,
        principal: Optional[str],
        reason: Optional[str],
        reason_supplied: bool,
        agent_id: Optional[str] = None,
    ) -> ControlAuditReceipt:
        """Record a `FleetActionResponse` (the five fleet controls and their undos).

        Here the blast radius IS measured - the fleet walk already ran as part of the
        action - so the counts are copied from `response.blast_radius` verbatim, including
        its `complete` flag. `complete=False` means the walk did not finish and every count
        is a FLOOR; it is copied rather than collapsed, because a floor presented as a
        total is the same fabrication as a zero presented as a measurement.
        """
        targets = list(response.targets or [])
        limbs = [
            ControlActionLimb(
                limb=t.kind,
                outcome=_enum_value(t.outcome),
                limb_source="fleet-target",
                aws_api=t.aws_api,
                target=t.identifier,
                error_code=t.error_code,
            )
            for t in targets
        ]
        radius = getattr(response, "blast_radius", None)

        # Co-occupants are counted as a SET of agent ids across every target, for the same
        # reason `_blast_radius` counts agents as a set: a running sum would double-count
        # an agent that appears under two targets. An EMPTY set when targets were present
        # and the walk completed is a measured 0 - "this role is exclusively this agent's"
        # - and is reported as 0, not as None. When no target carried the measurement at
        # all, it stays None.
        co_occupants: Optional[int] = None
        if radius is not None and getattr(radius, "agents", None) is not None:
            seen: set[str] = set()
            for t in targets:
                for c in getattr(t, "co_occupants", None) or []:
                    seen.add(c.agent_id)
            co_occupants = len(seen)

        return self.record(
            action=action,
            endpoint=endpoint,
            agent_id=agent_id,
            dry_run=bool(response.dry_run),
            outcome=_enum_value(response.outcome),
            limbs=limbs,
            execution_roles=[t.identifier for t in targets if t.kind == "execution-role"],
            blast_radius_roles=getattr(radius, "roles", None) if radius else None,
            blast_radius_agents=getattr(radius, "agents", None) if radius else None,
            blast_radius_agents_requested=(
                getattr(radius, "agents_requested", None) if radius else None
            ),
            co_occupant_count=co_occupants,
            blast_radius_complete=getattr(radius, "complete", None) if radius else None,
            blast_radius_note=(
                getattr(radius, "note", None) if radius
                else (
                    "No blast radius was measured for this action. Not an estate of zero "
                    "agents - the measurement is absent."
                )
            ),
            principal=principal,
            reason=reason,
            reason_supplied=reason_supplied,
            region=getattr(response, "region", None),
        )

    def record_inventory_gate_enforce(
        self,
        *,
        endpoint: str,
        response: Any,
        principal: Optional[str],
        reason: Optional[str],
    ) -> ControlAuditReceipt:
        """Record an `InventoryGateEnforceResponse` — bulk Deny from the gate's verdict.

        WHY THIS EXISTS. Until 2026-11-12 the inventory gate's live enforcement had no
        durable record of any kind. It calls `arm()` at the SERVICE layer, which bypasses
        the route-level `_record_killswitch` wrapper its per-agent sibling uses, so the
        widest-blast-radius act in AVA — an inline Deny on the execution role of every
        agent the gate found non-compliant — was attested only by a `logger.warning`. The
        route's own docstring called that line "the audit record". A log line is not
        durable, not queryable, and does not outlive the container that wrote it.

        SHAPE DIFFERENCES FROM `record_fleet_action`, which is why this is its own method
        rather than a parameter on that one:

          * The targets are AGENTS (`enforceable`), each carrying its own `verdict` and
            `role_name`, not fleet `targets` with a `kind`. One limb per agent.
          * The blast radius is NOT a measured walk — it is the gate's own population. The
            roles come from `roles_would_deny`, which the plan already publishes precisely
            so an operator reads the radius before committing.
          * `refused` is a first-class outcome here. A refusal is recorded, not skipped:
            "enforcement was attempted and the control declined" is a different fact from
            "nobody tried", and conflating them is how an unexercised control looks like a
            satisfied one.

        COMPLETENESS IS COPIED, NEVER COLLAPSED. `counts_source.scope_measured` travels
        with the record, because the gate's own population can be partial (classic agents
        land in `unreadable` for want of an ARN) and a partial denominator presented as a
        total is the same fabrication as a zero presented as a measurement.
        """
        enforceable = list(getattr(response, "enforceable", None) or [])
        excluded = list(getattr(response, "excluded", None) or [])
        refused = bool(getattr(response, "refused", False))

        limbs = [
            ControlActionLimb(
                limb="inventory-gate-agent",
                outcome=_enum_value(getattr(a, "verdict", None)),
                limb_source="inventory-gate",
                aws_api="iam:PutRolePolicy",
                target=getattr(a, "role_name", None) or getattr(a, "agent_id", None),
                error_code=None,
            )
            for a in enforceable
        ]

        roles = list(getattr(response, "roles_would_deny", None) or [])
        status = getattr(response, "counts_source", None)
        scope_measured = getattr(status, "scope_measured", None) if status else None
        total = getattr(status, "total", None) if status else None

        # `refused` outranks everything: the control declined, so no Deny was written
        # regardless of how many agents were enforceable.
        outcome = (
            "REFUSED" if refused
            else "PLANNED" if bool(getattr(response, "dry_run", False))
            else "APPLIED" if enforceable
            else "NO_CHANGE"
        )

        return self.record(
            action=ControlAction.INVENTORY_GATE_ENFORCE,
            endpoint=endpoint,
            agent_id=None,  # bulk by construction; the agents are the limbs
            dry_run=bool(getattr(response, "dry_run", False)),
            outcome=outcome,
            limbs=limbs,
            execution_roles=roles,
            blast_radius_roles=len(roles) or None,
            blast_radius_agents=len(enforceable) or None,
            blast_radius_agents_requested=(len(enforceable) + len(excluded)) or None,
            co_occupant_count=None,  # the gate does not measure role co-occupancy
            # TRUE only when the gate's own scope read covered the whole estate. `None`
            # when there is no status snapshot to ask, which is not the same as False.
            blast_radius_complete=(
                (scope_measured == total) if (scope_measured is not None and total is not None)
                else None
            ),
            blast_radius_note=(
                f"Population is the AI-inventory gate's own verdict: {len(enforceable)} "
                f"enforceable, {len(excluded)} excluded, over {roles and len(roles) or 0} "
                f"execution role(s)."
                + (
                    f" The gate measured {scope_measured} of {total} agents; the rest were "
                    f"unreadable and are neither enforced nor counted as compliant."
                    if scope_measured is not None and total is not None else
                    " The gate published no scope snapshot with this decision, so the "
                    "completeness of its population is unknown rather than total."
                )
                + (" REFUSED: no Deny was written." if refused else "")
            ),
            principal=principal,
            reason=reason,
            # The gate's request model makes `reason` mandatory with a minimum length, so
            # unlike the disarm path there is no "no body to carry one" case here.
            reason_supplied=True,
            region=getattr(response, "region", None),
        )

    def record_federation_credential(
        self,
        *,
        endpoint: str,
        agent_id: Optional[str],
        federation_role_arn: str,
        duration_seconds: int,
        principal: Optional[str],
        reason: Optional[str],
    ) -> ControlAuditReceipt:
        """Record that a federated AWS console credential was ISSUED.

        WHY A CREDENTIAL MINT IS A CONTROL ACTION. An audit of this surface classified
        `POST /frontier-agents/federate` as a POST that "writes nothing", grouping it with
        `/fleet/attempt`. Nothing durable changes in the account — but the response is a
        one-time console SigninToken, so a human gains console access AS the federation
        role for the session's lifetime. "Changes no state" and "is not an act" are
        different claims, and conflating them left the single most access-granting
        operation in AVA recorded nowhere: a successful mint logged nothing, so "who
        obtained console access to the operator app, and when" had no answer.

        NOTHING SECRET REACHES THE RECORD. The SigninToken and the assembled signin URL
        ARE the credential — they are not passed to this method and must never be. What is
        recorded is the REQUEST and the grant's shape: who asked, which agent they asked
        for, which role was assumed, and for how long. That is sufficient to answer the
        audit question and insufficient to replay the grant.

        `dry_run=False` unconditionally: there is no preview form of this endpoint. A
        credential either was issued or the call failed, and a failed call does not reach
        here.
        """
        return self.record(
            action=ControlAction.FEDERATION_CREDENTIAL_ISSUED,
            endpoint=endpoint,
            agent_id=agent_id,
            dry_run=False,
            outcome="APPLIED",
            limbs=[
                ControlActionLimb(
                    limb="federation-credential",
                    outcome="APPLIED",
                    limb_source="sts",
                    aws_api="sts:AssumeRole",
                    # The role ARN is masked by the record writer's own ARN masking, the
                    # same path every other receipt's identifiers take.
                    target=federation_role_arn,
                    error_code=None,
                ),
            ],
            execution_roles=[federation_role_arn],
            # No blast radius to measure: the grant is to ONE human for ONE session. A
            # count of 1 here would invite comparison with the fleet actions' role counts,
            # which measure something else entirely, so these stay None and the note says
            # what the radius actually is.
            blast_radius_roles=None,
            blast_radius_agents=None,
            blast_radius_agents_requested=None,
            co_occupant_count=None,
            blast_radius_complete=None,
            blast_radius_note=(
                f"Not a fleet action: this issued ONE federated console credential, valid "
                f"for {duration_seconds}s, assuming the federation role. No AWS resource "
                f"was created, modified or deleted — the blast radius is the console "
                f"access the holder of the URL now has. The token and URL are deliberately "
                f"absent from this record; they are the credential."
            ),
            principal=principal,
            reason=reason,
            # The request model carries no reason field, so this is honestly False rather
            # than True-with-an-invented-string: an audit trail of blanks is worse than an
            # explicit "none supplied". Same decision as the kill-switch disarm path.
            reason_supplied=bool(reason),
        )

    # ───────────────────────────── read path ─────────────────────────────

    def feed(self, limit: int = 200) -> ControlActionFeed:
        """Control-action records, newest-first, with the honest-degrade triple.

        Cached on the SAME provenance predicate the audit log uses (`should_cache=lambda r:
        r.live`), so a buffer-served feed is never pinned for the TTL after DynamoDB
        recovers. What is deliberately NOT tested is `bool(r.records)`: a log with no
        control actions in it is a measured zero and must cache, and it is also the
        CORRECT state for an estate where nobody has armed anything.
        """
        cache_key = f"control-audit:feed:{self._audit.table_name}:{limit}"
        result, _ = get_or_load(
            cache_key, self._TTL_FEED,
            lambda: self._feed_impl(limit),
            should_cache=lambda r: r.live,
        )
        return result

    def _feed_impl(self, limit: int) -> ControlActionFeed:
        # Read through the audit log's own feed so the degrade triple is INHERITED rather
        # than re-derived. A second implementation of "did DynamoDB answer" is a second
        # place for it to be wrong, and the two would disagree under exactly the conditions
        # that matter.
        inner = self._audit.list_feed(
            category=AuditCategory.CONTROL_ACTION, limit=limit
        )
        records = [
            e.control_action for e in inner.events if e.control_action is not None
        ]

        notes: List[str] = []
        if inner.note:
            notes.append(inner.note)
        # The gap between the events in the category and the records parsed out of them.
        # Nonzero means a CONTROL_ACTION event exists with no structured payload - which
        # this service cannot produce, so it means a row was written by something else or
        # by an older schema. Said out loud rather than dropped silently, because a count
        # that quietly excludes rows is how an aggregate starts disagreeing with its own
        # store.
        dropped = len(inner.events) - len(records)
        if dropped:
            notes.append(
                f"{dropped} event(s) in this category carried no structured "
                "control_action payload and are EXCLUDED from the counts below. This "
                "service always writes one, so those rows came from an older schema or "
                "another writer."
            )
        if inner.live and not records and not inner.events:
            notes.append(
                "No fleet-control actions have been recorded - a measured zero from a "
                "table that answered, not a failed lookup. Note that only LIVE runs are "
                "recorded; dry runs make no AWS call and are not control actions."
            )
        return ControlActionFeed.build(
            records,
            live=inner.live,
            source=inner.source,
            truncated=inner.truncated,
            note=" ".join(notes) if notes else None,
        )


# ───────────────────────────── module helpers ─────────────────────────────


def _enum_value(v: Any) -> str:
    """The `.value` of an enum member, or the string itself. Never `repr`.

    Guards one specific, quiet corruption: `str(SomeEnum.MEMBER)` renders as
    "SomeEnum.MEMBER" rather than "applied", and a record persisted with that string would
    silently stop matching every `outcome ==` comparison in `ControlActionFeed.build` - so
    the aggregates would read 0 applied, 0 failed, over a log full of applied actions.
    """
    return v.value if hasattr(v, "value") else str(v)


def _rollup_killswitch(limbs: Sequence[ControlActionLimb]) -> str:
    """One overall outcome for a kill-switch action, from its per-limb outcomes.

    Reports on the ACCESS-REVOCATION limb only, and that is the whole point. The other two
    limbs are structurally non-actionable on this estate - INBOUND_BLOCK is always
    `unavailable` and SESSION_TERMINATION is `unavailable` or `skipped` unless the caller
    happened to pass session ids - so any rule that looked at "all limbs" would mark every
    successful arm as `partial`. "Partial" on a containment control is a reading an
    operator stops looking at, so it must mean something real.
    """
    revocation = next(
        (l for l in limbs if l.limb == "access_revocation"), None
    )
    if revocation is None:
        return "unavailable"
    if revocation.outcome == "applied":
        return "applied"
    if revocation.outcome == "failed":
        return "failed"
    if revocation.outcome == "planned":
        return "planned"
    # `skipped` and `unavailable`, plus the expected-role and re-confirm refusals, which
    # the service reports as UNAVAILABLE limbs with an error_code. Nothing was written.
    return "refused" if revocation.error_code else revocation.outcome


def _severity_for(action: ControlAction, outcome: str, dry_run: bool) -> AuditSeverity:
    """How loud this record should be in the audit feed.

    CRITICAL for a failed live run is NOT a mistake and is the one worth defending: a
    failed arm means the agent is STILL RUNNING and nobody has contained it, which is more
    urgent to an incident reviewer than a successful one. The route's own comments already
    make this argument about its log level ("an attempt that FAILED is exactly as important
    ... more so, because the agent is still running"); this is the same judgement applied
    to the stored record.
    """
    if dry_run:
        return AuditSeverity.LOW
    if outcome == "failed":
        return AuditSeverity.CRITICAL
    if outcome == "refused":
        return AuditSeverity.MEDIUM
    fleet_wide = action in (ControlAction.FLEET_KILL, ControlAction.FLEET_KILL_UNDO)
    return AuditSeverity.CRITICAL if fleet_wide else AuditSeverity.HIGH


_SUMMARY_VERB = {
    ControlAction.AGENT_ARM: "Kill switch ARMED",
    ControlAction.AGENT_DISARM: "Kill switch DISARMED",
    ControlAction.FLEET_KILL: "FLEET KILL",
    ControlAction.FLEET_KILL_UNDO: "FLEET KILL UNDO",
    ControlAction.FLEET_RESTRICT_ROLE: "Execution role RESTRICTED",
    ControlAction.FLEET_LOG_ONLY: "Cedar policies set to LOG_ONLY",
    ControlAction.FLEET_PATTERN_FILTER: "Guardrail pattern filter ADDED",
    ControlAction.FLEET_PATTERN_FILTER_UNDO: "Guardrail pattern filter REMOVED",
}


def _summary_for(action: ControlAction, outcome: str, agent_id: Optional[str]) -> str:
    """The human-visible one-liner the audit feed renders.

    Carries the OUTCOME, not just the attempt. "Kill switch ARMED" next to a failed write
    is the sentence that makes a reviewer believe an agent was stopped when it was not, so
    the outcome is never left to a column the reader might not be looking at.
    """
    verb = _SUMMARY_VERB.get(action, action.value)
    subject = f" on {agent_id}" if agent_id else ""
    return f"{verb}{subject} - {outcome}"


def _evidence_for(record: ControlActionRecord) -> str:
    """A re-derivable pointer, not a restatement of the record.

    Names the endpoint and the AWS operations so an auditor can go and check CloudTrail for
    the same window, which is the independent record of the write itself (see the module
    docstring's ordering section).
    """
    apis = sorted({l.aws_api for l in record.limbs if l.aws_api})
    api_part = f"; AWS: {', '.join(apis)}" if apis else ""
    return (
        f"POST {record.endpoint}{api_part}. Cross-check against CloudTrail for the same "
        f"operations at {record.at.isoformat()}."
    )
