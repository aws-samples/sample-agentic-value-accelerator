"""Harden the Bedrock invocation log groups: retention + a customer-managed KMS key.

WHY THIS IS NEEDED NOW. `textDataDeliveryEnabled` was turned on in both regions on
2026-11-18, so these groups hold PROMPT AND COMPLETION BODIES rather than only identities
and token counts. Measured the same day:

    us-east-1  retention 120 days   no CMK   48.6 MB   oldest event 79 days old
    us-west-2  retention NONE       no CMK   46.8 MB   oldest event 83 days old

"Retention NONE" means never expires, so bodies in us-west-2 would be kept forever. And
us-west-2 is where a human IAM user's interactive traffic lands (19,219 Claude Opus 5 calls
over 30 days), which is the most sensitive content in either group.

TWO THINGS, AND ONLY THE FIRST CAN DESTROY ANYTHING:

  1. RETENTION. `put_retention_policy` DELETES events older than the window. Measured
     above, the oldest event in either group is 83 days old, so 90 days or more deletes
     NOTHING today -- and the script re-measures before applying rather than trusting that.
     It REFUSES a window that would delete data unless `--allow-deletion` is passed.
  2. KMS. `associate_kms_key` encrypts data from that point forward; it does not re-encrypt
     what is already stored, and it does not delete anything. One CMK per region, because
     KMS keys are regional.

THE KEY POLICY IS THE PART THAT USUALLY FAILS. CloudWatch Logs encrypts on AVA's behalf,
so the key policy must grant the LOGS SERVICE PRINCIPAL -- `logs.<region>.amazonaws.com` --
and it must be scoped by `kms:EncryptionContext:aws:logs:arn` so the key cannot be used to
decrypt arbitrary other log groups in the account. Without the condition the key is
over-broad; without the grant, `associate_kms_key` fails with an error that reads like a
permissions problem on the caller rather than on the key.

Dry run by default. `--apply` acts, and every change is verified by READ-BACK.
"""
from __future__ import annotations

import datetime
import json
import sys

import boto3

GROUP = "/aws/bedrock/model-invocations"
REGIONS = ["us-east-1", "us-west-2"]
#: Matches the window us-east-1 already uses, so the two regions stop disagreeing. Any
#: value >= 90 deletes nothing today; see the module docstring.
RETENTION_DAYS = 120
KEY_ALIAS = "alias/ava-bedrock-invocation-logs"
KEY_DESCRIPTION = "AVA Govern: encrypts Bedrock invocation logs, which carry prompt bodies"


def oldest_event_age_days(logs) -> int | None:
    """-> age in days of the oldest event present, or None if nothing reports one.

    `None` is returned rather than 0 so a caller cannot read "unknown" as "brand new" and
    conclude a retention cut is safe.
    """
    streams = logs.describe_log_streams(
        logGroupName=GROUP, orderBy="LogStreamName", limit=50
    ).get("logStreams", [])
    firsts = [s["firstEventTimestamp"] for s in streams if s.get("firstEventTimestamp")]
    if not firsts:
        return None
    oldest = datetime.datetime.fromtimestamp(min(firsts) / 1000, datetime.UTC)
    return (datetime.datetime.now(datetime.UTC) - oldest).days


def key_policy(account_id: str, region: str) -> str:
    """A key policy that lets CloudWatch Logs use the key for THIS log group only.

    The `kms:EncryptionContext:aws:logs:arn` condition is what keeps the grant narrow: the
    logs service may use this key when the encryption context names this group's ARN, and
    not otherwise. The account-root statement is required so the key remains administrable
    -- a CMK with no admin path cannot be rotated, scheduled for deletion, or re-policied.
    """
    return json.dumps({
        "Version": "2012-10-17",
        "Statement": [
            {
                "Sid": "AllowAccountAdministration",
                "Effect": "Allow",
                "Principal": {"AWS": f"arn:aws:iam::{account_id}:root"},
                "Action": "kms:*",
                "Resource": "*",
            },
            {
                "Sid": "AllowCloudWatchLogsForThisGroupOnly",
                "Effect": "Allow",
                "Principal": {"Service": f"logs.{region}.amazonaws.com"},
                "Action": [
                    "kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*",
                    "kms:GenerateDataKey*", "kms:Describe*",
                ],
                "Resource": "*",
                "Condition": {
                    "ArnEquals": {
                        "kms:EncryptionContext:aws:logs:arn":
                            f"arn:aws:logs:{region}:{account_id}:log-group:{GROUP}",
                    }
                },
            },
        ],
    })


