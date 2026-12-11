"""The HKMA ART verdicts, derived once for both auto-detect paths.

SEVEN CONTROLS LIVE HERE NOW, NOT THREE. The module started with the three that were
re-pointed off existence proxies (A-3, R-4.4, R-5.1). Four more arrived on 2026-10-28, and
the reasons differ in a way worth keeping straight:

  R-4.2  LIFTED, not added. Its ladder was written inline in the scanner, so it was the one
         HKMA control with no shared derivation - and the evaluate path answered it from
         `total_alarms > 0`, returning a measured PASS at 0.85 beside the stored FAIL. The
         defect this module exists to prevent, on the one control it had not reached.
  R-4.1  NEW measurement of an already-live surface. The control was `not-started` while
         `/govern/posture/resilience-assurance` published 5 of 5 limbs; nothing joined them.
  R-4.3  WIRING of an already-measured, already-joined signal. The kill switch is the
         most strongly evidenced capability in the product and the control was green on a
         DEMO SEED. `core/rai_control_verdicts.py` already consumes the same signal for
         RAI-CTRL-4 with a never-pass ladder and a 0.5 cap; this copies that shape.
  A-2    WIRING of `/govern/iam/identity-center/accountability`, which was publishing
         counts and grading nothing. Converts a seeded `in-progress` into a measured ZERO.
  R-5.2  A THREE-SURFACE join, because one endpoint is not enough and the obvious single
         read is actively misleading - see that section's note on continuity being counted
         twice and concentration never.

Ten of the twenty HKMA controls are now probed, and NONE of the twenty can ever be a PASS.
Both numbers have to be said together or the first one misleads: ten real probes, every one
capped below pass, is a better artefact than twenty rows of which eight are seeded.


WHY THIS IS SHARED RATHER THAN A METHOD ON ONE SERVICE
------------------------------------------------------
Same reason `core/guardrail_coverage.py` exists, and the same two callers. AVA has TWO
independent control auto-detect paths that can disagree about the same control on the
same screen:

  * `govern_controls_service.evaluate_controls` - the read path behind
    `POST /govern/controls/evaluate`. The frontend checklist reads `autoDetectSource`
    out of `mockData.ts`, POSTs it, and renders the verdict. Nothing persists.
  * `govern_compliance_service.run_auto_detection` - which PERSISTS its verdict as an
    attestation, feeds the reported posture, and is read back later as evidence of
    record.

Three HKMA ART controls were re-pointed in the second path off existence proxies that
returned a fabricated PASS:

    control       old source (existence)   new measurement      verdict on this estate
    HKMA-A-3      bedrock-agent:ListAgents  fleet use-case tags  fail
    HKMA-R-4.4    cloudtrail:DescribeTrails audit posture        in-progress
    HKMA-R-5.1    glue:GetDatabases         Macie                fail

The first path still nominated the OLD source for all three, so the checklist tab would
have run the existence probe and rendered a green verdict beside the stored FAIL. The fix
is for both paths to run the SAME measurement - and the way that goes wrong is two
independently-written derivations of one verdict, each edited once, quietly drifting. So
the derivation lives here and is imported by both.

WHAT IS SHARED AND WHAT IS NOT
------------------------------
Shared: the shape of each measurement (`InventoryCensus`, `AuditRecordsPosture`,
`MacieDataExposure`), the derivation that reads it off the upstream response, the verdict
LADDER over it (kind + outcome + confidence), and the sentences that state what the
measurement structurally cannot see (`INVENTORY_RESTRICTION_NOTE`, `AUDIT_LIFECYCLE_NOTE`,
`MACIE_SCOPE_NOTE`) plus the phrases that restate a measured number
(`inventory_dangling_phrase`, `audit_roll_up_phrase`, `macie_types_phrase`,
`macie_own_sink_phrase`). Those are facts about the control text and about the numbers, so
two surfaces publishing two different versions of them would be two different claims about
one account.

Not shared: the AWS/aggregator call itself and its failure handling, which stay with each
caller because that is where the call happens; the per-kind evidence wording, which each
caller chooses from `verdict.kind`; and the mapping from `outcome` onto each path's own
status enum (`EvaluationStatus` for the read path, `ControlStatus` for the attestation).
A caller may pick wording from a kind. A caller must NOT add an arm.

NO ARM HERE CAN RETURN A PASS, and that is a conclusion rather than a policy. Each of the
three controls is conjunctive and at least one limb of each is a process, documentation or
contractual fact that no AWS read returns - A.3's restriction limb, R.4.4's lifecycle
documentation, R.5.1's contractual bar on provider re-use. `_never_pass` enforces it at
the bottom of each ladder so a future edit that routes a PASS into one is logged at error
and downgraded rather than published.

AN UNMEASURED INPUT IS EXCLUDED, NEVER DEFAULTED. Every `derive_*` returns
`(None, reason)` when the upstream read did not answer, never a zeroed record: "0 agents
outside the inventory", "0 findings" and "nobody looked" are different facts and the first
two are the ones that could support a passing claim. `None` then lands on the ladder's
not-measured arm at confidence 0.3, which is non-passing by construction.

Duck-typed on the upstream responses rather than importing their models, so this module
stays free of a dependency on `models/*` or `services/*` and is importable from anywhere -
the same constraint `guardrail_coverage` documents, and the reason the construction of
`GovernAuditPostureService` stays with the callers (see the cache-key note on
`derive_audit_records`).
"""
from __future__ import annotations

import logging
from typing import NamedTuple, Optional, Tuple

# The three outcome tokens, re-exported from the guardrail ladder rather than re-declared.
# Deliberately the SAME three strings: both callers already own an outcome -> status map
# keyed on them (`_EVALUATION_STATUS_BY_OUTCOME`, `_ATTESTATION_STATUS_BY_OUTCOME`), so
# every ladder in this codebase lands in the same vocabulary and neither caller needs a
# second map. A test pins the identity so a future edit cannot fork the tokens.
from core.ai_alarm_scope import is_agentcore_alarm, is_ai_alarm
from core.guardrail_coverage import (
    COVERAGE_OUTCOME_FAIL,
    COVERAGE_OUTCOME_PARTIAL,
    COVERAGE_OUTCOME_PASS,
)
from core.security_utils import mask_account_id, mask_arn_in_text

logger = logging.getLogger(__name__)

OUTCOME_PASS = COVERAGE_OUTCOME_PASS
OUTCOME_FAIL = COVERAGE_OUTCOME_FAIL
OUTCOME_PARTIAL = COVERAGE_OUTCOME_PARTIAL


def _safe(text) -> str:
    """Masked form of anything that becomes a `reason` and therefore an API response.

    Every reason produced here is surfaced by `POST /govern/controls/evaluate` (in
    `evidence` and in `SourceStatus.error`) and logged by the auto-detect path. An
    AccessDenied from boto3 quotes the CALLER'S OWN ROLE ARN and its account id twice -
    once inside the ARN and once bare - which is why both helpers are needed and why
    `mask_arn_in_text` alone would leave the second one. Order matters: whole ARNs first,
    then any bare 12-digit id left behind.
    """
    return mask_account_id(mask_arn_in_text("" if text is None else str(text))) or ""


class ControlVerdict(NamedTuple):
    """What one measurement supports for one control, and how much of it to believe.

    `kind` is the arm the ladder took; a caller uses it only to choose wording.
    `outcome` is one of the three shared tokens. `confidence` is confidence in the CONTROL
    claim, which for a conjunctive control is necessarily smaller than confidence in the
    measurement that backs one of its limbs.
    """

    kind: str
    outcome: str
    confidence: float

    @property
    def passing(self) -> bool:
        return self.outcome == OUTCOME_PASS


def _never_pass(verdict: ControlVerdict, control_id: str, facts: str) -> ControlVerdict:
    """Belt and braces: downgrade a PASS that no arm below can legitimately produce.

    Unreachable through every ladder in this module, and it has to stay that way - each of
    the three controls has a limb no AWS read can reach. Enforced rather than intended,
    the same shape as the guard `coverage_verdict` keeps on its fall-through, so a future
    edit that adds a passing arm shows up as an error log and a partial verdict instead of
    an unearned attestation of record.
    """
    if verdict.outcome != OUTCOME_PASS:
        return verdict
    logger.error(
        "Refusing to return a PASS for %s: the control is conjunctive and at least one "
        "limb is not measurable from AWS (%s); reporting it as partial instead",
        control_id, facts,
    )
    return verdict._replace(outcome=OUTCOME_PARTIAL)


# ═════════════════ HKMA-A-3 — inventory of approved A.I. use cases ═════════════════
#
# Re-pointed off `bedrock-agent:ListAgents`, whose entire evidence was "7 agents are in the
# registry" - an existence claim about Bedrock's own control plane that says nothing about
# an INVENTORY in the sense A.3 means. The fleet's use-case tag census measures exactly the
# binding between a deployed agent and a registered use case, across BOTH platforms
# (classic Bedrock agents and AgentCore runtimes), which ListAgents cannot see half of.

#: The restriction limb, stated identically wherever this control's verdict is published.
#: A.3 has TWO limbs: "up-to-date inventory of A.I. use cases approved for deployment" and
#: "with use of solutions not in the inventory restricted". Nothing in AVA restricts
#: anything, so a COMPLETE inventory would still not pass this control and an incomplete
#: one fails it on the limb that IS measured. Either way the unmeasured limb is named
#: rather than omitted.
INVENTORY_RESTRICTION_NOTE = (
    " THE RESTRICTION LIMB IS NOT EVIDENCED. This control requires that use "
    "of A.I. solutions NOT in the inventory be restricted, and this probe "
    "measures only the inventory binding - it observes no admission control, "
    "deployment gate or preventive policy that would stop an untagged agent "
    "from running. A discovered gap and a prevented one are different "
    "claims. This control can therefore never be passed from here."
)

VERDICT_INVENTORY_NOT_MEASURED = "inventory-not-measured"
VERDICT_INVENTORY_EMPTY_FLEET = "inventory-over-empty-fleet"
VERDICT_INVENTORY_AGENTS_OUTSIDE = "agents-outside-inventory"
VERDICT_INVENTORY_BOUND_RESTRICTION_OPEN = "fleet-bound-restriction-unevidenced"
#: Every agent that could be measured is bound, but some could not be measured at all.
#: Distinct from BOUND_RESTRICTION_OPEN (a fully measured, fully bound fleet) because an
#: unread agent must never be counted as a compliant one.
VERDICT_INVENTORY_PARTIAL_COVERAGE = "inventory-partially-covered"


class InventoryCensus(NamedTuple):
    """The use-case inventory census over the governed fleet.

    FOUR STATES, NEVER TWO, which is why this carries the fleet's own counters rather
    than a tagged/untagged split. `in_inventory` is an agent whose use-case tag RESOLVED
    to a registered use case; `not_in_inventory` is an agent whose tags were READ and
    carry no tag at all; `dangling` is an agent tagged with a use-case id that resolves
    to nothing; `unreadable` is an agent whose tags could not be read at all. Folding any
    of them into another would be a fabrication in one direction or the other.

    `unreadable` IS THE ONE THIS CONTROL WAS GETTING WRONG, and it was getting it wrong
    in the alarming direction. The fleet summary had no such bucket: a denied or errored
    per-agent `ListTagsForResource` left `use_case_id` at None, which counted as
    `not_in_inventory`, which feeds `outside`, which returns
    `OUTCOME_FAIL` at confidence 0.8 below. A confident failing verdict on HKMA-A-3,
    derived from a permission error. A fall-through may not land on a reassuring verdict,
    and it may not land on an alarming one either.
    """

    total: int
    in_inventory: int
    not_in_inventory: int
    dangling: int
    unreadable: int = 0

    @property
    def measured(self) -> int:
        """Agents whose attribution was established, either way. The honest denominator.

        `total` is NOT the denominator for any "N agents are outside the inventory"
        sentence, because it includes the agents nothing could look at.
        """
        return self.in_inventory + self.not_in_inventory + self.dangling

    @property
    def complete(self) -> bool:
        """True only when EVERY agent's attribution was established."""
        return self.unreadable == 0

    @property
    def outside(self) -> int:
        """Agents this census can show are not bound to a registered use case.

        `not_in_inventory + dangling`, because a tag that resolves to nothing binds an
        agent to no use case just as surely as no tag at all. Kept as a derived property
        so the two are still reported separately in the evidence.

        Deliberately EXCLUDES `unreadable`. An agent whose tags were refused may or may
        not be bound; this census cannot show either, so it shows neither. Non-zero
        `unreadable` makes this a FLOOR, which `complete` is how a caller detects.
        """
        return self.not_in_inventory + self.dangling


