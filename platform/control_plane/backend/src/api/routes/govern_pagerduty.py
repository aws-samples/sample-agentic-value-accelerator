"""Govern PagerDuty — on-call, incidents and schedules from a real paging provider.

AI Ops has printed `source: "pagerduty"` on its on-call models since they were written
while the only thing behind it was a `PAGERDUTY_API_KEY` environment variable read inside
`govern_operations_service`. These endpoints are the actual integration: credentials in
AWS Secrets Manager, PagerDuty REST API v2, and the three measured states every connector
in this platform reports.

Every response carries the honest triple (`live` / `source` / `note`) and follows the
convention `GovernOperationsService._store_provenance` set, which the frontend's
`classifyRead` mirrors:

    not configured   live=false, source="not-configured"   nothing was asked
    refused          live=false, source="pagerduty"        PagerDuty was asked and refused
    connected        live=true                             including a MEASURED zero

In an account with no PagerDuty token these all report the first state. That is correct
and is the expected reading here — it is deliberately not softened into an empty
"connected" answer, because "nobody is on call" and "we never asked" demand opposite UI
treatment.

`GET /oncall` returns `shifts_defined: null`, always. See
`PagerDutyConnector.get_oncall` — PagerDuty answers for the current shift only, so there
is no rotation count to report, and 0 would assert that no rotation exists. `GET
/schedules` is the read that answers that question.

Router registration mirrors `govern_euc.py`: the prefix here carries no `/api/v1`, which
`main.py` adds from `settings.API_PREFIX`.
"""

