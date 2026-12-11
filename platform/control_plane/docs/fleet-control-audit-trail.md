# Fleet-control audit trail

**Status:** implemented 2026-10-28. Backend only; the records surface in the existing
Audit Trail view with no new frontend fetch.

## The defect this closes

Arming the agent kill switch produced a `logger.warning` and nothing else. For a control
that attaches an IAM `Deny` to an execution role carrying up to **thirteen** agents on this
estate, a log line is not an audit trail: it is not queryable, it does not outlive the
container's log retention, nothing in AVA reads it back, and it cannot be handed to an
examiner. HKMA circular B1/15C Annex A R.4 expects "auditable records" of exactly this.

**Eight** route handlers in `api/routes/govern_agent_killswitch.py` mutate AWS, and all
eight had the same gap — not two. The original scoping named only arm and disarm:

| Endpoint | AWS write |
|---|---|
| `POST /{agent_id}/arm` | `iam:PutRolePolicy` |
| `POST /{agent_id}/disarm` | `iam:DeleteRolePolicy` |
| `POST /fleet/kill` | `iam:PutRolePolicy` x every execution role in the fleet |
| `POST /fleet/kill/undo` | `iam:DeleteRolePolicy` x every execution role in the fleet |
| `POST /fleet/restrict-role` | `iam:PutRolePolicy` on one shared role |
| `POST /fleet/log-only` | `bedrock-agentcore:UpdatePolicy` |
| `POST /fleet/pattern-filter` | `bedrock:UpdateGuardrail` |
| `POST /fleet/pattern-filter/undo` | `bedrock:UpdateGuardrail` |

`POST /fleet/attempt/{action}` is deliberately excluded: by construction it writes nothing
(it is the honest-refusal endpoint for the seven unachievable actions). The exclusion is
named explicitly in the census gate so that it is a decision rather than a gap.

## This is not a second audit store

`services/govern_audit_service.py` already owns an append-only DynamoDB log — the
`GOVERN_AUDIT` table, `pk="AUDIT"`, `sk="<ts>#<id>"` — with the degrade/buffer/retry
machinery, and it is already read by `GET /govern/audit/events/feed` and rendered by
`AuditIncidents.tsx`. Control actions are written **there**, under a new
`AuditCategory.CONTROL_ACTION`, carrying a structured `ControlActionRecord`.

Consequences worth knowing:

- **No new AWS resource.** Verified in `infrastructure/environments/dev/main.tf:887-929`:
  the table exists, is `PAY_PER_REQUEST`, declares `point_in_time_recovery { enabled = true }`,
  and has no TTL block (so nothing expires the records).
- **No new IAM grant.** `dynamodb:PutItem` and `dynamodb:Query` are already allowed on
  `aws_dynamodb_table.govern_audit.arn` by the `dynamodb-access` inline policy
  (`main.tf:368-392`).
- **No schema migration.** `GovernAuditService._to_item` persists the whole model as
  `data = json.dumps(model_dump(mode="json"))`, so the nested record round-trips as-is.

## Ordering: act, then audit

Every record describes an action that has **already happened**. The two alternatives were
rejected for concrete reasons:

- **Audit-then-act, blocking** makes the audit write a precondition of containment. A
  throttle, an expired credential, or a table missing in the resolved region would then
  stop an operator containing an agent during an incident. Rejected outright.
- **Audit-then-act, non-blocking** is strictly worse than act-then-audit rather than a
  trade: the record can only state an *intent*, so it cannot carry the per-limb outcome,
  the error code, the measured blast radius, or whether the IAM write landed — the fields a
  reviewer needs most. It also writes rows for actions a precondition then refuses.

Act-then-audit loses AVA's record if the process dies between the AWS write and the
DynamoDB write. That window is covered twice, and neither cover is the new code:

1. The existing `logger.warning` lines are **kept**, not replaced. They are in-process with
   no network call.
