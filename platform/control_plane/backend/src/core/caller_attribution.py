"""Map a Bedrock CALLER to a use case, and split measured spend across callers.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THIS EXISTS: EVERY ATTRIBUTION PATH AVA HAD REQUIRES THE CUSTOMER TO CHANGE THEIR CODE
══════════════════════════════════════════════════════════════════════════════════════════

Measured on the reference account 2026-11-17, over a 30-day window:

    Cost Explorer Bedrock spend          $27,613.24  (6mo) / $2,199.36 (30d)
    Invocations in the log group             25,439
    Rows attributable by any existing path         0

Both existing paths were empty, and for the same structural reason:

  * `/govern/cost/by-use-case` reads the LiteLLM gateway spend store and returns 0 rows,
    because nothing on this estate routes through the gateway. Its note says so honestly:
    "deploy a use case through the LLM gateway to populate".
  * 16 APPLICATION inference profiles exist and are ACTIVE, and ZERO CloudWatch metric
    series are dimensioned by one, because nothing passes a profile ARN where it currently
    passes a model id.

AND THE DOCUMENTED REMEDY WAS THE WRONG LEVER FOR THIS ESTATE. `attribution_is_live` in
`core/inference_profiles.py` says "the agents must pass the profile ARN". But a Logs
Insights breakdown of all 25,439 invocations by `identity.arn` found NOT ONE AgentCore
runtime -- zero sessions named `BedrockAgentCore-`, consistent with the
`AWS/Bedrock-AgentCore` namespace carrying 42 metrics of which every one is
`Operation=GetMemory`. The spend is:

    8,971 (35%)  assumed-role/ai-trust-platform-api-lambda-role/ai-trust-production-workload
    7,802 (31%)  assumed-role/AVAGovernModelEvalRole/creds-for-bedrock-client
    4,768 (19%)  assumed-role/Amazon-Bedrock-IAM-Role-.../creds-for-bedrock-client
      600        assumed-role/ai-trust-platform-api-lambda-role/ai-trust-hallucination-eval
    ~2,300       assumed-role/AVAGovernModelEvalRole/bedrock_evaluation_* (15 sessions)
       15        user/gs1

A Lambda, AVA's own governance tooling, and evaluation jobs. Pointing agents at profile
ARNs would have attributed approximately none of it.

THE GENERALISATION, which is what makes this worth building natively: **every customer
starts here.** An unmodified estate has no gateway, no profile routing, and no cost
allocation tag that can reach an `InvokeModel` call -- because an InvokeModel call is not a
taggable resource at all. So AVA needs one attribution path that works with ZERO customer
configuration, and the invocation log is the only signal that qualifies: it exists whenever
invocation logging is on, and it covers 100% of calls.

══════════════════════════════════════════════════════════════════════════════════════════
THE TIER LADDER, AND WHY A TIER IS NEVER SILENTLY UPGRADED
══════════════════════════════════════════════════════════════════════════════════════════

    T1 EXACT      Cost Explorer grouped by application-inference-profile ARN, or by a
                  cost-allocation tag on a TAGGABLE caller (the Lambda above qualifies;
                  an InvokeModel call never does). Real dollars per use case.
    T2 METERED    The gateway spend store: a dollar figure recorded per request.
                  Real dollars, needs traffic through the gateway. Already built.
    T3 DERIVED    This module. Identity + token counts from the invocation log, times
                  that model's share of the measured Cost Explorer total.

A T3 figure is an APPORTIONMENT of a measured total, not a measurement of one caller's
bill. It is honest and it is useful, and it must never render where a reader would take it
for T1 -- so the tier rides on every row and the surface is expected to show it. That is
the difference between a governance product and a cost dashboard.

══════════════════════════════════════════════════════════════════════════════════════════
THE APPORTIONMENT IS PER MODEL, NEVER A FLEET BLENDED RATE
══════════════════════════════════════════════════════════════════════════════════════════

Token prices differ by an order of magnitude between models (Nova Micro vs Claude Opus), so
a caller's share must be computed WITHIN each model and then summed. Splitting one Bedrock
total by each caller's share of all tokens would charge a Nova-only caller at Claude prices.

`govern_cost_service.py` already records the sibling defect this avoids: a fleet blended
$/invocation was being published into every agent row as though it were a per-agent
measurement, and `cost_per_invocation` is now withheld for pro-rata rows for exactly that
reason.

ONE IMPRECISION STATED RATHER THAN HIDDEN: input and output tokens are priced differently
and this apportions on their SUM, because the per-model input/output split of the Cost
Explorer figure is not available from CE. A caller whose traffic is unusually
output-heavy is therefore under-charged relative to one that is input-heavy, within the
same model. `TOKEN_BASIS_NOTE` states this and is expected to travel with the figures.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

from core.invocation_origin import FLEET_SESSION_PREFIXES
from core.use_case_scope import is_valid_uc_id, normalize_foundry_slug, normalize_uc_id

logger = logging.getLogger(__name__)

# ─────────────────────────── tiers ───────────────────────────

#: Cost Explorer grouped by a profile ARN or a tag on a taggable caller. Real dollars.
TIER_EXACT = "exact"
#: The gateway spend store. Real dollars recorded per request.
TIER_METERED = "metered"
#: This module: measured tokens apportioning a measured Cost Explorer total.
TIER_DERIVED = "derived"

TIERS = (TIER_EXACT, TIER_METERED, TIER_DERIVED)

#: Ordered weakest-to-strongest, so a surface can refuse to DOWNGRADE a figure silently
#: and a consumer can compare two rows' confidence without hardcoding the names.
TIER_RANK: Dict[str, int] = {TIER_DERIVED: 1, TIER_METERED: 2, TIER_EXACT: 3}

TOKEN_BASIS_NOTE = (
    "Apportioned from measured token counts within each model, not metered per caller. "
    "Input and output tokens are priced differently and this splits on their sum, because "
    "Cost Explorer does not publish that split per model -- so an output-heavy caller is "
    "under-charged relative to an input-heavy one within the same model. This is an "
    "apportionment of a measured total, not a measurement of one caller's bill."
)

# ─────────────────────────── mapping verdicts ───────────────────────────
#
# Deliberately parallel to `core/use_case_scope`'s tag vocabulary: the first group is
# MEASURED (we read the signal and know the answer), the second is UNMEASURED (attribution
# is UNKNOWN, which is a different claim from absent). Conflating those two is what let a
# DENIED tag read be counted as an untagged agent elsewhere in this codebase.

#: Exactly one rule matched and yielded a valid use-case id.
MAP_MATCHED = "rule-matched"
#: Rules were evaluated and none claimed this caller. ATTRIBUTED TO NOBODY, cost still counted.
MAP_UNMAPPED = "no-rule-matched"
#: A rule matched but its use-case id is malformed, so nothing can claim the caller.
MAP_INVALID = "rule-invalid-use-case"
#: Two rules of equal specificity claim different use cases. Refused rather than guessed.
MAP_CONFLICT = "rule-conflict"
#: The rule set itself could not be read. Attribution is UNKNOWN, not absent.
MAP_UNREADABLE = "rules-unreadable"
#: A rule DID match, and the caller's principal kind is one a use case may not claim. A
#: measured outcome, not a failure: we know what the caller is and we know the answer is no.
#: Distinct from MAP_UNMAPPED on purpose -- "nobody wrote a rule" and "a rule was written
#: and refused" send an operator to different places.
MAP_NOT_CLAIMABLE = "kind-not-claimable"

MAP_MEASURED = frozenset(
    {MAP_MATCHED, MAP_UNMAPPED, MAP_INVALID, MAP_CONFLICT, MAP_NOT_CLAIMABLE}
)
MAP_UNMEASURED = frozenset({MAP_UNREADABLE})


# ══════════════════════════════════════════════════════════════════════════════════════════
# WHAT KIND OF PRINCIPAL IS THIS? -- added 2026-11-18
# ══════════════════════════════════════════════════════════════════════════════════════════
#
# WHY THIS EXISTS, and it is a finding rather than a feature request. Measured across both
# spend regions over 30 days on 2026-11-18, by token share:
#
#     39.7%  a HUMAN IAM user (`user/gs1`, 19,219 calls, 11.0M tokens)
#     33.4%  AVA's OWN governance tooling (44 eval-role callers)
#     24.2%  a Bedrock console/service role
#      2.2%  an actual Lambda workload
#      0.0%  AgentCore runtimes -- the governed fleet (13 callers, 8,196 tokens)
#
# So 97.3% of Bedrock spend on this estate was not driven by any business use case, and
# asking an operator to hand-map 677 `bedrock_evaluation_<random>` sessions to use cases
# would be a mapping feature for a population with almost nothing to map. 16 AVA
# application inference profiles exist naming real use cases
# (`compliance_gap_analysis`, `customer_care_teammate`, ...) and NOT ONE of those names
# appears in any caller identity, which is exactly why rule derivation claimed 5 of 682.
#
# THE KIND IS INFERRED. THE DOLLARS ARE MEASURED. THAT DIFFERENCE RIDES ON EVERY ROW.
# Cost comes from Cost Explorer and tokens from the invocation log; a principal's KIND comes
# from reading its ARN. Publishing an inference beside a measurement under one badge is this
# repo's cardinal defect, so each classification carries the BASIS it rests on:
#
#   BASIS_STRUCTURAL  the ARN TYPE says it. `arn:aws:iam::<acct>:user/x` is an IAM user
#                     because AWS's ARN grammar says so -- a rename cannot change that.
#   BASIS_CONVENTION  a NAME says it. `AVAGovernModelEvalRole` is AVA tooling because we
#                     named it that. Someone renaming the role breaks this, silently.
#   BASIS_NONE        nothing said it. Reported as UNKNOWN rather than guessed.
#
# AND AN UNRECOGNISED ROLE IS `UNKNOWN`, NEVER `WORKLOAD`. Defaulting the fall-through to
# "workload" would be the single most tempting line here and it would inflate the one bucket
# a customer cares about with every principal we failed to recognise. The UNKNOWN bucket
# being visible is what the editable rule store then exists to shrink.

#: A long-lived human credential. Not a workload, and usually not something to govern as one.
KIND_HUMAN = "human"
#: A Bedrock AgentCore runtime -- i.e. the fleet AVA governs.
KIND_AGENT_RUNTIME = "agent-runtime"
#: A Bedrock evaluation job. Governance overhead, not business traffic.
KIND_EVAL_JOB = "eval-job"
#: AVA's own control-plane tooling calling Bedrock on its own behalf.
KIND_PLATFORM_TOOLING = "platform-tooling"
#: An application workload. The only kind a business use case should normally claim.
KIND_WORKLOAD = "workload"
#: An AWS-service or console-created role acting on a user's behalf.
KIND_SERVICE_ROLE = "service-role"
#: We read the identity and it matched nothing we can justify. NOT a workload.
KIND_KUBERNETES = "kubernetes"
KIND_UNKNOWN = "unknown"

#: The basis a classification rests on. See the block comment above.
BASIS_STRUCTURAL = "arn-structure"
BASIS_CONVENTION = "naming-convention"
BASIS_NONE = "unclassified"
#: An operator SAID SO. Neither structural nor convention -- a person asserted it, and the
#: assertion is recorded with its author in the rule store (`set_by`). It outranks both
#: inferences on purpose: someone who knows their estate beats a regex over a role name.
#: Kept visibly distinct so a declared kind never reads as a measured one.
BASIS_DECLARED = "operator-declared"

#: TOTAL over every kind, so adding a kind does not compile until someone writes down what
#: it means and whether a use case may claim it. A plain dict lookup with a `.get` default
#: is how a new kind silently becomes "other" -- the hand-kept-list defect this repo has
#: recorded 29 instances of.
KIND_META: Dict[str, Dict[str, object]] = {
    KIND_HUMAN: {
        "label": "Human (IAM user)",
        "claimable": False,
        "why": "A long-lived human credential. Spend here is a person developing or "
               "testing, not a business use case, so a use-case rule should not claim it.",
    },
    KIND_AGENT_RUNTIME: {
        "label": "Agent runtime",
        "claimable": True,
        "why": "A Bedrock AgentCore runtime -- the governed fleet.",
    },
    KIND_EVAL_JOB: {
        "label": "Evaluation job",
        "claimable": False,
        "why": "A Bedrock evaluation job. Governance overhead attributable to the control "
               "plane, not to the use case under test.",
    },
    KIND_PLATFORM_TOOLING: {
        "label": "Platform tooling",
        "claimable": False,
        "why": "AVA's own control plane calling Bedrock on its own behalf. Real cost, and "
               "it belongs to running the governance platform rather than to a use case.",
    },
    KIND_WORKLOAD: {
        "label": "Application workload",
        "claimable": True,
        "why": "An application calling Bedrock. The kind a business use case claims.",
    },
    KIND_KUBERNETES: {
        "label": "Kubernetes workload (EKS)",
        "claimable": True,
        "why": "A pod on EKS calling Bedrock, via EKS Pod Identity or IRSA. A workload "
               "like any other -- it is a separate kind because the identity carries the "
               "cluster, namespace and service account, which is the unit a platform team "
               "owns and charges back to.",
    },
    KIND_SERVICE_ROLE: {
        "label": "AWS service / console role",
        "claimable": False,
        "why": "A console-created or AWS-service role. Usually interactive use through the "
               "Bedrock console rather than a deployed workload.",
    },
    KIND_UNKNOWN: {
        "label": "Unrecognised principal",
        # CHANGED TO FALSE 2026-11-23, operator-directed, and the trade-off is real.
        #
        # FOR: an unrecognised principal may be a PERSON. Measured on the reference account
        # the same day, the only human in the invocation log was an `assumed-role/Admin/
        # <alias>` session sitting in this bucket, and while this flag was True a use-case
        # rule could have charged that developer's interactive spend to a business use
        # case. Refusing to claim what we cannot identify is the conservative reading of
        # "never attribute real money on a guess".
        #
        # AGAINST, recorded because it will be felt: claiming an unclassified principal by
        # rule was the legitimate path for a genuine workload AVA cannot yet classify, and
        # that path is now closed. The refusal is deliberately explicit
        # (MAP_NOT_CLAIMABLE, with a reason telling the operator to reclassify rather than
        # rewrite the rule) so the cost shows up as a directive instead of as rows quietly
        # going unattributed.
        "claimable": False,
        "why": "The identity matched no signal we can justify, so it may be a person, a "
               "workload, or platform overhead. An unidentified principal is not charged "
               "to a use case -- classify it first. This is the bucket caller rules exist "
               "to shrink.",
    },
}

#: Kinds a use-case rule may legitimately claim. Derived from KIND_META so the two cannot
#: drift; a kind whose `claimable` flips changes this set with no second edit.
CLAIMABLE_KINDS = frozenset(k for k, m in KIND_META.items() if m["claimable"])

#: Of the NON-claimable kinds, the ones a rule may still claim by setting
#: `claims_overhead` -- i.e. the kinds that are real cost, correctly identified, and
#: legitimately chargeable to a cost center even though they are not a business use case.
#:
#: TOTAL OVER THE NON-CLAIMABLE KINDS ON PURPOSE. Every kind outside CLAIMABLE_KINDS must
#: appear as a key here with an explicit True/False, so adding a kind does not compile
#: until someone decides whether an operator may override it. A `.get(kind, False)` would
#: let a new kind silently default, which is the hand-kept-list defect this repo has
#: recorded 29 instances of.
_OVERRIDABLE: Dict[str, bool] = {
    # Known, real, and not a person: chargeable to whoever owns the overhead.
    KIND_EVAL_JOB: True,
    KIND_PLATFORM_TOOLING: True,
    KIND_SERVICE_ROLE: True,
    # NEVER. A person's interactive spend is not a business use case, and no override
    # should make it one -- that is the misattribution this enforcement exists to stop.
    KIND_HUMAN: False,
    # NEVER, and for a different reason: an unrecognised principal MIGHT be a person. The
    # honest move is to classify it, not to wave it through. The refusal message says so.
    KIND_UNKNOWN: False,
}
_missing = {k for k in KIND_META if k not in CLAIMABLE_KINDS} - set(_OVERRIDABLE)
if _missing:  # pragma: no cover - import-time guard, see the comment above
    raise RuntimeError(
        f"non-claimable kind(s) {sorted(_missing)} have no entry in _OVERRIDABLE: decide "
        "whether a caller rule may override them before this module can be imported"
    )
OVERRIDABLE_KINDS = frozenset(k for k, allowed in _OVERRIDABLE.items() if allowed)


def split_identity(identity: str) -> Tuple[str, str]:
    """-> (role_or_principal, session_name). Session is '' when there is none.

    `arn:aws:sts::<acct>:assumed-role/Role/session` -> ('Role', 'session').
    Both halves are needed because ONE ROLE COMMONLY SERVES SEVERAL KINDS: on the reference
    account `AVAGovernModelEvalRole` appears both as `creds-for-bedrock-client` (platform
    tooling) and as `bedrock_evaluation_<id>` (an eval job), so a role-only classifier
    cannot tell them apart and would file 44 eval jobs as tooling.
    """
    if not identity:
        return "", ""
    if "assumed-role/" in identity:
        tail = identity.split("assumed-role/", 1)[1]
        parts = tail.split("/", 1)
        return parts[0], (parts[1] if len(parts) > 1 else "")
    return identity.rsplit(":", 1)[-1] if ":" in identity else identity, ""


#: EKS Pod Identity's session name: `eks-<cluster>-<pod>-<randomUUID>`. Anchored on the
#: `eks-` prefix and a TRAILING hex run, which is the only part whose shape is fixed --
#: cluster and pod names may both contain hyphens, so the middle cannot be delimited.
#: 8+ hex chars rather than a full UUID shape, because the docs say "random UUID" without
#: committing to dashes or length, and over-specifying would make a real session miss.
_EKS_POD_IDENTITY_SESSION = re.compile(r"^eks-.+-[0-9a-fA-F]{8,}$")

#: eksctl's IRSA role marker. BOTH spellings are real and the abbreviation is not optional:
#: AWS's own documentation shows `eksctl-irptest-addon-iamsa-default-my-serviceaccount-...`
#: AND the truncated `eksctl-eksworkshop-eksctl-addon-iamserviceac-Role1-...`, because
#: CloudFormation truncates long role names. Matching only the full word would miss every
#: role whose name ran long.
_EKSCTL_IRSA_MARKER = re.compile(r"addon-iamsa|addon-iamservicea")


def resolve_principal_kind(
    identity: str, rules: Optional[Sequence[CallerRule]]
) -> Tuple[str, str, str]:
    """-> (kind, basis, detail), preferring an operator's DECLARATION over inference.

    `classify_principal` stays pure and rule-free -- it is the inference, and it is tested
    as one. This wraps it, so the declaration path cannot change what inference means.

    WHY A DECLARATION OUTRANKS INFERENCE. The inference is a regex over an ARN; the
    declaration is a named person asserting what their own estate contains, recorded with
    `set_by`. Measured 2026-11-23, inference cannot reach the cases that matter most: an
    Isengard `assumed-role/Admin/<alias>` session is a person and looks like nothing, and
    a hand-rolled IRSA role is a Kubernetes workload and looks like nothing. Both stay
    `unknown` forever without this.

    AN UNRECOGNISED KIND STRING IS REFUSED, not stored and not honoured. A typo'd
    `declared_kind` would otherwise flow into KIND_META lookups and land in whatever the
    `.get` default happened to be -- the hand-kept-list defect again. A rule whose declared
    kind is not a real kind is ignored and the inference stands, so a typo degrades to the
    previous behaviour rather than to a wrong answer.

    MOST SPECIFIC DECLARATION WINS, and an equal-specificity disagreement is REFUSED rather
    than resolved by list order -- the same rule `classify_caller` applies to conflicting
    use-case claims, and for the same reason: order is not a decision anyone made.
    """
    inferred = classify_principal(identity)
    if not rules or not identity:
        return inferred

    declaring: List[CallerRule] = []
    for rule in rules:
        if not rule.declared_kind:
            continue
        if rule.declared_kind not in KIND_META:
            # Named a kind that does not exist. Ignored, and loudly, because silently
            # honouring it would put an unknown string in `principal_kind`.
            logger.warning(
                "caller rule %r declares unknown principal kind %r; ignoring it",
                rule.pattern, rule.declared_kind,
            )
            continue
        rx = rule.compiled()
        if rx is None:
            continue  # an unparseable pattern cannot declare anything
        if rx.search(identity):
            declaring.append(rule)

    if not declaring:
        return inferred

    best = max(r.specificity for r in declaring)
    top = [r for r in declaring if r.specificity == best]
    kinds = {r.declared_kind for r in top}
    if len(kinds) > 1:
        return inferred[0], inferred[1], (
            f"{inferred[2]} ({len(kinds)} equally specific rules declare different kinds "
            f"({', '.join(sorted(k or '' for k in kinds))}), so none was applied - settle "
            "the rules rather than letting their order decide)"
        )

    declared = top[0].declared_kind or ""
    return declared, BASIS_DECLARED, (
        f"an operator rule declares this caller {KIND_META[declared]['label']!r}"
        + (f": {top[0].label}" if top[0].label else "")
    )


def parse_kubernetes_workload(identity: str) -> Dict[str, Optional[str]]:
    """Best-effort cluster / namespace / service-account / pod for an EKS caller.

    -> {"cluster", "namespace", "service_account", "pod", "note"}; every value Optional,
    and `note` is non-None when something could NOT be determined.

    EXTRACTION IS WEAKER THAN DETECTION, AND CONFLATING THE TWO WOULD BE THE DEFECT.
    `classify_principal` can say "this is a Kubernetes workload" with confidence; naming
    the namespace it belongs to is a different claim and often unanswerable:

    * POD IDENTITY gives `eks-<cluster>-<pod>-<uuid>` and NO namespace or service account
      at all. Cluster and pod names may both contain hyphens, so even splitting those two
      from the middle is ambiguous -- `eks-my-app-prod-web-a1b2c3d4` could be cluster
      `my-app` / pod `prod-web` or cluster `my-app-prod` / pod `web`. Reported as
      undetermined rather than split on a guess.

      AND MEASURED 2026-11-23, IT IS WORSE THAN AMBIGUOUS: EKS TRUNCATES both names to 10
      characters. A real session on cluster `ava-attr-validate` running pod
      `bedrock-probe-<hash>` read `eks-ava-attr-v-bedrock-pr-<uuid>`. So even a correct
      split would yield `ava-attr-v`, which is not the name of any cluster and which
      `eks describe-cluster` cannot resolve. The honest output is None -- a truncated
      cluster name is not a weaker answer, it is a wrong one that looks chartable.
    * ECKSCTL IRSA gives `eksctl-<cluster>-addon-iamsa-<namespace>-<serviceaccount>-Role1-
      <random>` -- but AWS's own docs show a TRUNCATED form
      (`...-addon-iamserviceac-Role1-...`) where the namespace and service account are
      gone entirely, because CloudFormation truncates long role names. So this parse
      succeeds on short names and legitimately fails on long ones, and the failure has to
      be visible or a truncated role would be charged to whatever the regex happened to
      capture.

    Which is why the attribution KEY is namespace + service account and this function is
    allowed to return None for it: a row that cannot name its namespace is reported as
    undetermined, not folded into a neighbouring one.
    """
    out: Dict[str, Optional[str]] = {
        "cluster": None, "namespace": None, "service_account": None,
        "pod": None, "note": None,
    }
    if not identity:
        out["note"] = "no identity to parse"
        return out

    role, session = split_identity(identity)

    m = re.match(r"^eksctl-(?P<rest>.+?)-addon-iamsa-(?P<tail>.+)$", role)
    if m:
        tail = re.sub(r"-Role1-[A-Za-z0-9]+$", "", m.group("tail"))
        parts = tail.split("-")
        out["cluster"] = m.group("rest")
        if len(parts) >= 2:
            # FIRST segment is the namespace and the REST is the service account. eksctl
            # joins them with a hyphen and neither forbids hyphens, so this is a
            # convention-shaped guess; it is stated as one.
            out["namespace"] = parts[0]
            out["service_account"] = "-".join(parts[1:])
            out["note"] = (
                "namespace and service account were split on the FIRST hyphen of "
                f"{tail!r}; eksctl joins them with a hyphen and both may contain one, so "
                "this split is a convention, not a parse. Confirm against the cluster."
            )
        else:
            out["note"] = (
                f"the role name carries {tail!r} after the eksctl marker, which does not "
                "contain both a namespace and a service account"
            )
        return out

    if role.startswith("eksctl-") and _EKSCTL_IRSA_MARKER.search(role):
        # Matched the truncated spelling, where the ns/SA were cut off by CloudFormation.
        out["note"] = (
            f"the role name {role!r} is an eksctl IRSA role whose namespace and service "
            "account were TRUNCATED out of the name by CloudFormation, so they cannot be "
            "recovered from the identity. Read them from the service account's "
            "eks.amazonaws.com/role-arn annotation in the cluster."
        )
        return out

    if session.startswith("eks-") and _EKS_POD_IDENTITY_SESSION.match(session):
        out["note"] = (
            "EKS Pod Identity sessions carry no namespace or service account, and the "
            f"cluster/pod split inside {session!r} is ambiguous because both names may "
            "contain hyphens. Join on the cluster's pod identity associations to resolve "
            "it rather than splitting this string."
        )
        return out

    out["note"] = "this identity is not a recognised EKS caller"
    return out


def classify_principal(identity: str) -> Tuple[str, str, str]:
    """-> (kind, basis, detail). Never raises, never guesses a workload.

    ORDER MATTERS AND THE SESSION IS CHECKED BEFORE THE ROLE, because the session name is
    the more specific signal and one role serves several kinds (see `split_identity`).
    """
    if not identity:
        return KIND_UNKNOWN, BASIS_NONE, "the invocation carried no caller identity"

    # ── structural: the ARN grammar itself, which a rename cannot change ──
    if ":user/" in identity or identity.startswith("user/"):
        return KIND_HUMAN, BASIS_STRUCTURAL, "an IAM user ARN is a long-lived human credential"
    if identity.endswith(":root") or identity.endswith("/root"):
        return KIND_HUMAN, BASIS_STRUCTURAL, "the account root principal"
    if ":federated-user/" in identity:
        return KIND_HUMAN, BASIS_STRUCTURAL, "a federated user ARN is a human session"

    role, session = split_identity(identity)

    # ── structural, continued: an IAM Identity Center session IS a person ──
    #
    # `AWSReservedSSO_<permission-set>_<suffix>` is a role name AWS reserves and creates;
    # a customer cannot name a role that way, and the session name on it is the directory
    # user. So this is structural rather than conventional despite being a name match.
    #
    # WHY IT MATTERS MORE THAN THE THREE ARN CHECKS ABOVE. Measured on the reference
    # account 2026-11-23: over 100 days the invocation log carried SEVEN distinct
    # identities and NOT ONE was a `:user/` ARN, while a real employee session
    # (`assumed-role/Admin/<alias>`) was present and classified KIND_UNKNOWN. The three
    # structural human checks above match long-lived IAM users and federated sessions,
    # which is the least common way a person authenticates at any org using SSO -- so
    # human detection was effectively dead against real data.
    #
    # This marker is already how `govern_identity_center_service` (_SSO_ROLE_MARKER) and
    # `govern_accountability` identify a human actor, so the platform knew the signal and
    # this module simply did not use it. Kept as a literal here rather than imported to
    # avoid a core module depending on a service.
    if role.startswith("AWSReservedSSO_") or ":role/aws-reserved/" in identity:
        return (KIND_HUMAN, BASIS_STRUCTURAL,
                "an AWSReservedSSO_ role is an IAM Identity Center permission set, so the "
                "session on it is a directory user")

    # ── structural: EKS Pod Identity sets the session name itself ──
    #
    # Documented format, read from the EKS API reference (API_auth_AssumedRoleUser): the
    # role session name "follows this format: eks-clustername-podname-randomUUID". EKS
    # generates it, so a customer cannot forge it and a rename cannot break it --
    # structural, not convention.
    #
    # MEASURED 2026-11-23 against a real EKS Pod Identity session, by standing up a
    # throwaway cluster and reading what EKS actually minted:
    #
    #     cluster  ava-attr-validate
    #     pod      bedrock-probe-<hash>
    #     session  eks-ava-attr-v-bedrock-pr-1c2abad6-1674-4489-92eb-f05ea213db1b
    #
    # THE DOCUMENTED FORMAT IS TRUE BUT INCOMPLETE, AND THE GAP MATTERS. EKS TRUNCATES the
    # cluster and pod names -- `ava-attr-validate` became `ava-attr-v` and
    # `bedrock-probe-...` became `bedrock-pr`, both at 10 characters -- and appends a FULL
    # DASHED uuid, not a bare hex run. The reference says none of that.
    #
    # Which is why this pattern anchors only on the `eks-` prefix and a TRAILING hex run,
    # and why parse_kubernetes_workload refuses to split out the cluster and pod at all.
    # Had it tried, it would have reported the cluster as `ava-attr-v` -- a name no cluster
    # has, that no API call will resolve, and that looks plausible enough to chart.
    # The same identity was then read back out of /aws/bedrock/model-invocations
    # byte-identical to the pod's own `sts get-caller-identity`, which confirms the
    # spelling AVA reads is the spelling AVA classifies.
    if session.startswith("eks-") and _EKS_POD_IDENTITY_SESSION.match(session):
        return (KIND_KUBERNETES, BASIS_STRUCTURAL,
                "the STS session name matches EKS Pod Identity's "
                "eks-<cluster>-<pod>-<uuid> format, which EKS generates")

    # ── convention: a name we or AWS chose. A rename breaks these, silently. ──
    #
    # IRSA, which is the OTHER way a pod reaches Bedrock and is NOT structurally
    # detectable. AssumeRoleWithWebIdentity lets the CALLER choose RoleSessionName (boto3
    # defaults to `botocore-session-<epoch>`), so the session carries no signal at all and
    # the role name is the only hint -- and only when eksctl created it.
    #
    # Deliberately NOT keyed on "credentials came via web identity", which would catch all
    # IRSA and also GitHub Actions OIDC, GitLab CI and every other OIDC federation, filing
    # CI spend as a Kubernetes workload.
    if role.startswith("eksctl-") and _EKSCTL_IRSA_MARKER.search(role):
        return (KIND_KUBERNETES, BASIS_CONVENTION,
                f"the role name {role!r} is an eksctl-created IRSA role")

    # BOTH FLEET SESSION SHAPES, FROM THE DERIVED TUPLE. This tested only the single literal
    # "BedrockAgentCore-" until 2026-12-08, and that is the LEGACY shape - last seen
    # 2026-10-28T17:09:30Z. The CURRENT shape is `AgentCore-MicroVM-<8hex>-<endpoint>`, which
    # this predicate did not recognise at all, so every invocation by a live agent runtime
    # fell through to a later arm and was filed as something other than an agent.
    #
    # MEASURED COST OF THE DRIFT, Logs Insights over `/aws/bedrock/model-invocations`,
    # us-east-1, window 30d, denominator n=685: `BedrockAgentCore-` matches 24;
    # `AgentCore-MicroVM-` matches 210; either shape 234. So the old predicate recognised
    # 24 of 685 where the truth is 234 of 685 - it discarded 90% of the fleet's own
    # invocations, and the figure it produced was an under-count that looked like a
    # measurement.
    #
    # `FLEET_SESSION_PREFIXES` is derived from `FLEET_SESSION_SHAPES` in `invocation_origin`
    # and its own comment says it exists "so the two can never drift". The table did not
    # drift; THIS CONSUMER did, by hardcoding one of its two members. That is the argument
    # for importing the derived tuple rather than restating a literal: a third shape appears
    # in one place and every consumer that iterates gets it for free, while every consumer
    # that copied a string silently keeps answering about the old world.
    #
    # `govern_invocations_service.py:434-439` already queried on both prefixes correctly, so
    # two surfaces in the same codebase disagreed about what an agent invocation IS.
    if any(session.startswith(prefix) for prefix in FLEET_SESSION_PREFIXES):
        return (KIND_AGENT_RUNTIME, BASIS_CONVENTION,
                "the STS session name begins with an AgentCore fleet prefix "
                f"({', '.join(FLEET_SESSION_PREFIXES)}), which AgentCore sets")
    if "bedrock_evaluation" in session or "bedrock-evaluation" in session:
        return KIND_EVAL_JOB, BASIS_CONVENTION, "the session name marks a Bedrock evaluation job"
    if "AVAGovern" in role or role.startswith("ava-") or role.startswith("AVA"):
        return KIND_PLATFORM_TOOLING, BASIS_CONVENTION, f"the role name {role!r} is AVA's own"
    if re.match(r"^Amazon-Bedrock-IAM-Role-\d+", role) or role.startswith("AmazonBedrockExecutionRole"):
        return KIND_SERVICE_ROLE, BASIS_CONVENTION, "an AWS-created Bedrock role name"
    if "lambda" in role.lower() or "ecs" in role.lower() or "fargate" in role.lower():
        return KIND_WORKLOAD, BASIS_CONVENTION, f"the role name {role!r} names a compute runtime"

    # ── FALL-THROUGH IS UNKNOWN, NOT WORKLOAD. See the block comment above: defaulting
    # here would file every unrecognised principal into the one bucket a customer acts on.
    return (KIND_UNKNOWN, BASIS_NONE,
            f"no structural or naming signal classifies {role!r}" if role
            else "no signal classifies this identity")


def scope_label(model: str, region: str) -> str:
    """The apportionment key: a model IN A REGION. Never a bare model name.

    ══════════════════════════════════════════════════════════════════════════════════════
    WHY THE REGION IS PART OF THE KEY, measured on the reference account 2026-11-17
    ══════════════════════════════════════════════════════════════════════════════════════

    A first version of this module keyed apportionment on the model name alone and reported
    **$2,131.59 of $2,199.36 (97%) as unapportionable**, with the note "charged to a model
    the invocation log never recorded". Both halves of that were misleading:

        ce:GetCostAndUsage  GroupBy=[USAGE_TYPE, REGION]   ->  us-west-2  $2,129.95
                                                               us-east-1  $   69.42

    The spend was 96.8% us-west-2. The service read `/aws/bedrock/model-invocations` in
    `govern_region` (us-east-1) ONLY -- and a 46 MB invocation log group exists in us-west-2
    holding exactly the records for that money. So the calls WERE logged; AVA was reading
    one region and reporting the other region's spend as unattributable.

    THAT IS THE DANGEROUS SHAPE THIS REPO KEEPS MEETING: not a crash, a plausible result.
    A customer reading "the invocation log never recorded it" would go and enable invocation
    logging that was already on, while the actual defect was coverage of their own estate.

    AND THE REGION BELONGS IN THE KEY, NOT JUST IN THE QUERY LOOP. The same model is a
    separately-priced line item per region, so pooling `Claude Opus 5` across regions would
    let a us-east-1 caller's tokens draw down us-west-2's bill. Keying the apportionment on
    (model, region) makes that arithmetically impossible rather than merely unintended.

    The region is MEASURED, never inferred from the `USW2-`/`USE1-` prefix on the usage
    type: Cost Explorer accepts two GroupBy dimensions, so it states the region itself.
    The AWS billing prefixes are not a reliable mapping (`APS3` is `ap-south-1`, not
    `ap-southeast-3`), and a wrong region map would read the wrong log group and produce a
    confident wrong answer -- the same failure class as the one above.
    """
    return f"{model} ({region})" if region else model


@dataclass(frozen=True)
class CallerRule:
    """One ordered rule: a regex over the caller identity -> a use-case id.

    `pattern` is matched against the FULL identity ARN, so a customer can key on the role
    (`assumed-role/my-app-role/`), the session name (`/prod-checkout-`), or both. Keying on
    session name matters because one role commonly serves several workloads -- on the
    reference account `ai-trust-platform-api-lambda-role` appears with both
    `ai-trust-production-workload` and `ai-trust-hallucination-eval`, which are different
    use cases sharing one role.
    """

    pattern: str
    use_case_id: str
    #: Free text shown to a customer editing the rules. Never parsed.
    label: str = ""
    #: Higher wins when two rules match. Equal specificity + different ids = CONFLICT,
    #: refused rather than resolved by order, because order is not a decision anyone made.
    specificity: int = 0
    #: Opt in to claiming a kind that is normally not claimable -- and ONLY an OVERHEAD
    #: kind (see OVERRIDABLE_KINDS). Charging AVA's own platform tooling or a Bedrock
    #: evaluation job to a cost center is a legitimate chargeback pattern, and before
    #: claimability was enforced it simply worked; this is how it keeps working, as a
    #: stated decision rather than an accident of there being no check.
    #:
    #: IT CANNOT CLAIM A PERSON, by construction. `human` and `unknown` are excluded from
    #: OVERRIDABLE_KINDS, so this flag does not reopen the case it was introduced beside:
    #: an employee's interactive spend is never charged to a business use case, and an
    #: UNIDENTIFIED principal has to be classified rather than overridden -- the whole
    #: point of refusing it is that nobody knows whether it is a person.
    claims_overhead: bool = False
    #: Declare what KIND of principal the matching identities are, overriding inference.
    #:
    #: WHY THIS IS NEEDED. Measured 2026-11-23: the structural human checks matched NOTHING
    #: in the reference account's invocation log -- seven distinct identities over 100 days
    #: and not one `:user/` ARN -- while a real employee's `assumed-role/Admin/<alias>`
    #: session sat in `unknown`. Isengard and most SSO-adjacent sessions carry no signal a
    #: regex can justify, and hand-rolled IRSA roles are the same story for Kubernetes. The
    #: honest options are to guess or to let someone who knows say so; this is the latter.
    #:
    #: It CAN change claimability, which is the point: declaring a hand-rolled IRSA role as
    #: `kubernetes` makes its spend chargeable, and declaring a session as `human` stops it
    #: being charged. That cuts both ways, so the declaration is auditable -- the rule store
    #: records `set_by` and refuses an empty author -- and the resulting basis is
    #: BASIS_DECLARED, never presented as a measurement.
    declared_kind: Optional[str] = None

    def compiled(self) -> Optional[re.Pattern]:
        try:
            return re.compile(self.pattern)
        except re.error:
            return None


@dataclass
class CallerAttribution:
    """One caller's measured usage and its mapping verdict."""

    identity: str
    #: Per-model token totals, measured. {model_id: tokens}
    tokens_by_model: Dict[str, int] = field(default_factory=dict)
    invocations: int = 0
    use_case_id: Optional[str] = None
    map_source: str = MAP_UNMAPPED
    map_detail: str = ""
    #: Set once apportionment runs. None until then -- NEVER 0.0, because a caller whose
    #: cost has not been computed and a caller that cost nothing are different facts.
    cost_usd: Optional[float] = None
    tier: str = TIER_DERIVED
    #: What KIND of principal this is, and what that verdict rests on. INFERRED, unlike
    #: every other field on this row, which is why the basis travels with it.
    principal_kind: str = KIND_UNKNOWN
    kind_basis: str = BASIS_NONE
    kind_detail: str = ""

    @property
    def tokens_total(self) -> int:
        return sum(self.tokens_by_model.values())