def derive_inventory_census(resp) -> Tuple[Optional[InventoryCensus], Optional[str]]:
    """Read the census off a `FleetSummaryResponse`.

    Returns `(census, None)` when the fleet answered live, `(None, reason)` when it did
    not. A reason rather than a zeroed census for the reason stated at the top of this
    module: `live=False` is the subtle half, because the counters are present on a degraded
    response and would arithmetic perfectly into "0 agents outside the inventory", which is
    the one answer that could support a passing claim.
    """
    if not resp.live:
        return None, _safe(resp.note or "fleet read returned no live data")

    summary = resp.summary
    return InventoryCensus(
        total=summary.total,
        in_inventory=summary.in_inventory,
        not_in_inventory=summary.not_in_inventory,
        dangling=summary.dangling_use_case_refs,
        # Read through getattr so a FleetSummary built by an older caller (or a test
        # double) degrades to "nothing unreadable" rather than raising. 0 is the correct
        # default HERE and only here: the field is a plain int that the fleet service
        # always populates, and the four buckets it partitions are asserted to sum to
        # `total` at the point they are counted.
        unreadable=getattr(summary, "inventory_unreadable", 0) or 0,
    ), None


def inventory_verdict(census: Optional[InventoryCensus]) -> ControlVerdict:
    """Map the census, or its absence, onto a verdict and a confidence.

    Confidence drops where the CLAIM gets weaker, not where it gets unwelcome: 0.3 when
    the census went unmeasured, 0.5 for a fleet entirely inside the inventory (the
    restriction limb is still open, so this is the ceiling), 0.6 for an empty fleet (the
    read answered, but an inventory mechanism covering an empty estate is not evidence
    that it covers a populated one), 0.8 for a directly measured shortfall.

    THE FAIL ARM NOW REQUIRES A MEASURED SHORTFALL. `census.outside` excludes the
    unreadable agents, so a fleet whose tag reads were all refused reaches the ladder
    with `outside == 0` and `measured == 0` - and that is NOT the clean-fleet arm either.
    It is the not-measured arm, because nothing was measured. Before this, those agents
    arrived inside `not_in_inventory` and produced OUTCOME_FAIL at 0.8: a confident
    failing verdict manufactured from a permission error.

    A partially measured fleet with a real shortfall still FAILS, and should: agents
    genuinely outside the inventory were observed, and the unreadable remainder cannot
    make that observation go away. The confidence is unchanged at 0.8 because the
    shortfall itself is directly measured; `evidence` carries the coverage so the figure
    reads as a floor.
    """
    if census is None:
        return ControlVerdict(VERDICT_INVENTORY_NOT_MEASURED, OUTCOME_PARTIAL, 0.3)
    if census.total == 0:
        return ControlVerdict(VERDICT_INVENTORY_EMPTY_FLEET, OUTCOME_PARTIAL, 0.6)
    if census.measured == 0:
        # A populated fleet, and not one agent's attribution could be established. The
        # census arithmetic would otherwise read as "0 agents outside the inventory",
        # which is the one answer that could support a passing claim.
        return ControlVerdict(VERDICT_INVENTORY_NOT_MEASURED, OUTCOME_PARTIAL, 0.3)
    if census.outside:
        return ControlVerdict(VERDICT_INVENTORY_AGENTS_OUTSIDE, OUTCOME_FAIL, 0.8)
    if not census.complete:
        # Every agent that WAS measured is inside the inventory, but some were not
        # measured at all. That is not the clean-fleet claim, so it must not reach the
        # arm below - which is the ceiling verdict for a fully measured, fully bound
        # fleet. Unknown agents cannot be counted as compliant ones.
        return ControlVerdict(VERDICT_INVENTORY_PARTIAL_COVERAGE, OUTCOME_PARTIAL, 0.4)
    return _never_pass(
        ControlVerdict(VERDICT_INVENTORY_BOUND_RESTRICTION_OPEN, OUTCOME_PARTIAL, 0.5),
        "HKMA-A-3",
        f"total={census.total}, outside={census.not_in_inventory}, "
        f"dangling={census.dangling}",
    )


def inventory_coverage_phrase(census: InventoryCensus) -> str:
    """The unreadable state, stated whenever it is non-zero and omitted when it is not.

    Shared for the same reason as `inventory_dangling_phrase`: two surfaces publishing
    two different versions of this caveat would be two different claims about one
    account. Empty string when `unreadable == 0`, which is a MEASURED zero and needs no
    hedge - every agent's attribution was established.

    Every sentence has to hold on its own, because a summary line or a truncated tooltip
    may show only the first.
    """
    if not census.unreadable:
        return ""
    return (
        f" Coverage: {census.measured} of {census.total} agents had their use-case tag "
        f"actually READ. The other {census.unreadable} could not be read at all "
        f"(permission denied, API error, or no resource ARN to read tags on), so their "
        f"attribution is UNKNOWN rather than absent, they are excluded from the counts "
        f"above, and those counts are FLOORS. An unreadable tag is not an untagged "
        f"agent, and it is not a compliant one either."
    )


def inventory_dangling_phrase(census: InventoryCensus) -> str:
    """The third state, stated whenever it is non-zero and omitted when it is not.

    Shared so neither path can describe a dangling reference as an untagged agent. Empty
    string when `dangling == 0`: "a further 0 agents" is noise, not a measurement.
    """
    if not census.dangling:
        return ""
    return (
        f" A further {census.dangling} agent(s) carry a use-case tag that resolves to "
        f"no registered use case, so they are neither inventoried nor untagged."
    )


# ═════════════════ HKMA-R-4.4 — auditable records across the lifecycle ═════════════════
#
# Re-pointed off the CloudTrail existence probe, which passed this control on "a trail is
# active". A trail being active is a fact about API logging; R.4.4 is about whether the
# RECORDS support auditing and outcome tracing, which is a question about what is captured
# and whether it can be altered afterwards. AVA already measures that properly in
# govern_audit_posture_service: 21 non-repudiation controls, each by a real configuration
# read, each publishing the exact API call behind it.

#: The lifecycle half, stated identically wherever this control's verdict is published.
AUDIT_LIFECYCLE_NOTE = (
    " THE LIFECYCLE HALF IS NOT EVIDENCED. R.4.4 also requires records of "
    "the risk assessment and selection process, testing, approvals, "
    "deployment and material changes, which is documentation rather than "
    "configuration and is returned by no AWS read. This control can "
    "therefore never be passed from here."
)

#: The immutability controls in the non-repudiation posture, named individually because
#: "records exist" and "records cannot be silently rewritten" are different claims and
#: only the second makes a record auditable in the sense a regulator means. Ordered, and
#: read in id order everywhere, so the two paths cannot list them differently.
AUDIT_IMMUTABILITY_CONTROLS = {
    "NR-04": "S3 versioning on the invocation-log bucket",
    "NR-05": "a bucket policy denying delete and overwrite",
    "NR-06": "S3 Object Lock",
}

#: The control whose status decides whether any outcome-tracing record exists at all.
AUDIT_LOGGING_CONTROL = "NR-01"

#: Confidence ceiling for R.4.4 whenever the control-action feed UNDER-REPORTS.
#:
#: The feed's buckets are allowed not to close over its total (see `ControlActionFeed`), and
#: 6 of 82 rows did exactly that - silently, with `note: null` - until that model grew an
#: `unclassified` count. Wiring a compliance verdict to a count that drops records, one of
#: whose buckets is `failed`, is the defect class this product keeps correcting, so the
#: shortfall is allowed to LOWER confidence and is never allowed to be invisible.
AUDIT_UNDERCOUNT_CONFIDENCE_CAP = 0.4

VERDICT_AUDIT_NOT_MEASURED = "audit-posture-not-measured"
VERDICT_AUDIT_LOGGING_UNDETERMINED = "invocation-logging-undetermined"
VERDICT_AUDIT_LOGGING_ABSENT = "invocation-logging-absent"
VERDICT_AUDIT_RECORDS_MUTABLE = "records-exist-but-mutable"
VERDICT_AUDIT_RECORDS_TAMPER_EVIDENT = "records-tamper-evident"


class ControlAuditTrail(NamedTuple):
    """The durable control-action store, as R.4.4's second limb reads it.

    A SEPARATE LIMB FROM THE NON-REPUDIATION POSTURE, measuring a different object. The
    posture answers "can an invocation's outcome be traced, and can the record be
    rewritten". This answers "is there an attributable record of the governance ACTIONS
    taken on the estate" - who contained which agent, when, and whether it worked. R.4.4
    asks for records across the full adoption lifecycle and both are part of that; neither
    is the whole of it.

    `unclassified` IS READ AND IS LOAD-BEARING. It is the number of records the feed's own
    buckets dropped, so whenever it is non-zero `applied` and `failed` are FLOORS rather
    than counts, and `failed` is the dangerous one - a failed containment inside that
    window reads as zero failures.

    `unverified_actor` is the governance finding rather than a defect in the log: it counts
    actions whose actor is not evidence. Under a dev-auth bypass that is every one of them.
    """

    total: int
    applied: int
    failed: int
    refused: int
    unclassified: int
    unverified_actor: int

    @property
    def under_reports(self) -> bool:
        """True when the buckets did not close, so the counts above are floors."""
        return self.unclassified > 0


class AuditRecordsPosture(NamedTuple):
    """The R.4.4 inputs, read off the non-repudiation posture plus the control-audit store.

    `logging_status` is `None` when the posture published no NR-01 row at all, which is a
    different fact from the string "cannot_determine" and is NOT normalised into it here -
    the ladder treats them the same, the derivation does not pretend they are the same
    observation.

    `met` / `absent` carry only the immutability controls the posture actively reported as
    met and as not_met. A control reported `cannot_determine` appears in NEITHER list, for
    the rule this whole module turns on: an unmeasured control is not a failed control, and
    counting it as absent would invent a finding.

    `control_audit` is None when the durable control-action store did not answer, and that
    is NOT the same as a store holding zero actions. The second is a measured zero with its
    own sentence; the first drops the limb. Treating an unreadable feed as "no governance
    action was ever recorded" would be the most reassuring wrong answer available on an
    auditability control.
    """

    logging_status: Optional[str]
    met_immutability: Tuple[str, ...]
    absent_immutability: Tuple[str, ...]
    met: int
    partial: int
    not_met: int
    cannot_determine: int
    control_audit: Optional[ControlAuditTrail] = None

    @property
    def assessed(self) -> int:
        """The SUM OF THE BUCKETS, not a control count.

        The two are the same number in production and the roll-up sentence has to be
        internally consistent even when they are not - "across the 4 controls: 8 met" is a
        worse statement than either number alone.
        """
        return self.met + self.partial + self.not_met + self.cannot_determine

    @property
    def absent_phrase(self) -> str:
        """The absent immutability controls, named in words rather than by id."""
        return "; ".join(AUDIT_IMMUTABILITY_CONTROLS[k] for k in self.absent_immutability)


def derive_control_audit_trail(feed) -> Optional[ControlAuditTrail]:
    """Read R.4.4's governance-action limb off a `ControlActionFeed`, or drop it.

    Returns None when the feed is absent or `live=False`, which is the limb being DROPPED
    rather than measured as empty. `live` on that model is explicitly a statement about the
    DynamoDB read and not about the row count, so a measured zero is `live=True, total=0`
    and does reach a record here - correctly, because "no governance action has ever been
    recorded" is a real finding and a different one from "the log did not answer".
    """
    if feed is None or not getattr(feed, "live", False):
        return None
    return ControlAuditTrail(
        total=int(getattr(feed, "total", 0) or 0),
        applied=int(getattr(feed, "applied", 0) or 0),
        failed=int(getattr(feed, "failed", 0) or 0),
        refused=int(getattr(feed, "refused", 0) or 0),
        # Read through getattr with a 0 default so a feed built by an older caller degrades
        # to "no shortfall disclosed" rather than raising. That default is SAFE only because
        # the field is computed in `ControlActionFeed.build` from the same single list the
        # other counts come from, so it cannot be stale relative to them.
        unclassified=int(getattr(feed, "unclassified", 0) or 0),
        unverified_actor=int(getattr(feed, "unverified_actor", 0) or 0),
    )


