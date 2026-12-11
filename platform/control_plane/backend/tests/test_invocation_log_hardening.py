"""The invocation-log hardening script must never delete data by accident.

WHY IT EXISTS. `textDataDeliveryEnabled` was turned on in both regions on 2026-11-18, so
`/aws/bedrock/model-invocations` holds PROMPT AND COMPLETION BODIES. us-west-2 had no
retention policy at all, meaning forever — and that is the region carrying a human
developer's interactive traffic, the most sensitive content in either group.

THE PROPERTY THIS FILE DEFENDS: `put_retention_policy` DELETES events older than the
window, so the script must measure the oldest event FIRST and refuse a window that would
destroy data unless the operator explicitly allows it. These are pure-function tests over
that decision; the AWS calls themselves are driven by the script and were verified live.

The second property is subtler and is the one that would hurt most: an UNKNOWN oldest-event
age must REFUSE, not proceed. Reading "unknown" as "nothing old here" is how a retention
cut silently deletes three months of audit evidence.
"""

from __future__ import annotations

import datetime
import importlib.util
import json
import sys
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND / "src"))

_spec = importlib.util.spec_from_file_location(
    "harden_logs", BACKEND / "scripts" / "harden_bedrock_invocation_logs.py")
harden = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(harden)


class FakeLogs:
    def __init__(self, firsts):
        self._firsts = firsts

    def describe_log_streams(self, **kw):
        return {"logStreams": [
            {"firstEventTimestamp": t} for t in self._firsts if t is not None
        ]}


def ts_days_ago(days: int) -> int:
    dt = datetime.datetime.now(datetime.UTC) - datetime.timedelta(days=days)
    return int(dt.timestamp() * 1000)


# ───────────────────── the oldest-event measurement ─────────────────────


def test_it_reports_the_age_of_the_OLDEST_event_not_the_newest():
    """The oldest event is what a retention cut destroys. Taking the newest would report a
    group full of three-month-old evidence as brand new and safe to truncate."""
    logs = FakeLogs([ts_days_ago(83), ts_days_ago(2), ts_days_ago(40)])
    assert harden.oldest_event_age_days(logs) == pytest.approx(83, abs=1)


def test_AN_UNKNOWN_AGE_IS_None_NOT_ZERO():
    """THE DANGEROUS CONFLATION. `0` would mean "nothing older than today", which makes any
    retention window look safe. `None` means "we could not establish this", and the caller
    is required to refuse on it."""
    assert harden.oldest_event_age_days(FakeLogs([])) is None
    assert harden.oldest_event_age_days(FakeLogs([None, None])) is None
    assert harden.oldest_event_age_days(FakeLogs([])) is not 0  # noqa: F632


def test_a_single_stream_still_yields_an_age():
    logs = FakeLogs([ts_days_ago(5)])
    assert harden.oldest_event_age_days(logs) == pytest.approx(5, abs=1)


# ───────────────────── the key policy ─────────────────────


def test_the_logs_grant_is_SCOPED_BY_ENCRYPTION_CONTEXT_not_open():
    """Without the condition the key could encrypt or decrypt ANY log group in the account.

    CloudWatch Logs encrypts on AVA's behalf, so the service principal must be granted —
    but granting it unconditionally turns a key meant for one group into an
    account-wide one.
    """
    pol = json.loads(harden.key_policy("123456789012", "us-east-1"))
    logs_stmts = [s for s in pol["Statement"]
                  if s.get("Principal", {}).get("Service", "").startswith("logs.")]
    assert len(logs_stmts) == 1, "exactly one logs grant"
    cond = logs_stmts[0].get("Condition") or {}
    ctx = cond.get("ArnEquals", {}).get("kms:EncryptionContext:aws:logs:arn")
    assert ctx, "the logs grant MUST be scoped by encryption context"
    assert harden.GROUP in ctx, "and scoped to THIS log group"
    assert "us-east-1" in ctx and "123456789012" in ctx


def test_the_service_principal_is_REGIONAL():
    """`logs.amazonaws.com` is not the right principal; CloudWatch Logs presents as
    `logs.<region>.amazonaws.com`, and a key in us-west-2 granting the us-east-1 principal
    fails association with an error that reads like a caller-permissions problem."""
    for region in ("us-east-1", "us-west-2"):
        pol = json.loads(harden.key_policy("123456789012", region))
        svc = [s["Principal"]["Service"] for s in pol["Statement"]
               if isinstance(s.get("Principal"), dict) and "Service" in s["Principal"]]
        assert svc == [f"logs.{region}.amazonaws.com"]


def test_the_account_retains_an_ADMIN_path_to_the_key():
    """A CMK whose policy grants only the logs service cannot be rotated, re-policied or
    scheduled for deletion — it is permanently unmanageable, and AWS does not let you fix
    that after the fact."""
    pol = json.loads(harden.key_policy("123456789012", "us-east-1"))
    roots = [s for s in pol["Statement"]
             if str(s.get("Principal", {}).get("AWS", "")).endswith(":root")]
    assert roots, "the account root must retain kms:* on the key"
    assert roots[0]["Action"] == "kms:*"


def test_the_policy_is_valid_json_with_a_version():
    pol = json.loads(harden.key_policy("123456789012", "us-west-2"))
    assert pol["Version"] == "2012-10-17"
    assert len(pol["Statement"]) == 2


# ───────────────────── the chosen window ─────────────────────


def test_the_retention_window_matches_what_us_east_1_already_used():
    """The two regions disagreeing is what made this a finding in the first place: one at
    120 days and one at never. Picking 120 ends the disagreement rather than inventing a
    third number."""
    assert harden.RETENTION_DAYS == 120


def test_the_chosen_window_would_not_have_deleted_the_measured_data():
    """Oldest events measured 2026-11-18 were 79 (us-east-1) and 83 (us-west-2) days old.
    Pinned so that lowering the constant below either is visible as a deliberate choice to
    destroy data rather than a tidy-up."""
    assert harden.RETENTION_DAYS > 83
