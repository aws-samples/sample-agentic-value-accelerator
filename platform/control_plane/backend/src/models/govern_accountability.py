"""Intent-anchored accountability — can a declared AI owner be resolved to a real identity?

HKMA ART's Accountability pillar (Principle A.2) wants a NAMED OWNER per AI use case.
`ExceptionAgent.owner` already annotates itself as "the named owner HKMA Principle A.2
requires", and `DeclaredGovernance.business_owner` says the same upstream — but nothing
in this codebase has ever checked whether the string in that field names anybody. It is
operator-typed free text with one constraint, `max_length=120` (models/prioritization.py),
no validator, no format, no normalization, and two different empty values (`""` from
create, `None` from update).

So the field asserts accountability and measures nothing. This module turns the assertion
into a number by joining it against the one authoritative directory of humans AWS exposes,
IAM Identity Center, and publishing the join as a THREE-STATE measurement.

── WHY THREE STATES AND NOT TWO ─────────────────────────────────────────────────────────

A boolean "is this owner valid?" cannot express the difference between the two findings
that actually matter here, and collapsing them is how an ownership panel ends up claiming
coverage it does not have:

  resolvable      the declared owner string matches a directory identity exactly.
                  A measured YES.
  not_resolvable  an owner IS declared and it matches nothing in the directory.
                  A measured NO, and a real finding — this is the state that says
                  "the field is filled in but it does not name anyone AWS knows".
  unmeasurable    no owner was declared at all, OR the directory could not be read.
                  Excluded from numerator AND denominator. Never a failure, never a pass.

`*_measured == resolvable + not_resolvable`, and
`*_measured + unmeasurable == fleet_total`. Both invariants are asserted in
tests/test_govern_identity_center_ownership.py.

An ownerless agent is NOT a failed resolution. It is a different finding (shadow
accountability), it is already counted by `FleetSummary.ownerless`, and counting it here
as a `not_resolvable` would double-charge it and inflate the denominator.

── WHAT THE JOIN DELIBERATELY DOES NOT DO ───────────────────────────────────────────────

It does not invent a mapping. Matching is EXACT on a normalized key (casefold + collapsed
whitespace) against `UserName`, `DisplayName`, `GivenName FamilyName`, every
`Emails[].Value`, and group `DisplayName`. There is no fuzzy match, no token overlap, no
title-to-person heuristic and no "Head of X → the person whose job title is X" lookup,
because no such link exists in any AWS API. On the reference estate every declared owner
is a ROLE TITLE ("Head of Security Operations") or a TEAM NAME ("AI Platform
Engineering"), and a role title will never equal a person's name or email. The honest
result is therefore that 0 are resolvable, 30 are not, and 8 are unmeasurable — the join
does not exist, and reporting that is the whole point. A heuristic that manufactured
matches would convert a governance gap into a green number.

── PERSONAL DATA ────────────────────────────────────────────────────────────────────────

Identity Center returns real human names and real email addresses. NOTHING derived from a
directory record leaves this module as a value. The match keys are built in memory, used
for equality, and discarded; every field published below is a COUNT or a resolution STATE.
No `UserName`, `DisplayName`, `Name`, `Emails[].Value`, `UserId`, `GroupId`,
`IdentityStoreId` or instance ARN appears on the wire, in a log line, or in a test
fixture. The declared owner strings are not published either: they are AVA-side operator
text, but they are joined against personal data here and a response pairing an owner
string with a resolution state is a weaker thing to leak than a count.
"""

from __future__ import annotations

from typing import Dict, List, Optional

from pydantic import BaseModel, Field