def derive_audit_records(
    resp, feed=None
) -> Tuple[Optional[AuditRecordsPosture], Optional[str]]:
    """Read the R.4.4 inputs off a `NonRepudiationPostureResponse`.

    `feed` is the OPTIONAL second limb - the durable control-action store. It is
    independent: an unreadable feed reduces what the evidence can say and never changes
    whether this function answers at all, because the non-repudiation posture is what
    decides that.

    Returns `(posture, None)` when the measurement answered, `(None, reason)` when it did
    not. `live=False` from that service means NOTHING was measured, so every control on it
    is `cannot_determine`; treating that as "no immutability control is in place" would
    attest an absence nobody observed.

    THE CACHE-KEY HAZARD, because it has bitten once. `GovernAuditPostureService` keys its
    measurement cache on `govern_region`, `control_region` AND the full
    `audit_table_names` list, and the table set also decides whether NR-12/13/14 are
    measured at all - an empty list makes those three `cannot_determine` rather than
    `not_met`, which moves the met/partial/not_met summary this function reads. Any caller
    constructing that service must therefore build it with `audit_evidence_table_names()`
    and with the SAME two regions as the other callers, or two surfaces publish different
    summaries for one account. The construction cannot move into this module - `core/*`
    must not import `services/*` - so it stays with the callers and
    `tests/test_govern_controls_hkma_parity.py` asserts the two produce an identical cache
    key.
    """
    if not resp.live:
        return None, _safe(resp.note or resp.source or "audit posture returned no live data")

    by_id = {c.id: c.status for c in resp.controls}
    summary = resp.summary
    return AuditRecordsPosture(
        logging_status=by_id.get(AUDIT_LOGGING_CONTROL),
        met_immutability=tuple(
            sorted(k for k in AUDIT_IMMUTABILITY_CONTROLS if by_id.get(k) == "met")
        ),
        absent_immutability=tuple(
            sorted(k for k in AUDIT_IMMUTABILITY_CONTROLS if by_id.get(k) == "not_met")
        ),
        met=summary.met,
        partial=summary.partial,
        not_met=summary.not_met,
        cannot_determine=summary.cannot_determine,
        control_audit=derive_control_audit_trail(feed),
    ), None


def audit_records_verdict(posture: Optional[AuditRecordsPosture]) -> ControlVerdict:
    """Map the audit posture, or its absence, onto a verdict and a confidence.

    0.3 twice, for two different unknowns that are equally unanswered: the posture did not
    answer at all, and the posture answered but could not determine whether invocation
    logging is on. 0.8 for a measured absence of logging - outcome tracing is then
    impossible by construction, which is the strongest negative this arm can state. 0.75
    for records that exist but are rewritable. 0.5 for records that exist and are
    tamper-evident, which is the ceiling because the lifecycle half remains documentation.

    THE CONTROL-AUDIT LIMB CANNOT RAISE THIS VERDICT, ONLY LOWER ITS CONFIDENCE. Governance
    actions being recorded is additional evidence for the same control, but an event log is
    not the lifecycle DOCUMENTATION - selection process, testing, approvals, material
    changes - that R.4.4 asks for, so no number of records can move the outcome. What it
    does do is cap confidence at `AUDIT_UNDERCOUNT_CONFIDENCE_CAP` when the feed's own
    buckets do not close over its total, because part of the evidence behind the verdict is
    then a floor rather than a count.
    """
    if posture is None:
        return ControlVerdict(VERDICT_AUDIT_NOT_MEASURED, OUTCOME_PARTIAL, 0.3)
    if posture.logging_status is None or posture.logging_status == "cannot_determine":
        verdict = ControlVerdict(VERDICT_AUDIT_LOGGING_UNDETERMINED, OUTCOME_PARTIAL, 0.3)
    elif posture.logging_status == "not_met":
        verdict = ControlVerdict(VERDICT_AUDIT_LOGGING_ABSENT, OUTCOME_FAIL, 0.8)
    elif posture.absent_immutability:
        verdict = ControlVerdict(VERDICT_AUDIT_RECORDS_MUTABLE, OUTCOME_PARTIAL, 0.75)
    else:
        verdict = _never_pass(
            ControlVerdict(VERDICT_AUDIT_RECORDS_TAMPER_EVIDENT, OUTCOME_PARTIAL, 0.5),
            "HKMA-R-4.4",
            f"NR-01={posture.logging_status}, met={posture.met}, "
            f"not_met={posture.not_met}",
        )

    trail = posture.control_audit
    if trail is not None and trail.under_reports:
        # `min`, so this can only ever reduce. Applied AFTER the ladder rather than inside
        # it so the KIND is unchanged - the finding about the estate is the same one, and
        # only our confidence in the evidence behind it has dropped.
        return verdict._replace(
            confidence=min(verdict.confidence, AUDIT_UNDERCOUNT_CONFIDENCE_CAP)
        )
    return verdict


def audit_roll_up_phrase(posture: AuditRecordsPosture) -> str:
    """The non-repudiation roll-up, from the posture's own summary.

    Shared so the two surfaces cannot report different numbers for one account.
    """
    return (
        f"Across the {posture.assessed} measured non-repudiation controls: "
        f"{posture.met} met, {posture.partial} partial, {posture.not_met} not "
        f"met, {posture.cannot_determine} could not be determined."
    )


def audit_control_actions_phrase(posture: AuditRecordsPosture) -> str:
    """R.4.4's governance-action limb: what the durable control-action store holds.

    THREE OUTCOMES, KEPT APART. A dropped limb, a measured zero and a populated log are
    different facts and the first two are the ones a careless sentence merges. Always
    non-empty, because "the limb was not read" is itself information an examiner needs.
    """
    trail = posture.control_audit
    if trail is None:
        return (
            " GOVERNANCE-ACTION RECORDS NOT MEASURED: the durable control-action store did "
            "not answer, so whether governance actions on this estate are recorded at all "
            "is UNKNOWN rather than no. An unreadable log is not an empty one."
        )
    if trail.total == 0:
        return (
            " Measured zero: the durable control-action store holds NO governance action, "
            "so no containment, suspension or override on this estate has an attributable "
            "record. A measured zero, not an unread log."
        )
    floor = ""
    if trail.under_reports:
        floor = (
            f" {trail.unclassified} of them carry an outcome the feed does not recognise "
            f"and fall into none of its buckets, so the applied and failed figures are "
            f"FLOORS - a FAILED containment among those would read here as zero failures, "
            f"which is why this verdict's confidence is capped at "
            f"{AUDIT_UNDERCOUNT_CONFIDENCE_CAP}."
        )
    actor = ""
    if trail.unverified_actor:
        actor = (
            f" {trail.unverified_actor} of {trail.total} record(s) name an actor that is "
            f"NOT evidence - the principal was unverified or absent - so the log "
            f"establishes that an action happened and not who is accountable for it."
        )
    return (
        f" The durable control-action store holds {trail.total} attributable governance "
        f"action(s): {trail.applied} applied or partial, {trail.failed} failed, "
        f"{trail.refused} refused by a precondition.{floor}{actor} An event log is NOT the "
        f"lifecycle documentation this control asks for - the risk assessment, selection "
        f"process, testing records, approvals and material-change records are a different "
        f"object and are unevidenced."
    )


# ═════════════════════ HKMA-R-5.1 — data governance ═════════════════════
#
# Re-pointed off Glue, which passed this control with "1 databases, 1 tables". The one
# database is `aws:cloudtrail` - a CloudTrail Lake catalogue entry, not a governed data
# domain - and there were ZERO data-quality rulesets behind it. That is not data governance
# by any reading of R.5.1, and the probe would have passed identically on an empty account
# that had ever enabled CloudTrail Lake.
#
# THE FINDINGS ARE THE VERDICT, NOT THE PREREQUISITE. A measured positive here is a
# measured control FAILURE: Macie answering live with sensitive-data findings means
# personal data was located, unmasked, in S3. That is the rare case where the honest
# verdict is a FAIL on direct evidence rather than a partial on absent evidence.

#: The limbs no AWS read returns, stated identically wherever this verdict is published.
MACIE_SCOPE_NOTE = (
    " SCOPE: this measures personal data discovered in S3 by Macie and the "
    "PII masking configured on guardrails. R.5.1's other requirements - "
    "defined approved data types and purposes, assigned data-management "
    "responsibility, and the contractual bar on an A.I. provider re-using "
    "customer data for training without specific authorisation - are "
    "contractual and organisational facts that no AWS read returns. This "
    "control can therefore never be passed from here."
)

#: Naming convention for this platform's own Bedrock invocation-log S3 sink, used ONLY to
#: decide whether a Macie finding sits in data that A.I. use GENERATED rather than in
#: upstream source data. A finding in the invocation log is a stronger statement about an
#: A.I. data-governance failure than the same finding in an arbitrary bucket.
#:
#: A CONVENTION MATCH AND NOTHING MORE, which is why `macie_own_sink_phrase` says so. A
#: deployer who delivers invocation logs somewhere else will not match, and the probe
#: UNDER-reports rather than claiming a bucket is the sink when it is not.
#:
#: THE BUCKET NAME IS NEVER PUBLISHED. It reaches this module only as the haystack for a
#: prefix test; the counts cross the boundary and the name does not. Both paths' evidence
#: strings are API-returned (and one of them is persisted), and a bucket name embeds the
#: 12-digit account id. Tests on both sides assert the name's absence.
INVOCATION_LOG_BUCKET_PREFIX = "bedrock-invocation-logs-"

VERDICT_MACIE_NOT_MEASURED = "data-sensitivity-not-measured"
VERDICT_MACIE_DISCOVERY_NOT_RUNNING = "discovery-not-running"
VERDICT_MACIE_UNMASKED_DATA_FOUND = "unmasked-personal-data-found"
VERDICT_MACIE_NO_FINDINGS = "discovery-running-no-findings"


class MacieDataExposure(NamedTuple):
    """Personal-data exposure in the estate's own storage, as Macie measured it.

    `sampled_in_own_sink` / `sampled_total` are counts over the BOUNDED sample Macie's
    aggregate response exposes, not over every finding, which is why the phrase built from
    them hedges twice - over a sample, and on a naming convention.
    """

    status: Optional[str]
    classification_findings: int
    affected_buckets: int
    top_types: Tuple[str, ...]
    sampled_total: int
    sampled_in_own_sink: int

    @property
    def enabled(self) -> bool:
        return (self.status or "").upper() == "ENABLED"


def derive_macie_exposure(resp) -> Tuple[Optional[MacieDataExposure], Optional[str]]:
    """Read the R.5.1 inputs off a `MacieDataSensitivityResponse`.

    Returns `(exposure, None)` when Macie answered live, `(None, reason)` when it did not.
    The `live=False` arm includes the service's own "macie2-partial" case, where the
    session read succeeded and a statistics sub-read did not: a count assembled from a
    partial read is not a fact about the account, and zero findings from a denied call
    reads as a clean estate.
    """
    if not resp.live:
        return None, _safe(resp.note or resp.source or "Macie returned no live data")

    samples = resp.sample_findings or []
    return MacieDataExposure(
        status=resp.macie_status,
        classification_findings=resp.classification_findings,
        affected_buckets=resp.affected_bucket_count,
        top_types=tuple(t for t in (resp.top_sensitive_types or []) if t),
        sampled_total=len(samples),
        sampled_in_own_sink=sum(
            1
            for f in samples
            if str(f.bucket or "").startswith(INVOCATION_LOG_BUCKET_PREFIX)
        ),
    ), None


def macie_verdict(exposure: Optional[MacieDataExposure]) -> ControlVerdict:
    """Map the exposure measurement, or its absence, onto a verdict and a confidence.

    0.3 when Macie did not answer. 0.7 when it answered and discovery is NOT running - a
    strong statement about AVA's visibility (the presence or absence of unmasked personal
    data is unknown rather than clean) but not about the data. 0.8 for findings, which is
    direct evidence against the minimisation R.5.1 requires. 0.6 for enabled-and-clean,
    which is the absence of a finding rather than evidence of data governance, and is
    bounded by whichever buckets Macie's classification jobs actually reach.
    """
    if exposure is None:
        return ControlVerdict(VERDICT_MACIE_NOT_MEASURED, OUTCOME_PARTIAL, 0.3)
    if not exposure.enabled:
        return ControlVerdict(VERDICT_MACIE_DISCOVERY_NOT_RUNNING, OUTCOME_PARTIAL, 0.7)
    if exposure.classification_findings:
        return ControlVerdict(VERDICT_MACIE_UNMASKED_DATA_FOUND, OUTCOME_FAIL, 0.8)
    return _never_pass(
        ControlVerdict(VERDICT_MACIE_NO_FINDINGS, OUTCOME_PARTIAL, 0.6),
        "HKMA-R-5.1",
        f"status={exposure.status}, findings={exposure.classification_findings}",
    )