def rollup_by_kind(callers: Sequence[CallerAttribution]) -> List[Dict[str, object]]:
    """Group apportioned spend by principal kind, heaviest first.

    AN ACCOUNTING IDENTITY, NOT A CONVENIENCE: every caller lands in exactly one kind, so
    the sum over kinds equals the sum over callers. A rollup that can disagree with the
    rows it summarises is how a surface shows two different totals on one screen -- already
    recorded here as three cost windows rendered simultaneously, all badged Live.

    `basis_mix` is published per kind because a bucket assembled from ARN structure and a
    bucket assembled from our own naming do not deserve equal confidence, and a reader
    cannot tell them apart from the label alone.
    """
    agg: Dict[str, Dict[str, object]] = {}
    for c in callers:
        kind = c.principal_kind if c.principal_kind in KIND_META else KIND_UNKNOWN
        row = agg.setdefault(kind, {
            "kind": kind,
            "label": KIND_META[kind]["label"],
            "claimable": KIND_META[kind]["claimable"],
            "why": KIND_META[kind]["why"],
            "callers": 0,
            "invocations": 0,
            "tokens": 0,
            "cost_usd": 0.0,
            "basis_mix": {},
        })
        row["callers"] = int(row["callers"]) + 1
        row["invocations"] = int(row["invocations"]) + c.invocations
        row["tokens"] = int(row["tokens"]) + c.tokens_total
        # `cost_usd` is None when apportionment did not run. Treating that as 0.0 in a
        # ROLLUP is correct and is not the null-is-zero defect: the row-level distinction
        # is preserved on the row, and a rollup has to sum something.
        row["cost_usd"] = float(row["cost_usd"]) + (c.cost_usd or 0.0)
        mix = row["basis_mix"]
        assert isinstance(mix, dict)
        mix[c.kind_basis] = int(mix.get(c.kind_basis, 0)) + 1
    for row in agg.values():
        row["cost_usd"] = round(float(row["cost_usd"]), 6)
    return sorted(agg.values(), key=lambda r: float(r["cost_usd"]), reverse=True)


