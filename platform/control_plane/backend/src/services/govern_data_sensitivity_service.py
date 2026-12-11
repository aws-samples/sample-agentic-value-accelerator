"""Govern Data Sensitivity service — Amazon Macie integration for data classification.

Pulls sensitive data discovery results from Macie to provide:
- S3 bucket sensitivity classifications (PII, PHI, PCI, etc.)
- Sensitive data type counts
- Data classification statistics
- Macie's OWN measured bucket coverage (sensitive / not-sensitive / not-classified)

Returns graceful fallbacks when Macie is not enabled.

MANDATORY masking (core.security_utils). S3 bucket names routinely embed the
12-digit account id — the live demo account's Bedrock invocation-log sink is
literally `bedrock-invocation-logs-<account-id>-<region>` — so every bucket name
leaving this module goes through `mask_account_id`. Note that `mask_s3_bucket` is
NOT the right helper here: it only rewrites `s3://` URIs and leaves an account id
embedded in a BARE bucket name completely untouched. The sibling
`govern_macie_service.py` masks the same value the same way; this module did not,
and shipped the raw id in `bucket_details[].bucket_name` on a page-wired route.

Masking happens BEFORE truncation, never after. The old code truncated to 50 chars
first, which on one real bucket cut the name mid-account-id and published 12 of the
12 digits anyway (`...codebuild-sources-<account-id>-u`); had it cut one digit
earlier it would have published an 11-digit fragment that no mask pattern matches.
`mask_account_id` substitutes 12 asterisks for 12 digits, so masking first keeps
truncation offsets stable and makes the leak unreachable by construction.

MASKING IS AT EGRESS, NOT AT GROUPING. An earlier version masked the bucket name the
moment it was resolved and then used the masked string as the GROUPING KEY. Because
`mask_bucket_name` truncates at 50 characters, two buckets agreeing on their first 50
characters merged into one row and the bucket count silently became a floor. Grouping
now uses the raw name, which never leaves this module, and masking happens where the
response object is constructed. The invariant the tests pin is unchanged: no
`S3BucketClassification` ever holds a readable account id.
"""

from __future__ import annotations

import logging
import time
from collections import Counter
from dataclasses import dataclass, field
from typing import Callable, Optional

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from core.macie_classification import (
    CLASS_COLORS,
    UNCLASSIFIED,
    class_color,
    detection_class,
)
from core.region_config import get_governed_regions
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load
from core import aws_clients

logger = logging.getLogger(__name__)

_SENSITIVITY_TTL = 300  # 5 min cache

# Macie ListFindings REJECTS maxResults above 50. This code asked for 100 and got
# `ValidationException: Value '100' at 'maxResults' failed to satisfy constraint:
# Member must have value less than or equal to 50` on EVERY call (captured from the
# live demo account's backend logs).
#
# WHY IT SURVIVED SO LONG: the cap is enforced service-side ONLY. It is not in the
# botocore service model (macie2/2020-01-01/service-2.json.gz types maxResults as a
# bare `__integer` with no min/max) and the Macie API reference publishes no valid
# range for it either, so nothing validates the value client-side and boto3
# transmits 100 happily. The 50 below is confirmed from the service's own rejection,
# which is the only authoritative source; do not "verify" it against the SDK model,
# the model does not encode it.
#
# WHAT THE BREAKAGE LOOKED LIKE FROM OUTSIDE: list_findings raised, the generic
# ClientError handler at the bottom returned live=False + "Macie error:
# ValidationException", and because get_sensitivity_summary only caches live
# results, the failure was never cached — so every single dashboard request re-made
# the same doomed call. The sensitivity panel showed setup guidance permanently,
# in an account that may hold real classification findings.
_FINDINGS_PAGE_SIZE = 50

# One page is NOT enough. The aggregate below sums detection counts and distinct
# bucket names ACROSS findings, so a truncated sample understates every total it
# reports. Page instead — but bounded: Macie retains findings for 90 days and both
# list_findings and get_findings are billable, so an unbounded loop against a paid
# API is not an option. Reaching the bound is disclosed through `note` rather than
# reported as if it were a complete count.
_FINDINGS_MAX_PAGES = 5        # <= 250 findings per refresh

# DescribeBuckets is paged for the same reason. It NO LONGER supplies the monitored
# bucket count: GetBucketStatistics.bucketCount is a single uncapped account-wide call
# that returns that number exactly, which retires the old failure where a 5-page cap
# published "250 buckets monitored" as a total for a larger estate.
#
# DescribeBuckets is now used only for the per-bucket never-analyzed cross-check
# (`lastAutomatedDiscoveryTime`, `jobDetails.isMonitoredByJob`), where it is still
# capped and the result is published as a floor.
_BUCKETS_PAGE_SIZE = 50        # also the API's documented default
_BUCKETS_MAX_PAGES = 5         # <= 250 buckets per refresh

# get_findings takes "as many as 50 unique identifiers" per call (botocore macie2
# GetFindingsRequest.findingIds documentation). Batching at 20 spent 60% more
# round-trips than necessary; at 50 a full 250-finding sweep costs 5 calls, not 13.
_FINDINGS_DETAIL_BATCH = 50

# Per-bucket fan-out bound for the never-analyzed cross-check. DescribeBuckets is the
# only read here that scales with the estate, so it carries both a page cap and a
# wall-clock deadline; whichever bites first is disclosed through the coverage note and
# the count it produced is published as a FLOOR, never as a total.
_COVERAGE_DEADLINE_S = 20.0

# Timeouts only. `retries={"max_attempts": 1}` is deliberately NOT set: max_attempts
# counts RETRIES, not attempts, so 1 disables botocore's adaptive retry entirely and a
# single ThrottlingException becomes a failed read. Macie's statistics APIs throttle
# readily on a populated account.
_BOTO_CFG = Config(connect_timeout=5, read_timeout=25)

# Macie's own bucket-sensitivity vocabulary, as published by
# GetBucketStatistics.bucketStatisticsBySensitivity. These are the four states Macie
# itself distinguishes, and the member names are verified against the installed
# botocore macie2 model (shape `BucketStatisticsBySensitivity`, each member a
# `SensitivityAggregations` carrying totalCount / publiclyAccessibleCount /
# classifiableSizeInBytes / totalSizeInBytes).
_SENSITIVITY_STATE_MEMBERS = {
    "sensitive": "sensitive",
    "not_sensitive": "notSensitive",
    "not_classified": "notClassified",
    "classification_error": "classificationError",
}