def macie_types_phrase(exposure: MacieDataExposure) -> str:
    """The managed data identifiers most frequently detected, capped at three.

    Empty string when the sample exposed none: naming zero identifiers is not a hedge, it
    is a sentence with no content.
    """
    types = list(exposure.top_types[:3])
    if not types:
        return ""
    return (
        f" Managed data identifiers most frequently detected in the sampled "
        f"findings: {', '.join(types)}."
    )


def macie_own_sink_phrase(exposure: MacieDataExposure) -> str:
    """Whether the exposure is in data A.I. use GENERATED, as a conclusion only.

    The bucket NAME is deliberately absent - these strings are persisted and API-returned.
    Only the conclusion is published, and it is hedged twice: the match is on a naming
    CONVENTION, and over the bounded sample Macie's aggregate response exposes rather than
    over every finding.
    """
    if not exposure.sampled_in_own_sink:
        return ""
    return (
        f" {exposure.sampled_in_own_sink} of the {exposure.sampled_total} finding(s) in "
        f"Macie's sample {'is' if exposure.sampled_in_own_sink == 1 else 'are'} in a "
        f"bucket whose name follows the convention for this platform's OWN Bedrock "
        f"invocation-log sink, so the exposure is in data A.I. use generated rather than "
        f"only in upstream source data. Bucket names are not published here; the match is "
        f"on the naming convention."
    )


# ═══════════ HKMA-R-4.2 — on-going monitoring (LADDER LIFTED FROM THE SCANNER) ═══════════
#
# WHY THIS LADDER MOVED HERE. It was written INLINE in
# `govern_compliance_service.run_auto_detection`, so it was the one HKMA control with no
# shared derivation - and the consequence was live and measured on 2026-10-28:
#
#   stored     `fail`, note ending "This control can therefore never be passed from here."
#   ephemeral  POST /govern/controls/evaluate with autoDetectSource "cloudwatch" ->
#              `pass`, confidence 0.85, live=true, evidence "76 CloudWatch alarms
#              configured; Bedrock metrics being collected"
#
# `_evaluate_cloudwatch` never read `control_id` and returned PASS whenever
# `total_alarms > 0`. ZERO of those 76 alarms watch an A.I./agent namespace. The checklist
# merges the ephemeral verdict ON TOP of the attestation-derived framework, so the row
# rendered a measured PASS at 85% beside a stored FAIL whose own note says the control is
# unpassable.
#
# That is the exact defect this module's header says it exists to prevent, surviving on the
# one control that never got a shared derivation. It has one now, and the source string
# moved from `cloudwatch` to `ai-monitoring` so the generic existence evaluator can no
# longer be reached for this control at all.

#: The limb no alarm read can reach, stated identically wherever this verdict is published.
MONITORING_INTERMEDIATE_STEP_NOTE = (
    " INTERMEDIATE-STEP OVERSIGHT IS NOT EVIDENCED and cannot be from an "
    "alarm read: an alarm fires on an aggregated metric series, while an "
    "intermediate step is a span. Evidencing the agentic limb needs "
    "per-invocation trace spans with the agent's tool calls and reasoning "
    "steps in them, plus the escalation thresholds and response actions the "
    "control requires of a monitoring plan. This control can therefore never "
    "be passed from here."
)

VERDICT_MONITORING_NOT_MEASURED = "monitoring-not-measured"
VERDICT_MONITORING_NO_AI_ALARM = "no-ai-namespace-alarm"
VERDICT_MONITORING_OUTCOME_ONLY = "outcome-alarms-only"
VERDICT_MONITORING_AGENTCORE_PRESENT = "agentcore-alarms-present"


class MonitoringPosture(NamedTuple):
    """The R.4.2 inputs: how many alarms watch A.I., and how many watch an AGENT.

    THREE COUNTS AND NOT ONE, because the control has two limbs and the raw total answers
    neither. `total` is every alarm in the account - the number the broken existence probe
    passed this control on. `ai` is the subset watching an A.I./agent namespace.
    `agentcore` is the subset watching an AgentCore runtime namespace, which is the closest
    an alarm gets to the control's own "A.I. that takes actions".

    `fleet_total` is None when the fleet did not answer, and it is EXCLUDED rather than
    zeroed. "0 A.I. alarms" and "0 A.I. alarms over 38 agents" are the same fact and only
    the second is legible as a coverage gap - but inventing a denominator of 0 would make
    the gap read as fully covered.
    """

    total: int
    ai: int
    agentcore: int
    fleet_total: Optional[int] = None
    truncated: bool = False


def derive_monitoring_posture(
    alarms, fleet_total: Optional[int] = None, truncated: bool = False
) -> Tuple[Optional[MonitoringPosture], Optional[str]]:
    """Classify an alarm list into the R.4.2 counts.

    `alarms is None` means the CloudWatch read did not answer, and returns `(None, reason)`
    rather than a zeroed posture - for the reason this whole module turns on. An empty list
    after a failed `describe_alarms` arithmetics perfectly into "0 A.I. alarms", which is a
    measured FAIL at 0.8, so it would be a confident adverse finding manufactured from a
    permission error. A genuinely empty account passes `[]` and DOES reach that arm, which
    is correct: nobody configured an alarm.

    The classification is `core.ai_alarm_scope`, shared with every other alarm-reading arm
    in the scanner, so the A.I. subset cannot be defined differently on the two paths.
    """
    if alarms is None:
        return None, "CloudWatch alarms were not read"

    alarms = list(alarms)
    return MonitoringPosture(
        total=len(alarms),
        ai=sum(1 for a in alarms if is_ai_alarm(a)),
        agentcore=sum(1 for a in alarms if is_agentcore_alarm(a)),
        fleet_total=fleet_total,
        truncated=truncated,
    ), None


def monitoring_verdict(posture: Optional[MonitoringPosture]) -> ControlVerdict:
    """Map the alarm posture, or its absence, onto a verdict and a confidence.

    0.3 when the alarms were not read. 0.8 for a measured zero A.I. alarms - NEITHER of
    this control's two limbs then has any evidence, which is the strongest negative
    available from here. 0.5 when A.I. alarms exist but none watches an AgentCore runtime:
    the final-outcome limb has some evidence and the takes-actions limb has none. 0.4 when
    agent-level alarms exist too, which is the CEILING.

    THE CONFIDENCE FALLS AS THE ESTATE IMPROVES, and that is deliberate rather than a
    typo. It is confidence in the CONTROL claim, and the better the alarm coverage gets the
    more of the control's remaining gap is the limb an alarm read structurally cannot reach.
    """
    if posture is None:
        return ControlVerdict(VERDICT_MONITORING_NOT_MEASURED, OUTCOME_PARTIAL, 0.3)
    if not posture.ai:
        return ControlVerdict(VERDICT_MONITORING_NO_AI_ALARM, OUTCOME_FAIL, 0.8)
    if not posture.agentcore:
        return ControlVerdict(VERDICT_MONITORING_OUTCOME_ONLY, OUTCOME_PARTIAL, 0.5)
    return _never_pass(
        ControlVerdict(VERDICT_MONITORING_AGENTCORE_PRESENT, OUTCOME_PARTIAL, 0.4),
        "HKMA-R-4.2",
        f"total={posture.total}, ai={posture.ai}, agentcore={posture.agentcore}",
    )


def monitoring_scope_phrase(posture: MonitoringPosture) -> str:
    """What was read, with the A.I. subset against the raw total. Always non-empty.

    The raw total is published BESIDE the A.I. count on purpose: it is the number the old
    existence probe passed this control on, and showing both is what makes the difference
    legible to a reader who has already seen that other verdict.
    """
    total_phrase = (
        f"at least {posture.total} CloudWatch alarm(s)"
        if posture.truncated
        else f"{posture.total} CloudWatch alarm(s)"
    )
    if not posture.ai:
        return f"NONE of {total_phrase} watches an A.I./agent namespace"
    return (
        f"{posture.ai} of {total_phrase} watch an A.I./agent namespace (the AWS/Bedrock "
        f"family, SageMaker, or this platform's own AVA/* namespaces)"
    )


def monitoring_estate_phrase(posture: MonitoringPosture) -> str:
    """The fleet denominator, or the measured fact that there isn't one. Always non-empty."""
    if posture.fleet_total is None:
        return (
            " Fleet size was NOT measured, so this count is not expressed as coverage "
            "over a known estate."
        )
    return (
        f" The governed fleet holds {posture.fleet_total} agent(s), so {posture.ai} "
        f"A.I./agent alarm(s) is the coverage available to oversee all of them."
    )


def monitoring_allowlist_phrase() -> str:
    """The allowlist's under-inclusiveness, stated once and shared by both paths."""
    return (
        " The A.I. namespace set is an ALLOWLIST (the AWS/Bedrock family, SageMaker, and "
        "this platform's own AVA/* namespaces), so a customer's own A.I. namespace is not "
        "recognised and this count UNDER-reports rather than over-reports."
    )


# ═════════ HKMA-R-4.1 — end-to-end testing, review and validation ═════════
#
# NOT A RE-POINTING. R.4.1 held NO stored attestation and declared no `autoDetectSource`,
# so it read `not-started` while `GET /govern/posture/resilience-assurance` was already
# publishing `limbs_measured 5 of 5, live=True` over the three AWS services that speak to
# it. Nothing joined the two. That makes this the cheapest arm in the programme to get
# right: there is no seeded row to retire and the choice at the control is between an
# honest measured non-pass and silence.
#
# THREE SUB-LIMBS, EACH ITS OWN MEASURED ZERO ON THIS ESTATE, and each mapped to a phrase
# the control actually uses:
#
#   requirement in R.4.1            AWS read                        this estate
#   "stressed conditions"           fis:ListExperimentTemplates     0 templates, 0 runs
#   "independent validation"        wellarchitected:ListWorkloads   0 workloads, 0 reviews
#   recovery validated end to end   resiliencehub:ListAppAssessments 0 assessments
#
# WHAT THIS READ STRUCTURALLY CANNOT SEE, and the single most important thing for it not to
# claim: FUNCTIONAL pre-deployment testing. A team that tests every release in a CI
# pipeline, a notebook or a staging account leaves no trace in FIS, the Well-Architected
# Tool or Resilience Hub. So the verdict must be scoped to the stressed-conditions and
# independent-validation sub-limbs BY NAME, and must not be read as "nothing is tested".
# `TESTING_SCOPE_NOTE` carries that, and it is the reason the FAIL arm sits at 0.6 rather
# than the 0.8 a fully-measured negative would earn.

#: What no AWS read returns for this control, stated identically wherever it is published.
TESTING_SCOPE_NOTE = (
    " SCOPE, AND THE LIMITS OF IT. This measures AWS-side evidence of "
    "STRESSED-CONDITION testing (Fault Injection Service), of INDEPENDENT "
    "VALIDATION (Well-Architected Tool reviews) and of recovery having been "
    "assessed end to end (Resilience Hub). It CANNOT see functional "
    "pre-deployment testing done in a CI pipeline, a notebook or a staging "
    "account, so a zero here is NOT a finding that nothing is tested - it is "
    "a finding that these three AWS attestations are absent. R.4.1's other "
    "requirements - defined acceptance criteria for reliability, security, "
    "fairness and variability, adversarial testing for material use cases, "
    "and residual risk accepted by the approving authority - are "
    "documentation and governance facts that no AWS read returns. This "
    "control can therefore never be passed from here."
)

VERDICT_TESTING_NOT_MEASURED = "testing-assurance-not-measured"
VERDICT_TESTING_NONE_EVIDENCED = "no-stress-or-validation-evidence"
VERDICT_TESTING_PARTIAL_LIMBS = "testing-limbs-partially-readable"
VERDICT_TESTING_SOME_EVIDENCED = "some-stress-or-validation-evidence"

#: The three `resilience-assurance` limbs this control reads, and the R.4.1 phrase each
#: one evidences. Ordered, and read in this order everywhere, so no two surfaces can list
#: them differently. The surface publishes two more limbs (`web_acl`, `aws_artifact`) that
#: belong to other controls and are deliberately NOT read here - a WAF is not a test, and
#: Artifact reports are R.5.2's third-party due-diligence limb.
TESTING_LIMB_REQUIREMENTS = (
    ("fault_injection", "testing under STRESSED conditions"),
    ("well_architected", "INDEPENDENT validation"),
    ("resilience_hub", "recovery assessed end to end"),
)


