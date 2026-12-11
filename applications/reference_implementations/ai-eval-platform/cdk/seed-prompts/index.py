# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""CloudFormation custom-resource handler that seeds Langfuse prompt(s) on deploy.

Invoked by the CDK custom resource in ObservabilityStack. On Create/Update it:
  1. Reads the Langfuse API keys from Secrets Manager (provisioned by Langfuse
     headless init at container startup).
  2. Waits for Langfuse to be healthy (via its CloudFront URL).
  3. Creates the managed prompt(s) with a "production" label, unless already
     present.

Uses only the Lambda runtime's stdlib (urllib) + boto3 — no extra deps.
Idempotent: skips prompts that already exist. Delete is a no-op.
"""

import base64
import json
import os
import time
import urllib.error
import urllib.request

import boto3

HOST = os.environ["LANGFUSE_HOST"].rstrip("/")
SECRET_ARN = os.environ["LANGFUSE_SECRET_ARN"]
PROMPT_NAME = os.environ.get("PROMPT_NAME", "fsi-trade-ops-agent")
PROMPT_FILE = os.path.join(os.path.dirname(__file__), "prompts", f"{PROMPT_NAME}.txt")

sm = boto3.client("secretsmanager")


def _keys():
    secret = json.loads(sm.get_secret_value(SecretId=SECRET_ARN)["SecretString"])
    return secret["publicKey"], secret["secretKey"]


def _auth(pk, sk):
    return "Basic " + base64.b64encode(f"{pk}:{sk}".encode()).decode()


def _wait_healthy(timeout=480):
    deadline = time.time() + timeout
    url = f"{HOST}/api/public/health"
    last = None
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=10) as r:
                if r.status == 200:
                    print("Langfuse healthy")
                    return
        except Exception as e:  # noqa: BLE001 - transient 502/503 during warmup
            last = str(e)
        time.sleep(15)
    raise RuntimeError(f"Langfuse not healthy after {timeout}s (last error: {last})")


def _prompt_exists(pk, sk):
    url = f"{HOST}/api/public/v2/prompts/{PROMPT_NAME}?label=production"
    req = urllib.request.Request(url, headers={"Authorization": _auth(pk, sk)})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status == 200
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return False
        print(f"prompt-exists check returned HTTP {e.code}; will attempt create")
        return False
    except Exception as e:  # noqa: BLE001
        print(f"prompt-exists check failed ({e}); will attempt create")
        return False


def _create_prompt(pk, sk):
    with open(PROMPT_FILE, "r", encoding="utf-8") as fh:
        content = fh.read()
    body = json.dumps({
        "name": PROMPT_NAME,
        "type": "text",
        "prompt": content,
        "labels": ["production"],
    }).encode()
    req = urllib.request.Request(
        f"{HOST}/api/public/v2/prompts", data=body, method="POST",
        headers={"Authorization": _auth(pk, sk), "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        print(f"created prompt {PROMPT_NAME} (HTTP {r.status})")
        return r.status


def handler(event, context):
    request_type = event.get("RequestType", "Create")
    print(f"Prompt seed custom resource: {request_type}")
    if request_type == "Delete":
        return {"PhysicalResourceId": "langfuse-prompt-seed", "Data": {}}

    pk, sk = _keys()
    _wait_healthy()
    if _prompt_exists(pk, sk):
        print(f"prompt {PROMPT_NAME} already present; skipping")
        return {"PhysicalResourceId": "langfuse-prompt-seed", "Data": {"result": "already-present"}}
    _create_prompt(pk, sk)
    return {"PhysicalResourceId": "langfuse-prompt-seed", "Data": {"result": f"created:{PROMPT_NAME}"}}
