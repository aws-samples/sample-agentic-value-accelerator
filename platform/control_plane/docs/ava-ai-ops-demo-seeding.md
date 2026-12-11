# Seeding AI Ops demo data into the live operations store

How to put believable incidents, changes and SLA targets in front of a demo
audience without lying about provenance, and how to take them out again
afterwards.

> **Status 2026-10-26 — corrected against the code after substantial drift.** Nine
> claims in the previous revision were wrong. The one that cost real time: the
> documented `docker compose exec` command named `/app/scripts/...`, **a path that
> does not exist in the backend image** — the Dockerfile never copies
> `platform/control_plane/scripts/` and no bind mount supplies it, so every
> documented invocation failed with `No such file or directory`. The correct form
> pipes the script in over stdin (§3), which is what both scripts' own docstrings
> already said.
>
> Five other corrections all point the same way: capabilities the doc described as
> missing **now exist**, and each one's code comment narrates the old behaviour this
> doc was still asserting. `PATCH /changes/{id}` exists, so a nonzero CFR is
> reachable. `Incident.ttd_minutes` has a writer. `detected_at`/`resolved_at` are
> settable through the API, so a realistic MTTR is seedable. Three of five SLA
> metric types are evaluated for real against CloudWatch. Every ops writer now
> invalidates the metrics cache, so the "5-minute lag" is gone. Details inline,
> each marked **Corrected 2026-10-26**.
>
> **Corrected 2026-10-30: that "open code defect" is FIXED, and this notice was the
> last thing still asserting it.** The read-back block no longer uses `[...]` on any
> key — every lookup in `seed_ai_ops_demo.py` is `met.get(<key>, _MISSING)`, including
> `met.get('fleet_health_pct', _MISSING)`, so a renamed or absent field prints a
> placeholder instead of raising. Verified by reading the block, not the commit
> message: `grep -n availability_pct seed_ai_ops_demo.py` returns exactly ONE hit, and
> it is inside the comment that narrates this fix in the past tense.
>
> **A successful seed now ends cleanly. If you see a traceback, it is real — do not
> dismiss it.** The earlier text here told operators to treat a `KeyError` as success,
> which is dangerous advice for a write-mode script pointed at a live DynamoDB store:
> it trains you to ignore the one signal that distinguishes a partial write from a
> complete one.

Two scripts do the work:

```
platform/control_plane/scripts/demo/seed_ai_ops_demo.py       # dry-run by default; --yes writes
platform/control_plane/scripts/demo/teardown_ai_ops_demo.py   # --yes required; marker-scoped
```

> **Scope.** Three DynamoDB-backed stores behind **Govern → AI Ops**
> (`/govern/operations`): the `INCIDENT`, `CHANGE` and `SLA` partitions of
> `fsi-control-plane-govern-operations`. Nothing else. Alerts stay real
> CloudWatch, on-call stays empty, and **Citizen Developer AI is deliberately
> excluded** — see §1 and §6.

---

## 1. What this is for, and what it will not touch

The AI Ops module is honest to the point of being a poor demo. Every reliability
tile reads "Not measured" because the account genuinely has no incidents, no
change records and no SLA definitions. The gating is correct; there is just
nothing to show. This seeds the three stores so the walkthrough has something to
walk through.

### Why Citizen Developer AI (EUC) is not seeded

The tempting move is to seed the Citizen Developer AI tab too, since it is the
most visually impressive surface in the module. Do not. The channel that makes
that tab look real is the **device digest in CloudWatch Logs**
(`/ava/govern/euc/agent-digest`, read via Logs Insights — see
`ava-govern-euc-endpoint-telemetry.md`), and:

**CloudWatch Logs has no `DeleteLogEvents` API.** There is no operation, at any
permission level, that removes an individual log event. The only ways to get rid
of a seeded event are to `DeleteLogGroup` the whole group or to wait out the
retention period.

That group already holds a **genuine** device digest from the real collector. So
seeding it trades a reversible demo for an irreversible one: teardown would mean
destroying real telemetry, and anything short of that leaves fabricated device
records sitting in the same query results as measured ones, permanently, with no
marker a Logs Insights query can be trusted to exclude.

**Measured 2026-10-26, so the scale of "real telemetry" is on the record** (via
`aws logs describe-log-groups` / `describe-log-streams` / `filter-log-events`,
read-only):

