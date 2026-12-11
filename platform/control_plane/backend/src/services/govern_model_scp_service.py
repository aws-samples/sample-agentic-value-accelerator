"""The SCP arm of model enforcement: deny-by-default, allow-on-approval.

══════════════════════════════════════════════════════════════════════════════════════════
WHAT THIS IS, AND WHY IT IS A SECOND MECHANISM RATHER THAN A REPLACEMENT
══════════════════════════════════════════════════════════════════════════════════════════

`govern_model_enforcement_service` attaches an inline IAM Deny to the roles that invoke. That
control is proven to PREVENT (`scripts/prove-deny-prevents.sh`: Converse SUCCESS before the
write, `AccessDeniedException ... with an explicit deny in an identity-based policy` after,
SUCCESS again once removed). Its limits are inherent and measured, and all three are
per-principal in origin:

  * a role created tomorrow is not covered;
  * a principal holding `iam:DeleteRolePolicy` can remove its own Deny;
  * callers that are not roles cannot be reached at all.

An Organizations SCP answers all three at once: account-wide regardless of principal, covers
principals that do not exist yet, and cannot be removed from inside the account. So this is
the SCALING arm, and the IAM arm stays as the one that works without an organization.

══════════════════════════════════════════════════════════════════════════════════════════
THE SHAPE IS AN ALLOWLIST, AND THAT IS A MEASUREMENT RATHER THAN A PREFERENCE
══════════════════════════════════════════════════════════════════════════════════════════

Measured 2026-11-13 against this account's catalog:

    foundation models in the catalog        126
    average ARN entry, JSON-encoded          69 bytes
    ALL models as a DENYLIST              8,632 bytes
    AWS hard limit on an SCP              5,120 bytes   <- a denylist cannot be written

So "deny the bad ones" is not merely the weaker posture, it is UNWRITABLE here. The policy
has to be "deny everything, except what is approved" — `Effect: Deny` with `NotResource`
carrying the approved ARNs. Deny-by-default is the only shape that fits, which is a pleasant
coincidence rather than a design triumph and is recorded as such.

That gives a HARD CEILING of roughly 68 approved models (4,720 budget bytes / 69), and the
ceiling is published rather than discovered: at 69 approvals the write starts failing, and a
control that silently becomes unwritable as it succeeds is the worst failure mode available.
`size_bytes` / `entries_max` / `would_exceed` are therefore first-class response fields.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THIS CANNOT TAKE EFFECT IN THIS DEPLOYMENT, AND WHY IT IS BUILT ANYWAY
══════════════════════════════════════════════════════════════════════════════════════════

Measured 2026-11-13: `list-roots` reports SERVICE_CONTROL_POLICY **ENABLED** (the operator
enabled it), so the capability is present. But `list-accounts` returns exactly ONE account,
there are no OUs, and that account is the management account (`MasterAccountId` == caller).
**SCPs never apply to the management account, so no SCP can take effect anywhere in this
organization today.**

That is reported as a REFUSAL with its reasons, not hidden and not rounded up. The plan is
still worth computing: it is a free read, it shows exactly what would be enforced the moment
a member account exists, and the alternative — shipping nothing until the topology changes —
is how a control arrives untested on the day it is first needed.

THE ROLE CANNOT DO THIS YET EITHER, and the response says so. `infrastructure/iam/
ava-govern-role.yaml` grants `organizations:ListPolicies`, `ListTargetsForPolicy`,
`DescribeOrganization` and `ListTagsForResource`. It does NOT grant `ListRoots`,
`DescribePolicy`, or any of `CreatePolicy` / `UpdatePolicy` / `AttachPolicy`. Every read here
degrades honestly when its grant is absent, and `grants_missing` names what a deployment
would have to add — because "the template declares it" has been mistaken for "the account
has it" in this repo before.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

import boto3
from botocore.exceptions import BotoCoreError, ClientError

logger = logging.getLogger(__name__)

#: AWS's hard limit on an SCP document, in bytes. Not configurable and not negotiable.
SCP_MAX_BYTES = 5120

#: Reserved for the statement scaffolding around the ARN list (Version, Sid, Effect, Action,
#: brackets, whitespace). Measured at 400 against the document this service emits, rounded up
#: from the real ~330 so the ceiling errs toward refusing a write that would have fitted
#: rather than attempting one that would not.
SCP_SCAFFOLD_BYTES = 400

#: The policy name AVA writes. Stable, because the apply arm must be able to find and UPDATE
#: its own policy rather than creating a second one on every approval.
SCP_POLICY_NAME = "AvaModelGovernanceAllowlist"

#: The actions a model allowlist must cover. `InvokeModel` alone is not enough: Converse and
#: the streaming variants are separate IAM actions, and denying only one leaves three open.
#: This mirrors the IAM arm's action list deliberately -- two mechanisms enforcing different
#: action sets would be a gap that neither surface could show.
SCP_ACTIONS = [
    "bedrock:InvokeModel",
    "bedrock:InvokeModelWithResponseStream",
    "bedrock:Converse",
    "bedrock:ConverseStream",
]

#: Organizations permissions this service reads, and whether the deployed role grants them.
#: Checked against the template rather than assumed -- see the module docstring.
SCP_READ_GRANTS = ["organizations:DescribeOrganization", "organizations:ListAccounts",
                   "organizations:ListRoots", "organizations:ListPolicies",
                   "organizations:DescribePolicy"]
SCP_WRITE_GRANTS = ["organizations:CreatePolicy", "organizations:UpdatePolicy",
                    "organizations:AttachPolicy"]

#: The verbs above that `infrastructure/iam/ava-govern-role.yaml` does NOT grant.
#:
#: A CONSTANT because the template is not in the container -- see `grants_missing`. Kept
#: honest by `test_the_constant_matches_the_template`, which reads the real file on the host
#: and fails if this list drifts in EITHER direction. That is the only reason a hand-written
#: list is acceptable here: the independent population exists, it just cannot be read at
#: runtime, so the check moves to the one place that can read it.
#:
#: The template grants `ListPolicies`, `ListTargetsForPolicy`, `DescribeOrganization` and
#: `ListTagsForResource`, which is why those are absent from this list.
SCP_GRANTS_NOT_IN_TEMPLATE = [
    "organizations:AttachPolicy",
    "organizations:CreatePolicy",
    "organizations:DescribePolicy",
    "organizations:ListAccounts",
    "organizations:ListRoots",
    "organizations:UpdatePolicy",
]


def model_arn(model_id: str) -> str:
    """The region-wildcarded foundation-model ARN.

    REGION WILDCARD ON PURPOSE, the same decision the IAM arm documents: the governed region
    set is larger than the region the evidence was read from, and a policy pinned to one
    region leaves the same model invocable next door. The account field is empty because
    foundation models are AWS-owned, not account-owned.
    """
    return f"arn:aws:bedrock:*::foundation-model/{model_id}"


@dataclass
class ScpTopology:
    """Whether an SCP can take effect at all, measured rather than assumed."""

    policy_type_enabled: Optional[bool] = None
    account_count: Optional[int] = None
    is_management_account: Optional[bool] = None
    ou_count: Optional[int] = None
    measured: bool = False
    read_errors: List[str] = field(default_factory=list)

    @property
    def can_take_effect(self) -> Optional[bool]:
        """`None` when unmeasured. NEVER False on an unread topology.

        A failed read must not render as "SCPs cannot work here" -- that is a finding, and
        publishing it from an absent measurement is the defect this module exists to stop.
        """
        if not self.measured:
            return None
        if self.policy_type_enabled is not True:
            return False
        # A management-only org cannot be governed by an SCP at all: the type being enabled
        # changes nothing, because SCPs never apply to the management account.
        if self.is_management_account is True and (self.account_count or 0) <= 1:
            return False
        return True

    def reasons(self) -> List[str]:
        """Why it cannot take effect. Empty when it can, or when nothing was measured."""
        out: List[str] = []
        if not self.measured:
            return out
        if self.policy_type_enabled is False:
            out.append(
                "The organization root does not have the SERVICE_CONTROL_POLICY type "
                "enabled, so no SCP can be attached anywhere."
            )
        if self.is_management_account is True:
            out.append(
                "This account is the organization's MANAGEMENT account, and SCPs never "
                "apply to it. Enabling the policy type does not change that."
            )
        if (self.account_count or 0) <= 1:
            out.append(
                "The organization contains one account. With no member account there is "
                "nothing an SCP could govern, whatever the policy type says."
            )
        return out


class GovernModelScpService:
    """Reads the SCP posture and builds the allowlist policy that approval would write."""

    def __init__(self, region: str = "us-east-1") -> None:
        self.region = region
        self._org_client: Any = None

    # ───────────────────────────── AWS clients ─────────────────────────────

    def _org(self) -> Any:
        """Organizations is a GLOBAL service whose endpoint lives in us-east-1.

        Pinned rather than taking `self.region`: calling it in another region fails with an
        endpoint error that reads like a permissions problem, which is a diagnosis this repo
        has already lost time to once.
        """
        if self._org_client is None:
            self._org_client = boto3.client("organizations", region_name="us-east-1")
        return self._org_client

    # ───────────────────────────── topology ─────────────────────────────

    def read_topology(self) -> ScpTopology:
        """Measure whether an SCP could take effect. Every arm degrades independently."""
        topo = ScpTopology()
        org = self._org()

        caller_account: Optional[str] = None
        try:
            caller_account = boto3.client("sts", region_name=self.region).get_caller_identity()["Account"]
        except (BotoCoreError, ClientError, KeyError) as exc:
            topo.read_errors.append(f"sts:GetCallerIdentity failed ({type(exc).__name__})")

        try:
            desc = org.describe_organization()["Organization"]
            master = desc.get("MasterAccountId")
            if caller_account and master:
                topo.is_management_account = caller_account == master
            topo.measured = True
        except (BotoCoreError, ClientError) as exc:
            topo.read_errors.append(
                f"organizations:DescribeOrganization failed ({type(exc).__name__}), so "
                "whether this is the management account is UNKNOWN"
            )

        try:
            roots = org.list_roots()["Roots"]
            types = {t.get("Type"): t.get("Status") for r in roots for t in r.get("PolicyTypes", [])}
            topo.policy_type_enabled = types.get("SERVICE_CONTROL_POLICY") == "ENABLED"
            topo.measured = True
            # OU count is a convenience signal, not a gate: an SCP can attach to an account
            # directly, so zero OUs is not itself a blocker.
            try:
                root_id = roots[0]["Id"] if roots else None
                if root_id:
                    ous = org.list_organizational_units_for_parent(ParentId=root_id)
                    topo.ou_count = len(ous.get("OrganizationalUnits", []))
            except (BotoCoreError, ClientError):
                topo.ou_count = None
        except (BotoCoreError, ClientError) as exc:
            topo.read_errors.append(
                f"organizations:ListRoots failed ({type(exc).__name__}), so whether the SCP "
                "policy type is enabled is UNKNOWN. Note the deployed AVA role does not "
                "grant ListRoots."
            )

        try:
            paginator = org.get_paginator("list_accounts")
            count = 0
            for page in paginator.paginate():
                count += len(page.get("Accounts", []))
            topo.account_count = count
            topo.measured = True
        except (BotoCoreError, ClientError) as exc:
            topo.read_errors.append(
                f"organizations:ListAccounts failed ({type(exc).__name__}), so the account "
                "count is UNKNOWN"
            )

        return topo

    # ───────────────────────────── the policy document ─────────────────────────────

    def build_document(self, approved_model_ids: List[str]) -> Tuple[Dict[str, Any], int]:
        """The allowlist SCP, and its encoded size in bytes.

        DENY WITH `NotResource`, which is the whole mechanism: every model is denied except
        the approved ARNs, so a model nobody has approved is blocked by DEFAULT rather than
        by being enumerated. That is what makes approval the thing that grants access, and it
        is also the only shape that fits in 5,120 bytes (a denylist of this catalog is 8,632).
        """
        arns = sorted({model_arn(m) for m in approved_model_ids})
        doc: Dict[str, Any] = {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Sid": "AvaDenyUnapprovedFoundationModels",
                    "Effect": "Deny",
                    "Action": SCP_ACTIONS,
                    "NotResource": arns or [
                        # An EMPTY allowlist is a real, meaningful state: nothing is
                        # approved, so everything is denied. It must not silently become
                        # `NotResource: []`, which AWS rejects -- so a sentinel ARN that
                        # matches no model keeps the document valid while denying all.
                        model_arn("__none_approved__"),
                    ],
                }
            ],
        }
        size = len(json.dumps(doc, separators=(",", ":")).encode("utf-8"))
        return doc, size

    def budget(self, size_bytes: int, entry_count: int) -> Dict[str, Any]:
        """The size position, published so the ceiling is known before it is hit."""
        per_entry = 69  # measured over this account's 126-model catalog
        return {
            "size_bytes": size_bytes,
            "size_limit_bytes": SCP_MAX_BYTES,
            "would_exceed": size_bytes > SCP_MAX_BYTES,
            "entries": entry_count,
            "entries_max_estimate": max(0, (SCP_MAX_BYTES - SCP_SCAFFOLD_BYTES) // per_entry),
            "bytes_per_entry_measured": per_entry,
            "note": (
                f"An SCP is capped at {SCP_MAX_BYTES} bytes by AWS. This document holds "
                f"{entry_count} approved ARN(s) at {size_bytes} bytes. The ceiling is "
                "published because a control that becomes unwritable as approvals accumulate "
                "fails at exactly the moment it is working."
            ),
        }

    def grants_missing(self, template_text: Optional[str] = None) -> List[str]:
        """Which Organizations verbs this needs that the IAM template does not grant.

        ══════════════════════════════════════════════════════════════════════════════════
        A CONSTANT, NOT A RUNTIME FILE READ, AND THE REASON IS THE CONTAINER
        ══════════════════════════════════════════════════════════════════════════════════

        This took a `template_text` and scanned it. The route therefore computed a path to
        `infrastructure/iam/ava-govern-role.yaml` and read it at request time -- and that
        **cannot work in the deployed container.** Measured 2026-11-13:
        `find / -name ava-govern-role.yaml` inside the backend container returns NOTHING. The
        image ships `/app/src` and friends; the IAM template is not in it and never was.

        So the live response reported EVERY verb as missing, including
        `organizations:DescribeOrganization` and `ListPolicies`, which the template grants.

        THREE THINGS CONSPIRED, and the middle one is the lesson:
          1. the path arithmetic was wrong on the host too (`parents[3]` is `backend/`);
          2. **the unit test could not catch it, because the test resolves the template from
             `tests/` and runs on the HOST where the file exists.** Two path computations for
             one artifact, only the test's exercised -- so the test asserted correctly on a
             correctly-loaded file while the route read nothing;
          3. the fallback was PLAUSIBLE. "All grants missing" is exactly what a genuinely
             un-deployed feature looks like, so the wrong answer was the believable one. A
             silent degradation that resembles a real finding is worse than a crash.

        The fix is the separation this repo already uses elsewhere: the CONSTANT is the
        runtime answer, and a TEST reads the template -- on the host, where it exists -- and
        fails if the two disagree. `template_text` is still accepted so that test can pass
        the file in and compare, but no production path supplies it.

        Measured against the template 2026-11-13: it grants `ListPolicies`,
        `ListTargetsForPolicy`, `DescribeOrganization` and `ListTagsForResource`.
        """
        if template_text is not None:
            return sorted(
                g for g in SCP_READ_GRANTS + SCP_WRITE_GRANTS
                if g not in template_text
            )
        return list(SCP_GRANTS_NOT_IN_TEMPLATE)

    # ───────────────────────────── the apply arm ─────────────────────────────

    def apply(
        self,
        *,
        topology: "ScpTopology",
        approved_model_ids: List[str],
        approvals_measured: bool,
        exposure: Any,
        idempotency_key: Optional[str],
        reason: Optional[str],
        dry_run: bool = True,
    ) -> Dict[str, Any]:
        """Create-or-update and attach the allowlist SCP, or REFUSE.

        ══════════════════════════════════════════════════════════════════════════════════
        THE WRITE IS UNREACHABLE ON THIS ACCOUNT, AND THAT IS THE MEASURED TRUTH, NOT A TODO
        ══════════════════════════════════════════════════════════════════════════════════

        Measured 2026-11-14 by driving `GET /govern/enforcement/model-scp-plan` (HTTP 200,
        1.85s) and independently corroborated by a peer session the same day:

            can_take_effect          false
            is_management_account    true     <- SCPs never apply to the management account
            account_count            1        <- nothing to govern even if they did
            ou_count                 0
            measured                 true     <- measured, so this is a finding not a gap
            read_errors              []

        Three independent blockers. `organizations:AttachPolicy` therefore cannot fire here,
        and no amount of permission grants changes that. **So this method's write branch has
        never been executed and `write_proven` is False** -- unlike the IAM sibling, whose
        `iam:PutRolePolicy` reached nine real roles on 2026-11-13, was read back with
        `iam:GetRolePolicy` on all nine, and was reverted. Reporting the two as equivalent
        capabilities would be the "built equals proven" conflation this module has already
        corrected twice in prose.

        ══════════════════════════════════════════════════════════════════════════════════
        THE STRUCTURAL GUARANTEE: NO CLIENT IS CONSTRUCTED ON A REFUSAL PATH
        ══════════════════════════════════════════════════════════════════════════════════

        `_org()` is not called until after `refusals` is computed and found empty. That makes
        "it refused" checkable by something stronger than reading the response: a test can
        assert the boto3 client was never built, which no amount of response-shaping can
        fake. The alternative -- construct the client, then branch -- is observationally
        identical right up to the moment someone reorders two lines.

        REFUSALS ARE RETURNED IN FULL, never just the first, and here that matters more than
        it does on the IAM arm: the topology blocker fires on every call, so a
        short-circuiting version would report it and stop, and the operator would never learn
        that the same document denies nine models currently serving traffic. The day a member
        account appears, the topology refusal lifts and the exposure refusal is the only thing
        left.

        PARTIAL STATE IS REPORTED, NEVER ROLLED BACK, matching the IAM arm. An SCP apply is
        two AWS calls -- create-or-update, then attach -- so a policy can exist unattached.
        That state is reported with the policy id so an operator can finish or remove it by
        hand; issuing a compensating delete into an organization whose state is already
        uncertain is how a failed write becomes two.
        """
        from models.govern_model_enforcement import (
            SCP_APPLY_REFUSED_STATEMENT,
            scp_apply_refusals,
            scp_plan_idempotency_key,
        )

        document, size_bytes = self.build_document(approved_model_ids)
        budget = self.budget(size_bytes, len(approved_model_ids))

        # The key is recomputed from the CURRENT estate and compared against what the caller
        # submitted. Accepting the caller's key would make it decorative -- the whole point
        # is to prove they are confirming the plan they were shown.
        #
        # WITHHELD when the plan is a floor. An unmeasured topology or an unreadable approval
        # store means the document in hand was built from partial evidence, so there is
        # nothing legitimate to confirm against and `None` produces the mismatch refusal.
        plan_key = (
            scp_plan_idempotency_key(SCP_POLICY_NAME, approved_model_ids, document)
            if (topology.measured and approvals_measured)
            else None
        )

        refusals = scp_apply_refusals(
            can_take_effect=topology.can_take_effect,
            cannot_reasons=topology.reasons(),
            approvals_measured=approvals_measured,
            write_grants_missing=[
                g for g in SCP_WRITE_GRANTS if g in self.grants_missing()
            ],
            would_exceed_size=bool(budget.get("would_exceed")),
            size_bytes=size_bytes,
            size_limit_bytes=SCP_MAX_BYTES,
            plan_key=plan_key,
            submitted_key=idempotency_key,
            reason=reason,
            dry_run=dry_run,
            exposure=exposure,
        )

        if refusals:
            # NOTHING BELOW THIS POINT RUNS, and `_org()` has not been called. See the
            # docstring: that ordering is the guarantee, and it is asserted by a test that
            # watches for client construction rather than reading these fields.
            return {
                "dry_run": dry_run,
                "enforced": False,
                "policy_name": SCP_POLICY_NAME,
                "policy_id": None,
                "attached_targets": [],
                "idempotency_key": plan_key,
                "reason": reason,
                "refusals": [c for c, _ in refusals],
                "refusal_detail": [d for _, d in refusals],
                "write_proven": False,
                "statement": SCP_APPLY_REFUSED_STATEMENT,
                "live": True,
                "source": "refused before any organizations call",
                "note": None,
            }

        # ── THE WRITE. UNREACHED ON THIS ACCOUNT; see the docstring. ────────────────────
        org = self._org()
        policy_id: Optional[str] = None
        attached: List[str] = []
        failure: Optional[str] = None

        try:
            # CREATE-OR-UPDATE, not create. The policy NAME is stable (`SCP_POLICY_NAME`) so
            # that a second approval updates AVA's own policy instead of minting a second one
            # -- a drift of duplicate near-identical SCPs is both a quota problem and an
            # unanswerable "which one is in force?".
            existing = None
            paginator = org.get_paginator("list_policies")
            for page in paginator.paginate(Filter="SERVICE_CONTROL_POLICY"):
                for p in page.get("Policies", []):
                    if p.get("Name") == SCP_POLICY_NAME:
                        existing = p
                        break
                if existing:
                    break

            body = json.dumps(document, separators=(",", ":"))
            if existing:
                policy_id = existing.get("Id")
                org.update_policy(PolicyId=policy_id, Content=body)
            else:
                created = org.create_policy(
                    Name=SCP_POLICY_NAME,
                    Description=(
                        "AVA model governance: deny every foundation model except the "
                        "approved allowlist."
                    ),
                    Type="SERVICE_CONTROL_POLICY",
                    Content=body,
                )
                policy_id = (created.get("Policy") or {}).get(
                    "PolicySummary", {}
                ).get("Id")

            # ATTACH TO THE ROOT. Deliberate and narrow: the refusal set has already
            # established that this organization has member accounts and OUs, and a root
            # attachment is the only target that covers principals in accounts that do not
            # exist yet -- which is the entire reason this arm exists over the IAM one.
            roots = org.list_roots().get("Roots", [])
            for root in roots:
                rid = root.get("Id")
                if not rid:
                    continue
                org.attach_policy(PolicyId=policy_id, TargetId=rid)
                attached.append(rid)
        except Exception as exc:  # noqa: BLE001 - reported, never swallowed
            # REPORTED, NOT ROLLED BACK. If the create succeeded and the attach failed, the
            # policy exists and governs nothing; `policy_id` is returned so that state is
            # addressable by hand rather than invisible.
            failure = f"{type(exc).__name__}: {exc}"

        enforced = bool(not dry_run and policy_id and attached and not failure)
        return {
            "dry_run": dry_run,
            "enforced": enforced,
            "policy_name": SCP_POLICY_NAME,
            "policy_id": policy_id,
            "attached_targets": attached,
            "idempotency_key": plan_key,
            "reason": reason,
            "refusals": [],
            "refusal_detail": [],
            # STILL FALSE even on a successful write, because this field is about whether the
            # MECHANISM has been proven end to end, not about whether this call worked. It
            # flips when a write has been executed AND read back AND reverted, the way the
            # IAM arm was -- and that is a human judgement recorded in code, not an inference
            # from a 200.
            "write_proven": False,
            "statement": (
                "An Organizations SCP was created-or-updated and attached. It denies every "
                "foundation model except the approved allowlist, for every principal in "
                "every governed account."
                if enforced
                else "NOTHING IS ENFORCED. " + (failure or
                     "The write did not complete and no error was captured, which is itself "
                     "a defect.")
            ),
            "live": True,
            "source": "organizations:ListPolicies+CreatePolicy/UpdatePolicy+AttachPolicy",
            "note": failure,
        }