class TestingAssurance(NamedTuple):
    """The R.4.1 inputs, read off a `ResilienceAssuranceResponse`.

    EVERY COUNT IS Optional AND None MEANS UNREADABLE, never zero. The three limbs each
    carry their own `status` (`measured | denied | not_enabled | failed | unmeasured`), and
    only `measured` licenses reading the counts - which is the surface's own documented
    contract. A `wellarchitected:ListWorkloads` AccessDenied and a measured
    `workloads: 0` are OPPOSITE findings: the first is our IAM gap, the second is the
    institution's testing gap. Collapsing them would publish the second while meaning the
    first, on a control whose whole subject is whether testing happened.

    `limbs_measured` is therefore the denominator for every sentence built from this, and
    `unreadable_limbs` names the ones excluded so the figure reads as a floor.
    """

    experiment_templates: Optional[int]
    experiments_run: Optional[int]
    workloads: Optional[int]
    reviewed_workloads: Optional[int]
    agentic_lens_available: Optional[bool]
    resilience_assessments: Optional[int]
    #: Limb name -> its non-measured status, for the limbs that did not answer.
    unreadable_limbs: Tuple[Tuple[str, str], ...] = ()

    @property
    def limbs_measured(self) -> int:
        """How many of the three sub-limbs answered. The honest denominator."""
        return len(TESTING_LIMB_REQUIREMENTS) - len(self.unreadable_limbs)

    @property
    def complete(self) -> bool:
        return not self.unreadable_limbs

    @property
    def evidence_found(self) -> int:
        """Measured limbs that found ANY testing artefact at all.

        A limb that did not answer contributes 0 here and is excluded from
        `limbs_measured`, so it can never make this look like a measured absence.
        """
        found = 0
        if self.experiment_templates or self.experiments_run:
            found += 1
        if self.reviewed_workloads:
            found += 1
        if self.resilience_assessments:
            found += 1
        return found


def derive_testing_assurance(resp) -> Tuple[Optional[TestingAssurance], Optional[str]]:
    """Read the R.4.1 inputs off a `ResilienceAssuranceResponse`.

    Returns `(None, reason)` when `resp.live` is false - the surface's `live` is a FLOOR
    (true once ANY limb measured), so a false one means not a single limb answered and
    there is nothing to grade. Also returns `(None, reason)` when NONE of this control's
    three limbs is `measured`, which `live=True` does not rule out: the two limbs this
    control ignores could be the only ones that answered, and then the counts here would
    all be None while the envelope looked healthy.

    Gates on `resp.live` FIRST, before touching a counter, because a degraded response
    still carries its zero-valued fields and they would arithmetic into "0 experiments,
    0 reviews, 0 assessments" - a clean, self-consistent, measured-looking FAIL.
    """
    if not getattr(resp, "live", False):
        return None, _safe(
            getattr(resp, "note", None) or "resilience assurance returned no live data"
        )

    unreadable = []
    for limb_name, _requirement in TESTING_LIMB_REQUIREMENTS:
        limb = getattr(resp, limb_name, None)
        status = getattr(limb, "status", "unmeasured") if limb is not None else "unmeasured"
        if status != "measured":
            unreadable.append((limb_name, status))

    if len(unreadable) == len(TESTING_LIMB_REQUIREMENTS):
        return None, _safe(
            "none of the fault-injection, Well-Architected or Resilience Hub limbs "
            "answered: " + ", ".join(f"{n}={s}" for n, s in unreadable)
        )

    def _read(limb_name: str, field: str):
        """A counter, or None when its own limb did not answer.

        The limb's `status` decides, NOT the value: `None` and `0` are both falsy and the
        surface returns `None` for an unreadable counter, so a truthiness test here would
        turn a denied read into a measured zero on the one field that matters.
        """
        if any(n == limb_name for n, _ in unreadable):
            return None
        return getattr(getattr(resp, limb_name, None), field, None)

    return TestingAssurance(
        experiment_templates=_read("fault_injection", "experiment_templates"),
        experiments_run=_read("fault_injection", "experiments_run"),
        workloads=_read("well_architected", "workloads"),
        reviewed_workloads=_read("well_architected", "reviewed_workloads"),
        agentic_lens_available=_read("well_architected", "agentic_lens_available"),
        resilience_assessments=_read("resilience_hub", "assessments"),
        unreadable_limbs=tuple(unreadable),
    ), None


def testing_verdict(assurance: Optional[TestingAssurance]) -> ControlVerdict:
    """Map the testing assurance, or its absence, onto a verdict and a confidence.

    0.3 when nothing answered. 0.6 for a measured absence across ALL THREE limbs - a real
    finding, but held below the 0.8 a directly measured shortfall earns elsewhere in this
    module, because the control's functional-testing limb is invisible to this read and a
    0.8 would be confidence in a claim about testing in general. 0.35 when some limbs
    answered and found nothing while others did not answer at all: the absence is real for
    what was read and cannot be generalised. 0.4 when at least one testing artefact exists,
    which is the ceiling - acceptance criteria and residual-risk acceptance remain
    documentation.
    """
    if assurance is None:
        return ControlVerdict(VERDICT_TESTING_NOT_MEASURED, OUTCOME_PARTIAL, 0.3)
    if assurance.evidence_found:
        return _never_pass(
            ControlVerdict(VERDICT_TESTING_SOME_EVIDENCED, OUTCOME_PARTIAL, 0.4),
            "HKMA-R-4.1",
            f"limbs_measured={assurance.limbs_measured}, "
            f"evidence_found={assurance.evidence_found}",
        )
    if not assurance.complete:
        # Every limb that answered found nothing, and some did not answer. That is NOT the
        # fully-measured absence below: the unread limbs may hold the evidence, so the
        # finding is real for what was read and must not be stated over the whole control.
        return ControlVerdict(VERDICT_TESTING_PARTIAL_LIMBS, OUTCOME_PARTIAL, 0.35)
    return ControlVerdict(VERDICT_TESTING_NONE_EVIDENCED, OUTCOME_FAIL, 0.6)


def testing_coverage_phrase(assurance: TestingAssurance) -> str:
    """The limbs that did not answer, named with WHY. Empty when all three answered.

    Empty on a complete read because "0 limbs were unreadable" is noise, and non-empty
    whenever it is not, because without it the counts are silently floors.
    """
    if assurance.complete:
        return ""
    named = "; ".join(f"{limb} ({status})" for limb, status in assurance.unreadable_limbs)
    return (
        f" Coverage: {assurance.limbs_measured} of {len(TESTING_LIMB_REQUIREMENTS)} "
        f"sub-limbs were actually READ. Not read: {named}. Those limbs are excluded from "
        f"the counts above rather than counted as zero - a denied or not-enabled read is "
        f"not a measured absence of testing - so the counts are FLOORS."
    )


def testing_measured_phrase(assurance: TestingAssurance) -> str:
    """What each READ limb found, one clause per limb. Always non-empty.

    Only measured limbs appear. Each clause names the AWS object AND the R.4.1 phrase it
    evidences, so an examiner can see the basis rather than only the conclusion.
    """
    parts = []
    if assurance.experiment_templates is not None:
        parts.append(
            f"stressed-condition testing: {assurance.experiment_templates} Fault Injection "
            f"Service experiment template(s) and {assurance.experiments_run} experiment "
            f"run(s)"
        )
    if assurance.workloads is not None:
        lens = (
            "an agentic-A.I. lens is available"
            if assurance.agentic_lens_available
            else "the official lens catalog contains NO agentic-A.I. lens under any name"
        )
        parts.append(
            f"independent validation: {assurance.reviewed_workloads} of "
            f"{assurance.workloads} Well-Architected workload(s) have a lens review, and "
            f"{lens}"
        )
    if assurance.resilience_assessments is not None:
        parts.append(
            f"end-to-end recovery: {assurance.resilience_assessments} Resilience Hub "
            f"assessment(s) have ever run"
        )
    return "Measured - " + "; ".join(parts) + "."


# ═════════ HKMA-R-4.3 — response and recovery, and the kill switch ═════════
#
# THE BIGGEST HONESTY GAP IN THIS FRAMEWORK, AND IT RAN THE OTHER WAY ROUND. R.4.3 was
# stored `pass` with `auto_detected=False` - a DEMO SEED (`updated_by`
# ava-demo-seeder@example.invalid), not a human judgement - on the one row an examiner opens
# to test "can you stop it?". Meanwhile the strongest-evidenced capability in the product
# sat unwired: `probe_fleet_killswitch_armability` simulates `iam:SimulatePrincipalPolicy`
# across every distinct execution role the fleet has, read-only, and the switch itself was
# proven end to end four times on 2026-10-28 (invoke ANSWERED -> arm ->
# AccessDeniedException on Converse at ~9.5s -> disarm -> ANSWERED, with
# `iam:ListRolePolicies` read independently to confirm the inline policy appeared and went).
#
# SO THIS IS A WIRING TASK, NOT A MEASUREMENT TASK. The signal already has a second
# consumer with an existing never-pass ladder - `core/rai_control_verdicts.py` carries
# `RaiControlClaim(control_id="RAI-CTRL-4", signal_id="agent-killswitch-armable",
# dispositive=True, confidence_cap=0.5)` with the gap_note "ARMABLE IS NOT ARMED" - and
# this ladder deliberately copies that shape, including the 0.5 ceiling.
#
# WHAT THE SWITCH ACTUALLY DOES, STATED PRECISELY BECAUSE THE OVERCLAIM IS EASY. The deny
# list is FIVE LITERAL BEDROCK ACTIONS plus `bedrock-agentcore:*`. `InvokeFlow`,
# `InvokeInlineAgent`, `RetrieveAndGenerate` and `InvokeModelWithBidirectionalStream` are
# OUTSIDE it, and any non-Bedrock action the role retains still executes. The agent also
# stays INVOCABLE - a caller gets an AccessDenied from the model call, not a refusal from
# the endpoint.
#
# AND ONE CORRECTION TO AVA'S OWN VOCABULARY, which this module is the right place to
# record because the docstring that gets it wrong is read as provenance. `KillSwitchLimb`
# in `models/govern_agent_killswitch.py` is docstringed "The three things HKMA R.4.3 asks a
# kill switch to do" and maps ACCESS_REVOCATION / SESSION_TERMINATION / INBOUND_BLOCK onto
# the regulator's "prompt suspension, access revocation and prevention of further actions".
# THAT MAPPING IS AVA'S ENGINEERING DECOMPOSITION, NOT THE REGULATOR'S ENUMERATION:
# "prompt" there is an ADJECTIVE meaning immediate, not an LLM prompt. Three independent
# confirmations in the primary text - the lead-in reads "contain, suspend, or even
# decommission a given A.I. use case"; the sibling limb says "respond rapidly"; and the word
# "session" appears nowhere in the circular, Annex A or Annex C. So a sentence counting "1
# of 3 limbs" understates what is proven, and a sentence counting "3 of 3" would overstate
# it. This ladder counts neither: it reports what the simulation measured and what the deny
# list omits, and leaves the limb arithmetic out of the evidence entirely.

#: What the measurement cannot reach, stated identically wherever this verdict is published.
KILLSWITCH_SCOPE_NOTE = (
    " SCOPE, AND WHAT THE SWITCH DOES NOT COVER. Armability is measured by "
    "simulating the IAM action that arming requires - it proves this backend "
    "COULD arm the switch, not that the switch has ever been armed, and not "
    "that a write will succeed. The containment it applies is an inline role "
    "DENY over five literal Bedrock actions plus bedrock-agentcore:*; "
    "InvokeFlow, InvokeInlineAgent, RetrieveAndGenerate and "
    "InvokeModelWithBidirectionalStream are OUTSIDE it, and any non-Bedrock "
    "action the execution role retains still executes. The agent also stays "
    "INVOCABLE: a caller receives an AccessDenied from the model call rather "
    "than a refusal from the endpoint. R.4.3's other limb - credible "
    "fallback and recovery arrangements for severe-but-plausible scenarios "
    "including third-party failures - and the requirement to report "
    "significant incidents to the HKMA are not measured here at all. This "
    "control can therefore never be passed from here."
)

#: The applicability finding, stated identically wherever this verdict is published.
#:
#: R.4.3 requires a kill switch for "more material or higher-risk" use cases, so the
#: obligation is CONDITIONAL on the materiality assessment R.4 asks for - and AVA assigns
#: no risk tier to any use case anywhere. That is a finding about the framework rather than
#: about the switch, and it belongs in the evidence because without it a reader cannot tell
#: which agents the control even applies to.
KILLSWITCH_APPLICABILITY_NOTE = (
    " APPLICABILITY IS UNESTABLISHED. R.4.3 requires a built-in kill switch "
    "for MORE MATERIAL OR HIGHER-RISK use cases, which presupposes the "
    "materiality and risk assessment R.4 asks for. No risk tier is assigned "
    "to any use case in this deployment, so which agents this control "
    "applies to is not established either - the measurement below is "
    "reported over the whole fleet because there is no risk-tiered subset to "
    "report it over."
)

