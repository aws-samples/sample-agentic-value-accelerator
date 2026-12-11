"""The audit posture surface must never report "we were not allowed to look" as "it is absent".

These tests exist because this endpoint's whole value is that an adversarial reader cannot
dent it, and there are exactly three ways to break that promise:

  1. Treat an API that answers "never configured" with an EMPTY HTTP 200 BODY as a failed
     call, producing `cannot_determine` for a control that was in fact measured absent. Two
     APIs here do that — `logs get-data-protection-policy` and `s3api get-bucket-versioning`
     — and the empty body is indistinguishable from a silent failure unless the code looks
     for it on purpose.
  2. Treat an AccessDenied as `not_met`, manufacturing a finding out of an IAM gap. This is
     the worst of the three: it is an accusation about the customer's controls built out of
     a fact about AVA's permissions, and it is unfalsifiable from the response.
  3. Leak an AWS account id. The invocation-log bucket NAME embeds it
     (`bedrock-invocation-logs-<account>-<region>`), and so do AWS error MESSAGES
     ("...for owner '<account>' cannot be found"), so both paths are pinned.

Every AWS call is stubbed. `GovernAuditPostureService._clients` is a plain dict of lazily
created boto3 clients keyed `service@region`, so a fake is injected by assignment — no
patching, and the test therefore also pins that the service talks to the regions it was
constructed with.
"""

import ast
import inspect
import json
import pathlib

import pytest
from botocore.exceptions import ClientError

from core import ttl_cache
from services import govern_audit_posture_service as svcmod
from services.govern_audit_posture_service import (
    BP01_STEP_TITLES,
    BP02_STEP_TITLES,
    CAPABILITY_INTENT_CLAUSES,
    GovernAuditPostureService,
    _all_or_nothing,
    _policy_tamper_shape,
)

GOVERN_REGION = "us-east-1"
CONTROL_REGION = "us-east-2"
ACCOUNT = "123456789012"
BUCKET = f"bedrock-invocation-logs-{ACCOUNT}-{GOVERN_REGION}"
LOG_GROUP = "/aws/bedrock/model-invocations"
TABLES = ("fsi-control-plane-govern-audit", "fsi-control-plane-govern-operations")


# ─────────────────────────────────────────────────────────────────────────────────────
# Fakes. Each one is a minimal double for exactly the calls one probe makes.
# ─────────────────────────────────────────────────────────────────────────────────────


def _client_error(code, op="Op"):
    return ClientError(
        # A realistic message, WITH the account id in it, because the point of the leak
        # test is that this string must never reach the response.
        {"Error": {"Code": code, "Message": f"Denied for owner '{ACCOUNT}' on {op}"}},
        op,
    )


class FakeBedrock:
    def __init__(self, config=None, raises=None):
        self._config = config
        self._raises = raises

    def get_model_invocation_logging_configuration(self):
        if self._raises:
            raise self._raises
        if self._config is None:
            # Not configured: HTTP 200, no loggingConfig. An ANSWER, not a failure.
            return {"ResponseMetadata": {"HTTPStatusCode": 200}}
        return {"loggingConfig": self._config}


class FakeLogs:
    """Stands in for CloudWatch Logs in BOTH regions."""

    def __init__(self, dpp="empty", account_policies=0, groups=None, raises=None):
        self._dpp = dpp
        self._account_policies = account_policies
        self._groups = groups if groups is not None else {
            LOG_GROUP: {"retentionInDays": 30, "storedBytes": 17_913_069},
            "aws/spans": {"retentionInDays": 30, "storedBytes": 1_235_595_673},
        }
        self._raises = raises

    def get_data_protection_policy(self, logGroupIdentifier):
        if self._dpp == "empty":
            # THE empty body. Exit 0, nothing in it. The group exists; no policy.
            return {"ResponseMetadata": {"HTTPStatusCode": 200}}
        if self._dpp == "present":
            return {"logGroupIdentifier": logGroupIdentifier, "policyDocument": "{}"}
        if self._dpp == "missing":
            raise _client_error("ResourceNotFoundException", "GetDataProtectionPolicy")
        if self._dpp == "denied":
            raise _client_error("AccessDeniedException", "GetDataProtectionPolicy")
        raise AssertionError(f"unknown dpp mode {self._dpp}")

    def describe_account_policies(self, policyType):
        if self._raises:
            raise self._raises
        return {"accountPolicies": [{"policyName": "p"}] * self._account_policies}

    def describe_log_groups(self, logGroupNamePrefix, limit=50, nextToken=None):
        if self._raises:
            raise self._raises
        return {
            "logGroups": [
                {"logGroupName": n, **v}
                for n, v in self._groups.items()
                if n.startswith(logGroupNamePrefix)
            ]
        }


class FakeLogsDescribeGroupsDenied(FakeLogs):
    """CloudWatch Logs is up for every call EXCEPT describe-log-groups.

    `FakeLogs(raises=...)` fails every logs call at once, which is the both-probes-down
    scenario. This one fails exactly ONE probe (`log_groups`) while `bedrock_logging`
    answers normally — the partial failure that the old all-or-nothing guard in
    `_hop_coverage` could not see, and the reason the single-probe case shipped.
    """

    def __init__(self, code="AccessDeniedException", **kw):
        super().__init__(**kw)
        self._code = code

    def describe_log_groups(self, logGroupNamePrefix, limit=50, nextToken=None):
        raise _client_error(self._code, "DescribeLogGroups")


class FakeS3:
    def __init__(self, versioning="empty", policy="allow-only", lock="absent",
                 encryption="aes256", lifecycle="absent", retention="all"):
        self._versioning = versioning
        self._policy = policy
        self._lock = lock
        self._encryption = encryption
        self._lifecycle = lifecycle
        #: Retention COVERAGE of the stored versions, independent of `lock`. The two are
        #: separate knobs because the whole point of NR-06 is that they come apart:
        #:   "all"     every sampled version carries retention
        #:   "none"    the bucket flag is on and NOT ONE version is retained - the real
        #:             state after enabling Object Lock over a bucket that already held
        #:             objects, because a default retention is not retroactive
        #:   "partial" some retained, some not
        #:   "denied"  GetObjectRetention is not permitted -> unmeasured, never "unretained"
        #:   "empty"   the bucket holds no versions at all
        #:   "list-denied" the sample FRAME is unreadable -> no sample exists
        #:   "truncated" nothing retained AND the bucket holds more versions than the
        #:             sample reached - the live shape, where the counts are a lower bound
        #:             on the work outstanding rather than a census of the estate
        self._retention = retention

    def get_bucket_versioning(self, Bucket):
        if self._versioning == "empty":
            # THE second empty body. Versioning was NEVER enabled.
            return {"ResponseMetadata": {"HTTPStatusCode": 200}}
        if self._versioning == "enabled":
            return {"Status": "Enabled", "MFADelete": "Enabled"}
        if self._versioning == "suspended":
            return {"Status": "Suspended"}
        if self._versioning == "denied":
            raise _client_error("AccessDenied", "GetBucketVersioning")
        raise AssertionError(f"unknown versioning mode {self._versioning}")

    def get_bucket_policy(self, Bucket):
        if self._policy == "absent":
            raise _client_error("NoSuchBucketPolicy", "GetBucketPolicy")
        if self._policy == "denied":
            raise _client_error("AccessDenied", "GetBucketPolicy")
        if self._policy == "deny-tamper":
            doc = {"Statement": [
                {"Effect": "Allow", "Action": "s3:PutObject"},
                {"Effect": "Deny", "Action": ["s3:DeleteObject", "s3:PutObject"]},
            ]}
        else:  # allow-only — what Bedrock's own default delivery policy looks like
            doc = {"Statement": [{
                "Effect": "Allow", "Action": "s3:PutObject",
                "Resource": f"arn:aws:s3:::{BUCKET}/AWSLogs/{ACCOUNT}/*",
            }]}
        return {"Policy": json.dumps(doc)}

    def get_object_lock_configuration(self, Bucket):
        if self._lock == "absent":
            raise _client_error("ObjectLockConfigurationNotFoundError", "GetObjectLockConfiguration")
        if self._lock == "denied":
            raise _client_error("AccessDenied", "GetObjectLockConfiguration")
        if self._lock == "enabled-no-retention":
            # Enabled with no DefaultRetention rule: WORM is possible and nothing is
            # retained. This is the state the previous NR-06 reported as "met".
            return {"ObjectLockConfiguration": {"ObjectLockEnabled": "Enabled"}}
        if self._lock == "present-years":
            # A period expressed in YEARS rather than days. Same integer, 365x the claim:
            # the unit has to survive into the evidence.
            return {"ObjectLockConfiguration": {
                "ObjectLockEnabled": "Enabled",
                "Rule": {"DefaultRetention": {"Mode": "GOVERNANCE", "Years": 7}},
            }}
        return {"ObjectLockConfiguration": {
            "ObjectLockEnabled": "Enabled",
            "Rule": {"DefaultRetention": {"Mode": "GOVERNANCE", "Days": 2555}},
        }}

    # ── Object Lock COVERAGE: the version list is the sample frame, and one
    #    GetObjectRetention per version is the measurement. ──
    def list_object_versions(self, Bucket, MaxKeys=None):
        if self._retention == "list-denied":
            raise _client_error("AccessDenied", "ListObjectVersions")
        if self._retention == "empty":
            return {"Versions": [], "IsTruncated": False}
        return {
            "Versions": [
                # VersionId "null" is what S3 reports for an object written while the
                # bucket was unversioned, and it is 96% of the live estate. It is a
                # legitimate version id, so it must be MEASURED, not skipped as malformed.
                {
                    "Key": f"AWSLogs/{ACCOUNT}/obj{i}.json.gz",
                    "VersionId": "null" if self._retention == "truncated" else f"v{i}",
                }
                for i in range(4)
            ],
            # "truncated" is the live shape: the bucket holds far more versions than the
            # bounded sample reached, so the counts cannot speak for the estate.
            "IsTruncated": self._retention == "truncated",
        }

    def get_object_retention(self, Bucket, Key, VersionId):
        if self._retention == "denied":
            raise _client_error("AccessDenied", "GetObjectRetention")
        if self._retention in ("none", "truncated"):
            # S3's confirmation that THIS version carries no retention.
            raise _client_error("NoSuchObjectLockConfiguration", "GetObjectRetention")
        if self._retention == "partial" and VersionId in ("v2", "v3"):
            raise _client_error("NoSuchObjectLockConfiguration", "GetObjectRetention")
        return {"Retention": {"Mode": "GOVERNANCE", "RetainUntilDate": "2033-01-01T00:00:00Z"}}

    def get_bucket_encryption(self, Bucket):
        if self._encryption == "denied":
            raise _client_error("AccessDenied", "GetBucketEncryption")
        if self._encryption == "absent":
            raise _client_error("ServerSideEncryptionConfigurationNotFoundError", "GetBucketEncryption")
        if self._encryption == "cmk":
            rule = {"ApplyServerSideEncryptionByDefault": {
                "SSEAlgorithm": "aws:kms",
                "KMSMasterKeyID": f"arn:aws:kms:{GOVERN_REGION}:{ACCOUNT}:key/abc",
            }, "BucketKeyEnabled": True}
        else:
            rule = {"ApplyServerSideEncryptionByDefault": {"SSEAlgorithm": "AES256"},
                    "BucketKeyEnabled": False}
        return {"ServerSideEncryptionConfiguration": {"Rules": [rule]}}

    def get_bucket_lifecycle_configuration(self, Bucket):
        if self._lifecycle == "absent":
            raise _client_error("NoSuchLifecycleConfiguration", "GetBucketLifecycleConfiguration")
        if self._lifecycle == "denied":
            raise _client_error("AccessDenied", "GetBucketLifecycleConfiguration")
        return {"Rules": [{"Status": "Enabled", "Transitions": [{"StorageClass": "GLACIER"}]}]}