class DirectoryLimb(BaseModel):
    """Was an IAM Identity Center directory found and read at all?

    This limb settles FIRST and independently, because everything downstream depends on
    it and because a directory that could not be read must make ownership UNMEASURABLE
    rather than 0-resolvable. "Nobody could look" and "we looked and nobody matched" are
    opposite findings; the second is an indictment of the data and the first is an
    indictment of the read.

    ── REGION BINDING, WHICH FAILS SILENTLY ────────────────────────────────────────────

    `sso-admin` and `identitystore` are region-bound to the region Identity Center is
    enabled in, and that region is NOT necessarily the governed region (tier 2) or the
    control-plane region (tier 1) — see core/region_config.py for why getting a tier
    backwards returns the wrong region's smaller inventory instead of raising.

    Identity Center is worse than the cases that module documents, because the wrong
    region does not even return a smaller inventory: measured live on 2026-10-23,
    `sso-admin:ListInstances` answered **200 with `{"Instances": []}`** in both us-east-2
    and us-west-2, and returned the one real instance only in us-east-1. An empty list is
    indistinguishable from "this account has no Identity Center" unless you know which
    region to have asked. So the region is DISCOVERED by probing a candidate set rather
    than configured, `instance_region` publishes which region actually answered, and
    `regions_probed` publishes the whole set so a reader can tell an unconfigured account
    from an unprobed region.
    """

    measured: bool = Field(
        ...,
        description=(
            "True when at least one probed region answered ListInstances without error. "
            "A region answering with an empty instance list IS a measurement — it is how "
            "an account with no Identity Center legitimately reads."
        ),
    )
    instance_present: bool = Field(
        False,
        description=(
            "True when a probed region returned at least one ACTIVE Identity Center "
            "instance. False with measured=True is a legitimate measured result: the "
            "account genuinely has no directory."
        ),
    )
    instance_region: Optional[str] = Field(
        None,
        description=(
            "The region that actually returned the instance. None when no region did. "
            "Published because every count in this response is scoped to it and because "
            "a reader cannot otherwise tell which region's directory was read."
        ),
    )
    regions_probed: List[str] = Field(
        default_factory=list,
        description=(
            "Candidate regions probed, in order: the governed-region set (tier 2), then "
            "the control-plane region (tier 1), then us-east-1 as a documented last "
            "resort. Deduped. Probing stops at the first region returning an instance."
        ),
    )
    regions_unreadable: int = Field(
        0,
        description=(
            "Probed regions whose ListInstances call errored (denied, throttled, timed "
            "out). COUNTED rather than collapsed into 'no directory', because a denial on "
            "every candidate region is a permissions finding, not an empty account."
        ),
    )
    instances_total: Optional[int] = Field(
        None, description="Instances in `instance_region`. None when no region was readable."
    )
    users_total: Optional[int] = Field(
        None,
        description=(
            "Directory users counted via identitystore:ListUsers. None when the call was "
            "not made or was denied, never 0 — a denied directory is not an empty one."
        ),
    )
    groups_total: Optional[int] = Field(
        None, description="Directory groups via identitystore:ListGroups. None when unread."
    )
    permission_sets_total: Optional[int] = Field(
        None, description="Permission sets via sso-admin:ListPermissionSets. None when unread."
    )
    account_assignments_total: Optional[int] = Field(
        None,
        description=(
            "Account assignments summed over the permission-set fan-out — the count of "
            "principal→account→permission-set links. None when unread. This is the only "
            "thing in Identity Center that binds a principal to an AWS account, so it is "
            "the ceiling on how much account-level accountability the directory can "
            "possibly express."
        ),
    )
    assignment_failures: int = Field(
        0,
        description=(
            "Permission sets whose assignment walk failed. Counted, not collapsed into "
            "zero assignments — see _load_scp_policies in govern_governance_service.py "
            "for the same rule on the same shape of N+1 walk."
        ),
    )
    truncated: bool = Field(
        False,
        description=(
            "True when a count cap or the wall-clock deadline stopped a walk early, which "
            "makes every count above a FLOOR rather than a total. Disclosed in `note`."
        ),
    )
    match_keys_available: Optional[int] = Field(
        None,
        description=(
            "Distinct normalized directory keys available to join against (usernames, "
            "display names, given+family names, email addresses, group display names). "
            "The size of the haystack, published so a reader can see that 0 resolvable "
            "was measured against a non-empty directory rather than against nothing. "
            "A COUNT only — no key value is ever published."
        ),
    )
    note: Optional[str] = None


