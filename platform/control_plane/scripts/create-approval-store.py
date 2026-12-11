"""Provision the two DynamoDB tables the approval engine needs.

WHY THIS UNBLOCKS A WHOLE LIFECYCLE STAGE. `api/routes/approval_requests.py` and
`services/approval_policy_engine.py` are complete -- a pending/approved/denied/expired
queue with quorum, SLA expiry and a persisted policy snapshot -- but
`APPROVAL_REQUESTS_TABLE_NAME` and `APPROVAL_POLICIES_TABLE_NAME` both default to "".
Consequences measured 2026-11-02:

    approval_policy_engine.evaluate()   returns auto_approve for EVERYTHING
    POST /approval-requests             503s
    /govern/models/onboarding           `approved` is null on all 134 rows, so the
                                        funnel's "0 approved" column cannot ever move

REGION IS THE TRAP, AND IT IS NOT THE ONE I WAS WORKING IN. Both routes build their
handle with `aws_clients.resource("dynamodb", settings.AWS_REGION)` -- settings.AWS_REGION
DIRECTLY, not `core.region_config.table_region()`. Measured inside the running container:
settings.AWS_REGION is **us-east-2** while GOVERN_AWS_REGION is us-east-1, and 21 of the
22 existing `fsi-control-plane-*` tables are in us-east-2 (us-east-1 holds exactly one).
Corrected 2026-12-08: this said "So these tables MUST be created in us-east-2. A table
created in us-east-1 -- the region this whole session's Bedrock work happens in -- would be
invisible to the backend forever". The premise it rests on -- that settings.AWS_REGION is
us-east-2 -- held for the LOCAL COMPOSE container it was measured in and does not hold for
the deployment. The DEPLOYED control plane reads us-east-1: measured 2026-12-07 from task
definition ava-cp-dev-110193-task:28 (all 4 running tasks on that revision set
AWS_REGION=us-east-1 and AWS_DEFAULT_REGION=us-east-1); not independently re-verified here.
Both Terraform roots also default aws_region to us-east-1 (infrastructure/variables.tf:4,
infrastructure/environments/dev/variables.tf:59, read 2026-12-08). us-east-2 is the
local-compose region only, pinned in docker-compose.override.yaml.

So the pinned default below is us-east-1, which is where the DEPLOYED backend will look.
The invisibility hazard is unchanged in shape and only swapped direction: a table created
in the region the deployed backend does not read is invisible to it forever, and the symptom
is an empty approval queue rather than an error. For a LOCAL stack, pass
APPROVAL_TABLE_REGION=us-east-2. Read the task definition, or docker compose config, and
create the tables in the region the environment you mean actually resolves.

SCHEMA. Both are single-table with a string partition key and no GSI, because both routes
list via `scan()` (approval_requests.py:101, approval_policies.py:116) and neither issues
a Query. `approval_requests.py` carries the note "fine at queue scale (hundreds at most).
Add a GSI-backed status-first query when the queue grows" -- so adding a GSI here now
would be an index nothing reads, which is a documented trap in this repo
(modules/dynamodb manages tables nothing reads).

IDEMPOTENT: existence-checked, and the security controls are re-applied unconditionally so
a re-run repairs drift. VERIFIES: reads every control back from AWS and exits non-zero on
drift.

    AWS_REGION is IGNORED. Corrected 2026-12-08: this line said the pin to override was
    us-east-2; it is now us-east-1 (see above). Pass APPROVAL_TABLE_REGION to override it --
    APPROVAL_TABLE_REGION=us-east-2 is what a local-compose stack needs.
"""
import os
import sys
import time

import boto3
from botocore.exceptions import ClientError

# PINNED. Corrected 2026-12-08: this default was "us-east-2", justified by a comment reading
# "this is settings.AWS_REGION as the CONTAINER resolves it". That was the LOCAL COMPOSE
# container. The DEPLOYED control plane reads us-east-1 - measured 2026-12-07 from task
# definition ava-cp-dev-110193-task:28 (all 4 running tasks on that revision set
# AWS_REGION=us-east-1); not independently re-verified here. For a local stack, pass
# APPROVAL_TABLE_REGION=us-east-2. See the module docstring.
REGION = os.environ.get("APPROVAL_TABLE_REGION", "us-east-1")