class FakeCloudTrail:
    def __init__(self, trails=None, raises=None):
        self._raises = raises
        self._trails = trails if trails is not None else [{
            "Name": "data-events",
            "TrailARN": f"arn:aws:cloudtrail:{CONTROL_REGION}:{ACCOUNT}:trail/data-events",
            "IsMultiRegionTrail": True,
            "IsOrganizationTrail": True,
            "LogFileValidationEnabled": True,
            "IncludeGlobalServiceEvents": True,
        }]

    def describe_trails(self):
        if self._raises:
            raise self._raises
        return {"trailList": self._trails}

    def get_trail_status(self, Name):
        return {"IsLogging": True, "LatestDigestDeliveryTime": "2026-10-01T05:59:14Z"}


class FakeXRay:
    def __init__(self, destination="CloudWatchLogs", percent=100.0, raises=None):
        self._destination = destination
        self._percent = percent
        self._raises = raises

    def get_trace_segment_destination(self):
        if self._raises:
            raise self._raises
        return {"Destination": self._destination, "Status": "ACTIVE"}

    def get_indexing_rules(self):
        if self._raises:
            raise self._raises
        return {"IndexingRules": [{"Name": "Default", "Rule": {
            "Probabilistic": {"DesiredSamplingPercentage": self._percent}}}]}


class FakeDynamo:
    def __init__(self, pitr="DISABLED", deletion=False, ttl="DISABLED", raises_for=()):
        self._pitr = pitr
        self._deletion = deletion
        self._ttl = ttl
        self._raises_for = set(raises_for)

    def _guard(self, name, op):
        if name in self._raises_for:
            raise _client_error("AccessDeniedException", op)

    def describe_continuous_backups(self, TableName):
        self._guard(TableName, "DescribeContinuousBackups")
        return {"ContinuousBackupsDescription": {
            "ContinuousBackupsStatus": "ENABLED",
            "PointInTimeRecoveryDescription": {"PointInTimeRecoveryStatus": self._pitr},
        }}

    def describe_table(self, TableName):
        self._guard(TableName, "DescribeTable")
        return {"Table": {"TableName": TableName, "DeletionProtectionEnabled": self._deletion}}

    def describe_time_to_live(self, TableName):
        self._guard(TableName, "DescribeTimeToLive")
        out = {"TimeToLiveStatus": self._ttl}
        if self._ttl == "ENABLED":
            out["AttributeName"] = "expires_at"
        return {"TimeToLiveDescription": out}


class FakeOrganizations:
    def __init__(self, accounts=1, raises=None):
        self._accounts = accounts
        self._raises = raises

    def describe_organization(self):
        if self._raises:
            raise self._raises
        return {"Organization": {"Id": "o-abc123", "FeatureSet": "ALL",
                                 "MasterAccountId": ACCOUNT}}

    def list_accounts(self, **kwargs):
        return {"Accounts": [
            {"Id": str(int(ACCOUNT) + i), "Name": f"account-{i}", "Status": "ACTIVE"}
            for i in range(self._accounts)
        ]}


class FakeGlue:
    def __init__(self, databases=1, crawlers=0, raises=None):
        self._databases = databases
        self._crawlers = crawlers
        self._raises = raises

    def get_databases(self):
        if self._raises:
            raise self._raises
        return {"DatabaseList": [{"Name": "aws:cloudtrail"}] * self._databases}

    def list_crawlers(self):
        return {"CrawlerNames": [f"c{i}" for i in range(self._crawlers)]}


class FakeCloudWatch:
    def __init__(self, total=85, matching=0, raises=None):
        self._total = total
        self._matching = matching
        self._raises = raises

    def describe_alarms(self, **kwargs):
        if self._raises:
            raise self._raises
        alarms = [{"AlarmName": f"a{i}", "Namespace": "AWS/Lambda", "MetricName": "Errors"}
                  for i in range(self._total - self._matching)]
        alarms += [{"AlarmName": f"eval{i}", "Namespace": "AWS/Bedrock",
                    "MetricName": "EvaluationScore"} for i in range(self._matching)]
        return {"MetricAlarms": alarms}


class FakeAgentCorePolicy:
    """AgentCore policy engines and gateway attachment.

    `attached` defaults to False because that is what the real account looked like when
    NR-18 was written: an ACTIVE engine whose policies were in ACTIVE enforcement mode,
    reachable from nothing, because no gateway referenced it.
    """

    def __init__(self, engines=1, policies=3, gateways=1, attached=False,
                 mode="ENFORCE", raises=None):
        self._engines = engines
        self._policies = policies
        self._gateways = gateways
        self._attached = attached
        self._mode = mode
        self._raises = raises

    def list_policy_engines(self, **kwargs):
        if self._raises:
            raise self._raises
        return {"policyEngines": [{"policyEngineId": f"PE{i}"} for i in range(self._engines)]}

    def list_policies(self, **kwargs):
        if self._raises:
            raise self._raises
        return {"policies": [{"policyId": f"P{i}"} for i in range(self._policies)]}

    def list_gateways(self, **kwargs):
        if self._raises:
            raise self._raises
        return {"items": [{"gatewayId": f"GW{i}"} for i in range(self._gateways)]}

    def get_gateway(self, **kwargs):
        if self._raises:
            raise self._raises
        if not self._attached:
            return {"status": "READY"}
        return {"status": "READY",
                "policyEngineConfiguration": {"arn": "arn:aws:...:policy-engine/PE0",
                                              "mode": self._mode}}


class FakeVerifiedPermissions:
    """Cedar policy stores, their validation posture and schema consistency.

    `undeclared` models the defect NR-20 exists for: a policy dereferencing a context
    attribute the schema never declared. With validation OFF the store accepts it, and at
    evaluation time Cedar raises instead of deciding, producing a DENY with no determining
    policy. Defaults reproduce the real store: validation OFF, no identity source, and
    some policies referencing an undeclared attribute.
    """

    def __init__(self, stores=1, policies=4, undeclared=2, validation="OFF",
                 identity_sources=0, raises=None):
        self._stores = stores
        self._policies = policies
        self._undeclared = undeclared
        self._validation = validation
        self._identity_sources = identity_sources
        self._raises = raises

    def list_policy_stores(self, **kwargs):
        if self._raises:
            raise self._raises
        return {"policyStores": [{"policyStoreId": f"PS{i}"} for i in range(self._stores)]}

    def get_policy_store(self, **kwargs):
        if self._raises:
            raise self._raises
        return {"validationSettings": {"mode": self._validation}}

    def list_identity_sources(self, **kwargs):
        if self._raises:
            raise self._raises
        return {"identitySources": [{"identitySourceId": f"IS{i}"}
                                    for i in range(self._identity_sources)]}

    def get_schema(self, **kwargs):
        if self._raises:
            raise self._raises
        return {"schema": json.dumps({"Ns": {"actions": {"InvokeTool": {"appliesTo": {
            "context": {"type": "Record", "attributes": {"toolGroup": {"type": "String"}}}}}}}})}

    def list_policies(self, **kwargs):
        if self._raises:
            raise self._raises
        return {"policies": [{"policyId": f"VP{i}"} for i in range(self._policies)]}

    def get_policy(self, **kwargs):
        if self._raises:
            raise self._raises
        idx = int(str(kwargs.get("policyId", "VP0")).replace("VP", "") or 0)
        stmt = 'permit(principal, action, resource) when { context.toolGroup == "g" };'
        if idx < self._undeclared:
            stmt = ('permit(principal, action, resource) when { context.toolGroup == "g" '
                    '&& context.toolName like "lookup_*" };')
        return {"definition": {"static": {"statement": stmt}}}


# ─────────────────────────────────────────────────────────────────────────────────────
# Wiring
# ─────────────────────────────────────────────────────────────────────────────────────

DEFAULT_LOGGING_CONFIG = {
    "cloudWatchConfig": {
        "logGroupName": LOG_GROUP,
        "roleArn": f"arn:aws:iam::{ACCOUNT}:role/AVABedrockInvocationLoggingRole",
    },
    "s3Config": {"bucketName": BUCKET, "keyPrefix": ""},
    "textDataDeliveryEnabled": True,
    "imageDataDeliveryEnabled": True,
    "embeddingDataDeliveryEnabled": True,
    "videoDataDeliveryEnabled": True,
}


def test_the_logging_fixture_declares_every_data_delivery_flag_the_service_reads():
    """DEFAULT_LOGGING_CONFIG feeds nearly every test here, so a key missing from it
    quietly changes what they all measure.

    MUTATION-CONFIRMED 2026-11-09: deleting `videoDataDeliveryEnabled` left the file at 81
    passed. Nothing in this file asserts on the delivery flags, so the fixture was free to
    stop modelling a field `_probe_bedrock_logging` scores on, in whichever direction.

    The population is the SERVICE SOURCE, read with `ast` - so the fixture cannot drift
    from the fields actually under test, and a FIFTH modality added to Bedrock fails here
    rather than being silently unmodelled.
    """
    tree = ast.parse(pathlib.Path(svcmod.__file__).read_text(encoding="utf-8"))
    read_keys = {
        node.args[0].value
        for node in ast.walk(tree)
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "get"
        and node.args
        and isinstance(node.args[0], ast.Constant)
        and isinstance(node.args[0].value, str)
        and node.args[0].value.endswith("DataDeliveryEnabled")
    }

    # Non-vacuity: an extractor that matched nothing would make the equality below trivial.
    assert len(read_keys) == 4, (
        f"expected four *DataDeliveryEnabled reads in the service, found {sorted(read_keys)}"
    )
    declared = {k for k in DEFAULT_LOGGING_CONFIG if k.endswith("DataDeliveryEnabled")}
    assert declared == read_keys, (
        f"the logging fixture and the service disagree on the data-delivery flags.\n"
        f"  fixture declares: {sorted(declared)}\n  service reads:    {sorted(read_keys)}"
    )


@pytest.fixture(autouse=True)
def _clear_cache():
    """The measurement is cached process-wide; a leaked entry would make tests lie."""
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def build(**overrides):
    """A service with every AWS client faked. Overrides name one fake to replace.

    Clears the TTL cache first, because the cache key is derived from the REGIONS and
    TABLE NAMES — correctly, since those are the only inputs that change what AWS
    returns. Two `build()` calls in one test therefore share a key by construction, and a
    test that contrasts two scenarios would otherwise be reading the first one's cached
    measurement twice and passing for the wrong reason.
    """
    ttl_cache.clear_all()
    svc = GovernAuditPostureService(
        govern_region=GOVERN_REGION,
        control_region=CONTROL_REGION,
        audit_table_names=TABLES,
    )
    fakes = {
        "bedrock": FakeBedrock(DEFAULT_LOGGING_CONFIG),
        "logs": FakeLogs(),
        "s3": FakeS3(),
        "cloudtrail": FakeCloudTrail(),
        "xray": FakeXRay(),
        "dynamodb": FakeDynamo(),
        "organizations": FakeOrganizations(),
        "glue": FakeGlue(),
        "cloudwatch": FakeCloudWatch(),
        "bedrock-agentcore-control": FakeAgentCorePolicy(),
        "verifiedpermissions": FakeVerifiedPermissions(),
    }
    fakes.update(overrides)
    # Both regions, so a probe that fans out (account policies, X-Ray) finds a client and
    # the test never silently falls through to real boto3.
    for name, fake in fakes.items():
        svc._clients[f"{name}@{GOVERN_REGION}"] = fake
        svc._clients[f"{name}@{CONTROL_REGION}"] = fake
    return svc


