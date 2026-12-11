#!/usr/bin/env python3
"""Turn a fresh AVA deployment into a populated Govern demo environment.

This is the ORCHESTRATOR. It does not reimplement seeding; it runs the stage
seeders in dependency order, adds the stores that had none, and refuses the two
that cannot be seeded honestly. Read `REFUSALS` before asking why something is
missing.

    python seed_demo_environment.py                    # dry run, writes nothing
    python seed_demo_environment.py --yes               # write
    python seed_demo_environment.py --stage compliance  # one stage
    python seed_demo_environment.py --teardown --yes    # remove seeded rows only

WHY IT WRITES THROUGH THE HTTP API AND NOT DYNAMODB
    Every stage posts to the real route, so it passes exactly the validation an
    operator's request would and the surface's `live=true, source=dynamodb`
    provenance stays TRUTHFUL. A row written straight to DynamoDB would render
    under a Live badge while never having passed the code path the badge implies.
    DynamoDB is read ONLY to answer "is this already seeded", because several
    partitions have no list route (see `seed_ai_ops_demo` for the same
    reasoning).

THE MARKER SCHEME IS IMPORTED, NOT RESTATED
    A row counts as seeded only if BOTH hold: its human-visible name starts with
    `[DEMO] `, AND the literal token `AVA-DEMO-SEED` appears in the row carrying a
    per-row slug. The frontend classifier (`incidentProvenance.ts`) checks the tag
    first and the title prefix second, and only ever shows a Live badge when the
    seeded count is zero. Both constants are imported from `seed_ai_ops_demo` so
    this file cannot drift from the classifier that reads them.

    Do NOT "simplify" this to a title prefix alone. A prefix inside a clamped
    string is six characters a demo viewer will miss; the tag is what makes the
    Demo chip render. Six incidents once shipped badged `Live (dynamodb)` with
    `[DEMO]` buried in the title - technically true, materially misleading.

REGION: TWO TIERS, BOTH EXPLICIT, BOTH ASSERTED
    `region_config` defines three tiers: tier 1 is the control plane (AVA's own
    `fsi-control-plane-*` tables), tier 2 is the governed fleet, tier 3 is
    botocore-pinned global services. A fresh demo deployment normally puts tiers 1
    and 2 in the SAME region, which is why both default to us-east-1 - but they
    stay separate parameters so a split estate still works.

    This is asserted rather than assumed because getting it wrong does NOT raise.
    A reader pointed at the wrong tier finds an empty region and reports a
    measured zero, so a mis-seeded demo renders as "nothing to govern" and looks
    broken rather than unseeded. That exact failure is live in one dev
    environment today: the incident store holds 16 items in us-east-2 while the
    backend probes us-west-2 and reports the store unreachable.

    MEASURED 2026-10-26 in this checkout, and the reason the defaults below are
    not blindly trusted: `platform/control_plane/.env` declares
    `AWS_REGION=us-east-2`, and all three tables this script writes
    (`fsi-control-plane-govern-{compliance,audit,operations}`) exist ONLY in
    us-east-2 - a probe of us-east-1 and us-west-2 returns
    ResourceNotFoundException for every one of them. Meanwhile an exported
    `AWS_REGION=us-west-2` in the operator's shell BEATS that .env for any host
    process, so `region_config` resolves us-west-2 while the backend serves
    us-east-2. Pass `--tier1-region us-east-2` (and set AWS_REGION to match) in
    this environment. The assertion exists to make that mismatch loud instead of
    letting it read an empty region and report a measured zero.

    CLARIFIED 2026-12-08, because the paragraph above is about a LOCAL stack and
    reads like a statement about the platform. The us-east-2 it names comes from
    `platform/control_plane/.env` / `docker-compose.override.yaml`, which pin the
    LOCAL-COMPOSE region. The DEPLOYED control plane reads us-east-1 - measured
    2026-12-07 from task definition `ava-cp-dev-110193-task:28` (all 4 running
    tasks on that revision set `AWS_REGION=us-east-1` and
    `AWS_DEFAULT_REGION=us-east-1`); not independently re-verified here. So
    `--tier1-region us-east-2` is correct for a local stack ONLY; for the
    deployment the defaults below (us-east-1) are already right, and the
    2026-10-26 measurement above should not be copied into a deployment decision.
    Nothing reconciles the two regions' copies of these tables.

WHAT EACH IMPLEMENTED STAGE WRITES, AND WHERE THE MARKER LIVES
    None of these record types has a `tags` list, so the marker carrier differs
    per type. In every case the PREFIX and the TOKEN sit in fields that can be
    edited independently, which is the point: a row that satisfies only one test
    is treated as NOT ours and is left alone by teardown.

      compliance  PUT  /govern/compliance/frameworks/{fw}/controls/{ctl}
                  prefix -> `notes`      token -> `notes` and `owner`
      audit       POST /govern/audit/events
                  prefix -> `summary`    token -> `evidence` and `decision_context`
      alert rule  POST /govern/operations/alerts/rules
                  prefix -> `name`       token -> `description`

    `status` on an attestation is a HYPHENATED enum - `pass`, `in-progress`,
    `fail`, `not-started`. `in_progress` 422s. The row specs below were first
    written with the underscore spelling and would have failed every write.

TEARDOWN IS IMPLEMENTED HERE, NOT DELEGATED
    `teardown_ai_ops_demo.py` states in its own docstring that it touches exactly
    three partitions of the operations table, and that guarantee is worth more
    than code reuse - so this script does not widen it. `--teardown` runs that
    script for the ai-ops stage and handles its own three stages itself.

    None of the three has a usable DELETE route, verified:
      * compliance has no DELETE at all (only GET/PUT/POST on that router);
      * audit events are append-only BY DESIGN - documented as such in
        `models/govern_audit.py` - so there is no route and never will be;
      * `/alerts/rules` has no DELETE (the UI renders a PendingDataBadge saying
        so); `/alerts/silences/{id}` exists but EXPIRES in place rather than
        deleting, because the sk embeds the original end time.
    So teardown reads the row, takes its real pk/sk off the row itself, and
    deletes. Reconstructing an sk would silently delete nothing and report
    success.

    Deleting from the AUDIT partition deserves its own sentence, because an audit
    trail that can be pruned is weaker evidence than one that cannot. Teardown
    removes ONLY rows carrying both markers. The real `attestation-update` events
    that stage 1's writes emit carry NEITHER marker - the route composes their
    summary itself - so they survive teardown, and the trail keeps a record that
    the seeder wrote and then removed demo rows. That is the correct outcome and
    it is why this script does not try to "clean up after itself" completely.

A 200 IS NOT PROOF THE ROW LANDED
    Both the compliance service and the operations service fall back to a
    process-local in-memory dict when the table is unreachable, and STILL return
    the created object with a 2xx. A seeder that trusted the status code would
    report success for rows that exist only inside the uvicorn worker and vanish
    on restart - and they would render under a Live badge until it did. So every
    stage here re-reads DynamoDB directly after writing and reports the store's
    count, not the route's.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional

HERE = Path(__file__).resolve().parent
BACKEND_SRC = HERE.parent.parent / "backend" / "src"
sys.path.insert(0, str(BACKEND_SRC))

# The marker scheme lives in exactly one place. See the module docstring.
#
# NOTE this makes the orchestrator unpipeable: `seed_ai_ops_demo.py` is written to
# be fed to `python -` over stdin and says so, but an import needs a real file on
# disk. Run this one as a file.
sys.path.insert(0, str(HERE))
from seed_ai_ops_demo import (  # noqa: E402
    MARKER,
    TITLE_PREFIX,
    marked_slug,
    slug_tag,
)

DEFAULT_REGION = "us-east-1"

#: Table keys as `region_config.table_region` spells them, paired with the
#: `core.config.settings` attribute holding the name. Resolved through the
#: backend's OWN settings so this script and the API cannot disagree about which
#: table in which region they are talking about.
TABLE_KEYS = {
    "GOVERN_COMPLIANCE": "GOVERN_COMPLIANCE_TABLE_NAME",
    "GOVERN_AUDIT": "GOVERN_AUDIT_TABLE_NAME",
    "GOVERN_OPERATIONS": "GOVERN_OPERATIONS_TABLE_NAME",
}

PK_AUDIT = "AUDIT"
PK_ALERT_RULE = "ALERT_RULE"


def delegate_env() -> dict:
    """Environment for a shelled-out delegate, with the backend src on PYTHONPATH.

    `seed_ai_ops_demo.py` and `teardown_ai_ops_demo.py` both `from core import
    region_config`, and NEITHER puts the backend src on sys.path itself. That is
    not an oversight: their documented invocation is
    `docker compose exec -T backend python - < script.py`, where the module is
    already importable as `/app/src` and where, being piped over stdin, the
    script has no `__file__` to derive a path from anyway.

    A subprocess does not inherit the parent's `sys.path`, so shelling out to
    them from the host failed with `ModuleNotFoundError: No module named 'core'`
    - and because the failure is an import, it happens before the delegate
    prints anything, so it looked like a stage that did nothing rather than one
    that crashed.

    This orchestrator DOES know where the backend src is, so it tells the child
    rather than editing the child's contract. Any existing PYTHONPATH is
    preserved and prepended to, not replaced.
    """
    env = dict(os.environ)
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = (
        f"{BACKEND_SRC}{os.pathsep}{existing}" if existing else str(BACKEND_SRC)
    )
    return env


# ─────────────────────────────────────────────────────────────────────────────
# What this script will NOT do, and why. These are deliberate.
# ─────────────────────────────────────────────────────────────────────────────
REFUSALS = {
    "deployments": (
        "POST /api/v1/deployments triggers a REAL deployment - Step Functions, "
        "CodeBuild, and live AWS infrastructure with a real bill. There is no "
        "dry/fixture mode on that route. Seeding the deployments table through the "
        "API would provision infrastructure; writing it directly would put rows "
        "under a Live badge that never passed the deploy path. Both are wrong, so "
        "this script does neither.\n"
        "        Consequence for the demo: deployment surfaces render EMPTY, and "
        "that is CORRECT - the table genuinely has 0 items. An empty surface over "
        "an empty store is the doctrine working, not a gap to paper over.\n"
        "        If a populated deployments view is wanted, deploy one real "
        "template to the demo account. That is a deployment decision, not a "
        "seeding one."
    ),
    "finops-spend": (
        "`fsi-control-plane-finops-spend` has NO write route anywhere in the API - "
        "verified: govern_cost.py exposes no POST, PATCH or PUT. Its only writer is "
        "the spend-aggregator Lambda on a 5-minute EventBridge schedule, which "
        "aggregates from Cost Explorer.\n"
        "        So spend data cannot be seeded through a route, and a direct "
        "DynamoDB write would be the first thing in this script to render under a "
        "Live badge without passing the writer's own code path.\n"
        "        Two further traps if anyone adds this later. (1) The reader "
        "selects a single declared grain; the aggregator defaults to writing all "
        "four (hourly/daily/weekly/monthly), and seeding more than one grain "
        "double-counts the same dollars. (2) The table also holds a non-spend "
        "bookkeeping row (`SYNC_STATE#...`), which the reader must exclude or the "
        "total reports itself as a floor on an otherwise complete store."
    ),
    "alert-silences": (
        "An alert silence was in the original plan for the alerts stage and is "
        "refused on inspection of the model. `AlertSilenceCreate` has NO name "
        "field; its only human-ish field is `alarm_name_pattern`, and that is a "
        "FUNCTIONAL glob matched against live CloudWatch alarm names, not a "
        "label.\n"
        "        That leaves two options and both are wrong. Give it a pattern "
        "that matches real alarms and the demo SUPPRESSES a real firing alarm - "
        "this account has 4 genuinely firing, one of them for 270 days - which "
        "is a governance harm, not a demo. Prefix it with '[DEMO] ' to satisfy "
        "the marker contract and it matches nothing, so it is a silence that "
        "silences nothing: a decorative row asserting a control that does not "
        "exist, which is the exact pattern the doctrine forbids.\n"
        "        Alert RULES are seeded instead, and they are a pure store "
        "write - verified: `create_alert_rule` does one DynamoDB PutItem and the "
        "service makes no `put_metric_alarm` / `set_alarm_state` /"
        " `delete_alarms` call anywhere. No real CloudWatch alarm is created, "
        "modified or silenced by this script.\n"
        "        Consequence for the demo: the silences surface renders whatever "
        "real silences exist and nothing more. Teardown note if anyone adds this "
        "later - DELETE /alerts/silences/{id} does not delete, it rewrites "
        "`ends_at` in place, because the sk embeds the original end time."
    ),
}


# ─────────────────────────────────────────────────────────────────────────────
# Stages
# ─────────────────────────────────────────────────────────────────────────────
@dataclass
class Stage:
    name: str
    what: str
    route: str
    #: Why the demo needs it, in terms of what a viewer sees if it is absent.
    why: str
    #: Shell-out to an existing seeder, or None for a stage implemented here.
    delegate: list[str] | None = None
    rows: list[dict] = field(default_factory=list)
    #: `(ctx) -> int` returning a non-zero code on failure. None for a delegate.
    impl: Optional[Callable] = None
    #: `(ctx) -> int`. Removes exactly what `impl` adds, keyed on the markers.
    teardown: Optional[Callable] = None
    #: Extra prose printed under the stage header in every mode, for facts a
    #: reader needs BEFORE deciding whether to pass --yes.
    caveat: str = ""


def ai_ops_stage(argv_tail: list[str]) -> Stage:
    """Delegated, not reimplemented.

    `seed_ai_ops_demo.py` already handles incidents, changes and SLA targets, and
    it carries a truthfulness constraint this orchestrator must not flatten: an
    incident's `ttr_minutes` is REAL elapsed wall-clock and cannot be backdated
    through the API, so that script waits before resolving and reports the
    resulting ~1.5 minute MTTR as true-but-not-production-realistic. Wrapping it
    rather than copying it keeps that warning attached to the number.
    """
    return Stage(
        name="ai-ops",
        what="incidents, changes, SLA targets",
        route="POST /govern/operations/{incidents,changes,sla}",
        why="Without these the operator workspace shows em dashes on every tile "
        "and the honest 'Incident store not reachable - no count taken'.",
        delegate=[sys.executable, str(HERE / "seed_ai_ops_demo.py")] + argv_tail,
    )


# ─────────────────────────────────────────────────────────────────────────────
# STAGE 1 row specs: compliance attestations
#
# WHY HKMA ART AND NOTHING ELSE
#   It is the only framework with a verified control-level map: 16 binding
#   controls plus 4 non-binding Annex C concept notes = 20, each id enumerated
#   from `compliance_catalog.json` and each one checked with
#   `is_known_control()` before its PUT. The write route does NOT validate
#   `control_id` - verified, the gate checks `framework_id` only - so an
#   invented id is accepted, stored, returned by GET, and counted into
#   `auto_detected_count` while rendering as no row on screen. That is how 10 of
#   the 52 stored attestations became orphans. This script refuses to be the
#   eleventh: an unresolvable id is rejected locally and never written.
#
# WHY THESE EIGHT CONTROLS AND NOT THE OTHER TWELVE
#   Six hkma-art controls ALREADY carry a real auto-detected attestation,
#   measured 2026-10-26 against the live store: HKMA-A-3 (fail, agent-inventory
#   probe), HKMA-R-4.2 (fail, cloudwatch), HKMA-R-4.4 (in-progress,
#   audit-posture), HKMA-R-5.1 (fail, macie), HKMA-R-5.3 (fail,
#   bedrock-guardrails), HKMA-T-7 (fail, bedrock-guardrails). Those are
#   MEASURED rows. Writing over one would replace a measurement with a seeded
#   claim, and teardown would then delete evidence this script did not create.
#   So the seeder skips any control that already holds a non-demo attestation
#   and says so - and none of the eight below collides with those six.
#
#   The four Annex C controls are included deliberately. They are the agentic-AI
#   controls, 0 of 4 carry a probe, and they are the most relevant obligations in
#   the catalog for a product that governs agents. They are also explicitly a
#   concept note rather than a requirement, so every Annex C row says so in its
#   notes - attesting against a non-binding instrument without flagging it would
#   overstate the obligation.
#
# THE STATUS SPREAD, AND WHY IT IS NOT ALL `pass`
#   3 pass / 3 in-progress / 2 fail.
#
#   649 controls elsewhere in the catalog already sit at a seeded literal `pass`
#   and that is precisely the defect this codebase's doctrine names: a status
#   with no measurement behind it. Adding more would recreate it at scale.
#
#   The spread is also chosen against the CURRENT reading, not in a vacuum. The
#   six measured rows are 5 fail + 1 in-progress and 0 pass, so hkma-art today
#   renders a 0% pass rate - already an alarming verdict. Seeding only fails
#   would deepen a false crisis; seeding only passes would swing it to a false
#   all-clear. Both are failures of the same rule. Afterwards the framework
#   reads 3 pass / 4 in-progress / 7 fail / 6 not-started: three buckets
#   populated, a real remediation queue, and a pass rate (3 of 14 assessed,
#   21.4%) that flatters nobody.
#
# EXISTENCE IS NOT COVERAGE
#   Every row below is written WITHOUT provenance, and since 2026-10-28 that is
#   structural rather than a parameter: `auto_detected` and
#   `auto_detection_source` are no longer on the public `ControlAttestationUpdate`
#   at all, so a row authored through the API is `auto_detected=False` by
#   construction. These rows therefore raise `assessed_count` - they ARE
#   attested - while leaving `auto_detected_count` untouched, which is the
#   number that stands in for measured.
#
# THE SAME BIT IS ALSO A WRITE-LOCK, WHICH THIS BLOCK USED NOT TO SAY
#   `auto_detected=False` does a SECOND thing nobody wrote down, and it is the
#   one that bites. `_apply_auto_detection` opens with
#   `if existing and not existing.auto_detected and existing.status !=
#   NOT_STARTED: return` - so every row seeded here is INVISIBLE TO THE SCANNER
#   FOREVER. A probe written later returns its verdict in the HTTP response
#   (`_emit` appends to `results` BEFORE calling `_apply_auto_detection`) and
#   persists nothing, so it looks like it landed and changes nothing on screen.
#
#   That is correct behaviour - the guard exists so a scanner cannot overwrite a
#   human judgement, and the code deliberately cannot tell a seeder's claim from
#   a reviewer's. It just means TEARDOWN IS A PREREQUISITE FOR WIRING A PROBE TO
#   ANY CONTROL SEEDED HERE, not a cleanup afterwards. Four HKMA controls hit
#   exactly this on 2026-10-28 (R.4.3, A.2, R.5.2 and C-C): three were green or
#   in-progress on a seed while a live measurement sat unwired.
#
#   So: do not weaken that guard to make a probe land. Delete the seed.
# ─────────────────────────────────────────────────────────────────────────────
#: CORRECTED 2026-10-28. This string used to claim the row was "excluded from every
#: measured count", which is wrong and wrong in this product's own favour. These rows are
#: excluded from `auto_detected_count` ONLY. They DO count into `pass_count`,
#: `assessed_count` and therefore `coverage_pct` - which is the whole point of seeding
#: them, and precisely why the overstatement mattered: a reader who believed the old
#: sentence would have read a seeded pass rate as a measured one.
_SEED_DISCLOSURE = (
    "SEEDED DEMO ATTESTATION - a stated position, NOT a measurement. "
    "auto_detected is false, so this row is excluded from auto_detected_count - but it "
    "DOES count into pass_count, assessed_count and coverage_pct. "
    "Remove with seed_demo_environment.py --teardown --yes."
)

COMPLIANCE_ROWS = [
    # --- binding controls -------------------------------------------------
    {
        "framework": "hkma-art",
        "control": "HKMA-A-1",
        "status": "pass",
        "slug": "hkma-a-1-governance-framework",
        "basis": (
            "Basis: a board-approved A.I. governance framework is documented and the "
            "three-lines-of-defence roles for pre-deployment approval and post-deployment "
            "monitoring are assigned. Document evidence, which is the only kind this "
            "control admits - no AWS read can evidence a board approval."
        ),
    },
    {
        "framework": "hkma-art",
        "control": "HKMA-A-2",
        "status": "in-progress",
        "slug": "hkma-a-2-use-case-owner",
        "basis": (
            "Basis: no owner is derivable from the agent estate itself. The A.3 inventory "
            "probe measured 0 of 55 AgentCore runtimes bound to a registered use case on "
            "2026-11-29, by paginating ListAgentRuntimes and reading the tags on every "
            "runtime returned, with 0 tag reads denied - so that is a measured zero and "
            "not an unread remainder. This basis previously cited 30 of 38 agents bound, "
            "measured 2026-10-26; that reading was real when taken and is not reproducible "
            "today. The second limb of this control, oversight calibrated as "
            "human-in-the-loop / on-the-loop / in-command, is recorded nowhere. The "
            "in-progress status was set against the superseded figure, on the reasoning "
            "that the ownership register existed and was incomplete rather than absent, "
            "and it has NOT been re-adjudicated against the zero - read the status as "
            "pending review, not as a verdict on the current estate. Note also that the "
            "use-case tag is only one route to an owner: agents' own business-owner "
            "declarations are a separate record this probe does not read, and nothing here "
            "measures them."
        ),
    },
    {
        "framework": "hkma-art",
        "control": "HKMA-R-4.3",
        "status": "pass",
        "slug": "hkma-r-43-killswitch",
        "basis": (
            "Basis: a kill switch exists and is exercisable - it suspends agent "
            "invocation and defaults to dry-run so the control can be demonstrated "
            "without a live outage. This control names a kill switch or equivalent "
            "explicitly for material or higher-risk use cases. NOT evidenced by that "
            "capability: the fallback arrangements the same control requires, which are "
            "a runbook rather than a configuration."
        ),
    },
    {
        "framework": "hkma-art",
        "control": "HKMA-R-5.2",
        "status": "fail",
        "slug": "hkma-r-52-third-party-concentration",
        "basis": (
            "Basis: THE DELIBERATE FAIL. Every model in the governed fleet is served by a "
            "single provider through one managed service, and no concentration, "
            "continuity, substitutability or exit assessment is on file - all four are "
            "named by this control. A demo with no failing control cannot show the "
            "remediation path, which is half of what a GRC reviewer came to see."
        ),
        # due_date exists only on the fails: it is the field the remediation
        # view sorts on, and a fail with no date is a finding nobody owns.
        "due_in_days": 45,
    },
    # --- Annex C: agentic A.I., non-binding concept note ------------------
    {
        "framework": "hkma-art",
        "control": "HKMA-C-A",
        "status": "in-progress",
        "slug": "hkma-c-a-intent-anchored-accountability",
        "annex_c": True,
        "basis": (
            "Basis: agents carry a use-case binding that names an accountable owner, so "
            "the intent link exists for the agents that are tagged. The authorised scope "
            "of autonomy this control also requires is not expressed as data anywhere, so "
            "it cannot be checked against an agent's actions."
        ),
    },
    {
        "framework": "hkma-art",
        "control": "HKMA-C-B",
        "status": "in-progress",
        "slug": "hkma-c-b-material-agent-inventory",
        "annex_c": True,
        "basis": (
            "Basis: an agent inventory exists and is read live. Component lineage across "
            "models, data, tools, infrastructure and third-party services is only "
            "partially derivable - the model and the runtime are readable, the tool and "
            "data lineage are not - and no agent is classified as material or not, which "
            "is the scoping this control turns on."
        ),
    },
    {
        "framework": "hkma-art",
        "control": "HKMA-C-C",
        "status": "pass",
        "slug": "hkma-c-c-agentic-emergency-stop",
        "annex_c": True,
        "basis": (
            "Basis: the same exercisable kill switch cited at R.4.3, which is the "
            "emergency stop this concept note asks for, plus tool-level suspension "
            "through the gateway. Attested against the stop limb. The active monitoring "
            "of agent actions against business intent that the note also describes is "
            "NOT evidenced - see R.4.2, where no alarm watches an A.I. namespace."
        ),
    },
    {
        "framework": "hkma-art",
        "control": "HKMA-C-D",
        "status": "fail",
        "slug": "hkma-c-d-operating-boundaries",
        "annex_c": True,
        "basis": (
            "Basis: THE SECOND DELIBERATE FAIL, and the honest one to show an agentic "
            "audience. A policy layer that would bound which tools, systems and data an "
            "agent may invoke is authored but sits on no request path, so the operating "
            "boundaries this note requires are declared and not enforced. A declared "
            "boundary that nothing evaluates is the failure mode the note's "
            "'risk-integrated agent harness' is meant to close."
        ),
        "due_in_days": 90,
    },
]


def compliance_stage(ctx: "Ctx") -> Stage:
    """The highest-value stage for a Govern demo, and the easiest to get wrong.

    42 of 826 catalog controls carry an attestation today, so the Compliance
    Center renders 5.1% assessed. Attesting a realistic subset is what makes the
    framework story demonstrable. The long rationale - which framework, which
    controls, which statuses, and why not all `pass` - is on `COMPLIANCE_ROWS`.
    """
    return Stage(
        name="compliance",
        what="8 HKMA ART control attestations - 3 pass / 3 in-progress / 2 fail",
        route="PUT /govern/compliance/frameworks/{framework_id}/controls/{control_id}",
        why="Without these the Compliance Center shows 42 of 826 assessed and the "
        "HKMA ART checklist reads as 6 measured rows against 14 unstarted.",
        caveat=(
            "every control id is checked against compliance_catalog.json BEFORE "
            "its PUT - the route itself does not check, which is how 10 orphans "
            "got in. Rows are written auto_detected=False so they raise "
            "assessed_count and NOT auto_detected_count: attested is not "
            "measured. A control already holding a non-demo attestation is "
            "SKIPPED, never overwritten."
        ),
        rows=COMPLIANCE_ROWS,
        impl=seed_compliance,
        teardown=teardown_compliance,
    )


# ─────────────────────────────────────────────────────────────────────────────
# STAGE 2 row specs: audit events
#
# MARKED, UNLIKE THE OTHER SEEDER ON THIS TABLE
#   `POST /govern/graduation/seed` writes 3,086 backdated APPROVAL events with
#   actor `reviewer@bank.example` and NO marker of any kind, so they return
#   indistinguishable from real ones and the audit surface badges the lot as
#   Live. This stage does not add to that pile. Every row below carries the
#   '[DEMO] ' prefix on `summary` and the AVA-DEMO-SEED token in BOTH `evidence`
#   and `decision_context`, following the pattern `incidentProvenance.ts` already
#   classifies on for incidents: it forwards the wire's marker fields and shows a
#   Live badge only when the seeded count is zero.
#
#   One coordination note. The audit list response is a bare array with no
#   live/source/note envelope and no seeded count, so the classifier that reads
#   these markers does not exist on the audit surface yet - a concurrent agent is
#   fixing exactly that. These rows are written to be classifiable the moment it
#   lands. `client.ts` drops `control_id` and `framework_id` from the DTO, so a
#   marker in either would never reach React; `evidence` and `decision_context`
#   both do.
#
# `action` IS A FREE STRING - no enum constrains it. `category` and `severity`
#   ARE enums: category is one of guardrail/incident/approval/deployment/config/
#   enforcement/a2a, severity one of low/medium/high/critical.
#
# WHY NO SYNTHETIC `attestation-update` EVENT
#   The original plan opened with one. It is removed because stage 1 EMITS real
#   ones: the attestation PUT writes a genuine audit event per control with a
#   real before/after transition. Seeding a synthetic copy beside eight real ones
#   would be the only row on the surface that lies about having a cause. The
#   stage order exists to produce exactly that effect - compliance first, so the
#   trail holds consequences of real writes.
#
# THE CEILING, STATED RATHER THAN HIDDEN
#   The live audit feed shows 50 events and every one is a List*/Describe*/Get*
#   control-plane read by a human IAM user: zero InvokeModel, zero agent actions.
#   It is watching the auditor, not the fleet. So these rows are currently the
#   ONLY way an audit surface shows agent activity at all - which is why each one
#   names a real runtime in `agent` and names the SEEDER in `actor`. Attributing
#   a fabricated event to a person would be worse attribution than attributing it
#   to the tool that invented it.
# ─────────────────────────────────────────────────────────────────────────────
AUDIT_ROWS = [
    {
        "slug": "guardrail-intervention",
        "category": "guardrail",
        "severity": "high",
        "action": "guardrail-intervention",
        "agent": "hallucinator_guardian",
        "summary": "Guardrail blocked a model output before it reached a caller",
        "context": (
            "A guardrail policy matched on the output path and the response was withheld "
            "rather than returned. Present so the audit taxonomy shows a guardrail-category "
            "event: the live feed contains none, because a guardrail passed per request at "
            "invocation time leaves no trace on the agent resource and no guardrail is "
            "attached to any fleet agent whose configuration can be read."
        ),
    },
    {
        "slug": "killswitch-arm-dry-run",
        "category": "enforcement",
        "severity": "critical",
        "action": "killswitch-arm-dry-run",
        "agent": "universal_router",
        "summary": "Kill switch armed in dry-run - no invocation actually suppressed",
        "context": (
            "The kill switch was armed with dry-run set, so it reported what it WOULD "
            "suppress and suppressed nothing. Dry-run is the default and the distinction "
            "matters on an audit surface: an operator reading 'kill switch armed' must be "
            "able to tell an exercise from an outage. This row is the exercise."
        ),
    },
    {
        "slug": "a2a-trust-deny",
        "category": "a2a",
        "severity": "medium",
        "action": "a2a-trust-evaluate",
        "agent": "soccoordinator",
        "summary": "Agent-to-agent trust evaluation returned deny on a delegation hop",
        "context": (
            "One agent attempted to delegate to another and the trust evaluation returned "
            "deny, so the hop did not happen. Included because a denied delegation is the "
            "agentic event a reviewer most wants to find in a trail and the live feed "
            "cannot contain one - it records control-plane reads by human IAM users only."
        ),
    },
    {
        "slug": "incident-escalate",
        "category": "incident",
        "severity": "high",
        "action": "incident-escalate",
        "agent": "customer_care_teammate",
        "summary": "Incident escalated to sev2 after a runtime returned repeated HTTP 500s",
        "context": (
            "Escalation of the application-level HTTP 500 incident on this runtime, which "
            "is the one fleet failure that reaches the handler rather than being killed at "
            "admission. Ties the audit trail to an incident the AI Ops stage also seeds, so "
            "a reviewer can cross the two surfaces on the same subject."
        ),
    },
]


def audit_stage(ctx: "Ctx") -> Stage:
    """Audit events, marked, with the ceiling stated rather than hidden.

    Full rationale on `AUDIT_ROWS` - including why there is no synthetic
    attestation event and why the marker goes in `evidence` plus
    `decision_context` rather than a `tags` list the model does not have.
    """
    return Stage(
        name="audit",
        what="4 marked audit events across the category taxonomy",
        route="POST /govern/audit/events",
        why="Without these the audit trail renders only control-plane reads by "
        "human IAM users - zero agent actions of any kind.",
        caveat=(
            "the audit table is APPEND-ONLY by design: no DELETE route exists "
            "and none is coming. Teardown therefore deletes pk=AUDIT rows "
            "directly, and ONLY ones carrying both markers. The real "
            "attestation-update events stage 1 emits carry neither and survive, "
            "so the trail keeps a record that the seeder ran."
        ),
        rows=AUDIT_ROWS,
        impl=seed_audit,
        teardown=teardown_audit,
    )


# ─────────────────────────────────────────────────────────────────────────────
# STAGE 3 row specs: alert RULES only
#
# Rules, not alarms, and not silences. The Alerts tab reads real CloudWatch
# alarms and the 4 currently firing have been firing for 270 days - a fact the
# surface now reports with a staleness chip rather than as 4 fresh pages. None of
# that is touched here: `create_alert_rule` is one DynamoDB PutItem, and the
# operations service makes no alarm-mutating CloudWatch call anywhere in the
# file. Alert rules come from a separate store read, which measured 15.2s cold
# and currently returns an EMPTY partition - verified, pk=ALERT_RULE holds 0
# items - so the rule catalog beside the live alarms is empty today.
#
# The silence that was in the original plan is refused; see REFUSALS.
#
# A NOTE ON THE METRIC NAMES, because this is where a seeder is tempted to lie.
# These rules name a namespace and a metric, and whether those series are
# actually published in this account and region is NOT verified here - the
# governed region publishes no AgentCore series at all. A rule is a catalog
# entry, so that is survivable, but it must be said rather than implied: a rule
# whose metric has no series can never fire, and a demo that presents it as
# active coverage would be claiming monitoring that does not exist. Each
# description says so.
# ─────────────────────────────────────────────────────────────────────────────
ALERT_RULE_ROWS = [
    {
        "slug": "runtime-error-rate",
        "name": "AgentCore runtime error rate above 5 in 5 minutes",
        "metric_namespace": "AWS/BedrockAgentCore",
        "metric_name": "InvocationErrors",
        "threshold": 5.0,
        "comparison": "GreaterThanThreshold",
        "period_seconds": 300,
        "evaluation_periods": 1,
        "severity": "high",
        "basis": (
            "Rule catalog entry for the fleet failure mode that dominates today - runtimes "
            "returning a 100% error rate. NOT a live evaluator: whether this namespace "
            "publishes a series in this account and region is unverified, and the governed "
            "region publishes no AgentCore series, so this rule may never fire. It creates "
            "no CloudWatch alarm."
        ),
    },
    {
        "slug": "guardrail-intervention-spike",
        "name": "Guardrail intervention spike above 20 in 15 minutes",
        "metric_namespace": "AWS/Bedrock",
        "metric_name": "InvocationsIntervened",
        "threshold": 20.0,
        "comparison": "GreaterThanThreshold",
        "period_seconds": 900,
        "evaluation_periods": 1,
        "severity": "medium",
        "basis": (
            "Rule catalog entry for a sudden rise in guardrail blocks, which is both a "
            "safety signal and a possible prompt-injection signal. Same caveat as the "
            "other rule: the metric series is not verified to be published here, and no "
            "guardrail is attached to any fleet agent whose configuration can be read, so "
            "this rule is a stated intent and not evidence of monitoring."
        ),
    },
]


def alerts_stage(ctx: "Ctx") -> Stage:
    """Alert rules. Not alarms, not silences - see `ALERT_RULE_ROWS`."""
    return Stage(
        name="alerts",
        what="2 alert rules (the silence is refused - see REFUSALS)",
        route="POST /govern/operations/alerts/rules",
        why="Without these the alert surface has no rule catalog to show beside "
        "the live alarms - pk=ALERT_RULE currently holds 0 items.",
        caveat=(
            "creates NO CloudWatch alarm and modifies none: the create path is "
            "a single DynamoDB PutItem. There is no DELETE route for a rule, so "
            "teardown deletes pk=ALERT_RULE rows directly. Needs ADMIN."
        ),
        rows=ALERT_RULE_ROWS,
        impl=seed_alerts,
        teardown=teardown_alerts,
    )


def all_stages(ctx: "Ctx", argv_tail: list[str]) -> list[Stage]:
    """Dependency order.

    Compliance before audit is deliberate: an attestation write emits an audit
    event, so seeding compliance first means the audit trail contains real
    consequences of real writes rather than only synthetic rows.
    """
    return [
        ai_ops_stage(argv_tail),
        compliance_stage(ctx),
        audit_stage(ctx),
        alerts_stage(ctx),
    ]


# ─────────────────────────────────────────────────────────────────────────────
# Shared context, HTTP, and store access
# ─────────────────────────────────────────────────────────────────────────────
@dataclass
class Ctx:
    """Everything a stage implementation needs, resolved once in main()."""

    base_url: str
    user_email: str
    write: bool
    tier1: str
    #: Lazily built boto3 Table objects, keyed by the `table_region` table key.
    _tables: dict = field(default_factory=dict)
    #: table key -> (name, region), recorded for the banner and the assertion.
    stores: dict = field(default_factory=dict)

    def api(self) -> "Api":
        return Api(self.base_url, self.user_email)

    def table(self, table_key: str):
        """The DynamoDB Table for `table_key`, from the backend's OWN settings.

        Never a hardcoded region. An ambient AWS_REGION has previously pointed
        AVA's tables at a region holding none of them, silently, which is the
        whole reason `assert_regions` runs before any of this.
        """
        if table_key not in self._tables:
            import boto3  # type: ignore

            name, region = resolve_store(table_key)
            self.stores[table_key] = (name, region)
            self._tables[table_key] = boto3.resource(
                "dynamodb", region_name=region
            ).Table(name)
        return self._tables[table_key]


class Api:
    """Thin HTTP client over the whole API, not one router.

    Deliberately NOT `seed_ai_ops_demo.Api`: that one hardcodes its base to
    `/api/v1/govern/operations`, and this orchestrator writes to three different
    routers. Paths passed here are absolute below `/api/v1`.
    """

    def __init__(self, base_url: str, user_email: str):
        self.base = base_url.rstrip("/") + "/api/v1"
        self.user_email = user_email

    def _call(self, method: str, path: str, body: dict | None = None, timeout: int = 180):
        url = self.base + path
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"x-user-email": self.user_email}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:2000]
            # Raised, not exited: a stage reports the failure and the run
            # continues to the next, so one bad route does not hide the rest.
            raise ApiError(f"{method} {url} -> HTTP {exc.code}\n{detail}") from exc
        except urllib.error.URLError as exc:
            raise ApiError(f"{method} {url} -> unreachable: {exc.reason!r}") from exc

    def get(self, path: str):
        return self._call("GET", path)

    def post(self, path: str, body: dict):
        return self._call("POST", path, body)

    def put(self, path: str, body: dict):
        return self._call("PUT", path, body)


class ApiError(RuntimeError):
    """A route refused a write. Carries the status and the body."""


def resolve_store(table_key: str) -> tuple[str, str]:
    """(table_name, region) for `table_key`, from the backend's own settings."""
    from core import region_config  # type: ignore
    from core.config import settings  # type: ignore

    setting_name = TABLE_KEYS[table_key]
    return getattr(settings, setting_name), region_config.table_region(table_key)


