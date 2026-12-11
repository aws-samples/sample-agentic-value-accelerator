"""Canonical Bedrock model-id normalization — ONE implementation for the backend.

Why this module exists: five govern services had grown their own copy of the same
reduction (four named `_short_model`, one `_canonical_model_id`) and four of them
had drifted, omitting the `global.` cross-region inference prefix. That omission is
not cosmetic. CloudWatch and CloudTrail report the SAME logical model under a bare
id, a regional id and a global id:

    anthropic.claude-opus-4-8
    us.anthropic.claude-opus-4-8
    global.anthropic.claude-opus-4-8

A normalizer that strips `us.` but not `global.` emits two different keys for one
model, which splits one row into two in every per-model rollup and breaks the join
to the model catalog (whose ids are the bare form). `govern_models_service` had the
complete prefix set; the other four did not, so they disagreed with it.

The reduction is deliberately conservative — it keeps the `:version` suffix:

    arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0
        -> amazon.titan-embed-text-v2:0

Splitting on the last ':' instead would leave the string "0", which is what two of
the replaced copies actually did for ARN inputs. The version is part of the catalog
id, so dropping it breaks the same join the prefix strip exists to protect.

Taking the ARN tail is also the account-id defence on these paths: a modelId is
frequently an inference-profile ARN
(`arn:aws:bedrock:<region>:<account>:inference-profile/…`), and reducing to the tail
removes the account id before the value can reach a response field or an evidence
string.

NOT in scope: `govern_cost_service._model_from_usage_type`. That maps Cost Explorer
USAGE_TYPE strings to catalog DISPLAY names ("Claude Sonnet 4.5") — a different key
space with different inputs, and it is intentionally left alone.

The frontend carries its own copy of the prefix list (frontend and backend cannot
share code); `MODEL_ID_REGION_PREFIXES` below is the backend half of that pair and
is asserted equal to the TypeScript half by
frontend/src/tests/test_model_key.test.ts and
tests/test_model_id_normalization.py. Change one, change both.
"""

from __future__ import annotations

import re
from typing import Optional

# Cross-region inference prefixes Bedrock puts in front of a model id. Order in the
# regex alternation is irrelevant (`us` is tried before `us-gov` and backtracks on the
# required '.'), but the SET is load-bearing and is parity-tested on both sides.
#
# Kept as a tuple of bare tokens, not a pre-joined pattern string, so the parity test
# can compare sets rather than regex source text.
MODEL_ID_REGION_PREFIXES: tuple[str, ...] = ("us", "eu", "apac", "us-gov", "global")

_REGION_PREFIX = re.compile(r"^(" + "|".join(MODEL_ID_REGION_PREFIXES) + r")\.")


def canonical_model_id(identifier: Optional[str], fallback: str = "") -> str:
    """Reduce a Bedrock model id / ARN to one region-agnostic canonical id.

    Strips a full model or inference-profile ARN down to its bare id, then removes a
    leading cross-region inference prefix, so every regional, global and ARN form of
    one logical model collapses to a single key instead of double-counting.

        arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-pro-v1:0
            -> amazon.nova-pro-v1:0
        global.anthropic.claude-opus-4-8  -> anthropic.claude-opus-4-8
        anthropic.claude-opus-4-8         -> anthropic.claude-opus-4-8

    The `:version` suffix is preserved on purpose (see the module docstring).

    `fallback` is what an empty/None identifier becomes. Callers that surface the
    result to a user want "unknown" — use `short_model_name` for that.
    """
    if not identifier:
        return fallback
    tail = identifier.rsplit("/", 1)[-1]
    return _REGION_PREFIX.sub("", tail)


def short_model_name(identifier: Optional[str]) -> str:
    """`canonical_model_id` for display/join paths that render a missing model.

    Identical reduction; a missing identifier reads "unknown" rather than "", which
    is what the CloudTrail/invocation-log joins in govern_developer_ai_service and
    govern_invocation_safety_service already relied on. Delegates rather than
    re-implements, so the two can never drift.
    """
    return canonical_model_id(identifier, fallback="unknown")
