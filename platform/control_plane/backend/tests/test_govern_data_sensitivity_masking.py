"""Two leaks and a fabricated classification, pinned.

What these tests hold in place:

  1. A bucket name that embeds the 12-digit account id is MASKED in the response.
     S3 bucket names routinely carry the account id (the live demo account's Bedrock
     invocation-log sink is `bedrock-invocation-logs-<account-id>-<region>`), and this
     field is page-wired via /govern/data/taxonomy, so it reached a browser.

     The specific trap: `mask_s3_bucket` does NOT close this. It only rewrites `s3://`
     URIs, so it leaves an account id in a BARE bucket name completely intact.
     `mask_account_id` is the helper that works, and it must run BEFORE the 50-char
     truncation — truncating first can slice the id into an 11-digit tail that no mask
     pattern matches but which still discloses almost all of it.

  2. A bucket with ZERO Macie findings is NOT classified "Public". The old code
     synthesized `SensitivityBucket(category="Public", count=<every monitored bucket>)`,
     which the pie rendered as one reassuring emerald slice over the whole estate.
     "Macie reported no findings" is a measurement; "this data is Public" is a
     classification nobody performed. Macie scanning nothing at all produces the same
     zero, so the slice inverted the risk it was supposed to show.

  3. A FAILED read is unmeasured, not clean. When GetBucketStatistics does not answer,
     the response must not report a zero-findings account as classified-and-clean —
     counts go to None and `live` degrades, because a 0 substituted for an unread value
     is indistinguishable from a measured 0.

Stubber validates fixtures against the real macie2 response shape, so a fixture missing
a required member fails the TEST with ParamValidationError rather than revealing a code
bug. Account ids are always 123456789012 — never a real one.

No detected PII VALUE appears anywhere in this file. Macie managed-data-identifier TYPE
names (e.g. USA_SOCIAL_SECURITY_NUMBER) are identifier names, not content, and are safe
to assert on; a sample of customer content never is.
"""

import datetime as dt

import boto3
from botocore.stub import Stubber

from services.govern_data_sensitivity_service import (
    GovernDataSensitivityService,
    SENSITIVITY_COLORS,
    mask_bucket_name,
)

ACCOUNT = "123456789012"
REGION = "us-east-1"

# The real shape of the leak: an account id embedded in a bare bucket name.
LEAKY_BUCKET = f"bedrock-invocation-logs-{ACCOUNT}-us-east-1"
# Long enough that the old `[:50]` truncation cut mid-name, which is how the live
# response published `...codebuild-sources-<account-id>-u`.
LEAKY_LONG_BUCKET = f"bedrock-agentcore-codebuild-sources-{ACCOUNT}-us-east-1-extra"