def control(resp, cid):
    return next(c for c in resp.controls if c.id == cid)


# ─────────────────────────────────────────────────────────────────────────────────────
# 1. The empty body IS the measurement — for both APIs that do it
# ─────────────────────────────────────────────────────────────────────────────────────


def test_data_protection_empty_body_is_measured_absent_not_unmeasured():
    """`logs get-data-protection-policy` answering with an empty 200 body means NO POLICY.

    This is the subtlest check on the surface. The call looks like it failed — exit 0 and
    nothing printed — and a reasonable implementation reads "no policyDocument" as "the
    call told me nothing". It did tell us something: the group exists and carries no
    policy. Scoring that cannot_determine would hide a real, high-severity gap behind a
    shrug.
    """
    c = control(build(logs=FakeLogs(dpp="empty")).get_posture(), "NR-02")

    assert c.status == "not_met"
    assert "empty body" in c.evidence.lower()
    assert c.remediation  # a measured gap is actionable, so it carries a fix


def test_data_protection_missing_group_is_not_the_same_as_no_policy():
    """ResourceNotFoundException means the GROUP is gone, which is a different fact.

    "There is no policy on this group" and "there is no such group" are not the same
    finding, and the second one is really a finding about NR-01 (no CloudWatch
    destination). Reporting it as not_met would assert that a policy is absent from
    something that does not exist.
    """
    c = control(build(logs=FakeLogs(dpp="missing")).get_posture(), "NR-02")

    assert c.status == "cannot_determine"
    assert "not found" in c.evidence.lower()
    assert "not the same" in c.evidence.lower()


def test_data_protection_denial_is_cannot_determine():
    c = control(build(logs=FakeLogs(dpp="denied")).get_posture(), "NR-02")

    assert c.status == "cannot_determine"
    assert c.status != "not_met"
    assert "AccessDeniedException" in c.evidence


def test_data_protection_present_is_met():
    c = control(build(logs=FakeLogs(dpp="present")).get_posture(), "NR-02")

    assert c.status == "met"
    assert c.remediation is None


def test_bucket_versioning_empty_body_is_measured_never_enabled():
    """`s3api get-bucket-versioning` also answers with an empty 200 body.

    Same trap, different API. Absence of `Status` means versioning was NEVER enabled —
    and the proof that this is a real observation rather than a failure is that a bucket
    which was versioned and then suspended returns Status=Suspended instead (pinned
    below). So the empty body carries information no other response shape carries.
    """
    c = control(build(s3=FakeS3(versioning="empty")).get_posture(), "NR-04")

    assert c.status == "not_met"
    assert "never" in c.evidence.lower()
    assert "empty body" in c.evidence.lower()


def test_bucket_versioning_suspended_is_distinct_from_never_enabled():
    """The state that proves the empty body is meaningful, so it must not collapse into it."""
    c = control(build(s3=FakeS3(versioning="suspended")).get_posture(), "NR-04")

    assert c.status == "partial"
    assert "suspended" in c.evidence.lower()


def test_bucket_versioning_enabled_is_met():
    c = control(build(s3=FakeS3(versioning="enabled")).get_posture(), "NR-04")

    assert c.status == "met"


def test_bucket_versioning_denial_is_cannot_determine_not_not_met():
    """The same API, denied. The two outcomes must not converge on the same status."""
    denied = control(build(s3=FakeS3(versioning="denied")).get_posture(), "NR-04")
    empty = control(build(s3=FakeS3(versioning="empty")).get_posture(), "NR-04")

    assert denied.status == "cannot_determine"
    assert empty.status == "not_met"
    assert denied.status != empty.status


# ─────────────────────────────────────────────────────────────────────────────────────
# 1b. NR-06: EXISTENCE IS NOT COVERAGE
#
# `ObjectLockEnabled: Enabled` is the precondition for immutability, not immutability.
# AWS says so directly: the bucket flag "makes [the bucket] capable of supporting
# immutable object protection. However, this flag alone doesn't lock any objects". And a
# DefaultRetention applies only "to new objects placed in the specified bucket" — it is
# not retroactive. So a bucket can hold the flag, hold a GOVERNANCE default retention,
# and still have 0% of its stored history protected. NR-06 used to report every one of
# those states as "met".
# ─────────────────────────────────────────────────────────────────────────────────────


def test_object_lock_enabled_but_no_version_retained_is_not_met():
    """The headline case, and the one that matters on a bucket with existing objects.

    Enabling Object Lock over a bucket that already holds data protects nothing that is
    already there, because a default retention is not retroactive. A green verdict here
    would tell an auditor that history is immutable at the exact moment none of it is.
    """
    c = control(build(s3=FakeS3(lock="present", retention="none")).get_posture(), "NR-06")

    assert c.status == "partial"
    assert c.status != "met"
    # The evidence has to say WHY, or the reader re-learns it the hard way.
    assert "not retroactive" in c.evidence.lower()
    assert "0 retained" in c.evidence
    assert c.remediation is not None


def test_object_lock_enabled_with_no_default_retention_is_not_met():
    """Enabled with no (Mode + period) pair retains nothing even for NEW objects.

    The previous revision printed "retention not set" inside a `met` verdict.
    """
    c = control(
        build(s3=FakeS3(lock="enabled-no-retention", retention="none")).get_posture(),
        "NR-06",
    )

    assert c.status == "partial"
    assert c.status != "met"
    assert "no default retention" in c.evidence.lower()
    # Governance-vs-compliance is the choice the remediation must surface, because it is
    # the one that cannot be undone.
    assert "governance" in (c.remediation or "").lower()
    assert "compliance" in (c.remediation or "").lower()


def test_object_lock_fully_retained_is_met():
    """The only state that earns `met`: configured AND every sampled version retained."""
    c = control(build(s3=FakeS3(lock="present", retention="all")).get_posture(), "NR-06")

    assert c.status == "met"
    assert c.remediation is None
    assert "4 retained" in c.evidence


def test_object_lock_partial_coverage_is_partial():
    c = control(build(s3=FakeS3(lock="present", retention="partial")).get_posture(), "NR-06")

    assert c.status == "partial"
    assert "2 retained" in c.evidence
    assert "2 not retained" in c.evidence


def test_object_retention_denial_is_unmeasured_never_unretained():
    """A denial on GetObjectRetention must not manufacture a finding of exposure.

    This is the doctrine that keeps the whole surface honest in the OTHER direction: an
    unreadable version is unknown, not unprotected. If it were counted as unretained,
    removing a permission would invent a compliance gap.
    """
    c = control(build(s3=FakeS3(lock="present", retention="denied")).get_posture(), "NR-06")

    assert c.status != "met"
    assert "4 unmeasured" in c.evidence
    assert "0 not retained" in c.evidence


def test_object_lock_coverage_buckets_partition_the_sample():
    """measured + unmeasured == total, read off the probe rather than the prose."""
    for mode in ("all", "none", "partial", "denied", "empty", "truncated"):
        svc = build(s3=FakeS3(lock="present", retention=mode))
        probe = svc._measure().probes["s3_object_lock"]
        d = probe.data
        assert (
            d["coverage_retained"] + d["coverage_unretained"] + d["coverage_unmeasured"]
            == d["coverage_sampled"]
        ), f"coverage buckets must partition the sample for retention={mode}"


def test_object_lock_version_list_failure_is_cannot_determine():
    """No sample frame means no sample. That is unmeasured coverage, not zero coverage."""
    c = control(
        build(s3=FakeS3(lock="present", retention="list-denied")).get_posture(), "NR-06"
    )

    assert c.status == "cannot_determine"
    assert c.status != "not_met"


def test_object_lock_absent_is_not_met_and_names_the_confirming_error():
    """Unchanged behaviour, pinned so the coverage work above did not disturb it."""
    c = control(build(s3=FakeS3(lock="absent")).get_posture(), "NR-06")

    assert c.status == "not_met"
    assert "ObjectLockConfigurationNotFoundError" in c.evidence


def test_a_governance_120_day_rule_over_untouched_history_is_partial_not_met():
    """The live estate, pinned: the exact state produced by enabling Object Lock today.

    Measured in us-east-1 on 2026-10-26 after setting `ObjectLockEnabled: Enabled` with
    GOVERNANCE/120 days on the Bedrock invocation-log bucket: 15,897 stored versions, the
    bounded 50-key sample is the oldest prefix and entirely predates the rule, so

        coverage_sampled=50  retained=0  unretained=50  unmeasured=0

    and the verdict is `partial`. This test exists because the ORIGINAL NR-06 defect was
    reading the bucket flag as the control: a green verdict here would tell an auditor the
    estate is immutable at the precise moment not one byte of it is. If this ever flips to
    `met` off the back of the configuration alone, that defect has resurfaced.
    """
    c = control(
        build(s3=FakeS3(lock="present", retention="none")).get_posture(), "NR-06"
    )

    assert c.status == "partial", "enabled + nothing retained must never read as met"
    assert c.status != "met"
    assert "0 retained" in c.evidence
    assert "not retroactive" in c.evidence.lower()
    # The verdict must also survive the bucket flag being perfectly configured: it is the
    # COVERAGE that decides, and the configuration is reported beside it, not instead.
    assert "GOVERNANCE" in c.evidence
    assert c.remediation is not None


def test_a_denied_retention_read_is_unmeasured_and_claims_no_exposure():
    """The other direction, pinned alongside: a denial is unknown, never unprotected.

    Withdrawing `s3:GetObjectRetention` must not invent a compliance gap. `unretained`
    is incremented only on an ANSWER - a retention document with no Mode, or
    `NoSuchObjectLockConfiguration`. Every other code is unmeasured.
    """
    c = control(
        build(s3=FakeS3(lock="present", retention="denied")).get_posture(), "NR-06"
    )

    assert c.status != "met"
    assert "4 unmeasured" in c.evidence
    # The load-bearing assertion: a denial produced NO claim of exposure.
    assert "0 not retained" in c.evidence


def test_the_retention_period_is_never_published_without_its_unit():
    """"default retention 120" is not a measurement: 120 days or 120 years?

    The evidence used to print `days or years` as a bare number, so a 120-day rule and a
    120-year rule - a 365x difference in what is being claimed - rendered identically.
    """
    c = control(build(s3=FakeS3(lock="present", retention="none")).get_posture(), "NR-06")

    # FakeS3 configures Days=2555, so the DAY unit has to reach the reader.
    assert "2555 day(s)" in c.evidence
    assert "retention 2555," not in c.evidence, "bare number with no unit"

    c_years = control(
        build(s3=FakeS3(lock="present-years", retention="none")).get_posture(), "NR-06"
    )
    assert "7 year(s)" in c_years.evidence
    # And the two must not be confusable, which is the whole point.
    assert "7 day(s)" not in c_years.evidence