| | |
|---|---|
| Region | **`us-east-2`** — the LOCAL-COMPOSE region, not `GOVERN_AWS_REGION`, and **not** the deployed control-plane region (see the correction under this table) |
| Streams | 1, named `pipeline-validation` |
| Events | 1, at 2026-09-26T15:51:28Z (group created 2026-09-26T15:49:54Z) |
| Group size | 2,248 bytes |
| Retention | **90 days**, so the single event ages out around 2026-12-25 |

> **Corrected 2026-12-08: the Region row called `us-east-2` "the CONTROL-PLANE
> region".** The *measurement* is untouched and still stands — the group genuinely
> is in `us-east-2`, and `describe-log-streams` against `us-east-1` genuinely
> returns `ResourceNotFoundException`. The *gloss* was wrong. **The deployed
> control plane reads `us-east-1`** — measured 2026-12-07 from task definition
> `ava-cp-dev-110193-task:28` (cluster `ava-cp-dev-110193-cluster`, service
> `ava-cp-dev-110193-service`, all 4 running tasks on that revision setting
> `AWS_REGION=us-east-1` and `AWS_DEFAULT_REGION=us-east-1`); that read is
> second-hand here and **not independently re-verified**. `us-east-2` is the
> local-compose region, pinned in `docker-compose.override.yaml`. So this log
> group lives in the region the LOCAL stack resolves, and someone looking for it
> from the deployed control plane's region will not find it — which is the
> `ResourceNotFoundException` on the next bullet, read correctly.

The stream *name* reads like a transport test, but the **payload is a real
record**: a genuine Quick-desktop digest naming a real workstation, a real
federated principal, a real app version and real capability evidence. So the
claim above stands — do not "correct" it on the strength of the stream name, as
one review pass nearly did. Two refinements that follow from the measurement:

- It is **one** record, not a stream of them, and 90-day retention means "wait
  out the retention period" is a bounded real option rather than a theoretical
  one. The live EUC probe currently reports the group as holding "no agent digest
  events in the window", so the module already reads this channel as empty.
- Being in `us-east-2` matters if you go looking for it. `describe-log-streams`
  against `us-east-1` returns `ResourceNotFoundException`, which reads as "the
  collector was never deployed" rather than "wrong region".

This is recorded here because it is exactly the kind of decision someone
re-opens in three months, notices that `POST /govern/euc/ingest` writes to an
ordinary DynamoDB table (`fsi-control-plane-euc-agents`, which *would be*
deletable), and concludes the ban was over-cautious. It was not: the ingest table
is only one of four EUC channels, the tab's credibility comes from the digest
channel, and a half-seeded EUC surface that mixes a deletable table with an
undeletable log stream is worse than an empty one. **EUC stays out of scope as a
whole.**