class OwnershipLimb(BaseModel):
    """The three-state join of declared fleet owners against the directory.

    Two parallel partitions, because HKMA Annex C(a) is explicit that the two owner fields
    answer different questions and must not be merged: the BUSINESS function behind the
    intent is normally accountable, while technology functions "may not always be the
    accountable owners". `owner_*` is the A.2 named owner; `technical_owner_*` is reported
    beside it, never instead of it.

    Each trio partitions the fleet exactly once:
        owner_measured == owner_resolvable + owner_not_resolvable
        owner_measured + owner_unmeasurable == fleet_total
    and identically for technical_owner_*.
    """

    measured: bool = Field(
        ...,
        description=(
            "True only when BOTH inputs answered: the fleet was readable AND the "
            "directory produced match keys. Either one missing leaves every agent "
            "unmeasurable, because a join needs two sides."
        ),
    )
    fleet_total: Optional[int] = Field(
        None, description="Agents in the fleet — the denominator. None when the fleet was unread."
    )

    # ---- business owner (HKMA Principle A.2) --------------------------------------
    owner_declared: Optional[int] = Field(
        None,
        description=(
            "Agents carrying a non-empty business owner string. Both `None` and `\"\"` "
            "count as absent, because the create and update models default differently "
            "and both empties exist in the stored data."
        ),
    )
    owner_resolvable: Optional[int] = Field(
        None, description="Measured YES: the declared owner matches a directory identity exactly."
    )
    owner_not_resolvable: Optional[int] = Field(
        None,
        description=(
            "Measured NO, and the headline finding: an owner IS declared and matches "
            "nothing in the directory. This is a filled-in field that names nobody."
        ),
    )
    owner_unmeasurable: Optional[int] = Field(
        None,
        description=(
            "No owner declared, or the directory could not be read. Excluded from both "
            "numerator and denominator. Not a failure and not a pass."
        ),
    )
    owner_measured: Optional[int] = Field(
        None,
        description=(
            "owner_resolvable + owner_not_resolvable — the honest denominator for any "
            "'N of the fleet have a resolvable owner' sentence. `fleet_total` is NOT, "
            "because it includes agents nothing could be measured about."
        ),
    )

    # ---- technical owner (reported beside, never instead) -------------------------
    technical_owner_declared: Optional[int] = None
    technical_owner_resolvable: Optional[int] = None
    technical_owner_not_resolvable: Optional[int] = None
    technical_owner_unmeasurable: Optional[int] = None
    technical_owner_measured: Optional[int] = None

    # ---- how the resolvable ones resolved ----------------------------------------
    resolved_to_user: Optional[int] = Field(
        None,
        description=(
            "Of the resolvable owners (both fields), how many matched an individual "
            "directory USER — the only arm that satisfies A.2's 'named owner', since a "
            "person can be held accountable."
        ),
    )
    resolved_to_group: Optional[int] = Field(
        None,
        description=(
            "How many matched a GROUP display name instead. Counted separately and NOT "
            "treated as equivalent: a group is a named entity but not a named person, so "
            "it is a weaker form of accountability than A.2 asks for. Kept inside "
            "`resolvable` because the string does resolve to something real in the "
            "directory, which is a materially different finding from resolving to nothing."
        ),
    )
    distinct_owner_values: Optional[int] = Field(
        None,
        description=(
            "Distinct non-empty owner strings across the fleet, business and technical "
            "pooled. A small number against a large fleet means owners are being declared "
            "at the granularity of a department, not a person."
        ),
    )
    note: Optional[str] = None