def shorten_identity(identity: str) -> str:
    """The readable tail of an identity ARN, with the account id removed.

    `arn:aws:sts::123456789012:assumed-role/Role/session` -> `Role/session`. Account ids
    must not reach a response: this repo treats a bare 12-digit account id in a payload as
    a leak, and these ARNs carry one.
    """
    if not identity:
        return "(no identity)"
    cleaned = re.sub(r"\b\d{12}\b", "", identity)
    if "assumed-role/" in cleaned:
        return cleaned.split("assumed-role/", 1)[1].strip(":/")
    if ":user/" in cleaned:
        return "user/" + cleaned.split(":user/", 1)[1].strip(":/")
    return cleaned.strip(":/") or "(no identity)"


#: The key a Kubernetes row is charged to when its namespace could not be determined.
#: NAMED rather than dropped, for the reason `unapportionable_usd` exists: money that
#: vanishes between a total and its split is the defect that once made $27,613 render as
#: $0.00 here.
K8S_UNDETERMINED = "(namespace undetermined)"


def rollup_kubernetes_by_workload(
    callers: Sequence[CallerAttribution],
) -> List[Dict[str, object]]:
    """Group Kubernetes spend by cluster / namespace / service account, heaviest first.

    NAMESPACE + SERVICE ACCOUNT IS THE KEY because that is the unit a platform team owns
    and charges back to. Pod is deliberately NOT the key: pod names churn on every deploy,
    so keying on them fragments the rollup and breaks any comparison across time.

    THE SAME ACCOUNTING IDENTITY AS `rollup_by_kind`: every Kubernetes caller lands in
    exactly one bucket, so the sum over buckets equals the sum over Kubernetes callers.
    What makes that possible without inventing anything is `K8S_UNDETERMINED` -- rows whose
    namespace cannot be recovered are charged to a NAMED bucket rather than dropped or
    folded into a neighbouring namespace.

    AND THAT BUCKET WILL NOT BE SMALL, which is why it is first-class rather than an edge
    case. Of the three ways a pod reaches Bedrock, only eksctl-created IRSA roles with
    short names carry a recoverable namespace at all: EKS Pod Identity sessions carry none,
    and CloudFormation truncates the namespace out of long eksctl role names. A design that
    treated "namespace unknown" as rare would present a confident partial total.

    `basis_mix` is carried through per bucket for the reason rollup_by_kind carries it: a
    bucket assembled from EKS's own session format and one assembled from a role-name
    convention do not deserve equal confidence, and a reader cannot tell from the label.
    """
    agg: Dict[str, Dict[str, object]] = {}
    for c in callers:
        if c.principal_kind != KIND_KUBERNETES:
            continue
        parsed = parse_kubernetes_workload(c.identity)
        ns = parsed["namespace"]
        sa = parsed["service_account"]
        # A namespace without a service account is still a usable key; a missing namespace
        # is not, because the namespace is what the chargeback is against.
        if ns:
            key = f"{ns}/{sa}" if sa else ns
        else:
            key = K8S_UNDETERMINED
        row = agg.setdefault(key, {
            "workload": key,
            "cluster": parsed["cluster"],
            "namespace": ns,
            "service_account": sa,
            "determined": bool(ns),
            "callers": 0,
            "invocations": 0,
            "tokens": 0,
            # None, not 0.0, until some caller in this bucket HAS an apportioned cost. The
            # rule is stated on CallerAttribution.cost_usd and applies just as much to a
            # rollup: a bucket nobody has costed yet and a bucket that cost nothing are
            # different facts, and $0.00 on a chargeback line is a claim that it was free.
            "cost_usd": None,
            "basis_mix": {},
            # Why this bucket could not be keyed, carried from the parse so a reader is not
            # left to guess whether it is a tooling gap or their own naming.
            "note": parsed["note"] if not ns else None,
        })
        row["callers"] = int(row["callers"]) + 1
        row["invocations"] = int(row["invocations"]) + c.invocations
        row["tokens"] = int(row["tokens"]) + sum(c.tokens_by_model.values())
        # cost_usd is Optional until apportionment runs, and None is NOT 0.0 -- a caller
        # whose cost has not been computed and one that cost nothing are different facts.
        if c.cost_usd is not None:
            row["cost_usd"] = float(row["cost_usd"] or 0.0) + c.cost_usd
        mix = row["basis_mix"]
        assert isinstance(mix, dict)
        mix[c.kind_basis] = int(mix.get(c.kind_basis, 0)) + 1

    # Uncosted buckets sort last rather than as free: `None or 0.0` would rank them
    # alongside a genuinely zero-cost workload, and the two are not comparable.
    return sorted(
        agg.values(),
        key=lambda r: (r["cost_usd"] is not None, float(r["cost_usd"] or 0.0)),
        reverse=True,
    )


