"""Enable textDataDeliveryEnabled on Bedrock invocation logging, preserving all else.

READS the current config and re-PUTs it with one field flipped, rather than composing a
fresh config: `put_model_invocation_logging_configuration` REPLACES the whole object, so
hand-writing it would silently drop the CloudWatch role, the S3 destination or the other
three delivery flags. It also means no account id is typed anywhere -- the existing ARNs
are passed straight through.

Prints a before/after read-back per region. A read-back is the only proof the write took.
"""
from __future__ import annotations

import json
import sys

import boto3

REGIONS = ["us-east-1", "us-west-2"]
FLAG = "textDataDeliveryEnabled"


def show(tag: str, cfg: dict) -> None:
    flags = {k: cfg.get(k) for k in (
        "textDataDeliveryEnabled", "imageDataDeliveryEnabled",
        "embeddingDataDeliveryEnabled", "videoDataDeliveryEnabled",
    )}
    cw = (cfg.get("cloudWatchConfig") or {}).get("logGroupName")
    s3 = (cfg.get("s3Config") or {}).get("bucketName")
    print(f"  {tag:7s} flags={flags} cw={cw} s3={s3}")


def main() -> int:
    apply = "--apply" in sys.argv
    # THE REVERT. Capture is reversible in seconds; what is not reversible is the data
    # written while it was on, so the revert has to be one command and not a reconstruction.
    target = False if "--disable" in sys.argv else True
    for region in REGIONS:
        mode = "APPLY" if apply else "DRY RUN"
        print(f"=== {region} ({mode} -> {FLAG}={target}) ===")
        c = boto3.client("bedrock", region_name=region)
        try:
            before = c.get_model_invocation_logging_configuration().get("loggingConfig") or {}
        except Exception as e:  # noqa: BLE001
            print(f"  could not read config: {type(e).__name__}: {e}")
            continue
        show("before", before)

        if before.get(FLAG) is target:
            print(f"  {FLAG} already {target} -- nothing to do")
            continue

        new = json.loads(json.dumps(before))  # deep copy
        new[FLAG] = target

        if not apply:
            show("would", new)
            continue

        c.put_model_invocation_logging_configuration(loggingConfig=new)
        after = c.get_model_invocation_logging_configuration().get("loggingConfig") or {}
        show("after", after)
        ok = after.get(FLAG) is target
        print(f"  VERIFIED BY READ-BACK: {FLAG} is {after.get(FLAG)} -> {'OK' if ok else 'FAILED'}")
        # Prove nothing else was lost by the whole-object replace.
        for key in ("cloudWatchConfig", "s3Config", "imageDataDeliveryEnabled",
                    "embeddingDataDeliveryEnabled", "videoDataDeliveryEnabled"):
            if before.get(key) != after.get(key):
                print(f"  !! COLLATERAL CHANGE in {key}: {before.get(key)} -> {after.get(key)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