def _client():
    return boto3.client(
        "macie2",
        region_name=REGION,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(macie):
    svc = GovernDataSensitivityService(region=REGION)
    svc._client = lambda: macie
    return svc


def _session(status="ENABLED"):
    return {
        "status": status,
        "findingPublishingFrequency": "FIFTEEN_MINUTES",
        "createdAt": dt.datetime(2025, 4, 21, 22, 54, 36, tzinfo=dt.timezone.utc),
    }


def _aggregation(total):
    """A SensitivityAggregations member of BucketStatisticsBySensitivity."""
    return {
        "classifiableSizeInBytes": 0,
        "publiclyAccessibleCount": 0,
        "totalCount": total,
        "totalSizeInBytes": 0,
    }


def _bucket_statistics(sensitive=0, not_sensitive=0, not_classified=0, error=0):
    total = sensitive + not_sensitive + not_classified + error
    return {
        "bucketCount": total,
        "bucketStatisticsBySensitivity": {
            "sensitive": _aggregation(sensitive),
            "notSensitive": _aggregation(not_sensitive),
            "notClassified": _aggregation(not_classified),
            "classificationError": _aggregation(error),
        },
        "lastUpdated": dt.datetime(2026, 10, 22, 19, 55, 38, tzinfo=dt.timezone.utc),
    }


def _describe_buckets(names, analyzed=True, object_counts=None):
    """`object_counts` maps bucket name -> objectCount; omitted names omit the member.

    `objectCount` is OPTIONAL in the macie2 `BucketMetadata` shape, which is why a name
    left out of the map is a bucket with NO object count rather than one with zero
    objects. The response field it feeds must be None for that bucket.
    """
    object_counts = object_counts or {}
    return {
        "buckets": [
            {
                "accountId": ACCOUNT,
                "bucketName": n,
                "bucketArn": f"arn:aws:s3:::{n}",
                "region": REGION,
                "jobDetails": {"isDefinedInJob": "FALSE", "isMonitoredByJob": "FALSE"},
                **({"objectCount": object_counts[n]} if n in object_counts else {}),
                **(
                    {
                        "lastAutomatedDiscoveryTime": dt.datetime(
                            2026, 10, 17, 7, 23, 56, tzinfo=dt.timezone.utc
                        )
                    }
                    if analyzed
                    else {}
                ),
            }
            for n in names
        ]
    }


def _finding(bucket, det_type):
    return {
        "id": f"finding-{det_type.lower()}",
        "type": "SensitiveData:S3Object/Personal",
        "category": "CLASSIFICATION",
        "accountId": ACCOUNT,
        "severity": {"description": "High", "score": 3},
        "resourcesAffected": {
            "s3Bucket": {"name": bucket, "arn": f"arn:aws:s3:::{bucket}"},
            "s3Object": {"extension": "json"},
        },
        "classificationDetails": {
            "result": {
                "sensitiveData": [
                    {
                        "category": "PERSONAL_INFORMATION",
                        "totalCount": 1,
                        "detections": [{"type": det_type, "count": 1}],
                    }
                ]
            }
        },
    }


def _sensitive_item(category, detections, total_count=None):
    """One `sensitiveData[]` item.

    `category` is Macie's OWN verdict and is the classifier. Pass None to model the
    finding where Macie published no category at all — every member of
    `SensitiveDataItem` is optional in the macie2 model, so that is a real response,
    and the detection must come out UNCLASSIFIED rather than "Other".

    `detections` is a list of (type, count) pairs; a count of None omits the optional
    `count` member, which must contribute NOTHING rather than a fabricated 1.
    """
    item: dict = {
        "detections": [
            ({"type": t, "count": c} if c is not None else {"type": t})
            for t, c in detections
        ]
    }
    if category is not None:
        item["category"] = category
    if total_count is not None:
        item["totalCount"] = total_count
    return item


def _finding_with(bucket, items, finding_id="f-multi", finding_type="SensitiveData:S3Object/Multiple"):
    """A finding carrying arbitrary `sensitiveData[]` items for one bucket."""
    return {
        "id": finding_id,
        "type": finding_type,
        "category": "CLASSIFICATION",
        "accountId": ACCOUNT,
        "severity": {"description": "High", "score": 3},
        "resourcesAffected": {
            "s3Bucket": {"name": bucket, "arn": f"arn:aws:s3:::{bucket}"},
            "s3Object": {"extension": "json"},
        },
        "classificationDetails": {"result": {"sensitiveData": items}},
    }


# ───────────────────────── 1. The masking defect ─────────────────────────


def test_bucket_name_with_account_id_is_masked_in_the_response():
    """THE LEAK. `bucket_details[].bucket_name` returned the raw account id."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics(sensitive=1, not_sensitive=1))
    macie.add_response("describe_buckets", _describe_buckets([LEAKY_BUCKET]))
    macie.add_response("list_findings", {"findingIds": ["id-0"]})
    macie.add_response(
        "get_findings", {"findings": [_finding(LEAKY_BUCKET, "USA_SOCIAL_SECURITY_NUMBER")]}
    )

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert result.live is True
    assert result.bucket_classifications, "expected the affected bucket to be reported"
    names = [b.bucket_name for b in result.bucket_classifications]

    # The whole point: no 12-digit run survives anywhere in the response.
    for n in names:
        assert ACCOUNT not in n, f"account id leaked in bucket_name: {n}"
        assert "************" in n, f"expected a masked account id in {n}"
    # Masking preserves the governance signal — you can still tell WHICH bucket.
    assert any(n.startswith("bedrock-invocation-logs-") for n in names)
    # The managed-identifier TYPE name is signal, not content, and must survive.
    assert "USA_SOCIAL_SECURITY_NUMBER" in result.top_sensitive_types


def test_masking_runs_before_truncation_so_no_partial_account_id_survives():
    """The trap. `[:50]` applied BEFORE masking can emit an 11-digit fragment.

    mask_account_id is length-preserving (12 digits -> 12 asterisks), so masking first
    keeps the truncation offset identical while making the leak unreachable.
    """
    out = mask_bucket_name(LEAKY_LONG_BUCKET)
    assert len(out) <= 50
    assert ACCOUNT not in out
    # No run of 8+ digits either — that is what a mid-id truncation would leave behind.
    import re

    assert not re.search(r"\d{8}", out), f"partial account id survived: {out}"


def test_bucket_resolves_from_s3bucket_when_s3object_omits_bucketarn():
    """A pre-existing resolution bug this masking work exposed.

    `resourcesAffected.s3Object` is present on classification findings, so the old
    `s3Object or s3Bucket` expression always selected s3Object and the s3Bucket branch
    was dead. Every member is optional in the macie2 model, so a finding whose s3Object
    omitted `bucketArn` fell through to `s3Object.name` — a member S3Object does not
    have — and reported the bucket as the literal string "unknown" while
    `s3Bucket.name` sat populated beside it.
    """
    from services.govern_data_sensitivity_service import _resolve_bucket

    # s3Object present but carrying no bucketArn; s3Bucket.name is the real answer.
    assert (
        _resolve_bucket(
            {
                "s3Bucket": {"name": LEAKY_BUCKET, "arn": f"arn:aws:s3:::{LEAKY_BUCKET}"},
                "s3Object": {"extension": "json"},
            }
        )
        == LEAKY_BUCKET
    )
    # s3Object.bucketArn is still honoured when s3Bucket is absent.
    assert (
        _resolve_bucket({"s3Object": {"bucketArn": f"arn:aws:s3:::{LEAKY_BUCKET}"}})
        == LEAKY_BUCKET
    )
    # Nothing resolvable stays "unknown" rather than raising.
    assert _resolve_bucket({}) == "unknown"
    assert _resolve_bucket({"s3Object": {"extension": "json"}}) == "unknown"


def test_mask_s3_bucket_would_not_have_closed_this():
    """Documents WHY mask_account_id is the required helper.

    Pinned so nobody "simplifies" the fix to mask_s3_bucket, which silently reopens it.
    """
    from core.security_utils import mask_s3_bucket

    # mask_s3_bucket only rewrites s3:// URIs; a bare bucket name passes straight through.
    assert ACCOUNT in (mask_s3_bucket(LEAKY_BUCKET) or "")
    # mask_account_id is the one that works.
    assert ACCOUNT not in mask_bucket_name(LEAKY_BUCKET)


def test_an_access_denied_error_string_is_masked_before_it_is_published():
    """An AccessDeniedException quotes the CALLER's own role ARN verbatim."""
    macie = Stubber(c := _client())
    macie.add_client_error(
        "get_macie_session",
        service_error_code="ThrottlingException",
        service_message=(
            f"User: arn:aws:sts::{ACCOUNT}:assumed-role/ava-backend-role/session "
            f"is not authorized to perform: macie2:GetMacieSession"
        ),
        http_status_code=400,
    )

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert result.live is False
    assert ACCOUNT not in (result.note or ""), "account id leaked through the error note"
    assert "arn:aws" not in (result.note or ""), "ARN leaked through the error note"


# ───────────────── 2. The fabricated "Public" classification ─────────────────


def test_a_zero_finding_bucket_is_not_classified_public():
    """THE DEFECT. Zero findings used to render as a 'Public' slice over the estate."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response(
        "get_bucket_statistics",
        _bucket_statistics(sensitive=0, not_sensitive=41, not_classified=2, error=3),
    )
    macie.add_response("describe_buckets", _describe_buckets(["bucket-a", "bucket-b"]))
    macie.add_response("list_findings", {"findingIds": []})

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert result.live is True, "a measured zero is still a measurement"

    # No slice at all, and specifically not a reassuring one.
    categories = [b.category for b in result.sensitivity_breakdown]
    assert "Public" not in categories
    assert result.sensitivity_breakdown == [], "unmeasured buckets are EXCLUDED, not charted"

    # The colour key that made the fabrication possible is gone, so re-adding the slice
    # cannot be done silently.
    assert "Public" not in SENSITIVITY_COLORS


def test_the_not_classified_count_is_measured_and_disclosed():
    """The third state. 2 buckets Macie never classified are reported as such."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response(
        "get_bucket_statistics",
        _bucket_statistics(sensitive=0, not_sensitive=41, not_classified=2, error=3),
    )
    macie.add_response("describe_buckets", _describe_buckets(["bucket-a", "bucket-b"]))
    macie.add_response("list_findings", {"findingIds": []})

    with macie:
        result = _service(c)._fetch_sensitivity()

    cov = result.coverage
    assert cov is not None
    assert cov.buckets_total == 46
    assert cov.sensitive == 0
    assert cov.not_sensitive == 41
    assert cov.not_classified == 2
    assert cov.classification_error == 3

    # "Analyzed" must exclude the buckets Macie never opened or errored on.
    assert result.buckets_analyzed == 41, "unscanned buckets must not count as analyzed"

    # The count the fabricated slice hid has to be impossible to miss in the note.
    assert "NOT classified" in (result.note or "")
    assert "nobody looked" in (result.note or "")