def derive_rules_from_profiles(profile_names: Sequence[str]) -> List[CallerRule]:
    """Auto-derive rules from AVA's own inference-profile naming convention.

    `core/inference_profiles.profile_name()` builds `ava-<agent_id>-<model>`, so a profile
    name already encodes a use case. This gives a customer who has run the profile
    provisioning a non-empty starting rule set with no configuration at all.

    It is a STARTING POINT, not the answer: these patterns match a caller whose session or
    role mentions the agent id, which is a convention rather than a guarantee. A rule that
    matches nothing simply yields no rows, and `MAP_UNMAPPED` keeps that visible.
    """
    rules: List[CallerRule] = []
    for name in profile_names:
        if not name or not name.startswith("ava-"):
            continue
        body = name[len("ava-"):]
        # Trim the trailing model segment the convention appends (`-us-amazon-nova-...`).
        agent_id = re.split(r"-(?:us|eu|apac)-", body, maxsplit=1)[0]
        if not agent_id:
            continue
        rules.append(CallerRule(
            pattern=re.escape(agent_id),
            use_case_id=agent_id,
            label=f"derived from inference profile {name}",
            specificity=0,
        ))
    return rules


def classify_caller(
    identity: str, rules: Optional[Sequence[CallerRule]], kind: str
) -> Tuple[Optional[str], str, str]:
    """-> (use_case_id, map_source, detail). Never raises, never guesses.

    `rules is None` means the rule set could not be READ, which is reported as
    `MAP_UNREADABLE` rather than as "nothing matched" -- the distinction the tag classifier
    in `core/use_case_scope` already draws, for the same reason.

    `kind` IS REQUIRED, AND IT USED TO NOT EXIST. KIND_META has carried a `claimable` flag
    since it was written -- KIND_HUMAN's says "Spend here is a person developing or
    testing, not a business use case, so a use-case rule should not claim it" -- and
    CLAIMABLE_KINDS derives from it. Measured 2026-11-23: NOTHING IMPORTED EITHER. The flag
    was reported through `rollup_by_kind` and enforced nowhere, so a caller rule could
    claim a human's interactive spend as business use-case cost, which is the exact outcome
    the flag was written to prevent. A declared intent with no mechanism, the same shape as
    an IAM template that names an action no deployed role holds.

    It is a REQUIRED POSITIONAL rather than an optional keyword deliberately. A default
    would let a caller skip the check by omission, and a guard that can be skipped by
    omission is the kind this repo has found 29 instances of.
    """
    if rules is None:
        return None, MAP_UNREADABLE, "the caller rule set could not be read"
    if not identity:
        return None, MAP_UNMAPPED, "the invocation carried no caller identity"

    hits: List[CallerRule] = []
    for rule in rules:
        rx = rule.compiled()
        if rx is None:
            continue  # an unparseable pattern cannot claim anything
        if rx.search(identity):
            hits.append(rule)

    if not hits:
        return None, MAP_UNMAPPED, "no rule claims this caller"

    # ── CLAIMABILITY, CHECKED AFTER THE MATCH AND NOT BEFORE ──
    #
    # Refusing before matching would be cheaper and would report MAP_UNMAPPED, which reads
    # as "nobody wrote a rule" -- sending an operator to write the rule that already
    # exists and is being refused. Checking after costs one regex sweep and lets the reason
    # say a rule DID claim this caller and why the claim was declined.
    if kind not in CLAIMABLE_KINDS:
        meta = KIND_META.get(kind, KIND_META[KIND_UNKNOWN])
        overriding = [r for r in hits if r.claims_overhead]
        if overriding and kind in OVERRIDABLE_KINDS:
            # Allowed, and the hits are narrowed to the overriding rules so a rule that did
            # NOT opt in cannot win the specificity contest below and claim overhead by
            # accident. The conflict and malformed-id checks still apply to what remains.
            hits = overriding
        elif overriding:
            # Opted in, but for a kind no override may claim.
            return None, MAP_NOT_CLAIMABLE, (
                f"{len(overriding)} rule(s) set claims_overhead for this caller, but it is "
                f"classified as {meta['label']!r}, which no override may claim: "
                f"{meta['why']} claims_overhead exists for platform overhead that is "
                f"correctly identified and not a person; it cannot charge a person's spend "
                f"or an unidentified principal to a use case."
            )
        else:
            return None, MAP_NOT_CLAIMABLE, (
                f"{len(hits)} rule(s) claim this caller, but it is classified as "
                f"{meta['label']!r} and that kind cannot be claimed by a use case: "
                f"{meta['why']}"
                + (
                    " If this is overhead you deliberately charge to a cost center, set "
                    "claims_overhead on the rule."
                    if kind in OVERRIDABLE_KINDS
                    else " Reclassify the caller if this is wrong, rather than rewriting "
                    "the rule - the rule already matches."
                )
            )

    best = max(r.specificity for r in hits)
    top = [r for r in hits if r.specificity == best]
    ids = {r.use_case_id for r in top}
    if len(ids) > 1:
        # REFUSED, not resolved by list order. Two equally-specific rules naming different
        # use cases is a configuration the customer has to settle; picking one silently
        # would attribute real money on the strength of an arbitrary ordering.
        return None, MAP_CONFLICT, f"{len(ids)} rules of equal specificity claim different use cases"

    raw = next(iter(ids))
    uc = normalize_uc_id(raw) if is_valid_uc_id(raw) else None
    if uc:
        return uc, MAP_MATCHED, top[0].label or "rule matched"
    slug = normalize_foundry_slug(raw)
    if slug:
        # A readable slug is a legitimate id here: `/by-use-case` already carries both a
        # `foundry_slug` and the `uc-` anchor it resolves to, and resolving one to the
        # other is that endpoint's job rather than this module's.
        return slug, MAP_MATCHED, top[0].label or "rule matched (slug)"
    return None, MAP_INVALID, f"rule matched but its use-case id is malformed: {raw!r}"


