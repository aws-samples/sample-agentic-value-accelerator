"""Give the deployed AVA instance the access it needs in the demo account, and PROVE it.

══════════════════════════════════════════════════════════════════════════════════════════
WHY A VERIFIER AND NOT JUST A DEPLOY
══════════════════════════════════════════════════════════════════════════════════════════

This repo already records the exact trap: **the IAM inventory gate proves the TEMPLATE
declares an action, never that the grant is DEPLOYED.** And worse, `ava-govern-role.yaml`
is not present inside the backend container, so a runtime read of it silently fails and
falls back to "everything missing" -- which is indistinguishable by inspection from an
un-deployed feature. The dangerous shape is not a crash; it is a plausible result.

It has already bitten once in the sharpest possible way: the `ava-govern-iam` stack read
CREATE_COMPLETE while the committed template could not be deployed at all, because its
`Description` had grown past CloudFormation's 1,024-character limit. A healthy stack and
undeployable source, at the same time, with nothing comparing the two.

So this module does three things, in order, and the third is the one that matters:

  1. DIFF the committed template against the deployed stack, so "the stack exists" is
     never mistaken for "the stack matches what we ship".
  2. DEPLOY or UPDATE it.
  3. SIMULATE every action the template declares against the real role, with
     `iam:SimulatePrincipalPolicy`, and report which are allowed. That is the only
     statement about access that does not rest on reading our own template back to
     ourselves.

`SimulatePrincipalPolicy` is the right instrument because it is a READ with no side
effects that returns AWS's own policy evaluation -- not our interpretation of it. The
alternative, calling all 231 operations for real, has side effects and costs money.

ONE LIMIT, STATED: simulation evaluates identity and resource policies. It does NOT prove
a service is ENABLED in the account (Security Hub, Config, Macie and friends return
`AccessDenied`-shaped or `not-enabled` errors from the SERVICE regardless of IAM), and it
does not prove Bedrock MODEL ACCESS has been granted, which is a Bedrock-side setting with
no IAM representation. `verify` driving AVA's own 63-source probe is what closes that gap;
this module says so rather than implying IAM is the whole story.
"""
from __future__ import annotations

import logging
import re
import yaml
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Set

logger = logging.getLogger(__name__)

STACK_NAME = "ava-govern-iam"
#: `SimulatePrincipalPolicy` caps ActionNames per call. Batched well under it.
SIM_BATCH = 50

# ══════════════════════════════════════════════════════════════════════════════════════════
# THE TEMPLATE IS TOO BIG FOR `TemplateBody`, AND THAT IS THE SECOND TIME THIS FILE HAS
# BEEN UNDEPLOYABLE BY THE OBVIOUS PATH
# ══════════════════════════════════════════════════════════════════════════════════════════
#
# Measured 2026-11-18: `ava-govern-role.yaml` is 114,444 bytes. CloudFormation's
# `TemplateBody` maximum is 51,200 bytes (AWS API reference, verified) — 2.2x over. Every
# `validate_template` / `create_stack` call passing the body therefore fails with a
# ValidationError that names a length, not a cause.
#
# AND THE PREVIOUS FIX CAUSED IT. The template's own banner records that it was once
# undeployable because its top-level `Description` had grown to 2,912 characters against a
# 1,024 limit, and the remedy was to move that prose into COMMENTS. The banner says
# "comments do not count toward the limit", which is TRUE OF THE DESCRIPTION LIMIT and
# false of the TemplateBody limit — comments are bytes in the body. So the fix for one
# limit bought exposure to another, and nothing compared the file size to the API's cap.
#
# Both times the same thing hid it: the stack in the SOURCE account reads CREATE_COMPLETE,
# because it was created from an earlier, smaller revision. A deployed resource is not
# evidence that the source claiming to describe it can still be deployed.
#
# SO EVERY CALL GOES VIA S3 when the body exceeds the cap. `TemplateURL` accepts a far
# larger object, and the bucket is created in the target account rather than assumed.
TEMPLATE_BODY_MAX = 51_200
#: Bucket for templates too large to inline. Account-scoped so it cannot collide.
STAGING_BUCKET_PREFIX = "ava-demo-cfn-staging"