def test_an_empty_bucket_count_still_reports_no_buckets_monitored():
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics())
    macie.add_response("describe_buckets", {"buckets": []})
    macie.add_response("list_findings", {"findingIds": []})

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert result.live is True
    assert result.buckets_analyzed == 0
    assert result.sensitivity_breakdown == []
    assert result.setup_guidance is not None


# ───────────────── 3. A failed read is unmeasured, not clean ─────────────────


def test_a_failed_coverage_read_is_not_reported_as_a_clean_account():
    """Zero findings + unreadable coverage must NOT read as classified-and-clean."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_client_error(
        "get_bucket_statistics",
        service_error_code="AccessDeniedException",
        service_message=f"User: arn:aws:sts::{ACCOUNT}:assumed-role/ava is not authorized",
        http_status_code=403,
    )
    macie.add_response("list_findings", {"findingIds": []})

    with macie:
        result = _service(c)._fetch_sensitivity()

    # Degraded, because nobody can say whether the zero means clean or unscanned.
    assert result.live is False
    assert result.source == "macie-partial"
    assert result.coverage is None, "a failed read is None, never a zeroed object"
    assert result.sensitivity_breakdown == []
    # The honest-degrade triple carries a measured/attempted count.
    assert result.reads_measured == 1
    assert result.reads_attempted == 2
    assert "not evidence of clean data" in (result.note or "")
    assert ACCOUNT not in (result.note or "")


def test_findings_survive_a_failed_coverage_read_but_live_discloses_the_floor():
    """Real findings are still real; the coverage gap is disclosed, not hidden."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_client_error(
        "get_bucket_statistics",
        service_error_code="ThrottlingException",
        service_message="Rate exceeded",
        http_status_code=400,
    )
    macie.add_response("list_findings", {"findingIds": ["id-0"]})
    macie.add_response(
        "get_findings", {"findings": [_finding(LEAKY_BUCKET, "USA_SOCIAL_SECURITY_NUMBER")]}
    )

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert result.live is True, "the findings were measured"
    assert result.source == "macie-partial"
    assert result.coverage is None
    assert result.reads_measured == 1 and result.reads_attempted == 2
    assert "not measured" in (result.note or "")
    # And the leak stays closed on this path too.
    assert all(ACCOUNT not in b.bucket_name for b in result.bucket_classifications)