> **Corrected 2026-10-26: that table does not exist.** `aws dynamodb
> describe-table --table-name fsi-control-plane-euc-agents` returns
> `ResourceNotFoundException` in **both** `us-east-1` and `us-east-2`, and the
> live `GET /api/v1/govern/euc/inventory` note says so itself ("The
> fsi-control-plane-euc-agents ingest table does not exist, so no pushed
> inventory is available"). The deletability argument was always hypothetical;
> it is now not even reachable without provisioning the table first. The
> exclusion rests on `DeleteLogEvents` not existing, which is an API fact and
> does not depend on this.

---

## 2. The honesty position

Read this section before running anything, and again before presenting.

Records are created **through the real POST routes** — `POST /incidents`,
`POST /changes`, `POST /sla` — never by writing DynamoDB directly. That is the
whole design constraint, and it has a precise consequence:

> `live=true, source=dynamodb` stays **truthful**. The rows genuinely are in the
> operations table. They passed the same Pydantic validation an operator's would.
> The provenance triple is not being faked.

What is fictional is the **content**. The store is honestly reporting a
dishonest world. Two failure modes follow, and both are about humans rather than
code:

1. **A demo audience can conclude the fleet has real incidents.** The badge says
   Live because the read *was* live. Nothing in the UI distinguishes a seeded
   `[DEMO]` incident from a real one except the title prefix. Say out loud that
   the incidents are seeded; the badge will not say it for you.
2. **A future engineer can mistake seeded rows for a real baseline.** Someone
   measuring "how many incidents does this account carry" three weeks from now
   finds nine and builds on it. The `[DEMO]` marker and this document are the
   only mitigations, which is why teardown is not optional hygiene.

### The pre-seed baseline, so it can be recognised and restored

**Corrected 2026-12-08: this line said "control-plane region `us-east-2`" with no
qualification.** The reading itself is kept — it was taken from inside the
**local-compose** backend container on 2026-09-28, and that container's tier-1
region is `us-east-2`, pinned in `docker-compose.override.yaml`. What was wrong is
the implication that this is the control-plane region generally: **the deployed
control plane reads `us-east-1`**, measured 2026-12-07 from task definition
`ava-cp-dev-110193-task:28` (all 4 running tasks on that revision set
`AWS_REGION=us-east-1`), second-hand here and **not independently re-verified**.
So the baseline below is the **us-east-2 copy** of the operations table, and the
two copies have diverged — `fsi-control-plane-govern-operations` held **51 items
in us-east-1 against 31 in us-east-2** (same 2026-12-07 read, also not re-verified
here). Re-measure through the deployed API before using this as a restore target
for the demo:

| Surface | Baseline |
|---|---|
| `GET /operations/incidents?days=30` | `total: 0`, `live: true`, `source: dynamodb` |
| `GET /operations/changes?days=30` | `total: 0`, `live: true`, `source: dynamodb` |
| `GET /operations/sla` | `total: 0`, `live: true`, `source: dynamodb` |
| `GET /operations/oncall/*` | `shifts_defined: 0` — no rota configured |
| `GET /operations/alerts/active` | **`total: 3`, `source: cloudwatch` — real alarms** |
| `metrics/summary` KPIs | `mttr_minutes`, `mttd_minutes`, `cfr_pct`, `availability_pct`, `sla_compliance_pct` **all null** |

And the store itself, scanned whole:

```
COUNTS: {'ALERT_SILENCE': 2}
  ALERT_SILENCE | 2026-09-14T20:32:23.015966#as-78fd34d243e6
  ALERT_SILENCE | 2026-09-14T20:32:23.462886#as-0423d6fe9ccc
```

**Those two rows are the entire pre-existing contents of the table, and they are
real.** They are expired, which is why `/alerts/silences` reports `total: 0`
while the partition holds two items — do not use the endpoint count to decide
whether the table is empty. Teardown must leave them untouched (§5).

The three active alerts are real CloudWatch alarms and are **not** seeded or
removed by either script.

### Marker scheme

The marker had to survive a round trip through the POST routes, and that rules
out the obvious choice. **Record ids cannot be set through the API**: `Incident.id`,
`ChangeRecord.id` and `SLATarget.id` are all `default_factory` UUID fields, and
none of `IncidentCreate`, `ChangeRecordCreate` or `SLATargetCreate` exposes an
`id`. Seeded rows therefore carry ordinary server-generated ids (`inc-`, `chg-`,
`sla-` + 12 hex) that look exactly like real ones.

So the marker lives in content the create payloads *do* control:

| Entity | Marker |
|---|---|
| Incident | `title` starts `[DEMO] `, plus **both** a `demo-seed` and an `AVA-DEMO-SEED:<slug>` entry in `tags` |
| Change | `title` starts `[DEMO] `, plus an `AVA-DEMO-SEED:<slug>` token in `notes` |
| SLA target | `name` starts `[DEMO] `, plus an `AVA-DEMO-SEED:<slug>` token in `description` |

> **Corrected 2026-10-26 — `AVA-DEMO-SEED:<slug>` is the load-bearing token and
> this table used to omit it.** Teardown requires **BOTH** the `[DEMO] ` prefix
> **AND** the `AVA-DEMO-SEED:` token before it will delete a row
> (`teardown_ai_ops_demo.py:74-97`). A row carrying only `demo-seed` in `tags` is
> skipped. The error direction is safe — teardown under-deletes rather than
> over-deletes — but anyone hand-seeding a row from the old table would find
> teardown silently refusing to remove it, and read that as a broken script.

Consequence for teardown: it cannot select by sort key. It must read each row's
`data` JSON blob and match the marker in there. That is slower and it is the
only correct way.

---

## 3. Running it

The compose file is `docker-compose.yaml` (**`.yaml`, not `.yml`** — `-f
docker-compose.yml` does not resolve) under `platform/control_plane`.

**Pipe the script in over stdin. Do not name a path inside the container.**

```bash
cd platform/control_plane

# 1. Dry run. Prints every record it would create and exits without writing.
docker compose exec -T backend python - < scripts/demo/seed_ai_ops_demo.py

# 2. Write.
docker compose exec -T backend python - --yes < scripts/demo/seed_ai_ops_demo.py
```

> **Corrected 2026-10-26 — the previous command could never have worked.** It was
> `docker compose exec -T backend python /app/scripts/demo/seed_ai_ops_demo.py`, and
> **`/app/scripts` does not exist.** Verified two ways: `backend/Dockerfile` has
> twelve `COPY` lines and none of them copies `platform/control_plane/scripts/`
> (the only `scripts` dirs in the image are `/app/fsi_foundry/scripts` and
> `/app/app_factory/scripts`); and `docker compose config` shows the backend has
> exactly three bind mounts — `~/.aws`, the LiteLLM config, and
> `./backend/data:/app/data` — none of which supplies it. Measured in the running
> container: `ls /app` yields `aaas app_factory applications data fsi_foundry
> litellm-config.yaml reference_implementations schemas src templates`.
>
> The stdin form works because `python -` reads the program from stdin and still
> passes the remaining words as `argv`. Both scripts are written for exactly this
> and say so in their own docstrings, so the old command contradicted the files it
> documented. It is also why the two scripts cannot import a shared module: they
> are piped in one at a time.

**Always dry-run first.** Not ceremony: the dry run is where you confirm the
script resolved the table and region you expect before anything is written.

**The host can also reach the backend**, contrary to what this section used to
claim ("every request returns HTTP 000, including `/health`"). Measured
2026-10-26 from Git Bash on the host, twice independently:

```
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8000/ping    -> 200
curl -s -o /dev/null -w '%{http_code}' http://localhost:8000/ping    -> 200
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8000/health  -> 200
```

Both hostnames answer, so it was never an IPv4/IPv6 `localhost` problem. The
container form above is still the recommended one — it needs no host Python able
to import `core.config` — but a host run with `--base-url http://127.0.0.1:8000`
is a legitimate fallback. If you *do* see a hang, check `/ping` before concluding
an outage: `/health` is SYNC and does DB + S3 I/O, so it cannot answer while the
40-token anyio threadpool is saturated. `/ping` 200 plus `/health` timeout means
**busy, not down**; `/health/threadpool` reports `in_use` / `capacity` /
`queue_depth`.

### Region is detected, never hardcoded

The seeder reads its target the same way the route does:

```python
settings.GOVERN_OPERATIONS_TABLE_NAME            # fsi-control-plane-govern-operations
region_config.table_region("GOVERN_OPERATIONS")  # us-east-2 under LOCAL compose
```

This matters because the two regions in play are different and easy to collapse:
the operations **table** is control-plane (tier 1), while `GOVERN_AWS_REGION`
(tier 2, `us-east-1`) is where the governed fleet and its CloudWatch metrics
live. An ambient `AWS_REGION` has previously pointed AVA's own tables at the
wrong region silently — nothing raises, the partition is just empty. If the dry
run names a region you did not expect, stop and fix the environment.

> **`us-east-2` IS THE LOCAL-COMPOSE ANSWER, NOT THE DEPLOYED ONE, AND THE SAME
> TABLE NAME IS POPULATED IN BOTH REGIONS.** Measured 2026-11-24. The comment
> above said `us-east-2` without qualification and a session acted on it: it
> deleted two stale seeded SLA targets and wrote three replacements to
> `fsi-control-plane-govern-operations` in **us-east-2**, confirmed them with a
> Scan, and the deployed demo went on serving the old two — because the deployed
> task reads **us-east-1**.
>
> The decisive read is the ECS task definition, never an inference from one API
> response: `aws ecs describe-task-definition --task-definition
> ava-cp-dev-110193-task:28` (cluster `ava-cp-dev-110193-cluster`, us-east-1)
> carries `AWS_REGION = us-east-1`, **no `GOVERN_AWS_REGION`** — so
> `govern_region` falls back to `region`, which is correct there, since the
> AgentCore runtimes are in us-east-1 too — and **no operations-table env var at
> all**, so the table name resolves from a code default.
>
> **The stale rows in the two regions had IDENTICAL item ids**
> (`sla-8c30f25635ab`, `sla-ec89c03a68f8`), which is what makes this
> undetectable by inspection. The known hazard is "a wrong-region read does not
> reliably come back empty"; this is its worst form — not a populated
> *different* table but a populated *duplicate*, so the wrong region returns
> rows that look exactly like the right answer.
>
> Two rules follow. **A write is not verified by reading it back from the region
> you wrote to** — verify through the deployed API, or read the task definition
> first and write to the region it names. And nothing reconciles the two copies,
> so local compose and the deployed demo will drift apart on their own.
>
> **Strengthened 2026-12-08: the two copies have now been measured apart, and the
> drift above is no longer hypothetical.** `fsi-control-plane-govern-operations` —
> this document's table — holds **51 items in us-east-1 against 31 in us-east-2**;
> `business-cases` 14 vs 8 and `prioritization` 11 vs 10 on the same read; all 23
> `fsi-control-plane-*` tables exist in **both** regions. Measured 2026-12-07,
> second-hand to this document and **not independently re-verified here**. Nothing
> reconciles them. So if the audience is looking at the **deployed** demo, the
> write has to land in **us-east-1** — the region `ava-cp-dev-110193-task:28`
> names — while the `docker compose exec` form in §3 resolves the LOCAL stack's
> `us-east-2`. That is exactly what the dry run is for: confirm the region it
> prints before you pass `--yes`.
>
> Both Terraform roots now default `aws_region` to **`us-east-1`**
> (`environments/dev/variables.tf:59` and `infrastructure/variables.tf:4`, read by
> me 2026-12-08), so the repo no longer points a reader at us-east-2 for tier 1.

### Attribution

Every request sends `x-user-email`. The development auth bypass is active
(`ENVIRONMENT=development`, and the backend logs `AUTH-GATE: development auth
bypass ACTIVE` on every process start), so `require_role(OPERATOR)` passes
regardless. But `create_incident` records `created_by=x_user_email or "unknown"`,
and a table full of incidents authored by `"unknown"` is precisely the
attribution defect that header was added to fix. Send it.

### Idempotency

Re-running with `--yes` does not double the data. The seeder lists existing
records first and skips or replaces anything already carrying the marker, so a
second run is a no-op rather than eighteen incidents. If you want a clean
re-seed, run teardown then seed.

---

## 4. What lights up

Seeded incidents reference real agent names (`regulatory_intelligence`,
`universal_router`, `customer_care_teammate`, the five `soc*` runtimes), so the
demo tells a true story about a real estate with fictional paperwork rather than
a fictional story about invented agents.

**The fleet numbers below are the seeder's own hardcoded constants, not a live
measurement.** `FLEET_TOTAL = 29` and the eight-entry `HEALTHY_RUNTIMES` list are
literals at `seed_ai_ops_demo.py:94-130`. Treat 29 as a snapshot of unknown age:
other repo artefacts carry different counts (a memory entry dated 2026-10-23 says
31 runtimes across 38 agents), and nothing re-measures this at run time. If the
count matters on stage, measure it then.

**Corrected 2026-10-26: there are four failure causes, not three**, and the
arithmetic only closes with all four. The seeder creates six incidents:

| Cause | Runtimes | Constant |
|---|---|---|
| 30-second AgentCore init ceiling | 7 | `INIT_CEILING_RUNTIMES` |
| MMDSv2 deprecation | 12 (`MMDSV2_TOTAL`), 5 named | `MMDSV2_CONFIRMED_RUNTIMES` |
| One HTTP 500 | 1 | — |
| Payload-contract mismatch (`payload-key`) | 1 | `seed:222-246` |

7 + 12 + 1 + 1 = **21 failing**, which is the figure quoted in the incident
description at `:208-212`. The old "three failure classes" left 21 unreconcilable,
and `MMDSV2_TOTAL = 12` was never mentioned at all. A sixth incident is a SEV4
on-call gap (`:247-267`), which is about process rather than a runtime.

| Surface | Before | After |
|---|---|---|
| AI Ops → **Incidents** | empty list | seeded incidents, newest first |
| AI Ops → **Changes** | empty list | seeded changes; all appear under **pending approvals** (see below) |
| AI Ops → **SLAs** | "No SLA targets are defined" | ~~targets exist, but `total` stays 0~~ — **superseded 2026-11-24, see below** |
| AI Ops → **Overview** | Active Incidents 0, MTTR "Not measured" | counts populate |
| Command Center → **Reliability & change** card | four em dashes + anti-vanishing footer | Changes count and CFR populate; the footer disappears |
| **Alerts** tab | 3 real alarms | unchanged — 3 real alarms |

### The KPI rules, stated exactly

The brief for this doc said *"`mttr_minutes` requires a RESOLVED incident and
`cfr_pct` requires a FAILED change — so if those two stay null after seeding, the
seed lacked those record types rather than the wiring being broken."* The first
half is right; the second half is close enough to mislead. What the code does:

- **`mttr_minutes` needs a RESOLVED incident**, and specifically one carrying
  `resolved_at` **and** `ttr_minutes` (`govern_operations_service.py:3853`).
  `ttr_minutes` is recomputed by `update_incident` whenever `resolved_at` is not
  `None`, so a create-then-PATCH produces it. **Corrected 2026-10-26: a realistic
  MTTR *is* seedable.** This section used to say "there is no API field to
  backdate either", which is false — `IncidentCreate.detected_at`
  (`models/govern_operations.py:387`) and `IncidentUpdate.resolved_at` (`:478`)
  both exist, both carry future-rejection validators, and `update_incident:1292`
  honours a supplied `resolved_at` over `utcnow()`. The old advice to "prefer
  leaving seeded incidents open" followed from the false premise and is dropped;
  it was also not actionable, because the seeder unconditionally resolves one
  incident (`resolve: True`, `seed_ai_ops_demo.py:224`) after
  `--resolve-delay-seconds` (default 90) with no flag to skip it. Do still say on
  stage what the number is: a backdated `detected_at` is a stated fiction, and an
  un-backdated one yields ~0 minutes, which is the flattering-number failure this
  module spent three commits removing.
- **`mttd_minutes` can now be populated. Corrected 2026-10-26** — this section
  used to say "nothing in the platform writes `Incident.ttd_minutes`", and there
  are 47 references to the field across `src/`. The writer is
  `govern_operations_service.py:1206`, which sets it when an **external**
  `detected_at` is supplied at create time; its own comment calls itself "the
  first writer this field has ever had". Omit `detected_at` and it stays null.
- **`cfr_pct` needs a change record, not a failed one.** It is
  `failed/total*100 if total > 0 else None` (`:3881`), so it flips from null to
  **`0.0`** the moment any change exists. **Corrected 2026-10-26: a nonzero CFR
  is now reachable through the API.** This section used to say there is no
  `PATCH /changes` route; `@router.patch("/changes/{change_id}")` exists at
  `routes/govern_operations.py:713` (`update_change_status`, OPERATOR role, body
  `ChangeStatusUpdate`). Legal transitions are `pending -> approved|rejected`,
  `approved -> deployed|rejected`, `deployed -> rolled_back`. Its docstring states
  that before it existed "the change-failure rate was STRUCTURALLY UNREACHABLE
  above 0%". `ChangeRecordCreate` still has no `status` field, so a change is
  still born `pending` and the seeder's changes still all land under pending
  approvals — reaching `rolled_back` takes three PATCHes.
- **`sla_compliance_pct`: three of five metric types ARE evaluated. Corrected
  2026-10-26.** This section used to say `_compute_sla_compliance` returns `None`
  for every `metric_type` on purpose. It does not: `latency`, `error_rate` and
  `throughput` are evaluated for real against CloudWatch through an evaluator
  dispatch (`govern_operations_service.py:2350-2455`, dispatch at `:2429-2433`).
  Only `availability` and unrecognised types return `None`. This matters for the
  seed — `SLAS[1]` is a `latency`/`ms`/`daily` target
  (`seed_ai_ops_demo.py:404-419`) and will take the live CloudWatch path, so what
  you get depends on whether that account has datapoints, not on the seeder.
  Unevaluated targets are still **omitted** from `slas` rather than filled with a
  plausible value, and still surface in the response `note` ("N of M SLA
  target(s) could not be evaluated and are omitted", `:2184-2187`). That prose is
  the module declining to invent a compliance figure. Do not read it as a bug.
- **THE SEEDED SLA TARGETS WERE UNEVALUATABLE FOR A REASON THE SEEDER CANNOT FIX,
  AND THEY HAVE BEEN REPLACED. Measured and acted on 2026-11-24.** Both seeded
  targets name the five `soc*` runtimes. Paginating `list_agent_runtimes` in
  us-east-1 returns **55 runtimes and ZERO beginning "soc"**, so neither target
  could ever be graded — they are exactly the permanently-broken row that
  `create_sla` was later taught to refuse at authoring time. "`total` stays 0" was
  therefore not a seeding quirk; it was two dead rows.
  - Replaced with three `latency` targets against runtimes that have real p99
    datapoints. The deployed surface moved from `live=false` / `slas: []` /
    "2 of 2 could not be evaluated" to **3/3 graded, 1 compliant / 2 breached,
    33.3%, `live=true`**.
  - **`SLAS[0]`'s 99.9% availability target was deliberately NOT recreated, and
    the arithmetic is why.** A ratio is only as fine as its denominator: measured
    over the real monthly window, the fleet logged **78 invocations and 0
    SystemErrors**, so the finest availability the sample can express is
    `100/78 = 1.28` points. The only statable values are 100% or ≤98.72% — there
    is no datapoint in between, and a 99.9% floor cannot be distinguished from a
    perfect score. Re-seeding it would restore an ungradeable row under a new
    name. Error-rate was skipped for the same reason: the only errors in the
    window are 2 of 4 calls to one tool.
  - **`SLAS[1]`'s 2000ms latency ceiling was also wrong for agents**, separately
    from naming dead runtimes. Across the runtimes that do publish p99, the
    monthly spread is roughly **1.4s to 202s**. A 2000ms ceiling passes almost
    nothing, so even pointed at live runtimes it would have read BREACHED on a
    healthy fleet. The templates in the UI were rewritten to 15s / 30s / 45s / 60s
    for the same reason; if you re-seed, use an agent-scale ceiling.
  - If you re-run the seeder, **check the region first** — see the boxed warning
    under "Region is detected, never hardcoded". The deployed demo reads
    us-east-1; seeding us-east-2 changes nothing a demo audience can see.
- **Fleet health stays null, and the field is `fleet_health_pct`.** It forwards
  fleet `pct_healthy` (`:3909-3916`), which is `None` while the CloudWatch health
  probe finds no datapoints for any agent. Unrelated to seeding. **Corrected
  2026-10-26: the field used to be called `availability_pct`** and was renamed
  across 13 files; `OperationsMetricsSummary` (`models/govern_operations.py:1267`)
  carries only the new name and there is no alias. **Corrected 2026-10-30: the
  read-back `KeyError` this bullet used to describe is FIXED.** Every lookup in the
  `--yes` read-back is now `met.get(<key>, _MISSING)`, so a renamed or absent field
  prints a placeholder rather than raising. A seed that ends in a traceback is
  therefore a REAL failure — the previous advice to treat a `KeyError` as success no
  longer applies and should not be followed, because it trains you to dismiss the one
  signal that separates a partial write from a complete one against a live store. A
  null `fleet_health_pct` in the summary is still expected and is not a seeding
  problem: it is the CloudWatch probe finding no datapoints, as the first half of this
  bullet describes.

### The Command Center tiles update immediately — the old 5-minute lag is fixed

`metrics/summary` is still cached for **300 s** (`_TTL_METRICS = 300`,
`govern_operations_service.py:126`, applied at `:3838`), but every ops writer now
invalidates it.

> **Corrected 2026-10-26.** This section used to say that `create_incident` and
> `create_change` invalidate only the `ops:incidents:` / `ops:changes:` prefixes
> and **not** `ops:metrics:summary:`, so the tiles could serve a stale all-null
> summary for five minutes. `_invalidate_derived_metrics()` (`:797-818`) clears
> `ops:metrics:summary:{table}` and the `ops:metrics:trends:{table}:` prefix, and
> is called by `create_incident` (`:1232`), `update_incident` (`:1362`, `:1398`),
> `create_sla` (`:2117`), `create_change` (`:3617`) **and** `update_change_status`
> (`:3744`). Its own docstring describes the old asymmetry as the defect it fixed:
> "`create_sla` was the only writer that got this right, which made the
> inconsistency look like a data problem rather than a caching one."
>
> Two pieces of old advice are therefore obsolete: there is no longer a reason to
> post SLA targets last (`seed_ai_ops_demo.py:771-774` still gives that
> rationale), and a tile that looks unchanged after a seed is now a real finding
> rather than an expected lag. Investigate it instead of waiting it out.

If you do need to clear the caches by hand — the store is an in-process dict, so
`docker compose restart backend` empties it. Note that a `restart` is sufficient
*only* for cache clearing; any backend **code** change needs
`docker compose build backend && docker compose up -d --force-recreate backend`,
because the backend has no source volume mount.

---

## 5. Teardown

```bash
cd platform/control_plane

# Dry run FIRST. This is the default, and it lists exactly what would be deleted.
docker compose exec -T backend python - < scripts/demo/teardown_ai_ops_demo.py

# Delete.
docker compose exec -T backend python - --yes < scripts/demo/teardown_ai_ops_demo.py
```

`--yes` is mandatory to delete anything; there is no accidental-invocation path.

> **Corrected 2026-10-26, twice.** The path form (`/app/scripts/...`) never
> existed — see §3. And this section used to imply teardown has no dry run:
> teardown takes an explicit `--dry-run` flag (`teardown_ai_ops_demo.py:125`) and
> **dry run is its default** (`delete = args.yes and not args.dry_run`, `:124-128`;
> `mode = "DELETE" if delete else "DRY-RUN"`, `:129`). Use it. On a marker-scoped
> destructive script against a live table, a free preview of the exact `pk`/`sk`
> pairs is worth taking every time.

**Teardown goes direct to DynamoDB, and it has to.** There are **no DELETE
routes** for incidents, changes or SLA targets — the only `router.delete` in
`govern_operations.py` is `/alerts/silences/{silence_id}`. This is the one place
the "always go through the API" rule is impossible to keep, so it is the one
place the script touches the table directly, with `delete_item` on an exact
`pk`/`sk` pair.

The key shapes are **not uniform**; read them per entity rather than assuming one
pattern:

| Partition key | Sort key | Built at |
|---|---|---|
| `INCIDENT` | `{created_at.isoformat()}#{id}` | `govern_operations_service.py:1220` |
| `CHANGE` | `{requested_at.isoformat()}#{id}` — `requested_at`, not `created_at` | `:3605` |
| `SLA` | `{id}` — bare id, no timestamp prefix | `:2106` |
| `ALERT_SILENCE` | `{ends_at.isoformat()}#{id}` — **`ends_at`, not `created_at`**; never deleted by this script | `:1881` |

> **Corrected 2026-10-26:** the `ALERT_SILENCE` row read `created_at`. It is
> `ends_at`. This also explains §2's baseline listing: the two timestamps printed
> there are **expiry** times, which is consistent with both rows being expired —
> a reader who believed the old table would have mis-dated those rows by however
> long their silence window was.

> **Teardown must never delete a record lacking the marker.** It queries each
> partition, parses every row's `data` blob, and deletes only rows carrying
> **both** the `[DEMO] ` prefix **and** the `AVA-DEMO-SEED:` token (see §2 —
> the prefix alone is not sufficient). Anything unparseable or unmarked is
> partitioned into `skipped` and **printed**, not removed; only `to_delete`
> reaches `delete_item`.
>
> It does `read_partition(table, "ALERT_SILENCE")`, so the two real rows named in
> §2 **are** read — read-only, and they can never be deleted because they carry
> no marker. The script's own comment at `teardown_ai_ops_demo.py:149-150` claims
> "this script never queries that partition", which is false about itself; the
> marker check, not the partition list, is what protects those rows. Do not rely
> on the comment.

After teardown, verify against the §2 baseline — incidents/changes/SLA back to
`total: 0` with `live: true`, the five KPIs back to null, alerts still 3. Clear
the caches or wait out the TTL before believing the tiles, for the same reason as
§4.

---

## 6. What this deliberately does not seed

| Surface | Why not |
|---|---|
| **Citizen Developer AI / EUC** | CloudWatch Logs has no `DeleteLogEvents`; seeded events would be unremovable short of dropping a log group that holds a real device digest. Full reasoning in §1. |
| **On-call** | **No write route exists.** `/operations/oncall/current`, `/schedule` and `/policies` are all GET. Populating a rota means configuring a PagerDuty token so the real source answers, or writing `ONCALL` rows directly — and a direct write is exactly the provenance lie §2 exists to avoid. `shifts_defined: 0` is honest and the UI already explains it: nothing is scheduled, so nothing is uncovered. |
| **Alert rules** | Out of scope by decision. `POST /alerts/rules` exists and requires ADMIN, but rules are configuration rather than history; they change what the module *does* rather than what it *shows*, and a leftover demo rule is a behavioural change, not a stale row. |
| **Alert silences** | Not seeded, and the 2 pre-existing real rows are never deleted. See §2 and §5. |
| **Active alerts** | Real CloudWatch alarms. AVA never calls `SetAlarmState`; alarm history stays truthful. |

---

## Related

- `scripts/demo/seed_ai_ops_demo.py`, `scripts/demo/teardown_ai_ops_demo.py` — the scripts this documents
- `docs/ava-govern-euc-endpoint-telemetry.md` — the EUC collection contract, and why §1's exclusion is not laziness
- `backend/src/services/govern_operations_service.py` — partition keys, KPI gating, and the archaeology on `_compute_sla_compliance`
- `backend/src/api/routes/govern_operations.py` — the route surface, including which verbs do not exist
- `frontend/src/components/govern/AiOpsZone.tsx` — the Command Center tiles and their "Not measured" gating
