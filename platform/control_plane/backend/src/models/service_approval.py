"""Pydantic models for the Service Approval (Service Onboarding) pipeline.

THE USE-CASE ANCHOR, AND WHY THIS FILE GREW A GOVERNANCE VOCABULARY
-------------------------------------------------------------------
`models/govern_use_case_gates.py` records REQ-22 "Service approval granted" as
unmeasurable, and its recorded reason is not a missing store - it is a missing JOIN:

    "AVA does have a service-approval surface - `ServiceApprovalService` /
     `/service-approval` - and it is keyed on a SERVICE SLUG, with no use-case field
     anywhere on the run record."

`scope_use_case_id` on `ServiceApprovalRunCreate` / `ServiceApprovalRun` is that field. It
uses the platform's shared `ScopeUseCaseId` coercion (declared in
`models/govern_operations.py`, with a second copy in `models/business_case.py`; it is NOT
in `core.use_case_scope`, which surprises people) so one malformed id behaves identically
here and on `Incident`, `Change`, `SLATarget`, `ApprovalCondition` and the artefact store:
blank -> None, well-formed -> lowercased, anything else -> ValueError -> 422. A typo is
REFUSED rather than nulled, because a nulled reference reads downstream as "no use case"
and hides the broken pointer permanently.

SPARSE, NOT REQUIRED, and that is a real difference from the artefact store beside it. An
`ArtefactRecord` has no existence apart from its use case - the anchor is its storage key -
so that model refuses None. A service-approval run exists perfectly well without one: the
run is about a SERVICE, and the overwhelming majority of runs in the store today predate
the field. `None` here means "not attributed", which is a fact, and
`core.use_case_scope.scope_item_attrs` keeps it an OMITTED attribute rather than a stored
DynamoDB NULL or an empty string.

THE RELATIONSHIP IS MANY-TO-MANY AND THIS FIELD DOES NOT MODEL THAT
-------------------------------------------------------------------
One approved service serves every use case that calls it, and one use case needs several
services approved. A scalar anchor therefore records only which use case a run was
requested FOR - the provenance of the REQUEST - and never that the use case's service
needs are covered. That restriction is not a shortcut to be fixed later by widening the
field to a list:

  * `scope_use_case_id` is a SCALAR GSI key across the whole platform
    (`scope-use-case-index`). A list-valued attribute cannot key it, so a list here would
    be a fifth, divergent anchor shape rather than the shared one.
  * The claim a list would enable - "every service this use case uses is approved" - is
    not measurable anyway. Nothing in AVA enumerates the services a use case depends on;
    `DeclaredGovernance` carries a model id and regions, not a service inventory. A store
    that could express the stronger claim without being able to evidence it is worse than
    one that cannot express it.

So `UseCaseServiceApprovalResponse.does_not_claim` states the coverage limit on every
response, beside the verdict, rather than leaving it in this docstring.

A COMPLETED RUN IS NOT A GRANTED APPROVAL. THIS IS THE SHARP EDGE
-----------------------------------------------------------------
`RunStatus.COMPLETED` means the eight-phase pipeline finished. The pipeline's own verdict
is one of three values - `APPROVED`, `APPROVED WITH EXCEPTIONS`, `REQUIRES REMEDIATION`
(see `service_approval/plugin/skills/summarize/SKILL.md:329`) - and it is written into
`07-summarize/APPROVAL-REPORT.md`. The run record carries NO verdict field, so a
`REQUIRES REMEDIATION` run and an `APPROVED` run are byte-identical on the row.

Reading `status == completed` as "service approval granted" would therefore reproduce
REQ-22's own recorded `source_defect` - "the service approval is asserted from the approval
stage it is supposed to be evidence for" - through a new mechanism. `parse_report_verdict`
exists so the verdict is READ instead of assumed, and `service_approval_verdict` is
three-valued so a report that could not be read reports UNKNOWN rather than "not granted".
"""

import re
from datetime import datetime
from enum import Enum
from typing import List, Optional, Sequence, Tuple

from pydantic import BaseModel, Field

# IMPORTED, NOT REDECLARED. Three copies of this coercion already exist in the tree
# (`govern_operations`, `business_case`, and the lifecycle module's note about both); this
# module takes the Govern one rather than minting a fourth that could drift, exactly as
# `models/govern_use_case_artefacts.py` and `models/govern_use_case_lifecycle.py` do.
from models.govern_operations import ScopeUseCaseId