def test_a_partially_reported_sensitivity_state_is_none_not_zero():
    """A state Macie omits is unmeasured. None, never 0."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response(
        "get_bucket_statistics",
        {
            "bucketCount": 5,
            # notClassified / classificationError deliberately absent.
            "bucketStatisticsBySensitivity": {
                "sensitive": _aggregation(1),
                "notSensitive": _aggregation(4),
            },
        },
    )
    macie.add_response("describe_buckets", _describe_buckets(["bucket-a"]))
    macie.add_response("list_findings", {"findingIds": []})

    with macie:
        result = _service(c)._fetch_sensitivity()

    cov = result.coverage
    assert cov is not None
    assert cov.sensitive == 1
    assert cov.not_sensitive == 4
    assert cov.not_classified is None, "an unreported state is None, not 0"
    assert cov.classification_error is None


def test_never_analyzed_is_a_floor_when_the_bucket_walk_is_capped():
    """Per-resource fan-out caps are disclosed, and the cap does not become a total."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics(not_sensitive=600))
    # Five pages, each still handing back a nextToken => the cap bit.
    for _ in range(5):
        page = _describe_buckets([f"b-{i}" for i in range(50)], analyzed=False)
        page["nextToken"] = "more-exist"
        macie.add_response("describe_buckets", page)
    macie.add_response("list_findings", {"findingIds": []})

    with macie:
        result = _service(c)._fetch_sensitivity()

    cov = result.coverage
    assert cov is not None
    assert cov.never_analyzed_is_floor is True
    assert cov.buckets_examined == 250
    assert cov.never_analyzed == 250
    assert "FLOOR" in (cov.note or "")


def test_macie_not_enabled_degrades_without_fabricating_a_breakdown():
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session(status="PAUSED"))

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert result.live is False
    assert result.macie_status == "PAUSED"
    assert result.sensitivity_breakdown == []
    assert result.coverage is None
    assert result.setup_guidance is not None