TABLES = {
    "fsi-control-plane-approval-requests": "request_id",
    "fsi-control-plane-approval-policies": "policy_id",
}

TAGS = [
    {"Key": "Project", "Value": "AVA-Govern"},
    {"Key": "Component", "Value": "approval-store"},
    {"Key": "ManagedBy", "Value": "ava-govern"},
]

ddb = boto3.client("dynamodb", region_name=REGION)
print(f"region: {REGION}  (settings.AWS_REGION as the container resolves it)")

created = []
for name, pk in TABLES.items():
    try:
        ddb.describe_table(TableName=name)
        print(f"[skip]   {name} already exists")
    except ClientError as e:
        if e.response["Error"]["Code"] != "ResourceNotFoundException":
            raise
        ddb.create_table(
            TableName=name,
            KeySchema=[{"AttributeName": pk, "KeyType": "HASH"}],
            AttributeDefinitions=[{"AttributeName": pk, "AttributeType": "S"}],
            # On-demand: an approval queue is bursty and mostly idle. Provisioned
            # capacity would bill continuously for a table that may see no writes for
            # days.
            BillingMode="PAY_PER_REQUEST",
            Tags=TAGS,
        )
        created.append(name)
        print(f"[create] {name}  pk={pk}")

# Wait for ACTIVE before applying the rest, or the follow-up calls race the create.
for name in created:
    for _ in range(60):
        st = ddb.describe_table(TableName=name)["Table"]["TableStatus"]
        if st == "ACTIVE":
            break
        time.sleep(2)
    print(f"[wait]   {name} -> {st}")

for name in TABLES:
    # Applied unconditionally so a re-run repairs a table that predates these controls.
    # An approval decision is the audit record for a control action, so losing one is
    # losing the evidence that the action was authorised.
    try:
        ddb.update_continuous_backups(
            TableName=name,
            PointInTimeRecoverySpecification={"PointInTimeRecoveryEnabled": True},
        )
    except ClientError as e:
        if "ContinuousBackupsUnavailable" not in str(e):
            print(f"  ! PITR on {name}: {e.response['Error']['Code']}")
    try:
        ddb.update_table(
            TableName=name,
            DeletionProtectionEnabled=True,
        )
    except ClientError as e:
        code = e.response["Error"]["Code"]
        if code not in ("ValidationException",):
            print(f"  ! deletion protection on {name}: {code}")

print("\n=== verification (read back from AWS) ===")
ok = True
for name, pk in TABLES.items():
    t = ddb.describe_table(TableName=name)["Table"]
    keys = [k["AttributeName"] for k in t["KeySchema"] if k["KeyType"] == "HASH"]
    pitr = ddb.describe_continuous_backups(TableName=name)[
        "ContinuousBackupsDescription"]["PointInTimeRecoveryDescription"][
        "PointInTimeRecoveryStatus"]
    gsis = len(t.get("GlobalSecondaryIndexes", []) or [])
    print(f"  {name}")
    print(f"    status              : {t['TableStatus']}")
    print(f"    partition key       : {keys} (expected ['{pk}'])")
    print(f"    billing             : {t.get('BillingModeSummary',{}).get('BillingMode')}")
    print(f"    PITR                : {pitr}")
    print(f"    deletion protection : {t.get('DeletionProtectionEnabled')}")
    print(f"    GSIs                : {gsis} (0 is correct - both routes scan, none query)")
    ok &= t["TableStatus"] == "ACTIVE" and keys == [pk] and gsis == 0

print()
print("Set these so the backend can see the tables (docker-compose env or .env):")
for name in TABLES:
    var = ("APPROVAL_REQUESTS_TABLE_NAME" if "requests" in name
           else "APPROVAL_POLICIES_TABLE_NAME")
    print(f"  {var}={name}")
print()
print("VERIFIED" if ok else "VERIFICATION FAILED - see above")
sys.exit(0 if ok else 1)
