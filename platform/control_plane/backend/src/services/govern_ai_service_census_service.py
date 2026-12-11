"""One bounded census of the non-Bedrock AWS AI services.

WHY TEN SERVICES AND NOT SIXTEEN
--------------------------------
Sixteen services were on the table. Ten are here. The cut is deliberate and the
reasons are recorded next to the registry below, because "it appeared on a list"
is not a reason to put an AWS call on a demo-visible path.

The ten share one property that makes them a coherent single read: each one is an
AWS MANAGED AI SERVICE whose control plane can be enumerated with a single
unauthenticated-by-telemetry list call. Together they answer exactly one
question — is there any managed AI resource in this region outside Bedrock and
SageMaker — and that question is worth one endpoint, not ten.

Cut, with the reason in each case, in `_EXCLUDED` at the bottom of this module.

WHY THIS IS NOT THE SHADOW-AI DETECTOR
--------------------------------------
AVA's shadow-AI detector reads a CloudWatch metric stream no IaC provisions. Its
zero is a fact about a missing metric stream, which it says outright. These zeros
are facts about the account's control plane, which is a different and much
stronger kind of zero — and the only one that can support a positive claim.

WHAT IT COSTS
-------------
Thirteen list calls, all free, measured at 0.9-3.5s each against a live account
(comprehend:ListEndpoints was the slowest at 3.5s cold). Capped at
`_MAX_READS` and `_DEADLINE_S` with the budget disclosed in `note`, cached for
`_TTL`, and run from a `def` handler on a thread — see the note on
`get_ai_service_census` about why this is not `async def`.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from typing import Callable, Optional

import boto3

from core import region_config
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_ai_census import AiServiceCensusEntry, AiServiceCensusResponse
from services.govern_assurance_reads import (
    READ_DENIED,
    READ_FAILED,
    READ_MEASURED,
    READ_NOT_ENABLED,
    READ_UNMEASURED,
    ReadBudget,
    boto_config,
    census_note,
    classify_read_error,
)

logger = logging.getLogger(__name__)

_TTL = 900           # 15 min — an AI service appearing in an estate is a slow event
_MAX_READS = 16      # hard count cap on the fan-out
_DEADLINE_S = 25.0   # wall-clock deadline; bounds a SLOW account, which a cap cannot
_READ_TIMEOUT = 8

SOURCE = "aws-ai-service-census"


@dataclass(frozen=True)
class _CensusRead:
    """One list call. `api` and `key` were both verified against botocore 1.43.38.

    `key` is the result member the response actually carries, and a WRONG one
    cannot raise — `.get("Items", [])` on a response with no `Items` member yields
    an empty list, so a typo degrades to a confident measured zero. That is the
    exact bug `tests/test_govern_data_source_probe_keys.py` was written for after
    `_p_agentcore_policies` read `items` where ListPolicyEngines returns
    `policyEngines`. Every key below was read out of the installed service model,
    not remembered, and `tests/test_govern_ai_census.py` pins them the same way.
    """

    service: str
    label: str
    api: str
    key: str
    unit: str
    call: Callable[[object], dict]


#: THE REGISTRY. Operation names and result keys verified against the installed
#: botocore (1.43.38) service models on 2026-10-23, not recalled.
#:
#: Two traps caught by that verification, both of which would have shipped a
#: confident wrong number:
#:
#:   * `rekognition:ListProjects` DOES NOT EXIST. Rekognition Custom Labels
#:     projects are enumerated by `DescribeProjects` -> `ProjectDescriptions`.
#:     A `list_projects` call would have raised and been reported as "failed",
#:     i.e. an unmeasured service blamed on the account.
#:   * `polly:ListLexicons` TAKES NO MaxResults — its only input member is
#:     NextToken. Passing a cap raises ParamValidationError, which again reads as
#:     the account's fault.
_CENSUS: tuple[_CensusRead, ...] = (
    _CensusRead(
        "comprehend", "Amazon Comprehend", "comprehend:ListEndpoints",
        "EndpointPropertiesList", "endpoints",
        lambda c: c.list_endpoints(MaxResults=5),
    ),
    _CensusRead(
        "comprehend", "Amazon Comprehend (custom classifiers)",
        "comprehend:ListDocumentClassifiers",
        "DocumentClassifierPropertiesList", "document classifiers",
        lambda c: c.list_document_classifiers(MaxResults=5),
    ),
    _CensusRead(
        "rekognition", "Amazon Rekognition (collections)", "rekognition:ListCollections",
        "CollectionIds", "face collections",
        lambda c: c.list_collections(MaxResults=5),
    ),
    _CensusRead(
        # DescribeProjects, NOT ListProjects — see the registry note above.
        "rekognition", "Amazon Rekognition (custom labels)", "rekognition:DescribeProjects",
        "ProjectDescriptions", "custom-label projects",
        lambda c: c.describe_projects(MaxResults=5),
    ),
    _CensusRead(
        "textract", "Amazon Textract", "textract:ListAdapters",
        "Adapters", "adapters",
        lambda c: c.list_adapters(MaxResults=5),
    ),
    _CensusRead(
        "transcribe", "Amazon Transcribe", "transcribe:ListTranscriptionJobs",
        "TranscriptionJobSummaries", "transcription jobs",
        lambda c: c.list_transcription_jobs(MaxResults=5),
    ),
    _CensusRead(
        "translate", "Amazon Translate", "translate:ListTerminologies",
        "TerminologyPropertiesList", "custom terminologies",
        lambda c: c.list_terminologies(MaxResults=5),
    ),
    _CensusRead(
        # No MaxResults on this operation at all — see the registry note above.
        "polly", "Amazon Polly", "polly:ListLexicons",
        "Lexicons", "lexicons",
        lambda c: c.list_lexicons(),
    ),
    _CensusRead(
        "kendra", "Amazon Kendra", "kendra:ListIndices",
        "IndexConfigurationSummaryItems", "indices",
        lambda c: c.list_indices(MaxResults=5),
    ),
    _CensusRead(
        "personalize", "Amazon Personalize", "personalize:ListDatasetGroups",
        "datasetGroups", "dataset groups",
        lambda c: c.list_dataset_groups(maxResults=5),
    ),
    _CensusRead(
        "forecast", "Amazon Forecast", "forecast:ListPredictors",
        "Predictors", "predictors",
        lambda c: c.list_predictors(MaxResults=5),
    ),
    _CensusRead(
        "forecast", "Amazon Forecast (dataset groups)", "forecast:ListDatasetGroups",
        "DatasetGroups", "dataset groups",
        lambda c: c.list_dataset_groups(MaxResults=5),
    ),
    _CensusRead(
        "qbusiness", "Amazon Q Business", "qbusiness:ListApplications",
        "applications", "applications",
        lambda c: c.list_applications(maxResults=5),
    ),
)

#: Services considered and CUT, with the reason. Kept in code because an
#: undocumented omission is indistinguishable from an oversight, and the next
#: person to read a list of sixteen service names will otherwise add them.
_EXCLUDED: dict[str, str] = {
    "application-signals": (
        "CUT on evidence, not on principle. Measured 20+ services in a 24h window on "
        "this account and NOT ONE is an AI resource: a PetAdoption demo app, "
        "AWSAccelerator CDK custom-resource lambdas, ALBs, an ECS service. Wiring it "
        "into an AI census would re-import someone else's workload graph as if it were "
        "the AI estate - the same defect fixed on 2026-10-23 when the X-Ray service "
        "graph turned out to be someone else's system. It is an observability surface, "
        "not an AI inventory."
    ),
    "ram": (
        "CUT. 0 resource shares measured, and resource sharing is not an AI-estate "
        "signal in either direction: a shared resource is not AI, and an AI resource "
        "need not be shared. GetResourceShares also requires a `resourceOwner`, so "
        "SELF and OTHER-ACCOUNTS are two different questions, neither of which maps to "
        "a Govern control row."
    ),
    "fms": (
        "CUT from the census, KEPT as a data-source probe. Firewall Manager is a "
        "WAF-policy orchestrator - it belongs beside the wafv2 row, not in an AI "
        "inventory. It earns a probe because its live error is a diagnostic one: "
        "AccessDeniedException 'No default admin could be found', which is an "
        "enablement gap wearing a denial's error code. See _NOT_ENABLED_HINTS."
    ),
    "controltower": (
        "CUT from the census, KEPT as a data-source probe. 0 landing zones is a real "
        "org-governance fact, but it is not an AI-estate fact and no Govern control row "
        "consumes it. Probed because its maxResults is min=1 max=1 and botocore does "
        "not enforce integer ranges, so an out-of-range cap returns "
        "BadRequestException - which, mapped to not-enabled, would publish OUR typo as "
        "'Control Tower is not enabled'."
    ),
    "datazone": (
        "CUT from the census, KEPT as a data-source probe. 0 domains is a data-"
        "governance fact that belongs next to the existing data-catalog tiles. Putting "
        "it in the Bedrock-only numerator would WEAKEN that claim: a DataZone domain is "
        "a governance container, not an AI inference resource, so its absence says "
        "nothing about where inference happens."
    ),
    "cleanrooms": (
        "CUT from the census, KEPT as a data-source probe. Same reasoning as datazone - "
        "0 collaborations is a data-sharing fact, not an inference-location fact."
    ),
}


class GovernAiServiceCensusService:
    """Enumerates managed AI resources outside Bedrock, in ONE region."""

    def __init__(self, region: Optional[str] = None) -> None:
        # Governed region, NOT the control-plane region. The tiers fail SILENTLY when
        # swapped: a census pointed at us-east-2 would report the governed fleet's
        # region as empty and be believed, because every call still succeeds.
        self.region = region or region_config.get_governed_regions()[0]
        self._clients: dict[str, object] = {}

    def _client(self, service: str):
        """Per-service client, built once. Construction parses a JSON service model,
        which costs more than the call, and two census rows share a service."""
        existing = self._clients.get(service)
        if existing is not None:
            return existing
        built = aws_clients.client(
            service,
            self.region,
            config=boto_config(read_timeout=_READ_TIMEOUT),
        )
        self._clients[service] = built
        return built

    def get_ai_service_census(self) -> AiServiceCensusResponse:
        """Cached census. Caches only a live result, per the house `get_or_load` rule.

        DELIBERATELY `def`, NOT `async def`, all the way down to the route. boto3 is
        synchronous: an `async def` handler doing a synchronous fan-out blocks the
        single event loop for its whole duration. Measured in this codebase - a 52.7s
        POST pushed a concurrent `/ping` to a timeout - which is the mechanism behind
        the 502 storms where every Govern endpoint failed at once. FastAPI runs a
        `def` handler on a threadpool, so the loop keeps answering.
        """
        result, cached_at = get_or_load(
            f"ai-census:{self.region}", _TTL, self._load, should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            # model_copy, never mutation: ttl_cache hands back the object it still
            # holds, so appending to `note` in place would grow the cached note once
            # per hit for the whole TTL.
            return result.model_copy(
                update={"note": f"{result.note} Cached {int(time.time() - cached_at)}s ago."}
            )
        return result

    def _load(self) -> AiServiceCensusResponse:
        budget = ReadBudget(max_items=_MAX_READS, deadline_seconds=_DEADLINE_S)
        entries: list[AiServiceCensusEntry] = []

        for spec in _CENSUS:
            if not budget.take():
                # UNMEASURED, and `resource_count` stays None. Never 0: this call was
                # not made, and a count of 0 would assert an empty service.
                entries.append(AiServiceCensusEntry(
                    service=spec.service, label=spec.label, api=spec.api, unit=spec.unit,
                    status=READ_UNMEASURED, resource_count=None,
                    note="Not attempted — the census cap or deadline stopped the fan-out first.",
                ))
                continue
            entries.append(self._read_one(spec))

        return self._envelope(entries, budget)

    def _read_one(self, spec: _CensusRead) -> AiServiceCensusEntry:
        try:
            resp = spec.call(self._client(spec.service))
        except Exception as exc:  # noqa: BLE001 - classification is the point
            status, note = classify_read_error(exc)
            logger.info("ai-census %s -> %s", spec.api, status)
            return AiServiceCensusEntry(
                service=spec.service, label=spec.label, api=spec.api, unit=spec.unit,
                status=status, resource_count=None, note=note,
            )

        records = resp.get(spec.key)
        if not isinstance(records, list):
            # The key is missing or is not a list. Reported as FAILED rather than as a
            # zero, because the one thing that must not happen is a wrong result key
            # publishing a confident measured zero (see _CensusRead.key).
            return AiServiceCensusEntry(
                service=spec.service, label=spec.label, api=spec.api, unit=spec.unit,
                status=READ_FAILED, resource_count=None,
                note=(
                    f"{spec.api} answered but carried no '{spec.key}' list member. The "
                    f"result key is wrong or AWS renamed it; reported unmeasured rather "
                    f"than as a zero."
                ),
            )
        return AiServiceCensusEntry(
            service=spec.service, label=spec.label, api=spec.api, unit=spec.unit,
            status=READ_MEASURED, resource_count=len(records),
            note=None if records else f"Reachable, 0 {spec.unit}. A measured zero.",
        )

    def _envelope(
        self, entries: list[AiServiceCensusEntry], budget: ReadBudget
    ) -> AiServiceCensusResponse:
        tally = {s: 0 for s in (
            READ_MEASURED, READ_DENIED, READ_NOT_ENABLED, READ_FAILED, READ_UNMEASURED
        )}
        for e in entries:
            tally[e.status] = tally.get(e.status, 0) + 1

        total = len(entries)
        measured = tally[READ_MEASURED]
        # None, not 0, when nothing was measured — no read happened, so there is no sum.
        found = (
            sum(e.resource_count or 0 for e in entries if e.resource_count is not None)
            if measured else None
        )

        # COMPLETENESS IS REQUIRED. Nine zeros and one denial license "nine services are
        # empty and one is unknown", never "Bedrock-only". An unmeasured service cannot
        # be claimed empty, so this is `measured == total` AND `found == 0`.
        complete = measured == total and total > 0
        bedrock_only = bool(complete and found == 0)

        note = census_note(
            "AI services", measured, total,
            tally[READ_DENIED], tally[READ_NOT_ENABLED], tally[READ_FAILED],
            tally[READ_UNMEASURED],
        )
        disclosure = budget.disclosure()
        if disclosure:
            note = f"{note} {disclosure}"
        note = (
            f"{note} Scope is a SINGLE region ({self.region}); a resource elsewhere is "
            f"invisible to this read."
        )

        establishes: list[str] = []
        if measured:
            zero = [e for e in entries if e.resource_count == 0]
            nonzero = [e for e in entries if (e.resource_count or 0) > 0]
            establishes.append(
                f"{measured} of {total} managed-AI list APIs answered in {self.region}, "
                f"with NO telemetry involved — these are control-plane enumerations, so a "
                f"zero is a fact about the account rather than about a metric stream."
            )
            if zero:
                establishes.append(
                    f"{len(zero)} of the {measured} measured services hold zero resources: "
                    f"{', '.join(sorted({e.label.split(' (')[0] for e in zero}))}."
                )
            if nonzero:
                establishes.append(
                    "Measured resources outside Bedrock: "
                    + "; ".join(f"{e.label} = {e.resource_count} {e.unit}" for e in nonzero)
                    + "."
                )
        if bedrock_only:
            establishes.append(
                f"Every one of the {total} enumerated AI services returned zero, so the "
                f"statement \"no managed AI resource exists outside Bedrock and SageMaker "
                f"in {self.region}\" is MEASURED for these services rather than assumed."
            )

        does_not = [
            "NOT an account-wide claim. One region was read. A Kendra index or a "
            "Comprehend endpoint in any other region is invisible here.",
            "NOT a shadow-AI finding. This enumerates AWS-managed AI services. A "
            "third-party model API called over the internet, an LLM in a container, or a "
            "developer's local assistant leaves no AWS control-plane resource and is "
            "outside this read entirely.",
            "NOT a statement about Bedrock or SageMaker themselves. Those are read by "
            "other surfaces; this census is the complement, and SageMaker is NOT empty "
            "on this account.",
            "NOT usage. A service holding zero resources may still have been invoked — "
            "several of these (Translate, Polly, Comprehend, Textract) have "
            "resource-free synchronous APIs that create nothing to list, so zero "
            "resources does not mean zero calls.",
        ]
        if not complete:
            does_not.append(
                f"NOT a complete census, so NOT grounds for a Bedrock-only claim: "
                f"{total - measured} of {total} services were not measured, and an "
                f"unmeasured service cannot be reported as empty."
            )

        return AiServiceCensusResponse(
            entries=entries,
            services_total=total,
            services_measured=measured,
            services_denied=tally[READ_DENIED],
            services_not_enabled=tally[READ_NOT_ENABLED],
            services_failed=tally[READ_FAILED],
            services_unmeasured=tally[READ_UNMEASURED],
            resources_found=found,
            bedrock_only_supportable=bedrock_only,
            live=measured > 0,
            source=SOURCE,
            note=note,
            establishes=establishes,
            does_not_establish=does_not,
            region=self.region,
            truncated=budget.exhausted,
        )


def excluded_services() -> dict[str, str]:
    """The services considered and cut, with the reason for each. See `_EXCLUDED`."""
    return dict(_EXCLUDED)