def test_a_truncated_sample_is_not_published_as_a_census_of_the_estate():
    """EXISTENCE IS NOT COVERAGE, one level up: the SAMPLE is not the ESTATE.

    `coverage_truncated` was measured and then discarded, so a 50-of-15,897 sample
    published "50 not retained" with nothing to stop a reader taking 50 for the
    population. The bound has to be stated wherever the counts are.
    """
    c = control(
        build(s3=FakeS3(lock="present", retention="truncated")).get_posture(), "NR-06"
    )

    assert c.status == "partial"
    assert "lower bound" in c.evidence.lower()
    assert "not a census" in c.evidence.lower()

    # An EXHAUSTIVE sample must NOT carry the caveat - otherwise the hedge is noise and a
    # reader learns to ignore it. A measured complete count still speaks for the estate.
    c_full = control(
        build(s3=FakeS3(lock="present", retention="none")).get_posture(), "NR-06"
    )
    assert "lower bound" not in c_full.evidence.lower()


def test_object_lock_coverage_is_not_sampled_when_lock_is_off():
    """No point spending 50 GetObjectRetention calls to re-learn the config answer.

    `coverage_applicable` records which of the two situations produced the zeros, so a
    consumer can tell "lock is off" from "lock is on and nothing is retained".
    """
    svc = build(s3=FakeS3(lock="absent"))
    d = svc._measure().probes["s3_object_lock"].data

    assert d["coverage_applicable"] is False
    assert d["coverage_sampled"] == 0

    svc_on = build(s3=FakeS3(lock="present", retention="none"))
    d_on = svc_on._measure().probes["s3_object_lock"].data

    assert d_on["coverage_applicable"] is True
    assert d_on["coverage_sampled"] == 4
    assert d_on["coverage_retained"] == 0


# ─────────────────────────────────────────────────────────────────────────────────────
# 2. An AccessDenied is never a finding
# ─────────────────────────────────────────────────────────────────────────────────────


#: One probe failure per case, and the controls that must therefore go cannot_determine.
#: Hoisted to a module constant so the accounting identity below can READ it: an inline
#: parametrize list cannot be cross-checked against anything, so deleting a case deletes
#: its own test and the suite stays green one assertion smaller.
DENIAL_CASES = [
    ({"logs": FakeLogs(dpp="denied")}, ["NR-02"]),
    ({"s3": FakeS3(versioning="denied")}, ["NR-04"]),
    ({"s3": FakeS3(policy="denied")}, ["NR-05"]),
    ({"s3": FakeS3(lock="denied")}, ["NR-06"]),
    ({"s3": FakeS3(encryption="denied")}, ["NR-07"]),
    ({"s3": FakeS3(lifecycle="denied")}, ["NR-08"]),
    ({"cloudtrail": FakeCloudTrail(raises=_client_error("AccessDeniedException"))}, ["NR-09"]),
    # One logs denial, two controls: NR-10 reads the same describe-log-groups call and was
    # never asserted here, so nothing proved its denial stayed out of the findings.
    ({"logs": FakeLogs(raises=_client_error("AccessDeniedException"))}, ["NR-03", "NR-10"]),
    ({"xray": FakeXRay(raises=_client_error("AccessDeniedException"))}, ["NR-11"]),
    ({"organizations": FakeOrganizations(raises=_client_error("AccessDeniedException"))}, ["NR-15"]),
    ({"glue": FakeGlue(raises=_client_error("AccessDeniedException"))}, ["NR-16"]),
    ({"cloudwatch": FakeCloudWatch(raises=_client_error("AccessDeniedException"))}, ["NR-17"]),
    ({"bedrock": FakeBedrock(raises=_client_error("AccessDeniedException"))}, ["NR-01"]),
    (
        {"dynamodb": FakeDynamo(raises_for=TABLES)},
        ["NR-12", "NR-13", "NR-14"],
    ),
    # NR-18..21 all read ONE probe (`agent_authz`) that fans out over TWO services, so both
    # clients have to be denied together for this to be a denial case at all. MEASURED
    # MEASURED 2026-11-09: denying only `bedrock-agentcore-control` leaves the probe `ok` carrying
    # just the Verified Permissions half, and NR-18 then scores a genuine `not_met` ("no
    # policy engine exists") off a read that half-failed. That is the probe answering, not
    # a denial being laundered into a finding - but it is also why a one-client fake does
    # not belong in this matrix.
    (
        {
            "bedrock-agentcore-control": FakeAgentCorePolicy(
                raises=_client_error("AccessDeniedException")),
            "verifiedpermissions": FakeVerifiedPermissions(
                raises=_client_error("AccessDeniedException")),
        },
        ["NR-18", "NR-19", "NR-20", "NR-21"],
    ),
]

#: Controls deliberately NOT exercised by DENIAL_CASES, each with its reason. EMPTY, and
#: that is the finding: every control the response publishes now has a denial case. An
#: entry here is a control whose denial behaviour nothing checks, so it has to be argued
#: for in writing rather than omitted by accident.
DENIAL_CASE_EXEMPTIONS: dict[str, str] = {}


def test_the_denial_matrix_covers_every_published_control():
    """ACCOUNTING IDENTITY. The matrix claims "the whole probe surface" - this checks it.

    Without this, DENIAL_CASES is a memo rather than a gate. MUTATION-CONFIRMED 2026-11-09:
    deleting the glue/NR-16 case took the file from 81 passed to 80 passed with ZERO
    failures, so NR-16's "a denial is never a finding" check vanished silently.

    The population is the RESPONSE, not a second hand-kept list: every control id
    `get_posture()` publishes must be exercised by a case or exempted by name. Reaching for
    it found three real gaps - NR-02, NR-04 and NR-10 had no case, and the two
    authorization probes (NR-18..21) were absent from the matrix entirely.
    """
    published = {c.id for c in build().get_posture().controls}
    covered = {cid for _, control_ids in DENIAL_CASES for cid in control_ids}

    # Non-vacuity: an empty response would satisfy every set relation below.
    assert published, "no controls published; this test was about to check nothing"
    assert len(published) == 21, (
        f"the published control set changed size ({len(published)}). A new control needs a "
        f"case in DENIAL_CASES or a named exemption - not a bigger number here."
    )

    invented = covered - published
    assert invented == set(), (
        f"DENIAL_CASES names controls the response does not publish, so those cases assert "
        f"nothing: {sorted(invented)}"
    )
    both = covered & set(DENIAL_CASE_EXEMPTIONS)
    assert both == set(), f"controls both covered and exempted: {sorted(both)}"
    uncovered = published - covered - set(DENIAL_CASE_EXEMPTIONS)
    assert uncovered == set(), (
        f"these controls have no denial case, so nothing proves an AccessDenied on their "
        f"probe does not become a finding: {sorted(uncovered)}"
    )
    assert all(DENIAL_CASE_EXEMPTIONS.values()), "an exemption must carry a reason"


@pytest.mark.parametrize("fake_kwargs, control_ids", DENIAL_CASES)
def test_access_denied_never_becomes_not_met(fake_kwargs, control_ids):
    """Every probe, denied. Not one of them may produce a finding.

    Parameterized over the whole probe surface rather than spot-checked, because the rule
    has to hold for the next probe someone adds too — and the single choke point in
    `_build_controls.add()` is what makes that true.
    """
    resp = build(**fake_kwargs).get_posture()

    for cid in control_ids:
        c = control(resp, cid)
        assert c.status == "cannot_determine", f"{cid} turned a denial into {c.status}"
        assert c.remediation is None, f"{cid} proposed a fix for something it never measured"
        assert "not evidence" in c.evidence.lower() or "not found" in c.evidence.lower()


def test_a_denied_table_cannot_be_laundered_into_a_finding():
    """One readable table with PITR on, one denied -> cannot_determine, not met.

    `met` is a claim about the whole fleet, so it requires having read the whole fleet. A
    measured gap, by contrast, stands on its own: see the next test.
    """
    svc = build(dynamodb=FakeDynamo(pitr="ENABLED", raises_for=[TABLES[1]]))

    c = control(svc.get_posture(), "NR-12")

    assert c.status == "cannot_determine"
    assert "unreadable" in c.evidence.lower()


def test_a_measured_gap_survives_an_unreadable_peer():
    """A gap we DID observe is not erased by a table we could not read.

    The asymmetry is deliberate and it cuts the honest way in both directions: you cannot
    claim `met` over an unread resource, but an unread resource cannot suppress a gap that
    was actually measured.
    """
    assert _all_or_nothing(good=0, bad=1, unreadable=1) == "not_met"
    assert _all_or_nothing(good=1, bad=1, unreadable=1) == "partial"
    assert _all_or_nothing(good=2, bad=0, unreadable=1) == "cannot_determine"
    assert _all_or_nothing(good=2, bad=0, unreadable=0) == "met"
    assert _all_or_nothing(good=0, bad=0, unreadable=0) == "cannot_determine"


def test_total_blackout_is_live_false_not_seventeen_findings():
    """No credentials at all must not render as a wall of failed controls.

    This is the degenerate case of the whole rule: an unauthenticated read proves nothing
    about the account, so the response says so once instead of seventeen times.
    """
    boom = _client_error("UnrecognizedClientException")
    resp = build(
        bedrock=FakeBedrock(raises=boom),
        logs=FakeLogs(dpp="denied", raises=boom),
        s3=FakeS3(versioning="denied", policy="denied", lock="denied",
                  encryption="denied", lifecycle="denied"),
        cloudtrail=FakeCloudTrail(raises=boom),
        xray=FakeXRay(raises=boom),
        dynamodb=FakeDynamo(raises_for=TABLES),
        organizations=FakeOrganizations(raises=boom),
        glue=FakeGlue(raises=boom),
        cloudwatch=FakeCloudWatch(raises=boom),
        **{"bedrock-agentcore-control": FakeAgentCorePolicy(raises=boom),
           "verifiedpermissions": FakeVerifiedPermissions(raises=boom)},
    ).get_posture()

    assert resp.live is False
    assert resp.summary.not_met == 0
    assert resp.summary.met == 0
    assert resp.summary.cannot_determine == len(resp.controls)
    assert "about AVA's access" in resp.note


def test_a_live_false_response_is_not_cached():
    """`should_cache=lambda r: r.live` — a blackout must not poison the TTL window.

    Otherwise a transient credential expiry freezes an empty audit report in place for the
    whole TTL, and the retry that would have fixed it never reaches AWS.
    """
    boom = _client_error("ExpiredTokenException")
    svc = build(bedrock=FakeBedrock(raises=boom), logs=FakeLogs(dpp="denied", raises=boom),
                s3=FakeS3(versioning="denied", policy="denied", lock="denied",
                          encryption="denied", lifecycle="denied"),
                cloudtrail=FakeCloudTrail(raises=boom), xray=FakeXRay(raises=boom),
                dynamodb=FakeDynamo(raises_for=TABLES),
                organizations=FakeOrganizations(raises=boom), glue=FakeGlue(raises=boom),
                cloudwatch=FakeCloudWatch(raises=boom),
                **{"bedrock-agentcore-control": FakeAgentCorePolicy(raises=boom),
                   "verifiedpermissions": FakeVerifiedPermissions(raises=boom)})

    assert svc.get_posture().live is False
    assert svc._measure_cache_key() not in ttl_cache._store


# ─────────────────────────────────────────────────────────────────────────────────────
# 3. Summary counts
# ─────────────────────────────────────────────────────────────────────────────────────


def test_summary_counts_every_control_exactly_once():
    resp = build().get_posture()

    s = resp.summary
    assert s.met + s.partial + s.not_met + s.cannot_determine == len(resp.controls)
    assert len(resp.controls) == len({c.id for c in resp.controls}), "duplicate control id"


def test_summary_counts_match_a_hand_tally():
    resp = build().get_posture()

    tally = {k: 0 for k in ("met", "partial", "not_met", "cannot_determine")}
    for c in resp.controls:
        tally[c.status] += 1
    assert resp.summary.model_dump() == tally