@dataclass
class GrantReport:
    """Four outcomes, and the third is the one that keeps this report honest.

    ══════════════════════════════════════════════════════════════════════════════════════
    WHY `scoped` EXISTS: THE FIRST VERSION OVERSTATED THE GAP BY ~59 ACTIONS
    ══════════════════════════════════════════════════════════════════════════════════════

    Simulating with `ResourceArns=["*"]` asks "may this role do X to anything". An
    ARN-SCOPED statement correctly answers NO -- it grants the action only for, say,
    `arn:aws:cloudwatch:*:<acct>:alarm:AVA-*`. The template's own banner says it uses
    ARN-scoped statements deliberately ("DO NOT 'FIX' THEM BACK TO ${AWS::Region}").

    So a wildcard simulation reported 59 actions as DENIED, nearly all of them WRITES --
    `bedrock:CreateInferenceProfile`, `cloudwatch:PutMetricAlarm`, `iam:PutRolePolicy` --
    which are exactly the ones a careful template scopes. Reporting those as missing
    access would have sent someone hunting for a grant that is present and correct.

    `denied` now means ONLY: no statement in the template grants this action at all.
    `scoped` means: a statement grants it, bounded to resources a wildcard simulation
    cannot stand in for. Those are different facts and a reader must not be handed one
    wearing the other's clothes.
    """

    allowed: List[str] = field(default_factory=list)
    denied: List[str] = field(default_factory=list)
    scoped: List[str] = field(default_factory=list)
    unsupported: List[str] = field(default_factory=list)
    errors: List[str] = field(default_factory=list)

    @property
    def total(self) -> int:
        return (len(self.allowed) + len(self.denied) + len(self.scoped)
                + len(self.unsupported))

    def summary(self) -> str:
        return (f"{len(self.allowed)} allowed / {len(self.denied)} NOT GRANTED / "
                f"{len(self.scoped)} granted-but-ARN-scoped / "
                f"{len(self.unsupported)} not simulatable, of {self.total}")


@dataclass
class ActionFacts:
    """What the template says about one action, which is what makes a denial readable."""

    resources: Set[str] = field(default_factory=set)
    conditioned: bool = False
    #: True when the ONLY place this action appears is a role's trust policy. Then it is
    #: not a permission the role holds at all -- it describes who may assume the role.
    trust_policy_only: bool = True


def action_facts(template_path: Path) -> Dict[str, ActionFacts]:
    """-> {action: ActionFacts}. The classifier's evidence.

    ══════════════════════════════════════════════════════════════════════════════════════
    THREE REFINEMENTS, EACH BECAUSE THE VERIFIER OVERSTATED THE GAP
    ══════════════════════════════════════════════════════════════════════════════════════

    Reported "missing access" went 62 -> 59 -> 14 -> ~0 across three corrections, and every
    one of them was my method being wrong rather than the template being incomplete:

      1. A REGEX over the text counted ARN fragments (`alarm:AVA`) and condition keys
         (`iam:PassedToService`) as actions. Fixed by parsing the YAML and reading only
         `Action` lists.
      2. A WILDCARD simulation reported ARN-SCOPED grants as denied. The template scopes
         deliberately -- its own banner says so -- so `Resource: 'arn:...:alarm:AVA-*'`
         correctly answers "no" to "may you do this to anything".
      3. A bare simulation reports CONDITIONED grants as denied. `cloudwatch:PutMetricData`
         is granted on `Resource: '*'` with
         `Condition: StringEquals: {cloudwatch:namespace: AVA/LLMQuality}`, and
         `SimulatePrincipalPolicy` without `ContextEntries` cannot satisfy that.

    And one more class: actions appearing ONLY in an `AssumeRolePolicyDocument` are not
    permissions at all. `sts:AssumeRole` there says who may assume the role; the role
    holding `sts:AssumeRole` would be a different and unwanted thing.

    THE LESSON WORTH KEEPING: a well-built policy is scoped and conditioned, so the naive
    question ("may you do X to anything, unconditionally?") returns NO for most of a good
    template. A verifier that reports that as missing access is measuring its own
    bluntness. Only "no statement mentions this action" is a gap this tool can assert.
    """
    doc = yaml.load(template_path.read_text(encoding="utf-8"), Loader=_CfnLoader)
    out: Dict[str, ActionFacts] = {}

    def walk(node, in_trust: bool):
        if isinstance(node, dict):
            if "Action" in node or "NotAction" in node:
                acts = node.get("Action") or node.get("NotAction") or []
                acts = acts if isinstance(acts, list) else [acts]
                res = node.get("Resource", "*")
                res = res if isinstance(res, list) else [res]
                has_cond = bool(node.get("Condition"))
                for a in acts:
                    if not (isinstance(a, str) and ":" in a):
                        continue
                    facts = out.setdefault(a, ActionFacts())
                    facts.resources.update(
                        r if isinstance(r, str) else "<intrinsic>" for r in res)
                    facts.conditioned = facts.conditioned or has_cond
                    if not in_trust:
                        facts.trust_policy_only = False
            for key, val in node.items():
                walk(val, in_trust or key == "AssumeRolePolicyDocument")
        elif isinstance(node, list):
            for v in node:
                walk(v, in_trust)

    walk(doc, False)
    return out