import logging
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from core import region_scope
from core.rbac import Role, require_role
from models.govern_operations import CurrentOnCallResponse
from services.govern_pagerduty_service import (
    DEFAULT_WINDOW_DAYS,
    MAX_WINDOW_DAYS,
    MIN_WINDOW_DAYS,
    GovernPagerDutyService,
    InvalidPagerDutyRegionError,
    InvalidPagerDutyTokenError,
    PagerDutySchedulesResponse,
)
from services.multicloud_connector_service import (
    ConnectorStatus,
    MultiCloudIncidentFeed,
    TestConnectionResult,
    get_multicloud_service,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/pagerduty", tags=["govern-pagerduty"])

# PagerDuty is a global SaaS reached over two fixed API hosts, and the only regional thing
# in this surface is where the credential secret lives. So region has no meaning for these
# reads, which is exactly what CONTROL_PLANE declares - nothing here is a view of governed
# AWS resources that could be fanned out across regions.
REGION_SCOPE = region_scope.declare(
    "govern_pagerduty", region_scope.CONTROL_PLANE, prefix="/govern/pagerduty"
)

_svc: Optional[GovernPagerDutyService] = None


def get_service() -> GovernPagerDutyService:
    """The PagerDuty service singleton, pinned to the region the connector secrets live in.

    Deliberately NOT `settings.AWS_REGION`. Every other `ava/connectors/*` secret is
    written and read through `MultiCloudConnectorService`'s own region, which defaults to
    us-east-1, and that is a measured fact rather than a preference: the note on
    `_connector_secrets_region` in api/routes/multicloud.py records that
    `ava/connectors/azure` exists in us-east-1 and does not exist in us-east-2, while the
    control-plane `AWS_REGION` here is us-east-2. Resolving this through AWS_REGION would
    put `ava/connectors/pagerduty` in a different region from its six siblings - written by
    POST /configure into one region and, if that default ever changed, looked for in
    another.

    So this asks the same single decider the multi-cloud connectors ask - the service
    singleton's own `region`, which is what `_connector_secrets_region()` resolves too -
    rather than restating a literal that would then be a second place to keep in step.
    """
    global _svc
    if _svc is None:
        _svc = GovernPagerDutyService(region=get_multicloud_service().region)
    return _svc


class ConfigurePagerDutyRequest(BaseModel):
    """Credentials for the PagerDuty connector.

    Only two fields, and no base URL: PagerDuty's two API hosts are fixed literals in the
    service module and `service_region` selects one. A connector that accepted an arbitrary
    host would let this platform be configured to POST a bearer token anywhere, for no
    functional gain - see the service module's docstring.
    """

    api_token: str = Field(
        ...,
        description=(
            "PagerDuty REST API token. Written into an Authorization header, so it must be "
            "a single line of printable ASCII; it is never logged or returned."
        ),
    )
    service_region: Optional[str] = Field(
        None,
        description=(
            "PagerDuty API service region: 'us' or 'eu'. Leave unset for 'us', which is "
            "PagerDuty's default. An EU-provisioned account MUST set 'eu' - its token is a "
            "401 on the US host, which would be reported as a rejected credential."
        ),
    )


def _reject_config(exc: Exception) -> HTTPException:
    """Turn rejected PagerDuty configuration into a 400 that names the grammar.

    Both exception messages state what is required and never quote the rejected value. For
    the token that is not a nicety: the rejected value IS the credential, so it is absent
    from the response AND from every log line - unlike a connector identifier, which
    `_url_path_credential` logs because an operator cannot fix a value nobody will name.
    A token needs no such naming: the only way to fail the check is to have pasted
    something that is not a token.
    """
    logger.warning("Rejected PagerDuty configuration: %s", type(exc).__name__)
    return HTTPException(status_code=400, detail=str(exc))


@router.get("/status", response_model=ConnectorStatus)
def get_status(_=Depends(require_role(Role.VIEWER))):
    """Whether PagerDuty is configured, and whether it actually authenticates.

    `configured` and `connected` answer two different questions and must not be collapsed:
    `configured` means a token is stored (presence, measurable without touching PagerDuty),
    `connected` means PagerDuty accepted it. `auth_state` carries the measured verdict -
    "unknown" | "ok" | "rejected" | "unavailable" | "incomplete" - so the UI never has to
    infer one.

    Deliberately NOT part of `GET /govern/multicloud/status`: that census answers for six
    providers of agent inventory and cloud spend, and folding a paging provider into its
    denominator would change what "0 of 6 connected" means.
    """
    return get_service().status()


@router.get("/oncall", response_model=CurrentOnCallResponse)
def get_oncall(_=Depends(require_role(Role.VIEWER))):
    """Who is on call in PagerDuty right now.

    `primary` is the lowest escalation level PagerDuty reports and `secondary` the next
    distinct one above it, sorted rather than taken in payload order.

    `shifts_defined` is ALWAYS null here. PagerDuty's /oncalls answers for the shift
    covering now and is not asked how many rotations exist, so there is no count to report;
    0 would assert "no rotation was ever defined", which the UI treats as the not-an-
    incident case and would use to silence a genuine coverage gap. Read `/schedules` for
    the rotation count.

    An empty answer under `live: true` is a measured zero - PagerDuty responded and nobody
    is on call. Under `live: false` nothing was measured. Render those differently.
    """
    return get_service().get_oncall()


@router.get("/incidents", response_model=MultiCloudIncidentFeed)
def get_incidents(
    days: int = Query(
        default=DEFAULT_WINDOW_DAYS,
        ge=MIN_WINDOW_DAYS,
        le=MAX_WINDOW_DAYS,
        description=(
            "Window in days. Capped at 180 because PagerDuty refuses an /incidents range "
            "wider than six months."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """PagerDuty incidents created in the last `days` days.

    Rows are the Operations store's own `Incident` type inside the same feed envelope the
    ServiceNow ITSM read uses, so a caller can concatenate PagerDuty, ServiceNow and the
    store's own incidents without a new frontend type.

    Two mapping facts worth knowing before reading a severity off this: an account with
    PagerDuty's priorities feature enabled maps P1..P5 onto sev1..sev4, and an account
    WITHOUT it gets `sev3` - the enum's own default - with the raw `urgency` preserved in
    `tags` as `pd-urgency:high|low`. urgency is not force-mapped onto a severity band
    because it is a two-value routing flag, and turning `high` into sev1 would invent an
    emergency PagerDuty never asserted.

    The read is capped at one page of 100. A full page says so in `note`, and the count is
    then a floor rather than a total.
    """
    return get_service().get_incidents(days=days)


@router.get("/schedules", response_model=PagerDutySchedulesResponse)
def get_schedules(_=Depends(require_role(Role.VIEWER))):
    """The on-call rotations defined in PagerDuty.

    This is the read that answers what `/oncall` refuses to guess at. `total == 0` with
    `live: true` means PagerDuty was asked and has no schedule defined, so nobody being on
    call is expected rather than a coverage gap. `live: false` means it was not asked or
    refused, and the count is unknown - not zero.
    """
    return get_service().get_schedules()


@router.post("/test", response_model=TestConnectionResult)
def test_connection(_=Depends(require_role(Role.OPERATOR))):
    """Measure the stored PagerDuty credentials right now.

    Re-reads the secret and drops any cool-off first, so a token repaired seconds ago is
    the one being tested rather than the verdict cached from the old one. Reports
    PagerDuty's account abilities on success, because whether `priorities` is enabled
    decides if `/incidents` can band a severity at all.
    """
    return get_service().test_connection()


@router.post("/configure", response_model=dict)
def configure(
    request: ConfigurePagerDutyRequest,
    _=Depends(require_role(Role.ADMIN)),
):
    """Store PagerDuty credentials in AWS Secrets Manager (`ava/connectors/pagerduty`).

    Admin-only: this writes a credential. The token is validated for shape BEFORE the write
    so malformed config is never stored, and validated again at every use - a secret edited
    straight into the Secrets Manager console never passes through here.

    The response says what was written and never echoes the token back.
    """
    try:
        result = get_service().configure(
            api_token=request.api_token, service_region=request.service_region
        )
    except (InvalidPagerDutyTokenError, InvalidPagerDutyRegionError) as e:
        raise _reject_config(e)

    if not result.saved:
        # The service logs the boto3 error; the caller gets the outcome without the
        # account-specific detail.
        raise HTTPException(
            status_code=500,
            detail="Could not write the PagerDuty credentials to AWS Secrets Manager.",
        )
    return {
        "saved": True,
        # None rather than true/false: both PagerDuty API hosts are fixed literals in this
        # platform, so there is no caller-supplied URL whose reachability this write could
        # have measured. Reporting either would be an invention.
        "url_verified": result.url_verified,
        "note": (
            "PagerDuty credentials stored. Nothing has been sent to PagerDuty yet - POST "
            "/govern/pagerduty/test to measure them, or read /govern/pagerduty/status."
        ),
    }