def read_partition(table, pk: str) -> list:
    """Every item under `pk`, paginated. READ-ONLY."""
    from boto3.dynamodb.conditions import Key  # type: ignore

    items, kwargs = [], {"KeyConditionExpression": Key("pk").eq(pk)}
    while True:
        resp = table.query(**kwargs)
        items.extend(resp.get("Items", []))
        if "LastEvaluatedKey" not in resp:
            return items
        kwargs["ExclusiveStartKey"] = resp["LastEvaluatedKey"]


def record_of(item: dict) -> dict:
    """The record body of a DynamoDB row, whichever shape the service wrote.

    The operations and audit services store the whole model as a JSON string in
    a `data` attribute; the compliance service stores the attestation's fields
    flat on the item. A helper that assumed one shape would silently find no
    marker on the other and report every row as somebody else's.
    """
    blob = item.get("data")
    if isinstance(blob, str):
        try:
            return json.loads(blob)
        except Exception:
            return {}
    return {k: v for k, v in item.items() if k not in ("pk", "sk")}


def marked_rows(table, pk: str, name_field: str, marker_fields: tuple) -> dict:
    """slug -> (pk, sk, record) for every demo-marked row under `pk`.

    Requires BOTH the prefix on `name_field` and the token in `marker_fields`,
    because that is what `marked_slug` enforces. A row satisfying only one is
    not ours and is not returned, which is the conservative direction.
    """
    out = {}
    for item in read_partition(table, pk):
        record = record_of(item)
        slug = marked_slug(record, name_field, marker_fields)
        if slug:
            out[slug] = (item["pk"], item["sk"], record)
    return out


