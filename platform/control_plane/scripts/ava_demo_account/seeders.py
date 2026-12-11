"""Create what the demo account is missing. Idempotent, and the dry run IS the plan.

══════════════════════════════════════════════════════════════════════════════════════════
ONE CODE PATH, SO THE PREVIEW CANNOT LIE
══════════════════════════════════════════════════════════════════════════════════════════

`discover` is not a separate implementation of "what would happen" -- it is these same
functions with `apply=False`. A second code path that describes the first is how a dry run
comes to disagree with the act it previews, and this repo has already shipped a surface
that asserted the absence of a control while rendering the control 228 lines away.

So every seeder: READS the target to see what exists, then either reports `found` /
`would-create`, or creates and reports `created` / `failed`. The outcome vocabulary is
`resources.OUTCOME_*` and `found` is deliberately distinct from `created` -- "it was
already there" and "we made it" are different facts when a demo misbehaves.

══════════════════════════════════════════════════════════════════════════════════════════
WHAT THESE DELIBERATELY DO NOT DO
══════════════════════════════════════════════════════════════════════════════════════════

* NO DELETES, EVER. Nothing here removes or overwrites an existing resource. A demo
  account may hold work that is not ours, and a tool that reconciles by deletion is one
  mistyped profile away from being a wrecking ball. Re-running is additive.
* NO SECRET VALUES. Secret names are carried by the manifest; values are never read
  (`guards.assert_no_secret_reads` parses this module to prove it) and the demo account
  gets placeholders an operator fills in.
* NO FABRICATED TIME SERIES. Invocation history, metric history and Cost Explorer spend
  are not seeded here at all -- see `resources.REGISTRY` for why each is impossible, and
  `activity.py` for the honest alternative.
"""
from __future__ import annotations

import json
import logging
from typing import Any, Dict, List

from .manifest import rehydrate
from .resources import (
    OUTCOME_CREATED,
    OUTCOME_DRY_RUN,
    OUTCOME_FAILED,
    OUTCOME_FOUND,
    OUTCOME_SKIPPED,
    SeedResult,
)

logger = logging.getLogger(__name__)


def _result(kind: str, outcome: str, detail: str = "", count: int = 0) -> SeedResult:
    return SeedResult(kind=kind, outcome=outcome, detail=detail, count=count)


# ───────────────────────────── DynamoDB ─────────────────────────────


def seed_dynamodb(session, region: str, payload: Dict[str, Any], apply: bool,
                  target_account: str, target_region: str) -> List[SeedResult]:
    """Tables and their rows. The biggest win and the lowest risk.

    ITEMS ARE WRITTEN IN THE RAW WIRE FORMAT they were exported in, so no type round-trip
    occurs -- a convert-out/convert-in pass is where an `N` silently becomes a float and a
    `B` gets mangled.

    `put_item` is used rather than `batch_write_item` on purpose: 265 items is nothing, and
    per-item writes mean a single malformed row is reported by key instead of failing a
    batch of 25 whose partial success is then ambiguous.
    """
    out: List[SeedResult] = []
    ddb = session.client("dynamodb", region_name=region)
    try:
        existing = set(ddb.list_tables().get("TableNames", []))
    except Exception as e:  # noqa: BLE001
        return [_result("dynamodb_tables", OUTCOME_FAILED,
                        f"could not list tables: {type(e).__name__}: {e}")]

    for name, spec in sorted(payload.get("tables", {}).items()):
        items = rehydrate(spec.get("items", []), target_account, target_region)
        if name not in existing:
            if not apply:
                out.append(_result(name, OUTCOME_DRY_RUN,
                                   f"create table + {len(items)} item(s)", len(items)))
                continue
            try:
                kwargs: Dict[str, Any] = {
                    "TableName": name,
                    "KeySchema": spec["key_schema"],
                    "AttributeDefinitions": spec["attribute_definitions"],
                    "BillingMode": spec.get("billing_mode", "PAY_PER_REQUEST"),
                }
                if spec.get("global_secondary_indexes"):
                    kwargs["GlobalSecondaryIndexes"] = spec["global_secondary_indexes"]
                ddb.create_table(**kwargs)
                ddb.get_waiter("table_exists").wait(
                    TableName=name, WaiterConfig={"Delay": 2, "MaxAttempts": 60})
            except Exception as e:  # noqa: BLE001
                out.append(_result(name, OUTCOME_FAILED,
                                   f"create_table: {type(e).__name__}: {e}"))
                continue
            created_table = True
        else:
            created_table = False

        if not apply:
            out.append(_result(name, OUTCOME_FOUND,
                               f"table exists; would write {len(items)} item(s)",
                               len(items)))
            continue

        wrote = failed = 0
        for item in items:
            try:
                ddb.put_item(TableName=name, Item=item)
                wrote += 1
            except Exception as e:  # noqa: BLE001
                failed += 1
                logger.warning("%s: put_item failed: %s", name, e)
        detail = f"{'created table, ' if created_table else ''}{wrote} item(s) written"
        if failed:
            detail += f", {failed} FAILED"
        out.append(_result(name, OUTCOME_CREATED if created_table else OUTCOME_FOUND,
                           detail, wrote))
    return out