PHASE_DEFINITIONS: List[dict] = [
    {"key": "assess",    "label": "Assess",    "phase_dir": "01-assess"},
    {"key": "research",  "label": "Research",  "phase_dir": "02-research"},
    {"key": "validate",  "label": "Validate",  "phase_dir": "03-validate"},
    {"key": "map",       "label": "Map",       "phase_dir": "04-map"},
    {"key": "generate",  "label": "Generate",  "phase_dir": "05-generate"},
    {"key": "test",      "label": "Test",      "phase_dir": "06-test"},
    {"key": "summarize", "label": "Summarize", "phase_dir": "07-summarize"},
    {"key": "evidence",  "label": "Evidence",  "phase_dir": "08-evidence"},
]


class TestingMode(str, Enum):
    SKIP = "skip"
    DRY_RUN = "dry-run"
    FULL_DEPLOY = "full-deploy"


class Framework(str, Enum):
    CCMV4 = "ccmv4"
    NIST_800_53 = "nist"
    CIS = "cis"
    ISO_27001 = "iso"


class RunStatus(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class PhaseStatus(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    COMPLETE = "complete"
    FAILED = "failed"


class PhaseState(BaseModel):
    key: str
    label: str
    status: PhaseStatus = PhaseStatus.PENDING
    file_count: int = 0
    started_at: Optional[datetime] = None
    completed_at: Optional[datetime] = None
    error: Optional[str] = None


#: The one description for the anchor, shared by the request and the record so the two
#: cannot drift into saying different things about the same field.
_SCOPE_FIELD_DESCRIPTION = (
    "Registered use case (`uc-` + 10 lowercase hex) this approval run was requested FOR. "
    "Omitted entirely - never null and never an empty string - when the run is not "
    "attributed to a use case; a sentinel in a join key is a fabricated join. A service "
    "approval is SERVICE-scoped, so this records the provenance of the request and is NOT "
    "a claim that this use case's service needs are covered."
)


class ServiceApprovalRunCreate(BaseModel):
    service: str = Field(min_length=1, max_length=128)
    framework: Framework = Framework.CCMV4
    testing_mode: TestingMode = TestingMode.SKIP
    scope_use_case_id: ScopeUseCaseId = Field(
        default=None, description=_SCOPE_FIELD_DESCRIPTION
    )


class ServiceApprovalRun(BaseModel):
    slug: str
    service: str
    framework: Framework
    testing_mode: TestingMode
    status: RunStatus
    created_at: datetime
    updated_at: datetime
    created_by: Optional[str] = None
    execution_arn: Optional[str] = None
    phases: List[PhaseState] = Field(default_factory=list)
    approval_report_path: Optional[str] = None
    error: Optional[str] = None
    scope_use_case_id: ScopeUseCaseId = Field(
        default=None, description=_SCOPE_FIELD_DESCRIPTION
    )


class FileEntry(BaseModel):
    path: str
    size: int
    modified_at: datetime


class FileGroup(BaseModel):
    name: str
    files: List[FileEntry]


class FileTree(BaseModel):
    slug: str
    phase: str
    groups: List[FileGroup]


class FileContent(BaseModel):
    path: str
    size: int
    content: str
    encoding: str = "utf-8"
    language: Optional[str] = None


def default_phases() -> List[PhaseState]:
    return [
        PhaseState(key=p["key"], label=p["label"], status=PhaseStatus.PENDING, file_count=0)
        for p in PHASE_DEFINITIONS
    ]


# ═══════════════════════════════════════════════════════════════════════════════════════
# THE GATE-FACING READ: what the store can say about one use case
# ═══════════════════════════════════════════════════════════════════════════════════════

#: Where the approval report lives when the run never recorded a path for it.
#:
#: NEEDED RATHER THAN TIDY. `_refresh_phase_counts` discovers this path on a `get_run` and
#: mutates the in-memory object, but `get_run` does NOT re-save, so a real AgentCore run can
#: sit in DynamoDB with `approval_report_path = null` forever while the object exists in S3.
#: A reader that trusted the stored field alone would call that run "no report produced",
#: which is a measured non-grant built on an unsaved field.
CANONICAL_APPROVAL_REPORT_PATH = "07-summarize/APPROVAL-REPORT.md"


class ReportVerdict(str, Enum):
    """The pipeline's OWN verdict, as written into the approval report.

    These three values are the pipeline's, not AVA's - `summarize/SKILL.md` emits
    `Verdict: <APPROVED|APPROVED WITH EXCEPTIONS|REQUIRES REMEDIATION>` - and they are
    reproduced rather than collapsed to a boolean because the middle one is a different
    fact from both neighbours: an approval that carries open exceptions is an approval with
    obligations attached, and the obligations belong in the approval-CONDITIONS store, not
    in a flattened yes.
    """

    APPROVED = "approved"
    APPROVED_WITH_EXCEPTIONS = "approved-with-exceptions"
    REQUIRES_REMEDIATION = "requires-remediation"


#: The verdicts that count as the approval having been GRANTED.
#:
#: A POLICY CHOICE, MADE HERE AND VISIBLE, rather than left implicit in a comparison.
#: `APPROVED WITH EXCEPTIONS` is an approval in the pipeline's own vocabulary - the
#: exceptions are recorded obligations, which is what `REQUIRES REMEDIATION` is not - so it
#: grants. It is counted separately on the response and named in the note, so a gate or a
#: reviewer that disagrees can see exactly which runs the verdict rests on instead of having
#: to re-derive the set.
GRANTING_REPORT_VERDICTS = frozenset(
    {ReportVerdict.APPROVED, ReportVerdict.APPROVED_WITH_EXCEPTIONS}
)

#: Verdict phrase -> value, LONGEST FIRST.
#:
#: THE ORDER IS LOAD-BEARING. "APPROVED WITH EXCEPTIONS" starts with "APPROVED", so a
#: shortest-first or dict-ordered scan matches the weaker phrase and silently promotes an
#: exception-bearing approval to a clean one. Tested by mutation: reversing this tuple goes
#: red.
_VERDICT_PHRASES: Tuple[Tuple[str, ReportVerdict], ...] = (
    ("approved with exceptions", ReportVerdict.APPROVED_WITH_EXCEPTIONS),
    ("requires remediation", ReportVerdict.REQUIRES_REMEDIATION),
    ("approved", ReportVerdict.APPROVED),
)

#: `**Verdict:** APPROVED`, `Verdict: APPROVED`, `- **Verdict**: APPROVED`. Markdown
#: emphasis and list markers are stripped because the report is written by a generative
#: pipeline from a skill template and its exact decoration is not a contract.
_VERDICT_LINE_RE = re.compile(
    r"^[\s>*_\-]*verdict[\s*_]*:[\s*_]*(?P<value>.+?)[\s*_]*$",
    re.IGNORECASE | re.MULTILINE,
)


def parse_report_verdict(text: Optional[str]) -> Optional[ReportVerdict]:
    """The report's own verdict, or None when this code cannot establish one.

    NONE IS NOT A NEGATIVE. It means the verdict was not established - an empty report, a
    truncated one, a template placeholder, a phrase this code does not recognise. Every
    caller must map it to UNKNOWN rather than to "not granted": a verdict line nobody could
    read is an unreadable control, and reporting it as a withheld approval manufactures a
    governance finding out of a formatting change.

    The FIRST recognisable verdict line wins. The report has one `## Verdict` section; a
    later line mentioning a verdict is prose about the sections above it, and scanning to
    the end would let a sentence in the appendix overwrite the decision.
    """
    if not text:
        return None
    for match in _VERDICT_LINE_RE.finditer(text):
        value = (match.group("value") or "").strip().strip("`").lower()
        if not value:
            continue
        for phrase, verdict in _VERDICT_PHRASES:
            if value.startswith(phrase):
                return verdict
    return None


# ── how the report read went ───────────────────────────────────────────────────────────
#
# Five values, and the split that matters is between the two MEASURED ones and the three
# that are not. `NO_REPORT` and `NOT_APPLICABLE` are facts about the run; `UNREADABLE`,
# `UNPARSEABLE` and `NOT_ATTEMPTED` are facts about our read, and a verdict may never be
# derived from them. This is the same measured/unmeasured partition
# `core.use_case_scope.SCOPE_TAGS_MEASURED_SOURCES` draws over tag reads, for the same
# reason: collapsing the two halves turns an outage into a control failure.
REPORT_SOURCE_S3 = "s3"                      # bytes read from the artifact bucket
REPORT_SOURCE_LOCAL = "local"                # bytes read from the local artifact root
REPORT_SOURCE_NO_REPORT = "no-report"        # run completed, no report object exists
REPORT_SOURCE_NOT_APPLICABLE = "not-applicable"  # run never completed; nothing to read
REPORT_SOURCE_UNREADABLE = "unreadable"      # the fetch failed, or no artifact store exists
REPORT_SOURCE_UNPARSEABLE = "unparseable"    # bytes read, no verdict line recognised
REPORT_SOURCE_NOT_ATTEMPTED = "not-attempted"  # read budget exhausted before this run

#: Report-read outcomes under which a verdict of "not granted" is HONEST for that run.
#: Anything outside this set leaves the run's outcome UNKNOWN, and one unknown run is
#: enough to make the whole use case's verdict unknown - see `service_approval_verdict`.
REPORT_MEASURED_SOURCES = frozenset(
    {
        REPORT_SOURCE_S3,
        REPORT_SOURCE_LOCAL,
        REPORT_SOURCE_NO_REPORT,
        REPORT_SOURCE_NOT_APPLICABLE,
    }
)


class AttributedServiceApprovalRun(BaseModel):
    """One service-approval run attributed to a use case, with its report verdict resolved.

    Deliberately NOT the whole `ServiceApprovalRun`: the phase array and the execution
    handle are pipeline mechanics, and a gate reading them would start inferring an outcome
    from phase counts, which is the assumption this module exists to remove.
    """

    slug: str
    service: str
    framework: Framework
    status: RunStatus
    created_at: datetime
    updated_at: datetime
    approval_report_path: Optional[str] = Field(
        default=None,
        description=(
            "The report path, as resolved for the read. May be the canonical path even when "
            "the stored row carried none - see CANONICAL_APPROVAL_REPORT_PATH."
        ),
    )
    report_verdict: Optional[ReportVerdict] = Field(
        default=None,
        description=(
            "The verdict READ out of the approval report. Null whenever it could not be "
            "established, which is never the same claim as a verdict of not-approved."
        ),
    )
    report_source: str = Field(
        description=(
            "How the report read went. One of REPORT_SOURCE_*; only the four in "
            "REPORT_MEASURED_SOURCES permit a negative conclusion about this run."
        )
    )
    report_note: Optional[str] = Field(
        default=None,
        description="Set whenever the verdict could not be read; names the concrete reason.",
    )

    @property
    def granted(self) -> bool:
        """True only when a verdict was READ and it grants. Never inferred from `status`."""
        return self.report_verdict in GRANTING_REPORT_VERDICTS

    @property
    def outcome_measured(self) -> bool:
        """True when this run's outcome is established, whatever it turned out to be."""
        return self.report_source in REPORT_MEASURED_SOURCES


class ServiceApprovalVerdict(str, Enum):
    """THREE-VALUED, and the third value is the reason this is not a bool.

    * `granted`     - the store was read and at least one CURRENT attributed run carries a
                      granting verdict read out of its own approval report.
    * `not-granted` - the store was read, every current attributed run's outcome was
                      established, and none of them grants. A MEASURED absence.
    * `unknown`     - nothing was measured: the run store could not be read, the anchor was
                      malformed, the read was incomplete, or an otherwise-completed run's
                      report could not be read or parsed.

    THE GATE MAPPING, stated here so the gate table does not have to invent it:
    `granted` -> met, `not-granted` -> UNMET (measured), `unknown` -> UNMEASURABLE.
    Collapsing `unknown` into `not-granted` reports an S3 permission error as a use case
    that was refused its service approval, which is a control finding manufactured out of
    an outage and is indistinguishable from the real thing by inspection.
    """

    GRANTED = "granted"
    NOT_GRANTED = "not-granted"
    UNKNOWN = "unknown"


def service_approval_verdict(
    current_runs: Sequence[AttributedServiceApprovalRun], *, read_usable: bool
) -> ServiceApprovalVerdict:
    """The three-valued verdict over one use case's CURRENT runs. Pure, so it is testable.

    `current_runs` is the newest run PER SERVICE, not every run. The reason is the same one
    `govern_use_case_artefacts` gives for reading the current record alone: a service that
    was approved and then re-assessed as `REQUIRES REMEDIATION` must not stay granted on the
    strength of the older run, and a use case whose service was re-approved three times is
    not three times as approved.

    `read_usable` is REQUIRED and keyword-only. It is false for an unreadable store and
    also for an INCOMPLETE one, because an unread page can hold a newer run for a service
    that supersedes the grant this function can see - so a truncated read cannot establish
    `granted` either, and the asymmetry an existential claim would normally allow does not
    apply. Keyword-only so it can never be passed positionally into the runs slot.

    THE ORDER OF THE ARMS IS THE WHOLE FUNCTION. `read_usable` first, then any grant, then
    any unmeasured outcome, and only then the negative. Moving the negative ahead of the
    unmeasured arm is the defect this signature exists to prevent.
    """
    if not read_usable:
        return ServiceApprovalVerdict.UNKNOWN
    if any(run.granted for run in current_runs):
        return ServiceApprovalVerdict.GRANTED
    if any(not run.outcome_measured for run in current_runs):
        return ServiceApprovalVerdict.UNKNOWN
    return ServiceApprovalVerdict.NOT_GRANTED


class UseCaseServiceApprovalResponse(BaseModel):
    """What the service-approval store can say about ONE use case. The gate-facing shape.

    `verdict` is the only field a gate must read. `claim` and `does_not_claim` travel WITH
    it rather than living in a docstring, for the reason `ArtefactSignal` states: a verdict
    of `granted` rendered alone reads as "this control is in place", while the same verdict
    rendered beside "one service was approved; AVA does not know which services this use
    case uses" reads as what it is.

    `unattributed_total` AND `store_total` ARE ALWAYS CARRIED, even on a `not-granted`
    verdict, because every per-use-case figure here is a fraction of a store whose rows are
    mostly unattributed. `infrastructure/modules/dynamodb/main.tf` states the rule this
    surface inherits: a count derived from the scope attribute "must be labelled as a count
    of attributed rows and must publish the unattributed remainder beside it ... Rendering
    '0 incidents' for an initiative that has sixteen is worse than rendering nothing."
    """

    use_case_id: str
    verdict: ServiceApprovalVerdict
    runs: List[AttributedServiceApprovalRun] = Field(
        default_factory=list,
        description=(
            "The CURRENT run per service attributed to this use case, newest first. "
            "Superseded runs for the same service are excluded from the verdict and from "
            "this list; `superseded_count` says how many there were."
        ),
    )
    superseded_count: int = Field(
        default=0,
        description=(
            "Attributed runs that an later run for the SAME service replaced. Counted "
            "rather than listed so a reader can see that re-assessment happened without the "
            "verdict accumulating credit for it."
        ),
    )
    attributed_total: int = Field(
        default=0, description="Every run attributed to this use case, superseded included."
    )
    granted_total: int = 0
    approved_with_exceptions_total: int = Field(
        default=0,
        description=(
            "Of `granted_total`, the runs whose report verdict is APPROVED WITH EXCEPTIONS. "
            "Counted separately because the exceptions are open obligations, and a reviewer "
            "who reads this grant differently needs to see which runs it rests on."
        ),
    )
    not_granted_total: int = 0
    unmeasured_total: int = Field(
        default=0,
        description=(
            "Current runs whose outcome could not be established. Any non-zero value forces "
            "the verdict to `unknown`."
        ),
    )
    unattributed_total: int = Field(
        default=0,
        description=(
            "Runs store-wide carrying no use-case attribution at all. Makes every zero "
            "above a FLOOR: any of them could be about this use case."
        ),
    )
    store_total: int = Field(default=0, description="Runs read store-wide. The denominator.")
    unparseable: int = Field(
        default=0,
        description=(
            "Stored rows this code could not parse. A dropped row LOWERS the attributed "
            "count, which reads as 'no approval', so a non-zero value makes the read "
            "unusable rather than merely noted."
        ),
    )
    truncated: bool = Field(
        default=False,
        description=(
            "The store read stopped with rows outstanding. Forces `unknown`: an unread page "
            "can hold a newer run that supersedes a grant this read can see."
        ),
    )
    live: bool = Field(
        description=(
            "Whether the READ happened against a durable store, not whether any run was "
            "found. False for an in-memory store and for a failed read; `source` says which."
        )
    )
    source: str = Field(description="dynamodb | memory | unavailable | invalid-id")
    claim: str = Field(
        description="Exactly what this response asserts. Never more than the store supports."
    )
    does_not_claim: str = Field(
        description=(
            "Exactly what it does NOT assert. Required rather than optional: a verdict "
            "without this field is the one that gets rendered as a passing control."
        )
    )
    note: Optional[str] = None