2. **CloudTrail** independently records the `iam:PutRolePolicy` / `iam:DeleteRolePolicy` /
   `bedrock:UpdateGuardrail` call itself. So AWS non-repudiably records the *action*; what
   this adds is the *attribution and intent* layer — reason, principal, whether that
   principal was verifiable, and the blast radius as measured at the time — none of which
   CloudTrail can know.

A write failure can never fail the control (`record()` is documented never to raise and is
called after the action) and is never silent: it is reported in the response receipt, by
`GovernAuditService.append`'s own WARNING when it buffers, and at ERROR if the recorder
itself raises.

## Only live runs are recorded

A dry run calls no AWS API and changes nothing — it is a read, and `arm` with
`dry_run=true` is what the UI calls to *render a plan*. Recording dry runs would write a
row of the examiner-facing log per page load and bury the rows that matter. The route's own
pre-existing convention (`if not body.dry_run: logger.warning(...)`) already drew the line
in the same place. `dry_run` is nevertheless stored on every record, so a later decision to
record plans cannot silently change what an existing row means.

## The honesty properties, and why each exists

### An unmeasured count is `None`, never `0`

Every count on `ControlActionRecord` is `Optional`. **`None` means not measured; `0` means
measured zero.** A zeroed blast radius reads as "this action touched nobody else" — a
measured all-clear invented from an absent measurement, on an estate where 38 agents share
18 roles and one role carries 13.

- The **per-agent** kill switch resolves one role and does **not** walk the fleet. Paying
  for a fleet-wide AWS read on the containment path would add latency and a failure surface
  to the one control that has to work during an incident. So its records carry `None` plus
  a `blast_radius_note` that says so and names `POST /fleet/restrict-role`, which does
  measure it. The role acted on is still recorded, so reach is re-derivable.
- The **fleet** actions already ran the walk, so their counts are copied verbatim —
  including `blast_radius_complete`. `complete=false` means the walk did not finish and
  every count is a **floor**; a floor presented as a total is the same fabrication as a
  zero presented as a measurement.

### The principal is not laundered

`core.rbac.authenticated_principal` returns three shapes, and they are not equally
trustworthy: a verified JWT `email` claim; a dev-bypass string
(`"<header> (dev-auth, unverified)"` or `"dev-auth (unverified)"`) whose value came from a
client-supplied header; or `None`. `principal_verification` records which, as
`verified` / `dev_bypass` / `unattributed`, and the principal string is stored **verbatim
including its `(unverified)` suffix** — the suffix is the evidence.

`unattributed` is deliberately distinct from `dev_bypass`: "nobody could be identified" and
"somebody typed a name into a header" are different findings. The `actor` field on the
audit event is the literal `"unattributed"`, which is a word no principal can be — a
plausible-looking name in a blank audit field is worse than a blank, because nobody goes
looking for it.

### A placeholder reason is not a justification

`AgentKillSwitchRequest.reason` is required with `min_length=8`. The **disarm** route takes
no body, and the service fills its response's `reason` with the literal string `"disarm"`.
Storing that would read as though an operator had justified *releasing* a containment. So
disarm gained an **optional** `reason` query param (backward compatible — a required body
on a live destructive endpoint would break callers mid-incident), and the record carries
`reason_supplied: false` with a null reason when it is omitted.

### The record is not a write-only field

This repo has a named defect class: a value is written and no aggregate reads it
(`hop_coverage` is terminal — rendered in one component, consumed by nothing). The records
are consumable three ways:

1. **`GET /govern/agent-killswitch/audit/actions`** (VIEWER) returns a `ControlActionFeed`
   whose counts *read* the structured fields: `applied`/`failed`/`refused` off `outcome`,
   `unverified_actor` off `principal_verification`, `unmeasured_blast_radius` off the
   Optional-means-unmeasured rule. Every count is computed off one list in `build()` so
   they cannot disagree. `unverified_actor` is the one to look at: it is how many
   containment actions on this estate have an actor that is not evidence — under the
   dev-auth bypass, all of them.