VERDICT_KILLSWITCH_NOT_MEASURED = "killswitch-not-measured"
VERDICT_KILLSWITCH_COVERAGE_UNPROVEN = "killswitch-coverage-unproven"
VERDICT_KILLSWITCH_ROLE_NOT_ARMABLE = "killswitch-role-not-armable"
VERDICT_KILLSWITCH_ARMABLE_NEVER_EXERCISED = "killswitch-armable-never-exercised"
VERDICT_KILLSWITCH_ARMABLE_AND_EXERCISED = "killswitch-armable-and-exercised"


class KillSwitchContainment(NamedTuple):
    """Whether this deployment can contain an agent, and whether it ever has.

    TWO INDEPENDENT MEASUREMENTS, NEITHER SUFFICIENT ALONE. `armable` is the capability,
    simulated read-only per distinct execution role. The record counts are the EXERCISE -
    whether a containment action was ever actually taken - which the catalog's own
    satisfying artifact for a kill-switch control asks for and which armability says
    nothing about.

    `armable` IS A THREE-STATE Optional[bool] AND THE None IS THE IMPORTANT ONE. True means
    every dedicated role the fleet has was probed and proven armable; False means at least
    one is PROVEN NOT armable, so there is an agent this deployment could not contain;
    None means anything else - nothing probed, a role UNDETERMINED, a role never reached, or
    armable only by mutating an AWS default service role. Partial coverage is not coverage,
    and `iam:SimulatePrincipalPolicy` throttles at fleet concurrency, so None is a RECURRING
    outcome on this estate rather than an edge case.

    The record fields are Optional for the same reason: `None` is an unreadable audit feed,
    `0` is a measured never-exercised. `records_unclassified` exists because the feed's own
    buckets can fail to close over its total - 6 of 82 rows did, silently, until
    `ControlActionFeed` grew that count - and a verdict that read `records_failed` without
    it would import a floor as a count.
    """

    armable: Optional[bool]
    armability_detail: str
    roles_probed: int
    roles_discovered: int
    agents_discovered: int
    agents_role_unresolved: int
    roles_armable: int
    roles_not_armable: int
    roles_undetermined: int
    roles_default_service_only: int
    records_total: Optional[int]
    records_applied: Optional[int]
    records_failed: Optional[int]
    records_unclassified: Optional[int]

    @property
    def exercise_measured(self) -> bool:
        """True when the control-action log answered, either way."""
        return self.records_total is not None

    @property
    def record_counts_are_floors(self) -> bool:
        """True when the feed's buckets did not close, so applied/failed under-report."""
        return bool(self.records_unclassified)


def derive_killswitch_containment(
    result, feed=None
) -> Tuple[Optional[KillSwitchContainment], Optional[str]]:
    """Read the R.4.3 inputs off a fleet armability result and the control-action feed.

    Returns `(None, reason)` when the armability probe did not measure ANYTHING - either it
    was not run at all, or it ran and simulated zero roles. Both are "nobody looked", and
    neither may become a verdict about containment.

    DELIBERATELY NOT the same thing as `armable is None`. A probe that proved 28 roles
    armable and could not determine one more DID measure something, so it reaches the ladder
    and lands on the coverage-unproven arm with the fraction in the detail. Folding that
    into "not measured" would throw away a real measurement; folding it into `armable=True`
    would be the extrapolation the probe refuses to make.

    `feed` is optional and independent. When it is None or not live the exercise limb is
    DROPPED and named as dropped - never inferred as "never armed", which is the reading an
    unreadable log would otherwise produce and the most consequential wrong answer available
    here.
    """
    if result is None:
        return None, "the kill-switch armability probe did not run"
    if not getattr(result, "live", False) or not getattr(result, "roles_probed", 0):
        return None, _safe(
            getattr(result, "note", None)
            or getattr(result, "detail", None)
            or "no execution role was simulated, so armability is unknown"
        )

    roles = list(getattr(result, "roles", None) or [])

    def _count(state_value: str, dedicated_only: bool = True) -> int:
        """Roles in one armability state, read off `state.value` rather than the member.

        Duck-typed on the value string so this module does not import the enum from
        `services/*` - the same constraint that keeps every other derivation here free of a
        services dependency.
        """
        out = 0
        for r in roles:
            state = getattr(getattr(r, "state", None), "value", None)
            role_class = getattr(r, "role_class", None)
            if state != state_value:
                continue
            if dedicated_only and role_class != "dedicated":
                continue
            out += 1
        return out

    feed_live = feed is not None and getattr(feed, "live", False)
    return KillSwitchContainment(
        armable=getattr(result, "armable", None),
        armability_detail=_safe(getattr(result, "detail", "") or ""),
        roles_probed=getattr(result, "roles_probed", 0) or 0,
        roles_discovered=getattr(result, "roles_discovered", 0) or 0,
        agents_discovered=getattr(result, "agents_discovered", 0) or 0,
        agents_role_unresolved=getattr(result, "agents_role_unresolved", 0) or 0,
        roles_armable=_count("proven_armable"),
        roles_not_armable=_count("proven_not_armable"),
        roles_undetermined=_count("undetermined"),
        # NOT restricted to dedicated roles: the whole point of this state is that the only
        # way to arm is to mutate an AWS default service role, which is a different finding
        # from a dedicated role being armable.
        roles_default_service_only=_count(
            "armable_only_via_default_service_role", dedicated_only=False
        ),
        records_total=getattr(feed, "total", None) if feed_live else None,
        records_applied=getattr(feed, "applied", None) if feed_live else None,
        records_failed=getattr(feed, "failed", None) if feed_live else None,
        records_unclassified=getattr(feed, "unclassified", None) if feed_live else None,
    ), None


def killswitch_verdict(
    containment: Optional[KillSwitchContainment],
) -> ControlVerdict:
    """Map the containment measurement, or its absence, onto a verdict and a confidence.

    0.3 when nothing was simulated. 0.3 again, under a DIFFERENT kind, when some roles were
    proven armable and the fleet verdict is still unknown - two different unknowns that are
    equally unanswered on the control, which the kinds keep distinguishable. 0.8 for a role
    PROVEN NOT armable: there is an agent this deployment could not contain during an
    incident, and that is the finding even if every other role passes. 0.45 for armable but
    never exercised. 0.5 for armable AND exercised, which is the ceiling and is the same
    `confidence_cap` the RAI-CTRL-4 claim on this signal already carries.

    THE FLAP IS REAL AND IS DISCLOSED RATHER THAN SMOOTHED. `iam:SimulatePrincipalPolicy`
    throttles at fleet concurrency, so the coverage-unproven arm and the armable arms both
    occur on this estate from run to run. Both land on a non-passing outcome, so the flap
    cannot move the control's status between pass and fail - it moves the KIND and the
    confidence, and the evidence states the fraction so a reader can see which run they are
    looking at.
    """
    if containment is None:
        return ControlVerdict(VERDICT_KILLSWITCH_NOT_MEASURED, OUTCOME_PARTIAL, 0.3)
    if containment.armable is False:
        return ControlVerdict(VERDICT_KILLSWITCH_ROLE_NOT_ARMABLE, OUTCOME_FAIL, 0.8)
    if containment.armable is None:
        return ControlVerdict(VERDICT_KILLSWITCH_COVERAGE_UNPROVEN, OUTCOME_PARTIAL, 0.3)
    if not containment.records_applied:
        # Covers both the measured zero (feed live, nothing ever applied) and the dropped
        # limb (feed unreadable). They are DIFFERENT facts and the phrase below says which,
        # but neither of them is an exercised kill switch, so they share this arm.
        return _never_pass(
            ControlVerdict(VERDICT_KILLSWITCH_ARMABLE_NEVER_EXERCISED, OUTCOME_PARTIAL, 0.45),
            "HKMA-R-4.3",
            f"armable={containment.armable}, roles_armable={containment.roles_armable}, "
            f"records_applied={containment.records_applied}",
        )
    return _never_pass(
        ControlVerdict(VERDICT_KILLSWITCH_ARMABLE_AND_EXERCISED, OUTCOME_PARTIAL, 0.5),
        "HKMA-R-4.3",
        f"armable={containment.armable}, records_applied={containment.records_applied}",
    )


def killswitch_coverage_phrase(containment: KillSwitchContainment) -> str:
    """The simulation's own coverage, as the probe states it. Always non-empty.

    Carries the probe's `detail` verbatim rather than re-deriving a second version of the
    same sentence: that string already names the fraction, the unresolved agents and the
    default-service-role carve-out, and two surfaces publishing two versions of it would be
    two claims about one account.
    """
    base = (
        f"Simulated iam:SimulatePrincipalPolicy against {containment.roles_probed} of "
        f"{containment.roles_discovered} distinct execution role(s) across "
        f"{containment.agents_discovered} agent(s): {containment.roles_armable} dedicated "
        f"role(s) proven armable, {containment.roles_not_armable} proven NOT armable, "
        f"{containment.roles_undetermined} undetermined."
    )
    if containment.roles_default_service_only:
        base += (
            f" {containment.roles_default_service_only} role(s) are armable ONLY by "
            f"mutating an AWS default service role, which is reported separately and NOT "
            f"counted as armable."
        )
    if containment.armability_detail:
        base += f" Probe detail: {containment.armability_detail}"
    return base


def killswitch_exercise_phrase(containment: KillSwitchContainment) -> str:
    """Whether the switch was ever actually used. Always non-empty.

    THREE OUTCOMES AND THEY MUST STAY APART. An unreadable log is not a never-armed switch,
    a measured zero is, and a non-zero count is an exercise. The first of those is the
    dangerous one: "no record of a containment" reads as "nothing has gone wrong".
    """
    if not containment.exercise_measured:
        return (
            " EXERCISE NOT MEASURED: the durable control-action log did not answer, so "
            "whether this switch has ever been armed is UNKNOWN rather than never. An "
            "unreadable log is not an unused switch."
        )
    if not containment.records_total:
        return (
            " Measured zero: the durable control-action log holds NO containment action of "
            "any kind, so the switch has never been exercised on this deployment. Armable "
            "is not armed, and armed is not drilled."
        )
    floor = ""
    if containment.record_counts_are_floors:
        floor = (
            f" {containment.records_unclassified} of those record(s) carry an outcome the "
            f"feed does not recognise and are counted in none of its buckets, so the "
            f"applied and failed figures here are FLOORS."
        )
    return (
        f" The durable control-action log holds {containment.records_total} containment "
        f"action(s), of which {containment.records_applied} applied or partially applied "
        f"and {containment.records_failed} FAILED - a failed containment means the agent "
        f"was still running.{floor} The log records that the switch was exercised; it does "
        f"not establish that a drill was planned, scoped or reviewed."
    )


# ═════════ HKMA-A-2 — accountability for each deployed A.I. use case ═════════
#
# THE THEME THE STAKEHOLDER NAMED FIRST, AND IT HAD ZERO AUTOMATED COVERAGE. A-2 was stored
# `in-progress` with `auto_detected=False` - another demo seed - while
# `GET /govern/iam/identity-center/accountability` was already publishing a 3-of-3-limb
# measurement that answers the control's resolvability question directly.
#
# THE DISTINCTION THIS ARM EXISTS TO HOLD, and the one it would be easiest to lose: A
# USE-CASE ID IS NOT A NAMED OWNER, AND A DECLARED STRING IS NOT A PERSON. AVA records both
# a business owner and a technical owner per agent (`models/govern_fleet.py`, with A.3's
# attribute names cited inline, and `models/govern_accountability.py` keeping the two apart
# per Annex C(a)). So an owner IS recorded - the answer to "does AVA record an accountable
# person or only an identifier" is that it records a declared owner STRING. What it does not
# have is any evidence that string denotes an accountable human: measured live, 30 of 38
# agents declare a business owner, 0 of those 30 resolve to any identity in the 8-key
# Identity Center directory, and the 30 declarations use only 7 DISTINCT VALUES, which reads
# as role titles rather than people.
#
# So wiring this control converts a seeded `in-progress` into a MEASURED ZERO with a
# published matching method. That is a stronger product story and a weaker compliance story,
# which is the honest pair.
#
# FOUR OF SIX LIMBS ARE NOT MEASURED AND ARE NAMED RATHER THAN OMITTED. A-2 asks for an
# owner who DEFINES that system's authority, for human oversight with RISK-BASED triggers,
# for reviewers with the competence, information, time and AUTHORITY TO STOP, and for
# assurance OBTAINED THROUGH TESTING. None of those is an AWS read. The ladder is capped at
# 0.5 for exactly that reason.
#
# ANCHORED ON BINDING PRINCIPLE 2, NEVER ON ANNEX C(a). C(a)'s "intent-anchored
# accountability" framing states in its own Introduction that it "does not constitute
# specific supervisory requirements at this stage", so building the claim there would be an
# extension past the regulator's own carve-out - the identical weak position the SR 26-2
# episode produced. Principle 2 is binding and gives this control everything it needs.