def ensure_key(kms, account_id: str, region: str, apply: bool) -> str | None:
    """-> the key ARN, reusing the aliased key if it already exists. Idempotent."""
    try:
        existing = kms.describe_key(KeyId=KEY_ALIAS)
        arn = existing["KeyMetadata"]["Arn"]
        print(f"     key          : REUSING existing {KEY_ALIAS}")
        return arn
    except kms.exceptions.NotFoundException:
        pass
    except Exception as e:  # noqa: BLE001
        print(f"     key          : describe failed ({type(e).__name__}), will not guess")
        return None

    if not apply:
        print(f"     key          : WOULD CREATE {KEY_ALIAS}")
        return None
    created = kms.create_key(
        Description=KEY_DESCRIPTION,
        KeyUsage="ENCRYPT_DECRYPT",
        Origin="AWS_KMS",
        Policy=key_policy(account_id, region),
        Tags=[{"TagKey": "ava:managed", "TagValue": "true"},
              {"TagKey": "purpose", "TagValue": "bedrock-invocation-logs"}],
    )
    arn = created["KeyMetadata"]["Arn"]
    kms.create_alias(AliasName=KEY_ALIAS, TargetKeyId=arn)
    print(f"     key          : CREATED {arn.split('/')[-1]} as {KEY_ALIAS}")
    return arn


def main() -> int:
    apply = "--apply" in sys.argv
    allow_deletion = "--allow-deletion" in sys.argv
    account_id = boto3.client("sts").get_caller_identity()["Account"]

    for region in REGIONS:
        print(f"=== {region} ({'APPLY' if apply else 'DRY RUN'}) ===")
        logs = boto3.client("logs", region_name=region)
        kms = boto3.client("kms", region_name=region)

        groups = logs.describe_log_groups(logGroupNamePrefix=GROUP).get("logGroups", [])
        g = next((x for x in groups if x["logGroupName"] == GROUP), None)
        if not g:
            print("     group        : NOT PRESENT, skipping")
            continue
        print(f"     before       : retention={g.get('retentionInDays')} "
              f"kms={'yes' if g.get('kmsKeyId') else 'NONE'} "
              f"bytes={g.get('storedBytes', 0):,}")

        # ── retention, the only destructive step ──
        age = oldest_event_age_days(logs)
        if g.get("retentionInDays") == RETENTION_DAYS:
            print(f"     retention    : already {RETENTION_DAYS}d, nothing to do")
        elif age is None:
            print("     retention    : REFUSED -- the oldest event age is UNKNOWN, so "
                  "whether this deletes data cannot be established")
        elif age > RETENTION_DAYS and not allow_deletion:
            print(f"     retention    : REFUSED -- oldest event is {age}d old and the "
                  f"window is {RETENTION_DAYS}d, so this WOULD DELETE DATA. Re-run with "
                  f"--allow-deletion if that is intended.")
        elif apply:
            logs.put_retention_policy(logGroupName=GROUP, retentionInDays=RETENTION_DAYS)
            print(f"     retention    : SET {RETENTION_DAYS}d "
                  f"(oldest event {age}d old, so nothing was deleted)")
        else:
            print(f"     retention    : WOULD SET {RETENTION_DAYS}d "
                  f"(oldest event {age}d old, deletes nothing)")

        # ── KMS, which deletes nothing ──
        if g.get("kmsKeyId"):
            print(f"     kms          : already associated, nothing to do")
        else:
            arn = ensure_key(kms, account_id, region, apply)
            if arn and apply:
                logs.associate_kms_key(logGroupName=GROUP, kmsKeyId=arn)
                print("     kms          : ASSOCIATED")
            elif not apply:
                print("     kms          : WOULD ASSOCIATE "
                      "(encrypts data from that point on; existing data is not re-encrypted)")

        if apply:
            after = next(
                (x for x in logs.describe_log_groups(
                    logGroupNamePrefix=GROUP).get("logGroups", [])
                 if x["logGroupName"] == GROUP), {})
            print(f"     AFTER (read back): retention={after.get('retentionInDays')} "
                  f"kms={'yes' if after.get('kmsKeyId') else 'NONE'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