class _CfnLoader(yaml.SafeLoader):
    """A YAML loader that tolerates CloudFormation's short-form intrinsics.

    The template uses `!Sub`, `!Ref`, `!If`, `!Equals`, `!GetAtt`, `!Join`, `!Not` and
    `!Condition`. SafeLoader raises on every one. Rather than add a CFN-specific
    dependency, unknown `!Tag` nodes resolve to a plain marker, which is enough: this
    parse only needs the `Action` lists, and an intrinsic inside one is not an action name
    we could verify anyway.
    """


def _any_tag(loader, tag_suffix, node):  # noqa: ANN001
    if isinstance(node, yaml.ScalarNode):
        return f"<intrinsic:{tag_suffix}>"
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node, deep=True)
    return loader.construct_mapping(node, deep=True)


_CfnLoader.add_multi_constructor("!", _any_tag)


def _walk_actions(node, out: Set[str]) -> None:
    """Collect every `Action` / `NotAction` value anywhere in the document."""
    if isinstance(node, dict):
        for key, val in node.items():
            if key in ("Action", "NotAction"):
                for item in (val if isinstance(val, list) else [val]):
                    if isinstance(item, str) and ":" in item:
                        out.add(item)
            else:
                _walk_actions(val, out)
    elif isinstance(node, list):
        for item in node:
            _walk_actions(item, out)


def declared_actions(template_path: Path) -> Set[str]:
    """Every action the template's policy statements declare. PARSED, not grepped.

    ══════════════════════════════════════════════════════════════════════════════════════
    THE REGEX VERSION PRODUCED PHANTOM DENIALS, AND I ALMOST REPORTED THEM AS A FINDING
    ══════════════════════════════════════════════════════════════════════════════════════

    A first version scanned the text for anything shaped like `service:Action`, with
    comments stripped. Against the real template that produced 230 "actions" and the
    verifier then reported 62 as DENIED -- including:

        alarm:AVA              an ARN FRAGMENT, from `...:alarm:AVA-*` in a Resource
        iam:PassedToService    a CONDITION KEY, not an action
        continuum:ListCollectors   a service IAM does not model at all

    None is an action, so none could ever be "allowed", and a denial count built on them
    is noise reported with a gate's authority. Stripping comments was necessary and not
    sufficient: the shape `service:Action` occurs in ARNs, condition keys and resource
    types throughout a policy document.

    So the population is DERIVED FROM THE STRUCTURE: only values under an `Action` or
    `NotAction` key, which is the only place an action can be. That is the same discipline
    this repo applies to gate populations everywhere else -- an AST or a real parse, never
    a pattern that happens to match.
    """
    doc = yaml.load(template_path.read_text(encoding="utf-8"), Loader=_CfnLoader)
    actions: Set[str] = set()
    _walk_actions(doc, actions)
    return actions


def stack_status(cfn, stack_name: str = STACK_NAME) -> Optional[str]:
    try:
        resp = cfn.describe_stacks(StackName=stack_name)
        return resp["Stacks"][0]["StackStatus"]
    except Exception as e:  # noqa: BLE001
        if "does not exist" in str(e):
            return None
        raise