def delete_marked(table, found: dict, label: str, write: bool) -> int:
    """Delete the rows in `found`, taking pk/sk off the row itself.

    Never reconstructs a sort key. Several of these embed a timestamp, and an sk
    rebuilt from the record body that is off by one microsecond of isoformat
    would delete nothing and report success.
    """
    if not found:
        print(f"    {label}: nothing marked - nothing to do (also what a 2nd run looks like)")
        return 0
    n = 0
    for slug, (pk, sk, _record) in sorted(found.items()):
        print(f"    {'DELETE' if write else 'would delete'} {label} pk={pk!r} sk={sk!r} slug={slug}")
        if write:
            table.delete_item(Key={"pk": pk, "sk": sk})
            n += 1
    return n


# ─────────────────────────────────────────────────────────────────────────────
# STAGE 1 implementation: compliance attestations
# ─────────────────────────────────────────────────────────────────────────────
#: Fields a seeded attestation is matched on. The prefix test is on `notes`;
#: the token may come from `notes` OR `owner`, so the two conditions are not
#: hostage to a single field.
ATT_NAME_FIELD = "notes"
ATT_MARKER_FIELDS = ("notes", "owner")


def attestation_payload(spec: dict, user_email: str) -> dict:
    """The PUT body for one attestation row.

    NO PROVENANCE FIELD, and that is the stronger guarantee rather than a weaker one.
    `auto_detected` / `auto_detection_source` used to be sent here explicitly, as the flag
    separating attested from measured. Since 2026-10-28 they are not on the public
    `ControlAttestationUpdate` at all - because a caller that could SET them could stamp a
    human judgement with machine provenance, and a caller that merely changed `status`
    INHERITED the probe's provenance off the existing row. A row authored through this API
    is now `auto_detected=False` by construction, so the separation this body used to
    assert is enforced by the model instead of by this function remembering to say it.
    """
    annex = (
        " NOTE: Annex C is a concept note, NOT yet a requirement - this is an "
        "early self-assessment against it, not a finding of non-compliance with "
        "a binding obligation."
        if spec.get("annex_c")
        else ""
    )
    notes = (
        f"{TITLE_PREFIX}{spec['basis']}{annex} {_SEED_DISCLOSURE} "
        f"[{slug_tag(spec['slug'])}]"
    )
    body = {
        "status": spec["status"],
        "notes": notes,
        # The owner of a seeded attestation is the tool that invented it. Naming
        # a human here would be worse attribution than naming nobody: anyone
        # reading `owner` should be able to tell at a glance that no control
        # owner signed this.
        "owner": f"{TITLE_PREFIX}{user_email} (seeded, not a real control owner) "
        f"[{slug_tag(spec['slug'])}]",
        "reviewed_by": user_email,
        # No "auto_detected" key: the field is gone from the public update model, so
        # sending it would be a no-op that reads like a guarantee. See the docstring.
    }
    days = spec.get("due_in_days")
    if days:
        from datetime import datetime, timedelta, timezone

        body["due_date"] = (
            (datetime.now(timezone.utc) + timedelta(days=days))
            .replace(microsecond=0)
            .isoformat()
        )
    return body


