#!/usr/bin/env python3
"""Create the AWS Agent Registry and declare the fleet-control metadata schema.

There is no backend bootstrap that does this, despite two comments in the tree having
claimed so for weeks (`core/config.py` and `infrastructure/modules/ecs/main.tf`). This
script is what actually creates the registry. Terraform does not own it either:
`modules/agent_registry` is a null_resource shelling out to the CLI whose only state is
`.registry_arn` on the applying workstation, so a plan from any other machine fails.

    # see what would happen (default)
    python scripts/provision_agent_registry.py --region us-east-1

    # actually create it
    python scripts/provision_agent_registry.py --region us-east-1 --apply

    # prove AWS really enforces the schema we declared
    python scripts/provision_agent_registry.py --region us-east-1 --verify-schema

WHY --region IS MANDATORY AND HAS NO DEFAULT
--------------------------------------------
This host exports `AWS_REGION=us-west-2`, which is NOT one of this project's three region
tiers. Resolving the region from the environment here would have created the registry in
us-west-2: `settings.AGENT_REGISTRY_REGION` evaluates to us-west-2 from a host shell and
to us-east-1 inside the container, from the same code. A wrong-region registry is not a
loud failure - `ListRegistries` returns an empty list, which is indistinguishable from
"no registry yet", so the mistake would survive until someone wondered why records never
appeared. So this script refuses to infer, and additionally refuses to proceed when the
region it was *given* disagrees with an ambient AWS_REGION unless you pass
--ignore-ambient-region, because that disagreement is the exact shape of the accident.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import uuid

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend", "src"))

import boto3  # noqa: E402
from botocore.exceptions import ClientError  # noqa: E402

from services.agent_registry_control_metadata import (  # noqa: E402
    CONTROL_STATE_SCHEMA_VERSION,
    agent_schema_json,
    assert_schema_fits,
)

#: The Organizations service principal for AWS Agent Registry. Taken from the AWS docs
#: (registry-organizations.html, Step 1), not guessed - a wrong principal here is an
#: EnableAWSServiceAccess that succeeds against nothing.
SERVICE_PRINCIPAL = "agent-registry.amazonaws.com"

#: MUST be rejected: `avaKillSwitch` is declared as an Enum and this value is not in it.
#: An invalid enum value is used rather than an undeclared extra key because the API does
#: not permit `additionalProperties: false` in a declared schema (it is not an allowed
#: keyword), so whether an unknown key is rejected is a service behaviour AVA cannot
#: declare - it is probed separately below and reported, not assumed.
NONCOMPLIANT_PROBE = {
    "avaSchemaVersion": CONTROL_STATE_SCHEMA_VERSION,
    "avaKillSwitch": "definitely-not-a-valid-outcome",
}

#: MUST be accepted, so a blanket-reject cannot pass for enforcement. A one-sided probe is
#: the unfailable-gate shape this repo has been bitten by repeatedly: without this control,
#: a registry that rejected EVERYTHING would read as a working schema.
COMPLIANT_PROBE = {
    "avaSchemaVersion": CONTROL_STATE_SCHEMA_VERSION,
    "avaKillSwitch": "planned",
    "avaExecutionRoleShared": False,
}

#: Undeclared key, otherwise valid. Not a pass/fail assertion - the result is REPORTED,
#: because it tells us whether a typo'd governance field lands silently or is caught, and
#: that changes whether AVA may treat COMPLIANT as "the metadata is what we think".
UNKNOWN_KEY_PROBE = {
    "avaSchemaVersion": CONTROL_STATE_SCHEMA_VERSION,
    "avaTypoedFieldName": "whatever",
}


def _client(region: str):
    return boto3.client("agent-registry-control", region_name=region)


def _find_registry(client, name: str):
    """Return the registry dict whose name matches, or None. Paginates properly.

    `ListRegistries` returns a non-null `nextToken` alongside an EMPTY `registries` list on
    page 1 of an empty account - measured 2026-10-28. A `while token:` reader that assumed
    a token implies data would loop on nothing; a reader that stopped at the first empty
    page would miss a registry on page 2. So: follow the token, accumulate, stop on null.
    """
    token = None
    found = []
    while True:
        kwargs = {"maxResults": 50}
        if token:
            kwargs["nextToken"] = token
        resp = client.list_registries(**kwargs)
        found.extend(resp.get("registries") or [])
        token = resp.get("nextToken")
        if not token:
            break
    for r in found:
        if (r.get("name") or "") == name:
            return r
    return None


def _registry_id_of(reg: dict) -> str:
    return reg.get("registryId") or (reg.get("registryArn") or "").rsplit("/", 1)[-1]


def _wait_for_active(client, registry_id: str, timeout_s: int = 180) -> str:
    """Block until the registry leaves CREATING, returning its final status.

    A freshly created registry sits in CREATING for a while and EVERY record write
    against it fails with ConflictException - which says nothing about the schema. There
    is no waiter in botocore for this resource, so poll.
    """
    import time

    deadline = time.time() + timeout_s
    status = ""
    while time.time() < deadline:
        status = client.get_registry(registryId=registry_id).get("status") or ""
        if status != "CREATING":
            return status
        time.sleep(5)
    return status or "UNKNOWN"


def provision(region: str, name: str, apply: bool) -> int:
    assert_schema_fits()
    schema = agent_schema_json()
    client = _client(region)

    existing = _find_registry(client, name)
    if existing:
        rid = _registry_id_of(existing)
        print(f"  registry {name!r} already exists in {region}: {rid}")
        print("  not modifying it. To change the declared schema use UpdateRegistry")
        print("  (AVA's client does not call UpdateRegistry today).")
        print(f"\n  AGENT_REGISTRY_ID={rid}")
        return 0

    print(f"  no registry named {name!r} in {region}")
    print(f"  schema: {len(schema)} chars, AGENT recordType override")
    if not apply:
        print("\n  DRY RUN - nothing was created. Re-run with --apply to create it.")
        return 0

    try:
        resp = client.create_registry(
            name=name,
            description=(
                "AVA governed agent registry. AGENT records carry fleet-control state in "
                "customMetadata, validated against a schema declared on this registry."
            ),
            clientToken=str(uuid.uuid4()),
            customMetadataSchemaConfiguration={
                # Declared as a recordType override rather than defaultSchema: MCP, SKILL
                # and CUSTOM records are not agents and must not be forced to carry
                # fleet-control state. A defaultSchema would make every MCP server
                # NON_COMPLIANT for lacking a `controls` array it has no use for, and a
                # compliance signal that is red for a structural reason is one nobody reads.
                "recordTypeSchemaOverrides": [{"recordType": "AGENT", "schema": schema}],
            },
            tags={"ManagedBy": "AVA", "Purpose": "fleet-control-state"},
        )
    except ClientError as e:
        print(f"  CreateRegistry FAILED: {e.response['Error']['Code']}: "
              f"{e.response['Error']['Message']}")
        return 1

    rid = resp.get("registryId") or _registry_id_of(resp)
    arn = resp.get("registryArn", "")
    print(f"  created: {rid}")
    print("\n  Wire these in (.env for local, ECS task definition for a stamp):")
    print(f"    AGENT_REGISTRY_ID={rid}")
    print(f"    AGENT_REGISTRY_REGION={region}")
    if arn:
        print(f"    AGENT_REGISTRY_ARN={arn}")
    return 0


def verify_schema(region: str, name: str, apply: bool) -> int:
    """Prove AWS enforces the declared schema, in BOTH directions.

    Writes a conforming record (must be COMPLIANT) and a non-conforming one (must be
    NON_COMPLIANT), then deletes both. Without the positive control this would pass
    against a registry that rejected everything.
    """
    client = _client(region)
    reg = _find_registry(client, name)
    if not reg:
        print(f"  no registry named {name!r} in {region}; nothing to verify")
        return 1
    rid = _registry_id_of(reg)

    if not apply:
        print(f"  would write 3 throwaway AGENT records to {rid} and delete them")
        print("  DRY RUN - nothing written. Re-run with --apply.")
        return 0

    # The usable status is READY, not ACTIVE. Verified against the botocore enum:
    # ['CREATING','READY','UPDATING','CREATE_FAILED','UPDATE_FAILED','DELETING',
    # 'DELETE_FAILED'] - there is no ACTIVE. Guessing it cost one run.
    status = _wait_for_active(client, rid)
    if status not in ("READY", "UPDATING"):
        print(f"  registry status is {status!r}, not READY - refusing to probe.")
        print("  Every record write against a CREATING registry fails with")
        print("  ConflictException, which is not a schema verdict. Re-run when READY.")
        return 1
    print("  registry READY; probing schema enforcement in both directions")

    results = {}
    created = []
    try:
        for label, payload, expect in (
            ("compliant", COMPLIANT_PROBE, "COMPLIANT"),
            ("noncompliant", NONCOMPLIANT_PROBE, "NON_COMPLIANT"),
            ("unknown-key", UNKNOWN_KEY_PROBE, "informational"),
        ):
            rec_name = f"ava-schema-probe-{label}-{uuid.uuid4().hex[:8]}"
            try:
                # CreateRegistryRecord returns ONLY {recordArn, status} - there is no
                # recordId in the response, and `recordId` on the read/delete calls is
                # NOT the name: it must match
                # `(arn:...:registry/<id>/record/)?[a-zA-Z0-9]{12}`. Passing the name
                # fails validation. The full ARN is an accepted form, so carry that.
                created_resp = client.create_registry_record(
                    registryId=rid,
                    name=rec_name,
                    recordType="AGENT",
                    descriptors={"custom": {"data": json.dumps({"probe": label})}},
                    customMetadata=payload,
                    clientToken=str(uuid.uuid4()),
                )
                rec_ref = created_resp.get("recordArn") or ""
            except ClientError as e:
                # ONLY a validation error counts as the schema doing its job. The first
                # version of this treated ANY ClientError as "rejected, therefore
                # enforced", which is the unfailable-gate shape: the registry was still
                # CREATING, every write failed with ConflictException, and a spurious
                # ConflictException on the negative probe alone would have been scored as
                # a pass. Anything that is not a validation failure is INCONCLUSIVE and
                # fails the gate rather than flattering it.
                code = e.response["Error"]["Code"]
                if code in ("ValidationException", "InvalidRequestException"):
                    results[label] = f"REJECTED_VALIDATION ({code})"
                else:
                    results[label] = f"INCONCLUSIVE ({code})"
                # Print on this path too. The first version `continue`d straight past the
                # reporting line, so a rejected probe produced no output at all and the
                # verdict appeared to rest on nothing.
                print(f"  {label:14s} -> {results[label]}  (expected {expect})")
                continue
            created.append(rec_ref)
            got = client.get_registry_record(registryId=rid, recordId=rec_ref)
            results[label] = got.get("customMetadataSchemaComplianceStatus") or "ABSENT"
            print(f"  {label:14s} -> {results[label]}  (expected {expect})")
    finally:
        import time as _time

        for rec_ref in created:
            # A record is briefly in CREATING immediately after the write and a delete
            # then fails with ConflictException, orphaning a throwaway probe record in a
            # real registry. Retry rather than leaving litter for someone to find.
            short = rec_ref.rsplit("/", 1)[-1]
            for attempt in range(6):
                try:
                    client.delete_registry_record(registryId=rid, recordId=rec_ref)
                    print(f"  cleaned up {short}")
                    break
                except ClientError as e:
                    code = e.response["Error"]["Code"]
                    if code == "ConflictException" and attempt < 5:
                        _time.sleep(5)
                        continue
                    print(f"  WARNING: could not delete {short}: {code} - "
                          f"delete it by hand")
                    break

    # The positive control must genuinely SUCCEED. A rejection here - for any reason -
    # means the probe proved nothing about the schema.
    ok_pos = results.get("compliant") == "COMPLIANT"
    ok_neg = results.get("noncompliant") == "NON_COMPLIANT" or str(
        results.get("noncompliant", "")
    ).startswith("REJECTED_VALIDATION")
    unknown = results.get("unknown-key")
    print(f"\n  informational - an UNDECLARED field was: {unknown}")
    if unknown == "COMPLIANT":
        print("  i.e. a typo'd governance field is stored and reported COMPLIANT. So")
        print("  COMPLIANT means 'no declared field is wrong', NOT 'the metadata is what")
        print("  AVA thinks it is'. Any surface quoting this status must say so.")

    if ok_pos and ok_neg:
        print("\n  SCHEMA IS ENFORCED: conforming accepted, non-conforming caught.")
        return 0
    print("\n  SCHEMA IS NOT ENFORCED AS DECLARED.")
    print(f"    compliant    -> {results.get('compliant')}")
    print(f"    noncompliant -> {results.get('noncompliant')}")
    print("  Do NOT present customMetadataSchemaComplianceStatus as a verdict until this")
    print("  passes - an unenforced schema makes every record trivially COMPLIANT.")
    return 1


def update_schema(region: str, name: str, apply: bool) -> int:
    """Push the current AGENT schema onto an existing registry.

    An update REPLACES the whole configuration, so this sends the complete schema rather
    than a delta - omitting a field would be an attempt to remove it, which the API
    rejects. Permitted changes are: add a field, add an allowed value to an enum, make an
    optional field required, or move a record-type field into the common attributes.
    Everything else (rename, remove, retype, un-require, drop the schema) is refused, so
    this is not a general-purpose migration tool - it is for additive changes only.
    """
    assert_schema_fits()
    schema = agent_schema_json()
    client = _client(region)
    reg = _find_registry(client, name)
    if not reg:
        print(f"  no registry named {name!r} in {region}")
        return 1
    rid = _registry_id_of(reg)

    got = client.get_registry(registryId=rid)
    cfg = got.get("customMetadataSchemaConfiguration") or {}
    live = ""
    for ov in cfg.get("recordTypeSchemaOverrides") or []:
        if ov.get("recordType") == "AGENT":
            live = ov.get("schema") or ""
    print(f"  registry : {rid}")
    print(f"  live AGENT schema : {len(live)} chars")
    print(f"  new  AGENT schema : {len(schema)} chars")
    if live == schema:
        print("  identical - nothing to do.")
        return 0
    try:
        live_props = set((json.loads(live).get("properties") or {}).keys()) if live else set()
        new_props = set((json.loads(schema).get("properties") or {}).keys())
        added = sorted(new_props - live_props)
        removed = sorted(live_props - new_props)
        print(f"  fields added   : {added or 'none'}")
        print(f"  fields removed : {removed or 'none'}")
        if removed:
            print("  REFUSING: the API cannot remove a declared field. This update would")
            print("  be rejected; the schema is append-only once a registry has one.")
            return 1
    except json.JSONDecodeError:
        print("  (could not diff the live schema; proceeding on the full replace)")

    if not apply:
        print("  DRY RUN - nothing changed. Re-run with --apply.")
        return 0
    try:
        client.update_registry(
            registryId=rid,
            customMetadataSchemaConfiguration={
                "optionalValue": {
                    "recordTypeSchemaOverrides": [
                        {"recordType": "AGENT", "schema": schema}
                    ]
                }
            },
        )
    except ClientError as e:
        print(f"  UpdateRegistry FAILED: {e.response['Error']['Code']}: "
              f"{e.response['Error']['Message']}")
        return 1
    print("  schema updated.")
    return 0


def enable_autodetection(region: str, name: str, apply: bool) -> int:
    """Turn on organization-scoped auto-detection, the ONLY source of provenance.

    `provenance` cannot be written by a caller - CreateRegistryRecord rejects it outright
    with "provenance cannot be set by the caller". It is populated exclusively by
    auto-detection, which creates records named
    `aws-autodetected-<accountId>-<region>-<resourceId>` carrying
    `{relation: DETECTED_FROM, sourceId: <resource ARN>, sourceType: ...}`. So a record
    that can prove which live resource it describes must come from AWS, not from AVA.

    Three preconditions, all checked here rather than assumed, because `enabled=true` is
    documented as "necessary but not sufficient" and a registry whose
    `autoDetection.status` never leaves INACTIVE looks exactly like one with no resources:

      1. Trusted access enabled for `agent-registry.amazonaws.com` in Organizations.
      2. The service-linked role `AWSServiceRoleForAgentRegistry` exists in the
         MANAGEMENT account - required even when a delegated administrator owns the
         registry.
      3. The registry is owned by the management account or a registered delegated
         administrator.

    DEVIATION FROM AWS GUIDANCE, STATED DELIBERATELY: AWS recommends a delegated
    administrator own the registry and explicitly does not recommend the management
    account. This organization contains exactly one account (measured:
    `organizations:ListAccounts` returns 1), so there is no member account to delegate
    to and management-account ownership is forced. In a multi-account estate, register a
    delegated admin with `organizations register-delegated-administrator
    --service-principal agent-registry.amazonaws.com` and create the registry there.
    """
    import boto3 as _b

    org = _b.client("organizations", region_name=region)
    iam = _b.client("iam")
    sts = _b.client("sts")
    client = _client(region)

    acct = sts.get_caller_identity()["Account"]
    try:
        org_info = org.describe_organization()["Organization"]
    except ClientError as e:
        print(f"  cannot read the organization: {e.response['Error']['Code']}")
        return 1
    mgmt = org_info.get("MasterAccountId")
    is_mgmt = mgmt == acct
    print(f"  management account : {'this account' if is_mgmt else '...' + str(mgmt)[-4:]}")
    print(f"  feature set        : {org_info.get('FeatureSet')}")
    if org_info.get("FeatureSet") != "ALL":
        print("  REFUSING: auto-detection requires an organization with ALL features.")
        return 1

    principals = [
        s["ServicePrincipal"]
        for s in org.list_aws_service_access_for_organization().get(
            "EnabledServicePrincipals", []
        )
    ]
    trusted = SERVICE_PRINCIPAL in principals
    slr_exists = True
    try:
        iam.get_role(RoleName="AWSServiceRoleForAgentRegistry")
    except ClientError as e:
        if e.response["Error"]["Code"] in ("NoSuchEntity",):
            slr_exists = False
        else:
            raise
    reg = _find_registry(client, name)
    rid = _registry_id_of(reg) if reg else None
    current = (reg or {}).get("autoDetection") or {}

    print(f"  trusted access     : {'ENABLED' if trusted else 'NOT ENABLED'}")
    print(f"  service-linked role: {'present' if slr_exists else 'ABSENT'}")
    print(f"  registry           : {rid or 'NOT FOUND'}")
    if not rid:
        print("  REFUSING: create the registry first.")
        return 1

    if not apply:
        print("\n  would, in order:")
        if not trusted:
            print(f"    1. organizations:EnableAWSServiceAccess {SERVICE_PRINCIPAL}")
        if not slr_exists:
            print(f"    2. iam:CreateServiceLinkedRole {SERVICE_PRINCIPAL}")
        print(f"    3. UpdateRegistry {rid} autoDetection scope=ORGANIZATION enabled=true")
        print("  DRY RUN - nothing changed. Re-run with --apply.")
        return 0

    if not trusted:
        # boto3 names these asymmetrically: `enable_aws_service_access` /
        # `disable_aws_service_access`, but `list_aws_service_access_FOR_ORGANIZATION`.
        # Mirroring the list name on the enable call is an AttributeError at runtime.
        org.enable_aws_service_access(ServicePrincipal=SERVICE_PRINCIPAL)
        print(f"  enabled trusted access for {SERVICE_PRINCIPAL}")
    if not slr_exists:
        try:
            iam.create_service_linked_role(AWSServiceName=SERVICE_PRINCIPAL)
            print("  created AWSServiceRoleForAgentRegistry")
        except ClientError as e:
            # InvalidInput here commonly means the role already exists under a name this
            # script did not look for. Report rather than abort - the UpdateRegistry below
            # is the real test of whether the preconditions hold.
            print(f"  create_service_linked_role: {e.response['Error']['Code']} "
                  f"(continuing; UpdateRegistry will tell us if this mattered)")

    # Organizations state propagates ASYNCHRONOUSLY after EnableAWSServiceAccess, and
    # until it does UpdateRegistry rejects with "The caller's AWS Organization is not
    # onboarded to auto-detection" - a message that names the step you just completed and
    # so reads like a failure rather than a race. Measured: it failed immediately after a
    # successful enable. Retry rather than making the operator re-run and guess.
    import time as _t

    onboard_deadline = _t.time() + 420
    accepted = False
    last_err = ""
    while _t.time() < onboard_deadline:
        try:
            client.update_registry(
                registryId=rid,
                autoDetectionConfiguration={
                    "optionalValue": {"scope": "ORGANIZATION", "enabled": True}
                },
            )
            accepted = True
            break
        except ClientError as e:
            code = e.response["Error"]["Code"]
            msg = e.response["Error"]["Message"]
            last_err = f"{code}: {msg}"
            if code == "ValidationException" and "not onboarded" in msg:
                print("  waiting for Organizations state to propagate...")
                _t.sleep(20)
                continue
            print(f"  UpdateRegistry FAILED: {last_err}")
            return 1
    if not accepted:
        print(f"  UpdateRegistry never accepted within 7min. Last error: {last_err}")
        return 1
    print("  UpdateRegistry accepted autoDetection scope=ORGANIZATION enabled=true")

    # The setting and the STATUS are different fields and the doc is explicit that
    # enabled=true alone does not activate. Poll the status rather than reporting success
    # from the accepted write - that is the difference between "requested" and "running".
    import time as _t

    deadline = _t.time() + 300
    status = ""
    while _t.time() < deadline:
        got = client.get_registry(registryId=rid)
        ad = got.get("autoDetection") or {}
        status = ad.get("status") or ""
        if status and status != "INACTIVE":
            break
        _t.sleep(10)
    print(f"  autoDetection.status: {status or 'UNKNOWN'}")
    if status != "ACTIVE":
        print("  NOT ACTIVE yet. Preconditions propagate asynchronously; re-check with")
        print(f"  --autodetection-status. statusReason: "
              f"{((client.get_registry(registryId=rid).get('autoDetection') or {}).get('statusReason'))}")
        return 1
    print("\n  ACTIVE. Initial discovery of pre-existing resources can take up to 20")
    print("  minutes; records appear named aws-autodetected-<acct>-<region>-<resourceId>.")
    return 0


def autodetection_status(region: str, name: str) -> int:
    client = _client(region)
    reg = _find_registry(client, name)
    if not reg:
        print(f"  no registry named {name!r} in {region}")
        return 1
    rid = _registry_id_of(reg)
    got = client.get_registry(registryId=rid)
    ad = got.get("autoDetection") or {}
    print(f"  registry status     : {got.get('status')}")
    print(f"  autoDetection       : {json.dumps(ad.get('configuration') or {})}")
    print(f"  autoDetection.status: {ad.get('status')}")
    if ad.get("statusReason"):
        print(f"  statusReason        : {ad.get('statusReason')}")
    recs = []
    token = None
    while True:
        kw = {"registryId": rid, "maxResults": 50}
        if token:
            kw["nextToken"] = token
        r = client.list_registry_records(**kw)
        recs.extend(r.get("registryRecords") or [])
        token = r.get("nextToken")
        if not token:
            break
    auto = [r for r in recs if (r.get("name") or "").startswith("aws-autodetected-")]
    print(f"  records             : {len(recs)} total, {len(auto)} auto-detected")
    for r in auto[:40]:
        prov = r.get("provenanceSummaryList") or []
        src = (prov[0].get("sourceId") if prov else "") or ""
        print(f"    {r.get('recordId')} {r.get('status'):10s} "
              f"{r.get('customMetadataSchemaComplianceStatus') or '-':14s} "
              f"src=...{src[-44:]}")
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--region", required=True, help="REQUIRED. No default, deliberately.")
    p.add_argument("--name", default=os.getenv("AGENT_REGISTRY_NAME", "AVA"))
    p.add_argument("--apply", action="store_true", help="Actually write. Default is a dry run.")
    p.add_argument("--verify-schema", action="store_true",
                   help="Probe that AWS enforces the declared schema in both directions.")
    p.add_argument("--enable-autodetection", action="store_true",
                   help="Enable org trusted access + registry auto-detection (the only "
                        "source of provenance).")
    p.add_argument("--autodetection-status", action="store_true",
                   help="Report auto-detection status and list auto-detected records.")
    p.add_argument("--update-schema", action="store_true",
                   help="Push the current AGENT schema (additive changes only).")
    p.add_argument("--ignore-ambient-region", action="store_true",
                   help="Proceed even when AWS_REGION disagrees with --region.")
    args = p.parse_args()

    ambient = (os.getenv("AWS_REGION") or os.getenv("AWS_DEFAULT_REGION") or "").strip()
    if ambient and ambient != args.region and not args.ignore_ambient_region:
        print(f"REFUSING: AWS_REGION={ambient!r} but --region={args.region!r}.")
        print("This host is known to export an AWS_REGION that is not one of this")
        print("project's region tiers, and a wrong-region registry read returns an empty")
        print("list rather than an error. Confirm which you mean, then pass")
        print("--ignore-ambient-region (the explicit --region always wins the API call).")
        return 2

    # ASCII only: this console is cp1252 and a '·' renders as a replacement char.
    print(f"\n== Agent Registry | {args.name} | {args.region} ==")
    if args.autodetection_status:
        return autodetection_status(args.region, args.name)
    if args.update_schema:
        return update_schema(args.region, args.name, args.apply)
    if args.enable_autodetection:
        return enable_autodetection(args.region, args.name, args.apply)
    if args.verify_schema:
        return verify_schema(args.region, args.name, args.apply)
    return provision(args.region, args.name, args.apply)


if __name__ == "__main__":
    sys.exit(main())
