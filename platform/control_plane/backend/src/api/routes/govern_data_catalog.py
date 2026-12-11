"""Govern Data Catalog API — Glue Data Catalog and Macie integration.

Provides endpoints for:
- Data domains (Glue databases)
- Data quality rules (Glue Data Quality)
- Data sensitivity classification (Macie)

Each endpoint returns live data if available, or setup guidance if not.
"""

from fastapi import APIRouter, Depends
import logging
from typing import Optional

from core import region_scope
from core.config import settings
from core.rbac import Role, require_role
from core.security_utils import mask_account_id, mask_arn_in_text
from services.govern_data_catalog_service import GovernDataCatalogService
from services.govern_data_sensitivity_service import (
    BucketCoverage,
    GovernDataSensitivityService,
)

logger = logging.getLogger(__name__)

# NOTE ON `def` VS `async def`: every handler in this module is a plain `def`, so
# Starlette runs it in a threadpool. That is mandatory, not stylistic — these handlers
# make synchronous boto3 calls (Glue, Macie), and a sync boto3 call inside an
# `async def` blocks the single event loop for its whole duration. A measured case
# elsewhere in this backend took a 52.7s POST and pushed a concurrent `/ping` from
# 15ms to a timeout. Same comment lives in api/routes/agents.py. Do not add `async`.


def _mask_egress(value: Optional[str]) -> Optional[str]:
    """Mask account ids and ARNs on the way OUT of this router.

    Defence in depth. `govern_data_sensitivity_service` already masks bucket names at
    source, but this router is the single egress point for THREE different producers
    (Glue catalog domains, Glue Data Quality rulesets, Macie classifications) and only
    one of them was masking anything. Masking here means a new producer cannot
    reintroduce the leak just by not knowing the rule.

    Measured 2026-10-23 before this change: GET /govern/data-catalog/sensitivity and
    /summary both returned the account id in the clear via
    `bucket_details[].bucket_name` / `bucket_classifications[].bucket_name`, on a
    page-wired route. The sibling Macie router already masked the identical value.

    `mask_account_id` is the correct helper and `mask_s3_bucket` is NOT: the latter only
    rewrites `s3://` URIs, so it leaves an account id embedded in a bare bucket name
    (`bedrock-invocation-logs-<account-id>-<region>`) entirely intact.

    Glue's `LocationUri` is the latent case — it is an `s3://bucket/...` URI whose
    bucket commonly embeds the account id. It is null in the current account, so this
    was never observed leaking, but it is masked rather than left to chance. ARNs are
    reduced to `[ARN:tail]` first so the account field inside an ARN cannot survive.
    """
    if value is None:
        return None
    return mask_account_id(mask_arn_in_text(value))


def _coverage_payload(coverage: Optional[BucketCoverage]) -> Optional[dict]:
    """Serialize Macie's measured bucket coverage.

    None is preserved per field rather than coerced to 0. The distinction is
    load-bearing for the frontend: `not_classified: 0` asserts "every bucket has been
    classified", while `not_classified: null` says "that state was not measured". A
    zero substituted for an unmeasured read is the reassuring-by-default failure this
    whole response was changed to stop making.
    """
    if coverage is None:
        return None
    return {
        "buckets_total": coverage.buckets_total,
        "sensitive": coverage.sensitive,
        "not_sensitive": coverage.not_sensitive,
        "not_classified": coverage.not_classified,
        "classification_error": coverage.classification_error,
        "never_analyzed": coverage.never_analyzed,
        "monitored_by_job": coverage.monitored_by_job,
        "buckets_examined": coverage.buckets_examined,
        "never_analyzed_is_floor": coverage.never_analyzed_is_floor,
        "last_updated": coverage.last_updated,
        "note": coverage.note,
    }