def test_macie_enabled_since_is_reported_so_a_young_session_is_visible():
    """A session enabled minutes ago has had no time to classify anything."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics(not_sensitive=1))
    macie.add_response("describe_buckets", _describe_buckets(["bucket-a"]))
    macie.add_response("list_findings", {"findingIds": []})

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert result.macie_status == "ENABLED"
    assert (result.macie_enabled_since or "").startswith("2025-04-21")


# ══════════════════════════════════════════════════════════════════════════════════════
# 4. CLASSIFY FROM MACIE'S OWN CATEGORY, NOT FROM THE DETECTION TYPE NAME
#
# `sd["category"]` was read into a local and never used. Classification came from six
# hand-written substring lists over the detection TYPE name, whose Credentials list
# covered only PASSWORD / SECRET / API_KEY / TOKEN / CREDENTIAL.
#
# Measured 2026-11-02 by a paginated `macie2:list_managed_data_identifiers` in
# us-east-1 (166 identifiers): Macie publishes 9 CREDENTIALS identifiers, and FIVE of
# them matched none of those keywords — HTTP_BASIC_AUTH_HEADER, OPENSSH_PRIVATE_KEY,
# PGP_PRIVATE_KEY, PKCS, PUTTY_PRIVATE_KEY. A leaked private key was therefore filed
# "Other" (grey) by this card while the sibling Macie card, which reads the
# authoritative category, filed the SAME finding "Credentials" (red).
#
# Identifier NAMES are not content and are safe to assert on. No detected value is.
# ══════════════════════════════════════════════════════════════════════════════════════

# Every CREDENTIALS identifier Macie published on the measurement date.
LIVE_CREDENTIALS_IDENTIFIERS = [
    "AWS_CREDENTIALS",
    "GCP_API_KEY",
    "HTTP_BASIC_AUTH_HEADER",
    "JSON_WEB_TOKEN",
    "OPENSSH_PRIVATE_KEY",
    "PGP_PRIVATE_KEY",
    "PKCS",
    "PUTTY_PRIVATE_KEY",
    "STRIPE_CREDENTIALS",
]

# The five that the deleted type-name classifier could not see.
CREDENTIALS_THE_OLD_KEYWORDS_MISSED = [
    "HTTP_BASIC_AUTH_HEADER",
    "OPENSSH_PRIVATE_KEY",
    "PGP_PRIVATE_KEY",
    "PKCS",
    "PUTTY_PRIVATE_KEY",
]


def test_every_live_macie_credentials_identifier_classifies_as_credentials():
    """THE DEFECT, at the classifier. Value assertion, not a substring match."""
    from core.macie_classification import detection_class

    for det_type in LIVE_CREDENTIALS_IDENTIFIERS:
        assert detection_class("CREDENTIALS", det_type) == "Credentials", det_type

    # And specifically the five that used to fall through to "Other".
    for det_type in CREDENTIALS_THE_OLD_KEYWORDS_MISSED:
        assert detection_class("CREDENTIALS", det_type) == "Credentials", det_type


def test_a_private_key_finding_is_charted_as_credentials_not_other():
    """End to end: `sd.category == CREDENTIALS` + type `PKCS` must chart Credentials.

    PKCS contains no substring of PASSWORD / SECRET / API_KEY / TOKEN / CREDENTIAL, nor
    of any PII / PCI / PHI / Regulatory keyword, so under the old classifier this exact
    finding produced `category="Other"` with the slate colour.
    """
    from core.macie_classification import CLASS_COLORS

    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics(sensitive=1, not_sensitive=1))
    macie.add_response("describe_buckets", _describe_buckets(["keys-bucket"]))
    macie.add_response("list_findings", {"findingIds": ["id-0"]})
    macie.add_response(
        "get_findings",
        {
            "findings": [
                _finding_with(
                    "keys-bucket",
                    [_sensitive_item("CREDENTIALS", [("PKCS", 3)], total_count=3)],
                )
            ]
        },
    )

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert result.live is True
    categories = [b.category for b in result.sensitivity_breakdown]
    assert categories == ["Credentials"], categories
    assert "Other" not in categories

    bucket = result.sensitivity_breakdown[0]
    # The occurrence count, not a count of types and not a fabricated 1.
    assert bucket.count == 3
    assert bucket.color == CLASS_COLORS["Credentials"]
    assert bucket.examples == ["PKCS"]

    # The bucket's own label comes from the same classifier.
    assert [b.sensitivity for b in result.bucket_classifications] == ["Credentials"]


def test_flipping_the_fixture_category_moves_the_slice_so_the_category_is_the_input():
    """Proves the CATEGORY drives the answer, not the type name.

    Same detection type (`PKCS`), different `sd.category`. If anything still classified
    from the type name, both runs would land in the same bucket.
    """
    from core.macie_classification import detection_class

    assert detection_class("CREDENTIALS", "PKCS") == "Credentials"
    assert detection_class("FINANCIAL_INFORMATION", "PKCS") == "PCI/Financial"
    assert detection_class("PERSONAL_INFORMATION", "PKCS") == "PII"
    assert detection_class("CUSTOM_IDENTIFIER", "PKCS") == "Custom"


def test_the_two_cards_on_the_page_use_ONE_vocabulary():
    """The user-visible half of the defect: two cards, two answers, same finding.

    `govern_macie_service` classified the same credentials finding from the finding TYPE
    and got "Credentials"; this module got "Other" from the type NAME. Both labels and
    both palettes now come from `core.macie_classification`.
    """
    from core.macie_classification import CLASS_COLORS, detection_class
    from services.govern_data_sensitivity_service import SENSITIVITY_COLORS
    from services.govern_macie_service import _finding_type_class

    assert detection_class("CREDENTIALS", "PKCS") == _finding_type_class(
        "SensitiveData:S3Object/Credentials"
    )
    assert detection_class("FINANCIAL_INFORMATION", "CREDIT_CARD_NUMBER") == (
        _finding_type_class("SensitiveData:S3Object/Financial")
    )
    # One palette object, not two dicts that agree today.
    assert SENSITIVITY_COLORS is CLASS_COLORS
    # The fabrication key stays unreachable.
    assert "Public" not in SENSITIVITY_COLORS


def test_health_identifiers_split_out_as_phi_including_the_three_the_old_list_missed():
    """PHI is a refinement INSIDE PERSONAL_INFORMATION, and the keyword list was stale.

    Checked against the live 166-identifier list: the old `_PHI_KEYWORDS` entries NPI,
    DEA_, HCPCS, MEDICAID, PATIENT and DIAGNOSIS match NO identifier Macie publishes,
    while three real health identifiers matched nothing and were filed plain PII.
    """
    from core.macie_classification import detection_class

    for det_type in (
        "UK_NHS_NUMBER",
        "USA_NATIONAL_PROVIDER_IDENTIFIER",
        "USA_NATIONAL_DRUG_CODE",
        "USA_MEDICARE_BENEFICIARY_IDENTIFIER",
        "CANADA_HEALTH_NUMBER",
        "MEDICAL_DEVICE_UDI",
        "US_DRUG_ENFORCEMENT_AGENCY_NUMBER",
    ):
        assert detection_class("PERSONAL_INFORMATION", det_type) == "PHI", det_type

    # Ordinary PII stays PII.
    assert detection_class("PERSONAL_INFORMATION", "USA_SOCIAL_SECURITY_NUMBER") == "PII"
    assert detection_class("PERSONAL_INFORMATION", "UK_PASSPORT_NUMBER") == "PII"

    # The refinement is confined to Macie's PERSONAL_INFORMATION verdict. A
    # customer-authored CUSTOM_IDENTIFIER called "HEALTH_SOMETHING" is not evidence
    # about someone else's naming scheme.
    assert detection_class("CUSTOM_IDENTIFIER", "MY_HEALTH_RULE") == "Custom"


def test_a_detection_with_no_category_is_unclassified_and_excluded_not_other():
    """Macie said nothing, so neither do we. Excluded from the pie, counted in the note.

    `SensitiveDataItem` declares no required members, so an absent `category` is a real
    response. Defaulting it into "Other" publishes a grey slice that reads as a
    classification somebody performed.
    """
    from core.macie_classification import UNCLASSIFIED, detection_class

    assert detection_class(None, "PKCS") is None
    assert detection_class("", "PKCS") is None
    assert detection_class("SOMETHING_AWS_ADDED_LATER", "PKCS") is None

    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics(sensitive=1, not_sensitive=1))
    macie.add_response("describe_buckets", _describe_buckets(["mystery-bucket"]))
    macie.add_response("list_findings", {"findingIds": ["id-0"]})
    macie.add_response(
        "get_findings",
        {
            "findings": [
                _finding_with(
                    "mystery-bucket",
                    [_sensitive_item(None, [("PKCS", 7)], total_count=7)],
                )
            ]
        },
    )

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert result.sensitivity_breakdown == [], "no verdict means no slice, not an Other slice"
    assert result.detections_unclassified == 7
    assert result.unclassified_types == ["PKCS"]
    assert "EXCLUDED from the classification chart" in (result.note or "")
    # The bucket is still reported, labelled honestly.
    assert [b.sensitivity for b in result.bucket_classifications] == [UNCLASSIFIED]


def test_a_tied_bucket_is_Mixed_and_does_not_depend_on_the_hash_seed():
    """`max(set(x), key=x.count)` tie-broke by SET ITERATION ORDER over strings.

    Set order for `str` is seeded by PYTHONHASHSEED, so on the live 1-1 tie the bucket
    was published as one class or the other at random across container restarts. A tie
    is now reported as a tie.
    """
    from collections import Counter

    from services.govern_data_sensitivity_service import _primary_sensitivity

    assert _primary_sensitivity(Counter({"Credentials": 1, "PII": 1})) == "Mixed"
    assert _primary_sensitivity(Counter({"Credentials": 1, "PII": 1, "PHI": 1})) == "Mixed"
    # A clear winner is still named, and it is named by OCCURRENCES, not by how many
    # distinct types happened to carry it.
    assert _primary_sensitivity(Counter({"Credentials": 4000, "PII": 1})) == "Credentials"
    assert _primary_sensitivity(Counter({"PII": 2, "Credentials": 1})) == "PII"
    assert _primary_sensitivity(Counter()) == "Unclassified"


def test_the_tied_bucket_label_is_Mixed_end_to_end():
    """Same tie, through the service, so the fix is not confined to the helper."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics(sensitive=1, not_sensitive=1))
    macie.add_response("describe_buckets", _describe_buckets(["tied-bucket"]))
    macie.add_response("list_findings", {"findingIds": ["id-0"]})
    macie.add_response(
        "get_findings",
        {
            "findings": [
                _finding_with(
                    "tied-bucket",
                    [
                        _sensitive_item("CREDENTIALS", [("PKCS", 1)], total_count=1),
                        _sensitive_item(
                            "PERSONAL_INFORMATION",
                            [("USA_SOCIAL_SECURITY_NUMBER", 1)],
                            total_count=1,
                        ),
                    ],
                )
            ]
        },
    )

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert [b.sensitivity for b in result.bucket_classifications] == ["Mixed"]
    # Both classes are still charted; only the bucket's single-label summary is "Mixed".
    assert sorted(b.category for b in result.sensitivity_breakdown) == [
        "Credentials",
        "PII",
    ]


