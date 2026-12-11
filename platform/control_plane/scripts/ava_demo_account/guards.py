"""The guards that stand between this tool and the live account.

══════════════════════════════════════════════════════════════════════════════════════════
THE FAILURE THIS FILE EXISTS TO PREVENT
══════════════════════════════════════════════════════════════════════════════════════════

Everything else in this package reads one AWS account and writes another. The catastrophic
mistake is a mistyped or defaulted profile that makes the TARGET the live account, at which
point a tool designed to create resources and generate billable traffic is pointed at
production. That is not a hypothetical class of error here: this repo already records a test
run that wrote 251 rows into the live govern-audit table because a monkeypatch targeted an
attribute that did not exist, and an ambient `AWS_REGION=us-west-2` that silently pointed
AVA's tables at an empty region.

So the guards are: both identities are RESOLVED and PRINTED, the two accounts must DIFFER,
the operator must NAME the target account id, and nothing writes without `--apply`.

══════════════════════════════════════════════════════════════════════════════════════════
WHY A NAMED PROFILE AND NEVER A KEY PAIR
══════════════════════════════════════════════════════════════════════════════════════════

This package takes `--source-profile` / `--target-profile` and nothing else. It has no
flag for an access key, deliberately: a key pasted into a shell lands in history, in
transcripts, and in any log that echoes the command, and then has to be rotated. A profile
name is not a secret.

For the same reason NOTHING IN THIS PACKAGE MAY CALL `secretsmanager:GetSecretValue`.
Secret NAMES are part of the configuration and are copied; secret VALUES are not read at
all, and the demo account gets placeholders an operator fills in. `assert_no_secret_reads`
makes that a checkable property rather than a promise.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional

import boto3

#: Operations this package must never perform, with the reason. Checked by
#: `assert_no_secret_reads` against the source of every module here, so the rule is
#: enforced by a gate rather than by reviewer attention.
FORBIDDEN_CALLS = {
    "get_secret_value": "a secret VALUE must never enter this tool, a log, or a transcript",
    "batch_get_secret_value": "same as get_secret_value, in bulk",
    "get_parameter": "an SSM SecureString parameter may be a secret; copy names, not values",
}


class GuardFailure(RuntimeError):
    """Raised when a safety precondition fails. Never caught inside this package."""


@dataclass(frozen=True)
class AccountIdentity:
    """Who a profile actually is, resolved rather than assumed."""

    profile: str
    account_id: str
    arn: str
    region: str

    @property
    def masked_account(self) -> str:
        """The account id with its middle digits masked, for printing.

        This repo treats a bare 12-digit account id as a leak in any artefact, and this
        tool prints identities on every run. Masking keeps the output safe to paste into a
        ticket while leaving the first and last four digits, which is enough for an
        operator to recognise the account.
        """
        if len(self.account_id) != 12:
            return self.account_id
        return f"{self.account_id[:4]}****{self.account_id[-4:]}"


def resolve_identity(profile: Optional[str], region: str) -> AccountIdentity:
    """-> who this profile is, via `sts:GetCallerIdentity`.

    RAISES rather than returning a sentinel. An unresolvable identity means we do not know
    which account we are about to touch, and proceeding on that is the whole hazard.
    """
    try:
        session = boto3.Session(profile_name=profile) if profile else boto3.Session()
        ident = session.client("sts", region_name=region).get_caller_identity()
    except Exception as e:  # noqa: BLE001
        raise GuardFailure(
            f"could not resolve the identity for profile {profile!r}: "
            f"{type(e).__name__}: {e}. Configure it with `aws configure --profile "
            f"{profile or '<name>'}` (or `aws login` for SSO) and try again."
        ) from e
    return AccountIdentity(
        profile=profile or "(default)",
        account_id=ident["Account"],
        arn=ident["Arn"],
        region=region,
    )


def assert_distinct_accounts(source: AccountIdentity, target: AccountIdentity) -> None:
    """REFUSE when source and target are the same account.

    THE SINGLE MOST IMPORTANT LINE IN THIS PACKAGE. Seeding into the account being exported
    from would create duplicate resources and generate billable traffic in production,
    and because every seeder is idempotent it would look like a clean, successful run.
    """
    if source.account_id == target.account_id:
        raise GuardFailure(
            f"REFUSED: the source and target are the SAME account "
            f"({target.masked_account}). This tool writes resources and generates billable "
            f"traffic into the target. Point --target-profile at the demo account."
        )


def assert_target_confirmed(target: AccountIdentity, confirm: Optional[str]) -> None:
    """REFUSE unless the operator typed the target account id.

    A profile name is easy to get wrong -- `ava-demo` and `ava-dmo` differ by one key, and
    the second might resolve to something real. Naming the account id means a wrong profile
    cannot silently become the target: the ids will not match and the run stops.
    """
    if not confirm:
        raise GuardFailure(
            f"REFUSED: pass --confirm-target-account with the target's account id. "
            f"The resolved target is {target.masked_account} via profile "
            f"{target.profile!r}. This exists so a mistyped profile cannot become the "
            f"account this tool writes to."
        )
    if confirm.strip() != target.account_id:
        raise GuardFailure(
            f"REFUSED: --confirm-target-account does not match the resolved target. "
            f"Profile {target.profile!r} resolves to {target.masked_account}, which is not "
            f"the account you named. Check which profile you meant."
        )


def assert_writes_allowed(apply: bool, what: str) -> None:
    """Gate every mutating step on an explicit `--apply`.

    Dry run is the default because the first thing an operator wants from a tool like this
    is to see what it WOULD do against a real account, and because a dry run is the only
    way to discover a missing prerequisite without half-creating an estate.
    """
    if not apply:
        raise GuardFailure(f"{what} requires --apply (dry run is the default)")


def assert_no_secret_reads(*module_sources: str) -> None:
    """REFUSE if this package contains a call that would read a secret VALUE.

    A GATE, NOT A CONVENTION. The rule "copy secret names, never values" is exactly the
    kind that survives review and then dies at the next author, so it is checked against
    the real source.

    IT PARSES THE AST RATHER THAN GREPPING, and the first version did grep -- which
    immediately flagged THIS FILE, because the docstring explaining the rule contained the
    call-shaped text it was looking for. That is the defect this repo records as "a source
    assertion is satisfied by the comment that describes the line", arriving in its
    inverted form: a detector tripping on its own explanation. A detector that cries wolf
    on correct code gets deleted, so the only honest instrument is one that cannot see
    strings or comments at all.

    `ast.walk` finds real `Call` nodes, so prose, this docstring, and the
    `FORBIDDEN_CALLS` table that documents the rule are all structurally invisible to it.

    A source that does not PARSE raises rather than passing: we cannot verify what we
    cannot read, and silent success is the wrong default for a guard.
    """
    import ast

    offenders = []
    for src in module_sources:
        try:
            tree = ast.parse(src)
        except SyntaxError as e:
            raise GuardFailure(
                f"REFUSED: a module in this package does not parse ({e}), so it cannot be "
                f"checked for secret reads. Unverifiable is not the same as safe."
            ) from e
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            fn = node.func
            name = fn.attr if isinstance(fn, ast.Attribute) else getattr(fn, "id", None)
            if name in FORBIDDEN_CALLS:
                offenders.append(f"{name}(): {FORBIDDEN_CALLS[name]}")
    if offenders:
        raise GuardFailure(
            "REFUSED: this package must never read a secret value. Found: "
            + "; ".join(sorted(set(offenders)))
        )


def preflight(
    source_profile: Optional[str],
    target_profile: Optional[str],
    source_region: str,
    target_region: str,
    confirm_target_account: Optional[str],
    require_target: bool = True,
) -> tuple[AccountIdentity, Optional[AccountIdentity]]:
    """Resolve and validate both identities. -> (source, target|None).

    `require_target=False` is for the read-only `export` and `discover` commands, which
    touch one account. Everything that writes requires a target, a confirmation, and two
    distinct accounts.
    """
    source = resolve_identity(source_profile, source_region)
    if not require_target:
        return source, None
    target = resolve_identity(target_profile, target_region)
    assert_distinct_accounts(source, target)
    assert_target_confirmed(target, confirm_target_account)
    return source, target