2. The **existing audit log**. Same table, same partition, so `GET /govern/audit/events/feed`
   returns them and the Audit Trail view renders them with no new fetch.
3. The **`audit` receipt** on each control response (`ControlAuditReceipt`).

VIEWER rather than ADMIN on the read: reviewing who armed a kill switch is an oversight
function, and gating it behind the role that can *perform* the action would mean the
reviewers are the actors. The record carries no unmasked ARN — targets are copied
already-masked from the action's own response.

### A client cannot forge a record

`control_action` is declared on `AuditEvent`, **not** on `AuditEventBase`. That placement
is the security property: `POST /govern/audit/events` takes an `AuditEventCreate` at
`Role.OPERATOR`, while arming the kill switch needs `Role.ADMIN`. On the shared base, an
OPERATOR who cannot arm anything could POST a fabricated record of an ADMIN-only
containment into the examiner-facing log. It is set only via the `control_action` keyword
on `GovernAuditService.append()`, which only server code can reach.

## Region: this one route is tier 1

The rest of the router is tier 2 (the **governed** fleet,
`region_config.get_governed_regions()[0]`). The audit write and read are tier 1 — AVA's own
table region, `region_config.table_region("GOVERN_AUDIT")`, the same resolution
`api/routes/govern_audit.py:38` uses. Writing records into the governed region would
scatter the examiner-facing log across every region AVA governs, and on a dev host the
tiers resolve to **different** regions, so the mistake would not appear locally as an error
— just as rows nobody can find.

## Files

| File | Change |
|---|---|
| `backend/src/models/govern_control_audit.py` | **new** — `ControlAction`, `PrincipalVerification`, `ControlActionRecord`, `ControlAuditReceipt`, `ControlActionFeed` |
| `backend/src/services/govern_control_audit_service.py` | **new** — the recorder, the two response adapters, `classify_principal`, the read feed |
| `backend/src/models/govern_audit.py` | `AuditCategory.CONTROL_ACTION`; `control_action` on `AuditEvent` only |
| `backend/src/services/govern_audit_service.py` | `append(..., control_action=)`; `was_buffered()` |
| `backend/src/models/govern_agent_killswitch.py` | `audit` receipt on the response |
| `backend/src/models/govern_fleet_actions.py` | `audit` receipt on the response |
| `backend/src/api/routes/govern_agent_killswitch.py` | 8 handlers wired; `GET /audit/actions`; optional `reason` on disarm |
| `backend/tests/test_govern_control_audit.py` | **new** — 39 tests, 23 mutations proven RED |
| `frontend/src/api/client.ts` | category union widened; `governControlAuditApi`; typed record/feed/receipt |
| `frontend/src/components/govern/mockData.ts` | category union widened |
| `frontend/src/components/govern/AuditIncidents.tsx` | `catBg` entry + "Fleet Control" filter |

## Deployment

The backend container has **no source mount**, so none of this is on the wire until:

```bash
cd platform/control_plane
docker compose build backend && docker compose up -d --force-recreate backend
```

The frontend serves a host-built `dist/`, so a frontend rebuild needs `npm run build` on
the host **before** `docker compose build frontend`.

## Known gaps

- **`GET /audit/actions` is not yet rendered by any component.** The typed client wrapper
  (`governControlAuditApi.actions()`) exists and the records already appear in the Audit
  Trail view via the shared feed, but the dedicated aggregates (`unverified_actor` in
  particular) have no surface of their own.
- **The per-agent blast radius stays unmeasured** by design. If a measured co-occupant
  count on `arm` is wanted, the fleet walk has to be paid for on the containment path —
  that is a deliberate trade, not an oversight.
- **A record buffered during a DynamoDB outage is lost on restart.** The receipt says so
  (`live: false`, `source: "memory"`). CloudTrail still holds the action.