# ───────────────────────────── IAM ─────────────────────────────


def seed_iam_roles(session, region: str, payload: Dict[str, Any], apply: bool,
                   target_account: str, target_region: str) -> List[SeedResult]:
    """Roles with their trust policies and INLINE policies.

    A CUSTOMER-MANAGED POLICY ARN IS REPORTED, NOT ATTACHED. An `arn:aws:iam::aws:policy/`
    ARN resolves in any account; a customer-managed one names the SOURCE account and does
    not exist in the target. Attaching a rehydrated ARN would either fail or -- worse, if
    a same-named policy happened to exist -- attach something different from what the
    source had. Reported as skipped with the name so an operator can decide.
    """
    out: List[SeedResult] = []
    iam = session.client("iam")
    try:
        existing = {r["RoleName"] for p in iam.get_paginator("list_roles").paginate()
                    for r in p.get("Roles", [])}
    except Exception as e:  # noqa: BLE001
        return [_result("iam_roles", OUTCOME_FAILED, f"{type(e).__name__}: {e}")]

    for role in payload.get("roles", []):
        name = role["name"]
        if name in existing:
            out.append(_result(name, OUTCOME_FOUND, "role exists; left untouched"))
            continue
        if not apply:
            inline = len(role.get("inline_policies", {}))
            out.append(_result(name, OUTCOME_DRY_RUN,
                               f"create role + {inline} inline policy(ies)"))
            continue
        trust = rehydrate(role.get("assume_role_policy"), target_account, target_region)
        try:
            iam.create_role(
                RoleName=name,
                AssumeRolePolicyDocument=json.dumps(trust),
                Description=(role.get("description") or "")[:1000],
                Tags=[{"Key": "ava:demo-seeded", "Value": "true"}],
            )
        except Exception as e:  # noqa: BLE001
            out.append(_result(name, OUTCOME_FAILED, f"create_role: {type(e).__name__}: {e}"))
            continue
        for pname, doc in (role.get("inline_policies") or {}).items():
            try:
                iam.put_role_policy(
                    RoleName=name, PolicyName=pname,
                    PolicyDocument=json.dumps(
                        rehydrate(doc, target_account, target_region)),
                )
            except Exception as e:  # noqa: BLE001
                out.append(_result(f"{name}/{pname}", OUTCOME_FAILED,
                                   f"put_role_policy: {type(e).__name__}"))
        aws_managed = [a for a in role.get("managed_policy_arns", [])
                       if ":iam::aws:policy/" in a]
        customer_managed = [a for a in role.get("managed_policy_arns", [])
                            if ":iam::aws:policy/" not in a]
        for arn in aws_managed:
            try:
                iam.attach_role_policy(RoleName=name, PolicyArn=arn)
            except Exception as e:  # noqa: BLE001
                out.append(_result(f"{name}", OUTCOME_FAILED,
                                   f"attach {arn.split('/')[-1]}: {type(e).__name__}"))
        if customer_managed:
            out.append(_result(name, OUTCOME_SKIPPED,
                               f"{len(customer_managed)} CUSTOMER-managed policy(ies) not "
                               f"attached (they do not exist in this account): "
                               + ", ".join(a.split("/")[-1] for a in customer_managed)))
        out.append(_result(name, OUTCOME_CREATED,
                           f"role + {len(role.get('inline_policies') or {})} inline, "
                           f"{len(aws_managed)} AWS-managed attached"))
    return out