def unresolvable_control_ids(rows: list[dict]) -> list[tuple[str, str]]:
    """Every (framework, control) in `rows` the catalog has no row for.

    This is the gate the ROUTE does not have. `update_attestation` checks
    `framework_id` membership and nothing else, so an invented control id is
    accepted, stored, returned by GET, counted into `auto_detected_count`, and
    renders as no row on any screen. Ten of the 52 stored attestations are
    exactly that. Checking here is the difference between a seeder and an
    eleventh orphan.
    """
    from core import compliance_catalog  # type: ignore

    bad = []
    for spec in rows:
        if not compliance_catalog.is_known_control(spec["framework"], spec["control"]):
            bad.append((spec["framework"], spec["control"]))
    return bad


def seed_compliance(ctx: Ctx, stage: Stage) -> int:
    from core import compliance_catalog  # type: ignore

    api = ctx.api()

    # ---- gate 1: every control id must resolve, or the stage does not run ----
    bad = unresolvable_control_ids(stage.rows)
    if bad:
        print("    REFUSING STAGE - control id(s) absent from compliance_catalog.json:")
        for fw, ctl in bad:
            print(f"      {fw} / {ctl}")
        print("    The route would ACCEPT these and store them as orphans. Not writing.")
        return 1
    print(f"    catalog check : all {len(stage.rows)} control id(s) resolve "
          f"(catalog holds {compliance_catalog.CONTROL_COUNT} controls)")

    # ---- gate 2: never overwrite an attestation this script did not write ----
    table = ctx.table("GOVERN_COMPLIANCE")
    frameworks = sorted({s["framework"] for s in stage.rows})
    existing: dict[tuple[str, str], dict] = {}
    for fw in frameworks:
        for item in read_partition(table, f"COMPLIANCE#{fw}"):
            rec = record_of(item)
            cid = rec.get("control_id") or item.get("sk")
            if cid:
                existing[(fw, str(cid))] = rec

    seeded_already, foreign, to_write = [], [], []
    for spec in stage.rows:
        key = (spec["framework"], spec["control"])
        rec = existing.get(key)
        if rec is None:
            to_write.append(spec)
        elif marked_slug(rec, ATT_NAME_FIELD, ATT_MARKER_FIELDS):
            seeded_already.append(spec)
        else:
            foreign.append((spec, rec))

    print(f"    store check   : {len(existing)} attestation(s) already stored across "
          f"{', '.join(frameworks)}")
    for spec, rec in foreign:
        print(f"    [SKIP] {spec['control']}: already attested status="
              f"{rec.get('status')!r} auto_detected={rec.get('auto_detected')!r} - "
              "NOT ours, NOT overwritten")
        print("           overwriting it would replace a measurement with a seeded "
              "claim, and teardown would then delete evidence this script never wrote.")
    for spec in seeded_already:
        print(f"    [skip] {spec['control']}: already seeded by this script (slug "
              f"{spec['slug']}) - a second run is a no-op")

    # ---- write ----
    written = []
    for spec in to_write:
        payload = attestation_payload(spec, ctx.user_email)
        path = (
            f"/govern/compliance/frameworks/{spec['framework']}"
            f"/controls/{spec['control']}"
        )
        print(f"    [{'PUT ' if ctx.write else 'dry '}] {spec['control']:12s} "
              f"status={spec['status']:12s} slug={spec['slug']}")
        if not ctx.write:
            continue
        try:
            rec = api.put(path, payload)
        except ApiError as exc:
            print(f"           FAILED: {exc}")
            return 1
        print(f"           -> status={rec.get('status')!r} "
              f"auto_detected={rec.get('auto_detected')!r} "
              f"updated_by={rec.get('updated_by')!r}")
        written.append(spec)

    if not ctx.write:
        print(f"    (dry run - would write {len(to_write)}, skip "
              f"{len(seeded_already) + len(foreign)})")
        return 0

    # ---- read back from the STORE, not the route ----
    # A 2xx proves the route accepted it, not that it landed: the service falls
    # back to a process-local dict when the table is unreachable and still
    # returns the object. Only DynamoDB can answer this.
    found = {}
    for fw in frameworks:
        found.update(
            marked_rows(table, f"COMPLIANCE#{fw}", ATT_NAME_FIELD, ATT_MARKER_FIELDS)
        )
    print(f"    store readback: {len(found)} demo-marked attestation(s) in DynamoDB "
          f"(expected {len(written) + len(seeded_already)})")
    missing = {s["slug"] for s in written} - set(found)
    if missing:
        print(f"    MISMATCH - accepted by the route but NOT in the store: "
              f"{', '.join(sorted(missing))}")
        print("    That is the in-memory fallback. The rows exist only inside the "
              "uvicorn worker and will vanish on restart. Treat as a FAILED seed.")
        return 1
    return 0