def test_summary_tracks_a_status_change():
    """The counts have to move with the measurement, not be computed once and reused."""
    before = build(s3=FakeS3(versioning="empty")).get_posture().summary
    after = build(s3=FakeS3(versioning="enabled")).get_posture().summary

    assert after.met == before.met + 1
    assert after.not_met == before.not_met - 1


def test_all_fully_configured_account_reports_met():
    """Sanity in the other direction: the controls can actually pass."""
    resp = build(
        logs=FakeLogs(dpp="present", account_policies=1),
        s3=FakeS3(versioning="enabled", policy="deny-tamper", lock="present",
                  encryption="cmk", lifecycle="present"),
        dynamodb=FakeDynamo(pitr="ENABLED", deletion=True, ttl="DISABLED"),
        organizations=FakeOrganizations(accounts=3),
        glue=FakeGlue(databases=2, crawlers=1),
        cloudwatch=FakeCloudWatch(matching=2),
        # The authorization controls are only satisfiable when the engine is actually in
        # the request path and the store is STRICT, identity-bound and schema-consistent.
        **{"bedrock-agentcore-control": FakeAgentCorePolicy(attached=True, mode="ENFORCE"),
           "verifiedpermissions": FakeVerifiedPermissions(
               undeclared=0, validation="STRICT", identity_sources=1)},
    ).get_posture()

    assert resp.summary.not_met == 0
    assert resp.summary.cannot_determine == 0
    assert control(resp, "NR-04").status == "met"
    assert control(resp, "NR-05").status == "met"
    assert control(resp, "NR-06").status == "met"
    assert control(resp, "NR-07").status == "met"


# ─────────────────────────────────────────────────────────────────────────────────────
# 4. Cache key varies with every parameter
# ─────────────────────────────────────────────────────────────────────────────────────


def test_cache_key_varies_with_every_parameter():
    """A key missing an input serves one account's controls as another's.

    region_config exists because AWS answers the WRONG region with that region's
    inventory rather than an error, so a measurement keyed on too little is not a stale
    cache — it is a confidently wrong audit report.
    """
    base = GovernAuditPostureService("us-east-1", "us-east-2", TABLES)._measure_cache_key()
    gov = GovernAuditPostureService("eu-west-1", "us-east-2", TABLES)._measure_cache_key()
    ctl = GovernAuditPostureService("us-east-1", "eu-west-1", TABLES)._measure_cache_key()
    tbl = GovernAuditPostureService("us-east-1", "us-east-2", TABLES + ("extra",))._measure_cache_key()

    assert len({base, gov, ctl, tbl}) == 4, "a parameter is missing from the cache key"
    assert "us-east-1" in base and "us-east-2" in base
    assert all(t in base for t in TABLES)


def test_two_regions_do_not_share_a_cached_measurement():
    """End to end, not just the key: the second region must actually re-read AWS."""
    a = build()
    a.govern_region = "us-east-1"
    b = GovernAuditPostureService("eu-west-1", CONTROL_REGION, TABLES)
    probe_counter = {"n": 0}

    class CountingBedrock(FakeBedrock):
        def get_model_invocation_logging_configuration(self):
            probe_counter["n"] += 1
            return super().get_model_invocation_logging_configuration()

    for svc in (a, b):
        for name, fake in (
            ("bedrock", CountingBedrock(DEFAULT_LOGGING_CONFIG)), ("logs", FakeLogs()),
            ("s3", FakeS3()), ("cloudtrail", FakeCloudTrail()), ("xray", FakeXRay()),
            ("dynamodb", FakeDynamo()), ("organizations", FakeOrganizations()),
            ("glue", FakeGlue()), ("cloudwatch", FakeCloudWatch()),
        ):
            for region in (svc.govern_region, svc.control_region, "us-east-1"):
                svc._clients[f"{name}@{region}"] = fake

    a.get_posture()
    b.get_posture()
    assert probe_counter["n"] == 2, "the second region was served the first region's measurement"

    a.get_posture()  # same key -> a real cache hit, no extra AWS call
    assert probe_counter["n"] == 2


def test_both_endpoints_share_one_measurement():
    """Posture and conformance must never disagree, which means one set of reads."""
    probe_counter = {"n": 0}

    class CountingBedrock(FakeBedrock):
        def get_model_invocation_logging_configuration(self):
            probe_counter["n"] += 1
            return super().get_model_invocation_logging_configuration()

    svc = build(bedrock=CountingBedrock(DEFAULT_LOGGING_CONFIG))
    svc.get_posture()
    svc.get_conformance()

    assert probe_counter["n"] == 1


# ─────────────────────────────────────────────────────────────────────────────────────
# 5. No response field may carry an unmasked account id
# ─────────────────────────────────────────────────────────────────────────────────────


def _all_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for v in value.values():
            yield from _all_strings(v)
    elif isinstance(value, list):
        for v in value:
            yield from _all_strings(v)


#: Every public response builder on the service, DERIVED rather than listed, so a third
#: endpoint is enrolled in the leak tests below the moment it exists. The inline list this
#: replaces was used by two tests and could be narrowed silently - MUTATION-CONFIRMED
#: MEASURED 2026-11-09: dropping `get_conformance` took the file from 81 passed to 79 passed with
#: zero failures, i.e. the account-id leak gate quietly stopped covering half its surface.
RESPONSE_ENDPOINTS = sorted(
    name
    for name, _ in inspect.getmembers(GovernAuditPostureService, inspect.isfunction)
    if name.startswith("get_")
)


def test_the_endpoint_list_is_every_public_response_builder():
    """Pins the derivation itself, so a new `get_*` is a decision rather than a surprise.

    If this fails because an endpoint was added, add it here AND satisfy the two leak
    tests below - do not narrow the derivation.
    """
    assert RESPONSE_ENDPOINTS == ["get_conformance", "get_posture"]


@pytest.mark.parametrize("endpoint", RESPONSE_ENDPOINTS)
def test_no_response_field_carries_an_unmasked_account_id(endpoint):
    """The bucket NAME embeds the account id, so this is not hypothetical.

    `bedrock-invocation-logs-<account>-<region>` flows from the Bedrock logging config
    into the evidence of five controls and into their evidence_source command lines. It is
    not an ARN, so ARN masking alone does not catch it.
    """
    resp = getattr(build(), endpoint)()

    dumped = resp.model_dump()
    for s in _all_strings(dumped):
        assert ACCOUNT not in s, f"unmasked account id leaked in: {s[:160]}"
    # and the masking is visibly applied rather than the value simply being absent
    assert any("************" in s for s in _all_strings(dumped))


@pytest.mark.parametrize("endpoint", RESPONSE_ENDPOINTS)
def test_aws_error_messages_never_reach_the_response(endpoint):
    """AWS puts the account id in error MESSAGES ("...for owner '<account>'...").

    Only error CODES are ever placed in evidence. This pins the response against the
    whole raised message, not just against the id, because a future edit that starts
    quoting `str(exc)` would reintroduce the leak by a different route.
    """
    boom = _client_error("AccessDeniedException", "GetBucketVersioning")
    resp = getattr(
        build(s3=FakeS3(versioning="denied", policy="denied", lock="denied",
                        encryption="denied", lifecycle="denied")),
        endpoint,
    )()

    message = str(boom)
    for s in _all_strings(resp.model_dump()):
        assert ACCOUNT not in s
        assert message not in s
        assert "for owner" not in s


def test_no_policy_text_or_arn_is_published():
    """The bucket policy names principals and ARNs; only its shape may cross the boundary."""
    resp = build(s3=FakeS3(policy="deny-tamper")).get_posture()

    c = control(resp, "NR-05")
    # Markers of the raw document itself, not of prose about it.
    assert '"Effect"' not in c.evidence
    assert '"Action"' not in c.evidence
    assert "s3:PutObject" not in c.evidence
    assert "arn:aws" not in c.evidence
    assert "statement(s)" in c.evidence  # the count, which is what the control needs


def test_policy_shape_extracts_counts_not_text():
    allow_only = _policy_tamper_shape(json.dumps(
        {"Statement": [{"Effect": "Allow", "Action": "s3:PutObject"}]}))
    assert allow_only == {"parsed": True, "statements": 1,
                          "denies_delete": False, "denies_overwrite": False}

    deny_both = _policy_tamper_shape(json.dumps(
        {"Statement": [{"Effect": "Deny", "Action": ["s3:DeleteObject", "s3:PutObject"]}]}))
    assert deny_both["denies_delete"] and deny_both["denies_overwrite"]

    # Unparseable is not "no deny" — it is "nothing extracted", and the booleans stay
    # False so the control reads not_met rather than met off a policy nobody could read.
    assert _policy_tamper_shape("not json")["parsed"] is False
    assert _policy_tamper_shape(None)["parsed"] is False


def test_organizations_publishes_a_count_never_account_ids():
    resp = build(organizations=FakeOrganizations(accounts=4)).get_posture()

    c = control(resp, "NR-15")
    assert "4 account(s)" in c.evidence
    for s in _all_strings(c.model_dump()):
        assert ACCOUNT not in s


# ─────────────────────────────────────────────────────────────────────────────────────
# 6. Conformance: the whole framework, and a derived level
# ─────────────────────────────────────────────────────────────────────────────────────


def test_every_framework_item_is_published():
    """12 BP01 steps, 6 BP02 steps, 5 intent clauses. A short checklist flatters itself."""
    resp = build().get_conformance()

    assert len(resp.bp01_steps) == 12 == len(BP01_STEP_TITLES)
    assert len(resp.bp02_steps) == 6 == len(BP02_STEP_TITLES)
    assert len(resp.capability_intent) == 5 == len(CAPABILITY_INTENT_CLAUSES)
    assert [s.step for s in resp.bp01_steps] == [k for k, _ in BP01_STEP_TITLES]
    assert [s.step for s in resp.bp02_steps] == [k for k, _ in BP02_STEP_TITLES]
    assert all(s.evidence and s.source for s in (*resp.bp01_steps, *resp.bp02_steps))


def test_maturity_level_is_derived_from_measurements_not_hardcoded():
    """The same code must produce a different level for a different account.

    If the level were hardcoded this test would fail, which is the only way to tell a
    derived verdict from an asserted one.
    """
    emerging = build().get_conformance()
    assert emerging.maturity_level == 2
    assert "Level 3" in emerging.maturity_note
    assert "MEASURED gap" in emerging.maturity_note

    better = build(
        logs=FakeLogs(dpp="present", account_policies=1),
        s3=FakeS3(versioning="enabled", policy="deny-tamper", lock="present",
                  encryption="cmk", lifecycle="present"),
        dynamodb=FakeDynamo(pitr="ENABLED", deletion=True),
        organizations=FakeOrganizations(accounts=3),
        glue=FakeGlue(databases=2, crawlers=1),
        cloudwatch=FakeCloudWatch(matching=2),
    ).get_conformance()
    assert better.maturity_level == 5
    assert better.maturity_level > emerging.maturity_level


def test_a_level_is_never_claimed_over_an_unmeasured_gate():
    """An unmeasured gate control blocks the level and is NAMED as unmeasured.

    Otherwise a denial on one probe silently promotes or demotes the verdict with nothing
    in the response to show it happened.
    """
    resp = build(organizations=FakeOrganizations(raises=_client_error("AccessDeniedException"))).get_conformance()

    assert resp.maturity_level == 2  # L3's NR-15 gate is unmeasured, so L3 is not claimed
    assert "could not be measured" in resp.maturity_note
    assert "NR-15" in resp.maturity_note