# ───────────────────────────── Bedrock guardrails ─────────────────────────────


def seed_guardrails(session, region: str, payload: Dict[str, Any], apply: bool,
                    target_account: str, target_region: str) -> List[SeedResult]:
    out: List[SeedResult] = []
    br = session.client("bedrock", region_name=region)
    try:
        existing = {g["name"] for g in br.list_guardrails().get("guardrails", [])}
    except Exception as e:  # noqa: BLE001
        return [_result("bedrock_guardrails", OUTCOME_FAILED, f"{type(e).__name__}: {e}")]

    for rail in payload.get("guardrails", []):
        name = rail.get("name")
        if not name:
            continue
        if name in existing:
            out.append(_result(name, OUTCOME_FOUND, "guardrail exists"))
            continue
        if not apply:
            out.append(_result(name, OUTCOME_DRY_RUN, "create guardrail"))
            continue
        kwargs: Dict[str, Any] = {
            "name": name,
            "description": (rail.get("description")
                            or "AVA demo guardrail")[:200],
            "blockedInputMessaging": rail.get("blockedInputMessaging") or "Blocked.",
            "blockedOutputsMessaging": rail.get("blockedOutputsMessaging") or "Blocked.",
        }
        # The policy configs come back from `get_guardrail` under slightly different keys
        # than `create_guardrail` expects, and an absent policy must be OMITTED rather
        # than passed as None -- the API rejects a null policy where it accepts no policy.
        for src_key, dst_key in (
            ("topicPolicyConfig", "topicPolicyConfig"),
            ("contentPolicyConfig", "contentPolicyConfig"),
            ("wordPolicyConfig", "wordPolicyConfig"),
            ("sensitiveInformationPolicyConfig", "sensitiveInformationPolicyConfig"),
            ("contextualGroundingPolicyConfig", "contextualGroundingPolicyConfig"),
        ):
            val = rail.get(src_key)
            if val:
                kwargs[dst_key] = _strip_readonly(val)
        try:
            br.create_guardrail(**kwargs)
            out.append(_result(name, OUTCOME_CREATED, "guardrail created"))
        except Exception as e:  # noqa: BLE001
            out.append(_result(name, OUTCOME_FAILED,
                               f"create_guardrail: {type(e).__name__}: {e}"))
    return out


#: `get_guardrail` RETURNS one key space and `create_guardrail` ACCEPTS another. Verified
#: against botocore's own `CreateGuardrail` input shape 2026-11-18 rather than guessed:
#:
#:     get returns                 create wants
#:     contentPolicy.filters   ->  contentPolicyConfig.filtersConfig
#:     sensitive....piiEntities -> ...piiEntitiesConfig
#:     sensitive....regexes    ->  ...regexesConfig
#:     wordPolicy.words        ->  wordPolicyConfig.wordsConfig
#:     wordPolicy.managedWordLists -> ...managedWordListsConfig
#:     topicPolicy.topics      ->  topicPolicyConfig.topicsConfig
#:
#: Stripping response-only FIELDS was necessary and not sufficient: all 7 guardrails still
#: failed with `ParamValidationError`, because the nested LIST keys differ too. The error
#: names a parameter, not the translation, which is why reading the service model beat
#: another round of guessing.
_CONFIG_KEY_MAP = {
    "filters": "filtersConfig",
    "piiEntities": "piiEntitiesConfig",
    "regexes": "regexesConfig",
    "words": "wordsConfig",
    "managedWordLists": "managedWordListsConfig",
    "topics": "topicsConfig",
    "tier": "tierConfig",
}