router = APIRouter(prefix="/govern/data-catalog", tags=["govern-data-catalog"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
# SINGLE_REGION is the accurate claim: both backing services are regional (Glue Data
# Catalog, Macie), neither is account-wide, neither reads AVA's own state, and nothing
# here fans out with run_over_regions - so databases, tables, rulesets and bucket
# classifications in other governed regions are genuinely not counted.
REGION_SCOPE = region_scope.declare("govern_data_catalog", region_scope.SINGLE_REGION, prefix="/govern/data-catalog")


def _governed_region() -> str:
    """Region these Glue and Macie reads target: the governed fleet, not the control plane.

    Tier 2, not tier 1 (see core/region_config.py). Every handler here used to build its
    clients with settings.AWS_REGION, which is where AVA's own DynamoDB tables live. When
    the control plane and the governed fleet sit in different regions the call still
    succeeds and returns the CONTROL-PLANE region's catalog - populated, plausible, and
    about the wrong estate, with no error to notice. Verified on the running stack:
    AWS_REGION=us-east-2 and GOVERN_AWS_REGION=us-east-1 hold different Glue databases,
    and this surface was reporting the us-east-2 one.

    It also made the SINGLE_REGION declaration above a false statement, since that scope
    is defined as "reads GOVERN_AWS_REGION only". Matches govern_macie.py, which reads
    the same Macie service from the governed region.
    """
    return settings.GOVERN_AWS_REGION


@router.get("/summary")
def get_data_catalog_summary(_=Depends(require_role(Role.VIEWER))):
    """Get unified data catalog summary.

    Returns:
    - Data domains from Glue Data Catalog
    - Data quality rules from Glue Data Quality
    - Sensitivity classification from Macie

    If a service is not enabled, returns setup guidance instead.
    """
    region = _governed_region()

    # Fetch from both services in parallel would be better, but sequential is fine
    catalog_svc = GovernDataCatalogService(region)
    sensitivity_svc = GovernDataSensitivityService(region)

    catalog = catalog_svc.get_catalog_summary()
    sensitivity = sensitivity_svc.get_sensitivity_summary()

    return {
        "catalog": {
            "live": catalog.live,
            "source": catalog.source,
            "note": catalog.note,
            "domains": [
                {
                    "name": d.name,
                    "description": d.description,
                    "table_count": d.table_count,
                    "location": _mask_egress(d.location),
                    "classification": d.classification,
                    "quality_score": d.quality_score,
                }
                for d in catalog.domains
            ],
            "quality_rules": [
                {
                    "rule_name": r.rule_name,
                    "dataset": _mask_egress(r.dataset),
                    "status": r.status,
                    "dimension": r.dimension,
                    "score": r.score,
                    "last_run": r.last_run,
                }
                for r in catalog.quality_rules
            ],
            "total_databases": catalog.total_databases,
            "total_tables": catalog.total_tables,
            # Both are null when the ruleset walk failed — see GET /quality for the full
            # account of the three arms. `quality_rules_measured` is the gate; the two
            # counts are only readable as numbers when it is true.
            "total_quality_rules": catalog.total_quality_rules,
            "quality_rules_passing": catalog.quality_rules_passing,
            "quality_rules_measured": catalog.total_quality_rules is not None,
            # Per-domain `table_count` above is null for a database whose GetTables call
            # was refused, so `total_tables` is a FLOOR when this is short of
            # `total_databases`. Without it the frontend had to parse `note` prose to
            # learn that the total excludes contributors.
            "domains_table_count_measured": sum(
                1 for d in catalog.domains if d.table_count is not None
            ),
            "domains_table_count_attempted": len(catalog.domains),
            "setup_guidance": catalog.setup_guidance,
        },
        "sensitivity": {
            "live": sensitivity.live,
            "source": sensitivity.source,
            "note": sensitivity.note,
            # Both are null when Macie did not report that verdict state — never 0.
            # `verdict_states_measured` is the gate: 2 means `buckets_analyzed` is a
            # total, 1 means it is a FLOOR, 0/null means there is no count at all.
            "buckets_analyzed": sensitivity.buckets_analyzed,
            "buckets_with_sensitive": sensitivity.buckets_with_sensitive,
            "verdict_states_measured": sensitivity.verdict_states_measured,
            # A DIFFERENT NUMBER, and it used to be published under both names above.
            # This is how many distinct buckets appear in the bounded findings sweep;
            # the two fields above are Macie's own account-wide verdict counts. They
            # legitimately disagree — 2 buckets with findings inside an estate where
            # Macie has reached a verdict on 46 — and the response now says which is
            # which instead of printing the small pair under the trusted names.
            "buckets_with_findings": sensitivity.buckets_with_findings,
            "buckets_with_findings_is_floor": sensitivity.buckets_with_findings_is_floor,
            "sensitivity_breakdown": [
                {
                    "category": b.category,
                    "count": b.count,
                    "color": b.color,
                    "examples": b.examples,
                    # > 0 makes `count` a FLOOR: that many detections in this class
                    # omitted Macie's optional `count` member, and an absent count
                    # contributes nothing rather than a fabricated 1.
                    "occurrences_unmeasured": b.occurrences_unmeasured,
                }
                for b in sensitivity.sensitivity_breakdown
            ],
            "bucket_classifications": [
                {
                    "bucket_name": _mask_egress(b.bucket_name),
                    # "Mixed" when two classes tie on occurrences, UNCLASSIFIED when
                    # Macie published no category. Never a hash-seeded coin flip.
                    "sensitivity": b.sensitivity,
                    # Both nullable. None means nobody measured it — the capped
                    # DescribeBuckets walk did not reach this bucket, or Macie omitted
                    # the optional member. `object_count` was the literal 0 until now.
                    "object_count": b.object_count,
                    "occurrences": b.occurrences,
                    # Was `sensitive_objects`, which is what `len(detections)` was
                    # published as: a count of distinct detection TYPES wearing the
                    # name of a count of objects.
                    "distinct_detection_types": b.distinct_detection_types,
                    "top_detections": b.top_detections,
                }
                for b in sensitivity.bucket_classifications
            ],
            "top_sensitive_types": sensitivity.top_sensitive_types,
            # Detections Macie reported with no `sensitiveData[].category`. EXCLUDED
            # from `sensitivity_breakdown` and disclosed here, because an unclassified
            # detection charted as "Other" reads as a classification somebody made.
            "detections_unclassified": sensitivity.detections_unclassified,
            "unclassified_types": sensitivity.unclassified_types,
            "detections_without_count": sensitivity.detections_without_count,
            "coverage": _coverage_payload(sensitivity.coverage),
            "macie_status": sensitivity.macie_status,
            "macie_enabled_since": sensitivity.macie_enabled_since,
            "reads_measured": sensitivity.reads_measured,
            "reads_attempted": sensitivity.reads_attempted,
            "setup_guidance": sensitivity.setup_guidance,
        },
    }


@router.get("/domains")
def get_data_domains(_=Depends(require_role(Role.VIEWER))):
    """Get data domains from Glue Data Catalog."""
    region = _governed_region()
    svc = GovernDataCatalogService(region)
    catalog = svc.get_catalog_summary()

    return {
        "live": catalog.live,
        "source": catalog.source,
        "note": catalog.note,
        "domains": [
            {
                "name": d.name,
                "description": d.description,
                "table_count": d.table_count,
                "location": _mask_egress(d.location),
                "classification": d.classification,
            }
            for d in catalog.domains
        ],
        "total_databases": catalog.total_databases,
        "total_tables": catalog.total_tables,
        # The three-bucket count for the per-row `table_count` nulls above:
        # measured + unmeasured == attempted. When measured < attempted, `total_tables`
        # is a floor — the refused databases contribute nothing rather than a zero.
        "domains_table_count_measured": sum(
            1 for d in catalog.domains if d.table_count is not None
        ),
        "domains_table_count_attempted": len(catalog.domains),
        "setup_guidance": catalog.setup_guidance,
    }


@router.get("/quality")
def get_data_quality(_=Depends(require_role(Role.VIEWER))):
    """Get data quality rules from Glue Data Quality.

    THE DENOMINATOR TRAP THIS HANDLER USED TO SIT ON. `pass_rate` was guarded by
    `total_quality_rules > 0`, and the service published 0 for BOTH a refused
    `glue:ListDataQualityRulesets` walk and a catalog that genuinely has no rulesets. The
    two went down the same arm, so one response said `total_rules: 0`, `pass_rate: null`
    and attached a setup guide telling the reader to create rulesets — advice assembled
    out of a permission error, with the real cause sitting in the catalog's own `note`
    one object away.

    `total_quality_rules` is now None for the refused walk and a number (0 included) for a
    measured one, which splits the arm three ways:

      * UNMEASURED  -> total_rules null, pass_rate null, `total_rules_measured` false,
                       the AWS code quoted in `note`, and NO setup guidance (there is no
                       evidence the setup is missing).
      * MEASURED 0  -> total_rules 0, pass_rate null (a ratio over no rules is undefined,
                       not 0% and not 100%), setup guidance restored because the absence
                       IS the measurement.
      * MEASURED >0 -> the division runs.
    """
    region = _governed_region()
    svc = GovernDataCatalogService(region)
    catalog = svc.get_catalog_summary()

    total = catalog.total_quality_rules
    passing = catalog.quality_rules_passing
    # `is not None`, never truthiness: a measured 0 is falsy and has to stay measured.
    measured = total is not None and passing is not None

    # The division happens ONLY over a measured denominator. Both `is not None` tests are
    # load-bearing before `total > 0` — `None > 0` raises in Python, which is how this
    # 500s if anyone reorders them.
    pass_rate = (
        passing / total * 100
        if (total is not None and passing is not None and total > 0)
        else None
    )

    if not measured:
        # Carries the catalog's own sentence, which names the AWS error code and the IAM
        # action. Masked on the way through: this router is the single egress point for
        # three producers and a Glue AccessDenied message quotes the calling principal.
        detail = _mask_egress(catalog.note)
        note = (
            "Glue data quality rules could not be read, so the rule count is unknown "
            "rather than zero"
        ) + (f"; {detail}" if detail else "")
    elif total:
        note = f"{total} rules"
    else:
        note = "No data quality rules configured"

    return {
        "live": catalog.live and len(catalog.quality_rules) > 0,
        "source": "glue-data-quality",
        "note": note,
        "rules": [
            {
                "rule_name": r.rule_name,
                "dataset": _mask_egress(r.dataset),
                "status": r.status,
                "dimension": r.dimension,
                "score": r.score,
                "last_run": r.last_run,
            }
            for r in catalog.quality_rules
        ],
        "total_rules": total,
        "passing": passing,
        # The gate. Read THIS, not `total_rules`, to tell "no rulesets exist" from
        # "we could not look" — they are different findings with different fixes, and
        # `total_rules: null` vs `0` is the only other place the difference shows.
        "total_rules_measured": measured,
        "pass_rate": pass_rate,
        "setup_guidance": {
            "service": "AWS Glue Data Quality",
            "docs_url": "https://docs.aws.amazon.com/glue/latest/dg/data-quality.html",
            "title": "Enable Glue Data Quality",
            "steps": [
                "Create a data quality ruleset in Glue Studio",
                "Define rules like: ColumnValues 'age' >= 0",
                "Schedule evaluation runs on your tables",
            ],
        } if (measured and not catalog.quality_rules) else None,
    }


@router.get("/sensitivity")
def get_data_sensitivity(_=Depends(require_role(Role.VIEWER))):
    """Get data sensitivity classification from Macie."""
    region = _governed_region()
    svc = GovernDataSensitivityService(region)
    sensitivity = svc.get_sensitivity_summary()

    return {
        "live": sensitivity.live,
        "source": sensitivity.source,
        "note": sensitivity.note,
        # Both are null when Macie did not report that verdict state — never 0.
        # `verdict_states_measured`: 2 = total, 1 = FLOOR, 0/null = no count at all.
        "buckets_analyzed": sensitivity.buckets_analyzed,
        "buckets_with_sensitive": sensitivity.buckets_with_sensitive,
        "verdict_states_measured": sensitivity.verdict_states_measured,
        # The findings-sweep bucket count, under its own name. See the identical block
        # in /summary for why publishing it as `buckets_analyzed` was a contradiction.
        "buckets_with_findings": sensitivity.buckets_with_findings,
        "buckets_with_findings_is_floor": sensitivity.buckets_with_findings_is_floor,
        "breakdown": [
            {
                "category": b.category,
                "count": b.count,
                "color": b.color,
                "examples": b.examples,
                # > 0 makes `count` a FLOOR — see /summary.
                "occurrences_unmeasured": b.occurrences_unmeasured,
            }
            for b in sensitivity.sensitivity_breakdown
        ],
        "bucket_details": [
            {
                # THE LEAK. This field returned the raw 12-digit account id embedded in
                # the bucket name until 2026-10-23 and is page-wired via
                # /govern/data/taxonomy, so it reached a browser.
                "bucket_name": _mask_egress(b.bucket_name),
                "sensitivity": b.sensitivity,
                # Nullable: None = nobody measured it, never 0.
                "object_count": b.object_count,
                "occurrences": b.occurrences,
                # Was `sensitive_objects`; it has always held a count of distinct
                # detection TYPES, not of objects.
                "distinct_detection_types": b.distinct_detection_types,
                "top_detections": b.top_detections,
            }
            for b in sensitivity.bucket_classifications
        ],
        "top_types": sensitivity.top_sensitive_types,
        # EXCLUDED from `breakdown` and disclosed, not folded into an "Other" slice.
        "detections_unclassified": sensitivity.detections_unclassified,
        "unclassified_types": sensitivity.unclassified_types,
        "detections_without_count": sensitivity.detections_without_count,
        "coverage": _coverage_payload(sensitivity.coverage),
        "macie_status": sensitivity.macie_status,
        "macie_enabled_since": sensitivity.macie_enabled_since,
        "reads_measured": sensitivity.reads_measured,
        "reads_attempted": sensitivity.reads_attempted,
        "setup_guidance": sensitivity.setup_guidance,
    }
