"""Control-action audit — the durable, attributable record of a fleet-control action.

WHY THIS EXISTS
---------------
Arming the agent kill switch produced a `logger.warning` and nothing else. For a control
that attaches an IAM Deny to an execution role carrying up to thirteen agents, a log line
is not an audit trail: it is not queryable, it is not durable past the container's log
retention, nothing in AVA reads it back, and it cannot be shown to an examiner. HKMA
circular B1/15C Annex A R.4 expects "auditable records" of exactly this.

Eight route handlers in `api/routes/govern_agent_killswitch.py` mutate AWS and every one
of them had the same gap:

    POST /{agent_id}/arm            iam:PutRolePolicy
    POST /{agent_id}/disarm         iam:DeleteRolePolicy
    POST /fleet/kill                iam:PutRolePolicy   x every role in the fleet
    POST /fleet/kill/undo           iam:DeleteRolePolicy x every role in the fleet
    POST /fleet/restrict-role       iam:PutRolePolicy    on one shared role
    POST /fleet/log-only            bedrock-agentcore:UpdatePolicy
    POST /fleet/pattern-filter      bedrock:UpdateGuardrail
    POST /fleet/pattern-filter/undo bedrock:UpdateGuardrail

THIS IS NOT A SECOND AUDIT STORE
--------------------------------
`services/govern_audit_service.py` already owns an append-only DynamoDB log (the
`GOVERN_AUDIT` table, pk="AUDIT"), already has the degrade/buffer/cool-off machinery, and
is already read by `GET /govern/audit/events/feed` and rendered by `AuditIncidents.tsx`.
A control action is written THERE, under a new `AuditCategory.CONTROL_ACTION`, with the
structured record below carried on the event. So it inherits the existing durability story
and shows up in the surface an examiner is already looking at, rather than starting a
second system of record that would immediately disagree with the first.

WHY THE STRUCTURED RECORD IS NOT FREE TEXT
------------------------------------------
`AuditEvent` already has `summary`, `action`, `evidence` and `decision_context`. Pouring
"dry_run=false, roles=18, agents=31" into one of those would make the record unqueryable
and would land it in the one field this repo has already been burned by: the compliance
route QUOTES an attestation's notes verbatim into `decision_context`, which is how 16
genuine records acquired a demo-seed marker and were misclassified as plants (see
`is_seeded_event`). A field an examiner must filter on cannot live in a field this repo
writes prose into.

THE ONE PROPERTY TO PRESERVE IF YOU CHANGE ANYTHING HERE
--------------------------------------------------------
**Every measured count is Optional, and None means NOT MEASURED - never zero.** A zeroed
blast radius reads as "this action touched nobody else", which is the single most
dangerous thing this record could say falsely: it is a measured all-clear invented from an
absent measurement. `BlastRadius` in models/govern_fleet_actions.py already applies this
rule and states the reason; the same rule applies here, and
`blast_radius_complete=False` additionally makes any count present a FLOOR rather than a
total.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from enum import Enum
from typing import List, Optional

from pydantic import BaseModel, Field


class ControlAction(str, Enum):
    """One value per mutating control-action route handler.

    NO PROSE COUNT. This docstring opened "The eight mutating control actions" until
    2026-11-12, when a ninth was added — the kind of statement this repo has had to
    correct repeatedly. The count is `len(ControlAction)`; a reader who needs it should
    ask the enum.

    Deliberately NOT reusing `FleetActionId`: that enum names the CARDS the UI renders
    (`kill`, `logonly`, ...) and has no values for the two per-agent kill-switch routes or
    for the undo paths. An undo has to be its own value - "who released the containment" is
    a different question from "who applied it", and folding the undo into the action would
    make them indistinguishable in the log.
    """

    AGENT_ARM = "agent_killswitch_arm"
    AGENT_DISARM = "agent_killswitch_disarm"
    FLEET_KILL = "fleet_kill"
    FLEET_KILL_UNDO = "fleet_kill_undo"
    FLEET_RESTRICT_ROLE = "fleet_restrict_role"
    FLEET_LOG_ONLY = "fleet_log_only"
    FLEET_PATTERN_FILTER = "fleet_pattern_filter"
    FLEET_PATTERN_FILTER_UNDO = "fleet_pattern_filter_undo"
    #: Bulk enforcement from the AI-inventory gate's own verdict: an inline Deny written to
    #: the execution role of EVERY agent the gate found non-compliant. Added 2026-11-12,
    #: because until then this was the one enforcement path in AVA whose only record was an
    #: in-process `logger.warning` — and the route's own docstring called that "the audit
    #: record". A log line is not durable, is not queryable, and does not survive the
    #: container that wrote it, so the single highest-blast-radius act in the product could
    #: not be proven to have happened.
    INVENTORY_GATE_ENFORCE = "inventory_gate_enforce"
    #: A federated AWS console credential minted for the operator app: `sts:AssumeRole`
    #: against the federation role, exchanged for a one-time console SigninToken. Added
    #: 2026-11-13.
    #:
    #: IT IS HERE BECAUSE "CHANGES NO STATE" IS NOT THE SAME AS "IS NOT AN ACT". An audit
    #: of this surface first classified `POST /frontier-agents/federate` as a POST that
    #: "writes nothing", alongside `/fleet/attempt` — and that framing is wrong in the
    #: direction that matters. Nothing durable changes in the account, but the response is
    #: a usable sign-in URL: a human gains console access AS the federation role for an
    #: hour. That is more consequential than most state changes, not less, and it was
    #: recorded nowhere. A successful mint logged nothing at all (the one `logger.warning`
    #: in that module is on the deploy path), so "who obtained console access to the
    #: operator app, and when" was unanswerable.
    #:
    #: The receipt records the REQUEST and the grant's shape. It must never carry the
    #: SigninToken or the signin URL — those ARE the credential.
    FEDERATION_CREDENTIAL_ISSUED = "federation_credential_issued"


class PrincipalVerification(str, Enum):
    """Whether the recorded actor can be believed.

    THIS IS THE FIELD THAT MUST NOT BE LAUNDERED. `core.rbac.authenticated_principal`
    returns one of three shapes, and they are not equally trustworthy:

      * the `email` claim of a signature-VERIFIED Cognito JWT          -> VERIFIED
      * `"<header> (dev-auth, unverified)"` or `"dev-auth (unverified)"`,
        the dev-bypass arm, where the value came from a client-supplied
        `x-user-email` header that anyone who can reach the route may set  -> DEV_BYPASS
      * None, when no identity could be established at all               -> UNATTRIBUTED

    Storing all three as a plain string in one `actor` field would make an unverifiable
    actor indistinguishable from an authenticated one at a glance - and the dev-bypass
    string is PLAUSIBLE, because it carries whatever email the caller typed. An examiner
    asking "who stopped these thirteen agents" must be able to see that the answer is not
    evidence. So the classification is its own enum field, it is derived from rbac's own
    vocabulary rather than guessed, and UNATTRIBUTED is a distinct value from DEV_BYPASS
    because "nobody could be identified" and "somebody typed a name into a header" are
    different findings.
    """

    VERIFIED = "verified"
    DEV_BYPASS = "dev_bypass"
    UNATTRIBUTED = "unattributed"


class ControlActionLimb(BaseModel):
    """One limb (per-agent kill switch) or one target (fleet action), flattened.

    The two response models this is built from report their per-resource outcome under
    different names and different enums - `AgentKillSwitchResponse.limbs[].limb` /
    `LimbOutcome`, and `FleetActionResponse.targets[].kind` / `TargetOutcome`. They are
    flattened to strings HERE rather than being unified upstream, because unifying two
    live destructive-endpoint response models to suit a logger is the wrong direction of
    dependency. `outcome` therefore carries whichever enum's value applied, and
    `limb_source` says which vocabulary to read it in.
    """

    limb: str = Field(..., description="The limb name, or the fleet target's `kind`.")
    outcome: str = Field(
        ...,
        description=(
            "The per-resource outcome verbatim from the source enum: applied | planned | "
            "skipped | failed | unavailable | no_change. Never normalised - collapsing "
            "`no_change` into `applied` is how 'this call changed nothing' becomes "
            "'contained'."
        ),
    )
    limb_source: str = Field(
        ...,
        description="Which vocabulary `outcome` is in: kill-switch-limb | fleet-target.",
    )
    aws_api: Optional[str] = Field(
        None, description="The AWS operation this limb called, e.g. iam:PutRolePolicy."
    )
    target: Optional[str] = Field(
        None,
        description=(
            "The resource acted on, already MASKED by the upstream response "
            "(core.security_utils.mask_arn). Copied, never re-derived: re-deriving it "
            "here would be a second place for the masking rule to be got wrong, and this "
            "record is persisted, so an unmasked account id would be durable."
        ),
    )
    error_code: Optional[str] = Field(
        None, description="Set only on a failure. The AWS error code, never the message."
    )


class ControlActionRecord(BaseModel):
    """What one operator did to the fleet, as a queryable row.

    Read the module docstring's last section before adding a count to this model.
    """

    record_id: str = Field(default_factory=lambda: f"ca-{uuid.uuid4().hex[:12]}")
    at: datetime = Field(default_factory=datetime.utcnow)

    action: ControlAction
    endpoint: str = Field(
        ...,
        description=(
            "The route that was called, so an auditor can re-derive the action from the "
            "API rather than trusting this record's own summary."
        ),
    )

    # ── Subject ──
    agent_id: Optional[str] = Field(
        None,
        description=(
            "The agent named in the request. None for the fleet-wide actions, which name "
            "no agent - and None here is NOT 'all agents', it is 'no agent was named'. "
            "The scope is in `action`."
        ),
    )
    execution_roles: List[str] = Field(
        default_factory=list,
        description=(
            "The execution roles actually written to, as MASKED identifiers copied from "
            "the upstream response. Empty on a refusal or an unresolvable role - which is "
            "a real statement (nothing was written), not a missing measurement."
        ),
    )

    # ── What happened ──
    dry_run: bool = Field(
        ...,
        description=(
            "Echoed from the request. Note the recorder only WRITES records for live runs "
            "(see GovernControlAuditService.record); this field exists so that a record "
            "can never be read as ambiguous, and so a future decision to record plans too "
            "does not silently change the meaning of every existing row."
        ),
    )
    outcome: str = Field(
        ...,
        description=(
            "The action's overall roll-up, verbatim from the source: for a kill switch "
            "`armed`/`not_armed` reduced to applied|failed; for a fleet action the "
            "`ActionOutcome` value including `partial`, `no_change` and `refused`."
        ),
    )
    limbs: List[ControlActionLimb] = Field(default_factory=list)

    # ── Blast radius AS MEASURED. None means unmeasured. See the module docstring. ──
    blast_radius_roles: Optional[int] = Field(
        None,
        description=(
            "Distinct execution roles written to, as measured at the time. None means NOT "
            "MEASURED, never zero."
        ),
    )
    blast_radius_agents: Optional[int] = Field(
        None,
        description=(
            "Agents reached as a consequence, as measured at the time. None means NOT "
            "MEASURED. A FLOOR, not a total, when `blast_radius_complete` is False."
        ),
    )
    blast_radius_agents_requested: Optional[int] = Field(
        None,
        description=(
            "Agents the caller asked about. The gap between this and "
            "`blast_radius_agents` IS the finding this field exists for: 1 requested, 13 "
            "reached."
        ),
    )
    co_occupant_count: Optional[int] = Field(
        None,
        description=(
            "Other agents sharing the role(s) acted on, measured at the time. None means "
            "NOT MEASURED; 0 means MEASURED EXCLUSIVE. Those are different facts and the "
            "difference is load-bearing - 0 is an all-clear and None is an unknown."
        ),
    )
    blast_radius_complete: Optional[bool] = Field(
        None,
        description=(
            "True only when every agent in the fleet resolved to a role, i.e. the counts "
            "above are totals. False makes them a floor. None when no radius was measured "
            "at all."
        ),
    )
    blast_radius_note: Optional[str] = Field(
        None,
        description=(
            "Why the radius is absent or a floor, in plain language. Required reading "
            "whenever the counts above are None: an absent measurement with no stated "
            "reason is indistinguishable from an oversight."
        ),
    )

    # ── Why, and who ──
    reason: Optional[str] = Field(
        None,
        description=(
            "The operator's stated reason, verbatim. None when none was supplied - see "
            "`reason_supplied`, which is what stops a placeholder being read as a "
            "justification."
        ),
    )
    reason_supplied: bool = Field(
        ...,
        description=(
            "Whether a human actually typed a reason. False for the disarm path when the "
            "optional `reason` query param is omitted: `disarm()` fills its response's "
            "`reason` with the literal string \"disarm\", which is a PLACEHOLDER and must "
            "never be stored as though an operator had justified releasing a containment."
        ),
    )
    principal: Optional[str] = Field(
        None,
        description=(
            "The resolved principal verbatim from `core.rbac.authenticated_principal`, "
            "INCLUDING its `(unverified)` suffix when present. Not cleaned up: the suffix "
            "is the evidence, and stripping it to get a tidy name is the laundering this "
            "record exists to prevent."
        ),
    )
    principal_verification: PrincipalVerification = Field(
        ...,
        description="Whether `principal` can be believed. See PrincipalVerification.",
    )

    region: Optional[str] = Field(
        None, description="The governed region the action was performed in."
    )


class ControlAuditReceipt(BaseModel):
    """Whether the record reached durable storage. Returned ON the control's own response.

    THE POINT OF PUTTING THIS ON THE WIRE. Requirement: an audit write failure must not
    block the control, and must not be silently swallowed either. Those pull in opposite
    directions, and a log line satisfies only the first - the operator who just stopped
    thirteen agents has no way to know whether the record of it survived.

    So the write cannot fail the request, and the result of the write is reported in the
    response the operator is already reading. `recorded=True, live=False` is the case that
    matters: the event exists in `GovernAuditService._mem` and will be LOST on the next
    container restart. That is worth knowing immediately, while the action is fresh enough
    to re-record by hand.
    """

    recorded: bool = Field(
        ...,
        description=(
            "True when an audit event was produced at all. False only when the recorder "
            "itself raised - in which case `note` carries the masked error and the control "
            "action still went ahead, which is the documented ordering."
        ),
    )
    record_id: Optional[str] = Field(
        None, description="The ControlActionRecord id, for joining to the audit feed."
    )
    audit_event_id: Optional[str] = Field(
        None, description="The AuditEvent id, which is what GET /govern/audit/events keys on."
    )
    live: bool = Field(
        ...,
        description=(
            "True only when the DynamoDB PutItem SUCCEEDED. A statement about the write, "
            "not about the action. False means the record is in memory only."
        ),
    )
    source: str = Field(
        ..., description="Where the record actually landed: dynamodb | memory | error.",
    )
    note: Optional[str] = Field(
        None, description="Plain-language caveat: why `live` is False, and what follows from it.",
    )


#: The buckets `ControlActionFeed.build` partitions a normalised `outcome` into, and the
#: ONLY values it recognises. `no_change`, `planned` and `unavailable` are deliberately
#: absent: all three are real `ActionOutcome` members, none of them is applied, failed or
#: refused, and a record carrying one must land in `unclassified` rather than be assigned
#: to the nearest-looking bucket.
#:
#: Module-level rather than class attributes on purpose - a non-callable attribute whose
#: name starts with an underscore becomes a pydantic PRIVATE attribute, so `cls._X` would
#: hand back a `ModelPrivateAttr` object and every `o in cls._X` test would be false.
OUTCOME_BUCKET_APPLIED = ("applied", "partial")
OUTCOME_BUCKET_FAILED = ("failed",)
OUTCOME_BUCKET_REFUSED = ("refused",)


class ControlActionFeed(BaseModel):
    """Control-action records plus the provenance of the read, plus aggregates over them.

    WHY THE AGGREGATES ARE HERE AND NOT IN A SEPARATE ENDPOINT. This repo has a named
    defect class - a field is written and no aggregate ever reads it ("`hop_coverage` is
    terminal: rendered in one component, consumed by nothing"). A record whose structured
    fields are only ever echoed back is the same defect. So the counts below READ the
    structured fields that the writer goes to the trouble of measuring:
    `unverified_actor` reads `principal_verification`, `failed` and `applied` read
    `outcome`, and `unmeasured_blast_radius` reads the Optional-means-unmeasured rule.

    `unverified_actor` is the one worth looking at: it is the number of fleet-control
    actions on this estate whose actor is not evidence. Under the dev-auth bypass that is
    every one of them, which is a governance finding and not a cosmetic one.

    Every count is computed off ONE list in `build()`, so they cannot disagree with
    `records` or with each other.
    """

    records: List[ControlActionRecord] = Field(default_factory=list)
    total: int = Field(
        0,
        description=(
            "Records in THIS response. A floor rather than a total when `truncated`; "
            "never a claim about how many the log holds."
        ),
    )
    applied: int = Field(
        0,
        description=(
            "Records whose overall outcome was applied OR PARTIAL. Read it as "
            "applied-or-partial: a partial containment changed some roles and not others, "
            "so this count is not a claim that any one action completed."
        ),
    )
    failed: int = Field(
        0,
        description=(
            "Records whose overall outcome was failed. On a containment control these are "
            "the ones that matter most: the agent is still running."
        ),
    )
    refused: int = Field(
        0, description="Records refused by a precondition. Nothing was attempted.",
    )
    unverified_actor: int = Field(
        0,
        description=(
            "Records whose principal was the dev bypass or absent entirely, i.e. the "
            "actor is not evidence. See ControlActionFeed's docstring."
        ),
    )
    unmeasured_blast_radius: int = Field(
        0,
        description=(
            "Records with no measured co-occupant count. Not a defect in itself - the "
            "per-agent arm path deliberately does not pay for a fleet walk during an "
            "incident - but it bounds what the log can prove about reach."
        ),
    )
    unclassified: int = Field(
        0,
        description=(
            "Records whose stored `outcome` fell into NO bucket above, so they are in "
            "`total` and in none of `applied` / `failed` / `refused`. MUST be read before "
            "any of those three: a non-zero here means the buckets do not close over "
            "`total` and each one is a FLOOR. See `_normalise_outcome` for why this cannot "
            "be assumed to be zero."
        ),
    )
    truncated: bool = Field(
        False,
        description=(
            "True when the audit log held more rows than this page, so `total` is a "
            "floor. The control-action filter is applied AFTER the page cap, so a "
            "filtered count is a floor too whenever this is true."
        ),
    )
    live: bool = Field(
        False,
        description=(
            "True only when the DynamoDB read SUCCEEDED. A statement about the read, not "
            "about the row count: a measured zero is live=True, total=0."
        ),
    )
    source: str = Field(
        "dynamodb", description="What was read: dynamodb | memory | not-configured.",
    )
    note: Optional[str] = Field(
        None, description="Why `live` is False, or why a zero is measured.",
    )

    @staticmethod
    def _normalise_outcome(outcome: str) -> str:
        """The stored `outcome` reduced to its enum VALUE, repairing the legacy repr form.

        MEASURED CORRUPTION, NOT A HYPOTHETICAL. 6 of 82 rows in
        `fsi-control-plane-govern-audit` carry `"ActionOutcome.REFUSED"` (4) and
        `"ActionOutcome.APPLIED"` (2) - the `str(enum_member)` repr rather than its value -
        written inside a bounded window on 2026-10-28 before `_enum_value` was added to the
        writer. Those six matched none of the literal comparisons `build` used to do, so
        the feed reported `total 82` against `applied 27 + failed 2 + refused 47 = 76` and
        said nothing about the other six: `note` was null and no field disclosed the gap.

        THE DANGEROUS BUCKET IS `failed`. A FAILED containment written in that window would
        have read as 0 failures, which on this control means "every containment worked".

        Repaired on READ, never by rewriting the rows: the store is append-only, the
        corruption window is bounded and closed, and a migration over an audit log is a
        worse artefact than a normaliser. Anything still unrecognised after this falls to
        `unclassified` and is NOT guessed at.
        """
        text = (outcome or "").strip()
        # "ActionOutcome.REFUSED" / "TargetOutcome.APPLIED" -> "refused" / "applied". Split
        # on the LAST dot so a future enum whose name contains one still reduces, and lower
        # the member name because every member value in this vocabulary is lowercase.
        if "." in text:
            text = text.rsplit(".", 1)[-1].lower()
        return text

    @classmethod
    def build(
        cls,
        records: List[ControlActionRecord],
        *,
        live: bool,
        source: str,
        note: Optional[str] = None,
        truncated: bool = False,
    ) -> "ControlActionFeed":
        """Count every bucket off ONE list, so no two counts can disagree.

        The buckets are asserted to CLOSE over `total`: every record lands in exactly one
        of applied / failed / refused / unclassified. Before `unclassified` existed they
        did not close and nothing said so, which is the defect this method now cannot have
        silently - a consumer that reads `failed` can read `unclassified` beside it and
        know whether the number is a count or a floor.
        """
        outcomes = [cls._normalise_outcome(r.outcome) for r in records]
        applied = sum(1 for o in outcomes if o in OUTCOME_BUCKET_APPLIED)
        failed = sum(1 for o in outcomes if o in OUTCOME_BUCKET_FAILED)
        refused = sum(1 for o in outcomes if o in OUTCOME_BUCKET_REFUSED)
        unclassified = len(outcomes) - applied - failed - refused

        if unclassified:
            # Surfaced in the response rather than only logged: the whole point is that a
            # reader of `failed` finds out. Appended so an existing degrade note survives.
            gap = (
                f"{unclassified} of {len(outcomes)} record(s) carry an `outcome` this feed "
                f"does not recognise, so they are counted in `total` and in NONE of "
                f"applied / failed / refused - each of those three is a FLOOR. `failed` is "
                f"the one that matters: a failed containment among them would read as zero "
                f"failures here."
            )
            note = f"{note} · {gap}" if note else gap

        return cls(
            records=records,
            total=len(records),
            applied=applied,
            failed=failed,
            refused=refused,
            unclassified=unclassified,
            unverified_actor=sum(
                1 for r in records
                if r.principal_verification is not PrincipalVerification.VERIFIED
            ),
            unmeasured_blast_radius=sum(
                1 for r in records if r.co_occupant_count is None
            ),
            truncated=truncated,
            live=live,
            source=source,
            note=note,
        )
