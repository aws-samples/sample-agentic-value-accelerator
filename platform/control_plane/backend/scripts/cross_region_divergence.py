"""THE CROSS-REGION DIVERGENCE PROBE. READ-ONLY BY CONSTRUCTION. Answers one question:

    is the control-plane DynamoDB estate DUPLICATED or DIVERGED across regions,
    and is it consistent with the region the deployed app actually reads?

    python -I backend/scripts/cross_region_divergence.py --profile ava-demo
    python -I backend/scripts/cross_region_divergence.py --regions us-east-1 us-east-2
    python -I backend/scripts/cross_region_divergence.py --exact-counts      # Scan, costs RCU
    python -I backend/scripts/cross_region_divergence.py --json              # for a pipeline

PASS `--profile`, OR READ THE ACCOUNT LINE. Measured 2026-12-08: with no `--profile` this
host's default credential chain reaches an account whose estate is genuinely CLEAN (1
matching table in us-east-1, 23 in us-east-2, zero overlap) and the probe correctly exits
0 - while `--profile ava-demo` on the identical regions and prefix exits 1 with three
diverged tables. Both readings are honest and only one of them is about the estate anyone
cares about, which is why the account is printed above the verdict and `--expect-account`
exists. See limit 5.

WHY THIS EXISTS, AND WHY IT IS DANGEROUS RATHER THAN UNTIDY
-----------------------------------------------------------
Measured 2026-12-07 (second-hand to this file and NOT re-verified by it): all 23
`fsi-control-plane-*` tables existed in BOTH us-east-1 and us-east-2, and the copies had
already drifted apart - `fsi-control-plane-govern-operations` 51 items against 31,
`business-cases` 14 against 8, `prioritization` 11 against 10. Nothing reconciles them.
Until this file, nothing detected them either.

A wrong-region read in that estate does NOT come back empty, which is the whole hazard.
It comes back with plausible, self-consistent, WRONG numbers. A previous session wrote
rows to us-east-2, confirmed them with a Scan, and the deployed app went on serving the
us-east-1 copy - whose item ids were IDENTICAL, so no reader could tell. An empty result
prompts a question; a wrong result answers it. The deployed control plane reads
**us-east-1** (its task definition sets `AWS_REGION=us-east-1`), so us-east-1 is the
DECLARED authority here and every other copy is a shadow.

DESIGN RULES, each one paying for a specific way this probe could lie
--------------------------------------------------------------------
- **ZERO WRITES. No put, update, delete, tag, enable, or TTL call of any kind.** Not a
  promise in a comment: `_check_operation_allowed` is an allowlist of exactly three
  operations, and `_install_read_only_guard` registers it on the botocore `before-call`
  event, so ANY other DynamoDB operation raises `ReadOnlyViolation` before a byte leaves
  the process - including one issued from inside a paginator, where a hand-written
  chokepoint would not have seen it. The predicate is pure and unit-tested, so the
  read-only claim is gated rather than asserted.

- **ENUMERATE, NEVER ASSUME.** The table list is paginated out of `list_tables` with a
  boto3 paginator. It is NOT derived from settings, from Terraform, or from a hardcoded
  list of 23 names, because the finding this probe exists to make detectable is precisely
  "there are tables where you did not think there were tables". A probe that iterates the
  names it already knows cannot discover an unexpected copy.

- **boto3, NEVER THE AWS CLI.** Two independent reasons, both recorded in this repo. The
  CLI's `--query` runs client-side AFTER a single page, so `aws dynamodb list-tables
  --query 'TableNames'` SHORT-CIRCUITS the auto-pagination that the same command performs
  without it - it silently returns the first 100 names and looks complete. And CLI output
  has mangled non-ASCII here before. Every read in this file is a boto3 paginator.

- **REGIONS ARE EXPLICIT PARAMETERS, NEVER INHERITED.** This host exports
  `AWS_REGION=us-west-2`, which is wrong for everything in this estate, and a
  wrong-region DynamoDB read does not reliably error - it returns a confident empty list.
  So every client is built with an explicit `region_name=`, the resolved
  `client.meta.region_name` is asserted to equal the region asked for, and the ambient
  `AWS_REGION` / `AWS_DEFAULT_REGION` are reported as IGNORED at the top of every run.

- **A FAILED READ IS NOT A CLEAN RESULT.** A region that could not be enumerated at all
  (expired credential, no network, AccessDenied) contributes `None`, which is never
  compared and never collapsed into "no tables here". It makes the verdict
  INCONCLUSIVE. Run this today, with the credentials expired, and it must exit 2 - not
  exit 0 with "no duplication found". Same reason the census drift watch grew a BLIND
  tick: a monitor whose blind state is indistinguishable from its healthy state is worse
  than no monitor, because somebody is relying on it.

- **ZERO TABLES MATCHED IS ALSO NOT A CLEAN RESULT.** A typo'd `--prefix` enumerates both
  regions perfectly and finds nothing in common, which renders as a clean estate. That is
  reported as INCONCLUSIVE too, naming the prefix.

EXIT CODES, AND WHY A POSITIVE FINDING OUTRANKS AN INCOMPLETE ONE
-----------------------------------------------------------------
    0  CLEAN         every region enumerated, tables found, and no name in more than one
    1  DIVERGED      a name in >1 region with DIFFERENT counts   <- the measured case
    2  INCONCLUSIVE  a region was unreadable, or nothing matched the prefix
    3  DUPLICATED    a name in >1 region, no count DIFFERENCE observed (still a hazard)

Precedence is DIVERGED > DUPLICATED > INCONCLUSIVE > CLEAN. INCONCLUSIVE deliberately
does NOT outrank the two positive findings: with three regions where two are readable and
disagree, the divergence is CONFIRMED and must be reported as such, with the unreadable
region listed so the reader knows the finding is a FLOOR and not a ceiling. INCONCLUSIVE
only ever beats CLEAN, which is the one verdict it must never be mistaken for.

DUPLICATED is non-zero on purpose. Equal `ItemCount` is not evidence of equal contents
(see limit 3 in `DECLARED_LIMITS`), and two copies of a read-WRITE table have no defined
winner no matter what their counts say.

WHAT THIS PROBE CANNOT KNOW
---------------------------
Five things, listed in `DECLARED_LIMITS` and PRINTED ON EVERY RUN rather than buried here,
because a limit a reader never sees is not a disclosed limit. Limit 5 - the account scope -
was found by RUNNING this probe, not by designing it, and it is the one that can still hand
back a confident wrong answer.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import asdict, dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

# ---------------------------------------------------------------------------
# Defaults. In code, so they are explicit and greppable - NOT read from the
# environment. See the region rule in the module docstring.
# ---------------------------------------------------------------------------

#: The two regions the 2026-12-07 measurement found the estate duplicated across.
DEFAULT_REGIONS: Tuple[str, ...] = ("us-east-1", "us-east-2")

#: The control-plane table family. A prefix, not a list of names: the point is to find
#: tables nobody expected, and a name list cannot.
DEFAULT_PREFIX = "fsi-control-plane-"

#: The region the DEPLOYED control plane reads, from its task definition's AWS_REGION.
#: This is a DECLARATION, not a discovery - see limit 4. Nothing in an AWS API response
#: says which copy of a table is the real one.
DEFAULT_AUTHORITATIVE_REGION = "us-east-1"

#: Every operation this module is permitted to issue, across every service. Enforced, not
#: documented. `Scan` is reachable only under `--exact-counts`; `GetCallerIdentity` answers
#: WHICH ACCOUNT was read (see `ACCOUNT_SCOPE_LIMIT`). All four are reads.
ALLOWED_OPERATIONS = frozenset(
    {"ListTables", "DescribeTable", "Scan", "GetCallerIdentity"}
)

#: Printed on every run. A limit stated only in a comment is not a disclosed limit.
DECLARED_LIMITS: Tuple[str, ...] = (
    "1. IT CANNOT TELL A DELIBERATE MULTI-REGION DEPLOYMENT FROM AN ACCIDENT. Duplicated "
    "tables are exactly what DynamoDB Global Tables look like from the outside, and also "
    "exactly what a Terraform apply against the wrong provider alias looks like. This "
    "probe reports the SHAPE; whether it was intended is a question for the IaC and the "
    "deploy history, which this probe does not read.",
    "2. ItemCount IS A STALE APPROXIMATION, NOT A COUNT. DynamoDB refreshes it roughly "
    "every six hours, so it LAGS. A small delta may be nothing but that lag - two copies "
    "measured at different points in their own refresh cycles. Re-run with --exact-counts "
    "to replace it with a paginated Scan(Select=COUNT), which is exact at read time and "
    "costs read capacity. Do not quote an ItemCount delta as a row count.",
    "3. IT COMPARES NAMES AND COUNTS, NEVER CONTENTS. Two regions holding the same number "
    "of items can hold DIFFERENT items, so equal counts are not evidence of agreement and "
    "a MATCHED table is not a reconciled one. An item-level diff is a different, far more "
    "expensive probe than this one.",
    "4. IT CANNOT DISCOVER WHICH REGION IS AUTHORITATIVE. No API response says so. "
    "Authority is a deployment fact, read here from --authoritative-region (default: the "
    "region the deployed task definition sets). All this probe can do is check the estate "
    "against that declaration - if the declaration is wrong, so is every line below it.",
    "5. THE VERDICT IS SCOPED TO WHICHEVER ACCOUNT THE CREDENTIALS REACH, and a CLEAN "
    "result from the wrong account is indistinguishable from a healthy estate. MEASURED "
    "2026-12-08 on this host: the DEFAULT credential chain reaches an account holding 1 "
    "matching table in us-east-1 and 23 in us-east-2 with ZERO overlap, and this probe "
    "correctly reports CLEAN exit 0 for it - while the same command with "
    "`--profile ava-demo` reports DIVERGED exit 1 on the identical prefix and regions. "
    "Read the account line in the header before believing the verdict.",
)

#: The 2026-12-08 finding above, kept as a named constant because it is the one way this
#: probe can still hand back a confident wrong answer, and the fix is a flag the operator
#: has to know exists. Printed with the account line.
ACCOUNT_SCOPE_LIMIT = (
    "A CLEAN verdict is only as relevant as the account it was measured in. Pin the "
    "account with --expect-account, or pass --profile, if this is being used as a gate."
)


class ReadOnlyViolation(RuntimeError):
    """Raised when any operation outside `ALLOWED_OPERATIONS` is attempted."""


def _check_operation_allowed(operation_name: str) -> None:
    """Raise `ReadOnlyViolation` unless `operation_name` is a permitted read. PURE.

    Separated from the botocore plumbing so the read-only property can be UNIT TESTED
    without boto3, credentials, or a network. "Read-only by construction" is a claim; a
    gated allowlist is a property. An allowlist (not a denylist of writes) is used because
    a denylist cannot cover an operation added to DynamoDB after this file was written -
    and the default for an unknown operation must be "refuse", not "permit".
    """
    if operation_name not in ALLOWED_OPERATIONS:
        raise ReadOnlyViolation(
            f"{operation_name} is not a permitted operation. This probe is read-only by "
            f"construction and may issue only {sorted(ALLOWED_OPERATIONS)}. Nothing in a "
            f"divergence measurement needs to change the estate it is measuring, and a "
            f"probe that can write is a probe that can create the duplication it reports."
        )


# ---------------------------------------------------------------------------
# THE PURE HALF. No boto3, no network, no clock, no environment.
#
# Everything below `compare_estates` is a decision about what the numbers MEAN, and a
# decision nobody can test is not a gate. The repo has a recorded incident where three
# probes were skipped for a year of commits while the suite reported "55 passed, 3
# skipped" and checked nothing - so this half takes plain dicts, and its test takes plain
# dicts, and there is no credential-shaped reason for it to ever skip.
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TableFinding:
    """One table NAME and what each region said about it."""

    name: str
    #: region -> count, for the regions where this name EXISTS. `None` means the name is
    #: there but the count could not be read, which is not the same as a count of 0.
    counts: Dict[str, Optional[int]]
    regions: Tuple[str, ...]

    @property
    def spread(self) -> Optional[int]:
        """max - min across the regions with a readable count, or None if under two."""
        known = [c for c in self.counts.values() if c is not None]
        return max(known) - min(known) if len(known) >= 2 else None

    def render(self) -> str:
        parts = ", ".join(
            f"{r}={'unreadable' if self.counts.get(r) is None else self.counts[r]}"
            for r in self.regions
        )
        return f"{self.name}  [{parts}]"


@dataclass(frozen=True)
class EstateComparison:
    """The full verdict. `exit_code` is the gate; `headline` is what a human reads."""

    regions: Tuple[str, ...]
    blind_regions: Tuple[str, ...]
    authoritative_region: Optional[str]
    #: region -> names found ONLY there. The healthy shape: every name in exactly one.
    only_in: Dict[str, Tuple[str, ...]]
    #: Names present in more than one region, for any reason. The hazard set.
    duplicated: Tuple[str, ...]
    #: Duplicated AND the readable counts disagree. The measured, dangerous case.
    diverged: Tuple[TableFinding, ...]
    #: Duplicated and every readable count agrees. Still a hazard - see limit 3.
    matched: Tuple[TableFinding, ...]
    #: Duplicated but a count could not be read, so divergence is UNDECIDED, not absent.
    unknown: Tuple[TableFinding, ...]
    #: Diverged tables where a NON-authoritative region holds MORE than the authority.
    #: The signature of writes that landed in the wrong region.
    shadow_surplus: Tuple[TableFinding, ...] = field(default_factory=tuple)
    verdict: str = "CLEAN"
    exit_code: int = 0
    headline: str = ""
    total_names: int = 0

    @property
    def authority_is_ahead_everywhere(self) -> Optional[bool]:
        """True if the declared authority holds >= every other copy on every diverged table.

        THE DIRECTIONAL HALF OF "WHICH REGION IS AUTHORITATIVE", and it is not the same
        question as whether divergence exists. Both answers are actionable and they point
        opposite ways:

          True  - the region the app reads is the fullest copy, so no row is hidden from
                  the deployed app and the other copies are stale subsets BY COUNT. That
                  is a reconciliation backlog, not an invisible-data incident.
          False - some other region holds rows the deployed app cannot see. That is the
                  incident, and `shadow_surplus` names the tables.

        `None` when no authority was declared or nothing diverged - there is no direction
        to report, and returning True there would read as an all-clear that was never
        measured. It is a count comparison only: limit 3 still applies, so "ahead" never
        means the fuller copy CONTAINS the smaller one.
        """
        if not self.authoritative_region or not self.diverged:
            return None
        return not self.shadow_surplus

    def to_dict(self) -> Dict[str, Any]:
        out = asdict(self)
        for key in ("diverged", "matched", "unknown", "shadow_surplus"):
            out[key] = [
                {"name": f.name, "counts": f.counts, "regions": list(f.regions)}
                for f in getattr(self, key)
            ]
        out["only_in"] = {r: list(v) for r, v in self.only_in.items()}
        # `asdict` cannot see a property, so the direction has to be added by hand or a
        # pipeline reading the JSON would silently lose it.
        out["authority_is_ahead_everywhere"] = self.authority_is_ahead_everywhere
        return out


def compare_estates(
    observations: Mapping[str, Optional[Mapping[str, Optional[int]]]],
    authoritative_region: Optional[str] = None,
) -> EstateComparison:
    """Compare per-region table name sets and counts. PURE - no boto3 anywhere in here.

    `observations` maps a region to its table mapping, and the THREE distinguishable
    values are the whole reason this signature is not just two sets:

        {"a": 5, "b": 3}   enumerated; two tables; counts read
        {}                 enumerated FINE; zero tables matched the prefix
        None               NOT ENUMERATED. Unreadable region. Never compared.

    Collapsing `None` into `{}` is the specific bug this shape prevents: an expired
    credential would then present as "that region has no tables", every name would look
    single-region, and the probe would return CLEAN while measuring one region. A count of
    `None` inside a mapping is the same rule one level down - the NAME was enumerated but
    `describe_table` failed, so divergence is UNDECIDED for it, never absent. `None != 51`
    is not a finding.

    `authoritative_region` is a DECLARATION handed in by the caller (see limit 4). When
    given, a diverged table whose non-authoritative copy holds MORE items than the
    authoritative one is flagged as `shadow_surplus` - that is what "writes landed in the
    region the app does not read" looks like from outside, and it is the single most
    actionable row in the report. It does not change the verdict: the divergence was
    already the finding, and surplus only says which way round it points.
    """
    regions = tuple(sorted(observations))
    blind = tuple(r for r in regions if observations.get(r) is None)
    readable = tuple(r for r in regions if observations.get(r) is not None)

    # region -> name -> count, for readable regions only.
    seen: Dict[str, Dict[str, Optional[int]]] = {
        r: dict(observations[r] or {}) for r in readable
    }

    all_names = sorted({n for tables in seen.values() for n in tables})

    solo: Dict[str, List[str]] = {r: [] for r in readable}
    duplicated: List[str] = []
    diverged: List[TableFinding] = []
    matched: List[TableFinding] = []
    unknown: List[TableFinding] = []
    surplus: List[TableFinding] = []

    for name in all_names:
        where = tuple(r for r in readable if name in seen[r])
        if len(where) == 1:
            solo[where[0]].append(name)
            continue

        duplicated.append(name)
        counts = {r: seen[r][name] for r in where}
        finding = TableFinding(name=name, counts=counts, regions=where)
        known = [c for c in counts.values() if c is not None]

        if len(known) < len(where):
            # At least one region could not be counted. UNDECIDED, not matched: calling it
            # matched would let an unreadable describe_table silence a real divergence.
            unknown.append(finding)
        elif len(set(known)) > 1:
            diverged.append(finding)
            if authoritative_region in counts and counts[authoritative_region] is not None:
                auth = counts[authoritative_region]
                if any(
                    c is not None and c > auth
                    for r, c in counts.items()
                    if r != authoritative_region
                ):
                    surplus.append(finding)
        else:
            matched.append(finding)

    # Every READABLE region gets a key even when it holds no name of its own, so the report
    # can say "us-east-2: 0 tables of its own" instead of omitting the region entirely - an
    # omitted region reads as an unexamined one. Blind regions are deliberately NOT keyed
    # here; they appear under `blind_regions` and nowhere else, because a zero beside a
    # region that was never enumerated is the exact confusion this probe exists to prevent.
    only_in: Dict[str, Tuple[str, ...]] = {r: tuple(solo[r]) for r in readable}

    verdict, exit_code, headline = _classify(
        n_regions=len(regions),
        blind=blind,
        total_names=len(all_names),
        diverged=diverged,
        matched=matched,
        unknown=unknown,
        prefix_hint=True,
    )

    return EstateComparison(
        regions=regions,
        blind_regions=blind,
        authoritative_region=authoritative_region,
        only_in=only_in,
        duplicated=tuple(duplicated),
        diverged=tuple(diverged),
        matched=tuple(matched),
        unknown=tuple(unknown),
        shadow_surplus=tuple(surplus),
        verdict=verdict,
        exit_code=exit_code,
        headline=headline,
        total_names=len(all_names),
    )


def mask_account(account: Optional[str]) -> str:
    """`123456789012` -> `****9012`. PURE.

    The probe must SAY which account it read - limit 5 is the whole reason - without
    emitting a full account id into a terminal, a log, or a pipeline artefact. The last
    four digits distinguish the demo account from the default chain's account, which is the
    only question a reader has here, and they are not an account id.
    """
    if not account:
        return "<unknown>"
    return f"****{account[-4:]}" if len(account) > 4 else "****"


def check_account_scope(
    accounts: Mapping[str, Optional[str]],
    expect_account: Optional[str] = None,
) -> Tuple[bool, str]:
    """(ok, message) for the account dimension. PURE.

    TWO WAYS THE ACCOUNT CAN INVALIDATE THE WHOLE COMPARISON, both found by running this
    probe rather than by reasoning about it:

    1. **The regions resolved to DIFFERENT accounts.** Then "the same table name exists in
       two regions" is not a divergence finding at all - two accounts are SUPPOSED to hold
       their own copy of a table family. Comparing them produces a finding-shaped result
       with no meaning, so this refuses rather than reporting.
    2. **The credentials reached an account nobody asked about.** Measured 2026-12-08: the
       default chain on this host reaches an account where this probe honestly reports
       CLEAN, while the demo account reports DIVERGED on the identical prefix and regions.
       A green gate from the wrong account is the exact "plausible, self-consistent, wrong"
       failure this probe exists to detect, so `--expect-account` lets a pipeline pin it.

    An UNKNOWN account (sts failed) is not treated as a mismatch - it is reported as
    unverified, because refusing to run when only the identity call is blocked would throw
    away a comparison that is otherwise sound.
    """
    distinct = {a for a in accounts.values() if a}
    if len(distinct) > 1:
        rendered = ", ".join(
            f"{r}={mask_account(a)}" for r, a in sorted(accounts.items())
        )
        return False, (
            f"*** THE REGIONS RESOLVED TO DIFFERENT ACCOUNTS ({rendered}). A table name "
            f"shared between two ACCOUNTS is not divergence - each account is supposed to "
            f"hold its own copy - so comparing them would produce a finding-shaped result "
            f"with no meaning. Refusing."
        )
    if not distinct:
        return True, (
            "account UNVERIFIED (sts:GetCallerIdentity did not answer). The table "
            "comparison below still stands, but nothing here says which account it "
            "describes. " + ACCOUNT_SCOPE_LIMIT
        )
    actual = distinct.pop()
    if expect_account and actual != expect_account:
        return False, (
            f"*** ACCOUNT MISMATCH: --expect-account asked for "
            f"{mask_account(expect_account)} and the credentials reached "
            f"{mask_account(actual)}. Refusing, because a verdict from the wrong account "
            f"is indistinguishable from a verdict about the right one."
        )
    return True, f"account {mask_account(actual)}" + (
        " (pinned by --expect-account)" if expect_account else f". {ACCOUNT_SCOPE_LIMIT}"
    )


def _classify(
    *,
    n_regions: int,
    blind: Sequence[str],
    total_names: int,
    diverged: Sequence[TableFinding],
    matched: Sequence[TableFinding],
    unknown: Sequence[TableFinding],
    prefix_hint: bool = True,
) -> Tuple[str, int, str]:
    """(verdict, exit_code, headline). PURE, and the precedence here is load-bearing.

    A POSITIVE FINDING OUTRANKS AN INCOMPLETE MEASUREMENT. Reporting INCONCLUSIVE while
    holding a confirmed count disagreement between two regions that WERE readable would
    bury the finding behind a third region's outage. So DIVERGED and DUPLICATED win, and
    the blind regions are named in the headline so the result reads as a floor.

    INCONCLUSIVE beats CLEAN, always, for both of its causes - an unreadable region and
    an empty match set. Those are the two ways this probe can return "no duplication
    found" while having looked at nothing, and CLEAN is the one verdict they must never be
    confused with.
    """
    caveat = (
        f" {len(blind)} region(s) UNREADABLE ({', '.join(blind)}), so this is a FLOOR: "
        f"there may be more."
        if blind
        else ""
    )

    if diverged:
        return (
            "DIVERGED",
            1,
            f"*** DIVERGED: {len(diverged)} table name(s) exist in more than one region "
            f"with DIFFERENT item counts. A read against the wrong region returns "
            f"plausible, self-consistent, WRONG data - not an error and not an empty "
            f"result.{caveat}",
        )
    if matched or unknown:
        n = len(matched) + len(unknown)
        return (
            "DUPLICATED",
            3,
            f"*** DUPLICATED: {len(matched) + len(unknown)} table name(s) exist in more "
            f"than one region. No count DIFFERENCE was observed for {n} of them, which is "
            f"NOT evidence the copies agree (counts are stale and contents were never "
            f"compared) and gives a read-write table no defined winner.{caveat}",
        )
    if blind:
        return (
            "INCONCLUSIVE",
            2,
            f"*** INCONCLUSIVE: {len(blind)} of {n_regions} region(s) could not be "
            f"enumerated ({', '.join(blind)}). This is NOT 'no duplication found' - that "
            f"region was not measured. Most likely an expired credential (refresh with "
            f"awssave) or no network.",
        )
    if total_names == 0:
        hint = (
            " Check --prefix: a prefix that matches nothing enumerates both regions "
            "perfectly and renders as a clean estate."
            if prefix_hint
            else ""
        )
        return (
            "INCONCLUSIVE",
            2,
            f"*** INCONCLUSIVE: every region enumerated, but ZERO tables matched. Nothing "
            f"was compared, so this is NOT a clean estate.{hint}",
        )
    return (
        "CLEAN",
        0,
        f"CLEAN: {total_names} table(s) across {n_regions} region(s), and no name appears "
        f"in more than one. Every region was enumerated.",
    )


# ---------------------------------------------------------------------------
# THE AWS HALF. Deliberately thin, and deliberately NOT unit tested - a fake
# DynamoDB would only prove I can write a fake DynamoDB. It is exercised by
# running the probe against a live account.
# ---------------------------------------------------------------------------


def _client(service: str, region: str, profile: Optional[str] = None):
    """A client for `service` PINNED to `region`, with the read-only guard installed.

    boto3 is imported HERE and not at module scope. Two reasons, both recorded in this
    repo: a module that touches AWS or the environment at import time is not importable by
    a test (it cost a bisect when `census_drift.py` did `os.environ.setdefault` at import
    and broke an unrelated test in the full suite), and the pure half above must be
    testable with nothing installed but pytest.
    """
    import boto3

    session = boto3.Session(profile_name=profile) if profile else boto3.Session()
    client = session.client(service, region_name=region)

    # NEVER ASSUME THE REGION LANDED. This host exports AWS_REGION=us-west-2 and a
    # wrong-region DynamoDB read returns a confident empty list rather than an error, so
    # the one thing that must not be taken on trust is the parameter whose silent failure
    # mode is indistinguishable from a healthy answer.
    resolved = client.meta.region_name
    if resolved != region:
        raise RuntimeError(
            f"asked for region {region!r} and got a {service} client pinned to "
            f"{resolved!r}. Refusing to read: a wrong-region DynamoDB read does not error, "
            f"it returns an empty list, so this would be reported as 'no tables in "
            f"{region}'."
        )

    _install_read_only_guard(client, service)
    return client


def _install_read_only_guard(client, service: str) -> None:
    """Refuse any non-allowlisted operation at the botocore `before-call` event.

    Registered on the EVENT rather than wrapped around each call site on purpose: a
    hand-written chokepoint cannot see an operation issued from inside a paginator or a
    waiter, and this probe uses paginators for every read. The hook fires before the HTTP
    request is built, so a violation raises instead of reaching the account.
    """

    def _guard(model=None, params=None, **_kwargs):  # noqa: ANN001 - botocore signature
        _check_operation_allowed(getattr(model, "name", "<unknown>"))

    client.meta.events.register(f"before-call.{service}", _guard)


def read_account(region: str, profile: Optional[str] = None) -> Optional[str]:
    """The account these credentials reach, or None. Read PER REGION, deliberately.

    Calling sts once would be cheaper and would assume what limit 5 exists to check: that
    both regions resolve to the same account. A profile with per-region assume-role chains
    does not guarantee that, and if the two differ then the table comparison is meaningless
    (see `check_account_scope`). The regional STS endpoint is pinned explicitly, same rule
    as everything else here.
    """
    try:
        return _client("sts", region, profile=profile).get_caller_identity()["Account"]
    except Exception as exc:  # noqa: BLE001 - an unknown account is reported, not fatal
        print(f"    ! sts:GetCallerIdentity in {region} failed: {type(exc).__name__}")
        return None


def enumerate_region(
    region: str,
    prefix: str,
    profile: Optional[str] = None,
    exact: bool = False,
) -> Tuple[Optional[Dict[str, Optional[int]]], Optional[str]]:
    """(mapping, error). `(None, "reason")` means the region could not be enumerated.

    The `None` return is the important one and it is NOT an empty dict: see
    `compare_estates`. A region that threw on `list_tables` has not been measured, and
    presenting it as "no tables here" is how an expired credential becomes a clean bill of
    health.

    PAGINATES `list_tables` with a boto3 paginator. A single `list_tables` returns at most
    100 names with a `LastEvaluatedTableName`, and the AWS CLI's `--query` runs AFTER one
    page - so the obvious one-liner silently truncates at 100 and looks complete. An estate
    of 23 would survive that; an estate of 120 would not, and the point of this probe is to
    find tables nobody counted.
    """
    try:
        client = _client("dynamodb", region, profile=profile)
        names: List[str] = []
        for page in client.get_paginator("list_tables").paginate():
            names.extend(page.get("TableNames", []))
    except Exception as exc:  # noqa: BLE001 - any failure here means UNMEASURED
        return None, f"{type(exc).__name__}: {exc}"

    matched = sorted(n for n in names if n.startswith(prefix))
    out: Dict[str, Optional[int]] = {}
    for name in matched:
        out[name] = _count(client, name, exact=exact)
    return out, None


def _count(client, table: str, exact: bool) -> Optional[int]:
    """`ItemCount` (stale, free) or an exact paginated Scan count. `None` if unreadable.

    `describe_table`'s `ItemCount` is refreshed roughly every SIX HOURS. It is a lagging
    approximation, not a count, and this probe says so in its output rather than letting a
    reader treat the number as a row count. `--exact` swaps it for `Scan(Select="COUNT")`,
    paginated over `LastEvaluatedKey` - which IS exact at read time and costs read
    capacity proportional to the table. Both are reads; neither writes.
    """
    if not exact:
        try:
            return int(client.describe_table(TableName=table)["Table"]["ItemCount"])
        except Exception as exc:  # noqa: BLE001
            print(f"    ! describe_table({table}) failed: {type(exc).__name__}")
            return None
    try:
        total = 0
        kwargs: Dict[str, Any] = {"TableName": table, "Select": "COUNT"}
        while True:
            resp = client.scan(**kwargs)
            total += int(resp.get("Count", 0))
            start = resp.get("LastEvaluatedKey")
            if not start:
                return total
            kwargs["ExclusiveStartKey"] = start
    except Exception as exc:  # noqa: BLE001
        print(f"    ! scan({table}) failed: {type(exc).__name__}")
        return None


# ---------------------------------------------------------------------------
# Report
# ---------------------------------------------------------------------------


def render_report(
    cmp_: EstateComparison,
    prefix: str,
    exact: bool,
    account_line: str = "",
) -> str:
    """The human report. Names every diverged table and BOTH counts, per requirement."""
    method = (
        "Scan(Select=COUNT), paginated - exact at read time"
        if exact
        else "describe_table ItemCount - STALE, refreshed roughly every six hours"
    )
    lines = [
        "=== cross-region divergence probe (READ-ONLY) ===",
        f"  prefix        : {prefix}",
        f"  regions       : {', '.join(cmp_.regions)}   (explicit parameters, NOT inherited)",
        f"  authoritative : {cmp_.authoritative_region or '<not declared>'}  (declared, not discovered)",
        f"  count method  : {method}",
    ]
    if account_line:
        # ABOVE the verdict, not in a footnote. A CLEAN verdict read without the account it
        # applies to is the one remaining way this probe can mislead (limit 5). Only the
        # VALUE is wrapped, so the label column stays aligned with the four lines above.
        lines.append(f"  scope         : {_wrap(account_line, 76, ' ' * 18)}")

    ambient = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION")
    if ambient:
        lines.append(
            f"  NOTE: ambient AWS_REGION/AWS_DEFAULT_REGION is {ambient!r} and was "
            f"IGNORED. Every client above is pinned explicitly."
        )
        if ambient not in cmp_.regions:
            lines.append(
                f"        {ambient!r} is not one of the compared regions, which is exactly "
                f"the inherited-region hazard this probe refuses to take on trust."
            )

    if cmp_.blind_regions:
        lines += [
            "",
            f"  UNREADABLE REGIONS (never compared, never counted as empty): "
            f"{', '.join(cmp_.blind_regions)}",
        ]

    lines += ["", f"  {cmp_.headline}", ""]

    if cmp_.diverged:
        lines.append(f"  DIVERGED ({len(cmp_.diverged)}) - same name, different counts:")
        for f in sorted(cmp_.diverged, key=lambda x: -(x.spread or 0)):
            lines.append(f"    {f.render()}   spread={f.spread}")
        lines.append("")

    if cmp_.authority_is_ahead_everywhere is True:
        lines += [
            f"  DIRECTION: {cmp_.authoritative_region} (the region the deployed app reads) "
            f"holds the FULLEST copy of every diverged table above, so no row is hidden "
            f"from the deployed app and the other copies are stale subsets BY COUNT. That "
            f"is a reconciliation backlog, not an invisible-data incident. By count only - "
            f"limit 3 means 'ahead' does not prove the fuller copy CONTAINS the smaller.",
            "",
        ]

    if cmp_.shadow_surplus:
        lines.append(
            f"  SHADOW SURPLUS ({len(cmp_.shadow_surplus)}) - a region the deployed app "
            f"does NOT read holds MORE items than {cmp_.authoritative_region}:"
        )
        for f in cmp_.shadow_surplus:
            lines.append(f"    {f.render()}")
        lines.append(
            "    This is what writes landing in the wrong region look like from outside. "
            "Those rows are invisible to the deployed app."
        )
        lines.append("")

    if cmp_.unknown:
        lines.append(
            f"  DUPLICATED, DIVERGENCE UNDECIDED ({len(cmp_.unknown)}) - a count could "
            f"not be read, so this is not 'no divergence':"
        )
        for f in cmp_.unknown:
            lines.append(f"    {f.render()}")
        lines.append("")

    if cmp_.matched:
        lines.append(
            f"  DUPLICATED, NO COUNT DIFFERENCE ({len(cmp_.matched)}) - equal counts are "
            f"NOT equal contents (limit 3):"
        )
        for f in cmp_.matched:
            lines.append(f"    {f.render()}")
        lines.append("")

    single = {r: n for r, n in cmp_.only_in.items() if n}
    if single:
        lines.append("  SINGLE-REGION (the healthy shape):")
        for r in sorted(single):
            lines.append(f"    {r}: {len(single[r])} table(s)")
        lines.append("")
    for r in sorted(cmp_.only_in):
        if not cmp_.only_in[r]:
            lines.append(f"    {r}: 0 tables of its own")

    lines += ["", "  WHAT THIS PROBE CANNOT KNOW:"]
    for limit in DECLARED_LIMITS:
        wrapped = _wrap(limit, width=86, indent="      ")
        lines.append(f"    {wrapped.lstrip()}")
    lines += ["", f"  VERDICT {cmp_.verdict}  (exit {cmp_.exit_code})"]
    return "\n".join(lines)


def _wrap(text: str, width: int, indent: str) -> str:
    """Hard-wrap without importing textwrap for one call. ASCII only, by choice."""
    out: List[str] = []
    line = ""
    for word in text.split():
        if line and len(line) + 1 + len(word) > width:
            out.append(line)
            line = word
        else:
            line = f"{line} {word}".strip()
    if line:
        out.append(line)
    return f"\n{indent}".join(out)


def main(argv: Optional[Sequence[str]] = None) -> int:
    p = argparse.ArgumentParser(
        description="Detect a duplicated or diverged control-plane DynamoDB estate. "
        "READ-ONLY: issues only ListTables, DescribeTable and (with --exact-counts) Scan.",
    )
    p.add_argument(
        "--regions",
        nargs="+",
        default=list(DEFAULT_REGIONS),
        help="Regions to compare. EXPLICIT - never read from AWS_REGION, which on this "
        "host is us-west-2 and is wrong for every table in this estate. "
        f"Default: {' '.join(DEFAULT_REGIONS)}",
    )
    p.add_argument("--prefix", default=DEFAULT_PREFIX, help=f"Default: {DEFAULT_PREFIX}")
    p.add_argument(
        "--authoritative-region",
        default=DEFAULT_AUTHORITATIVE_REGION,
        help="The region the DEPLOYED app reads, used to flag shadow surplus. A "
        "declaration, not a discovery - no API says which copy is real.",
    )
    p.add_argument(
        "--profile",
        default=None,
        help="AWS profile. Default: the default chain, which on this host reaches a "
        "DIFFERENT account from the demo estate - see limit 5.",
    )
    p.add_argument(
        "--expect-account",
        default=None,
        help="Refuse to report unless the credentials reach this account id. Use this "
        "when gating, because a CLEAN verdict from the wrong account looks exactly like a "
        "healthy estate. Supply the value on the command line; it is never defaulted here.",
    )
    p.add_argument(
        "--exact-counts",
        action="store_true",
        help="Replace the stale ItemCount with a paginated Scan(Select=COUNT). Exact at "
        "read time; costs read capacity. Use to decide whether a small delta is real.",
    )
    p.add_argument("--json", action="store_true", help="Emit the verdict as JSON too.")
    args = p.parse_args(argv)

    regions = sorted(dict.fromkeys(args.regions))
    if len(regions) < 2:
        p.error(
            f"need at least two distinct regions to compare, got {regions}. A one-region "
            f"run cannot detect duplication and would exit 0, which is the false "
            f"all-clear this probe exists to prevent."
        )

    print(f"=== enumerating {len(regions)} region(s), prefix {args.prefix!r} ===")
    observations: Dict[str, Optional[Mapping[str, Optional[int]]]] = {}
    accounts: Dict[str, Optional[str]] = {}
    for region in regions:
        accounts[region] = read_account(region, profile=args.profile)
        tables, err = enumerate_region(
            region, args.prefix, profile=args.profile, exact=args.exact_counts
        )
        if err:
            print(f"  {region:12} UNREADABLE  {err}")
        else:
            print(f"  {region:12} {len(tables or {})} table(s) matched")
        observations[region] = tables

    # THE ACCOUNT GATE RUNS BEFORE THE REPORT, and refuses rather than qualifying. A
    # cross-account or wrong-account comparison is not a weaker measurement, it is a
    # different question - so printing a verdict with a caveat attached would just be the
    # misleading green with extra words.
    scope_ok, account_line = check_account_scope(accounts, args.expect_account)
    if not scope_ok:
        print()
        print(account_line)
        return 2

    cmp_ = compare_estates(observations, authoritative_region=args.authoritative_region)
    print()
    print(render_report(cmp_, args.prefix, args.exact_counts, account_line))
    if args.json:
        print()
        payload = cmp_.to_dict()
        payload["account_scope"] = account_line
        print(json.dumps(payload, indent=2, sort_keys=True))
    return cmp_.exit_code


if __name__ == "__main__":
    sys.exit(main())