def _strip_readonly(obj: Any) -> Any:
    """Translate a `get_guardrail` policy into the `create_guardrail` input shape.

    Does two things, and both are needed:
      1. drops response-only fields a create call rejects;
      2. renames the nested list keys to their `...Config` forms.
    """
    readonly = {
        "guardrailId", "guardrailArn", "version", "status", "createdAt",
        "updatedAt", "inputAction", "outputAction", "inputEnabled", "outputEnabled",
        # TIER IS DROPPED DELIBERATELY. A source guardrail on the STANDARD tier fails with
        # "Can't configure guardrail policy tier. Enable cross-Region inference for your
        # guardrail to use Standard tier" -- an ACCOUNT-LEVEL setting the demo account does
        # not have and that this tool should not silently turn on. Omitting it lets AWS
        # apply its default, which costs the demo nothing: the tier affects detection
        # quality, not whether the guardrail exists or is attached.
        "tier", "tierConfig",
    }
    if isinstance(obj, dict):
        out: Dict[str, Any] = {}
        for k, v in obj.items():
            if k in readonly:
                continue
            cleaned = _strip_readonly(v)
            # AN EMPTY LIST MUST BE OMITTED, NOT SENT. `get_guardrail` returns
            # `"words": []` and `"regexes": []` when a policy has none, while
            # `create_guardrail` declares min length 1 for those members -- so passing the
            # empty list is a ParamValidationError while leaving the key out is fine.
            # This failed 2 of 7 guardrails, and the error named the parameter and its
            # length rather than the rule, which is why it took a full message to see.
            if isinstance(cleaned, list) and not cleaned:
                continue
            out[_CONFIG_KEY_MAP.get(k, k)] = cleaned
        return out
    if isinstance(obj, list):
        return [_strip_readonly(v) for v in obj]
    return obj


# ───────────────────────────── inference profiles ─────────────────────────────