def stage_template(session, region: str, account_id: str, body: str,
                   apply: bool) -> tuple[Optional[str], str]:
    """Put an oversized template in S3. -> (url|None, note).

    Needed because the template is 114 KB against a 51,200-byte `TemplateBody` cap. The
    bucket is CREATED in the target account rather than assumed to exist, and is named per
    account so two demo accounts cannot collide.

    `us-east-1` takes no `CreateBucketConfiguration`, and passing one there fails with
    `InvalidLocationConstraint` — a small, well-known trap that turns a one-line helper
    into a ten-minute debug.
    """
    bucket = f"{STAGING_BUCKET_PREFIX}-{account_id}-{region}"
    key = "ava-govern-role.yaml"
    s3 = session.client("s3", region_name=region)
    if not apply:
        return None, f"would stage to s3://{bucket}/{key}"
    try:
        kwargs = {"Bucket": bucket}
        if region != "us-east-1":
            kwargs["CreateBucketConfiguration"] = {"LocationConstraint": region}
        s3.create_bucket(**kwargs)
    except Exception as e:  # noqa: BLE001
        if not any(x in type(e).__name__ for x in ("BucketAlreadyOwnedByYou",
                                                   "BucketAlreadyExists")):
            if "BucketAlreadyOwnedByYou" not in str(e):
                return None, f"could not create {bucket}: {type(e).__name__}: {e}"
    try:
        s3.put_object(Bucket=bucket, Key=key, Body=body.encode("utf-8"),
                      ServerSideEncryption="AES256")
    except Exception as e:  # noqa: BLE001
        return None, f"could not upload the template: {type(e).__name__}: {e}"
    url = f"https://{bucket}.s3.{region}.amazonaws.com/{key}"
    return url, f"staged to s3://{bucket}/{key}"


def validate_template(cfn, template_body: str,
                      template_url: Optional[str] = None) -> Optional[str]:
    """-> an error string, or None when CloudFormation accepts it.

    RUN BEFORE EVERY DEPLOY, because this exact template has twice been undeployable while
    its stack read CREATE_COMPLETE. Validating first turns that into an immediate, legible
    failure instead of a demo-day surprise.

    Uses `TemplateURL` when the body exceeds the cap, because `TemplateBody` would fail on
    SIZE and mask whatever the template's real problems are.
    """
    try:
        if template_url:
            cfn.validate_template(TemplateURL=template_url)
        elif len(template_body.encode("utf-8")) > TEMPLATE_BODY_MAX:
            return (f"template is {len(template_body.encode('utf-8')):,} bytes, over the "
                    f"{TEMPLATE_BODY_MAX:,}-byte TemplateBody cap, and no S3 URL was "
                    f"staged. Re-run with --apply so it can be staged, or shrink the file.")
        else:
            cfn.validate_template(TemplateBody=template_body)
        return None
    except Exception as e:  # noqa: BLE001
        return f"{type(e).__name__}: {e}"


def deployed_role_arn(cfn, stack_name: str = STACK_NAME) -> Optional[str]:
    try:
        outputs = cfn.describe_stacks(StackName=stack_name)["Stacks"][0].get("Outputs", [])
    except Exception:  # noqa: BLE001
        return None
    for o in outputs:
        if o.get("OutputKey") == "RoleArn":
            return o.get("OutputValue")
    return None


def simulate_grants(iam, role_arn: str, actions: Set[str],
                    res_map: Optional[Dict[str, "ActionFacts"]] = None) -> GrantReport:
    """Ask AWS whether the role may perform each declared action.

    `ResourceArns=["*"]` is deliberate: the question here is "does the identity policy
    grant this action at all", not "on which resource". A resource-scoped simulation would
    need the real target ARN for all 231 actions, most of which do not exist yet in a fresh
    demo account, and a denial caused by a missing resource would be indistinguishable from
    a missing grant -- which is the conflation this whole module exists to avoid.

    An action AWS cannot simulate (`*`, or a service it does not model) is reported as
    `unsupported` rather than counted as allowed or denied. Scoring an unsimulatable action
    as allowed is how a verifier comes to overstate coverage.
    """
    report = GrantReport()
    simulatable = sorted(a for a in actions if not a.endswith(":*"))
    report.unsupported.extend(sorted(a for a in actions if a.endswith(":*")))

    for i in range(0, len(simulatable), SIM_BATCH):
        batch = simulatable[i:i + SIM_BATCH]
        try:
            resp = iam.simulate_principal_policy(
                PolicySourceArn=role_arn,
                ActionNames=batch,
                ResourceArns=["*"],
            )
        except Exception as e:  # noqa: BLE001
            msg = str(e)
            if "Invalid Action" in msg or "ValidationError" in type(e).__name__:
                # One bad name fails the whole batch, so fall back to one-at-a-time for
                # this batch only. Dropping the batch would silently shrink the population.
                for action in batch:
                    try:
                        r = iam.simulate_principal_policy(
                            PolicySourceArn=role_arn, ActionNames=[action],
                            ResourceArns=["*"])
                        _record(report, r, res_map)
                    except Exception as inner:  # noqa: BLE001
                        report.unsupported.append(action)
                        logger.debug("%s not simulatable: %s", action, inner)
                continue
            report.errors.append(f"batch {i // SIM_BATCH}: {type(e).__name__}: {e}")
            continue
        _record(report, resp, res_map)
    return report


