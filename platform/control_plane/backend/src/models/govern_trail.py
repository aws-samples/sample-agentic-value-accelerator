"""Govern Trail — real CloudTrail activity for AI services, read-through.

Source of truth: cloudtrail:LookupEvents. Surfaces recent AI-service API activity
(Bedrock, SageMaker) as an audit-trail signal — who invoked what, when, and
whether it errored. Complements the guardrail-intervention audit bridge and the
CloudWatch invocation metrics.

Honest live/source/note flags, graceful live=False fallback.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field


class TrailEvent(BaseModel):
    """One CloudTrail event, trimmed to the audit-trail fields."""

    event_id: str
    event_name: str = Field(..., description="e.g. 'InvokeModelWithResponseStream'")
    event_source: str = Field(..., description="e.g. 'bedrock.amazonaws.com'")
    event_time: Optional[str] = None
    username: Optional[str] = Field(default=None, description="Invoking identity, if present")
    error_code: Optional[str] = Field(default=None, description="Present only when the call errored")


class TrailResponse(BaseModel):
    """Recent AI-service CloudTrail activity + a small roll-up."""

    events: List[TrailEvent] = Field(default_factory=list)
    total: int = 0
    by_source: dict = Field(default_factory=dict, description="event_source -> count")
    errors: int = Field(0, description="Events carrying an error code")
    window_hours: int = 24
    live: bool
    source: str
    note: Optional[str] = None


class AiCaller(BaseModel):
    """A distinct identity observed invoking AI services in CloudTrail.

    A shadow-AI SIGNAL, not a verdict: an identity calling Bedrock/SageMaker that
    isn't a known governed agent is a candidate for review. Whether it's truly
    "shadow" depends on how complete the governed registry is.
    """

    identity: str = Field(..., description="Invoking identity (username or role ARN tail)")
    event_count: int = 0
    sources: List[str] = Field(default_factory=list, description="Distinct event sources, e.g. bedrock/sagemaker")
    top_actions: List[str] = Field(default_factory=list, description="Most frequent event names")
    last_seen: Optional[str] = None
    #: TRI-STATE AS OF 2026-12-01, and it was a hardcoded `False` before.
    #:
    #: `None` means NOBODY HAS CLASSIFIED this identity - not that it failed to match. The
    #: distinction is the entire point: `False` is a measured "this is not a governed agent",
    #: and no code in this platform has ever produced that measurement.
    recognized: Optional[bool] = Field(
        None,
        description=(
            "True if the identity matches a known governed agent; False if it measurably "
            "does not; None if NOBODY HAS CLASSIFIED IT. None is the only value this "
            "platform currently produces - no recognition logic exists on either side."
        ),
    )


class AiCallersResponse(BaseModel):
    """Distinct AI-service callers from CloudTrail. CLASSIFICATION IS NOT IMPLEMENTED.

    Honest framing: unrecognized != malicious. This is an anomaly/coverage signal -
    identities using AI that the governed registry doesn't know about.

    AND THE CLASSIFICATION IT DESCRIBES DOES NOT EXIST, corrected 2026-12-01. The service
    set `recognized=False` on every caller and then published
    `unrecognized=len(callers)`, so **`unrecognized` was arithmetically identical to
    `total_callers` on every possible response** - a field that could never show a smaller
    number, rendered on the command centre as a 2xl AMBER figure labelled "unrecognized AI
    callers". A reader saw a finding where there was only a count with a frightening label.

    THE HAND-OFF IT RELIED ON NEVER HAPPENED. `_fetch_ai_callers`'s docstring explained the
    `False` as deliberate - "the caller (frontend) marks identities that match a governed
    agent, since the registry lives on that side." Measured: no frontend code assigns
    `recognized` anywhere. The two live references read it; the only assignments are in the
    data-lineage hook, which is a different field of the same name. So the default reached
    the screen unmodified and was never corrected by anyone.
    """

    callers: List[AiCaller] = Field(default_factory=list)
    total_callers: int = 0
    #: NONE, NOT ZERO, and not a count either - see the class docstring. `None` is this
    #: platform's established signal for "not measured" (`unprotected`, `total_blocked`,
    #: `pct_compliant` are all null for the same reason), and the command centre already
    #: renders null as an em dash, so publishing the truth needs no UI change.
    #:
    #: A ZERO HERE WOULD BE WORSE THAN THE OLD BUG. It would assert that every caller IS
    #: recognised, which is equally unmeasured and reads as reassurance instead of alarm.
    #: The fix for a fabricated number is not the opposite fabrication.
    unrecognized: Optional[int] = Field(
        None,
        description=(
            "Callers measurably not matched to a governed agent. None means NO "
            "CLASSIFICATION WAS PERFORMED - the only state this platform currently "
            "produces. Never inferred from total_callers."
        ),
    )
    window_hours: int = 24
    live: bool
    source: str
    note: Optional[str] = None
