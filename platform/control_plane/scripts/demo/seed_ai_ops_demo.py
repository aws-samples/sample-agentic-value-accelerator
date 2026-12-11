#!/usr/bin/env python3
"""Seed reversible demo data into the AVA Govern AI Ops stores.

WHAT THIS WRITES
  - Incidents      POST /api/v1/govern/operations/incidents      (IncidentCreate)
  - Changes        POST /api/v1/govern/operations/changes         (ChangeRecordCreate)
  - SLA targets    POST /api/v1/govern/operations/sla             (SLATargetCreate)

Nothing else. It does NOT touch alert rules, alert silences, on-call, Citizen
Developer AI / EUC CloudWatch Logs, or any other partition.

HOW IT WRITES
  Every record is created through the real HTTP route, so it passes exactly the
  validation an operator's POST would and the surface's `live=true,
  source=dynamodb` provenance stays truthful. This script NEVER writes to
  DynamoDB. It only READS DynamoDB, and only to decide what already exists
  (idempotency) - the operations table has no route that lists raw SLA targets,
  and `GET /sla` deliberately omits targets it cannot evaluate, so the API is not
  a usable source of truth for "is this already seeded".

MARKER SCHEME (this is what makes it reversible)
  A record counts as seeded only if BOTH hold:
    1. its human-visible name starts with "[DEMO] "  (incident.title,
       change.title, sla.name), and
    2. the literal token AVA-DEMO-SEED appears in the record, carrying the
       per-record slug:
         incidents  -> a tag  "AVA-DEMO-SEED:<slug>"
         changes    -> in `notes`        "[AVA-DEMO-SEED:<slug>]"
         SLA targets-> in `description`  "[AVA-DEMO-SEED:<slug>]"
  The record ids are server-generated (`inc-…`/`chg-…`/`sla-…` + uuid) and the
  create models do not accept an id, so an id prefix is not available as a
  marker. The slug is the stable identity instead, and it is what makes a second
  run skip rather than duplicate.

TRUTHFULNESS NOTES - read these before demoing the numbers

  Four claims that used to stand here were FALSE when checked against the
  backend on 2026-10-26. They are corrected below rather than deleted, because
  each one had been written as the justification for how this script behaves,
  and a reader who only saw the new behaviour would reasonably restore the old.
  What was wrong: (1) that detected_at/resolved_at are not settable; (2) that no
  route can move a change's status; (3) that _compute_sla_compliance returns None
  for every metric_type; (4) that nothing writes Incident.ttd_minutes.

  * mttd_minutes IS measurable, and this script now measures it.
    IncidentCreate.detected_at EXISTS (models/govern_operations.py:387) and is
    the onset of the condition, supplied by whatever files the incident.
    create_incident (services/govern_operations_service.py:1206) writes
    ttd_minutes = created_at - detected_at whenever an onset was supplied - it is
    that field's first and only writer. Incidents here that declare
    `onset_minutes_ago` therefore carry a real detection latency.
    `oncall-gap` deliberately declares NO onset: a configuration gap was never
    "detected", so it is filed with timestamp_source="stamped", ttd_minutes stays
    None, and it is EXCLUDED from the MTTD mean instead of being averaged in as a
    flattering 0. That exclusion is the point, not an omission.

  * timestamp_source is what makes the above honest, and it is NOT self-certified.
    POST /incidents overwrites whatever the body claims (routes:246-255):
      no detected_at                      -> "stamped"
      detected_at, no x-detection-source  -> "asserted"
      detected_at + x-detection-source    -> "observed"
    This script supplies detected_at and does NOT send x-detection-source, so
    every onset it writes lands as "asserted" - the seeder asserted the onset; no
    external system observed it. Any surface presenting MTTD/MTTR must read
    Incident.timestamp_source before calling either one measured.

  * mttr_minutes: ttr <= ttd ALWAYS for an incident seeded in a single run, and
    that is a structural limit worth understanding before trying to "fix" it.
    created_at is stamped by the service at insert and is NOT settable, so it is
    always "now". ttd = created_at - detected_at and ttr = resolved_at -
    detected_at (update_incident:1312, baseline = detected_at or created_at), and
    resolved_at may not be in the future. So resolved_at <= created_at, hence
    ttr <= ttd. A realistic pair of "detected in 3 minutes, resolved in 45" is
    therefore NOT reachable for a freshly created incident, no matter what is
    supplied. The only coherent single-run resolution is resolved_at == created_at
    (the incident was diagnosed and fixed, then filed as a closed record), which
    gives ttr == ttd == the onset age. That is what this script does: it omits
    resolved_at on the PATCH and lets the service stamp it, so the resolvable
    incident reports ttr == its own onset age. No sleep is required, and the
    --resolve-delay-seconds wall-clock path is gone.
    (A 0-second resolve would not register at all: _compute_metrics_summary
    filters on `if i.resolved_at and i.ttr_minutes`, a truthiness test that drops
    a measured 0.0 - which is why the onset age must be comfortably non-zero.)

  * cfr_pct is now genuinely derived, because the transition route EXISTS.
    PATCH /changes/{id} (routes/govern_operations.py:713) is the route whose
    absence the previous note asserted. Legal transitions are the single source of
    truth in CHANGE_STATUS_TRANSITIONS (models:171): pending -> approved|rejected,
    approved -> deployed|rejected, deployed -> rolled_back. ROLLED_BACK is the one
    status _compute_metrics_summary counts as a failure, so until this route
    landed a non-null cfr_pct was pinned at exactly 0.0 BY CONSTRUCTION - a metric
    that could only ever print its most flattering value. This script now walks
    each change to the status its `lifecycle` declares, including one real
    rollback with a reason, so cfr_pct is a ratio of recorded outcomes.
    `notes` is APPENDED by the transition, never replaced
    (govern_operations_service.py:3712), so the [AVA-DEMO-SEED:<slug>] marker
    survives every transition and teardown still finds the record.

  * sla_compliance_pct: three of the FOUR metric types ARE evaluated.
    _compute_sla_compliance dispatches `latency`, `error_rate` and `throughput` to
    real CloudWatch evaluators (govern_operations_service.py:2427-2436). Only
    `availability` is unevaluatable, and not for want of code: it would forward
    FleetStatusSummary.pct_healthy, which is itself null while every discovered
    agent resolves to UNKNOWN. So seeding a latency target DOES take the live
    CloudWatch path - what you get depends on the account's datapoints, not on
    this seeder.
    MEASURED 2026-10-26, and this is why sla_compliance_pct is still null after a
    full seed: in AWS/Bedrock-AgentCore (us-east-1) only `ava_strands_eval` and
    one gateway tool have a Latency series at all, and neither had a datapoint in
    the last 3 days. None of the soc* runtimes these targets name publishes any
    series. `GET /sla` therefore reports both targets as
    omitted-and-unevaluatable, with a per-target reason - which is the correct
    behaviour, not a bug to seed around.
    Note metric_type is an unvalidated `str` (models:777), so a typo is accepted
    at POST and is permanently dark. The two targets here use exact known values.

  * fleet_health_pct is unaffected by anything here, and null is correct.
    It forwards FleetStatusSummary.pct_healthy, which _fetch_fleet_status nulls
    whenever every agent is UNKNOWN rather than publishing the 0% that would read
    as a total outage. No amount of incident/change/SLA seeding moves it.

USAGE
  Dry run is the DEFAULT. A bare invocation writes nothing.
    docker compose exec -T backend python - < seed_ai_ops_demo.py
    docker compose exec -T backend python - --yes < seed_ai_ops_demo.py

  Reverse it with teardown_ai_ops_demo.py --yes.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
# `time` is deliberately NOT imported. It was used only for the time.sleep() that padded
# the resolve delay, and that wait is gone - MTTR now comes from the asserted onset rather
# than from wall-clock elapsed time. Re-adding a sleep here would mean the MTTR claim had
# regressed to measuring this script instead of the incident.
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

MARKER = "AVA-DEMO-SEED"
TITLE_PREFIX = "[DEMO] "

PK_INCIDENT = "INCIDENT"
PK_CHANGE = "CHANGE"
PK_SLA = "SLA"

# ---------------------------------------------------------------------------
# The real fleet. These names are the actual AgentCore runtimes in the account;
# the failure modes are the diagnosed ones. Nothing here is invented.
# ---------------------------------------------------------------------------

INIT_CEILING_RUNTIMES = [
    "regulatory_intelligence",
    "regulatory_qa",
    "continuous_monitoring",
    "trust_stack_assessment",
    "security_operations",
    "compliance_gap_analysis",
    "governance_automation",
]

# 12 runtimes are rejected by the MMDSv2 deprecation. Only these 5 names are
# confirmed, so only these 5 are listed - the count is stated in the description
# instead of padding the list with guesses.
MMDSV2_CONFIRMED_RUNTIMES = [
    "universal_router",
    "dora_specialist",
    "gdpr_specialist",
    "iso_27001_specialist",
    "pci_dss_specialist",
]
MMDSV2_TOTAL = 12

SOC_RUNTIMES = [
    "soctriage",
    "socremediation",
    "socchainanalyst",
    "soccoordinator",
    "soccompcontrols",
]

HEALTHY_RUNTIMES = SOC_RUNTIMES + [
    "review_assistant",
    "customer_simulator",
    "hallucinator_guardian",
]

FLEET_TOTAL = 29

# ---------------------------------------------------------------------------
# Incident specs. `slug` is the stable identity used for idempotency + teardown.
# `resolve` marks the one incident this script drives to RESOLVED so that
# mttr_minutes stops being null.
#
# `onset_minutes_ago` is how long BEFORE filing the condition started. It becomes
# IncidentCreate.detected_at, which is what makes ttd_minutes (and therefore
# mttd_minutes) measurable at all - create_incident writes
# ttd = created_at - detected_at only when an onset was supplied.
#
# Set it to None to file an incident with NO onset. That is a real editorial
# choice, not a gap: the record lands timestamp_source="stamped", ttd_minutes
# stays None, and the incident is EXCLUDED from the MTTD mean rather than
# contributing a 0 that would flatter it. `oncall-gap` is the case - a
# configuration that was never connected has no moment at which it "started".
#
# The values are spread because a single shared onset would make MTTD an exact
# restatement of one number. They are ASSERTED by this seeder, not observed from
# any external system; Incident.timestamp_source records that distinction and the
# UI must read it before presenting MTTD as measured. See the module docstring.
# ---------------------------------------------------------------------------

INCIDENTS = [
    {
        "slug": "init-ceiling",
        "resolve": False,
        "onset_minutes_ago": 14,
        "body": {
            "title": "7 AgentCore runtimes exceed the 30s initialisation ceiling",
            "description": (
                "Seven runtimes fail every invocation with ~30,200ms latency and a 100% "
                "error rate, i.e. they are being killed at the AgentCore 30 second "
                "initialisation limit rather than returning an application error. The "
                "cost is paid at module import: model clients and tool registries are "
                "constructed at import time, so the ceiling is hit before the handler "
                "ever runs. Fix is to move that work behind a lazy initialiser so import "
                "is cheap and the first invocation pays the warm-up."
            ),
            "severity": "sev1",
            "status": "identified",
            "affected_agents": INIT_CEILING_RUNTIMES,
            "affected_services": ["bedrock-agentcore"],
            "tags": ["agentcore", "cold-start", "init-timeout"],
        },
    },
    {
        "slug": "mmdsv2-cohort",
        "resolve": False,
        "onset_minutes_ago": 23,
        "body": {
            "title": f"{MMDSV2_TOTAL} runtimes rejected at startup by the MMDSv2 deprecation",
            "description": (
                f"{MMDSV2_TOTAL} runtimes fail 100% of invocations in ~6ms - far too fast "
                "to be application logic, and the signature of a rejection before the "
                "container is admitted. Root cause is the IMDSv1 / MMDSv2 deprecation: the "
                "images resolve credentials through the old metadata path. Remediation is "
                f"an image rebuild on an IMDSv2-compatible base. Only "
                f"{len(MMDSV2_CONFIRMED_RUNTIMES)} of the {MMDSV2_TOTAL} runtime names are "
                "confirmed and they are the ones listed in affected_agents; the remaining "
                "names are not yet enumerated and are deliberately NOT guessed here."
            ),
            "severity": "sev1",
            "status": "investigating",
            "affected_agents": MMDSV2_CONFIRMED_RUNTIMES,
            "affected_services": ["bedrock-agentcore", "ec2-imds"],
            "tags": ["agentcore", "mmdsv2", "imdsv1-deprecation"],
        },
    },
    {
        "slug": "ccteammate-500",
        "resolve": False,
        "onset_minutes_ago": 6,
        "body": {
            "title": "customer_care_teammate returns HTTP 500 on invoke",
            "description": (
                "customer_care_teammate is the only runtime in the fleet failing with an "
                "application-level HTTP 500 rather than an init or admission failure, so "
                "the container starts and the handler is reached. Needs the runtime log "
                "group read to get the stack, then structured error handling so a "
                "downstream fault stops surfacing as a bare 500."
            ),
            "severity": "sev2",
            "status": "monitoring",
            "affected_agents": ["customer_care_teammate"],
            "affected_services": ["bedrock-agentcore"],
            "tags": ["agentcore", "http-500"],
        },
    },
    {
        "slug": "fleet-invocability",
        "resolve": False,
        "onset_minutes_ago": 41,
        "body": {
            "title": f"Only 8 of {FLEET_TOTAL} AgentCore runtimes are invocable",
            "description": (
                f"Fleet-wide roll-up of the failure modes above: of {FLEET_TOTAL} deployed "
                "AgentCore runtimes, 8 answer an invocation and 21 do not - 7 killed at the "
                f"30s init ceiling, {MMDSV2_TOTAL} rejected by the MMDSv2 deprecation, 1 "
                "returning HTTP 500, and 1 accounted for by the payload-contract mismatch "
                "tracked separately. The 8 that work are listed in affected_agents. Kept "
                "open as the parent tracking item so the fleet number is visible next to "
                "the per-cause incidents."
            ),
            "severity": "sev2",
            "status": "open",
            "affected_agents": HEALTHY_RUNTIMES,
            "affected_services": ["bedrock-agentcore"],
            "tags": ["agentcore", "fleet", "tracking"],
        },
    },
    {
        "slug": "payload-key",
        "resolve": True,
        # The one resolvable incident, so it is the sole input to mttr_minutes. Its onset
        # age IS the MTTR, because the PATCH omits resolved_at and the service stamps it at
        # ~created_at, making ttr == ttd == 34 min. See the module docstring on why ttr can
        # never exceed ttd in a single run.
        "onset_minutes_ago": 34,
        "resolution_summary": (
            "Runtime contract confirmed: the invocation payload key is `prompt`, not "
            "`input`. Callers corrected. Reading the MTTR this incident produces: it is "
            "34 minutes because that is the ASSERTED onset age this seeder supplied as "
            "detected_at, and the resolution was stamped at filing time - i.e. the "
            "condition ran for 34 minutes before being filed as already-fixed. It is not "
            "an observed outage duration and not the time the original diagnosis took; "
            "Incident.timestamp_source reads \"asserted\" and says exactly that."
        ),
        "body": {
            "title": "Invocation payload key mismatch - callers sent `input`, runtimes expect `prompt`",
            "description": (
                "Fleet probes reported failures against runtimes that were in fact "
                "healthy: the probe sent {\"input\": ...} while the runtimes read "
                "`prompt`, so a contract mismatch was being counted as a runtime fault "
                "and inflated the failing-runtime count. Resolved by standardising every "
                "caller on `prompt`."
            ),
            "severity": "sev3",
            "status": "investigating",
            "affected_agents": SOC_RUNTIMES,
            "affected_services": ["bedrock-agentcore"],
            "tags": ["agentcore", "api-contract", "false-positive"],
        },
    },
    {
        "slug": "oncall-gap",
        "resolve": False,
        # No onset, ON PURPOSE. A rotation that was never configured has no moment at
        # which it started failing - nothing detected it, somebody noticed it was absent.
        # Filing it with a fabricated onset would add a 6th value to the MTTD mean that
        # measures nothing. None here means ttd_minutes stays null and this incident is
        # excluded from MTTD: measured(5) + unmeasured(1) == total(6).
        "onset_minutes_ago": None,
        "body": {
            "title": "No on-call rotation is defined for the agent fleet",
            "description": (
                "The operations store holds zero on-call shifts (shifts_defined = 0), so "
                "there is nobody to page for any of the incidents above. This is a "
                "configuration gap rather than a coverage gap - no rotation was ever "
                "connected, which is why the UI must not render it as a red 'no one on "
                "call' alarm. Filed SEV4 so it is tracked without competing with the "
                "SEV1s. Fixing it means connecting PagerDuty or defining shifts; this "
                "seeder deliberately does not seed on-call data."
            ),
            "severity": "sev4",
            "status": "open",
            "affected_agents": [],
            "affected_services": ["pagerduty", "govern-operations"],
            "tags": ["on-call", "coverage", "configuration"],
        },
    },
]

# ---------------------------------------------------------------------------
# Change specs.
#
# Every change is BORN pending - ChangeRecordCreate has no `status` field. What
# moves it is `lifecycle`: an ordered list of statuses this script PATCHes it
# through via PATCH /changes/{id}, one call per step. The previous version of this
# file asserted no such route existed and left every change pending; that was
# false (routes/govern_operations.py:713) and it pinned cfr_pct at exactly 0.0 by
# construction.
#
# Each step must be legal under CHANGE_STATUS_TRANSITIONS (models:171):
#     pending -> approved | rejected
#     approved -> deployed | rejected
#     deployed -> rolled_back
# `rejected` and `rolled_back` are TERMINAL. A step to either requires a non-empty
# `reason` (422 otherwise), because rolled_back is the numerator of a published
# failure rate and an unexplained one is indefensible in a review.
#
# `lifecycle: []` leaves a change pending, which is the honest state for a
# proposal nobody has approved. The mix below is deliberate: 1 rolled_back of 6
# changes gives cfr_pct = 16.7%, derived from recorded outcomes rather than from
# the structural 0.0% that looked like a well-run fleet.
# ---------------------------------------------------------------------------

CHANGES = [
    {
        "slug": "chg-init-timeout",
        "schedule_in_days": 2,
        # Approved but NOT deployed: the change's own description asks for a canary on one
        # runtime first, so deploying it here would contradict the record.
        "lifecycle": [
            ("approved", "Approved for a single-runtime canary before the remaining six."),
        ],
        "body": {
            "title": "Move model and tool initialisation out of module import for the 7 init-ceiling runtimes",
            "description": (
                "Replace import-time construction of model clients and tool registries "
                "with a lazy initialiser so container import stays under the AgentCore 30s "
                "admission ceiling. Addresses the SEV1 init-ceiling incident. High risk "
                "because it changes the startup path of seven runtimes at once; wants a "
                "canary on one runtime before the rest."
            ),
            "change_type": "deployment",
            "risk_level": "high",
            "affected_agents": INIT_CEILING_RUNTIMES,
            "affected_services": ["bedrock-agentcore"],
        },
    },
    {
        "slug": "chg-mmdsv2",
        "schedule_in_days": 3,
        # Stays PENDING. Its own description says the change cannot be scoped precisely
        # until the remaining runtime names are enumerated, so an approval would be
        # approving an unknown blast radius.
        "lifecycle": [],
        "body": {
            "title": f"Rebuild the {MMDSV2_TOTAL} MMDSv2-rejected runtime images on an IMDSv2-compatible base",
            "description": (
                "Rebase the affected runtime images so credential resolution uses IMDSv2, "
                "then redeploy. Critical risk: it touches the base image for a large share "
                "of the fleet, and the runtimes are already at 100% error so there is no "
                "working state to fall back to if the rebuild regresses something else. "
                f"Only {len(MMDSV2_CONFIRMED_RUNTIMES)} of the {MMDSV2_TOTAL} names are "
                "confirmed; the change cannot be scoped precisely until the rest are "
                "enumerated."
            ),
            "change_type": "infrastructure",
            "risk_level": "critical",
            "affected_agents": MMDSV2_CONFIRMED_RUNTIMES,
            "affected_services": ["bedrock-agentcore", "ecr"],
        },
    },
    {
        "slug": "chg-cc-500",
        "schedule_in_days": 1,
        # A clean success: scoped to one runtime, approved and deployed.
        "lifecycle": [
            ("approved", "Scoped to a single runtime; reviewed and approved."),
            ("deployed", "Deployed to customer_care_teammate."),
        ],
        "body": {
            "title": "Add structured error handling and a bounded retry to customer_care_teammate",
            "description": (
                "Wrap the downstream calls so a transient fault surfaces as a typed error "
                "with a request id instead of a bare HTTP 500, and retry once with jitter. "
                "Scoped to a single runtime."
            ),
            "change_type": "deployment",
            "risk_level": "medium",
            "affected_agents": ["customer_care_teammate"],
            "affected_services": ["bedrock-agentcore"],
        },
    },
    {
        "slug": "chg-payload-contract",
        "schedule_in_days": None,
        # The ONE rollback, and so the sole numerator of cfr_pct. Walked the full legal
        # path pending -> approved -> deployed -> rolled_back; rolled_back is terminal, and
        # a re-attempt would be raised as a NEW change record so this failure stays in the
        # denominator permanently.
        "lifecycle": [
            ("approved", "Contract alignment approved alongside the contract test."),
            ("deployed", "Rolled out to the fleet probe and the invocation console."),
            (
                "rolled_back",
                "Reverted: the config flipped the probe to `prompt` but the invocation "
                "console still sent `input`, so the two disagreed and soccoordinator "
                "began reporting false health failures. Re-attempt as a new change that "
                "lands both callers together.",
            ),
        ],
        "body": {
            "title": "Standardise the invocation payload key on `prompt` across all callers",
            "description": (
                "Fleet probes and the invocation console both send `input`; the runtimes "
                "read `prompt`. Align every caller on `prompt` and add a contract test so "
                "the mismatch cannot silently return as a runtime-health regression."
            ),
            "change_type": "config",
            "risk_level": "medium",
            "affected_agents": SOC_RUNTIMES,
            "affected_services": ["govern-operations", "bedrock-agentcore"],
        },
    },
    {
        "slug": "chg-soc-sla",
        "schedule_in_days": None,
        "lifecycle": [
            ("approved", "Governance definition only, no runtime change; approved."),
            ("deployed", "Targets defined in the operations store."),
        ],
        "body": {
            "title": "Define availability and p99 latency SLA targets for the soc* runtimes",
            "description": (
                "The five soc* runtimes are the only ones healthy enough to hold an SLA, "
                "so they are where SLO practice starts. Governance definition only - no "
                "runtime change. NOTE: defining a target does not make it measured, but "
                "the reason is NOT that evaluation is unimplemented - that claim used to "
                "stand here and was false. `latency` IS evaluated against CloudWatch "
                "(three of the four metric types are). These two targets report as "
                "unevaluated for a DATA reason: measured 2026-10-26, none of the five "
                "soc* runtimes publishes any series in AWS/Bedrock-AgentCore, so the "
                "latency target has nothing to read; and `availability` is the one type "
                "with no evaluator, because it would forward a fleet-health figure that "
                "is itself null. Pointing a target at a runtime that does publish is what "
                "would make it measured."
            ),
            "change_type": "policy",
            "risk_level": "low",
            "affected_agents": SOC_RUNTIMES,
            "affected_services": ["govern-operations"],
        },
    },
    {
        "slug": "chg-guardian-guardrail",
        "schedule_in_days": 5,
        # Stays PENDING: scheduled 5 days out, so an approval now would be premature.
        "lifecycle": [],
        "body": {
            "title": "Attach a Bedrock guardrail to hallucinator_guardian before pilot traffic",
            "description": (
                "hallucinator_guardian is healthy and invocable, so it is a candidate for "
                "pilot traffic - which means it needs a guardrail attached and its "
                "invocations logged before any is routed to it. Low risk: additive "
                "configuration on one healthy runtime."
            ),
            "change_type": "policy",
            "risk_level": "low",
            "affected_agents": ["hallucinator_guardian"],
            "affected_services": ["bedrock-guardrails", "bedrock-agentcore"],
        },
    },
]

# ---------------------------------------------------------------------------
# SLA target specs, against the healthy soc* runtimes only.
# ---------------------------------------------------------------------------

SLAS = [
    {
        "slug": "sla-soc-availability",
        "body": {
            "name": "SOC runtime availability",
            "description": (
                "Monthly availability target for the five soc* AgentCore runtimes, the "
                "only cohort currently healthy enough to carry an SLO."
            ),
            "metric_type": "availability",
            "target_value": 99.9,
            "target_unit": "percent",
            "measurement_window": "monthly",
            "services": ["bedrock-agentcore"],
            "agents": SOC_RUNTIMES,
        },
    },
    {
        "slug": "sla-soc-latency",
        "body": {
            "name": "SOC runtime p99 invocation latency",
            "description": (
                "Daily p99 latency target for the five soc* AgentCore runtimes. 2000ms is "
                "set well inside the 30s AgentCore admission ceiling so a breach is a "
                "performance signal, not a restatement of the init-timeout incident."
            ),
            "metric_type": "latency",
            "target_value": 2000.0,
            "target_unit": "ms",
            "measurement_window": "daily",
            "services": ["bedrock-agentcore"],
            "agents": SOC_RUNTIMES,
        },
    },
]


# ---------------------------------------------------------------------------
# Marker helpers. Kept in sync with teardown_ai_ops_demo.py by hand - the two
# scripts are piped into the container over stdin one at a time, so neither can
# import a shared module.
# ---------------------------------------------------------------------------


def slug_tag(slug: str) -> str:
    return f"{MARKER}:{slug}"


def marked_slug(record: dict, name_field: str, marker_fields: tuple) -> str | None:
    """Return the demo slug of `record`, or None if it is not demo-seeded.

    Both conditions must hold: the human-visible name carries the [DEMO] prefix
    AND a marker token carrying a slug is present. Requiring both is the
    conservative direction - a record that satisfies only one is treated as NOT
    ours and is left alone.
    """
    name = record.get(name_field) or ""
    if not name.startswith(TITLE_PREFIX):
        return None
    haystack: list = []
    for field in marker_fields:
        value = record.get(field)
        if isinstance(value, list):
            haystack.extend(str(v) for v in value)
        elif value is not None:
            haystack.append(str(value))
    for candidate in haystack:
        idx = candidate.find(MARKER + ":")
        if idx == -1:
            continue
        tail = candidate[idx + len(MARKER) + 1 :]
        slug = ""
        for ch in tail:
            if ch.isalnum() or ch in "-_":
                slug += ch
            else:
                break
        if slug:
            return slug
    return None


def incident_slug(rec: dict) -> str | None:
    return marked_slug(rec, "title", ("tags",))


def change_slug(rec: dict) -> str | None:
    return marked_slug(rec, "title", ("notes",))


def sla_slug(rec: dict) -> str | None:
    return marked_slug(rec, "name", ("description",))


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------


class Api:
    def __init__(self, base_url: str, user_email: str):
        self.base = base_url.rstrip("/") + "/api/v1/govern/operations"
        self.user_email = user_email

    def _call(self, method: str, path: str, body: dict | None = None, timeout: int = 180):
        url = self.base + path
        data = json.dumps(body).encode() if body is not None else None
        headers = {"x-user-email": self.user_email}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode())
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode(errors="replace")[:2000]
            raise SystemExit(f"FATAL {method} {url} -> HTTP {exc.code}\n{detail}")

    def get(self, path: str):
        return self._call("GET", path)

    def post(self, path: str, body: dict):
        return self._call("POST", path, body)

    def patch(self, path: str, body: dict):
        return self._call("PATCH", path, body)


# ---------------------------------------------------------------------------
# Store reads (READ-ONLY; used only to decide what already exists)
# ---------------------------------------------------------------------------


def resolve_store():
    """Return (table_name, region) from the backend's OWN settings.

    Never hardcoded and never read from an ambient AWS_REGION: an ambient
    AWS_REGION has previously pointed AVA's tables at a region holding none of
    them, silently. region_config.table_region is the same resolver the service
    itself uses, so this script and the API can only agree.
    """
    from core import region_config  # type: ignore
    from core.config import settings  # type: ignore

    return settings.GOVERN_OPERATIONS_TABLE_NAME, region_config.table_region("GOVERN_OPERATIONS")


def read_partition(table, pk: str) -> list:
    from boto3.dynamodb.conditions import Key  # type: ignore

    items, kwargs = [], {"KeyConditionExpression": Key("pk").eq(pk)}
    while True:
        resp = table.query(**kwargs)
        items.extend(resp.get("Items", []))
        if "LastEvaluatedKey" not in resp:
            return items
        kwargs["ExclusiveStartKey"] = resp["LastEvaluatedKey"]


def existing_by_slug(table, pk: str, slug_fn) -> dict:
    out = {}
    for item in read_partition(table, pk):
        try:
            record = json.loads(item["data"])
        except Exception:
            continue
        slug = slug_fn(record)
        if slug:
            out[slug] = record
    return out


# ---------------------------------------------------------------------------
# Payload construction
# ---------------------------------------------------------------------------


def incident_payload(spec: dict, now: datetime) -> dict:
    """Build the POST /incidents body, including the asserted onset.

    `now` is passed in rather than read per-call so every incident in one run shares a
    single reference instant. Otherwise the onsets drift by however long the POSTs take
    and two incidents given the same onset_minutes_ago would report different ttds.
    """
    body = dict(spec["body"])
    body["title"] = TITLE_PREFIX + body["title"]
    body["tags"] = list(body.get("tags", [])) + ["demo-seed", slug_tag(spec["slug"])]

    # `is not None`, NOT truthiness: an onset of 0 minutes is a different statement from
    # no onset at all, and `if onset:` would silently collapse the two. 0 is rejected
    # below rather than sent, but it must be rejected LOUDLY, not by falling through into
    # the no-onset arm and quietly producing a stamped incident.
    onset = spec.get("onset_minutes_ago")
    if onset is not None:
        if onset <= 0:
            raise SystemExit(
                f"FATAL spec {spec['slug']}: onset_minutes_ago={onset}. An onset must be "
                "strictly positive - detected_at is rejected by the model if it is in the "
                "future, and an onset of 0 yields ttd_minutes=0.0, which publishes a "
                "'0 minute detection time' for something nobody measured. Use None to "
                "file the incident with no onset at all."
            )
        # Naive UTC with no timezone suffix, matching what the model's validator
        # normalises to (_as_naive_utc) and what every other timestamp in the store is.
        body["detected_at"] = (
            (now - timedelta(minutes=onset)).replace(microsecond=0).isoformat()
        )
    return body


def change_payload(spec: dict, requested_by: str) -> dict:
    body = dict(spec["body"])
    body["title"] = TITLE_PREFIX + body["title"]
    body["requested_by"] = requested_by
    # The marker MUST be in this initial text, because the transition route APPENDS its
    # audit line to `notes` and never replaces it (govern_operations_service.py:3712).
    # That is what lets a change be walked to deployed/rolled_back and still be found by
    # teardown. The old text claimed "Status is PENDING because no route can set a change
    # status" - false since PATCH /changes/{id} landed, and it is now this script that
    # moves them.
    lifecycle = spec.get("lifecycle") or []
    if lifecycle:
        walk = " -> ".join(["pending"] + [step[0] for step in lifecycle])
        tail = f"Seeder will walk this record {walk}. "
    else:
        tail = "Left PENDING by the seeder: no approval is asserted for this one. "
    notes = (
        "Seeded demo change record - remove with teardown_ai_ops_demo.py. "
        + tail
        + f"[{slug_tag(spec['slug'])}]"
    )
    body["notes"] = notes
    days = spec.get("schedule_in_days")
    if days:
        body["scheduled_at"] = (
            datetime.now(timezone.utc) + timedelta(days=days)
        ).replace(microsecond=0).isoformat()
    return body


def sla_payload(spec: dict) -> dict:
    body = dict(spec["body"])
    body["name"] = TITLE_PREFIX + body["name"]
    body["description"] = (
        body["description"]
        + " Seeded demo SLA target - remove with teardown_ai_ops_demo.py. "
        + f"[{slug_tag(spec['slug'])}]"
    )
    return body


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def parse_created_at(value) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt.replace(tzinfo=None) if dt.tzinfo else dt


def main() -> int:
    ap = argparse.ArgumentParser(
        description="Seed reversible [DEMO] incidents, changes and SLA targets via the real API."
    )
    ap.add_argument(
        "--yes",
        action="store_true",
        help="Actually write. Without this the script prints every payload and calls nothing.",
    )
    ap.add_argument(
        "--dry-run",
        action="store_true",
        help="Explicitly request the default behaviour: print payloads, write nothing.",
    )
    ap.add_argument("--base-url", default="http://localhost:8000")
    ap.add_argument(
        "--user-email",
        default=os.getenv("AVA_DEMO_SEED_USER_EMAIL") or "ava-demo-seeder@example.invalid",
        help="Sent as x-user-email; the create routes record it as the incident's created_by "
        "and fall back to the string \"unknown\" when absent. Overridable with "
        "$AVA_DEMO_SEED_USER_EMAIL.\n"
        "The default is deliberately a non-routable RFC 2606 address naming the SEEDER, not a "
        "person. Two reasons. (1) A real address hardcoded here is personal data in a committed "
        "file. (2) More importantly, attributing fabricated demo incidents to a named human is "
        "WORSE attribution than attributing them to the tool that made them up - anyone reading "
        "created_by should be able to tell at a glance that no operator filed this. Set the env "
        "var when you genuinely want a run attributed to yourself.",
    )
    # --resolve-delay-seconds is GONE. It existed because ttr_minutes was believed to be
    # un-backdatable, so the only way to produce a non-zero MTTR was to really wait. That
    # is false: IncidentCreate.detected_at sets the onset, and ttr is measured from the
    # onset, not from the POST. The resolvable incident's MTTR is now its asserted onset
    # age (34 min) and the script no longer sleeps at all - which also means it cannot
    # half-finish if an operator ctrl-Cs a 90-second pause during a live demo.
    # Accepted-and-ignored rather than removed outright so a muscle-memory invocation or
    # an older runbook line does not die on an unrecognised flag mid-demo.
    ap.add_argument(
        "--resolve-delay-seconds",
        type=int,
        default=None,
        help="DEPRECATED and ignored. The resolvable incident's MTTR now comes from its "
        "asserted onset (detected_at), not from wall-clock elapsed time, so no wait is "
        "needed. Accepted only so existing runbook invocations keep working.",
    )
    args = ap.parse_args()

    write = args.yes and not args.dry_run
    mode = "WRITE" if write else "DRY-RUN"
    if args.dry_run and args.yes:
        print("--dry-run and --yes both given; --dry-run wins. Nothing will be written.")

    table_name, region = resolve_store()
    api = Api(args.base_url, args.user_email)

    print("=" * 78)
    print(f"AVA AI Ops demo seeder - mode {mode}")
    print("=" * 78)
    print(f"  API base          : {api.base}")
    print(f"  x-user-email      : {args.user_email}")
    print(f"  ops table         : {table_name}")
    print(f"  region (resolved) : {region}   <- from region_config.table_region, not hardcoded")
    print(f"  marker            : name prefix '{TITLE_PREFIX.strip()}' + token {MARKER}:<slug>")
    print(f"  scope             : incidents, changes, SLA targets ONLY")
    onsets = [s["slug"] for s in INCIDENTS if s.get("onset_minutes_ago") is not None]
    no_onset = [s["slug"] for s in INCIDENTS if s.get("onset_minutes_ago") is None]
    print(
        f"  onsets (-> MTTD)  : {len(onsets)} of {len(INCIDENTS)} incident(s) assert an "
        f"onset; {len(no_onset)} do not ({', '.join(no_onset) or 'none'})"
    )
    print(f"                      the {len(no_onset)} without one are EXCLUDED from MTTD, not zeroed")
    print(f"  timestamp_source  : asserted (detected_at supplied, no x-detection-source)")
    if args.resolve_delay_seconds is not None:
        print(
            f"  resolve delay     : --resolve-delay-seconds={args.resolve_delay_seconds} "
            "IGNORED (deprecated; MTTR now comes from the asserted onset, not a sleep)"
        )
    print()

    import boto3  # type: ignore

    table = boto3.resource("dynamodb", region_name=region).Table(table_name)

    have_inc = existing_by_slug(table, PK_INCIDENT, incident_slug)
    have_chg = existing_by_slug(table, PK_CHANGE, change_slug)
    have_sla = existing_by_slug(table, PK_SLA, sla_slug)
    print(
        f"already seeded (by marker): {len(have_inc)} incident(s), "
        f"{len(have_chg)} change(s), {len(have_sla)} SLA target(s)"
    )
    print("records whose slug is already present are SKIPPED, so a second run is a no-op.")
    print()

    created_inc, skipped_inc = [], []
    resolve_target = None  # (incident_id, resolution_summary)

    # ONE reference instant for every onset in this run. Computed before the first POST so
    # that two incidents declaring the same onset_minutes_ago get byte-identical
    # detected_at values, instead of drifting apart by however long the HTTP calls took.
    run_now = datetime.utcnow()

    print("-" * 78)
    print("INCIDENTS  ->  POST /incidents   (IncidentCreate)")
    print("-" * 78)
    print("detected_at is the ASSERTED onset. It is what makes ttd_minutes measurable;")
    print("create_incident is that field's only writer and writes it solely when an onset")
    print("was supplied. No x-detection-source header is sent, so the route records")
    print('timestamp_source="asserted" - the seeder asserted these, nothing observed them.')
    for spec in INCIDENTS:
        slug, payload = spec["slug"], incident_payload(spec, run_now)
        if slug in have_inc:
            rec = have_inc[slug]
            skipped_inc.append(slug)
            print(
                f"[skip] {slug}: already present as {rec.get('id')} "
                f"(status={rec.get('status')} ttd={rec.get('ttd_minutes')} "
                f"ts_src={rec.get('timestamp_source')})"
            )
            # An incident seeded by an OLDER version of this script has no onset and so
            # carries ttd=None for good. It cannot be retrofitted: IncidentUpdate exposes
            # resolved_at but NOT detected_at, so the onset is write-once at create. Say so
            # rather than letting a re-run look like it should have fixed MTTD.
            if rec.get("ttd_minutes") is None and spec.get("onset_minutes_ago") is not None:
                print(
                    "       NOTE this row predates the onset change and has ttd=None. "
                    "detected_at is not settable on PATCH, so it will never contribute to "
                    "MTTD. Run the teardown and re-seed to get a measured MTTD."
                )
            if spec["resolve"] and rec.get("status") != "resolved":
                resolve_target = (rec["id"], spec["resolution_summary"])
            continue
        onset = spec.get("onset_minutes_ago")
        onset_note = f"onset={onset}m ago" if onset is not None else "NO onset (ttd stays null)"
        print(
            f"[{'POST' if write else 'dry '}] {slug}  severity={payload['severity']} "
            f"status={payload['status']}  {onset_note}"
        )
        print(json.dumps(payload, indent=2))
        if not write:
            if spec["resolve"]:
                print(
                    "       then PATCH /incidents/<id> "
                    '{"status": "resolved", "resolution_summary": "..."}  '
                    "with NO resolved_at, so the service stamps it and "
                    f"ttr == ttd == {onset}m"
                )
            continue
        rec = api.post("/incidents", payload)
        created_inc.append(rec["id"])
        print(
            f"       -> created {rec['id']}  created_by={rec.get('created_by')} "
            f"ttd_minutes={rec.get('ttd_minutes')} timestamp_source={rec.get('timestamp_source')}"
        )
        if spec["resolve"]:
            resolve_target = (rec["id"], spec["resolution_summary"])
    print()

    created_chg, skipped_chg = [], []
    walk_targets = []  # (change_id, slug, lifecycle)
    print("-" * 78)
    print("CHANGES  ->  POST /changes   (ChangeRecordCreate)")
    print("-" * 78)
    print("every one of these is BORN pending - ChangeRecordCreate has no status field.")
    print("What moves it is PATCH /changes/{id}, applied in the next section. Until that")
    print("route existed a ROLLED_BACK change was unreachable and cfr_pct was pinned at")
    print("0.0 by construction; it is now derived from the outcomes walked below.")
    for spec in CHANGES:
        slug, payload = spec["slug"], change_payload(spec, args.user_email)
        lifecycle = spec.get("lifecycle") or []
        if slug in have_chg:
            rec = have_chg[slug]
            skipped_chg.append(slug)
            print(f"[skip] {slug}: already present as {rec.get('id')} (status={rec.get('status')})")
            # Re-walk from wherever it actually is. _walk_change filters to the steps that
            # are still legal from the current status, so a half-walked record from an
            # interrupted run is completed rather than 409-ing the whole script.
            if lifecycle and rec.get("status") != (lifecycle[-1][0]):
                walk_targets.append((rec["id"], slug, lifecycle))
            continue
        target = lifecycle[-1][0] if lifecycle else "pending"
        print(
            f"[{'POST' if write else 'dry '}] {slug}  risk={payload['risk_level']} "
            f"type={payload['change_type']}  -> target status {target}"
        )
        print(json.dumps(payload, indent=2))
        if not write:
            if lifecycle:
                print(f"       then PATCH /changes/<id> x{len(lifecycle)}: "
                      + " -> ".join(s[0] for s in lifecycle))
            continue
        rec = api.post("/changes", payload)
        created_chg.append(rec["id"])
        print(f"       -> created {rec['id']}  status={rec.get('status')}")
        if lifecycle:
            walk_targets.append((rec["id"], slug, lifecycle))
    print()

    print("-" * 78)
    print("CHANGE LIFECYCLE  ->  PATCH /changes/{id}   (ChangeStatusUpdate)")
    print("-" * 78)
    print("legal transitions only (CHANGE_STATUS_TRANSITIONS): pending -> approved|rejected,")
    print("approved -> deployed|rejected, deployed -> rolled_back. rejected and rolled_back")
    print("are terminal. A reason is REQUIRED for both, and rolled_back is the sole")
    print("numerator of cfr_pct. The marker in `notes` survives: the route APPENDS its")
    print("audit line rather than replacing the text, so teardown still finds these.")
    walked, rolled_back = 0, 0
    if not walk_targets:
        print("nothing to walk (every change is already at its target status, or dry-run).")
    for chg_id, slug, lifecycle in walk_targets:
        for status, reason in lifecycle:
            print(f"[{'PATCH' if write else 'dry  '}] {slug} -> {status}")
            if not write:
                continue
            body = {"status": status, "reason": reason}
            try:
                rec = api.patch(f"/changes/{chg_id}", body)
            except SystemExit as exc:
                # A 409 here means the record was already past this step (an interrupted
                # earlier run, or a human moved it). That is not a seed failure, and it must
                # not abort a live demo after the writes have landed. Report and continue.
                if "HTTP 409" in str(exc):
                    print(f"       -> 409, already past '{status}'; skipping this step")
                    continue
                raise
            walked += 1
            if rec.get("status") == "rolled_back":
                rolled_back += 1
            print(f"       -> {rec['id']} status={rec.get('status')}")
    print()

    print("-" * 78)
    print("RESOLVE  ->  PATCH /incidents/{id}   (IncidentUpdate)")
    print("-" * 78)
    if resolve_target is None:
        print("nothing to resolve (the resolvable incident is already resolved, or dry-run).")
    else:
        inc_id, summary = resolve_target
        print("NO WAIT, and no resolved_at sent. ttr_minutes is measured from the ONSET")
        print("(update_incident baseline = detected_at or created_at), not from this PATCH,")
        print("so letting the service stamp resolved_at at ~created_at yields")
        print("ttr == ttd == the asserted onset age. The old 90s sleep existed because this")
        print("file wrongly believed neither timestamp was settable.")
        rec = api.patch(f"/incidents/{inc_id}", {"status": "resolved", "resolution_summary": summary})
        print(
            f"       -> {rec['id']} status={rec.get('status')} "
            f"detected_at={rec.get('detected_at')} resolved_at={rec.get('resolved_at')} "
            f"ttd_minutes={rec.get('ttd_minutes')} ttr_minutes={rec.get('ttr_minutes')} "
            f"timestamp_source={rec.get('timestamp_source')}"
        )
        # ttr_minutes is the number the MTTR tile renders. If the resolve silently produced
        # no measurable duration, say so here rather than letting the summary below print a
        # null that reads as "seeding did not run".
        if rec.get("ttr_minutes") is None:
            print(
                "       WARNING ttr_minutes is null. _compute_metrics_summary filters on "
                "`if i.resolved_at and i.ttr_minutes`, so this incident will NOT "
                "contribute to MTTR and the tile will stay empty."
            )
    print()

    created_sla, skipped_sla = [], []
    print("-" * 78)
    print("SLA TARGETS  ->  POST /sla   (SLATargetCreate)")
    print("-" * 78)
    # The ordering rationale that used to live here is OBSOLETE, not just reworded. It
    # said create_sla was "the only write in this set that invalidates the metrics-summary
    # cache key", so SLAs had to go last to force a recompute. Every ops write path now
    # calls _invalidate_derived_metrics() (govern_operations_service.py:797, called from
    # create/update/delete incident at :1232/:1362/:1398, create_sla :2117, and both
    # change writers :3617/:3744). The order is therefore no longer load-bearing for cache
    # freshness. SLAs stay last only because they are the least interesting record type to
    # read in a terminal scrollback.
    print("last by convention, no longer by necessity: every ops write now invalidates the")
    print("metrics-summary cache via _invalidate_derived_metrics(), so GET /metrics/summary")
    print("recomputes after any of these writes rather than only after an SLA post.")
    for spec in SLAS:
        slug, payload = spec["slug"], sla_payload(spec)
        if slug in have_sla:
            skipped_sla.append(slug)
            print(f"[skip] {slug}: already present as {have_sla[slug].get('id')}")
            continue
        print(f"[{'POST' if write else 'dry '}] {slug}  {payload['metric_type']}={payload['target_value']}{payload['target_unit']}")
        print(json.dumps(payload, indent=2))
        if not write:
            continue
        rec = api.post("/sla", payload)
        created_sla.append(rec["id"])
        print(f"       -> created {rec['id']}")
    print()

    print("=" * 78)
    print(f"{mode} SUMMARY")
    print("=" * 78)
    if write:
        print(f"  incidents created : {len(created_inc)}  skipped(existing): {len(skipped_inc)}")
        print(f"  changes created   : {len(created_chg)}  skipped(existing): {len(skipped_chg)}")
        print(f"  status transitions: {walked}  of which rolled_back: {rolled_back}")
        print(f"  SLA targets       : {len(created_sla)}  skipped(existing): {len(skipped_sla)}")
        print()
        print("read-back:")
        inc = api.get("/incidents")
        chg = api.get("/changes")
        sla = api.get("/sla")
        # Same .get() discipline as the summary line below, and for the same reason: this
        # whole block runs after the writes have landed, so nothing in it may raise.
        met = api.get("/metrics/summary").get("summary") or {}
        _MISSING = "<field absent from response>"
        print(
            f"  GET /incidents      total={inc.get('total', _MISSING)} "
            f"mttr_minutes={inc.get('mttr_minutes', _MISSING)} live={inc.get('live', _MISSING)}"
        )
        print(f"  GET /changes        total={chg.get('total', _MISSING)} live={chg.get('live', _MISSING)}")
        print(
            f"  GET /sla            evaluated={sla.get('total', _MISSING)} "
            f"defined={sla.get('targets_defined', _MISSING)} "
            f"overall={sla.get('overall_compliance_pct', _MISSING)} live={sla.get('live', _MISSING)}"
        )
        # `total` on this response is the EVALUATED count, not the defined count - the one
        # field name most likely to be misread as "no SLAs exist". targets_defined > 0 with
        # total == 0 means they exist and cannot be measured. Print the reason the API
        # itself gives rather than leaving the operator to infer it from two integers.
        if sla.get("note"):
            print(f"  GET /sla note       {str(sla['note'])[:400]}")
        # Three-bucket check on the incidents: measured + unmeasured == total. Printed so a
        # demo can state the MTTD denominator out loud instead of implying all 6 incidents
        # contributed to it.
        rows = inc.get("incidents") or []
        with_ttd = [i for i in rows if i.get("ttd_minutes") is not None]
        print(
            f"  MTTD denominator    {len(with_ttd)} measured + "
            f"{len(rows) - len(with_ttd)} unmeasured == {len(rows)} total incident(s)"
        )
        # Read with .get(), not ['...']. This block runs AFTER every write has landed, so
        # a KeyError here aborts the script with a traceback on a run that actually
        # SUCCEEDED - the operator sees a failure and re-runs, or worse, tears down. That
        # is exactly what happened: this line read met['availability_pct'] long after the
        # field was renamed to fleet_health_pct (models/govern_operations.py:1267), so
        # every write-mode run ended in a KeyError traceback with all the data correctly
        # seeded. A read-back is a convenience; it must never be able to fail the seed.
        print(
            "  GET /metrics/summary "
            f"mttr={met.get('mttr_minutes', _MISSING)} "
            f"mttd={met.get('mttd_minutes', _MISSING)} "
            f"cfr={met.get('cfr_pct', _MISSING)} "
            f"fleet_health={met.get('fleet_health_pct', _MISSING)} "
            f"sla={met.get('sla_compliance_pct', _MISSING)} "
            f"incidents30d={met.get('incident_count_30d', _MISSING)} "
            f"changes30d={met.get('change_count_30d', _MISSING)}"
        )
        print()
        print("  expected after a full seed:")
        print("    mttr_minutes      a number - the resolvable incident carries a ttr.")
        print("    mttd_minutes      a number - incidents seeded WITH an onset carry a")
        print("                      ttd. oncall-gap is seeded without one on purpose, so")
        print("                      it is EXCLUDED from the mean rather than counted as 0.")
        print("    cfr_pct           a number > 0 - one change is driven to rolled_back")
        print("                      through the real transition route.")
        print("    fleet_health_pct  null. Forwards FleetStatusSummary.pct_healthy, which is")
        print("                      null while every discovered agent resolves to UNKNOWN.")
        print("                      Nothing this seeder writes can change that.")
        print("    sla_compliance    null unless a seeded target's agents have CloudWatch")
        print("                      datapoints in its window. Measured 2026-10-26: the")
        print("                      soc* runtimes publish NO series, so this stays null.")
        print("  See the module docstring for why each of these is what it is.")
    else:
        print(f"  would create {len(INCIDENTS) - len(skipped_inc)} incident(s), "
              f"{len(CHANGES) - len(skipped_chg)} change(s), "
              f"{len(SLAS) - len(skipped_sla)} SLA target(s).")
        print("  nothing was written. Re-run with --yes to write.")
    print()
    print("reverse with:  teardown_ai_ops_demo.py --yes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