def teardown_compliance(ctx: Ctx, stage: Stage) -> int:
    table = ctx.table("GOVERN_COMPLIANCE")
    total = 0
    for fw in sorted({s["framework"] for s in stage.rows}):
        pk = f"COMPLIANCE#{fw}"
        rows = read_partition(table, pk)
        found = marked_rows(table, pk, ATT_NAME_FIELD, ATT_MARKER_FIELDS)
        print(f"    [{pk}] {len(rows)} row(s): {len(found)} marked, "
              f"{len(rows) - len(found)} NOT marked and left untouched")
        total += delete_marked(table, found, pk, ctx.write)
    if ctx.write:
        print(f"    deleted {total} attestation row(s). Those controls return to "
              "not-started, which is the honest state for a control nobody attested.")
    return 0


# ─────────────────────────────────────────────────────────────────────────────
# STAGE 2 implementation: audit events
# ─────────────────────────────────────────────────────────────────────────────
#: Prefix on `summary`; token in `evidence` or `decision_context`. Two fields
#: that can be edited independently, since the model has no `tags` list.
AUDIT_NAME_FIELD = "summary"
AUDIT_MARKER_FIELDS = ("evidence", "decision_context")


def audit_payload(spec: dict, user_email: str) -> dict:
    tag = slug_tag(spec["slug"])
    return {
        "category": spec["category"],
        "severity": spec["severity"],
        "action": spec["action"],
        # The seeder, never a person and never `reviewer@bank.example`.
        "actor": user_email,
        "agent": spec["agent"],
        "summary": f"{TITLE_PREFIX}{spec['summary']}",
        "evidence": tag,
        "decision_context": (
            f"{spec['context']} SEEDED DEMO AUDIT EVENT - no such action actually "
            f"occurred; this row demonstrates the surface. Remove with "
            f"seed_demo_environment.py --teardown --yes. [{tag}]"
        ),
    }