def test_policies_that_enforce_nothing_are_not_met_however_many_exist():
    """NR-18: an engine attached to no gateway is not a control, whatever its policy count.

    This is the exact state the real account was in — an ACTIVE engine, 3 policies all in
    ACTIVE enforcement mode, and no gateway referencing it. Counting policies would have
    scored that as governed, which is the failure mode this whole module exists to avoid.
    """
    c = control(build(**{"bedrock-agentcore-control": FakeAgentCorePolicy(
        engines=1, policies=3, gateways=1, attached=False)}).get_posture(), "NR-18")
    assert c.status == "not_met"
    assert "unreachable" in c.evidence
    # And the opposite state must be reachable, or the control is just a constant.
    c2 = control(build(**{"bedrock-agentcore-control": FakeAgentCorePolicy(
        attached=True, mode="ENFORCE")}).get_posture(), "NR-18")
    assert c2.status == "met"


def test_a_policy_referencing_an_undeclared_attribute_is_not_met():
    """NR-20: a policy that raises instead of deciding produces an unattributable deny.

    Cedar errors when it dereferences a context attribute the request did not supply, the
    policy is skipped, and the caller sees DENY with no determining policy — identical in
    shape to a rule-based deny. 21 of 49 real policies had this defect, admitted by a store
    with validation OFF.
    """
    resp = build(**{"verifiedpermissions": FakeVerifiedPermissions(
        policies=4, undeclared=2, validation="OFF", identity_sources=0)}).get_posture()
    c = control(resp, "NR-20")
    assert c.status == "not_met"
    assert "toolName" in c.evidence          # names the offending attribute, not just a count
    assert "2 of 4" in c.evidence
    assert "context has" in (c.remediation or "")   # the short-circuit guard is the fix

    # Validation mode and identity binding are scored separately from the defect itself.
    assert control(resp, "NR-19").status == "not_met"
    assert control(resp, "NR-21").status == "not_met"

    clean = build(**{"verifiedpermissions": FakeVerifiedPermissions(
        undeclared=0, validation="STRICT", identity_sources=1)}).get_posture()
    assert control(clean, "NR-20").status == "met"
    assert control(clean, "NR-19").status == "met"
    assert control(clean, "NR-21").status == "met"


def test_blackout_derives_no_level_at_all():
    boom = _client_error("UnrecognizedClientException")
    resp = build(
        bedrock=FakeBedrock(raises=boom), logs=FakeLogs(dpp="denied", raises=boom),
        s3=FakeS3(versioning="denied", policy="denied", lock="denied",
                  encryption="denied", lifecycle="denied"),
        cloudtrail=FakeCloudTrail(raises=boom), xray=FakeXRay(raises=boom),
        dynamodb=FakeDynamo(raises_for=TABLES), organizations=FakeOrganizations(raises=boom),
        glue=FakeGlue(raises=boom), cloudwatch=FakeCloudWatch(raises=boom),
        **{"bedrock-agentcore-control": FakeAgentCorePolicy(raises=boom),
           "verifiedpermissions": FakeVerifiedPermissions(raises=boom)},
    ).get_conformance()

    assert resp.maturity_level is None
    assert resp.live is False


def test_unmeasurable_steps_are_marked_not_measurable_and_say_why():
    """`not_measurable` is a THIRD thing, distinct from cannot_determine.

    cannot_determine implies a retry or wider IAM could fix it. For "is the initiator
    recorded on every artifact" nothing can, ever, from configuration — so the two must
    not share a token.
    """
    resp = build().get_conformance()
    by_step = {s.step: s for s in (*resp.bp01_steps, *resp.bp02_steps)}

    # The population is the RESPONSE. A bare `for step in ("BP01-6", "BP02-2", "BP02-3")`
    # over a hand-kept tuple could not fail on a deletion - MUTATION-CONFIRMED 2026-11-09,
    # dropping BP02-3 left the file at 81 passed. Set equality fails in BOTH directions: a
    # step that silently lost the status, and a step that silently gained it.
    assert len(by_step) == 18, f"expected 18 published steps, got {len(by_step)}"
    not_measurable = sorted(s.step for s in by_step.values() if s.status == "not_measurable")
    assert not_measurable == ["BP01-6", "BP02-2", "BP02-3"], (
        f"the set of not_measurable steps has changed: {not_measurable}. Each one is a "
        f"claim that NO AWS API can ever decide it, so gaining or losing one is a decision."
    )

    for step in not_measurable:
        s = by_step[step]
        assert s.status == "not_measurable", f"{step} is {s.status}"
        assert "not measurable" in s.source.lower() or "no aws api" in s.source.lower()

    # and a genuine denial on the same endpoint still reads cannot_determine, not this
    denied = build(cloudtrail=FakeCloudTrail(raises=_client_error("AccessDeniedException"))).get_conformance()
    assert {s.step: s.status for s in denied.bp01_steps}["BP01-9"] == "cannot_determine"


def test_cloudtrail_log_file_validation_is_evidenced_not_asserted():
    """The one real cryptographic non-repudiation control. Digest delivery is the proof."""
    c = control(build().get_posture(), "NR-09")

    assert c.status == "met"
    assert "LogFileValidationEnabled on 1/1" in c.evidence
    assert "digest files delivered for 1/1" in c.evidence
    assert "IsMultiRegionTrail" in c.evidence and "IsOrganizationTrail" in c.evidence

    # Validation off is a MEASURED gap, not a shrug.
    off = control(build(cloudtrail=FakeCloudTrail(trails=[{
        "Name": "t", "TrailARN": "t", "IsMultiRegionTrail": False,
        "LogFileValidationEnabled": False, "IsOrganizationTrail": False,
    }])).get_posture(), "NR-09")
    assert off.status == "not_met"


def test_a_ttl_on_an_audit_table_is_a_finding():
    """Inverted polarity: TTL ENABLED silently expires evidence, so it is the failure."""
    no_ttl = control(build(dynamodb=FakeDynamo(ttl="DISABLED")).get_posture(), "NR-14")
    assert no_ttl.status == "met"

    with_ttl = control(build(dynamodb=FakeDynamo(ttl="ENABLED")).get_posture(), "NR-14")
    assert with_ttl.status == "not_met"
    assert "expires_at" in with_ttl.evidence
    assert with_ttl.remediation


def test_no_s3_destination_is_measured_absence_not_cannot_determine():
    """Bedrock answered; it said there is no S3 sink. That IS the measurement."""
    cfg = {k: v for k, v in DEFAULT_LOGGING_CONFIG.items() if k != "s3Config"}
    resp = build(bedrock=FakeBedrock(cfg)).get_posture()

    assert control(resp, "NR-01").status == "partial"  # one destination of two

    # Derived from the response: the controls whose evidence cites the missing sink are
    # exactly these five. A hand-kept tuple here could not fail on a deletion -
    # MUTATION-CONFIRMED 2026-11-09, dropping NR-08 left the file at 81 passed.
    cited = sorted(
        c.id for c in resp.controls if "no s3 destination" in (c.evidence or "").lower()
    )
    assert cited == ["NR-04", "NR-05", "NR-06", "NR-07", "NR-08"], (
        f"the controls that cite the absent S3 destination have changed: {cited}"
    )

    for cid in cited:
        c = control(resp, cid)
        assert c.status == "not_met", f"{cid} is {c.status}"
        assert "no s3 destination" in c.evidence.lower()


def test_logging_not_configured_at_all_is_measured_absent():
    resp = build(bedrock=FakeBedrock(None)).get_posture()

    c = control(resp, "NR-01")
    assert c.status == "not_met"
    assert "measured absence" in c.evidence.lower()


def test_every_control_publishes_a_rerunnable_evidence_source():
    """An auditor must be able to re-run the measurement; that is the whole proposition."""
    resp = build().get_posture()

    for c in resp.controls:
        assert c.evidence_source, c.id
        assert "--region" in c.evidence_source or "<" in c.evidence_source, c.id
        assert c.evidence, c.id


def test_cached_measurement_is_never_mutated_across_requests():
    """ttl_cache IMMUTABILITY CONTRACT: a hit returns the cache's own object.

    Responses are rebuilt per request rather than stamped in place, so repeated calls must
    be byte-identical — the classic failure is a `note` that grows one suffix per hit.
    """
    svc = build()
    first = svc.get_posture()
    for _ in range(3):
        again = svc.get_posture()
        assert again.model_dump() == first.model_dump()

    assert svc._measure_cache_key() in ttl_cache._store
    cached = ttl_cache._store[svc._measure_cache_key()][2]
    assert cached.live is True
    assert cached.govern_region == GOVERN_REGION and cached.control_region == CONTROL_REGION


def test_unmeasurable_hops_report_unknown_and_never_none():
    """An unmeasurable hop must report `unknown`, never `none`.

    `none` is a measurement — the hop exists and is not traced, which is a finding an
    auditor can act on. `unknown` means we hold no evidence either way. Reporting the
    second as the first manufactures a finding, which on an audit record is the same
    class of defect as manufacturing a pass. The disclaimer stays in `source` as well,
    so the distinction survives a reader who only looks at the chip or only at the text.
    """
    resp = build().get_conformance()
    by_hop = {h.hop: h for h in resp.hop_coverage}

    assert len(resp.hop_coverage) == 6
    unmeasurable = [h for h in resp.hop_coverage if "A2A" in h.hop or "async" in h.hop]
    assert len(unmeasurable) == 2
    for h in unmeasurable:
        assert h.coverage == "unknown"
        assert "NOT MEASURABLE" in h.source
        assert "NO EVIDENCE" in h.source.upper()

    # No hop may claim a measured absence while also disclaiming that it measured anything.
    for h in resp.hop_coverage:
        if h.coverage == "none":
            assert "NOT MEASURABLE" not in h.source

    measured = by_hop["agent -> model (Bedrock InvokeModel / Converse)"]
    assert measured.coverage == "full"
    assert "NOT MEASURABLE" not in measured.source


# ─────────────────────────────────────────────────────────────────────────────────────
# A FAILED READ IS NOT A FINDING — and a measured zero still is one
#
# `_hop_coverage` used to blank the probe dict on failure (`d = lg.data if lg.ok else {}`)
# and then read the blank through `or 0`, so a describe-log-groups that NEVER ANSWERED
# published three hops as `coverage="none"` — which HopCoverage's own docstring defines as
# "measured: the boundary exists and is NOT traced. A finding an auditor can act on."
# Fabricated audit evidence is the worst defect class on this product, and a fabricated
# finding is indistinguishable from the true ones beside it.
#
# Both halves are pinned in every test below, because the fix that only does the first
# half — making everything `unknown` — destroys the real finding, and on this surface the
# measured zero IS the finding.
# ─────────────────────────────────────────────────────────────────────────────────────


def _hops(resp):
    return {h.hop: h for h in resp.hop_coverage}


LG_HOPS = (
    "caller -> agent (AgentCore Runtime InvokeAgentRuntime)",
    "agent -> tool (AgentCore Gateway / Lambda)",
    "agent -> memory (AgentCore Memory)",
)
BL_HOP = "agent -> model (Bedrock InvokeModel / Converse)"
UNMEASURABLE_HOPS = (
    "agent -> agent (A2A / inter-agent call)",
    "async boundary (SQS message / EventBridge event)",
)