def seed_inference_profiles(session, region: str, payload: Dict[str, Any], apply: bool,
                            target_account: str, target_region: str) -> List[SeedResult]:
    """Application inference profiles, resolving `copyFrom` IN THE TARGET.

    The source ARN is never reused: `modelSource.copyFrom` must name a system profile or
    foundation model that exists in the TARGET account, so the model id is carried and the
    ARN is looked up here. A rehydrated source ARN would point at a profile in the live
    account, which is exactly the cross-account wiring the manifest tokenisation exists to
    prevent.
    """
    out: List[SeedResult] = []
    br = session.client("bedrock", region_name=region)
    try:
        existing = {p["inferenceProfileName"] for p in br.list_inference_profiles(
            typeEquals="APPLICATION", maxResults=100).get("inferenceProfileSummaries", [])}
    except Exception as e:  # noqa: BLE001
        return [_result("inference_profiles", OUTCOME_FAILED, f"{type(e).__name__}: {e}")]

    # ══════════════════════════════════════════════════════════════════════════════════
    # MATCH ON WHAT A SYSTEM PROFILE *WRAPS*, NOT ON ITS OWN ID
    # ══════════════════════════════════════════════════════════════════════════════════
    #
    # A first version keyed `system` by `inferenceProfileId` and looked up the source
    # profile's bare model id. That skipped 17 of 17 profiles and reported "no
    # SYSTEM_DEFINED profile in this account wraps <model>; grant model access first",
    # which I then relayed as "the demo account has no Bedrock model access". BOTH HALVES
    # WERE WRONG:
    #
    #   * model access was fine -- `converse` on `amazon.nova-micro-v1:0` and
    #     `us.anthropic.claude-sonnet-4-6` both returned OK, and 107 SYSTEM_DEFINED
    #     profiles exist;
    #   * the real cause was the lookup. A SYSTEM_DEFINED profile's ID is the
    #     CROSS-REGION form (`us.amazon.nova-pro-v1:0`) while the source profile records
    #     the BARE underlying model (`amazon.nova-pro-v1:0`), so the ids never matched.
    #
    # THAT IS THE SAME `us.`/`global.` ROUTING-PREFIX BUG as the cost-attribution join,
    # arriving in a second place a day later. The lesson that generalises: an id carrying
    # a routing prefix is not the same key space as the model it routes to, and joining
    # them needs the relationship rather than string equality.
    #
    # So the index is built from each system profile's `models[].modelArn` -- what it
    # actually wraps -- which is the semantically correct join and prefix-agnostic.
    # A FOUNDATION MODEL ARN is accepted as a fallback `copyFrom`, which is valid and is
    # the right answer for a model with ON_DEMAND support.
    system: Dict[str, str] = {}
    try:
        token = None
        while True:
            kw: Dict[str, Any] = {"typeEquals": "SYSTEM_DEFINED", "maxResults": 100}
            if token:
                kw["nextToken"] = token
            resp = br.list_inference_profiles(**kw)
            for s in resp.get("inferenceProfileSummaries", []):
                arn = s.get("inferenceProfileArn", "")
                for m in s.get("models", []) or []:
                    wrapped = str(m.get("modelArn") or "").split("/")[-1]
                    if wrapped:
                        # First writer wins, and the list is traversed in AWS's order, so
                        # prefer a deterministic choice: keep the shortest profile id,
                        # which is the plain regional one rather than a variant.
                        prev = system.get(wrapped)
                        if prev is None or len(arn) < len(prev):
                            system[wrapped] = arn
            token = resp.get("nextToken")
            if not token:
                break
    except Exception as e:  # noqa: BLE001
        return [_result("inference_profiles", OUTCOME_FAILED,
                        f"could not list system profiles to copy from: {type(e).__name__}")]

    # Foundation models, as the fallback copyFrom source.
    fm_arns: Dict[str, str] = {}
    try:
        for m in br.list_foundation_models().get("modelSummaries", []):
            if m.get("modelId"):
                fm_arns[m["modelId"]] = m.get("modelArn", "")
    except Exception as e:  # noqa: BLE001
        logger.info("could not list foundation models: %s", e)

    for prof in payload.get("profiles", []):
        name = prof.get("name")
        if not name:
            continue
        if name in existing:
            out.append(_result(name, OUTCOME_FOUND, "profile exists"))
            continue
        models = prof.get("models") or []
        source_arn = next((system[m] for m in models if m in system), None)
        via = "system profile"
        if not source_arn:
            source_arn = next((fm_arns[m] for m in models if m in fm_arns), None)
            via = "foundation model"
        if not source_arn:
            # NAMED, not guessed. A fabricated copyFrom ARN fails at create time with an
            # error that reads like a permissions problem.
            out.append(_result(name, OUTCOME_SKIPPED,
                               f"nothing in this account wraps {models or ['(unknown)']} "
                               f"-- neither a SYSTEM_DEFINED profile nor a listed "
                               f"foundation model"))
            continue
        if not apply:
            out.append(_result(name, OUTCOME_DRY_RUN, f"create from {models[0]} via {via}"))
            continue
        try:
            br.create_inference_profile(
                inferenceProfileName=name,
                description=(prof.get("description") or f"AVA demo profile {name}")[:200],
                modelSource={"copyFrom": source_arn},
                tags=[{"key": "ava:managed", "value": "true"},
                      {"key": "ava:demo-seeded", "value": "true"}],
            )
            out.append(_result(name, OUTCOME_CREATED, f"wraps {models[0]} (via {via})"))
        except Exception as e:  # noqa: BLE001
            out.append(_result(name, OUTCOME_FAILED,
                               f"create_inference_profile: {type(e).__name__}: {e}"))
    return out


# ───────────────────────────── log groups ─────────────────────────────