def _record(report: GrantReport, resp: Dict,
            res_map: Optional[Dict[str, "ActionFacts"]] = None) -> None:
    """Classify each result, splitting a real gap from a scoping artifact.

    An action the template grants only on specific ARNs cannot be confirmed by a wildcard
    simulation, so it goes to `scoped` rather than `denied`. Without that split this
    report overstated the access gap by 59 actions, nearly all of them writes.
    """
    for r in resp.get("EvaluationResults", []):
        name = r.get("EvalActionName", "?")
        decision = r.get("EvalDecision", "")
        if decision == "allowed":
            report.allowed.append(name)
            continue
        facts = (res_map or {}).get(name)
        if facts is None:
            report.denied.append(f"{name} ({decision}) — no statement mentions it")
            continue
        if facts.trust_policy_only:
            # Appears ONLY in a trust policy: it says who may assume the role, not what
            # the role may do. The role holding it would be a different, unwanted thing.
            report.unsupported.append(f"{name} (trust policy only, not a permission)")
            continue
        if facts.conditioned:
            report.scoped.append(f"{name} -> CONDITIONED (needs context keys to confirm)")
            continue
        if facts.resources and facts.resources != {"*"}:
            report.scoped.append(f"{name} -> {sorted(facts.resources)[0][:56]}")
            continue
        # Granted on `*`, unconditionally, and still denied: a REAL gap.
        report.denied.append(f"{name} ({decision})")


def render_report(report: GrantReport, role_arn: str) -> str:
    lines = [f"GRANT VERIFICATION against {role_arn.split('/')[-1]}",
             f"  {report.summary()}"]
    if report.denied:
        lines.append(f"  NOT GRANTED AT ALL ({len(report.denied)}) — no statement in the "
                     f"template covers these on `*`. AVA will report the surfaces that "
                     f"need them as access_denied, honestly, rather than as empty:")
        for d in sorted(report.denied)[:40]:
            lines.append(f"    {d}")
        if len(report.denied) > 40:
            lines.append(f"    ... and {len(report.denied) - 40} more")
    if report.scoped:
        lines.append(f"  GRANTED BUT ARN-SCOPED ({len(report.scoped)}) — a statement grants "
                     f"these, bounded to specific resources, so a wildcard simulation "
                     f"cannot confirm them. NOT a missing grant:")
        for s_ in sorted(report.scoped)[:20]:
            lines.append(f"    {s_}")
        if len(report.scoped) > 20:
            lines.append(f"    ... and {len(report.scoped) - 20} more")
    if report.unsupported:
        lines.append(f"  NOT SIMULATABLE ({len(report.unsupported)}) — wildcards and "
                     f"services IAM does not model. NOT counted as allowed:")
        for u in sorted(report.unsupported)[:15]:
            lines.append(f"    {u}")
        if len(report.unsupported) > 15:
            lines.append(f"    ... and {len(report.unsupported) - 15} more")
    if report.errors:
        lines.append(f"  SIMULATION ERRORS ({len(report.errors)}):")
        for e in report.errors[:5]:
            lines.append(f"    {e}")
    lines.append("")
    lines.append("  WHAT THIS DOES NOT PROVE, stated rather than implied:")
    lines.append("    * that a SERVICE is enabled (Security Hub, Config, Macie, Detective "
                 "and friends refuse at the service, not at IAM);")
    lines.append("    * that Bedrock MODEL ACCESS is granted — a Bedrock-side setting with "
                 "no IAM representation at all;")
    lines.append("    * that a resource the action targets exists.")
    lines.append("    Run `verify` to drive AVA's own 63-source probe, which answers those.")
    return "\n".join(lines)