def test_the_hop_lists_partition_the_published_hops():
    """ACCOUNTING IDENTITY for the three lists every test in this section loops over.

    MUTATION-CONFIRMED 2026-11-09, both of them: deleting `agent -> memory` from LG_HOPS
    left the file at 81 passed, and so did deleting the async boundary from
    UNMEASURABLE_HOPS. The loops just iterated one name fewer and that hop's verdict went
    unchecked - on the one surface whose whole purpose is that a measured zero stays a
    finding and a failed read never becomes one. `len(resp.hop_coverage) == 6` elsewhere
    could not catch it, because the row was still published; it simply stopped being read.

    Each list is DERIVED from the response here rather than restated:
      * UNMEASURABLE_HOPS - the rows whose `source` disclaims measurability outright.
      * LG_HOPS           - the rows that go `unknown` citing DescribeLogGroups when
                            exactly that one call is denied. That IS the list's definition.
      * BL_HOP            - the remaining row, on a different probe.
    """
    healthy = _hops(build().get_conformance())
    declared = [*LG_HOPS, BL_HOP, *UNMEASURABLE_HOPS]

    # Non-vacuity first: an empty hop_coverage would satisfy nothing below, but say so.
    assert len(healthy) == 6, f"expected 6 published hops, got {sorted(healthy)}"
    assert len(declared) == len(set(declared)), f"a hop is listed twice: {declared}"
    assert sorted(declared) == sorted(healthy), (
        "the hop lists and the published hops have come apart - nothing invented, nothing "
        f"missing is the rule.\n  declared:  {sorted(declared)}\n  published: {sorted(healthy)}"
    )

    assert sorted(UNMEASURABLE_HOPS) == sorted(
        hop for hop, cov in healthy.items() if "NOT MEASURABLE" in cov.source
    ), "UNMEASURABLE_HOPS is no longer the set of rows that disclaim measurability"

    denied = _hops(build(logs=FakeLogsDescribeGroupsDenied()).get_conformance())
    from_that_call = sorted(
        hop for hop, cov in denied.items()
        if cov.coverage == "unknown" and "DescribeLogGroups" in cov.source
    )
    assert sorted(LG_HOPS) == from_that_call, (
        "LG_HOPS is no longer the set of hops whose only evidence is describe-log-groups"
    )
    assert BL_HOP not in from_that_call, "BL_HOP reads a different probe and must not move"


def test_failed_describe_log_groups_is_unknown_and_renders_no_finding():
    """A read that did not answer has learned NOTHING about whether the hop is traced.

    This is the defect. `describe-log-groups` is denied; the three hops whose only
    evidence is that call must report `unknown`, must name the AWS error CODE, and must
    NOT appear as `none` — because `none` is rendered as a finding, in rose, under an
    "N hops have no audit trail" headline that an auditor acts on.
    """
    resp = build(logs=FakeLogsDescribeGroupsDenied()).get_conformance()
    by_hop = _hops(resp)

    for name in LG_HOPS:
        h = by_hop[name]
        assert h.coverage == "unknown", f"{name} is {h.coverage}, not unknown"
        # The error CODE, in the one phrase shape the Govern surfaces share. Not a list
        # of possible causes, and not the AWS error MESSAGE (which embeds the account).
        assert "AccessDeniedException on logs:DescribeLogGroups" in h.source
        assert "NOT MEASURED" in h.source
        # It must say plainly that nothing was learned, so the prose cannot be read as
        # agreeing with a finding.
        assert "absence of evidence is not evidence of absence" in h.source

    # Not one hop may be a finding off this read.
    assert [h.hop for h in resp.hop_coverage if h.coverage == "none"] == []


def test_a_measured_zero_is_still_a_finding_and_says_what_it_read():
    """The other half. The read ANSWERED, and the answer was zero. That is a finding.

    A fix that turned everything into `unknown` would be just as dishonest in the other
    direction: on this surface a measured zero means "this boundary is untraced", which
    is exactly the actionable finding the surface exists to publish. The prose must also
    name WHAT was read, so an empty-because-the-reader-is-span-only case stays
    distinguishable from an empty-because-unread case.
    """
    # Logs answered. Only the invocation group exists: no `aws/spans`, and no group under
    # either AgentCore prefix. So span_bytes == 0, runtime_groups == 0, memory_groups == 0
    # — three measured zeros, not three blanks.
    logs = FakeLogs(groups={LOG_GROUP: {"retentionInDays": 30, "storedBytes": 17_913_069}})
    resp = build(logs=logs).get_conformance()
    by_hop = _hops(resp)

    for name in LG_HOPS:
        h = by_hop[name]
        assert h.coverage == "none", f"{name} is {h.coverage}; a measured zero must stay a finding"
        assert "MEASURED" in h.source
        assert "NOT MEASURED" not in h.source
        assert "AccessDeniedException" not in h.source
        # Re-runnable: the finding names the call that produced it.
        assert "describe-log-groups" in h.source

    # The span-volume rows say which group was read, so "no span data where AVA reads" is
    # not misread as "nothing is emitted anywhere" — AgentCore also writes OTLP
    # LogRecords to the per-agent runtime group, which a span-byte count cannot see.
    for name in ("caller -> agent (AgentCore Runtime InvokeAgentRuntime)",
                 "agent -> tool (AgentCore Gateway / Lambda)"):
        assert "aws/spans" in by_hop[name].source
        assert "LogRecords" in by_hop[name].source

    # And a measured zero is reported as zero, not as a blank or an omission.
    assert "0 bytes of span data" in by_hop[LG_HOPS[0]].source


def test_a_failed_read_and_a_measured_zero_are_different_values_on_the_wire():
    """The two scenarios must not be reconcilable from the response alone.

    `0 or 0` is `0`, so the old expression destroyed the distinction in both directions
    at once. An auditor holding only the JSON has to be able to tell "we looked and found
    nothing" from "we were not allowed to look".
    """
    denied = _hops(build(logs=FakeLogsDescribeGroupsDenied()).get_conformance())
    measured = _hops(build(
        logs=FakeLogs(groups={LOG_GROUP: {"retentionInDays": 30, "storedBytes": 1}})
    ).get_conformance())

    for name in LG_HOPS:
        assert denied[name].coverage != measured[name].coverage
        assert denied[name].coverage == "unknown"
        assert measured[name].coverage == "none"
        assert denied[name].source != measured[name].source


def test_one_failed_probe_does_not_speak_for_the_other():
    """Never borrow one payload's liveness flag for a different payload.

    The two probes are independent AWS calls. The old guard only fired when BOTH failed,
    so a single failure fell through it — and the surviving probe's verdict was then
    stated for hops it had no evidence about. Both directions are pinned.
    """
    # Direction 1: logs down, bedrock up. The Bedrock hop keeps its MEASURED verdict.
    only_logs_down = _hops(build(logs=FakeLogsDescribeGroupsDenied()).get_conformance())
    assert only_logs_down[BL_HOP].coverage == "full"
    assert "MEASURED" in only_logs_down[BL_HOP].source
    assert "NOT MEASURED" not in only_logs_down[BL_HOP].source
    for name in LG_HOPS:
        assert only_logs_down[name].coverage == "unknown"

    # Direction 2: bedrock down, logs up. The log-group hops keep their verdicts, and the
    # Bedrock hop goes unknown rather than reporting zero destinations as a finding.
    only_bedrock_down = _hops(build(
        bedrock=FakeBedrock(raises=_client_error("ThrottlingException", "GetModelInvocationLoggingConfiguration"))
    ).get_conformance())
    bl = only_bedrock_down[BL_HOP]
    assert bl.coverage == "unknown"
    assert "ThrottlingException on bedrock:GetModelInvocationLoggingConfiguration" in bl.source
    # The default fake has `aws/spans` with bytes but no AgentCore groups, so the tool hop
    # is a measured `partial` and the memory hop a measured `none`. Both must survive a
    # failure in a probe that has nothing to do with them.
    assert only_bedrock_down["agent -> tool (AgentCore Gateway / Lambda)"].coverage == "partial"
    assert only_bedrock_down["agent -> memory (AgentCore Memory)"].coverage == "none"


def test_both_probes_failing_is_six_unknowns_not_six_findings():
    """The case the old guard did handle — and still handled wrongly.

    It rewrote all six rows to `coverage="none"` with a `source` reading "`none` here is
    absence of evidence, not evidence of absence" — prose explicitly denying the verdict
    it was attached to. Six manufactured findings, with a disclaimer.
    """
    resp = build(
        logs=FakeLogs(raises=_client_error("AccessDeniedException", "DescribeLogGroups")),
        bedrock=FakeBedrock(raises=_client_error("AccessDeniedException", "GetModelInvocationLoggingConfiguration")),
    ).get_conformance()

    assert len(resp.hop_coverage) == 6
    assert all(h.coverage == "unknown" for h in resp.hop_coverage), [
        (h.hop, h.coverage) for h in resp.hop_coverage
    ]
    assert [h.hop for h in resp.hop_coverage if h.coverage == "none"] == []
    # The two unmeasurable rows keep their OWN, more specific reason instead of being
    # overwritten with the probe failure — they were never about these probes.
    for name in UNMEASURABLE_HOPS:
        src = _hops(resp)[name].source
        assert "NOT MEASURABLE from AWS configuration" in src
        assert "DescribeLogGroups" not in src


#: The probe combinations the bucket identity is checked across. Hoisted out of the test
#: body so the parametrize and the pin below read ONE object instead of two copies.
#:
#: This is a CARDINALITY PIN, not a cross-check, and the reason is stated in situ: there is
#: no external population of "failure scenarios worth running". The set is a judgement
#: about which probe combinations produce distinguishable hop verdicts, and nothing in
#: `src/` or on the wire enumerates it. So membership and length are pinned by value and
#: shrinking the set shows up as a diff. What IS checkable against the response - and is
#: checked - is that the scenarios between them reach every coverage bucket.
HOP_SCENARIOS = {
    "healthy": {},
    "logs-denied": {"logs": FakeLogsDescribeGroupsDenied()},
    "all-denied": {
        "logs": FakeLogs(raises=_client_error("AccessDeniedException", "DescribeLogGroups")),
        "bedrock": FakeBedrock(raises=_client_error("AccessDeniedException", "GetLogging")),
    },
    "measured-zero": {"logs": FakeLogs(groups={LOG_GROUP: {"storedBytes": 1}})},
}


def test_the_hop_scenario_set_is_pinned_and_reaches_every_bucket():
    """MUTATION-CONFIRMED 2026-11-09: deleting `measured-zero` from the old inline
    parametrize list took the file from 81 passed to 80 passed with zero failures - and
    `measured-zero` is the scenario that proves a measured zero is still published as a
    finding, which is the entire point of the section above.

    Pinned by value because no external population exists; but the bucket reach IS derived
    from the response, so a scenario set that stopped exercising a verdict fails here even
    if the names still look right.
    """
    assert sorted(HOP_SCENARIOS) == ["all-denied", "healthy", "logs-denied", "measured-zero"]
    assert len(HOP_SCENARIOS) == 4

    seen: set[str] = set()
    for overrides in HOP_SCENARIOS.values():
        seen.update(h.coverage for h in build(**overrides).get_conformance().hop_coverage)
    assert seen == {"full", "partial", "none", "unknown"}, (
        f"the scenarios no longer reach every coverage bucket; reached {sorted(seen)}. A "
        f"bucket no scenario produces is a bucket the identity below never tests."
    )