def apportion(
    callers: Sequence[CallerAttribution],
    cost_by_model: Dict[str, float],
) -> Tuple[List[CallerAttribution], Dict[str, float]]:
    """Split each model's measured cost across its callers by token share.

    Returns (callers with `cost_usd` set, diagnostics).

    THE ACCOUNTING IDENTITY THIS GUARANTEES: the sum of every caller's `cost_usd` equals
    the sum of `cost_by_model` for models that had at least one token, to within float
    tolerance. Nothing is dropped. A model with cost but ZERO measured tokens cannot be
    apportioned at all, and its money is reported as `unapportionable_usd` rather than
    silently vanishing -- which is precisely the defect that made $27,613 of real spend
    render as $0.00 on the FinOps surface when untagged groups were `continue`d.
    """
    by_model_tokens: Dict[str, int] = {}
    for c in callers:
        for model, tokens in c.tokens_by_model.items():
            if tokens > 0:
                by_model_tokens[model] = by_model_tokens.get(model, 0) + tokens

    unapportionable = 0.0
    for model, cost in cost_by_model.items():
        if by_model_tokens.get(model, 0) <= 0:
            unapportionable += cost

    for c in callers:
        total = 0.0
        for model, tokens in c.tokens_by_model.items():
            denom = by_model_tokens.get(model, 0)
            if denom <= 0 or tokens <= 0:
                continue
            total += cost_by_model.get(model, 0.0) * (tokens / denom)
        # Set even when zero: this caller WAS apportioned and the answer is 0.00, which is
        # a measurement. `None` is reserved for "apportionment did not run".
        c.cost_usd = round(total, 6)

    diagnostics = {
        "unapportionable_usd": round(unapportionable, 6),
        "apportioned_usd": round(sum((c.cost_usd or 0.0) for c in callers), 6),
        "models_with_tokens": float(len(by_model_tokens)),
        "models_with_cost": float(len(cost_by_model)),
    }
    return list(callers), diagnostics


def reconcile(
    callers: Sequence[CallerAttribution],
    cost_by_model: Dict[str, float],
    diagnostics: Dict[str, float],
) -> Tuple[bool, str]:
    """-> (balances, statement). The identity a gate asserts and a surface can publish.

    `apportioned + unapportionable == total measured`, to a cent. If this ever returns
    False the response must not claim attribution, because money has gone missing between
    the measurement and the split.
    """
    measured = round(sum(cost_by_model.values()), 6)
    apportioned = diagnostics.get("apportioned_usd", 0.0)
    unapportionable = diagnostics.get("unapportionable_usd", 0.0)
    delta = abs(measured - (apportioned + unapportionable))
    balances = delta < 0.01
    return balances, (
        f"${apportioned:,.2f} apportioned across {len(callers)} caller(s) + "
        f"${unapportionable:,.2f} unapportionable = ${measured:,.2f} measured"
        + ("" if balances else f" -- OUT BY ${delta:,.4f}, do not publish as attribution")
    )
