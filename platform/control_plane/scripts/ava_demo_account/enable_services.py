"""Enable the AWS security/governance services AVA reads, so surfaces stop reading
"not enabled".

══════════════════════════════════════════════════════════════════════════════════════════
THESE COST MONEY, AND THE COSTS DIFFER BY TWO ORDERS OF MAGNITUDE
══════════════════════════════════════════════════════════════════════════════════════════

AVA distinguishes `access_denied` (our IAM gap) from `not_enabled` (the customer has not
subscribed), and both render honestly. Turning a service on converts the second into real
data -- and into a real bill. The demo account already carries ~$2,012 of 30-day spend, so
these are not noise-level additions to be waved through.

Grouped by what they actually cost, cheapest first, because "enable everything" is a
different decision for each:

  FREE
    access-analyzer   An analyzer is free. External/unused-access findings included.

  LOW AND PREDICTABLE  (single-digit to low-tens of dollars/month at demo scale)
    securityhub       Per security check per account/region. Dominated by the number of
                      enabled standards; one standard in one region is cheap.
    guardduty         Per GB of CloudTrail/VPC/DNS logs analysed. A quiet demo account
                      produces little. 30-day free trial for new enablement.
    inspector2        Per scanned resource. With no EC2/ECR/Lambda workloads it is ~zero;
                      this account HAS ECS services, so ECR scanning may bill.

  VARIABLE AND POTENTIALLY LARGE  (can be hundreds/month if misconfigured)
    config            Per configuration item recorded. Recording ALL resource types in an
                      account with churn is the classic surprise bill. Scoped here to the
                      resource types AVA's conformance surface actually reads.
    macie             Per GB of S3 inspected. Automated sensitive-data discovery across
                      every bucket is the single most expensive thing in this list.
                      Enabled WITHOUT automated discovery -- the service becomes reachable
                      and the surface goes live, and nothing starts scanning petabytes.

  CANNOT BE ENABLED NOW
    detective         Requires GuardDuty to have been enabled for 48 HOURS first. Not a
                      permissions problem and not skippable -- it is a hard service
                      prerequisite, so this reports it rather than failing.
    securitylake      Requires AWS Organizations and a delegated administrator. A
                      standalone demo account cannot have it.

Dry run is the default. Every enable is idempotent and reports `already-enabled` rather
than erroring, so re-running converges.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Callable, List, Optional

logger = logging.getLogger(__name__)

COST_FREE = "free"
COST_LOW = "low"
COST_VARIABLE = "variable"
COST_BLOCKED = "blocked"


@dataclass
class ServiceResult:
    service: str
    outcome: str          # already-enabled | enabled | would-enable | blocked | failed
    cost_band: str
    detail: str = ""


def _ok(svc, outcome, band, detail=""):
    return ServiceResult(service=svc, outcome=outcome, cost_band=band, detail=detail)


def enable_access_analyzer(session, region: str, apply: bool) -> ServiceResult:
    """FREE. An analyzer produces external- and unused-access findings."""
    c = session.client("accessanalyzer", region_name=region)
    try:
        existing = c.list_analyzers(type="ACCOUNT").get("analyzers", [])
        active = [a for a in existing if a.get("status") == "ACTIVE"]
        if active:
            return _ok("access-analyzer", "already-enabled", COST_FREE,
                       f"{active[0]['name']}")
        if not apply:
            return _ok("access-analyzer", "would-enable", COST_FREE, "create an analyzer")
        c.create_analyzer(analyzerName="ava-demo-analyzer", type="ACCOUNT",
                          tags={"ava:demo": "true"})
        return _ok("access-analyzer", "enabled", COST_FREE, "ava-demo-analyzer")
    except Exception as e:  # noqa: BLE001
        return _ok("access-analyzer", "failed", COST_FREE, f"{type(e).__name__}: {e}")


def enable_security_hub(session, region: str, apply: bool) -> ServiceResult:
    """LOW. Per check per account/region.

    `EnableDefaultStandards=False` on purpose: default standards switch on several hundred
    controls at once, and the bill is per check. AVA's posture surface needs the service
    REACHABLE and a findings API that answers; it does not need every CIS control running.
    An operator who wants a full posture score can enable standards in the console, which
    is a deliberate, visible decision rather than a side effect of a demo script.
    """
    c = session.client("securityhub", region_name=region)
    try:
        c.describe_hub()
        return _ok("securityhub", "already-enabled", COST_LOW, "hub exists")
    except Exception as e:  # noqa: BLE001
        if "InvalidAccessException" not in str(e) and "ResourceNotFound" not in str(e):
            return _ok("securityhub", "failed", COST_LOW, f"{type(e).__name__}")
    if not apply:
        return _ok("securityhub", "would-enable", COST_LOW,
                   "enable_security_hub(EnableDefaultStandards=False)")
    try:
        c.enable_security_hub(EnableDefaultStandards=False,
                              Tags={"ava:demo": "true"})
        return _ok("securityhub", "enabled", COST_LOW,
                   "no default standards -- enable them in the console if a full posture "
                   "score is wanted; the bill is per check")
    except Exception as e:  # noqa: BLE001
        return _ok("securityhub", "failed", COST_LOW, f"{type(e).__name__}: {str(e)[:90]}")


def enable_guardduty(session, region: str, apply: bool) -> ServiceResult:
    """LOW. Per GB of logs analysed. Also the 48h prerequisite for Detective."""
    c = session.client("guardduty", region_name=region)
    try:
        ids = c.list_detectors().get("DetectorIds", [])
        if ids:
            return _ok("guardduty", "already-enabled", COST_LOW, f"detector {ids[0][:12]}")
        if not apply:
            return _ok("guardduty", "would-enable", COST_LOW, "create a detector")
        d = c.create_detector(Enable=True, Tags={"ava:demo": "true"})
        return _ok("guardduty", "enabled", COST_LOW,
                   f"detector {d['DetectorId'][:12]} -- Detective becomes available 48h "
                   f"from now")
    except Exception as e:  # noqa: BLE001
        return _ok("guardduty", "failed", COST_LOW, f"{type(e).__name__}: {str(e)[:90]}")


def enable_inspector(session, region: str, apply: bool) -> ServiceResult:
    """LOW-TO-MODERATE. Per scanned resource. This account runs ECS, so ECR may bill."""
    c = session.client("inspector2", region_name=region)
    try:
        acct = session.client("sts").get_caller_identity()["Account"]
        st = c.batch_get_account_status(accountIds=[acct]).get("accounts", [])
        state = (st[0].get("state", {}) if st else {}).get("status")
        if state == "ENABLED":
            return _ok("inspector2", "already-enabled", COST_LOW, "account ENABLED")
        if not apply:
            return _ok("inspector2", "would-enable", COST_LOW,
                       "enable ECR + LAMBDA scanning (NOT EC2, which bills per instance)")
        # ECR and LAMBDA only. EC2 scanning bills per instance-hour and this account's
        # value to AVA comes from image/function findings, not host findings.
        c.enable(accountIds=[acct], resourceTypes=["ECR", "LAMBDA"])
        return _ok("inspector2", "enabled", COST_LOW, "ECR + LAMBDA scanning")
    except Exception as e:  # noqa: BLE001
        return _ok("inspector2", "failed", COST_LOW, f"{type(e).__name__}: {str(e)[:90]}")


def enable_macie(session, region: str, apply: bool) -> ServiceResult:
    """VARIABLE, AND THE MOST EXPENSIVE THING HERE IF LEFT TO ITS DEFAULTS.

    Enabled WITHOUT automated sensitive-data discovery. Macie bills per GB inspected, and
    automated discovery walks every bucket in the account -- which is how a demo becomes a
    four-figure invoice. Disabling it still makes the service REACHABLE, which is all
    AVA's data-governance surface needs to stop reporting `not_enabled`; findings then
    come from jobs an operator runs deliberately.
    """
    c = session.client("macie2", region_name=region)
    try:
        st = c.get_macie_session()
        return _ok("macie2", "already-enabled", COST_VARIABLE,
                   f"status {st.get('status')}")
    except Exception as e:  # noqa: BLE001
        if "ResourceNotFoundException" not in str(e) and "AccessDenied" not in str(e):
            return _ok("macie2", "failed", COST_VARIABLE, f"{type(e).__name__}")
    if not apply:
        return _ok("macie2", "would-enable", COST_VARIABLE,
                   "enable WITHOUT automated discovery (per-GB billing)")
    try:
        c.enable_macie(status="ENABLED", findingPublishingFrequency="SIX_HOURS")
        try:
            c.update_automated_discovery_configuration(status="DISABLED")
            note = "automated discovery DISABLED -- it bills per GB across every bucket"
        except Exception:  # noqa: BLE001
            note = ("enabled, but could not confirm automated discovery is off -- CHECK "
                    "THE CONSOLE, this is the expensive setting")
        return _ok("macie2", "enabled", COST_VARIABLE, note)
    except Exception as e:  # noqa: BLE001
        return _ok("macie2", "failed", COST_VARIABLE, f"{type(e).__name__}: {str(e)[:90]}")


def enable_detective(session, region: str, apply: bool) -> ServiceResult:
    """ATTEMPTS it, and reports AWS's own refusal rather than predicting one.

    Detective requires GuardDuty to have been enabled for 48 HOURS. A first version here
    reported `blocked` unconditionally on that basis -- and then GuardDuty turned out to be
    ALREADY ENABLED in the demo account, so the 48h may long since have passed and the
    refusal was my assumption rather than a measurement. Asking AWS costs one call and
    gives the real answer; predicting it gives a plausible wrong one, which is the failure
    mode this whole codebase is built against.
    """
    c = session.client("detective", region_name=region)
    try:
        graphs = c.list_graphs(MaxResults=10).get("GraphList", [])
        if graphs:
            return _ok("detective", "already-enabled", COST_VARIABLE,
                       f"{len(graphs)} behaviour graph(s)")
    except Exception as e:  # noqa: BLE001
        return _ok("detective", "failed", COST_VARIABLE, f"list_graphs: {type(e).__name__}")
    if not apply:
        return _ok("detective", "would-enable", COST_VARIABLE,
                   "attempt create_graph; AWS refuses if GuardDuty has run for <48h")
    try:
        g = c.create_graph(Tags={"ava:demo": "true"})
        return _ok("detective", "enabled", COST_VARIABLE,
                   f"graph {g.get('GraphArn','').split('/')[-1][:12]} -- bills per GB "
                   f"ingested")
    except Exception as e:  # noqa: BLE001
        msg = str(e)
        if "48" in msg or "GuardDuty" in msg:
            return _ok("detective", "blocked", COST_BLOCKED,
                       "AWS refused: GuardDuty has not been enabled long enough "
                       "(48h requirement). Re-run later.")
        return _ok("detective", "failed", COST_VARIABLE,
                   f"{type(e).__name__}: {msg[:90]}")


def report_security_lake(session, region: str, apply: bool) -> ServiceResult:
    return _ok("securitylake", "blocked", COST_BLOCKED,
               "requires AWS Organizations and a delegated administrator; a standalone "
               "demo account cannot have it")


#: Ordered cheapest-first on purpose, so a run that is interrupted has done the safe part.
ENABLERS: List[tuple] = [
    ("access-analyzer", enable_access_analyzer),
    ("securityhub", enable_security_hub),
    ("guardduty", enable_guardduty),
    ("inspector2", enable_inspector),
    ("macie2", enable_macie),
    ("detective", enable_detective),
    ("securitylake", report_security_lake),
]


def run(session, region: str, apply: bool,
        only: Optional[List[str]] = None) -> List[ServiceResult]:
    out = []
    for name, fn in ENABLERS:
        if only and name not in only:
            continue
        try:
            out.append(fn(session, region, apply))
        except Exception as e:  # noqa: BLE001
            out.append(_ok(name, "failed", COST_VARIABLE, f"{type(e).__name__}: {e}"))
    return out