@pytest.mark.parametrize("scenario", sorted(HOP_SCENARIOS))
def test_traced_plus_untraced_plus_unknown_equals_total(scenario):
    """Three buckets, never two, and they add to the row count.

    If the buckets did not add up, one state would be being inferred as the remainder of
    the other two — which is how `unknown` gets quietly folded into `none`.
    """
    resp = build(**HOP_SCENARIOS[scenario]).get_conformance()
    hops = resp.hop_coverage

    traced = sum(1 for h in hops if h.coverage in ("full", "partial"))
    untraced = sum(1 for h in hops if h.coverage == "none")
    unknown = sum(1 for h in hops if h.coverage == "unknown")

    assert len(hops) == 6
    assert traced + untraced + unknown == len(hops)
    # And the split is stated on the wire, so a reader never has to compute it.
    assert (
        f"Hop coverage: {traced} traced (full or partial), {untraced} untraced, "
        f"{unknown} unknown, of {len(hops)} boundaries"
    ) in resp.note


def test_a_failed_probe_never_leaks_the_account_id_into_a_hop_source():
    """AWS embeds the account id in error MESSAGES. Only the CODE may be published.

    `_client_error` builds its message WITH the account in it precisely so this path is
    pinned: the new `unknown` rows interpolate a failure reason, which is the one place
    the fix could have introduced a leak.
    """
    resp = build(
        logs=FakeLogsDescribeGroupsDenied(),
        bedrock=FakeBedrock(raises=_client_error("AccessDeniedException", "GetLogging")),
    ).get_conformance()

    for h in resp.hop_coverage:
        assert ACCOUNT not in h.source, h.hop
        assert "Denied for owner" not in h.source, h.hop
    assert ACCOUNT not in resp.note
    assert ACCOUNT not in resp.maturity_note


def test_responses_carry_the_honesty_triple():
    for resp in (build().get_posture(), build().get_conformance()):
        assert resp.live is True
        assert resp.source and resp.source != "unavailable"
        assert resp.note


# ─────────────────────────────────────────────────────────────────────────────────────
# AN OMITTED `storedBytes` IS NOT A MEASURED ZERO — in the evidence PROSE as well
#
# `_hop_coverage` got this right, and the tests above pin it. The step evidence and the
# capability clauses sitting beside it did not: three sites ran `… or 0` on the SAME
# FIELD and rendered an AWS omission as the string "0 bytes stored", inside prose whose
# `source` hands the auditor the exact CLI line to re-run. Two opposite doctrines on one
# field in one file. A fabricated measurement is the same defect class as a fabricated
# finding and it is harder to spot, because it looks like a number somebody measured.
#
# `describe-log-groups` is not obliged to return `storedBytes`. When it does not, boto3
# has no such key, and "the group holds zero bytes" and "AWS reported no volume for this
# group" are different facts — the second is not a finding at all.
#
# Both halves are pinned below, because a fix that rendered every byte count as
# "unreported" would destroy the real zero, and on this surface a measured zero IS the
# finding.
# ─────────────────────────────────────────────────────────────────────────────────────


def _steps(resp):
    return {s.step: s for s in (*resp.bp01_steps, *resp.bp02_steps)}


#: BOTH log groups present. `storedBytes` is absent from `aws/spans` ONLY, so one
#: evidence string has to carry a measured volume and an unmeasured one side by side.
SPAN_BYTES_OMITTED = {
    LOG_GROUP: {"retentionInDays": 30, "storedBytes": 17_913_069},
    "aws/spans": {"retentionInDays": 30},
}
#: Both groups present, and `aws/spans` carries a genuine, MEASURED zero.
SPAN_BYTES_ZERO = {
    LOG_GROUP: {"retentionInDays": 30, "storedBytes": 17_913_069},
    "aws/spans": {"retentionInDays": 30, "storedBytes": 0},
}


def test_an_omitted_stored_bytes_never_renders_as_zero_bytes():
    """The defect. An absent `storedBytes` published as "0 bytes stored" is evidence of
    a measurement that was never taken, under an invitation to re-run the call."""
    resp = build(logs=FakeLogs(groups=SPAN_BYTES_OMITTED)).get_conformance()
    steps = _steps(resp)

    for key in ("BP01-5", "BP02-1"):
        ev = steps[key].evidence
        assert "an unreported number of bytes" in ev, key
        assert "0 bytes" not in ev, f"{key} published a byte count AWS never sent: {ev}"
        # And it says WHY, so the non-value cannot be read as a formatting quirk.
        assert "storedBytes" in ev and "UNMEASURED" in ev, key

    # The capability clause reads the same field and must not claim an absence off it.
    cap = resp.capability_intent[0].evidence
    assert "NOT MEASURED" in cap
    assert "Capture: not observed" not in cap
    assert "0 bytes" not in cap

    # NR-10's prose reads the raw field for BOTH groups. One is measured and one is not,
    # and the single string has to hold the two facts apart.
    nr10 = control(build(logs=FakeLogs(groups=SPAN_BYTES_OMITTED)).get_posture(), "NR-10").evidence
    assert "17913069 bytes" in nr10
    assert "an unreported number of bytes" in nr10


def test_a_measured_zero_still_renders_as_zero_and_keeps_its_verdict():
    """The other half, which the over-correction would break.

    A zero that AWS actually reported is a finding: nothing has been written where AVA
    reads spans. It must keep rendering as a number and keep scoring exactly as it did.
    """
    resp = build(logs=FakeLogs(groups=SPAN_BYTES_ZERO)).get_conformance()
    steps = _steps(resp)

    for key in ("BP01-5", "BP02-1"):
        ev = steps[key].evidence
        assert "0 bytes" in ev, key
        assert "unreported" not in ev, key
        assert "UNMEASURED" not in ev, key

    # Verdicts: what a measured zero scored before the fix, unchanged.
    assert steps["BP01-5"].status == "partial"
    assert steps["BP02-1"].status == "not_met"

    cap = resp.capability_intent[0].evidence
    assert "Capture: not observed" in cap
    assert "measured zero" in cap
    # `captured` is False here, not None, so this clause's status is exactly what it was
    # before the fix. Only the UNMEASURED state moved.
    assert resp.capability_intent[0].status == build().get_conformance().capability_intent[0].status


def test_an_omission_and_a_measured_zero_are_different_facts_on_the_wire():
    """`None or 0` is `0`, so the old expression destroyed the distinction outright.

    An auditor holding only the JSON has to be able to tell "the group is empty" from
    "AWS did not tell us how full the group is".
    """
    omitted = build(logs=FakeLogs(groups=SPAN_BYTES_OMITTED)).get_conformance()
    zero = build(logs=FakeLogs(groups=SPAN_BYTES_ZERO)).get_conformance()
    om, ze = _steps(omitted), _steps(zero)

    for key in ("BP01-5", "BP02-1"):
        assert om[key].evidence != ze[key].evidence, key
    assert omitted.capability_intent[0].evidence != zero.capability_intent[0].evidence

    # The verdicts come apart too, on the step whose status actually read the value.
    assert om["BP02-1"].status == "cannot_determine"
    assert ze["BP02-1"].status == "not_met"
    # BP01-5 scores span-group PRESENCE, which both scenarios measured, so its verdict is
    # identical in both and the distinction lives entirely in the prose there.
    assert om["BP01-5"].status == ze["BP01-5"].status == "partial"


def test_a_failed_read_makes_the_capture_clause_cannot_determine_not_an_absence():
    """A read that did not answer can produce neither "not observed" nor a passing clause.

    `bool(lg.ok and (lg.data.get("span") or {}).get("stored_bytes"))` collapsed a DENIAL
    into `captured=False`, so the clause published "Capture: not observed" off a call
    that never ran — and the status, which did not read `captured` at all, could still
    say `met`. Both halves are the same defect: a statement about the customer's controls
    assembled out of a fact about AVA's IAM.
    """
    clause = build(logs=FakeLogsDescribeGroupsDenied()).get_conformance().capability_intent[0]

    assert clause.status == "cannot_determine"
    assert "NOT MEASURED" in clause.evidence
    assert "AccessDeniedException on logs:DescribeLogGroups" in clause.evidence
    assert "Capture: not observed" not in clause.evidence
    # AWS embeds the account id in error MESSAGES. Only the CODE may be published.
    assert ACCOUNT not in clause.evidence
    assert "Denied for owner" not in clause.evidence

    # The VERDICT CHANGE, as a controlled contrast: the same account, the same three other
    # inputs at their best MEASURED values, and the only difference is whether the span
    # volume was read. The clause used to score `partial` either way — a score over an
    # input that was never measured.
    #
    # It could not have scored `met` either way, and that is worth stating rather than
    # assuming: NR-15 tops out at `partial` by construction (a multi-account org is only
    # evidence that a Log Archive COULD exist), so `tamper == outside == queryable ==
    # "met"` is unreachable and this clause has only ever published partial or
    # cannot_determine.
    healthy = dict(
        s3=FakeS3(versioning="enabled", policy="deny-tamper", lock="present",
                  encryption="cmk", lifecycle="present"),
        organizations=FakeOrganizations(accounts=3),
        glue=FakeGlue(databases=2, crawlers=1),
    )
    blind = build(logs=FakeLogsDescribeGroupsDenied(dpp="present", account_policies=1),
                  **healthy).get_conformance().capability_intent[0]
    sighted = build(logs=FakeLogs(groups=SPAN_BYTES_ZERO, dpp="present", account_policies=1),
                    **healthy).get_conformance().capability_intent[0]

    for c in (blind, sighted):
        assert "Tamper-evident: met" in c.evidence
        assert "Queryable: met" in c.evidence
        assert "Outside the agent's operational scope: partial" in c.evidence
    assert sighted.status == "partial"             # capture measured absent -> scored
    assert blind.status == "cannot_determine"      # capture unmeasured -> not scored
    assert blind.status != sighted.status


def test_bp01_5_scores_span_group_presence_and_the_runtime_count_cannot_move_it():
    """The `or 0` removed from BP01-5's verdict was dead twice over. Both halves pinned.

    `(lg.data.get("runtime_groups") or 0)` sat inside the status expression.
    `_probe_log_groups` sets that key to a `len()` on every path where the probe is ok,
    so the `or 0` could never fire; and both arms of the old conditional returned
    "partial" whenever the span group was present, so the count could not move the
    verdict even if it had. Deleting it is a no-op — which is only safe to assert if a
    test says so: the verdict follows span-group PRESENCE and nothing else.
    """
    runtimes = {
        LOG_GROUP: {"retentionInDays": 30, "storedBytes": 17_913_069},
        "aws/spans": {"retentionInDays": 30, "storedBytes": 1_235_595_673},
        "/aws/bedrock-agentcore/runtimes/agent-abc": {"retentionInDays": 30, "storedBytes": 42},
    }
    none_at_all = {k: v for k, v in runtimes.items() if "runtimes" not in k}
    span_absent = {LOG_GROUP: runtimes[LOG_GROUP]}

    with_rt = _steps(build(logs=FakeLogs(groups=runtimes)).get_conformance())["BP01-5"]
    without_rt = _steps(build(logs=FakeLogs(groups=none_at_all)).get_conformance())["BP01-5"]
    absent = _steps(build(logs=FakeLogs(groups=span_absent)).get_conformance())["BP01-5"]

    assert "1 runtime log group(s)" in with_rt.evidence
    assert "0 runtime log group(s)" in without_rt.evidence
    assert with_rt.status == "partial"
    assert without_rt.status == "partial"   # a zero count, and the same verdict

    # Span group absent is the only state that is not_met — and the prose must not then
    # assert presence, or capture, about a group the read just reported missing, nor
    # carry the "Scored partial" sentence under a not_met verdict.
    assert absent.status == "not_met"
    assert "NOT PRESENT" in absent.evidence
    assert "Traces ARE being captured" not in absent.evidence
    assert "Scored partial" not in absent.evidence
    assert "0 bytes" not in absent.evidence