@dataclass
class SensitivityBucket:
    """One sensitivity class with an OCCURRENCE count.

    THE UNIT, precisely, because the old docstring said "DETECTIONS" and that word
    was doing double duty for two different numbers in the same loop. `count` sums
    `classificationDetails.result.sensitiveData[].detections[].count`, which Macie
    documents as "the total number of OCCURRENCES of the type of sensitive data that
    was detected" — so one detection of a credit-card identifier appearing 4,000
    times contributes 4,000, not 1. The number of distinct detection TYPES is a
    different, much smaller number and lives on `S3BucketClassification`.

    Nothing that counts buckets may be appended to this list: the chart sums these
    values into one pie, so mixing units silently misreports both. That mistake is
    exactly what the removed "Public" slice made (see `_fetch_sensitivity`), and
    bucket-level state now lives in `BucketCoverage`.

    `detections[].count` is OPTIONAL in the macie2 model (shape `DefaultDetection`
    declares no `required` list). The old code passed `detection.get("count", 1)`,
    which fabricates one occurrence for a detection Macie declined to count — a
    floor dressed as a measurement. An absent `count` now contributes NOTHING to
    `count` and increments `occurrences_unmeasured` instead, which makes `count` a
    disclosed FLOOR rather than a wrong total. Live at the time of writing: 0 of 28
    detections omitted it, so this is a latent arm, not an observed one.
    """
    category: str  # PII, PHI, PCI/Financial, Credentials, Custom
    count: int
    color: str
    examples: list[str] = field(default_factory=list)
    # Detections in this class whose `count` member Macie omitted. > 0 makes
    # `count` a floor.
    occurrences_unmeasured: int = 0


@dataclass
class BucketCoverage:
    """Macie's OWN measured per-bucket classification coverage.

    Sourced from `macie2:GetBucketStatistics`, which is a SINGLE account-wide call
    with no pagination and no cap — so unlike the old capped DescribeBuckets count,
    `buckets_total` here is an exact total rather than a floor.

    Every count is Optional and None means "nobody looked", never zero. The four
    states are mutually exclusive and sum to `buckets_total`; they answer the question
    the old code answered by fabrication:

      * `sensitive`            — Macie analyzed it and FOUND sensitive data.
      * `not_sensitive`        — Macie analyzed it and found none. This is a
                                 measurement, and it is still not a statement that the
                                 data is "Public".
      * `not_classified`       — Macie has NOT analyzed it. Zero findings here means
                                 nobody scanned, which is the opposite of reassuring.
      * `classification_error` — Macie tried and failed. Also not clean.

    `never_analyzed` is an INDEPENDENT cross-check from DescribeBuckets
    (`lastAutomatedDiscoveryTime is None`) and is a FLOOR when `never_analyzed_is_floor`
    is set, because that read is page- and deadline-capped.

    IT WILL NOT EQUAL `not_classified`, AND THAT IS NOT A BUG. Measured live on
    2026-10-23: `not_classified` was 2 while `never_analyzed` was 16 across the same 51
    buckets. They answer different questions. `not_classified` is Macie's own verdict
    bucket; an EMPTY bucket is given sensitivityScore 1 and lands in `notSensitive`
    because there was nothing in it to be sensitive, even though automated discovery
    never ran on it and so left `lastAutomatedDiscoveryTime` null. Treat
    `not_classified` as the authoritative chart input and `never_analyzed` as the
    broader "discovery has not touched this" signal. Do not reconcile them by
    overwriting one with the other.

    `monitored_by_job` counts buckets covered by a one-time or recurring classification
    JOB (`jobDetails.isMonitoredByJob == "TRUE"`). It was 0 live, with
    `list_classification_jobs` returning zero items, which is consistent: coverage in
    that account comes from automated sensitive data discovery, not from jobs. A 0 here
    therefore does NOT mean uncovered.
    """
    buckets_total: Optional[int] = None
    sensitive: Optional[int] = None
    not_sensitive: Optional[int] = None
    not_classified: Optional[int] = None
    classification_error: Optional[int] = None
    never_analyzed: Optional[int] = None
    monitored_by_job: Optional[int] = None
    buckets_examined: Optional[int] = None
    never_analyzed_is_floor: bool = False
    last_updated: Optional[str] = None
    note: Optional[str] = None


@dataclass
class S3BucketClassification:
    """Classification for an S3 bucket. `bucket_name` is ALWAYS account-id masked.

    THREE FIELD NAMES HERE USED TO LIE ABOUT THEIR UNIT, and the previous version of
    this class is the reason the names are now this verbose:

      * `object_count` was the literal `0`, with the comment "Would need additional
        API call". That was false — `macie2:DescribeBuckets` is already called in the
        same request for the never-analyzed cross-check and its `BucketMetadata`
        carries `objectCount`. It is now populated from that walk, and it is
        Optional because the walk is page- and deadline-capped: a bucket outside
        `buckets_examined` has NO object count, which is None, not 0.
      * `sensitive_objects` was `len(detections)` — a count of distinct detection
        TYPES, under a name that reads as a count of objects, off by whatever the
        real occurrence count was. Renamed `distinct_detection_types`, which is what
        it has always held.
      * the real occurrence total now travels as `occurrences`, summed from
        `sensitiveData[].totalCount`. That member is OPTIONAL too, so the field is
        Optional and None means "Macie reported no total", never 0.

    `sensitivity` is the bucket's primary class. It is "Mixed" when two or more
    classes tie on occurrences, because the old `max(set(...), key=list.count)`
    broke ties by SET ITERATION ORDER over strings — i.e. by PYTHONHASHSEED — and
    the live 1-1 tie published "Credentials" or "Other" at random across container
    restarts. It is `UNCLASSIFIED` when Macie published no category at all.
    """
    bucket_name: str
    sensitivity: str
    distinct_detection_types: int
    top_detections: list[str]
    # None = not measured (bucket outside the capped DescribeBuckets walk).
    object_count: Optional[int] = None
    # None = Macie reported no `sensitiveData[].totalCount` for this bucket.
    occurrences: Optional[int] = None