#: The limbs no directory read returns, stated identically wherever this verdict is published.
ACCOUNTABILITY_SCOPE_NOTE = (
    " SCOPE: this measures whether a DECLARED owner resolves to a real "
    "directory identity. It does not and cannot measure the rest of the "
    "control: that the owner defines the system's authority and scope, that "
    "human oversight carries risk-based intervention triggers, that "
    "reviewers have the competence, information, time and AUTHORITY TO STOP, "
    "or that assurance was obtained through testing. Four of this control's "
    "six limbs are therefore unmeasured, and a resolvable owner would "
    "evidence only the first two. This control can therefore never be passed "
    "from here."
)

VERDICT_ACCOUNTABILITY_NOT_MEASURED = "owner-accountability-not-measured"
VERDICT_ACCOUNTABILITY_UNRESOLVABLE = "owners-declared-none-resolvable"
VERDICT_ACCOUNTABILITY_PARTIALLY_RESOLVABLE = "owners-partially-resolvable"
VERDICT_ACCOUNTABILITY_RESOLVABLE = "owners-resolvable"


class OwnerAccountability(NamedTuple):
    """Declared ownership over the fleet, and whether it resolves to an identity.

    FOUR STATES AGAIN, AND THE SAME RULE AS THE INVENTORY CENSUS. `resolvable` is an agent
    whose declared owner matched a directory identity; `not_resolvable` is one whose owner
    was declared and matched nothing; `unmeasurable` is one whose ownership could not be
    read at all. `unmeasurable` is excluded from the numerator AND the denominator - that is
    the surface's own documented contract - because an agent whose tags could not be read is
    neither a compliant one nor a non-compliant one.

    `distinct_owner_values` is the GRANULARITY check and is the number that makes the
    measured zero legible: 30 declarations drawn from 7 distinct strings is a statement
    about role titles, not about 30 accountable people. It is reported and never graded,
    because a small distinct count is not in itself a control failure.
    """

    fleet_total: int
    declared: int
    resolvable: int
    not_resolvable: int
    unmeasurable: int
    distinct_owner_values: int
    directory_match_keys: int
    technical_owner_declared: Optional[int] = None
    technical_owner_resolvable: Optional[int] = None

    @property
    def measured(self) -> int:
        """Agents whose ownership was established, either way. The honest denominator."""
        return self.resolvable + self.not_resolvable

    @property
    def complete(self) -> bool:
        return self.unmeasurable == 0


def derive_owner_accountability(resp) -> Tuple[Optional[OwnerAccountability], Optional[str]]:
    """Read the A-2 inputs off an `AccountabilityAttributionResponse`.

    Returns `(None, reason)` when the OWNERSHIP limb did not measure, or when the DIRECTORY
    limb did not. Both are required and for different reasons, and dropping either check
    produces a specific wrong answer:

      * ownership unmeasured -> the fleet's declarations were not read, so "0 owners
        declared" would be manufactured from a failed tag read.
      * directory unmeasured -> there is nothing to resolve AGAINST, so every declared
        owner would come back `not_resolvable` and the arm would publish a confident
        measured-zero resolvability failure caused by a missing Identity Center instance.
        That is the subtler of the two and it would look entirely plausible.
    """
    ownership = getattr(resp, "ownership", None)
    directory = getattr(resp, "directory", None)

    if ownership is None or not getattr(ownership, "measured", False):
        return None, _safe(
            getattr(ownership, "note", None) or "fleet ownership was not measured"
        )
    if directory is None or not getattr(directory, "measured", False):
        return None, _safe(
            getattr(directory, "note", None)
            or "the identity directory was not measured, so no declared owner could be "
               "resolved against anything"
        )

    def _int(obj, field: str) -> int:
        """A counter, or 0 when absent. Safe ONLY because the limb reported `measured`.

        The surface's contract is that `measured` licenses reading the counts, and both
        limbs are asserted measured above, so a None here would be a surface bug rather
        than an unread field. Every count that can legitimately be unread is read through
        `getattr(..., None)` instead - see the technical-owner pair below.
        """
        return int(getattr(obj, field, 0) or 0)

    return OwnerAccountability(
        fleet_total=_int(ownership, "fleet_total"),
        declared=_int(ownership, "owner_declared"),
        resolvable=_int(ownership, "owner_resolvable"),
        not_resolvable=_int(ownership, "owner_not_resolvable"),
        unmeasurable=_int(ownership, "owner_unmeasurable"),
        distinct_owner_values=_int(ownership, "distinct_owner_values"),
        directory_match_keys=_int(directory, "match_keys_available"),
        # Reported, not graded, and left Optional: the technical owner is AVA's own
        # separation per Annex C(a) and A-2's accountable owner is the BUSINESS one, so a
        # technical-owner figure must never move this verdict.
        technical_owner_declared=getattr(ownership, "technical_owner_declared", None),
        technical_owner_resolvable=getattr(ownership, "technical_owner_resolvable", None),
    ), None


def owner_accountability_verdict(
    ownership: Optional[OwnerAccountability],
) -> ControlVerdict:
    """Map declared ownership, or its absence, onto a verdict and a confidence.

    0.3 when nothing was measured. 0.3 again, different kind, for a populated fleet none of
    whose agents could be measured - the arithmetic would otherwise read as "0 owners fail
    to resolve", which is the one answer that could support a passing claim. 0.8 for
    declarations none of which resolve: a directly measured shortfall against the control's
    own requirement that an owner be ASSIGNED, not merely typed. 0.5 when some resolve and
    some do not. 0.5 for full resolvability, which is the ceiling because four of six limbs
    stay unmeasured.

    THERE IS DELIBERATELY NO "NO OWNER DECLARED" ARM, and that is a fact about the input
    rather than an omission. The upstream limb puts an agent that declares no owner into
    `unmeasurable`, in the SAME bucket as an agent whose directory read failed - its own
    field description is "No owner declared, OR the directory could not be read" - so this
    derivation cannot tell a measured absence of ownership from an unreadable one, and an
    arm that failed the control on that bucket would be failing it on an unknown. An
    ownerless agent is a different finding (shadow accountability), it is counted by
    `FleetSummary.ownerless`, and `accountability_coverage_phrase` names the ambiguity
    rather than resolving it in either direction.
    """
    if ownership is None:
        return ControlVerdict(VERDICT_ACCOUNTABILITY_NOT_MEASURED, OUTCOME_PARTIAL, 0.3)
    if ownership.fleet_total == 0:
        # No deployed use case, so no owner to assign. Not a failure and not a pass.
        return ControlVerdict(VERDICT_ACCOUNTABILITY_NOT_MEASURED, OUTCOME_PARTIAL, 0.3)
    if ownership.measured == 0:
        return ControlVerdict(VERDICT_ACCOUNTABILITY_NOT_MEASURED, OUTCOME_PARTIAL, 0.3)
    if ownership.resolvable == 0:
        return ControlVerdict(VERDICT_ACCOUNTABILITY_UNRESOLVABLE, OUTCOME_FAIL, 0.8)
    if ownership.not_resolvable or not ownership.complete:
        return ControlVerdict(
            VERDICT_ACCOUNTABILITY_PARTIALLY_RESOLVABLE, OUTCOME_PARTIAL, 0.5
        )
    return _never_pass(
        ControlVerdict(VERDICT_ACCOUNTABILITY_RESOLVABLE, OUTCOME_PARTIAL, 0.5),
        "HKMA-A-2",
        f"fleet_total={ownership.fleet_total}, declared={ownership.declared}, "
        f"resolvable={ownership.resolvable}",
    )


def accountability_method_phrase(ownership: OwnerAccountability) -> str:
    """How the match was attempted, and over what. Always non-empty.

    Carries the METHOD with the number, which on this control is the whole point: "0 of 30
    owners resolve" is alarming and uninterpretable without "matched exactly on username,
    display name, given+family name, email or group name across 8 directory keys, with no
    heuristic linking a role title to a person".
    """
    return (
        f"{ownership.resolvable} of {ownership.measured} agent(s) whose declared business "
        f"owner was READ resolve to an identity in the directory; "
        f"{ownership.not_resolvable} match nothing. Matched EXACTLY on username, display "
        f"name, given+family name, email address or group name across "
        f"{ownership.directory_match_keys} directory key(s) - no heuristic links a role "
        f"title to a person and none is applied, so an owner recorded as a team name "
        f"cannot resolve by construction."
    )


def accountability_coverage_phrase(ownership: OwnerAccountability) -> str:
    """The agents excluded from both sides of the fraction. Empty when there are none.

    STATES THE AMBIGUITY RATHER THAN PICKING A SIDE. The upstream bucket is "no owner
    declared, OR the directory could not be read", so this phrase must not assert either -
    naming it as "declares no owner" would publish a measured absence this read cannot
    establish, and naming it as "unreadable" would hide a real ownership gap.
    """
    if ownership.complete:
        return ""
    return (
        f" Coverage: {ownership.measured} of {ownership.fleet_total} agent(s) had their "
        f"declared ownership actually RESOLVED. The other {ownership.unmeasurable} either "
        f"declare no business owner at all or could not be read against the directory - "
        f"the upstream measurement puts both causes in one bucket and this probe does not "
        f"guess between them. They are excluded from the numerator AND the denominator "
        f"above rather than counted as failures, so the figures are over the resolved "
        f"subset and not over the fleet. An ownerless agent is a separate finding."
    )


def accountability_granularity_phrase(ownership: OwnerAccountability) -> str:
    """The distinct-value count, which is what makes a measured zero legible.

    Reported and never graded. A low distinct count is not itself a control failure - it is
    the evidence that the declared strings are role titles rather than named individuals,
    which is the finding A-2 actually turns on.
    """
    if not ownership.declared:
        return ""
    phrase = (
        f" Ownership is declared at a granularity of {ownership.distinct_owner_values} "
        f"distinct value(s) across {ownership.declared} declaring agent(s)"
    )
    if ownership.distinct_owner_values and ownership.declared > ownership.distinct_owner_values:
        phrase += (
            ", so the declarations name roles or functions rather than that many "
            "individuals. A named FUNCTION can satisfy this control - the business "
            "function behind the agent intent is what the framework expects to be "
            "accountable - but a string that resolves to no identity is not evidence that "
            "any person or function accepted the accountability"
        )
    return phrase + "."


# ═════════ HKMA-R-5.2 — third-party dependency risk ═════════
#
# THE SOLE CARRIER OF THE ENTIRE THIRD-PARTY LIMB, and the likeliest place in this
# framework to overclaim, because the four words the regulator uses are easy to repeat and
# the evidence behind them is not. R.5.2 says, verbatim, that an institution should assess
# "concentration, continuity, substitutability and exit risks".
#
# THREE SURFACES, NOT ONE, AND THAT IS THE WHOLE DESIGN NOTE. The obvious implementation -
# read `GET /govern/models/continuity`, which reports `limbs_measured: 3 of 4` - is WRONG,
# and wrong in a way that looks right. That endpoint's four fields are `serving` /
# `failover` / `substitutability` / `exit_strategy`, and `serving` (region fan-out) and
# `failover` (router fallback) are BOTH the CONTINUITY word. There is no concentration
# field on it at all. So a probe reading only that endpoint would publish CONTINUITY TWICE
# AND CONCENTRATION NEVER, while reporting "3 of 4 limbs measured" - and the endpoint's own
# `limbs_total` field description names concentration, which is how the mistake survives
# inspection. Concentration lives on a different surface entirely,
# `govern_invocations_service.usage_concentration`.
#
# EXIT RISK IS NOT MEASURABLE AND MUST STAY NOT-ASSESSED. `ExitContinuity.measured` is
# hard-wired False: an exit strategy is a contractual artefact in a vendor-management system
# of record, no such system is connected, and no Bedrock or Marketplace Catalog operation
# exposes one. The ceiling here is therefore STRUCTURAL and permanent - never a pass, and
# never a 0 for exit, because 0 would read as "no exit risk".