def seed_log_groups(session, region: str, payload: Dict[str, Any], apply: bool,
                    target_account: str, target_region: str) -> List[SeedResult]:
    """Log groups WITH retention from the start.

    Retention is applied at creation rather than hardened later, because the source
    account's us-west-2 group ran with NO retention policy while holding prompt bodies --
    a finding that needed a separate remediation script. A demo account should not inherit
    that shape.

    `DEFAULT_RETENTION_DAYS` applies when the source group had none, so "never expires"
    is never what the demo account gets.
    """
    DEFAULT_RETENTION_DAYS = 120
    out: List[SeedResult] = []
    logs = session.client("logs", region_name=region)
    for g in payload.get("groups", []):
        name = g["name"]
        try:
            found = any(x["logGroupName"] == name for x in logs.describe_log_groups(
                logGroupNamePrefix=name).get("logGroups", []))
        except Exception as e:  # noqa: BLE001
            out.append(_result(name, OUTCOME_FAILED, f"describe: {type(e).__name__}"))
            continue
        retention = g.get("retentionInDays") or DEFAULT_RETENTION_DAYS
        if found:
            out.append(_result(name, OUTCOME_FOUND, "log group exists"))
            continue
        if not apply:
            out.append(_result(name, OUTCOME_DRY_RUN,
                               f"create with {retention}d retention"))
            continue
        try:
            logs.create_log_group(logGroupName=name,
                                  tags={"ava:demo-seeded": "true"})
            logs.put_retention_policy(logGroupName=name, retentionInDays=retention)
            out.append(_result(name, OUTCOME_CREATED, f"{retention}d retention"))
        except Exception as e:  # noqa: BLE001
            out.append(_result(name, OUTCOME_FAILED, f"create: {type(e).__name__}: {e}"))
    return out


# ───────────────────────────── alarms ─────────────────────────────


def seed_alarms(session, region: str, payload: Dict[str, Any], apply: bool,
                target_account: str, target_region: str) -> List[SeedResult]:
    """Alarms WITHOUT actions, and the absence is reported rather than hidden.

    The source alarm's `AlarmActions` name an SNS topic in the source account that does
    not exist here. Carrying it would fail the create; dropping it silently would leave a
    demo alarm that looks armed and notifies nobody -- which is the shape the source
    account already has one of, recorded as such.
    """
    out: List[SeedResult] = []
    cw = session.client("cloudwatch", region_name=region)
    for a in payload.get("alarms", []):
        name = a["name"]
        try:
            found = bool(cw.describe_alarms(AlarmNames=[name]).get("MetricAlarms"))
        except Exception as e:  # noqa: BLE001
            out.append(_result(name, OUTCOME_FAILED, f"describe: {type(e).__name__}"))
            continue
        if found:
            out.append(_result(name, OUTCOME_FOUND, "alarm exists"))
            continue
        if not apply:
            out.append(_result(name, OUTCOME_DRY_RUN, "create alarm (NO actions)"))
            continue
        try:
            cw.put_metric_alarm(
                AlarmName=name,
                AlarmDescription=(a.get("description") or "")[:1024],
                Namespace=a["namespace"], MetricName=a["metric"],
                Statistic=a.get("statistic", "Sum"), Period=a.get("period", 300),
                Threshold=a.get("threshold", 1.0),
                ComparisonOperator=a.get("comparison", "GreaterThanThreshold"),
                EvaluationPeriods=a.get("evaluation_periods", 1),
                Dimensions=a.get("dimensions", []),
                ActionsEnabled=False,
            )
            out.append(_result(name, OUTCOME_CREATED,
                               "created with ActionsEnabled=False: it NOTIFIES NOBODY, "
                               "because the source SNS topic does not exist here"))
        except Exception as e:  # noqa: BLE001
            out.append(_result(name, OUTCOME_FAILED,
                               f"put_metric_alarm: {type(e).__name__}: {e}"))
    return out


#: Seeder per manifest section key. The section key may carry a `:region` suffix, which
#: `run_seed` strips before dispatch.
SEEDERS = {
    "dynamodb_tables": seed_dynamodb,
    "iam_roles": seed_iam_roles,
    "bedrock_guardrails": seed_guardrails,
    "inference_profiles": seed_inference_profiles,
    "log_groups": seed_log_groups,
    "cloudwatch_alarms": seed_alarms,
}