@dataclass
class DataSensitivityResponse:
    """Response from the data sensitivity service.

    `live` is a FLOOR, not a conjunction: the findings sweep and the coverage reads
    fail independently, so `reads_measured` / `reads_attempted` disclose how much of
    the picture was actually measured. Precedent: ConnectorCensus in
    multicloud_connector_service.py and AgentCorePostureResponse.categories_measured.
    """
    live: bool
    source: str
    note: Optional[str] = None
    # Both counts are Optional and None means "Macie did not report this state",
    # never zero. `verdict_states_measured` is 2 when `buckets_analyzed` is a total,
    # 1 when it is a FLOOR, 0/None when there is no count at all. A measured 0 still
    # travels as 0 and must render as 0.
    buckets_analyzed: Optional[int] = None
    buckets_with_sensitive: Optional[int] = None
    verdict_states_measured: Optional[int] = None
    # Distinct buckets that appear in the FINDINGS sweep. A different number from
    # `buckets_with_sensitive`, which is Macie's own account-wide verdict count:
    # this one is bounded by the 5-page findings cap, so it is a FLOOR whenever
    # `buckets_with_findings_is_floor` is set. The two used to be published as the
    # same value under both names, which made a 2 sit beside a coverage block
    # saying 5 — the same page contradicting itself.
    buckets_with_findings: Optional[int] = None
    buckets_with_findings_is_floor: bool = False
    sensitivity_breakdown: list[SensitivityBucket] = field(default_factory=list)
    bucket_classifications: list[S3BucketClassification] = field(default_factory=list)
    top_sensitive_types: list[str] = field(default_factory=list)
    # Detections Macie reported with NO `sensitiveData[].category`. They are
    # EXCLUDED from `sensitivity_breakdown` — there is no verdict to chart — and
    # disclosed here instead of being defaulted into a residual "Other" slice.
    detections_unclassified: int = 0
    unclassified_types: list[str] = field(default_factory=list)
    # Detections whose optional `count` member Macie omitted. > 0 makes every
    # occurrence total in `sensitivity_breakdown` a floor.
    detections_without_count: int = 0
    coverage: Optional[BucketCoverage] = None
    macie_status: Optional[str] = None
    macie_enabled_since: Optional[str] = None
    reads_measured: int = 0
    reads_attempted: int = 0
    setup_guidance: Optional[dict] = None


# Color mapping for sensitivity DETECTION classes.
#
# NOW A RE-EXPORT, not a copy. This dict used to carry its own key set ("PCI",
# "Regulatory", "Confidential") which no longer even matched what the sibling
# Macie card published for the same detections ("PCI/Financial", "Custom"), so the
# same page rendered the same classification in two vocabularies and two colours.
# One palette, in core/macie_classification.py, imported by both.
#
# There is deliberately no "Public" key. `detection_class` cannot return "Public" —
# Macie has no such category — so the only thing that ever read that key was the
# fabricated zero-findings slice, which claimed every monitored bucket was "Public"
# (emerald, reassuring) on the strength of Macie reporting no findings. A bucket
# Macie never scanned produces exactly the same zero. Re-adding this key would make
# that fabrication reachable again.
SENSITIVITY_COLORS = CLASS_COLORS


def _resolve_bucket(resources: dict) -> str:
    """Resolve the affected bucket name from a Macie finding's `resourcesAffected`.

    Verified against the botocore macie2 `GetFindings` model: `resourcesAffected` holds
    `s3Bucket` (members `name`, `arn`) and `s3Object` (members `bucketArn`, `key`,
    `path`, ...). Every one of those members is OPTIONAL.

    The previous expression short-circuited on the wrong thing:

        s3_obj = resources.get("s3Object", {}) or resources.get("s3Bucket", {})
        bucket = s3_obj.get("bucketArn", "").split(":")[-1] or s3_obj.get("name", "unknown")

    `s3Object` is present on classification findings, so the `or` always selected it and
    the `s3Bucket` branch was dead. When that object happened to omit `bucketArn` the
    fallback then looked for `name` — a member `S3Object` does not have — and the bucket
    silently became the string "unknown" even though `s3Bucket.name` was populated right
    next to it. Each candidate is now tested on its own rather than the container it
    came from.

    `s3Object.key` and `s3Object.path` are deliberately never read: they pinpoint where
    sensitive data sits, which is the one thing this surface must not publish.
    """
    bucket = resources.get("s3Bucket", {}) or {}
    obj = resources.get("s3Object", {}) or {}
    for candidate in (
        bucket.get("name"),
        (bucket.get("arn") or "").rsplit(":", 1)[-1],
        (obj.get("bucketArn") or "").rsplit(":", 1)[-1],
    ):
        if candidate:
            return candidate
    return "unknown"


def mask_bucket_name(name: str | None, max_len: int = 50) -> str:
    """Mask the account id out of a bucket name, THEN truncate. Never the reverse.

    Truncating first can slice a 12-digit account id into an 11-digit tail that no
    mask pattern matches but which still discloses almost the whole id.
    `mask_account_id` is length-preserving (12 digits → 12 asterisks), so masking
    first leaves the truncation offset unchanged.
    """
    masked = mask_account_id(mask_arn_in_text(name or "")) or ""
    return masked[:max_len]


# `_categorize_detection` is GONE. It took a detection TYPE NAME and substring-matched
# it against six hand-written keyword lists, while the authoritative value —
# `sensitiveData[].category`, Macie's own verdict — was read into a local two lines
# above and never used.
#
# The damage, measured 2026-11-02 against a paginated
# `macie2:list_managed_data_identifiers` (166 identifiers, us-east-1): its Credentials
# list covered only PASSWORD / SECRET / API_KEY / TOKEN / CREDENTIAL, so FIVE of Macie's
# NINE CREDENTIALS identifiers — HTTP_BASIC_AUTH_HEADER, OPENSSH_PRIVATE_KEY,
# PGP_PRIVATE_KEY, PKCS, PUTTY_PRIVATE_KEY — fell through every branch and were filed
# "Other". A leaked private key rendered as a grey slice labelled Other, next to a
# sibling card that classified the identical finding as Credentials in red.
#
# Classification now comes from `core.macie_classification.detection_class`, shared with
# `govern_macie_service.py`. Do not reintroduce a type-name classifier here.