def seed_audit(ctx: Ctx, stage: Stage) -> int:
    api = ctx.api()
    table = ctx.table("GOVERN_AUDIT")

    have = marked_rows(table, PK_AUDIT, AUDIT_NAME_FIELD, AUDIT_MARKER_FIELDS)
    all_rows = read_partition(table, PK_AUDIT)
    print(f"    store check   : pk={PK_AUDIT} holds {len(all_rows)} row(s), "
          f"{len(have)} of them demo-marked")
    if len(all_rows) - len(have) > 0:
        print(f"                    the other {len(all_rows) - len(have)} are NOT "
              "marked and are never touched by this script or its teardown.")

    written = []
    for spec in stage.rows:
        if spec["slug"] in have:
            print(f"    [skip] {spec['slug']}: already seeded - a second run is a no-op")
            continue
        payload = audit_payload(spec, ctx.user_email)
        print(f"    [{'POST' if ctx.write else 'dry '}] {spec['slug']:26s} "
              f"category={spec['category']:12s} severity={spec['severity']}")
        if not ctx.write:
            continue
        try:
            rec = api.post("/govern/audit/events", payload)
        except ApiError as exc:
            print(f"           FAILED: {exc}")
            return 1
        print(f"           -> {rec.get('id')} ts={rec.get('ts')} "
              f"created_by={rec.get('created_by')!r}")
        written.append(spec)

    if not ctx.write:
        print(f"    (dry run - would write {len(stage.rows) - len(have)}, "
              f"skip {len(have)})")
        return 0

    found = marked_rows(table, PK_AUDIT, AUDIT_NAME_FIELD, AUDIT_MARKER_FIELDS)
    print(f"    store readback: {len(found)} demo-marked audit row(s) in DynamoDB "
          f"(expected {len(written) + len(have)})")
    missing = {s["slug"] for s in written} - set(found)
    if missing:
        print(f"    MISMATCH - accepted but not stored: {', '.join(sorted(missing))}")
        print("    `append` buffers to a class-level in-memory list when the table is "
              "unreachable and still returns 201. Treat as a FAILED seed.")
        return 1
    return 0


