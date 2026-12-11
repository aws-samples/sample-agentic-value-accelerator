"""Which invocations came from the GOVERNED FLEET, and which were never an agent call.

WHY THIS EXISTS — A DENOMINATOR ERROR, NOT AN ATTRIBUTION GAP
-------------------------------------------------------------
"N of 16,158 invocations are attributable to a fleet agent" has been quoted as evidence
of an attribution gap. The numerator is right and the sentence is misleading, because
**99.9% of that denominator was never an agent call.** Measured over 30 days in us-east-1
against `/aws/bedrock/model-invocations` on 2026-10-26 (16,158 records, every one
classified):

    9,540  59.04%  non-fleet Lambda      ai-trust-platform-api-lambda-role
    5,369  33.23%  Bedrock console+eval  Amazon-Bedrock-IAM-Role-<ts>
      678   4.20%  knowledge-base retrieval
      544   3.37%  a human IAM user
       11   0.07%  AgentCore BUILD (snapstart warm-up, not an agent reasoning)
       15   0.09%  FLEET-ORIGIN - an AgentCore runtime calling a model
        1   0.01%  unclassified

So scoping the metric to fleet-origin invocations is the fix; tagging harder is not. A
shadow-A.I. figure computed over the full denominator reads as "essentially nothing is
attributable" when the truth is that essentially nothing in that log group is an agent.

THE PREDICATE IS THE SESSION NAME, AND THAT IS DERIVED, NOT ASSUMED
-------------------------------------------------------------------
`identity.arn` is the only identity field these records carry - there is no agent id, no
`requestMetadata` and no session id at any depth. For an assumed role it has the shape
`arn:aws:sts::<acct>:assumed-role/<role>/<session>`.

THE ROLE NAME IS NOT A RELIABLE DISCRIMINATOR. Fleet-origin invocations arrive under
several unrelated role-naming conventions, because the role is named by whoever created
the runtime - 17 distinct roles measured over 100 days:

    AgentCore-soctriage-defau-ApplicationAgentSoctriage-<suffix>   (CDK-generated)
    AmazonBedrockAgentCoreSDKRuntime-us-east-1-<hash>              (toolkit-generated)
    AVA-AgentCore-TraceTest-ExecutionRole                          (hand-rolled)
    AvaAgentRuntime-<runtime-name>                                 (hand-rolled)

An allowlist over those would have to be maintained forever and would miss every
future spelling. The SESSION NAME is set by AGENTCORE ITSELF, not by the role author.

The measurement also shows why the session is the RIGHT discriminator and the role is
the wrong one. `AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0` appears with
session `snapstart-build-DEFAULT` for 11 invocations: the same role FAMILY as a
fleet-origin caller, but a BUILD-time warm-up rather than an agent reasoning about
anything. A role-name predicate counts those 11 as fleet traffic; the session-name
predicate excludes them, and reports them as their own bucket rather than discarding
them.

AGENTCORE RENAMED THE SESSION ON 2026-10-28, AND A ONE-SHAPE PREDICATE WENT QUIET
---------------------------------------------------------------------------------
This module shipped with ONE recognised fleet session prefix, `BedrockAgentCore-`.
AgentCore changed it. MEASURED BY ME 2026-11-02 via boto3 CloudWatch Logs Insights over
`/aws/bedrock/model-invocations` in us-east-1 (120-day retention), parsing `identity.arn`
into role + session and summing each ANCHORED prefix inside the query:

    window  shape                                count  first seen            last seen
    100d    AgentCore-MicroVM-<8hex>-<endpoint>      25  2026-10-28T17:21:32Z  2026-10-30T15:41:18Z
    100d    BedrockAgentCore-<uuid-v4>               41  2026-09-21T13:34:18Z  2026-10-28T17:09:30Z
    100d    snapstart-build-<endpoint>               12  2026-10-13T11:40:12Z  2026-10-28T17:50:30Z

The cutover is clean and total: 12 minutes separate the LAST legacy-shape record
(17:09:30Z) from the FIRST MicroVM-shape record (17:21:32Z), and the two shapes have ZERO
overlap across 100 days. Over the trailing 30 days (15,726 records) it is 21 legacy + 25
MicroVM = 46 fleet-origin - so the one-shape predicate reported 21, MISSING 54% of
governed traffic, and reports 0 for everything after the cutover. BOTH shapes have to be
matched: 120-day retention keeps them coexisting in any window queried today, so a
predicate that matched only the new shape would silently zero all history.

`AgentCore-MicroVM-*` IS A RUNTIME SERVING A REQUEST, NOT A BUILD. Two independent
methods, because "a new prefix appeared" does not say what the prefix MEANS:
  1. `snapstart-build-DEFAULT` still fires AFTER the first MicroVM record
     (17:50:30Z > 17:21:32Z), so MicroVM did not replace the build session - it replaced
     the runtime session. The build bucket is unaffected.
  2. The per-runtime AgentCore log groups show `runtime-logs-<callerSessionId>` streams
     in the SAME MINUTES as the MicroVM model calls - 2026-10-30 15:40:50Z, 15:41:01Z and
     15:41:10Z for three different runtimes, against MicroVM model calls spanning
     15:39:36Z-15:41:18Z - and those ids are caller-supplied invocation session ids, not
     build ids. The build path writes `build-logs-<uuid>` streams instead.
CloudTrail is NOT evidence here and was not used as any: `InvokeAgentRuntime` is a
DATA-plane call and a 30-day `LookupEvents` returned 0 of them. That 0 is a wrong-method
artifact, not a measurement, and treating it as one is exactly the trap this module
exists to avoid.

WHY A MISSING SHAPE WAS SILENT, AND WHAT NOW MAKES IT LOUD
----------------------------------------------------------
The defect was not the missing prefix - a vendor rename is not preventable. The defect
was the FALL-THROUGH: an assumed role whose session matched nothing landed in
`ORIGIN_OTHER_ROLE`, which is a member of `NON_FLEET_BUCKETS`, i.e. a POSITIVE claim that
the call was definitively not an agent. 25 governed invocations were therefore published
as known non-fleet traffic, and the reassuring answer and the broken answer were
byte-identical.

`ORIGIN_AGENTCORE_UNKNOWN_SESSION` closes that. A role in the AgentCore FAMILY whose
session shape is unrecognised is UNATTRIBUTED: counted, published, and a member of
NEITHER `FLEET_ORIGIN_BUCKETS` nor `NON_FLEET_BUCKETS`. The role family is a deliberately
weak signal used for a deliberately weak claim - "this might be an agent and we cannot
tell" - and never to assert fleet origin, which only the session can do.

That signal is measured, not guessed. Over 100 days, every one of the 17 roles behind a
fleet-shaped session matches `AgentCore|AgentRuntime` case-insensitively, and no role
behind a non-fleet session does (`ai-trust-platform-api-lambda-role`,
`Amazon-Bedrock-IAM-Role-<ts>`, `AmazonBedrockExecutionRoleForKnowledgeBase_<id>`). Two
residual queries both returned EMPTY, which is what makes the shape table above a
partition rather than a sample: zero AgentCore-family roles carrying a fourth session
shape, and zero fleet-shaped sessions under a role outside the family.

HONESTY RULES THIS MODULE FOLLOWS
---------------------------------
* `UNCLASSIFIED` and `AGENTCORE_UNKNOWN_SESSION` exist and are never folded into any
  other bucket. An identity shape nobody anticipated is an open question, not a non-fleet
  call - and not a fleet one. `UNATTRIBUTED_BUCKETS` names them as a set so a caller
  publishes the count instead of absorbing it into a residual.
* Every bucket is counted, so `sum(buckets) == total` and the caller can assert it. A
  classifier that silently dropped a shape would make the fleet share look larger or
  smaller with nothing to show it happened.
* Each recognised fleet shape is TAGGED (`InvocationOrigin.session_shape`) rather than
  merged, so the next rename is visible as one shape going to zero while another appears,
  instead of as a quiet decline in governed traffic.
* This module is PURE - `re` and `typing` only, no boto3 and no masking. It runs on the
  RAW `identity.arn`, which is mandatory: `core.security_utils.mask_identity` rewrites
  `ai-trust-platform-<suffix>` to `ai-trust-platform-****` and would destroy the exact
  token the predicate reads. Masking belongs at the response boundary, after this.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional, Tuple

#: `arn:aws:sts::<acct>:assumed-role/<role>/<session>` -> (role, session).
#: The session segment is matched greedily because session names may contain `/`.
_ASSUMED_ROLE = re.compile(r"assumed-role/([^/]+)/(.+)$")

#: `arn:aws:iam::<acct>:user/<name>` -> a named human (or a long-lived access key).
_IAM_USER = re.compile(r":user/(.+)$")

# ── THE FLEET-ORIGIN PREDICATE: a TABLE of session shapes, not one prefix. ──
#
# AgentCore sets these session names when a runtime assumes its execution role to call a
# model. Set by the platform, not by the role author, which is what makes them stable
# across every role-naming convention - and renameable by the platform without notice,
# which is what makes a single-entry predicate a latent outage. See the module header for
# the 2026-10-28 cutover and its measurement.
#
# PUBLIC because `govern_invocations_service` builds a Logs Insights prefix filter from
# these. Two spellings of a token would be two different definitions of "fleet-origin" -
# one in the query and one in the classifier - and they would disagree silently, so the
# query interpolates these constants rather than restating the literals.

#: Shape tags. Published per-row and per-count so a rename is visible as a SHAPE MIX
#: change rather than as a drop in governed traffic.
SESSION_SHAPE_MICROVM = "agentcore-microvm"
SESSION_SHAPE_LEGACY_UUID = "bedrockagentcore-uuid"

#: The CURRENT shape, `AgentCore-MicroVM-<8hex>-<endpoint>`. First seen
#: 2026-10-28T17:21:32Z; 25 records in the trailing 30 days as measured 2026-11-02.
FLEET_SESSION_PREFIX_MICROVM = "AgentCore-MicroVM-"

#: The LEGACY shape, `BedrockAgentCore-<uuid-v4>`. Last seen 2026-10-28T17:09:30Z, but
#: still 21 records inside the trailing 30 days because the log group retains 120 days.
#: Keeping it is not politeness to history - dropping it would zero every reading over a
#: window that reaches back past the cutover.
#:
#: The name is unprefixed for backward compatibility: it is the constant published as the
#: predicate and interpolated into the origin query before the table existed.
FLEET_SESSION_PREFIX = "BedrockAgentCore-"

#: (prefix, shape tag), evaluated in order. The two prefixes are mutually non-prefixing,
#: so order is presentational rather than load-bearing; newest first so the common case
#: for current traffic is the first comparison.
FLEET_SESSION_SHAPES: Tuple[Tuple[str, str], ...] = (
    (FLEET_SESSION_PREFIX_MICROVM, SESSION_SHAPE_MICROVM),
    (FLEET_SESSION_PREFIX, SESSION_SHAPE_LEGACY_UUID),
)

#: Just the prefixes, for a caller building a query. Derived from the table so the two can
#: never drift.
FLEET_SESSION_PREFIXES: Tuple[str, ...] = tuple(p for p, _ in FLEET_SESSION_SHAPES)

#: AgentCore's own BUILD/warm-up session. The same role family as a fleet runtime, but
#: not an agent call - reported separately rather than counted as either. Measured still
#: in use after the 2026-10-28 session rename, which is one of the two proofs that
#: `AgentCore-MicroVM-` replaced the RUNTIME session and not this one.
BUILD_SESSION_PREFIX = "snapstart-build"

#: Knowledge-base retrieval sessions (`BKB-Retrieve-<kb>-<uuid>`). The model call is made
#: by the KB service on a retrieval, not by a fleet agent.
_KB_SESSION_PREFIX = "BKB-Retrieve-"
_KB_ROLE_PREFIX = "AmazonBedrockExecutionRoleForKnowledgeBase"

#: The Bedrock console playground and Bedrock evaluation jobs both assume the
#: console-created `Amazon-Bedrock-IAM-Role-<timestamp>` role and are told apart by the
#: session: `creds-for-bedrock-client` vs `bedrock_evaluation_<id>`.
_CONSOLE_SESSION = "creds-for-bedrock-client"
_EVAL_SESSION_PREFIX = "bedrock_evaluation"

#: A Lambda execution role. Matched on the role-name suffix rather than on a named
#: function, so this generalises past the one function on the reference estate.
_LAMBDA_ROLE_SUFFIXES = ("-lambda-role", "_lambda_role", "-lambdarole")

#: THE AGENTCORE ROLE FAMILY. Used for exactly ONE purpose: deciding whether an
#: unrecognised session is an OPEN QUESTION (`ORIGIN_AGENTCORE_UNKNOWN_SESSION`) or a
#: known non-fleet caller (`ORIGIN_OTHER_ROLE`). It NEVER asserts fleet origin - only a
#: recognised session shape does that, and this check runs after every session rule.
#:
#: Case-insensitive on purpose. The measured spellings are `AgentCore`, `AgentRuntime`
#: and `BedrockAgentCore`, but widening the family only ever moves a record from a
#: definite non-fleet claim to an admitted unknown, which is the safe direction.
_AGENTCORE_FAMILY_ROLE = re.compile(r"agentcore|agentruntime", re.IGNORECASE)

# ── The bucket vocabulary. Each value is a DIFFERENT FACT about who made the call. ──
ORIGIN_FLEET_RUNTIME = "fleet-runtime"        # an AgentCore runtime called a model
ORIGIN_AGENTCORE_BUILD = "agentcore-build"    # AgentCore build/warm-up, not an agent
ORIGIN_KB_RETRIEVAL = "kb-retrieval"          # Bedrock Knowledge Base retrieval
ORIGIN_BEDROCK_CONSOLE = "bedrock-console"    # the console playground
ORIGIN_BEDROCK_EVAL = "bedrock-evaluation"    # a Bedrock evaluation job
ORIGIN_HUMAN_USER = "human-iam-user"          # a named IAM user
ORIGIN_NON_FLEET_LAMBDA = "non-fleet-lambda"  # application Lambda, outside the fleet
ORIGIN_OTHER_ROLE = "other-assumed-role"      # an assumed role matching nothing above
#: An AgentCore-family execution role with a session shape this module does not know.
#: MIGHT be a governed agent; we cannot tell. Never fleet, never non-fleet - see
#: `UNATTRIBUTED_BUCKETS`. This bucket is the alarm that the 2026-10-28 rename did not have.
ORIGIN_AGENTCORE_UNKNOWN_SESSION = "agentcore-unrecognised-session"
ORIGIN_UNCLASSIFIED = "unclassified"          # shape not recognised - an OPEN QUESTION

#: The one bucket that is a governed-fleet agent call. A single-member set rather than a
#: bare `==` so a caller reads the intent, and so adding a second fleet shape later is
#: one edit in one place.
FLEET_ORIGIN_BUCKETS = frozenset({ORIGIN_FLEET_RUNTIME})

#: Buckets that are definitively NOT a fleet agent call. `ORIGIN_UNCLASSIFIED` and
#: `ORIGIN_AGENTCORE_UNKNOWN_SESSION` are deliberately absent: an unrecognised identity is
#: not evidence of a non-fleet call.
NON_FLEET_BUCKETS = frozenset({
    ORIGIN_AGENTCORE_BUILD,
    ORIGIN_KB_RETRIEVAL,
    ORIGIN_BEDROCK_CONSOLE,
    ORIGIN_BEDROCK_EVAL,
    ORIGIN_HUMAN_USER,
    ORIGIN_NON_FLEET_LAMBDA,
    ORIGIN_OTHER_ROLE,
})

#: The UNATTRIBUTED population: counted, published, and claimed in neither direction.
#: A caller that needs a total must publish this rather than subtracting it into a
#: residual, because a residual silently asserts non-fleet. Disjoint from both sets above
#: by construction, which is assertable.
UNATTRIBUTED_BUCKETS = frozenset({
    ORIGIN_AGENTCORE_UNKNOWN_SESSION,
    ORIGIN_UNCLASSIFIED,
})


@dataclass(frozen=True)
class InvocationOrigin:
    """Who made one invocation, and whether that is a governed-fleet agent.

    `session_shape` names WHICH recognised fleet session shape matched, for a fleet-origin
    reading, and is None for every other bucket. It exists so a platform-side rename is
    visible as a shape mix changing rather than as governed traffic declining - the
    2026-10-28 `BedrockAgentCore-` -> `AgentCore-MicroVM-` cutover presented as a silent
    drop to zero precisely because nothing published the shape.

    `agent_hint` IS ALWAYS None, and that is a correction, not an omission. See
    `_agent_hint` for the measurement. `role_agent_token` carries the role text the old
    hint was read off, labelled for what it actually is.
    """

    bucket: str
    role: Optional[str] = None
    session: Optional[str] = None
    agent_hint: Optional[str] = None
    session_shape: Optional[str] = None
    role_agent_token: Optional[str] = None

    @property
    def is_fleet(self) -> bool:
        """True only for a governed-fleet agent call. False for every other bucket.

        An unattributed identity returns False here AND False from `is_known_non_fleet`,
        which is the point: it is counted in neither, and a caller that needs a total has
        to publish it separately.
        """
        return self.bucket in FLEET_ORIGIN_BUCKETS

    @property
    def is_known_non_fleet(self) -> bool:
        """True when this was definitively not a fleet agent call."""
        return self.bucket in NON_FLEET_BUCKETS

    @property
    def is_unattributed(self) -> bool:
        """True when this module declines to claim either way. NOT a non-fleet call."""
        return self.bucket in UNATTRIBUTED_BUCKETS


#: `AgentCore-<app>-ApplicationAgent<Name>-<suffix>` is the CDK-generated execution-role
#: shape. `<Name>` is the CloudFormation LOGICAL ID segment - not an agent name, and
#: measurably not resolvable to one. See `_agent_hint`.
_CDK_AGENT_ROLE = re.compile(
    r"^AgentCore-.*?-ApplicationAgent([A-Za-z0-9]+?)-[A-Za-z0-9]+$"
)


def _role_agent_token(role: str) -> Optional[str]:
    """The CDK logical-id segment of an execution role, verbatim, or None.

    This is RAW ROLE TEXT and is named as such. It is published so the attribution signal
    is not thrown away, and it must never be rendered as an agent or runtime name - see
    `_agent_hint` for why it is not one.
    """
    match = _CDK_AGENT_ROLE.match(role)
    return match.group(1) if match else None


def _agent_hint(role: str) -> Optional[str]:
    """ALWAYS None. No execution role on this estate names an AgentCore runtime.

    THIS USED TO RETURN `match.group(1).lower()` and call it "the agent NAME". It was
    wrong, and wrong in the flattering direction: a plausible-looking name under an
    attribution surface is a fabricated join, which is worse than an admitted blank.

    MEASURED BY ME 2026-11-02. `bedrock-agentcore-control:list_agent_runtimes` in
    us-east-1 (boto3 paginator, 4 pages, 31 runtimes - the `--query` CLI form returns 10
    and must not be used), cross-referenced against all 7 distinct CDK-shaped execution
    roles seen over 100 days in `/aws/bedrock/model-invocations`:

        role segment   old hint       exact runtime?   runtimes containing it
        Telemetry      'telemetry'    NO               2  (...telemetryprobe, ...probe311)
        Soctriage      'soctriage'    NO               1  (soctriage_soctriage)
        Soccompco      'soccompco'    NO               1  (soccompcontrols_soccompcontrols)
        Socchaina      'socchaina'    NO               1  (socchainanalyst_socchainanalyst)
        Socremedi      'socremedi'    NO               1  (socremediation_socremediation)
        Soccoordi      'soccoordi'    NO               0  (NOTHING - no such runtime)

    0 of 6 distinct segments equals a runtime name. FOUR are truncated mid-word, because
    CloudFormation clips the logical-id segment to fit the 64-character role-name limit -
    so the string is not even a whole word, let alone a name. One ('telemetry') is
    AMBIGUOUS across two runtimes, making a 1:1 render a fabricated join where the true
    relation is 1:2. One ('soccoordi') points at a runtime that does not exist at all,
    which is the worst case: a confident label for nothing.

    A pure function cannot fix this. Resolving a segment to a runtime needs
    `list_agent_runtimes`, and this module is deliberately boto3-free and runs per record.
    So the honest return is None - null means NOT MEASURED, never a wrong value - and the
    raw segment travels under `role_agent_token`, labelled as role text.

    The parameter is kept so the call site and this measurement stay together; a future
    caller that HAS the runtime list can resolve `role_agent_token` itself.
    """
    return None


def classify_invocation_origin(identity_arn: Optional[str]) -> InvocationOrigin:
    """Classify one invocation's `identity.arn`. Never raises; never guesses.

    Call this on the RAW ARN, before any masking (see the module header). An absent or
    unparseable identity returns `ORIGIN_UNCLASSIFIED`; an AgentCore-family role with an
    unknown session returns `ORIGIN_AGENTCORE_UNKNOWN_SESSION`. Both are counted in
    neither the fleet nor the non-fleet total.
    """
    arn = (identity_arn or "").strip()
    if not arn:
        return InvocationOrigin(bucket=ORIGIN_UNCLASSIFIED)

    assumed = _ASSUMED_ROLE.search(arn)
    if not assumed:
        user = _IAM_USER.search(arn)
        if user:
            return InvocationOrigin(bucket=ORIGIN_HUMAN_USER, role=user.group(1))
        return InvocationOrigin(bucket=ORIGIN_UNCLASSIFIED, role=arn)

    role, session = assumed.group(1), assumed.group(2)

    # THE FLEET PREDICATE, FIRST. Checked before any role-name rule precisely because a
    # fleet runtime can wear a role whose name suggests something else - the measured
    # case is `AmazonBedrockAgentCoreSDKRuntime-*`, which appears with BOTH a fleet
    # session and a build session.
    for prefix, shape in FLEET_SESSION_SHAPES:
        if session.startswith(prefix):
            return InvocationOrigin(
                bucket=ORIGIN_FLEET_RUNTIME,
                role=role,
                session=session,
                agent_hint=_agent_hint(role),
                session_shape=shape,
                role_agent_token=_role_agent_token(role),
            )

    if session.startswith(BUILD_SESSION_PREFIX):
        return InvocationOrigin(
            bucket=ORIGIN_AGENTCORE_BUILD, role=role, session=session
        )
    if session.startswith(_KB_SESSION_PREFIX) or role.startswith(_KB_ROLE_PREFIX):
        return InvocationOrigin(bucket=ORIGIN_KB_RETRIEVAL, role=role, session=session)
    if session == _CONSOLE_SESSION:
        return InvocationOrigin(
            bucket=ORIGIN_BEDROCK_CONSOLE, role=role, session=session
        )
    if session.startswith(_EVAL_SESSION_PREFIX):
        return InvocationOrigin(bucket=ORIGIN_BEDROCK_EVAL, role=role, session=session)
    if any(role.endswith(suffix) for suffix in _LAMBDA_ROLE_SUFFIXES):
        return InvocationOrigin(
            bucket=ORIGIN_NON_FLEET_LAMBDA, role=role, session=session
        )

    # AN AGENTCORE-FAMILY ROLE WITH A SESSION SHAPE WE DO NOT KNOW. This is the arm that
    # did not exist on 2026-10-28, when `AgentCore-MicroVM-` appeared and 25 governed
    # invocations fell through to `ORIGIN_OTHER_ROLE` - a positive claim that they were
    # not agent calls. Reported as an open question instead, and counted, so the next
    # rename is a number that moves rather than silence.
    #
    # Deliberately LAST among the recognising rules: a KB, console, eval or Lambda role
    # that happens to contain the token is already classified by its session above, and
    # this must not reclaim it.
    if _AGENTCORE_FAMILY_ROLE.search(role):
        return InvocationOrigin(
            bucket=ORIGIN_AGENTCORE_UNKNOWN_SESSION,
            role=role,
            session=session,
            role_agent_token=_role_agent_token(role),
        )

    # An assumed role that matched nothing. Its own bucket, NOT unclassified: the ARN
    # parsed and we know it is a role session rather than a fleet runtime, which is a
    # weaker statement than "we do not recognise this at all" but a real one.
    return InvocationOrigin(bucket=ORIGIN_OTHER_ROLE, role=role, session=session)