class InvocationAttributionLimb(BaseModel):
    """Can a single AI INVOCATION be tied back to a named human?

    A resolvable owner would establish who is accountable for a use case. It would not
    establish who actually ran a given inference, which is the separate gap prior work
    measured as 0 of 2,332 invocations over 7 days and 0 of 16,244 over 30 attributable to
    a named human. This limb asks whether CloudTrail's `userIdentity` carries an Identity
    Center principal on the Bedrock / AgentCore call path, because if it does the gap
    closes structurally and if it does not, nothing in the directory can close it.

    An Identity Center-originated call is identifiable in CloudTrail without guesswork:
    the role ARN contains `AWSReservedSSO_`, and/or `userIdentity` carries an
    `identityStoreArn` / an `onBehalfOf` block naming a directory user. Those markers are
    read off the event JSON, which is a free-form string in the `CloudTrailEvent` member
    and therefore NOT verifiable against the botocore service model — only
    `cloudtrail:LookupEvents` and its `LookupAttributes`/`Events[].CloudTrailEvent`
    members are, and those are. The marker names are checked DEFENSIVELY: an absent marker
    is reported as absent, never as a parse failure, and a present-but-unrecognized
    principal type is counted under its own type rather than silently dropped.

    This is a SAMPLE and says so. `events_sampled` is capped, so
    `events_with_directory_principal == 0` is a measured floor over that sample, not a
    proof about every invocation ever made.
    """

    measured: bool = Field(
        ..., description="True when CloudTrail answered for at least one event source."
    )
    events_sampled: Optional[int] = Field(
        None, description="Events actually inspected. None when CloudTrail was unreadable."
    )
    events_with_directory_principal: Optional[int] = Field(
        None,
        description=(
            "Sampled events whose userIdentity carries an IAM Identity Center marker "
            "(AWSReservedSSO_ role, identityStoreArn, or an onBehalfOf directory user). "
            "0 over a non-empty sample means the call path does not carry a directory "
            "principal at all."
        ),
    )
    events_with_human_principal: Optional[int] = Field(
        None,
        description=(
            "Sampled events attributable to any named human principal, directory or not — "
            "this counts long-lived IAM users too. Published separately because an IAM "
            "user IS a named principal and is NOT a directory identity, and conflating "
            "the two would overstate attribution."
        ),
    )
    principal_type_counts: Dict[str, int] = Field(
        default_factory=dict,
        description=(
            "userIdentity.type → count over the sample (IAMUser, AssumedRole, AWSService, "
            "…). Types only. No ARN, principal id, user name, access key or session name "
            "is counted, keyed or published."
        ),
    )
    sources_probed: List[str] = Field(
        default_factory=list, description="CloudTrail event sources probed."
    )
    sources_unreadable: int = Field(
        0, description="Probed event sources whose LookupEvents call errored. Counted, not zeroed."
    )
    sample_cap: int = Field(
        0, description="Per-source event cap. Disclosed so the floor is interpretable."
    )
    truncated: bool = Field(
        False, description="True when the cap or the deadline bit, making the counts a floor."
    )
    note: Optional[str] = None


class AccountabilityAttributionResponse(BaseModel):
    """IAM Identity Center accountability measurement — HKMA ART Principle A.2.

    `live` is an honest FLOOR, not a completeness claim: True when at least one limb
    settled. On its own a floor is not enough — three independent reads reduced to one
    boolean is the defect `ConnectorCensus` (multicloud_connector_service.py) and
    `AgentCorePostureResponse.categories_measured` (models/govern_agentcore.py) were both
    fixed for — so the envelope COUNTS its sources. A consumer must render
    `limbs_measured` / `limbs_total` next to any badge it derives from `live`, and `note`
    names the limbs that went unread.

    Each limb settles INDEPENDENTLY. One unavailable read leaves its own limb unmeasured
    and never zeroes the others.
    """

    directory: DirectoryLimb
    ownership: OwnershipLimb
    invocation_attribution: InvocationAttributionLimb

    limbs_measured: int = Field(0, description="Limbs that settled (limb.measured is True)")
    limbs_total: int = Field(0, description="Limbs attempted")

    establishes: List[str] = Field(
        default_factory=list,
        description=(
            "What the measurement supports, stated as explicit sentences with the numbers "
            "in them. Empty when nothing settled."
        ),
    )
    does_not_establish: List[str] = Field(
        default_factory=list,
        description=(
            "What a reader must NOT read into it. Partly unconditional: no read here can "
            "ever establish that an owner is the RIGHT owner, that they accepted the "
            "accountability, or that they approved any individual invocation."
        ),
    )

    live: bool = Field(
        ..., description="Floor: at least one limb settled. NOT a completeness claim."
    )
    source: str
    note: Optional[str] = None