def teardown_audit(ctx: Ctx, stage: Stage) -> int:
    table = ctx.table("GOVERN_AUDIT")
    rows = read_partition(table, PK_AUDIT)
    found = marked_rows(table, PK_AUDIT, AUDIT_NAME_FIELD, AUDIT_MARKER_FIELDS)
    print(f"    [{PK_AUDIT}] {len(rows)} row(s): {len(found)} marked, "
          f"{len(rows) - len(found)} NOT marked and left untouched")
    print("    the unmarked rows include this run's own real attestation-update")
    print("    events and any graduation-seed rows. Deleting them would falsify a")
    print("    trail of writes that genuinely happened, so they are out of scope.")
    n = delete_marked(table, found, PK_AUDIT, ctx.write)
    if ctx.write:
        print(f"    deleted {n} audit row(s) from an append-only-by-design table. "
              "Only both-marker rows were eligible.")
    return 0


# ─────────────────────────────────────────────────────────────────────────────
# STAGE 3 implementation: alert rules
# ─────────────────────────────────────────────────────────────────────────────
RULE_NAME_FIELD = "name"
RULE_MARKER_FIELDS = ("description",)


def alert_rule_payload(spec: dict) -> dict:
    return {
        "name": f"{TITLE_PREFIX}{spec['name']}",
        "description": (
            f"{spec['basis']} SEEDED DEMO ALERT RULE - remove with "
            f"seed_demo_environment.py --teardown --yes. [{slug_tag(spec['slug'])}]"
        ),
        "metric_namespace": spec["metric_namespace"],
        "metric_name": spec["metric_name"],
        "threshold": spec["threshold"],
        "comparison": spec["comparison"],
        "period_seconds": spec["period_seconds"],
        "evaluation_periods": spec["evaluation_periods"],
        "severity": spec["severity"],
        "enabled": True,
    }


def seed_alerts(ctx: Ctx, stage: Stage) -> int:
    api = ctx.api()
    table = ctx.table("GOVERN_OPERATIONS")

    have = marked_rows(table, PK_ALERT_RULE, RULE_NAME_FIELD, RULE_MARKER_FIELDS)
    all_rows = read_partition(table, PK_ALERT_RULE)
    print(f"    store check   : pk={PK_ALERT_RULE} holds {len(all_rows)} row(s), "
          f"{len(have)} of them demo-marked")

    written = []
    for spec in stage.rows:
        if spec["slug"] in have:
            print(f"    [skip] {spec['slug']}: already seeded - a second run is a no-op")
            continue
        payload = alert_rule_payload(spec)
        print(f"    [{'POST' if ctx.write else 'dry '}] {spec['slug']:30s} "
              f"{spec['metric_namespace']}/{spec['metric_name']} "
              f"{spec['comparison']} {spec['threshold']}")
        if not ctx.write:
            continue
        try:
            rec = api.post("/govern/operations/alerts/rules", payload)
        except ApiError as exc:
            print(f"           FAILED: {exc}")
            return 1
        print(f"           -> {rec.get('id')} enabled={rec.get('enabled')!r} "
              f"severity={rec.get('severity')!r}")
        written.append(spec)

    if not ctx.write:
        print(f"    (dry run - would write {len(stage.rows) - len(have)}, "
              f"skip {len(have)})")
        return 0

    found = marked_rows(table, PK_ALERT_RULE, RULE_NAME_FIELD, RULE_MARKER_FIELDS)
    print(f"    store readback: {len(found)} demo-marked alert rule(s) in DynamoDB "
          f"(expected {len(written) + len(have)})")
    missing = {s["slug"] for s in written} - set(found)
    if missing:
        print(f"    MISMATCH - accepted but not stored: {', '.join(sorted(missing))}")
        print("    `create_alert_rule` appends to `_mem_alert_rules` when the PutItem "
              "fails and still returns 201. Treat as a FAILED seed.")
        return 1
    return 0


def teardown_alerts(ctx: Ctx, stage: Stage) -> int:
    table = ctx.table("GOVERN_OPERATIONS")
    rows = read_partition(table, PK_ALERT_RULE)
    found = marked_rows(table, PK_ALERT_RULE, RULE_NAME_FIELD, RULE_MARKER_FIELDS)
    print(f"    [{PK_ALERT_RULE}] {len(rows)} row(s): {len(found)} marked, "
          f"{len(rows) - len(found)} NOT marked and left untouched")
    n = delete_marked(table, found, PK_ALERT_RULE, ctx.write)
    if ctx.write:
        print(f"    deleted {n} alert rule row(s). No CloudWatch alarm was involved "
              "at any point, on the way in or the way out.")
    return 0


# ─────────────────────────────────────────────────────────────────────────────
# Region: resolve, then assert
# ─────────────────────────────────────────────────────────────────────────────
def assert_regions(tier1: str, tier2: str) -> list[str]:
    """Compare the requested tiers against what the app will actually resolve.

    Returns a list of human-readable conflicts. A non-empty list must stop the
    run, because a wrong tier reads an empty region and reports a measured zero
    instead of raising - the failure is silent by construction.
    """
    conflicts: list[str] = []
    try:
        from core import region_config  # type: ignore
    except Exception as exc:  # pragma: no cover - import path varies by cwd
        return [f"could not import core.region_config to verify tiers: {exc!r}"]

    resolved_t1 = None
    for accessor in ("control_region", "table_region"):
        fn = getattr(region_config, accessor, None)
        if callable(fn):
            try:
                resolved_t1 = fn("GOVERN_OPERATIONS") if accessor == "table_region" else fn()
                break
            except TypeError:
                try:
                    resolved_t1 = fn()
                    break
                except Exception:
                    pass
            except Exception:
                pass
    if resolved_t1 and resolved_t1 != tier1:
        conflicts.append(
            f"tier 1 requested {tier1} but region_config resolves {resolved_t1}. "
            "The control-plane tables are read from the resolved value, not this flag."
        )

    # PER-TABLE, not just the tier. `table_region` honours
    # `CONTROL_PLANE_TABLE_REGION` and a per-table override ahead of AWS_REGION,
    # so one table can land in a different region from the tier while the tier
    # check above passes. These are the exact three this script writes, so
    # checking the aggregate and not the members would leave the gap open.
    for table_key in TABLE_KEYS:
        try:
            name, region = resolve_store(table_key)
        except Exception as exc:
            conflicts.append(f"could not resolve the {table_key} table: {exc!r}")
            continue
        if region != tier1:
            conflicts.append(
                f"{table_key} ({name}) resolves to {region}, not the requested tier 1 "
                f"{tier1}. This script writes that table through the API and reads it "
                "back directly; the two must be the same region or the readback "
                "verification is meaningless."
            )

    # Tier 2 is not written by any stage here, but a disagreement still gets
    # reported: the governed-fleet region is what the posture probes read, and a
    # demo seeded against one estate while the dashboards read another looks
    # seeded-and-broken rather than unseeded.
    try:
        governed = region_config.get_governed_regions()
    except Exception as exc:  # pragma: no cover - config file may be absent
        governed = []
        conflicts.append(f"could not resolve the governed regions: {exc!r}")
    if governed and tier2 not in governed:
        conflicts.append(
            f"tier 2 requested {tier2} but get_governed_regions() returns "
            f"{', '.join(governed)}. No stage here writes the fleet, so this does not "
            "corrupt a seed - but the surfaces that read the fleet will disagree with "
            "the one you think you seeded."
        )

    # The three variables that have conflicted in a real environment. An exported
    # shell value beats .env, and AWS_REGION_NAME has silently won before.
    for var, tier in (("AWS_REGION", tier1), ("GOVERN_AWS_REGION", tier2),
                      ("AWS_REGION_NAME", None)):
        val = os.getenv(var)
        if not val:
            continue
        if tier is not None and val != tier:
            conflicts.append(f"${var}={val} disagrees with the requested tier ({tier}).")
        if var == "AWS_REGION_NAME" and val not in (tier1, tier2):
            conflicts.append(
                f"$AWS_REGION_NAME={val} is neither tier. This variable has silently "
                "won the posture reads before, pointing the audit module at an estate "
                "nobody governs."
            )
    return conflicts