#: What no AWS read returns for this control, stated identically wherever it is published.
THIRD_PARTY_SCOPE_NOTE = (
    " EXIT RISK IS NOT ASSESSED, AND CANNOT BE FROM AWS. An exit strategy "
    "is a contractual artefact held in a vendor-management system of record; "
    "no such system is connected to this deployment and no Bedrock or "
    "Marketplace Catalog operation exposes one. It is reported as NOT "
    "ASSESSED rather than as zero, because a zero would read as an absence "
    "of exit risk. R.5.2's other requirements are equally unmeasured here: "
    "due diligence actually PERFORMED before selection (an available "
    "compliance report is not a completed review), contractual safeguards "
    "including the audit rights, data-protection, incident-notification and "
    "response-and-recovery minimums the framework lists, and ongoing vendor "
    "performance reviews. Three of the four risks the control enumerates are "
    "measured. This control can therefore never be passed from here."
)

#: The four risks R.5.2 names, in the regulator's own order and wording, with whether this
#: deployment can measure each. Shared so no surface can publish a different count of them,
#: and ordered so "3 of 4" always refers to the same three.
THIRD_PARTY_RISKS = (
    ("concentration", True),
    ("continuity", True),
    ("substitutability", True),
    ("exit", False),
)

VERDICT_THIRD_PARTY_NOT_MEASURED = "third-party-risk-not-measured"
VERDICT_THIRD_PARTY_CONCENTRATED = "vendor-concentration-critical"
VERDICT_THIRD_PARTY_PARTIAL = "third-party-risk-partially-measured"
VERDICT_THIRD_PARTY_DIVERSIFIED = "third-party-risk-measured-no-concentration"


class ThirdPartyRisk(NamedTuple):
    """Three of R.5.2's four risks, each from its own surface, each Optional.

    None MEANS THAT RISK WAS NOT READ, never that it is zero, and the three are kept
    independent so one unreadable surface drops one WORD rather than the whole control.

    `top_share_pct` / `attributed_invocations` are the concentration pair and must travel
    together: a share without its denominator is not a measurement, and this denominator is
    specifically the invocations whose model id RESOLVED to a vendor - not all invocations.

    `multi_region_profiles` and `single_region_profiles` are both FLOORS whenever
    `unmeasurable_profiles` is non-zero, because a profile whose region fan-out could not be
    read is excluded from BOTH. `cross_vendor_fallbacks` is the one that matters for the
    continuity word: a router that falls back to the same vendor has not diversified
    anything.

    `models_with_eol` plus `soonest_eol` is substitutability, and `legacy_models` is its
    sharper half - a LEGACY model is one AWS has already begun retiring.
    """

    top_provider: Optional[str]
    top_share_pct: Optional[float]
    concentration_tier: Optional[str]
    attributed_invocations: Optional[int]
    multi_region_profiles: Optional[int]
    single_region_profiles: Optional[int]
    unmeasurable_profiles: Optional[int]
    routers_total: Optional[int]
    cross_vendor_fallbacks: Optional[int]
    active_models: Optional[int]
    legacy_models: Optional[int]
    models_with_eol: Optional[int]
    soonest_eol: Optional[str]
    artifact_reports: Optional[int]
    artifact_explicit_acceptance: Optional[int]

    @property
    def concentration_measured(self) -> bool:
        return self.top_share_pct is not None and self.attributed_invocations is not None

    @property
    def continuity_measured(self) -> bool:
        return self.multi_region_profiles is not None or self.routers_total is not None

    @property
    def substitutability_measured(self) -> bool:
        return self.active_models is not None

    @property
    def risks_measured(self) -> int:
        """How many of R.5.2's FOUR named risks this read answered. Never more than 3."""
        return sum(
            (
                self.concentration_measured,
                self.continuity_measured,
                self.substitutability_measured,
            )
        )

    @property
    def unmeasured_risk_names(self) -> Tuple[str, ...]:
        """The regulator's words this read did not answer. Always includes `exit`."""
        measured = {
            "concentration": self.concentration_measured,
            "continuity": self.continuity_measured,
            "substitutability": self.substitutability_measured,
            "exit": False,
        }
        return tuple(name for name, _ in THIRD_PARTY_RISKS if not measured[name])


def derive_third_party_risk(
    concentration=None, continuity=None, artifact=None
) -> Tuple[Optional[ThirdPartyRisk], Optional[str]]:
    """Join the three surfaces that answer three of R.5.2's four risks.

    Returns `(None, reason)` only when NONE of the three answered. One unreadable surface
    drops one of the regulator's words and reduces `risks_measured`; it does not silence
    the control, because the words that WERE measured are real findings about the same
    account.

    Each surface is gated on its OWN live/measured flag before any counter is read, for the
    reason the module header gives: a degraded response still carries zero-valued counters
    and they would arithmetic into "0% single-vendor share, 0 legacy models" - a measured
    looking clean bill of health on a control about dependency risk.
    """
    conc_live = concentration is not None and getattr(concentration, "live", False)
    # `rollup_query_measured` is the second gate and it is NOT redundant. The vendor rollup
    # runs a separate Logs Insights query from the one that makes the response live, so a
    # live response can carry an unmeasured rollup - and then every share on it is None
    # while `live` says the surface answered.
    conc_ok = conc_live and bool(
        getattr(concentration, "rollup_query_measured", False)
    )
    cont_live = continuity is not None and getattr(continuity, "live", False)
    art_ok = artifact is not None and getattr(artifact, "status", None) == "measured"

    serving = getattr(continuity, "serving", None) if cont_live else None
    failover = getattr(continuity, "failover", None) if cont_live else None
    subst = getattr(continuity, "substitutability", None) if cont_live else None

    def _limb(limb, field):
        """A counter off a continuity limb, or None when that limb did not measure.

        Gated on the limb's own `measured` flag rather than on the value, because every
        count on these models is Optional and a `0` from an unmeasured limb is
        indistinguishable from a measured zero by truthiness alone.
        """
        if limb is None or not getattr(limb, "measured", False):
            return None
        return getattr(limb, field, None)

    risk = ThirdPartyRisk(
        top_provider=getattr(concentration, "top_provider", None) if conc_ok else None,
        top_share_pct=getattr(concentration, "top_share_pct", None) if conc_ok else None,
        concentration_tier=getattr(concentration, "tier", None) if conc_ok else None,
        attributed_invocations=(
            getattr(concentration, "attributed_invocations", None) if conc_ok else None
        ),
        multi_region_profiles=_limb(serving, "multi_region_profiles"),
        single_region_profiles=_limb(serving, "single_region_profiles"),
        unmeasurable_profiles=_limb(serving, "unmeasurable_profiles"),
        routers_total=_limb(failover, "routers_total"),
        cross_vendor_fallbacks=_limb(failover, "cross_vendor_fallback"),
        active_models=_limb(subst, "active"),
        legacy_models=_limb(subst, "legacy"),
        models_with_eol=_limb(subst, "with_end_of_life_date"),
        soonest_eol=_limb(subst, "soonest_end_of_life_at"),
        artifact_reports=getattr(artifact, "reports", None) if art_ok else None,
        artifact_explicit_acceptance=(
            getattr(artifact, "explicit_acceptance_reports", None) if art_ok else None
        ),
    )

    if risk.risks_measured == 0:
        return None, _safe(
            "none of the vendor-concentration, model-continuity or compliance-report "
            "reads answered, so no third-party risk was assessed"
        )
    return risk, None


def third_party_verdict(risk: Optional[ThirdPartyRisk]) -> ControlVerdict:
    """Map third-party risk, or its absence, onto a verdict and a confidence.

    0.3 when none of the three surfaces answered. 0.75 for a measured CRITICAL-tier vendor
    concentration - a direct, quantified finding against the first word the control names,
    held just below the 0.8 a fully-measured shortfall earns because the due-diligence and
    contractual limbs behind it are unread. 0.4 when fewer than three of the measurable
    risks answered. 0.5 for all three measured without a critical concentration, which is
    the ceiling: exit risk is structurally unmeasurable, so three of four words is the best
    this account can ever do.

    CAPPED AT 0.5 FOR A THREE-OF-FOUR READ, deliberately, and that cap is permanent rather
    than pending an integration.
    """
    if risk is None:
        return ControlVerdict(VERDICT_THIRD_PARTY_NOT_MEASURED, OUTCOME_PARTIAL, 0.3)
    if risk.concentration_tier and str(risk.concentration_tier).lower() == "critical":
        return ControlVerdict(VERDICT_THIRD_PARTY_CONCENTRATED, OUTCOME_FAIL, 0.75)
    if risk.risks_measured < 3:
        return ControlVerdict(VERDICT_THIRD_PARTY_PARTIAL, OUTCOME_PARTIAL, 0.4)
    return _never_pass(
        ControlVerdict(VERDICT_THIRD_PARTY_DIVERSIFIED, OUTCOME_PARTIAL, 0.5),
        "HKMA-R-5.2",
        f"risks_measured={risk.risks_measured}, tier={risk.concentration_tier}",
    )


def third_party_risks_phrase(risk: ThirdPartyRisk) -> str:
    """The four risks NAMED INDIVIDUALLY, each with its own measurement or NOT ASSESSED.

    Names all four of the regulator's words every time, in the regulator's order, including
    the ones that were not measured. That is the point: "3 of 4 limbs measured" is a number
    a reader cannot audit, and three sentences plus an explicit NOT ASSESSED is one they can.
    """
    parts = []

    if risk.concentration_measured:
        tier = f", tier {risk.concentration_tier}" if risk.concentration_tier else ""
        parts.append(
            f"CONCENTRATION: {risk.top_provider} served {risk.top_share_pct}% of the "
            f"{risk.attributed_invocations} invocation(s) whose model id resolved to a "
            f"vendor{tier}. The denominator is attributed invocations, not all invocations"
        )
    else:
        parts.append("CONCENTRATION: NOT ASSESSED - the vendor usage rollup did not answer")

    if risk.continuity_measured:
        clause = []
        if risk.multi_region_profiles is not None:
            floor = ""
            if risk.unmeasurable_profiles:
                floor = (
                    f", with {risk.unmeasurable_profiles} profile(s) whose region fan-out "
                    f"could not be read EXCLUDED from both counts so both are floors"
                )
            clause.append(
                f"{risk.multi_region_profiles} inference profile(s) serve more than one "
                f"region and {risk.single_region_profiles} serve exactly one{floor}"
            )
        if risk.routers_total is not None:
            clause.append(
                f"{risk.cross_vendor_fallbacks} of {risk.routers_total} prompt router(s) "
                f"fall back to a DIFFERENT vendor - a same-vendor fallback diversifies "
                f"nothing and is not counted here"
            )
        parts.append("CONTINUITY: " + "; ".join(clause))
    else:
        parts.append("CONTINUITY: NOT ASSESSED - the model continuity read did not answer")

    if risk.substitutability_measured:
        eol = ""
        if risk.models_with_eol:
            eol = (
                f", {risk.models_with_eol} carry a dated end-of-life"
                + (f" (soonest {risk.soonest_eol})" if risk.soonest_eol else "")
            )
        parts.append(
            f"SUBSTITUTABILITY: {risk.active_models} model(s) are ACTIVE and "
            f"{risk.legacy_models} are LEGACY{eol}. Availability of an alternative model is "
            f"not evidence that a workload could be moved onto it"
        )
    else:
        parts.append(
            "SUBSTITUTABILITY: NOT ASSESSED - the model lifecycle read did not answer"
        )

    parts.append(
        "EXIT: NOT ASSESSED, and not measurable from AWS - see the scope note below"
    )
    return " · ".join(parts) + "."


def third_party_due_diligence_phrase(risk: ThirdPartyRisk) -> str:
    """Compliance reports AVAILABLE, stated as availability and never as diligence.

    The distinction is the entire content of this phrase. 397 AWS Artifact reports being
    downloadable says the provider publishes attestations; it says nothing about whether
    anybody in the institution read one, which is what the control asks.
    """
    if risk.artifact_reports is None:
        return (
            " Provider compliance reporting was NOT read, so whether provider attestations "
            "are even available is unestablished."
        )
    acceptance = ""
    if risk.artifact_explicit_acceptance:
        acceptance = (
            f", {risk.artifact_explicit_acceptance} of which require explicit terms "
            f"acceptance before they can be obtained"
        )
    return (
        f" {risk.artifact_reports} provider compliance report(s) are AVAILABLE to this "
        f"account{acceptance}. Availability is not due diligence: no read here shows that "
        f"any report was retrieved, reviewed or accepted by anyone, so this evidences that "
        f"the provider publishes attestations and nothing about the institution's own "
        f"selection process."
    )
