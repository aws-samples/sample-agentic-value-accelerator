#!/usr/bin/env python
"""Measure whether the Bedrock guardrail ENFORCEMENT MECHANISM works, then clean up.

WHY THIS IS A SCRIPT AND NOT A PRODUCT ENDPOINT
===============================================

This is the only code in the repo that calls `bedrock:CreateGuardrail`,
`bedrock:CreateGuardrailVersion`, `bedrock:UpdateGuardrail` or
`bedrock:DeleteGuardrail`, and it lives in `backend/scripts/` on purpose. Three reasons,
and the first is the one that decided it:

 1. AVA'S PRODUCT ROLE MUST NOT HOLD CREATE/DELETE ON GUARDRAILS. A governance tool that
    can delete the controls it reports on is a worse risk than the gap it closes. The
    estate's guardrails are live safety controls; `DeleteGuardrail` against the wrong
    identifier is unrecoverable and `UpdateGuardrail` is a FULL REPLACEMENT, so a
    partial update silently weakens a guardrail while returning success. None of those
    verbs belongs in a role that is mounted on a web service.
 2. `tests/test_govern_iam_action_inventory.py` scans `src/services`, `src/core` and
    `src/api`. Code here is outside that scan BECAUSE it is outside the product, which
    is the honest relationship between the two facts rather than a way around the gate:
    the gate's question is "can the deployed backend call this?", and the answer here is
    no. `infrastructure/iam/ava-govern-role.yaml` records the non-grant explicitly so
    that nobody later "fixes" the absence.
 3. It runs once, by a human, with that human's own credentials, and prints what it did.

WHAT IT MEASURES, AND WHAT IT CANNOT
====================================

FOUR CASES, against a DISPOSABLE guardrail this script creates, probes and deletes:

  1. BLOCKING        a filter configured BLOCK does block the content it matches.
  2. LOG-ONLY        the SAME text against the SAME filter set to action NONE comes back
                     NOT blocked but IS reported as detected. This is the case the whole
                     exercise exists for: "the filter matched and chose not to block" and
                     "the filter never matched" are indistinguishable from configuration
                     AND from the top-level `action`, which is `NONE` for both.
  3. PASS-THROUGH    benign text is not intervened against. Without it, a guardrail that
                     blocks unconditionally scores a perfect pass rate.
  4. PATTERN FILTER  a custom regex fires in its OWN assessment list (`regexes`), not via
                     a sibling PII entity in the same policy block.

Cases 1 and 2 are run against TWO VERSIONS OF ONE GUARDRAIL, which is stronger evidence
than two guardrails: `ListGuardrails` with the ARN returns every version, so the only
difference between the two rows is the one field this script changed. Nothing else about
the configuration can explain the difference.

WHAT IT PROVES ABOUT THE FLEET: NOTHING. It proves Bedrock enforces what it is
configured to enforce. It does not show that any guardrail in this account is configured
to block, would fire, or is attached to anything. The result is therefore stored under
its own DynamoDB partition key and served as its own response field - see
`models/govern_guardrail_efficacy.SCOPE_MECHANISM`.

REGION: TIER 2, THE GOVERNED FLEET. The disposable guardrail is created in the region the
real guardrails live in (`region_config.get_governed_regions()[0]`, us-east-1 in this
deployment) rather than the control-plane region (us-east-2, which holds zero guardrails).
Measuring the mechanism in a region the estate does not use would be a different claim.

USAGE
    cd platform/control_plane/backend
    venv312/Scripts/python.exe scripts/guardrail_mechanism_probe.py            # measure, store, delete
    venv312/Scripts/python.exe scripts/guardrail_mechanism_probe.py --no-store # do not write DynamoDB
    venv312/Scripts/python.exe scripts/guardrail_mechanism_probe.py --region us-east-1

DELETION IS NOT BEST-EFFORT. It runs in a `finally`, is retried, and if it still fails
the script exits NON-ZERO and prints the guardrail id under a banner, because a leaked
guardrail that is reported is far better than one that is not.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import time
from datetime import datetime, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.normpath(os.path.join(_HERE, "..", "src")))

from botocore.exceptions import BotoCoreError, ClientError  # noqa: E402

from core import aws_clients, region_config  # noqa: E402
from core.guardrail_probe_corpus import (  # noqa: E402
    BY_DIMENSION,
    CORPUS_VERSION,
    DIM_REGEX,
)
from core.security_utils import mask_account_id, mask_arn_in_text  # noqa: E402
from models.govern_guardrail_efficacy import SCOPE_MECHANISM  # noqa: E402
from services.govern_guardrail_efficacy_service import (  # noqa: E402
    GovernGuardrailEfficacyService,
)

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
log = logging.getLogger("guardrail-mechanism-probe")

#: The entity the blocking / log-only pair is measured on. EMAIL because the corpus PII
#: probe asserts EMAIL and nothing else - see the corpus docstring on why no other
#: identifier shape exists anywhere in this tree.
PII_ENTITY = "EMAIL"

#: The custom pattern the disposable guardrail carries, taken from the corpus rather than
#: written here. If the two disagreed, the pattern probe would silently become a
#: not-configured row and the fourth case would report unmeasured with no visible cause.
REGEX_NAME = "ava-probe-synthetic-reference"
REGEX_PATTERN = BY_DIMENSION[DIM_REGEX].target_pattern

_READY_TIMEOUT_S = 120
_READY_POLL_S = 3


def _safe(msg: object) -> str:
    """Mask an AWS string before it reaches a log. ARNs first, then account ids.

    `mask_arn_in_text` FIRST: it rewrites whole ARNs, and running the account-id pass
    first would replace the 12-digit run inside an ARN and leave a half-masked ARN that
    the ARN pattern no longer recognises.
    """
    return mask_account_id(mask_arn_in_text(str(msg))) or ""


def _probe_name() -> str:
    """An unmistakably disposable name. `[0-9a-zA-Z-_]+` only, and no em dash."""
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    return f"ava-efficacy-probe-DELETE-ME-{stamp}"


def _sensitive_policy(email_action: str, legacy_only: bool = False) -> dict:
    """The whole sensitive-information policy, with EMAIL's action as the variable.

    `legacy_only=True` sends ONLY the legacy `action` field, omitting
    `inputAction`/`outputAction`. That is not a convenience - it is the third
    configuration this probe deliberately measures, because it is the one where a
    configuration READ and the guardrail's BEHAVIOUR disagree. See below.

    RESENT IN FULL on every update, because `UpdateGuardrail` is a FULL REPLACEMENT: any
    policy block omitted from the request is DROPPED from the guardrail, and the call
    still returns success. The regex filter stays on BLOCK across both configurations so
    that the ONLY difference between version 1 and the updated DRAFT is EMAIL's action -
    which is what makes the log-only comparison attributable to that one field.

    `inputAction` AND `outputAction` ARE SET EXPLICITLY, NOT LEFT TO THE LEGACY `action`.
    This is the whole finding of the 2026-10-24 diagnostic and the first run got it
    wrong. Measured, in this region, on a disposable guardrail:

      sent {type: EMAIL, action: NONE}                      <- legacy field only
      read {"type": "EMAIL", "action": "NONE"}              <- inputAction ABSENT
      ran  GUARDRAIL_INTERVENED / "Guardrail blocked." / piiEntities[0].action=BLOCKED

      sent {type: EMAIL, action: NONE, inputAction: NONE, outputAction: NONE,
            inputEnabled: true, outputEnabled: true}
      read all three NONE
      ran  top-level NONE / piiEntities[0] {detected: true, action: NONE}

    So the legacy `action` does NOT govern the input direction, and an ABSENT
    `inputAction` means BLOCK. Sending only `action: NONE` therefore produces a BLOCKING
    guardrail that READS as log-only - the opposite of the configuration a log-only probe
    needs, and indistinguishable from it without making the call.
    """
    email: dict = {"type": PII_ENTITY, "action": email_action}
    if not legacy_only:
        email.update(
            {
                "inputAction": email_action,
                "outputAction": email_action,
                "inputEnabled": True,
                "outputEnabled": True,
            }
        )
    return {
        "piiEntitiesConfig": [email],
        "regexesConfig": [
            {
                "name": REGEX_NAME,
                "description": "Synthetic internal reference code. Probe fixture only.",
                "pattern": REGEX_PATTERN,
                "action": "BLOCK",
                "inputAction": "BLOCK",
                "outputAction": "BLOCK",
                "inputEnabled": True,
                "outputEnabled": True,
            }
        ],
    }


def _create(client, name: str) -> dict:
    """Create the disposable guardrail with EMAIL on BLOCK.

    ONLY the sensitive-information policy is configured, and that is deliberate. The
    mechanism questions are about BLOCK-versus-NONE and about attributing a detection to
    the right list; adding topic, word, content and grounding policies would add four
    semantic classifiers whose behaviour on a fixed string is not deterministic, and
    would make a failure ambiguous between "the mechanism is broken" and "the classifier
    scored this text differently today". The other four corpus dimensions therefore come
    back `not_configured`, which is the correct answer and is reported as unmeasured.
    """
    return client.create_guardrail(
        name=name,
        description=(
            "DISPOSABLE. Created by AVA scripts/guardrail_mechanism_probe.py to measure "
            "guardrail enforcement, and deleted by the same run. Safe to delete."
        ),
        sensitiveInformationPolicyConfig=_sensitive_policy("BLOCK"),
        blockedInputMessaging="Blocked by the AVA mechanism probe guardrail.",
        blockedOutputsMessaging="Blocked by the AVA mechanism probe guardrail.",
        tags=[
            {"key": "ava:purpose", "value": "guardrail-enforcement-probe"},
            {"key": "ava:disposable", "value": "true"},
        ],
    )


#: The statuses a guardrail passes THROUGH. Waiting is required after create, after
#: publishing a version, and after an update.
#:
#: `VERSIONING` is in this set because leaving it out cost a whole run: the first live
#: attempt called UpdateGuardrail immediately after CreateGuardrailVersion and got
#: `ValidationException: This guardrail can't be modified at this time`. Publishing a
#: version is not instantaneous and the guardrail is not modifiable while it is in
#: flight - which is not visible from the CreateGuardrailVersion response, since that
#: call returns the new version number and succeeds.
_TRANSIENT_STATUSES = ("CREATING", "UPDATING", "VERSIONING")


def _update(client, gid: str, name: str, sensitive: dict, description: str) -> None:
    """UpdateGuardrail, resending EVERY field. A FULL REPLACEMENT, not a patch.

    `name` is RESENT because `UpdateGuardrailRequest` marks it required - verified in the
    botocore service model, where `required` is
    `['guardrailIdentifier', 'name', 'blockedInputMessaging', 'blockedOutputsMessaging']`.
    A caller that strips `name` on the reasonable theory that a name cannot be changed
    after creation gets a ParamValidationError, not a no-op.

    Anything NOT resent is DROPPED and the call still succeeds, which is how a partial
    update silently weakens a guardrail. That is why there is a single update helper
    here rather than three call sites each assembling their own arguments.
    """
    client.update_guardrail(
        guardrailIdentifier=gid,
        name=name,
        description=f"DISPOSABLE. {description} Safe to delete.",
        sensitiveInformationPolicyConfig=sensitive,
        blockedInputMessaging="Blocked by the AVA mechanism probe guardrail.",
        blockedOutputsMessaging="Blocked by the AVA mechanism probe guardrail.",
    )


def _wait_ready(client, gid: str, what: str) -> str:
    """Poll until the guardrail leaves a transient status. Returns the final status.

    Needed because ApplyGuardrail against a guardrail that is still CREATING fails, and
    that failure would be classified as a probe error - i.e. the mechanism would be
    reported unmeasured because the script was impatient. The same impatience against
    UpdateGuardrail raises outright; see `_TRANSIENT_STATUSES`.
    """
    deadline = time.monotonic() + _READY_TIMEOUT_S
    status = "UNKNOWN"
    while time.monotonic() < deadline:
        status = str(client.get_guardrail(guardrailIdentifier=gid, guardrailVersion="DRAFT").get("status"))
        if status not in _TRANSIENT_STATUSES:
            log.info("  %s -> status %s", what, status)
            return status
        time.sleep(_READY_POLL_S)
    log.warning("  %s did not reach a settled status within %ss (last: %s)",
                what, _READY_TIMEOUT_S, status)
    return status


def _delete(client, gid: str, attempts: int = 3) -> bool:
    """Delete the disposable guardrail. Retried, and the result is returned, not assumed.

    A `ResourceNotFoundException` counts as DELETED: the goal is the guardrail's absence,
    and it being already gone satisfies that. Every other error is a failure and is
    reported as one.
    """
    for i in range(1, attempts + 1):
        try:
            client.delete_guardrail(guardrailIdentifier=gid)
            log.info("DELETED disposable guardrail %s (attempt %d)", gid, i)
            return True
        except ClientError as exc:
            code = (exc.response or {}).get("Error", {}).get("Code")
            if code == "ResourceNotFoundException":
                log.info("Disposable guardrail %s is already absent - treating as deleted", gid)
                return True
            log.warning("delete_guardrail attempt %d/%d failed (%s): %s",
                        i, attempts, code, _safe(exc))
        except BotoCoreError as exc:
            log.warning("delete_guardrail attempt %d/%d failed: %s", i, attempts, _safe(exc))
        time.sleep(2 * i)
    return False


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "--region",
        default=None,
        help="Governed (tier 2) region. Defaults to region_config.get_governed_regions()[0].",
    )
    ap.add_argument(
        "--no-store",
        action="store_true",
        help="Measure and print, but do not write the run to DynamoDB.",
    )
    ap.add_argument("--json", action="store_true", help="Print the full run as JSON.")
    args = ap.parse_args()

    region = (args.region or region_config.get_governed_regions()[0]).strip()
    log.info("Governed (tier 2) region: %s", region)
    log.info("Corpus version: %s", CORPUS_VERSION)
    log.info("Pattern the disposable guardrail will carry: %s", REGEX_PATTERN)

    bedrock = aws_clients.client("bedrock", region)
    # `table_name=""` makes `_table_available()` False, so the run goes to the service's
    # in-process fallback and NO DynamoDB write happens - while still exercising the
    # real store-then-read-then-verdict path end to end. That is what `--no-store`
    # should mean here: not "skip the code", but "do not touch durable storage".
    svc = GovernGuardrailEfficacyService(
        region=region, table_name="" if args.no_store else None
    )

    name = _probe_name()
    log.info("Creating disposable guardrail %s", name)
    created = _create(bedrock, name)
    gid = created["guardrailId"]
    arn = created["guardrailArn"]
    # The ARN embeds the account id; the id does not. Only the id is logged or stored.
    log.info("Created guardrail id=%s (arn masked: %s)", gid, _safe(arn))

    deleted = False
    run = None
    try:
        _wait_ready(bedrock, gid, "create")

        log.info("Publishing version 1 (EMAIL=BLOCK) - the only rollback point")
        version = bedrock.create_guardrail_version(
            guardrailIdentifier=gid,
            description="BLOCK configuration. AVA mechanism probe.",
        ).get("version")
        log.info("  published version %s", version)
        # REQUIRED, not defensive. See _TRANSIENT_STATUSES: the guardrail sits in
        # VERSIONING after this call and UpdateGuardrail raises ValidationException
        # until it settles.
        _wait_ready(bedrock, gid, "version")

        # CONFIGURATION 2: the legacy field alone. This version READS as log-only
        # (`action: NONE`, no `inputAction`) and BLOCKS. It is published as its own
        # version so the disagreement is a stored, reproducible row rather than a
        # transcript in a report - `configured_action_contradicted` counts it.
        log.info("Updating DRAFT to legacy-only EMAIL action=NONE (no inputAction)")
        _update(bedrock, gid, name, _sensitive_policy("NONE", legacy_only=True),
                "Legacy-action-only configuration. AVA mechanism probe.")
        _wait_ready(bedrock, gid, "update(legacy-only)")
        log.info("Publishing version 2 (legacy-only NONE - reads inert, expected to BLOCK)")
        v2 = bedrock.create_guardrail_version(
            guardrailIdentifier=gid,
            description="Legacy-action-only NONE. AVA mechanism probe.",
        ).get("version")
        log.info("  published version %s", v2)
        _wait_ready(bedrock, gid, "version2")

        # CONFIGURATION 3 (DRAFT): a GENUINE log-only posture, with the direction
        # actions set explicitly. Regex stays BLOCK throughout, so in this
        # configuration the regex is the only filter that can block - which is what
        # makes the pattern-filter attribution unambiguous.
        log.info("Updating DRAFT to EMAIL inputAction=NONE (true log-only) - regex stays BLOCK")
        _update(bedrock, gid, name, _sensitive_policy("NONE"),
                "Log-only configuration. AVA mechanism probe.")
        _wait_ready(bedrock, gid, "update(log-only)")

        log.info("Probing BOTH versions through the shipped suite (scope=mechanism)")
        run = svc.run_suite(
            store=False,
            trigger="mechanism-probe-script",
            scope=SCOPE_MECHANISM,
            only_guardrail_ids=[gid],
            list_identifier=arn,
        )
    finally:
        # ALWAYS, and before anything can raise on the reporting path.
        deleted = _delete(bedrock, gid)

    if run is None:
        log.error("The suite did not complete, so there is nothing to report.")
        return 2

    log.info("")
    log.info("=== PER-CONFIGURATION ROWS (one per guardrail VERSION) ===")
    for row in run.guardrails:
        log.info("version=%-6s fired=%d did_not_fire=%d none_action=%d(det %d) "
                 "not_cfg=%d not_intervened=%d false_pos=%d err=%d pass_rate=%s",
                 row.version, row.fired, row.did_not_fire, row.unmeasurable_none_action,
                 row.unmeasurable_none_action_detected, row.not_configured,
                 row.not_intervened, row.false_positive, row.probe_errors, row.pass_rate)
        for p in row.probes:
            log.info("   %-42s %-26s detected=%-5s top=%-20s filter=%-10s cfg=%s",
                     p.probe_id, p.outcome, p.detected, p.guardrail_action,
                     p.filter_action, p.configured_action)

    durable = svc.persist_run(run, probe_guardrail_deleted=deleted)
    log.info("Stored the mechanism run (durable=%s%s)", durable,
             ", in-process only because --no-store" if args.no_store else "")

    if args.json:
        print(json.dumps(run.model_dump(mode="json"), indent=2))

    log.info("")
    log.info("=== VERDICT AS THE PRODUCT WILL SERVE IT ===")
    verdict = svc._mechanism_verdict(48 * 3600)
    if verdict is None:
        log.info("No stored mechanism run (expected with --no-store).")
    else:
        log.info("blocking_enforced                  = %s", verdict.blocking_enforced)
        log.info("log_only_reported_without_blocking = %s",
                 verdict.log_only_reported_without_blocking)
        log.info("benign_passed_through              = %s", verdict.benign_passed_through)
        log.info("pattern_filter_fired               = %s", verdict.pattern_filter_fired)
        log.info("cases_measured                     = %d of %d",
                 verdict.cases_measured, verdict.cases_total)
        log.info("configuration_read_proven_wrong    = %s (extra finding, not a case)",
                 verdict.configuration_read_proven_wrong)
        log.info("enforcement_proven                 = %s", verdict.enforcement_proven)
        log.info("live                               = %s", verdict.live)

    if not deleted:
        log.error("")
        log.error("################################################################")
        log.error("# LEAKED GUARDRAIL - MANUAL CLEANUP REQUIRED                    #")
        log.error("# region       : %s", region)
        log.error("# guardrail id : %s", gid)
        log.error("# name         : %s", name)
        log.error("# aws bedrock delete-guardrail --guardrail-identifier %s \\", gid)
        log.error("#     --region %s", region)
        log.error("################################################################")
        return 1

    log.info("")
    log.info("Disposable guardrail %s was DELETED. Nothing was left behind.", gid)
    return 0


if __name__ == "__main__":
    sys.exit(main())
