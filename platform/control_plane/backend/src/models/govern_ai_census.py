"""Models for the AI-service census — enumerating the AI estate without telemetry.

THE PROBLEM THIS SOLVES
-----------------------
AVA's shadow-AI detector reads a CloudWatch `claude_code/session.count` metric
stream that no IaC provisions and that does not exist. It is honest about it —
`live: false`, `source: "cloudwatch-no-telemetry"`, `total_count: 0`, and a note
reading "Zero findings is absence of telemetry, NOT absence of shadow AI" — but
honest about having measured nothing is still having measured nothing.

Ten AWS AI services expose a plain list API. Reading them needs NO telemetry of
any kind: it enumerates AI resources directly out of each service's control
plane. A zero from `kendra:ListIndices` is a fact about the account. A zero from a
metric stream that was never created is a fact about the metric stream.

So this census is the opposite shape of the detector: it can turn "we quietly
assume the estate is Bedrock-only" into a measured statement — but ONLY under a
condition that has to be enforced in code rather than hoped for, which is what
`bedrock_only_supportable` is.

WHY A COUNT AND NOT A BOOLEAN
-----------------------------
Ten independent services cannot be an OR. `ConnectorCensus` in
multicloud_connector_service.py documents the exact failure — six providers
reduced to one boolean, one working connector badging the whole surface live,
five unmeasured ones vanishing — and `AgentCorePostureResponse.categories_measured`
/ `categories_total` is the newer precedent. `live` here is a FLOOR and the
envelope carries the five-way partition.

None VERSUS ZERO
----------------
`resource_count` is None for every entry that is not `measured`. A denied read is
UNMEASURED, not zero, and an unmeasured service can never be claimed empty —
which is why `bedrock_only_supportable` requires a complete census and not merely
a zero total.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field


class AiServiceCensusEntry(BaseModel):
    """One AI service's resource count, or an explicit statement that it is unknown.

    `resource_count` is Optional and the distinction is the whole point:

        None  this service was not measured — denied, not enabled, failed, or the
              cap/deadline stopped the fan-out before reaching it
        0     this service answered and holds no resources of this kind

    A consumer MUST test `is not None`, because a measured 0 is falsy.
    """

    service: str = Field(..., description="boto3 client id, e.g. 'kendra'")
    label: str = Field(..., description="Display name, e.g. 'Amazon Kendra'")
    api: str = Field(..., description="The exact operation called, 'service:Operation'")
    unit: str = Field(..., description="What is being counted, e.g. 'indices'")
    status: str = Field(
        "unmeasured",
        description=(
            "measured | denied | not_enabled | failed | unmeasured. Exactly one per "
            "entry; the five partition `services_total`."
        ),
    )
    resource_count: Optional[int] = Field(
        None, description="Resources found. None unless status is 'measured'. 0 is a RESULT."
    )
    note: Optional[str] = Field(
        None, description="Masked reason when the read did not produce a count."
    )


class AiServiceCensusResponse(BaseModel):
    """A bounded census of the non-Bedrock AWS AI services.

    `live` is a FLOOR — True when at least one service answered — and on its own it
    says nothing useful about coverage. Read `services_measured` /
    `services_total`, which the five status buckets partition exactly:

        services_measured + services_denied + services_not_enabled
          + services_failed + services_unmeasured == services_total

    SCOPE IS ONE REGION. This is a single-region read, and that bounds what the
    census can ever claim. A resource in another region is invisible to it, so
    `bedrock_only_supportable` is a statement about `region`, never about the
    account. The field name is deliberately `..._supportable` rather than
    `bedrock_only`: it answers "may this claim be made", not "is it true".
    """

    entries: List[AiServiceCensusEntry] = Field(default_factory=list)

    services_total: int = Field(0, description="Services attempted. The denominator.")
    services_measured: int = Field(0, description="Services whose list call answered.")
    services_denied: int = Field(0, description="Services refused on authorization — our IAM gap.")
    services_not_enabled: int = Field(0, description="Services never switched on in this account.")
    services_failed: int = Field(0, description="Services that errored for any other reason.")
    services_unmeasured: int = Field(
        0, description="Services the cap or deadline stopped before attempting."
    )

    resources_found: Optional[int] = Field(
        None,
        description=(
            "Total resources across MEASURED services only. None when nothing was "
            "measured — not 0, because no read happened. A FLOOR whenever "
            "`services_measured < services_total`."
        ),
    )

    bedrock_only_supportable: bool = Field(
        False,
        description=(
            "True ONLY when every service in the census was measured AND every one "
            "returned zero. Requires completeness because an unmeasured service cannot "
            "be claimed empty: 9 zeros and 1 denial does not license 'Bedrock-only', it "
            "licenses 'nine services are empty and one is unknown'. Scoped to `region`."
        ),
    )

    live: bool = Field(
        False, description="FLOOR: at least one service answered. NOT a completeness claim."
    )
    source: str = ""
    note: str = ""
    establishes: List[str] = Field(default_factory=list, description="What the census DOES support.")
    does_not_establish: List[str] = Field(
        default_factory=list, description="What a reader must NOT conclude from it."
    )
    region: str = Field("", description="The single region every read was issued in.")
    truncated: bool = Field(
        False, description="A cap or deadline bit, so the counts are floors. Disclosed in `note`."
    )