# ─────────────────────────────────────────────────────────────────────────────
# Main
# ─────────────────────────────────────────────────────────────────────────────
def main() -> int:
    ap = argparse.ArgumentParser(
        description="Turn a fresh AVA deployment into a populated Govern demo environment.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument(
        "--yes",
        action="store_true",
        help="Actually write. Without this every stage prints its plan and calls nothing.",
    )
    ap.add_argument(
        "--dry-run",
        action="store_true",
        help="Explicitly request the default: print the plan, write nothing. Wins over --yes.",
    )
    ap.add_argument("--base-url", default="http://localhost:8000")
    ap.add_argument(
        "--tier1-region",
        default=os.getenv("AVA_DEMO_TIER1_REGION") or DEFAULT_REGION,
        help=f"Control plane - AVA's own fsi-control-plane-* tables. Default {DEFAULT_REGION}.",
    )
    ap.add_argument(
        "--tier2-region",
        default=os.getenv("AVA_DEMO_TIER2_REGION") or DEFAULT_REGION,
        help=f"Governed fleet - the estate AVA governs. Default {DEFAULT_REGION}. Kept "
        "separate from tier 1 so a split estate still works.",
    )
    ap.add_argument(
        "--stage",
        action="append",
        default=None,
        help="Run only this stage (repeatable). Default: all, in dependency order.",
    )
    ap.add_argument(
        "--teardown",
        action="store_true",
        help="Remove seeded rows only, matched on the marker. Never removes a row "
        "lacking BOTH the title prefix and the AVA-DEMO-SEED token.",
    )
    ap.add_argument(
        "--user-email",
        default=os.getenv("AVA_DEMO_SEED_USER_EMAIL") or "ava-demo-seeder@example.invalid",
        help="Sent as x-user-email and recorded as the row's actor. The default is a "
        "non-routable RFC 2606 address naming the SEEDER, not a person: attributing "
        "fabricated demo rows to a named human is worse attribution than attributing "
        "them to the tool that invented them.",
    )
    args = ap.parse_args()

    write = args.yes and not args.dry_run
    mode = "WRITE" if write else "DRY-RUN"
    if args.dry_run and args.yes:
        print("--dry-run and --yes both given; --dry-run wins. Nothing will be written.")

    argv_tail = ["--base-url", args.base_url, "--user-email", args.user_email]
    if write:
        argv_tail.append("--yes")

    ctx = Ctx(
        base_url=args.base_url,
        user_email=args.user_email,
        write=write,
        tier1=args.tier1_region,
    )

    stages = all_stages(ctx, argv_tail)
    if args.stage:
        wanted = set(args.stage)
        unknown = wanted - {s.name for s in stages}
        if unknown:
            print(f"unknown stage(s): {', '.join(sorted(unknown))}", file=sys.stderr)
            print(f"available: {', '.join(s.name for s in stages)}", file=sys.stderr)
            return 2
        stages = [s for s in stages if s.name in wanted]

    bar = "=" * 78
    verb = "teardown" if args.teardown else "seeder"
    print(bar)
    print(f"AVA demo environment {verb} - mode {mode}")
    print(bar)
    print(f"  API base        : {args.base_url}")
    print(f"  x-user-email    : {args.user_email}")
    print(f"  tier 1 (control): {args.tier1_region}")
    print(f"  tier 2 (fleet)  : {args.tier2_region}")
    print(f"  marker          : name '{TITLE_PREFIX.strip()}' + token {MARKER}:<slug>")
    print(f"  stages          : {', '.join(s.name for s in stages)}")
    print()

    conflicts = assert_regions(args.tier1_region, args.tier2_region)
    if conflicts:
        print("REGION CONFLICT - refusing to run.")
        for c in conflicts:
            print(f"  - {c}")
        print()
        print("  A wrong tier does not raise. It reads an empty region and reports a")
        print("  measured zero, so a mis-seeded demo renders as 'nothing to govern' and")
        print("  looks broken rather than unseeded. Resolve the variables, then re-run.")
        print()
        print("  Measured in this checkout: .env declares AWS_REGION=us-east-2 and all")
        print("  three target tables exist ONLY there, but an exported AWS_REGION beats")
        print("  .env for a host process. If that is the conflict above, the fix is")
        print("  AWS_REGION=us-east-2 ... --tier1-region us-east-2 --tier2-region us-east-2")
        print("  rather than editing region_config.py - a concurrent change is in flight")
        print("  in that module and pinning here avoids colliding with it.")
        return 1
    print("  region check    : OK - requested tiers agree with what the app resolves,")
    print("                    including each target table checked individually:")
    for table_key in TABLE_KEYS:
        try:
            name, region = resolve_store(table_key)
            print(f"                      {table_key:20s} {name}  @ {region}")
        except Exception as exc:  # pragma: no cover - assertion already passed
            print(f"                      {table_key:20s} UNRESOLVED {exc!r}")
    print()

    print("NOT SEEDED, DELIBERATELY")
    for name, reason in REFUSALS.items():
        print(f"  {name}:")
        print(f"        {reason}")
        print()

    rc = 0
    for stage in stages:
        print(bar)
        print(f"STAGE {stage.name} - {stage.what}")
        print(f"  route : {stage.route}")
        print(f"  why   : {stage.why}")
        if stage.caveat:
            print(f"  note  : {stage.caveat}")

        if args.teardown:
            if stage.delegate:
                # The ai-ops teardown is its own script and keeps its own stated
                # scope. Reusing it is the point; widening it is not.
                cmd = [sys.executable, str(HERE / "teardown_ai_ops_demo.py")]
                if write:
                    cmd.append("--yes")
                print(f"  delegating to: {Path(cmd[1]).name}")
                proc = subprocess.run(cmd, env=delegate_env())
                rc = rc or proc.returncode
            elif stage.teardown:
                # The call is its OWN statement, deliberately. `rc = rc or
                # stage.teardown(...)` short-circuits: once an earlier stage has
                # set rc non-zero, Python never evaluates the right-hand side, so
                # the stage silently does not run while its header still prints.
                # That reads exactly like a stage that ran and found nothing,
                # which is the worst available outcome for a teardown - it
                # reports success over rows it never looked at. Found the hard
                # way when the ai-ops delegate failed and took the next three
                # stages down with it, invisibly.
                try:
                    code = stage.teardown(ctx, stage)
                except Exception as exc:
                    print(f"    STAGE FAILED: {type(exc).__name__}: {exc}")
                    code = 1
                rc = rc or code
            print()
            continue

        if stage.delegate:
            print(f"  delegating to: {Path(stage.delegate[1]).name}")
            # The delegate honours its own dry-run default, so it is safe to run
            # in both modes - it prints its plan when --yes is absent.
            proc = subprocess.run(stage.delegate, env=delegate_env())
            rc = rc or proc.returncode
        elif stage.impl:
            # Own statement, not `rc = rc or stage.impl(...)`. See the identical
            # note on the teardown branch: `or` short-circuits, so a non-zero rc
            # from an earlier stage would stop this one running while still
            # printing its header - a stage that never ran, indistinguishable
            # from one that ran clean.
            try:
                code = stage.impl(ctx, stage)
            except Exception as exc:
                print(f"    STAGE FAILED: {type(exc).__name__}: {exc}")
                code = 1
            rc = rc or code
        else:  # pragma: no cover - every non-delegate stage has an impl
            print("    no implementation and no delegate - nothing to do")
            rc = rc or 3
        print()

    print(bar)
    if rc == 0:
        print(f"{mode} complete - exit 0.")
        if not write:
            print("Nothing was written. Re-run with --yes to write.")
        elif args.teardown:
            print("Rows carrying BOTH markers were removed. Anything carrying one or")
            print("neither was left alone and counted above.")
        else:
            print("Every row was written through its real HTTP route and then verified")
            print("against DynamoDB directly, because a 2xx from a service with an")
            print("in-memory fallback does not prove the row landed.")
            print()
            print("Reverse with:  seed_demo_environment.py --teardown --yes")
    else:
        print(f"{mode} finished with exit {rc} - at least one stage failed or refused.")
        print("Read the stage output above; nothing is retried silently.")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
