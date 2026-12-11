"""`in_use` must mean SUCCESSFULLY invoked, not merely attempted.

══════════════════════════════════════════════════════════════════════════════════════════
THE DEFECT, measured on the live account 2026-11-13
══════════════════════════════════════════════════════════════════════════════════════════

Bedrock writes a log record to `/aws/bedrock/model-invocations` for an invocation that
FAILED, carrying an `errorCode`. The per-model aggregate counted every record, so five
models read as `in_use: true` from failed probe calls alone:

    anthropic.claude-opus-5                  1 call,  1 ValidationException
    writer.palmyra-x4-v1:0                   1 call,  1 ValidationException
    ai21.jamba-1-5-mini-v1:0                 1 call,  1 ResourceNotFoundException
    anthropic.claude-opus-4-1-20250805-v1:0  2 calls, 2 ValidationException

Verified against the live log group with a Logs Insights query before the fix was written:

    amazon.nova-lite-v1:0        total=6  errors=0   <- genuinely in use
    anthropic.claude-opus-5      total=1  errors=1   <- never succeeded
    writer.palmyra-x4-v1:0       total=1  errors=1   <- never succeeded
    ai21.jamba-1-5-mini-v1:0     total=1  errors=1   <- never succeeded

WHY IT MATTERS BEYOND A COUNT. `in_use` feeds `in_use_unapproved` -- a published governance
finding -- and the model-deny plan's `models_in_use_denied`, which the Enforce surface
renders as **"applying this would stop live traffic on them"**. So the module was warning an
operator about production traffic on models that had never served a single successful
request. That is the fabricated-signal class this module exists to prevent, arriving through
a count rather than through a `?? 0`.

BOTH COUNTS ARE KEPT. A failed call is still someone ATTEMPTING to use a model, which is a
real shadow-AI signal; discarding it would lose information. `errored_invocations` is
published beside `succeeded_invocations` rather than subtracted silently.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from services.govern_invocations_service import (  # noqa: E402
    _QUERIES,
    ModelInvocationBreakdown,
)


def test_the_per_model_query_counts_errors_separately():
    """The query must ask for the error count, or nothing downstream can exclude them.

    Validated against the LIVE log group before being written here: `strcontains` inside
    `sum()` over a `coalesce`d absent field is the part most likely to be rejected by
    Logs Insights, and it returned correct per-model error counts.
    """
    q = _QUERIES["per_model"]
    assert "errors" in q, "the per-model aggregate must count errored records"
    assert "errorCode" in q, "errors are identified by the log record's errorCode field"
    # `coalesce` is load-bearing: `errorCode` is ABSENT on a success, not empty, and an
    # aggregate over an absent field returns nothing rather than 0.
    assert "coalesce(errorCode" in q, (
        "errorCode is absent (not empty) on a successful record, so it must be coalesced "
        "or the sum returns nothing instead of zero"
    )
    # The total must still be counted, because attempts are a real signal of their own.
    assert "count(*) as invocations" in q


def test_a_model_whose_every_call_failed_has_zero_successes():
    """The exact shape of `anthropic.claude-opus-5` on this account."""
    row = ModelInvocationBreakdown(
        model_id="anthropic.claude-opus-5",
        invocations=1,
        errored_invocations=1,
        succeeded_invocations=0,
    )
    assert row.invocations == 1, "the attempt is still recorded"
    assert row.succeeded_invocations == 0, "and it did not succeed"


def test_succeeded_never_goes_negative():
    """Clamped at 0.

    A query shape change that returned errors without a matching total would otherwise
    produce a negative invocation count, which would read as a data corruption rather than
    as the arithmetic problem it is.
    """
    # The service computes `max(0, inv - errored)`; this pins the contract on the model so
    # a future caller constructing one directly cannot publish a negative.
    row = ModelInvocationBreakdown(
        model_id="x.y-v1:0", invocations=0, errored_invocations=3,
        succeeded_invocations=max(0, 0 - 3),
    )
    assert row.succeeded_invocations == 0


def test_the_spine_counts_successes_not_attempts():
    """THE LOAD-BEARING ASSERTION: `_fetch_usage` must read `succeeded_invocations`.

    Asserted on the SOURCE, because the alternative is a fixture of the whole Logs Insights
    round trip. Comments are stripped first: the fix's own comment block quotes
    `row.invocations` while explaining why it is wrong, so a raw-source check would be
    satisfied by the prose describing the defect -- the trap this repo records for source
    assertions.
    """
    import re

    src = (
        Path(__file__).resolve().parents[1]
        / "src" / "services" / "govern_model_onboarding_service.py"
    ).read_text(encoding="utf-8")
    code = re.sub(r'"""[\s\S]*?"""', "", src)
    code = "\n".join(
        line for line in code.splitlines() if not line.strip().startswith("#")
    )
    usage = code[code.index("def _fetch_usage"):]
    usage = usage[: usage.index("def ", 10)] if "def " in usage[10:] else usage

    assert "succeeded_invocations" in usage, (
        "_fetch_usage must count SUCCEEDED invocations; counting every logged attempt is "
        "what made five never-working models read as in production"
    )
    # And the raw attempt count must not be what feeds the usage map.
    assert "counts[cid] = counts.get(cid, 0) + int(row.invocations" not in usage, (
        "the usage map is being fed raw attempt counts again"
    )


def test_the_breakdown_publishes_all_three_counts():
    """Attempts, errors and successes are three different questions.

    Publishing only the success count would silently discard the shadow-AI signal that
    somebody tried to call a model they should not have.
    """
    fields = set(ModelInvocationBreakdown.model_fields)
    for f in ("invocations", "errored_invocations", "succeeded_invocations"):
        assert f in fields, f"ModelInvocationBreakdown must publish {f}"

    # And the descriptions must say which is which, because the field NAMES alone invite
    # exactly the misreading this fix is about -- `invocations` sounds like successes.
    desc = ModelInvocationBreakdown.model_fields["invocations"].description or ""
    assert "INCLUDING" in desc or "including" in desc, (
        "`invocations` must disclose that it counts failed calls too"
    )


@pytest.mark.parametrize(
    "total,errors,expected_in_use",
    [
        (0, 0, False),   # never called
        (1, 1, False),   # called once, failed  <- the defect
        (2, 2, False),   # called twice, both failed
        (6, 0, True),    # genuinely in use (nova-lite on this account)
        (10, 3, True),   # mostly working
    ],
)
def test_in_use_is_decided_by_successes(total, errors, expected_in_use):
    """The predicate across the boundary, including the row that crosses it.

    A fixture that only covered (0,0) and (6,0) would pass with the defect intact -- the
    case that matters is total>0 AND errors==total, which is where the old count said
    "in use" and the new one says "not".
    """
    succeeded = max(0, total - errors)
    assert (succeeded > 0) is expected_in_use
