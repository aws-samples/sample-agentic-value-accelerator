# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Where the AWS region comes from.

Every module here that builds a boto3 client needs a region, and none of them
should carry a hardcoded one. A literal default is worse than no default: if the
environment does not set a region, a literal silently sends Bedrock traffic to
another region, where the model access you granted does not exist and the
guardrail you created is not found. That surfaces as an authorization or
not-found error a long way from its cause.

`default_region()` returns None when nothing is configured, and None is the right
answer to hand boto3 -- it then resolves the region itself from AWS_REGION,
AWS_DEFAULT_REGION, the active profile, or the instance/container credentials
chain. Inside AgentCore Runtime that resolves to the region the agent is deployed
in, which is what callers actually want.
"""

from __future__ import annotations

import os

__all__ = ["default_region"]


def default_region() -> str | None:
    """Return the ambient AWS region, or None to let boto3 resolve it.

    Returns:
        The region from AWS_REGION or AWS_DEFAULT_REGION if either is set,
        otherwise None.
    """
    return os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION")