def test_examples_come_from_the_class_not_from_the_global_top_three():
    """Latent sub-bug: `type_counts.most_common(3)` was computed GLOBALLY and then
    filtered to the class, so the 4th distinct class rendered a slice with no example.
    """
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics(sensitive=1, not_sensitive=1))
    macie.add_response("describe_buckets", _describe_buckets(["wide-bucket"]))
    macie.add_response("list_findings", {"findingIds": ["id-0"]})
    macie.add_response(
        "get_findings",
        {
            "findings": [
                _finding_with(
                    "wide-bucket",
                    [
                        # Three loud PII types, so they own the global top three...
                        _sensitive_item(
                            "PERSONAL_INFORMATION",
                            [
                                ("USA_SOCIAL_SECURITY_NUMBER", 500),
                                ("UK_PASSPORT_NUMBER", 400),
                                ("PHONE_NUMBER", 300),
                            ],
                            total_count=1200,
                        ),
                        # ...and one quiet Credentials type, which used to get none.
                        _sensitive_item("CREDENTIALS", [("PKCS", 1)], total_count=1),
                    ],
                )
            ]
        },
    )

    with macie:
        result = _service(c)._fetch_sensitivity()

    by_cat = {b.category: b for b in result.sensitivity_breakdown}
    assert set(by_cat) == {"PII", "Credentials"}
    assert by_cat["Credentials"].examples == ["PKCS"], (
        "the quiet class must carry its own example, not the global top three"
    )
    assert "PKCS" not in by_cat["PII"].examples


# ══════════════════════════════════════════════════════════════════════════════════════
# 5. EVERY PUBLISHED NUMBER UNDER ITS OWN NAME AND ITS OWN UNIT
#
# On the has-findings path every figure was a findings-sweep aggregate wearing a
# verdict-count field name: `buckets_analyzed` and `buckets_with_sensitive` were BOTH
# `len(bucket_detections)`, `verdict_states_measured` was omitted (which the router
# docstring and client.ts both define as "there is no count at all"), `object_count`
# was the literal 0, and `sensitive_objects` was a count of distinct detection TYPES.
# The live response said 2 analyzed / 2 sensitive / no count beside a coverage block
# saying 51 monitored, 5 sensitive, 46 with a verdict.
# ══════════════════════════════════════════════════════════════════════════════════════


def _one_finding_many_buckets(bucket_statistics, bucket_names, object_counts=None):
    """Drive the has-findings path with one finding per named bucket."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", bucket_statistics)
    macie.add_response(
        "describe_buckets",
        _describe_buckets(bucket_names, object_counts=object_counts),
    )
    macie.add_response("list_findings", {"findingIds": [f"id-{i}" for i, _ in enumerate(bucket_names)]})
    macie.add_response(
        "get_findings",
        {
            "findings": [
                _finding_with(
                    n,
                    [_sensitive_item("CREDENTIALS", [("PKCS", 2)], total_count=2)],
                    finding_id=f"f-{i}",
                )
                for i, n in enumerate(bucket_names)
            ]
        },
    )
    with macie:
        return _service(c)._fetch_sensitivity()


def test_the_verdict_counts_on_the_has_findings_path_are_macies_not_the_sweeps():
    """THE DEFECT. The fixture crosses the boundary: 46 verdicts vs 2 buckets in the
    sweep, so the two numbers cannot be equal by construction.
    """
    result = _one_finding_many_buckets(
        _bucket_statistics(sensitive=5, not_sensitive=41, not_classified=2, error=3),
        ["bucket-a", "bucket-b"],
    )

    assert result.live is True
    # Macie's own account-wide verdict counts, from GetBucketStatistics.
    assert result.buckets_analyzed == 46, "sensitive + not_sensitive, not the sweep count"
    assert result.buckets_with_sensitive == 5
    # Previously omitted on this path, which the contract defines as "no count at all"
    # while two populated numbers sat beside it.
    assert result.verdict_states_measured == 2
    # The findings-derived count, under its own name, with its own floor flag.
    assert result.buckets_with_findings == 2
    assert result.buckets_with_findings_is_floor is False
    # And the response says which is which rather than leaving the reader to guess.
    assert "not Macie's per-bucket verdict count" in (result.note or "")


def test_a_failed_coverage_read_leaves_all_three_verdict_fields_none_on_this_path():
    """A findings sweep cannot substitute for a verdict count. None, never a number."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_client_error(
        "get_bucket_statistics",
        service_error_code="AccessDeniedException",
        service_message="not authorized",
        http_status_code=403,
    )
    macie.add_response("list_findings", {"findingIds": ["id-0"]})
    macie.add_response(
        "get_findings",
        {
            "findings": [
                _finding_with(
                    "bucket-a",
                    [_sensitive_item("CREDENTIALS", [("PKCS", 2)], total_count=2)],
                )
            ]
        },
    )

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert result.buckets_analyzed is None
    assert result.buckets_with_sensitive is None
    assert result.verdict_states_measured is None
    # The sweep DID answer, so its own count is a measurement and still travels.
    assert result.buckets_with_findings == 1
    assert result.live is True and result.source == "macie-partial"


