"""Audit posture — the non-repudiation controls actually in place, and AVA's
conformance against the AWS Well-Architected Agentic AI Lens capability AGENTSEC05.

This is the auditor-facing surface, so the shapes here are built around one rule:
a reader must always be able to tell **what was observed** from **what could not be
observed**. Those are different facts and an audit report that conflates them is
worse than no report, because it is unfalsifiable.

That rule shows up in three places in these models:

  * `ControlStatus` carries `cannot_determine` alongside `not_met`. `not_met` means
    "we looked and the control is absent". `cannot_determine` means "we were not
    allowed to look, or the call failed". A permission denial is NEVER `not_met`.
  * every control carries `evidence_source`: the exact AWS API call that produced
    its `evidence`, so an auditor can re-run the measurement independently instead
    of taking AVA's word for it.
  * the conformance step vocabulary adds `not_measurable`, which is a third and
    distinct thing: no AWS API can answer the question at all (e.g. "are standard
    investigation queries documented"). Marking those `cannot_determine` would
    imply a transient failure that retrying or widening IAM could fix.

Nothing in these models carries prompt or completion content. Config and counts only.
Account IDs and ARNs are masked by the service before the response is returned
(see core/security_utils.py) — the invocation-log bucket name in particular embeds
the account ID.

Lens references:
  https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05.html
  https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05-bp01.html
  https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05-bp02.html
"""

from __future__ import annotations

from typing import List, Literal, Optional

from pydantic import BaseModel, Field

#: Status of one measured non-repudiation control.
#:
#:   met               the control is present and the observation proves it
#:   partial           present but incomplete (e.g. one destination of two, one
#:                     region of two, a policy with no deny statement)
#:   not_met           MEASURED ABSENT. The call succeeded and reported absence.
#:   cannot_determine  the call was denied, errored, or the resource it reads could
#:                     not be located. NOT the same claim as not_met.
ControlStatus = Literal["met", "partial", "not_met", "cannot_determine"]

#: Blast radius if the control is absent. Mirrors the lens's own risk levels.
ControlSeverity = Literal["high", "medium", "low"]

#: Status of one AGENTSEC05 implementation step. Superset of ControlStatus, plus:
#:
#:   not_measurable    no AWS API can answer this. The step lives in agent code,
#:                     in a runbook, or in an organizational process. Distinct from
#:                     cannot_determine, which is a measurement that FAILED and
#:                     could succeed on a retry or with wider IAM.
StepStatus = Literal["met", "partial", "not_met", "cannot_determine", "not_measurable"]


class PostureControl(BaseModel):
    """One non-repudiation control, as measured by one or more live AWS reads."""

    id: str = Field(..., description="Stable control id, e.g. 'NR-09'")
    name: str = Field(..., description="What the control is, in auditor language")
    agentsec05_step: str = Field(
        ...,
        description=(
            "The AGENTSEC05 implementation step this control evidences, e.g. 'BP01-9'. "
            "Joins to AgentSec05ConformanceResponse.bp01_steps[].step / bp02_steps[].step."
        ),
    )
    status: ControlStatus
    severity: ControlSeverity
    evidence: str = Field(
        ...,
        description="The concrete observed value — never a judgement, never a prompt or completion",
    )
    evidence_source: str = Field(
        ...,
        description="The exact AWS API call that produced `evidence`, so it can be re-run independently",
    )
    remediation: Optional[str] = Field(
        default=None,
        description="What to change. None when the control is met or when nothing was measured.",
    )


class PostureSummary(BaseModel):
    """Control counts by status. `cannot_determine` is deliberately its own bucket."""

    met: int = 0
    partial: int = 0
    not_met: int = 0
    cannot_determine: int = 0


class NonRepudiationPostureResponse(BaseModel):
    """A live read of the non-repudiation controls in place for the governed estate.

    `live` is False only when NOTHING could be measured (no credentials, every call
    denied). A partial read is still live: the controls that could not be measured
    carry `cannot_determine` individually and `note` states how many.
    """

    controls: List[PostureControl] = Field(default_factory=list)
    summary: PostureSummary = Field(default_factory=PostureSummary)
    live: bool
    source: str
    note: Optional[str] = None


class ConformanceClause(BaseModel):
    """One of the five AGENTSEC05 capability-intent clauses, with its measured status."""

    clause: str
    status: str = Field(..., description="A StepStatus token")
    evidence: str


class ConformanceStep(BaseModel):
    """One AGENTSEC05-BP01 or -BP02 implementation step, with its measured status."""

    step: str = Field(..., description="Step token, e.g. 'BP01-9' or 'BP02-4'")
    title: str = Field(..., description="The step's title, verbatim from the lens")
    status: str = Field(..., description="A StepStatus token")
    evidence: str = Field(..., description="What was observed, or what is missing")
    source: str = Field(
        ...,
        description=(
            "The AWS API call(s) behind `status`. For a not_measurable step this says "
            "instead WHY no call can answer it."
        ),
    )


class HopCoverage(BaseModel):
    """Tracing coverage of one boundary a request crosses in a multi-agent system.

    `coverage` carries a fourth value, "unknown", distinct from "none":

      none     - measured: the boundary exists in this estate and is NOT traced.
                 A finding an auditor can act on.
      unknown  - AVA holds no evidence either way, and no AWS configuration call can
                 settle it. NOT a finding.

    The distinction is the whole point of this surface. Collapsing "we hold no
    evidence" into "it is untraced" manufactures a finding, which on an audit record
    is the same class of defect as manufacturing a pass. Omitting the unmeasurable
    boundaries instead would hide the lens's own top-listed anti-pattern, which is
    also worse. So both are reported, and they are reported as different facts.

    `source` must still name the AWS call behind a measured value, or say why no call
    can answer it. The enum does not excuse a vague `source`.
    """

    hop: str
    coverage: Literal["full", "partial", "none", "unknown"]
    source: str


class AgentSec05ConformanceResponse(BaseModel):
    """AVA's conformance against AGENTSEC05 "Agent observability and non-repudiation".

    `maturity_level` is DERIVED from the measured posture controls, not asserted. It
    is None when nothing could be measured. `maturity_note` names the specific
    measured gaps that block the next level, and names the criteria at that level
    which no API can measure — so a reader can see how much of the verdict rests on
    evidence.
    """

    maturity_level: Optional[int] = Field(
        default=None, description="1-5 on the lens's own maturity scale, or None when unmeasured"
    )
    maturity_note: str
    capability_intent: List[ConformanceClause] = Field(default_factory=list)
    bp01_steps: List[ConformanceStep] = Field(default_factory=list)
    bp02_steps: List[ConformanceStep] = Field(default_factory=list)
    hop_coverage: List[HopCoverage] = Field(default_factory=list)
    live: bool
    source: str
    note: Optional[str] = None