def _primary_sensitivity(class_occurrences: Counter) -> str:
    """The bucket's primary sensitivity class, DETERMINISTICALLY.

    The old expression was:

        primary = max(set(det_categories), key=det_categories.count)

    Two defects in one line. It counted DETECTION TYPES rather than occurrences, so a
    single credential type outvoted nothing and a 4,000-occurrence card identifier
    counted the same as a 1-occurrence one. And `max` over a `set` of strings breaks
    ties by SET ITERATION ORDER, which for `str` is seeded by PYTHONHASHSEED — so on
    the live 1-1 tie this bucket was published as "Credentials" or "Other" at random
    and the answer changed across container restarts.

    A tie is now reported AS a tie. "Mixed" is a true statement about a bucket holding
    equal evidence of two classes; picking one of them is not, and picking one by
    hash seed is not even reproducible.

    Known edge, stated rather than engineered around: a detection whose optional
    `count` member Macie omitted contributes 0 occurrences, so a class evidenced only
    by uncounted detections cannot outrank one with a measured count. When EVERY class
    scores 0 the result is "Mixed", which is the honest reading — there is no occurrence
    evidence to rank by. Live at the time of writing, 0 of 28 detections omitted
    `count`, so this arm is latent.
    """
    if not class_occurrences:
        return UNCLASSIFIED
    ranked = class_occurrences.most_common()
    top = ranked[0][1]
    leaders = [cls for cls, n in ranked if n == top]
    if len(leaders) > 1:
        return "Mixed"
    return leaders[0]


def _collect_paged(
    call: Callable[..., dict],
    result_key: str,
    page_size: int,
    max_pages: int,
    **params,
) -> tuple[list, bool]:
    """Collect up to `max_pages` pages from a Macie list/describe call.

    Returns (items, hit_bound). `hit_bound` is True only when every allowed page was
    consumed AND Macie still handed back a nextToken — i.e. the caller is holding a
    floor, not a total, and is obliged to say so. Callers must not report a
    hit_bound result as a complete count.

    A measured empty result returns ([], False). An account where Macie found
    nothing is DATA, not a failure, and must never be degraded to live=False.
    """
    items: list = []
    token: Optional[str] = None
    for _ in range(max_pages):
        kwargs = dict(params)
        kwargs["maxResults"] = page_size
        if token:
            kwargs["nextToken"] = token
        page = call(**kwargs)
        items.extend(page.get(result_key, []))
        token = page.get("nextToken")
        # No token means Macie has nothing further, so this is a complete sweep even
        # if we stopped early. Note an empty page CAN still carry a token, hence the
        # token check rather than a check on whether the page was empty.
        if not token:
            return items, False
    return items, bool(token)