def test_the_findings_bucket_count_declares_itself_a_floor_when_the_sweep_is_capped():
    """Five full pages still handing back a token => the findings count is a floor."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics(sensitive=1, not_sensitive=1))
    macie.add_response("describe_buckets", _describe_buckets(["bucket-a"]))
    for _ in range(5):
        macie.add_response(
            "list_findings",
            {"findingIds": [f"id-{i}" for i in range(50)], "nextToken": "more-exist"},
        )
    for _ in range(5):
        macie.add_response(
            "get_findings",
            {
                "findings": [
                    _finding_with(
                        "bucket-a",
                        [_sensitive_item("CREDENTIALS", [("PKCS", 1)], total_count=1)],
                        finding_id=f"f-{i}",
                    )
                    for i in range(50)
                ]
            },
        )

    with macie:
        result = _service(c)._fetch_sensitivity()

    assert result.buckets_with_findings_is_floor is True
    assert "FLOOR" in (result.note or "")


def test_object_count_is_measured_from_describe_buckets_and_none_when_it_is_not():
    """`object_count=0  # Would need additional API call` was false on both halves.

    DescribeBuckets is already called in the same request and its BucketMetadata carries
    `objectCount`. The member is OPTIONAL, so a bucket that omits it — or that the
    capped walk never reached — is None, not 0.
    """
    result = _one_finding_many_buckets(
        _bucket_statistics(sensitive=2, not_sensitive=10),
        ["counted-bucket", "uncounted-bucket"],
        object_counts={"counted-bucket": 1734},
    )

    by_name = {b.bucket_name: b for b in result.bucket_classifications}
    assert by_name["counted-bucket"].object_count == 1734
    assert by_name["uncounted-bucket"].object_count is None, "unmeasured is None, not 0"
    assert all(b.object_count != 0 for b in result.bucket_classifications)


def test_the_type_count_and_the_occurrence_count_are_separate_fields():
    """`sensitive_objects` was `len(detections)` — distinct TYPES under an object name.

    The occurrence total was read one line earlier (`sensitiveData[].totalCount`) and
    discarded. Both numbers now exist, under names that say what they are.
    """
    from services.govern_data_sensitivity_service import S3BucketClassification

    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics(sensitive=1, not_sensitive=1))
    macie.add_response("describe_buckets", _describe_buckets(["busy-bucket"]))
    macie.add_response("list_findings", {"findingIds": ["id-0"]})
    macie.add_response(
        "get_findings",
        {
            "findings": [
                _finding_with(
                    "busy-bucket",
                    [
                        _sensitive_item(
                            "CREDENTIALS",
                            [("PKCS", 900), ("AWS_CREDENTIALS", 100)],
                            total_count=1000,
                        )
                    ],
                )
            ]
        },
    )

    with macie:
        result = _service(c)._fetch_sensitivity()

    (bucket,) = result.bucket_classifications
    assert bucket.distinct_detection_types == 2
    assert bucket.occurrences == 1000, "the occurrence total, not the type count"
    # The misnamed field is gone, so nothing can read a type count as an object count.
    assert not hasattr(bucket, "sensitive_objects")
    assert "sensitive_objects" not in {f for f in S3BucketClassification.__dataclass_fields__}


def test_an_absent_total_count_makes_occurrences_none_rather_than_a_short_sum():
    """`sensitiveData[].totalCount` is optional too, so it needs an UNMEASURED path."""
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics(sensitive=1, not_sensitive=1))
    macie.add_response("describe_buckets", _describe_buckets(["quiet-bucket"]))
    macie.add_response("list_findings", {"findingIds": ["id-0"]})
    macie.add_response(
        "get_findings",
        {
            "findings": [
                _finding_with(
                    "quiet-bucket",
                    [_sensitive_item("CREDENTIALS", [("PKCS", 5)])],  # no totalCount
                )
            ]
        },
    )

    with macie:
        result = _service(c)._fetch_sensitivity()

    (bucket,) = result.bucket_classifications
    assert bucket.occurrences is None, "Macie reported no total; that is not 0"
    assert bucket.distinct_detection_types == 1


def test_an_absent_detection_count_is_not_fabricated_as_one_occurrence():
    """`detection.get("count", 1)` invented an occurrence Macie never reported.

    `DefaultDetection.count` is optional in the macie2 model. An absent count now adds
    NOTHING to the class total and makes that total a disclosed FLOOR instead.
    """
    macie = Stubber(c := _client())
    macie.add_response("get_macie_session", _session())
    macie.add_response("get_bucket_statistics", _bucket_statistics(sensitive=1, not_sensitive=1))
    macie.add_response("describe_buckets", _describe_buckets(["uncounted-bucket"]))
    macie.add_response("list_findings", {"findingIds": ["id-0"]})
    macie.add_response(
        "get_findings",
        {
            "findings": [
                _finding_with(
                    "uncounted-bucket",
                    [_sensitive_item("CREDENTIALS", [("PKCS", None)], total_count=4)],
                )
            ]
        },
    )

    with macie:
        result = _service(c)._fetch_sensitivity()

    (slice_,) = result.sensitivity_breakdown
    assert slice_.category == "Credentials"
    assert slice_.count == 0, "an uncounted detection contributes nothing, not 1"
    assert slice_.occurrences_unmeasured == 1
    assert result.detections_without_count == 1
    assert "is a FLOOR" in (result.note or "")


def test_two_buckets_agreeing_on_their_first_50_characters_stay_two_buckets():
    """The grouping key was the MASKED name, which `mask_bucket_name` truncates at 50.

    Two long bucket names that agree for 50 characters therefore merged into one row and
    the bucket count became a second, undisclosed floor. Grouping now uses the raw name.
    """
    # A real shape: the live account's CodeBuild sources bucket already exceeds 50
    # characters before any suffix (`mask_account_id` is length-preserving, so masking
    # does not shorten it), which is how this collision is reachable in practice.
    base = f"bedrock-agentcore-codebuild-sources-{ACCOUNT}-us-east-1"
    assert len(base) > 50, "fixture must exceed the truncation cap"
    name_a = f"{base}-alpha"
    name_b = f"{base}-bravo"
    assert mask_bucket_name(name_a) == mask_bucket_name(name_b), (
        "fixture must actually collide after truncation or it proves nothing"
    )

    result = _one_finding_many_buckets(
        _bucket_statistics(sensitive=2, not_sensitive=10),
        [name_a, name_b],
    )

    assert result.buckets_with_findings == 2, "two distinct buckets, not one merged row"
    assert len(result.bucket_classifications) == 2
    # Masking still holds on both rows.
    assert all(ACCOUNT not in b.bucket_name for b in result.bucket_classifications)


# ══════════════════════════════════════════════════════════════════════════════════════
# 6. THE CORRECTED NAMES HAVE TO REACH THE WIRE
#
# A rename that stops at the dataclass just moves the type lie one layer out. Both of
# these fields are page-wired via /govern/data/taxonomy, so the ROUTE is where a reader
# meets them.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_sensitivity_route_publishes_the_corrected_field_names(monkeypatch):
    """`sensitive_objects` is gone, `object_count` can be null, and the two bucket
    counts arrive under two different names."""
    import api.routes.govern_data_catalog as catalog_route
    from services.govern_data_sensitivity_service import (
        BucketCoverage,
        DataSensitivityResponse,
        S3BucketClassification,
        SensitivityBucket,
    )

    payload = DataSensitivityResponse(
        live=True,
        source="macie",
        note="measured",
        buckets_analyzed=46,
        buckets_with_sensitive=5,
        verdict_states_measured=2,
        buckets_with_findings=2,
        buckets_with_findings_is_floor=True,
        sensitivity_breakdown=[
            SensitivityBucket(
                category="Credentials",
                count=3,
                color="#dc2626",
                examples=["PKCS"],
                occurrences_unmeasured=1,
            )
        ],
        bucket_classifications=[
            S3BucketClassification(
                bucket_name="keys-bucket",
                sensitivity="Credentials",
                distinct_detection_types=2,
                top_detections=["PKCS", "AWS_CREDENTIALS"],
                object_count=1734,
                occurrences=1000,
            ),
            # Outside the capped DescribeBuckets walk: both numbers unmeasured.
            S3BucketClassification(
                bucket_name="unwalked-bucket",
                sensitivity="Mixed",
                distinct_detection_types=1,
                top_detections=["PKCS"],
            ),
        ],
        detections_unclassified=7,
        unclassified_types=["JSON_WEB_TOKEN"],
        detections_without_count=1,
        coverage=BucketCoverage(buckets_total=51, sensitive=5, not_sensitive=41),
    )

    class _Svc:
        def __init__(self, region):
            pass

        def get_sensitivity_summary(self):
            return payload

    monkeypatch.setattr(catalog_route, "GovernDataSensitivityService", _Svc)
    out = catalog_route.get_data_sensitivity(_=None)

    details = out["bucket_details"]
    assert [d["distinct_detection_types"] for d in details] == [2, 1]
    assert all("sensitive_objects" not in d for d in details), (
        "the misnamed field must not survive on the wire"
    )
    assert details[0]["object_count"] == 1734, "measured from DescribeBuckets, not 0"
    assert details[1]["object_count"] is None, "unmeasured is null on the wire, never 0"
    assert details[0]["occurrences"] == 1000
    assert details[1]["occurrences"] is None

    # Two counts, two names, and the gate that makes the first pair readable.
    assert out["buckets_analyzed"] == 46
    assert out["buckets_with_sensitive"] == 5
    assert out["verdict_states_measured"] == 2
    assert out["buckets_with_findings"] == 2
    assert out["buckets_with_findings_is_floor"] is True

    # The exclusions, disclosed rather than charted.
    assert out["detections_unclassified"] == 7
    assert out["unclassified_types"] == ["JSON_WEB_TOKEN"]
    assert out["detections_without_count"] == 1
    assert out["breakdown"][0]["occurrences_unmeasured"] == 1
