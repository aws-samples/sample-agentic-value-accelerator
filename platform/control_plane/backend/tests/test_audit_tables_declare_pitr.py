"""Every audit-evidence table must DECLARE point-in-time recovery in Terraform.

THE DEFECT THIS EXISTS FOR, measured 2026-10-26.

PITR was enabled live on all nine audit-evidence tables in us-east-2. Six of those nine
had no ``point_in_time_recovery`` block in ``environments/dev/main.tf``. That is the trap:
an ``aws_dynamodb_table`` with no such block is not "left alone", it is MANAGED TO THE
PROVIDER DEFAULT, and that default is DISABLED.

So a ``terraform apply`` would have silently turned PITR back off on six of the nine, and
a plan review would have read it as Terraform CORRECTING DRIFT rather than as a
regression. The tamper-evidence gap behind the AGENTSEC05 Level 2 rating would have
re-opened, quietly, with an audit trail saying it had been closed.

The other direction is just as instructive: the three tables that DID declare
``enabled = true`` were measured live as DISABLED. Live state had drifted from this file
in both directions at once, and nothing anywhere would have told you.

WHY THIS IS A TEST AND NOT A COMMENT. The declaration and the live enablement were both
done by hand. A hand-made change with no gate is a change with an expiry date nobody
wrote down - the same failure as the route-handler census pinned by
``test_route_handler_census_is_current.py``. This test is what makes the fix survive the
next author.

WHAT IT DELIBERATELY DOES NOT ASSERT. Not the LIVE state of any table: that needs an AWS
call, costs latency, and would fail in CI and on any machine without credentials. It
asserts only that intent is DECLARED, which is the half that silently rots. Live PITR is
verified separately with ``aws dynamodb describe-continuous-backups --region us-east-2``.

It also does not assert ``deletion_protection``. That was deliberately not enabled, so
``terraform destroy`` still works for dev teardown, and conflating the two is exactly the
misreading this file's docstring exists to prevent: **PITR protects a table's CONTENTS
within its window and does nothing against DeleteTable.** A dropped table takes its
continuous backups with it.

CORRECTED 2026-12-07 - the denominator said 21. Re-measured with ``boto3``
``dynamodb list_tables`` + ``describe_table`` (region passed explicitly, not the AWS CLI):
**0 of the 23** ``fsi-control-plane-*`` tables in us-east-2 have deletion protection, and
0 of the 23 in us-east-1, and 0 of 132 tables account-wide in us-east-1 - BOTH FIGURES SUPERSEDED 2026-12-08, when the nine audit tables were protected: 9 of 23 and 9 of 132. The FACT survived
re-measurement; only the count of tables it is measured over moved, because the live
population grew from 21 to 23.

ALSO RE-MEASURED 2026-12-07, because this docstring's opening claim no longer holds and it
is the claim the file is named for: ``describe_continuous_backups`` reports PITR
**DISABLED on all 23** ``fsi-control-plane-*`` tables in us-east-2, so "PITR was enabled
live on all nine audit-evidence tables in us-east-2" is no longer true of the account. In
us-east-1 - the region the DEPLOYED backend actually reads, since ``control_region()``
resolves to ``settings.AWS_REGION`` - PITR is enabled on exactly **1 of the 9**
audit-evidence tables (``fsi-control-plane-govern-operations``, switched on by hand out of
band on 2026-12-04) and DISABLED on the other eight.

That makes the drift this file guards WORSE than when it was written, not better: all nine
audit tables now DECLARE ``enabled = true`` in ``environments/dev/main.tf`` while eight of
the nine read ``DISABLED`` live. The declaration half is what this test pins, and it is
still the half that silently rots.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
DEV_ROOT = (
    BACKEND.parent / "infrastructure" / "environments" / "dev" / "main.tf"
)

sys.path.insert(0, str(BACKEND / "src"))


def _audit_table_names() -> set[str]:
    """The authoritative audit set, resolved by EXECUTING the product code.

    Not a name pattern. ``fsi-control-plane-govern-marketplace`` matches ``govern-*`` and
    is NOT an audit table, so a glob would over-reach; and a hand-kept list here would be
    a second source of truth that could disagree with the service.
    """
    from services.govern_audit_posture_service import audit_evidence_table_names

    return set(audit_evidence_table_names())


def _declared_tables() -> dict[str, bool]:
    """Map every ``aws_dynamodb_table`` in the dev root to whether it declares PITR.

    Brace-matched rather than regex-scoped, because a nested block (``attribute``,
    ``global_secondary_index``, ``ttl``) would otherwise let one table's PITR block be
    credited to the table declared after it - which would make this gate pass while the
    defect was present.
    """
    src = DEV_ROOT.read_text(encoding="utf-8", errors="replace")
    out: dict[str, bool] = {}

    for match in re.finditer(
        r'resource\s+"aws_dynamodb_table"\s+"([^"]+)"\s*\{', src
    ):
        label = match.group(1)
        i = match.end()
        depth = 1
        while i < len(src) and depth:
            if src[i] == "{":
                depth += 1
            elif src[i] == "}":
                depth -= 1
            i += 1
        body = src[match.end() : i]

        # `name = "literal"`, or `name = each.value` for the for_each'd resource.
        name_match = re.search(r"\bname\s*=\s*(.+)", body)
        raw = name_match.group(1).strip() if name_match else ""
        name = raw.strip('"') if raw.startswith('"') else raw

        pitr = re.search(
            r"point_in_time_recovery\s*\{[^}]*enabled\s*=\s*true", body, re.S
        )
        out[name or label] = bool(pitr)

    return out


def test_the_dev_root_is_readable_and_declares_tables():
    """Asserted first: a moved file would make every assertion below vacuously pass."""
    assert DEV_ROOT.exists(), f"dev root not found at {DEV_ROOT}"
    declared = _declared_tables()
    assert len(declared) >= 10, (
        f"only {len(declared)} aws_dynamodb_table resources parsed from {DEV_ROOT.name}; "
        "the brace matcher or the resource type string has stopped working, which would "
        "make this gate pass on an empty result"
    )


def test_every_audit_table_declares_pitr():
    declared = _declared_tables()
    audit = _audit_table_names()

    # The for_each'd `control_plane` resource covers names this file cannot see as
    # literals, so a table absent from the literal map is NOT automatically a failure -
    # it may be created by that resource, which declares PITR.
    for_each_declares_pitr = declared.get("each.value", False)

    missing = sorted(
        name
        for name in audit
        if name in declared and not declared[name]
    )
    unseen = sorted(name for name in audit if name not in declared)

    assert not missing, (
        "audit-evidence tables declared in Terraform WITHOUT "
        f"point_in_time_recovery {{ enabled = true }}: {missing}. "
        "An aws_dynamodb_table with no PITR block is managed to the provider default, "
        "which is DISABLED - so `terraform apply` would turn PITR off on these and it "
        "would read as drift correction, not a regression."
    )

    if unseen:
        assert for_each_declares_pitr, (
            f"audit tables {unseen} are not declared as literal resources, so they must "
            "come from the for_each'd resource - but that resource does not declare "
            "PITR either, so these tables have no declared protection from any source."
        )


def test_pitr_is_not_confused_with_deletion_protection():
    """The docstring's warning, asserted so it cannot be quietly dropped.

    If someone adds `deletion_protection_enabled = true` to these tables, that is a
    GOOD change - but it is a separate decision that was explicitly out of scope, and
    `terraform destroy` is documented as working for dev teardown. This test fails on
    that addition so the decision is made on purpose rather than inherited.
    """
    src = DEV_ROOT.read_text(encoding="utf-8", errors="replace")
    enabled = re.findall(r"deletion_protection_enabled\s*=\s*true", src)
    assert not enabled, (
        f"{len(enabled)} table(s) now set deletion_protection_enabled = true. That is "
        "not wrong, but this environment's README documents `terraform destroy` as the "
        "dev teardown path, and PITR was enabled without it on purpose. Confirm the "
        "teardown story, then update this test."
    )