class GovernDataSensitivityService:
    """Service for Amazon Macie data sensitivity integration."""

    def __init__(self, region: Optional[str] = None):
        # The default used to be the literal "us-east-1". Macie is a tier-2 (governed
        # fleet) read, so a caller that constructed this with no argument silently
        # classified whatever happened to live in us-east-1 regardless of
        # GOVERN_AWS_REGION — a wrong-estate answer with no error to notice, which is
        # the failure mode core/region_config.py exists to prevent.
        self.region = region or get_governed_regions()[0]

    def _client(self):
        return aws_clients.client("macie2", self.region, config=_BOTO_CFG)

    # ─────────────────── Coverage (never raises; None means the read failed) ───────────────────

    def _bucket_statistics(self, macie) -> Optional[dict]:
        """GetBucketStatistics — account-wide, single call, uncapped. None on failure."""
        try:
            return macie.get_bucket_statistics()
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.info(
                "Macie GetBucketStatistics unavailable: %s",
                mask_account_id(mask_arn_in_text(str(e))),
            )
            return None

    def _never_analyzed(
        self, macie
    ) -> tuple[Optional[int], Optional[int], Optional[int], bool, dict[str, int]]:
        """Per-bucket cross-check: how many buckets has Macie never actually analyzed?

        Returns (never_analyzed, monitored_by_job, examined, is_floor, object_counts).

        `lastAutomatedDiscoveryTime` is documented as null when automated sensitive
        data discovery has not analyzed the bucket, and `jobDetails.isMonitoredByJob`
        is TRUE/FALSE/UNKNOWN for classification-job coverage. Both member names are
        verified against the installed botocore macie2 `BucketMetadata` shape.

        `object_counts` maps RAW bucket name -> `objectCount` for every bucket this
        walk actually read, and exists so `S3BucketClassification.object_count` can be
        a measurement instead of the literal 0 it used to carry. The old comment on
        that field claimed an object count "would need additional API call"; this walk
        is that call and it was already happening in the same request. `objectCount`
        is OPTIONAL in `BucketMetadata`, so a bucket that omits it is absent from the
        map rather than present with a 0.

        Bounded by page count AND a wall-clock deadline. A bucket whose metadata we
        never read is NOT counted as analyzed — it is simply outside `examined`, and
        the caller publishes `never_analyzed` as a floor. The same bound makes the
        object-count map partial, which is why the field it feeds is Optional.
        """
        never = 0
        by_job = 0
        examined = 0
        object_counts: dict[str, int] = {}
        token: Optional[str] = None
        deadline = time.monotonic() + _COVERAGE_DEADLINE_S
        hit_bound = False
        try:
            for _ in range(_BUCKETS_MAX_PAGES):
                if time.monotonic() > deadline:
                    hit_bound = True
                    break
                kwargs: dict = {"maxResults": _BUCKETS_PAGE_SIZE}
                if token:
                    kwargs["nextToken"] = token
                page = macie.describe_buckets(**kwargs)
                for b in page.get("buckets", []) or []:
                    examined += 1
                    if b.get("lastAutomatedDiscoveryTime") is None:
                        never += 1
                    if (b.get("jobDetails", {}) or {}).get("isMonitoredByJob") == "TRUE":
                        by_job += 1
                    name = b.get("bucketName")
                    obj = b.get("objectCount")
                    if name and obj is not None:
                        object_counts[name] = int(obj)
                token = page.get("nextToken")
                if not token:
                    return never, by_job, examined, False, object_counts
            else:
                hit_bound = bool(token)
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.info(
                "Macie DescribeBuckets unavailable: %s",
                mask_account_id(mask_arn_in_text(str(e))),
            )
            return None, None, None, False, {}
        return never, by_job, examined, hit_bound, object_counts

    def _coverage(self, macie) -> tuple[Optional[BucketCoverage], dict[str, int]]:
        """Macie's measured bucket coverage, or None when the authoritative read failed.

        Also hands back the per-bucket `objectCount` map the same DescribeBuckets walk
        produced, keyed on the RAW bucket name. It is returned separately rather than
        hung off `BucketCoverage` because it is a join key, not published coverage —
        `_coverage_payload` must not grow a field holding unmasked bucket names.
        """
        stats = self._bucket_statistics(macie)
        if stats is None:
            return None, {}

        by_sens = stats.get("bucketStatisticsBySensitivity", {}) or {}

        def _state(key: str) -> Optional[int]:
            agg = by_sens.get(_SENSITIVITY_STATE_MEMBERS[key])
            if not isinstance(agg, dict) or "totalCount" not in agg:
                # Macie did not report this state. Unmeasured, so None — a 0 here would
                # assert "no buckets are in this state", which is a different claim.
                return None
            return int(agg["totalCount"])

        never, by_job, examined, is_floor, object_counts = self._never_analyzed(macie)

        total = stats.get("bucketCount")
        last_updated = stats.get("lastUpdated")
        cov = BucketCoverage(
            buckets_total=int(total) if total is not None else None,
            sensitive=_state("sensitive"),
            not_sensitive=_state("not_sensitive"),
            not_classified=_state("not_classified"),
            classification_error=_state("classification_error"),
            never_analyzed=never,
            monitored_by_job=by_job,
            buckets_examined=examined,
            never_analyzed_is_floor=is_floor,
            last_updated=last_updated.isoformat() if hasattr(last_updated, "isoformat") else None,
        )
        if never is None:
            cov.note = (
                "Bucket sensitivity states are an exact account-wide total; the "
                "never-analyzed cross-check (macie2:DescribeBuckets) did not answer."
            )
        elif is_floor:
            cov.note = (
                f"Never-analyzed is a FLOOR: the per-bucket walk stopped at "
                f"{_BUCKETS_MAX_PAGES} pages of {_BUCKETS_PAGE_SIZE} or a "
                f"{_COVERAGE_DEADLINE_S:.0f}s deadline after examining {examined} of "
                f"{cov.buckets_total if cov.buckets_total is not None else 'unknown'} buckets."
            )
        return cov, object_counts

    def get_sensitivity_summary(self) -> DataSensitivityResponse:
        """Get summary of data sensitivity from Macie."""
        cache_key = f"govern_data_sensitivity:{self.region}"
        # Only a measured answer is cached. _fetch_sensitivity returns live=False for
        # the not-enabled / access-denied / error paths, and caching those pinned the
        # panel to "Macie not enabled" for the whole TTL after a single throttle or a
        # freshly granted permission. The measured-zero paths ("no buckets monitored",
        # "no sensitive data detected") are live=True, so they still cache and don't
        # re-list findings on every request.
        result, _ = get_or_load(
            cache_key, _SENSITIVITY_TTL, self._fetch_sensitivity,
            should_cache=lambda r: r.live,
        )
        return result

    def _fetch_sensitivity(self) -> DataSensitivityResponse:
        """Fetch data sensitivity info from Macie."""
        try:
            macie = self._client()

            # Check if Macie is enabled
            try:
                session = macie.get_macie_session()
                status = session.get("status")
                if status != "ENABLED":
                    return DataSensitivityResponse(
                        live=False,
                        source="macie",
                        note=f"Macie session status is {status or 'unknown'}, not ENABLED",
                        macie_status=status,
                        setup_guidance=self._get_setup_guidance("not_enabled"),
                    )
            except ClientError as e:
                if "Macie is not enabled" in str(e) or "AccessDeniedException" in str(e):
                    return DataSensitivityResponse(
                        live=False,
                        source="macie",
                        note="Macie is not enabled or accessible",
                        setup_guidance=self._get_setup_guidance("not_enabled"),
                    )
                raise

            # GetMacieSession.createdAt answers "since when?" — a Macie session enabled
            # minutes ago has had no time to classify anything, so a clean-looking
            # result from it means nothing yet. Verified member name; timestamp type.
            enabled_since = session.get("createdAt")
            macie_enabled_since = (
                enabled_since.isoformat() if hasattr(enabled_since, "isoformat") else None
            )

            # Macie's own measured bucket coverage. Read on BOTH the zero-findings and
            # the has-findings path: "26 findings in 2 buckets" is only interpretable
            # next to how many buckets Macie has actually looked at.
            # `bucket_object_counts` is the per-bucket `objectCount` the same walk
            # already read, keyed on the RAW bucket name — the join that replaces the
            # hardcoded `object_count=0`.
            coverage, bucket_object_counts = self._coverage(macie)

            # Get findings for sensitivity classification (bounded sweep — see the
            # _FINDINGS_PAGE_SIZE block for why 50 is a hard service-side ceiling)
            finding_ids, findings_capped = _collect_paged(
                macie.list_findings,
                "findingIds",
                _FINDINGS_PAGE_SIZE,
                _FINDINGS_MAX_PAGES,
                findingCriteria={
                    "criterion": {
                        "category": {"eq": ["CLASSIFICATION"]}
                    }
                },
            )

            if not finding_ids:
                # No classification findings. Reaching here is a MEASURED ZERO from a
                # reachable Macie session, so this stays live=True — "Macie found
                # nothing" is a real answer and must not be presented as a failed call.
                #
                # WHAT THIS BRANCH USED TO DO, AND WHY IT WAS WRONG:
                # it synthesized `SensitivityBucket(category="Public", count=<every
                # monitored bucket>)`, which the Data Governance pie rendered as a
                # single reassuring emerald slice covering the whole estate. Three
                # separate defects in one statement:
                #
                #   1. FABRICATION. "Macie reported no findings" is a measurement.
                #      "This data is Public" is a CLASSIFICATION, and nobody performed
                #      it — not Macie, which has no "Public" detection class, and not
                #      the data owner. The chart asserted a classification as if it
                #      had been measured.
                #   2. IT INVERTED THE RISK. Macie scanning nothing at all yields the
                #      same zero findings as Macie scanning everything and finding it
                #      clean. On this account `notClassified` and `classificationError`
                #      buckets both exist, and both were being painted "Public".
                #   3. UNIT MISMATCH. Every other slice counts DETECTIONS; this one
                #      counted BUCKETS. The pie summed the two into one denominator.
                #
                # The fix follows the house rule: an unmeasured or unclassified bucket
                # is EXCLUDED from the chart, never defaulted into a reassuring
                # category. `sensitivity_breakdown` stays empty — there are genuinely
                # no detections to chart — and the bucket-level truth moves to
                # `coverage`, in Macie's own four-state vocabulary, where
                # "not classified" is reported as its own disclosed count instead of
                # being laundered into "Public".
                if coverage is None:
                    # The findings sweep answered (zero) but the coverage read did not,
                    # so we cannot say whether that zero means "clean" or "unscanned".
                    return DataSensitivityResponse(
                        live=False,
                        source="macie-partial",
                        note=(
                            "Macie is ENABLED and reported no sensitive-data findings, but "
                            "macie2:GetBucketStatistics did not answer, so it is unknown "
                            "whether that zero means no sensitive data or no bucket scanned. "
                            "Zero findings here is not evidence of clean data."
                        ),
                        # The findings sweep DID answer, and it answered zero, so this
                        # one count is measured even though the verdict counts are not.
                        buckets_with_findings=0,
                        macie_status=status,
                        macie_enabled_since=macie_enabled_since,
                        reads_measured=1,
                        reads_attempted=2,
                        setup_guidance=self._get_setup_guidance("access_denied"),
                    )

                if coverage.buckets_total == 0:
                    return DataSensitivityResponse(
                        live=True,
                        source="macie",
                        note="No S3 buckets monitored by Macie",
                        # A MEASURED zero, and it stays 0: GetBucketStatistics
                        # answered and said the monitored estate is empty, so there
                        # genuinely is nothing to have analyzed. Both verdict states
                        # are implied by that answer.
                        buckets_analyzed=0,
                        buckets_with_sensitive=0,
                        verdict_states_measured=2,
                        buckets_with_findings=0,
                        coverage=coverage,
                        macie_status=status,
                        macie_enabled_since=macie_enabled_since,
                        reads_measured=2,
                        reads_attempted=2,
                        setup_guidance=self._get_setup_guidance("no_buckets"),
                    )

                return DataSensitivityResponse(
                    live=True,
                    source="macie",
                    note=(
                        "Macie reported no sensitive-data findings. "
                        + self._coverage_sentence(coverage)
                    ),
                    # Buckets Macie actually reached a verdict on — NOT every monitored
                    # bucket. The old code reported the monitored total here, which
                    # credited Macie with analyzing buckets it had never opened.
                    #
                    # Both are None when Macie did not report that state. `or 0` here
                    # published "0 buckets analyzed" / "0 with sensitive data" out of a
                    # read that never answered — on a PII posture surface, where
                    # unmasked PII in a logs bucket is a live open item, a fabricated
                    # zero understates a real risk. A measured 0 still travels as 0.
                    buckets_analyzed=self._verdict_count(coverage),
                    buckets_with_sensitive=coverage.sensitive,
                    verdict_states_measured=self._verdict_states_measured(coverage),
                    # A measured zero: the sweep ran and no finding named any bucket.
                    buckets_with_findings=0,
                    # EXCLUDED, not defaulted. No detections were measured, so no slice
                    # is charted. The frontend renders `coverage` instead.
                    sensitivity_breakdown=[],
                    coverage=coverage,
                    macie_status=status,
                    macie_enabled_since=macie_enabled_since,
                    reads_measured=2,
                    reads_attempted=2,
                )

            # Get finding details
            findings = []
            for i in range(0, len(finding_ids), _FINDINGS_DETAIL_BATCH):
                batch = finding_ids[i:i + _FINDINGS_DETAIL_BATCH]
                details = macie.get_findings(findingIds=batch)
                findings.extend(details.get("findings", []))

            # ─────────────────── Analyze findings ───────────────────
            #
            # CLASSIFICATION COMES FROM `sensitiveData[].category`. That is Macie's own
            # verdict on the detection and it is the only input to the class. The old
            # code read it into a local and then classified by substring match on the
            # detection TYPE name instead — see the note where `_categorize_detection`
            # used to live for what that cost.
            #
            # GROUPING IS KEYED ON THE RAW BUCKET NAME, masked only when the response
            # object is built. The key used to be `mask_bucket_name(...)`, which
            # TRUNCATES AT 50 CHARACTERS, so two buckets whose names agree for the first
            # 50 characters collapsed into one row and the bucket count became a second,
            # undisclosed floor. Account ids are masked on egress, which is the only
            # place they can leak; the grouping key never leaves this function, and
            # `S3BucketClassification.bucket_name` still never holds a readable id.
            class_occurrences: Counter = Counter()          # class -> occurrences
            class_unmeasured: Counter = Counter()           # class -> detections with no count
            class_types: dict[str, Counter] = {}            # class -> type -> detections
            type_counts: Counter = Counter()
            unclassified_occurrences = 0
            unclassified_types: list[str] = []
            detections_without_count = 0

            bucket_types: dict[str, list[str]] = {}
            bucket_classes: dict[str, Counter] = {}
            bucket_occurrences: dict[str, int] = {}
            bucket_occurrences_complete: dict[str, bool] = {}

            for f in findings:
                classification = f.get("classificationDetails", {}) or {}
                result = classification.get("result", {}) or {}

                # The resolved value is a BARE bucket name, never an `s3://` URI, so
                # `mask_s3_bucket` would be a no-op; `mask_account_id` (inside
                # `mask_bucket_name`) is the helper that actually closes the leak.
                resources = f.get("resourcesAffected", {}) or {}
                raw_bucket = _resolve_bucket(resources)

                for sd in result.get("sensitiveData", []) or []:
                    category = sd.get("category", "")

                    # `sensitiveData[].totalCount` is Macie's occurrence total for this
                    # category in this finding, and it is OPTIONAL. One omission makes
                    # the bucket's occurrence total UNMEASURED (None), not a short sum —
                    # the pattern this file already uses for `BucketCoverage._state`.
                    sd_total = sd.get("totalCount")
                    if sd_total is None:
                        bucket_occurrences_complete[raw_bucket] = False
                    else:
                        bucket_occurrences_complete.setdefault(raw_bucket, True)
                        bucket_occurrences[raw_bucket] = (
                            bucket_occurrences.get(raw_bucket, 0) + int(sd_total)
                        )

                    for detection in sd.get("detections", []) or []:
                        det_type = detection.get("type", "")
                        if not det_type:
                            continue
                        type_counts[det_type] += 1

                        # `count` is OPTIONAL. The old `detection.get("count", 1)`
                        # invented one occurrence for a detection Macie declined to
                        # count. An absent count now adds NOTHING and is disclosed.
                        occ_raw = detection.get("count")
                        occ = int(occ_raw) if occ_raw is not None else 0
                        if occ_raw is None:
                            detections_without_count += 1

                        cls = detection_class(category, det_type)
                        if cls is None:
                            # Macie published no category for this detection. There is
                            # no verdict to chart, so it is EXCLUDED and counted —
                            # never defaulted into a residual "Other" slice that reads
                            # as a classification somebody performed.
                            unclassified_occurrences += occ
                            if det_type not in unclassified_types:
                                unclassified_types.append(det_type)
                        else:
                            class_occurrences[cls] += occ
                            if occ_raw is None:
                                class_unmeasured[cls] += 1
                            class_types.setdefault(cls, Counter())[det_type] += 1
                            bucket_classes.setdefault(raw_bucket, Counter())[cls] += occ

                        bucket_types.setdefault(raw_bucket, [])
                        if det_type not in bucket_types[raw_bucket]:
                            bucket_types[raw_bucket].append(det_type)

            # Build response
            sensitivity_breakdown = []
            for cls, count in class_occurrences.most_common():
                # EXAMPLES ARE DRAWN FROM THIS CLASS'S OWN TYPES. They used to come
                # from the GLOBAL `type_counts.most_common(3)` and were then filtered to
                # the class — so with four or more distinct types the fourth class's
                # slice rendered with NO examples at all, because none of the three
                # globally-commonest types belonged to it.
                sensitivity_breakdown.append(SensitivityBucket(
                    category=cls,
                    count=count,
                    color=class_color(cls),
                    examples=[t for t, _ in class_types.get(cls, Counter()).most_common(3)],
                    occurrences_unmeasured=class_unmeasured.get(cls, 0),
                ))

            bucket_classifications = []
            for raw_bucket, types in bucket_types.items():
                bucket_classifications.append(S3BucketClassification(
                    # Masked HERE, and `mask_bucket_name` also applies the length cap
                    # so there is no bare slice. A `[:50]` on an unmasked name is what
                    # produced `...codebuild-sources-<account-id>-u` in the live
                    # response.
                    bucket_name=mask_bucket_name(raw_bucket) or "unknown",
                    sensitivity=_primary_sensitivity(bucket_classes.get(raw_bucket, Counter())),
                    distinct_detection_types=len(types),
                    top_detections=types[:5],
                    # Measured from the DescribeBuckets walk this request already made.
                    # Absent from the map => outside the capped walk, or Macie omitted
                    # the optional member => None. Not 0.
                    object_count=bucket_object_counts.get(raw_bucket),
                    occurrences=(
                        bucket_occurrences.get(raw_bucket, 0)
                        if bucket_occurrences_complete.get(raw_bucket) else None
                    ),
                ))

            # A bounded sweep MUST disclose its bound. Every number below is an
            # aggregate over the findings we actually read — detection counts,
            # distinct bucket names, top types — so if Macie had more findings than
            # the bound allowed, these are floors. An undisclosed "N findings
            # analyzed" reads as a total, which is the dishonest version of this.
            if findings_capped:
                note = (
                    f"{len(findings)} classification findings analyzed; sweep capped at "
                    f"{_FINDINGS_MAX_PAGES} pages of {_FINDINGS_PAGE_SIZE} and Macie holds more, "
                    f"so these counts are a floor, not a total."
                )
            else:
                note = f"{len(findings)} classification findings analyzed (all findings in scope)"

            # The findings-derived bucket count, named as what it is. This used to be
            # published as BOTH `buckets_analyzed` and `buckets_with_sensitive`, so the
            # response said "2 analyzed / 2 sensitive / no verdict count" immediately
            # beside a coverage block saying 51 monitored, 5 sensitive, 46 with a
            # verdict. Same payload, two incompatible answers, and the smaller pair had
            # the field names a reader trusts.
            note = (
                f"{note} {len(bucket_types)} distinct bucket(s) appear in the findings "
                f"sweep{' (a FLOOR - the sweep was capped)' if findings_capped else ''}; "
                f"that is a findings count, not Macie's per-bucket verdict count."
            )

            if coverage is not None:
                note = f"{note} {self._coverage_sentence(coverage)}"
            else:
                note = (
                    f"{note} Bucket coverage unknown: macie2:GetBucketStatistics did not "
                    f"answer, so the share of the estate Macie has actually classified "
                    f"is not measured here."
                )

            if unclassified_types:
                note = (
                    f"{note} {len(unclassified_types)} detection type(s) carrying "
                    f"{unclassified_occurrences} occurrence(s) had no "
                    f"sensitiveData[].category and are EXCLUDED from the classification "
                    f"chart - unclassified, not Other."
                )
            if detections_without_count:
                note = (
                    f"{note} {detections_without_count} detection(s) omitted the optional "
                    f"`count` member, so every occurrence total here is a FLOOR."
                )

            return DataSensitivityResponse(
                # The findings themselves are measured, so this stays live. The coverage
                # read fails independently and is disclosed by reads_measured and by the
                # note rather than by collapsing the whole response to live=False.
                live=True,
                source="macie" if coverage is not None else "macie-partial",
                note=note,
                # THE VERDICT COUNTS ARE MACIE'S, NOT THE SWEEP'S. Same three fields,
                # same meaning, same gate as the zero-findings branch above — and all
                # three are None when `GetBucketStatistics` did not answer, because
                # there is then no verdict count at all. `verdict_states_measured` was
                # previously omitted on this branch, which both the router docstring and
                # client.ts define as "there is no count at all" while two populated
                # numbers sat beside it.
                buckets_analyzed=(
                    self._verdict_count(coverage) if coverage is not None else None
                ),
                buckets_with_sensitive=(
                    coverage.sensitive if coverage is not None else None
                ),
                verdict_states_measured=(
                    self._verdict_states_measured(coverage) if coverage is not None else None
                ),
                buckets_with_findings=len(bucket_types),
                buckets_with_findings_is_floor=findings_capped,
                sensitivity_breakdown=sensitivity_breakdown,
                bucket_classifications=bucket_classifications[:20],
                top_sensitive_types=[t for t, _ in type_counts.most_common(10)],
                detections_unclassified=unclassified_occurrences,
                unclassified_types=unclassified_types,
                detections_without_count=detections_without_count,
                coverage=coverage,
                macie_status=status,
                macie_enabled_since=macie_enabled_since,
                reads_measured=2 if coverage is not None else 1,
                reads_attempted=2,
            )

        # Every error string below is masked before it reaches a response OR a log. An
        # AccessDeniedException from Macie quotes the CALLER's own role ARN verbatim
        # ("User: arn:aws:sts::<account-id>:assumed-role/... is not authorized"), so the
        # previous bare `logger.warning("Macie error: %s", e)` wrote the account id and
        # the role path into the container log on every denial.
        except ClientError as e:
            error_code = e.response.get("Error", {}).get("Code", "")
            safe = mask_account_id(mask_arn_in_text(str(e)))
            if error_code in ("AccessDeniedException", "UnauthorizedAccess"):
                logger.info("Macie access denied: %s", safe)
                return DataSensitivityResponse(
                    live=False,
                    source="macie",
                    note="Access denied to Macie",
                    setup_guidance=self._get_setup_guidance("access_denied"),
                )
            logger.warning("Macie error: %s", safe)
            return DataSensitivityResponse(
                live=False,
                source="macie",
                # error_code is an API error code, not free text, so it carries no
                # identifiers — but it is masked on the way out regardless, because the
                # cost of being wrong about that is a leak.
                note=f"Macie error: {mask_account_id(error_code) or 'unknown'}",
                setup_guidance=self._get_setup_guidance("error"),
            )
        except BotoCoreError as e:
            logger.warning(
                "Macie unavailable: %s", mask_account_id(mask_arn_in_text(str(e)))
            )
            return DataSensitivityResponse(
                live=False,
                source="macie",
                note="Macie service unavailable",
                setup_guidance=self._get_setup_guidance("unavailable"),
            )

    # ─────────────────── Coverage disclosure ───────────────────

    @staticmethod
    def _verdict_count(coverage: BucketCoverage) -> Optional[int]:
        """Buckets Macie actually reached a sensitivity verdict on, or None.

        Deliberately excludes `not_classified` and `classification_error`: a bucket
        Macie never opened, or failed on, has not been analyzed, and counting it as
        analyzed is how an unscanned estate reports as a surveyed one.

        `(sensitive or 0) + (not_sensitive or 0)` was wrong in both directions at
        once. It published `buckets_analyzed = 0` when Macie had simply not reported
        either verdict state — "0 buckets analyzed" reads as a measured finding, and
        on a PII posture surface understating coverage understates a real risk — and
        because `0 or 0` is 0 it made that fabrication indistinguishable from the
        genuine measured zero (Macie reported both states and both were 0, i.e. every
        bucket is not-classified or errored).

        Returns None when NEITHER verdict state was measured. When only one was, the
        sum is a FLOOR; `_verdict_states_measured` carries the count so the caller
        can say so instead of presenting a partial sum as a total.
        """
        measured = [v for v in (coverage.sensitive, coverage.not_sensitive) if v is not None]
        if not measured:
            return None
        return sum(measured)

    @staticmethod
    def _verdict_states_measured(coverage: BucketCoverage) -> int:
        """How many of the two verdict states Macie reported (0, 1, or 2).

        The disclosure that makes `_verdict_count` readable: 2 means the count is a
        total, 1 means it is a floor, 0 means there is no count at all.
        """
        return sum(
            1 for v in (coverage.sensitive, coverage.not_sensitive) if v is not None
        )

    @staticmethod
    def _coverage_sentence(coverage: BucketCoverage) -> str:
        """One sentence stating what Macie has and has not classified.

        Always names the not-classified and error counts when they are non-zero. Those
        are the numbers the fabricated "Public" slice hid, so they are the numbers that
        must be impossible to miss.

        It now also names an UNREPORTED verdict state, which is what makes
        `buckets_analyzed` honest when it is None or a floor: a state Macie did not
        report is omitted from the list above, and silence about an omission reads as
        a complete picture.
        """
        parts: list[str] = []
        unreported: list[str] = []
        if coverage.sensitive is not None:
            parts.append(f"{coverage.sensitive} with sensitive data")
        else:
            unreported.append("with-sensitive-data")
        if coverage.not_sensitive is not None:
            parts.append(f"{coverage.not_sensitive} analyzed with none found")
        else:
            unreported.append("analyzed-none-found")
        if coverage.not_classified:
            parts.append(f"{coverage.not_classified} NOT classified")
        if coverage.classification_error:
            parts.append(f"{coverage.classification_error} classification error")
        total = coverage.buckets_total
        head = f"Of {total} bucket(s) Macie monitors: " if total is not None else "Bucket states: "
        body = ", ".join(parts) if parts else "no per-state counts reported"
        tail = ""
        if coverage.not_classified or coverage.classification_error:
            tail = (
                " Buckets that are not classified or errored are excluded from the "
                "classification chart - no findings there means nobody looked, not that "
                "the data is public."
            )
        if unreported:
            tail += (
                f" Macie did not report the {' and '.join(unreported)} state(s), so the "
                "analyzed-bucket count is "
                + ("UNKNOWN" if len(unreported) == 2 else "a FLOOR")
                + " rather than a total - it is not zero."
            )
        return f"{head}{body}.{tail}"

    def _get_setup_guidance(self, reason: str) -> dict:
        """Return setup guidance based on the failure reason."""
        base = {
            "service": "Amazon Macie",
            "docs_url": "https://docs.aws.amazon.com/macie/latest/user/getting-started.html",
        }

        if reason == "not_enabled":
            return {
                **base,
                "title": "Enable Amazon Macie for data classification",
                "description": "Macie automatically discovers and classifies sensitive data in S3 buckets using machine learning.",
                "steps": [
                    "Enable Macie: aws macie2 enable-macie",
                    "Add S3 buckets for monitoring in the Macie console",
                    "Run a sensitive data discovery job",
                ],
                "cli_command": "aws macie2 enable-macie",
                "benefits": [
                    "Automatic PII/PHI/PCI detection",
                    "Continuous S3 bucket monitoring",
                    "Compliance reporting for GDPR, HIPAA, PCI-DSS",
                ],
            }
        elif reason == "no_buckets":
            return {
                **base,
                "title": "Add S3 buckets to Macie monitoring",
                "steps": [
                    "Go to Macie console > S3 buckets",
                    "Select buckets containing AI training data",
                    "Create a sensitive data discovery job",
                ],
            }
        elif reason == "access_denied":
            return {
                **base,
                "title": "IAM permissions required for Macie",
                "steps": [
                    "Add macie2:GetMacieSession permission",
                    "Add macie2:ListFindings permission",
                    "Add macie2:GetFindings permission",
                    "Add macie2:GetBucketStatistics permission",
                    "Add macie2:DescribeBuckets permission",
                ],
                "iam_policy": {
                    "Effect": "Allow",
                    "Action": [
                        "macie2:GetMacieSession",
                        "macie2:ListFindings",
                        "macie2:GetFindings",
                        # Required for the bucket-coverage states. Without it the
                        # response cannot distinguish "no sensitive data" from
                        # "never scanned", and degrades rather than guessing.
                        "macie2:GetBucketStatistics",
                        "macie2:DescribeBuckets",
                    ],
                    "Resource": "*"
                },
            }
        else:
            return {
                **base,
                "title": "Check Amazon Macie availability",
                "steps": [
                    "Verify Macie is available in your region",
                    "Check network connectivity",
                    "Verify IAM permissions",
                ],
            }
