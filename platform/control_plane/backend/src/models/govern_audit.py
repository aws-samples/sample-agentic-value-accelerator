"""Govern Audit — append-only audit / decision log for the Govern module.

Records governance events: guardrail activity, incidents, human approvals/
decisions (e.g. from the Human Oversight handoff workspace), deployments, and
config changes. Distinguishes API-level logging ("what happened", via
summary/action/evidence) from decision-context logging ("why it happened", via
decision_context) — per the AWS agentic-governance framework.

Append-only: events are created and read, never updated or deleted, so the log
is a durable system-of-record for examiners. Mirrors the shape of the frontend
AuditEvent type (components/govern/mockData.ts) so it is a drop-in for the
existing auditLog store.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from enum import Enum
from typing import Optional

from pydantic import BaseModel, Field

# Not circular: models/govern_control_audit.py imports nothing from this module. The
# dependency is one-way on purpose - the structured record knows nothing about the audit
# envelope it is carried in, so it stays usable by the control routes' own responses.
from models.govern_control_audit import ControlActionRecord


class AuditCategory(str, Enum):
    GUARDRAIL = "guardrail"
    INCIDENT = "incident"
    APPROVAL = "approval"
    DEPLOYMENT = "deployment"
    CONFIG = "config"
    ENFORCEMENT = "enforcement"
    A2A = "a2a"
    # A fleet-control action: the agent kill switch and the five fleet controls in
    # api/routes/govern_agent_killswitch.py. Its own category rather than CONFIG or
    # ENFORCEMENT because the question an examiner asks of it is different - "who stopped
    # which agents, when, on what authority, and did it work" - and because ENFORCEMENT is
    # already taken by govern_enforcement_service's own events. These are the only events
    # that carry a structured `control_action` payload; see models/govern_control_audit.py.
    #
    # Adding a value here is safe and was checked rather than assumed: nothing in the
    # backend matches exhaustively over this enum (api/routes/govern_audit.py:97 validates
    # against it dynamically, and tests/test_demo_environment_seeder.py only asserts that
    # seeded rows use values that EXIST). The frontend needed two edits, both made:
    # AuditIncidents.tsx's `catBg` map is keyed by category and returns undefined for an
    # unknown one, which would have rendered an unstyled badge rather than failing loudly.
    CONTROL_ACTION = "control_action"


class AuditSeverity(str, Enum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    CRITICAL = "critical"


class AuditEventBase(BaseModel):
    category: AuditCategory
    severity: AuditSeverity = AuditSeverity.LOW
    actor: str = Field(..., min_length=1, max_length=240)
    summary: str = Field(..., min_length=1, max_length=500)
    action: str = Field(..., min_length=1, max_length=500)
    agent: Optional[str] = Field(default=None, max_length=240)
    evidence: Optional[str] = Field(default=None, max_length=500)
    # Decision-context ("why it happened") — distinct from action ("what happened").
    decision_context: Optional[str] = Field(default=None, max_length=4000)
    # ─────────── Compliance subject (which control / which framework) ───────────
    #
    # Added because the attestation write path had no audit trail at all. An attestation
    # is the compliance record of record - the thing a regulator asks for - and
    # api/routes/govern_compliance.py changed one with a DynamoDB put_item and nothing
    # else: no event, no before/after, no actor beyond the row's own `updated_by`.
    #
    # `agent` above could not carry this. The subject of an attestation change is a
    # control inside a framework, not an agent, and an examiner's question is "show me
    # every change to SR 26-2 control X", which needs both halves to be queryable
    # independently. Optional because every pre-existing event category (guardrail,
    # incident, approval, deployment, enforcement, a2a) has no control subject, and
    # stamping a placeholder on them would make a blank field look answered.
    control_id: Optional[str] = Field(
        default=None,
        max_length=240,
        description="Framework control this event is about, e.g. 'HKMA-R-5.3'. None for events with no control subject.",
    )
    framework_id: Optional[str] = Field(
        default=None,
        max_length=240,
        description="Framework the control belongs to, e.g. 'hkma-art'. None for events with no framework subject.",
    )


class AuditEventCreate(AuditEventBase):
    """Payload to append a new audit event. Timestamp/id are server-assigned.

    NOTE WHAT THIS DELIBERATELY CANNOT CARRY: `control_action`. That field is declared on
    `AuditEvent` below and NOT on `AuditEventBase`, so it is unreachable from this request
    model and a client cannot supply one. See the field's own note for the privilege
    reason.
    """


class AuditEvent(AuditEventBase):
    id: str = Field(default_factory=lambda: f"ae-{uuid.uuid4().hex[:12]}")
    ts: datetime = Field(default_factory=datetime.utcnow)
    created_by: Optional[str] = None
    # ─────────── Structured fleet-control record (server-assigned only) ───────────
    #
    # Set ONLY by services/govern_control_audit_service.py via the `control_action`
    # keyword on GovernAuditService.append(). Declared here, on AuditEvent, rather than on
    # AuditEventBase - and that placement is the security property, not a style choice:
    #
    #   `POST /govern/audit/events` takes an AuditEventCreate and is gated at Role.OPERATOR
    #   (api/routes/govern_audit.py:70). Arming the kill switch is gated at Role.ADMIN. So
    #   if this field were on the shared base it would be part of the create payload, and
    #   an OPERATOR - who cannot arm anything - could POST a fabricated record of an
    #   ADMIN-only containment action into the examiner-facing log. A forged audit row is
    #   worse than a missing one.
    #
    # The whole model is persisted as `data = json.dumps(model_dump(mode="json"))` by
    # GovernAuditService._to_item, so the nested record round-trips with no extra
    # serialization work and no schema migration on the table.
    control_action: Optional[ControlActionRecord] = Field(
        default=None,
        description=(
            "The structured fleet-control record, present only on CONTROL_ACTION events. "
            "Server-assigned: it is absent from AuditEventCreate so a client cannot forge "
            "one."
        ),
    )
