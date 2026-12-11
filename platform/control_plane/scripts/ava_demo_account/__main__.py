"""Populate an AVA demo AWS account from the live one.

    # 1. read the live account (READ-ONLY, safe to run any time)
    python -m ava_demo_account export --source-profile default \
        --out .demo-manifest.json

    # 2. see what the demo account already has, CHANGING NOTHING
    python -m ava_demo_account discover --target-profile ava-demo \
        --confirm-target-account 123456789012

    # 3. create what is missing (dry run first; --apply to act)
    python -m ava_demo_account seed --manifest .demo-manifest.json \
        --target-profile ava-demo --confirm-target-account 123456789012

    # 4. generate REAL traffic so the time-series surfaces are genuinely live
    python -m ava_demo_account activity --target-profile ava-demo \
        --confirm-target-account 123456789012 --budget-usd 5

    # 5. ask AVA's OWN probes what is live in the demo account
    python -m ava_demo_account verify --target-profile ava-demo \
        --confirm-target-account 123456789012

NO FLAG TAKES AN ACCESS KEY. Only `--source-profile` / `--target-profile`, because a key
pasted into a shell lands in history, in transcripts and in any log that echoes the
command, and then has to be rotated. Configure the profile with `aws configure --profile
ava-demo`, or `aws login` for SSO.

THREE THINGS THIS TOOL CANNOT GIVE THE DEMO ACCOUNT, verified against the AWS docs
2026-11-18 rather than assumed. `resources.REGISTRY` carries the full reasoning:

  * COST EXPLORER has no write API, cannot be enabled via API, and lags ~24h. `activity`
    generates real spend instead — budget for a 24-72h lead time before a demo.
  * INVOCATION HISTORY older than 14 days cannot be written (`PutLogEvents` rejects it).
  * METRIC points 24h+ old take at least 48h to become queryable.

Fabricating any of them would put invented numbers under a Live badge, which is the exact
defect the Govern branch was built to remove.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

if __package__ in (None, ""):  # allow `python __main__.py` as well as `-m`
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from ava_demo_account import (access, enable_services, export_live, guards,
                                  manifest, resources, seeders)
else:
    from . import (access, enable_services, export_live, guards, manifest, resources,
                   seeders)

#: Regions the demo estate spans. Both, because the source account's own split taught the
#: lesson: reading one region reported 97% of a bill as unattributable while the records
#: sat in the other.
DEFAULT_REGIONS = ["us-east-1", "us-west-2"]
#: Where AVA's DynamoDB tables live (tier 1, the control plane).
#: Corrected 2026-12-08: this was "us-east-2", commented "which is NOT the govern region on
#: this deployment". Both halves were wrong about the DEPLOYED control plane, which reads
#: us-east-1 - measured 2026-12-07 from task definition ava-cp-dev-110193-task:28 (all 4
#: running tasks on that revision set AWS_REGION=us-east-1 and AWS_DEFAULT_REGION=us-east-1);
#: not independently re-verified here. Both Terraform roots also default aws_region to
#: us-east-1 (infrastructure/variables.tf:4, environments/dev/variables.tf:59, read
#: 2026-12-08), so tier 1 and the govern region coincide at us-east-1 on this deployment.
#: us-east-2 is the local-compose region only - pass `--table-region us-east-2` to export a
#: local stack's tables. The two regions' copies have diverged and nothing reconciles them,
#: so this default picks the copy the deployed app serves.
DEFAULT_TABLE_REGION = "us-east-1"


def _print_identity(label: str, ident: guards.AccountIdentity) -> None:
    print(f"  {label:8s} profile={ident.profile!r} account={ident.masked_account} "
          f"region={ident.region}")
    print(f"           as {ident.arn.split(':')[-1]}")


def cmd_export(args) -> int:
    """READ-ONLY. There is no --apply here and no code path that writes."""
    source, _ = guards.preflight(
        args.source_profile, None, args.regions[0], args.regions[0], None,
        require_target=False)
    print("EXPORT (read-only)")
    _print_identity("source", source)

    import boto3
    session = boto3.Session(profile_name=args.source_profile) if args.source_profile \
        else boto3.Session()
    m = export_live.run_export(session, args.regions, args.table_region, source.account_id)

    out = Path(args.out)
    manifest.write_manifest(out, m, source.account_id)
    print(f"\nwrote {out} ({out.stat().st_size:,} bytes)")
    print("  sections:")
    for key, val in sorted(m.sections.items()):
        n = (val.get("item_count") if isinstance(val, dict) else None)
        if isinstance(val, dict):
            for list_key in ("tables", "guardrails", "profiles", "groups", "roles", "alarms"):
                if list_key in val:
                    n = len(val[list_key])
                    break
        print(f"    {key:44s} {n if n is not None else ''}")
    if m.gaps:
        print(f"  gaps ({len(m.gaps)}) — NAMED, not silently absent:")
        for g in m.gaps:
            print(f"    {g['section']:30s} {g['reason'][:88]}")
    print(f"\n  The source account id is NOT in this file: it is tokenised as "
          f"{manifest.SRC_ACCOUNT_TOKEN}. The writer refuses if it survived anywhere, or "
          f"if ANY account id appears in an ARN account field or an account-id key. A "
          f"12-digit run inside a resource NAME is not an account id and is allowed.")
    return 0


def cmd_plan(args) -> int:
    """What this tool can and cannot give the demo account. Touches no account at all."""
    resources.assert_registry_is_consistent()
    rep = [k for k in resources.REGISTRY if k.replicable]
    imp = [k for k in resources.REGISTRY if not k.replicable]
    print(f"REPLICABLE ({len(rep)} kinds)")
    for k in rep:
        print(f"  {k.key}")
        print(f"      powers : {k.powers[:100]}")
        if k.manual_prereq:
            print(f"      MANUAL : {k.manual_prereq}")
    print(f"\nCANNOT BE REPLICATED ({len(imp)} kinds) — each with the reason")
    for k in imp:
        print(f"  {k.key}")
        print(f"      why    : {k.reason[:160]}")
        if k.manual_prereq:
            print(f"      MANUAL : {k.manual_prereq}")
    print(f"\n{len(resources.NOT_NEEDED)} AWS services the backend calls need nothing "
          f"seeded; run the registry coverage test to see why for each.")
    return 0


def _run_seed(args, apply: bool) -> int:
    """ONE implementation for both `discover` and `seed`.

    `discover` is this with `--apply` off. A second code path that describes the first is
    how a dry run comes to disagree with the act it previews, so there is only one.
    """
    import boto3

    label = "SEED (APPLYING)" if apply else "DISCOVER (read-only, changes nothing)"
    # A read-only discover still demands the confirmation: it is the run where an operator
    # learns which account they are pointed at, and getting that wrong here means the
    # subsequent --apply is aimed wrong too.
    _source, target = guards.preflight(
        args.source_profile, args.target_profile, args.regions[0], args.regions[0],
        args.confirm_target_account, require_target=True)
    print(label)
    _print_identity("target", target)
    if apply:
        guards.assert_writes_allowed(apply, "seeding the demo account")

    m = manifest.read_manifest(Path(args.manifest))
    print(f"  manifest {args.manifest} exported {m.exported_at} from "
          f"{m.source_account_masked}")

    session = boto3.Session(profile_name=args.target_profile)
    totals: dict = {}
    for section_key, payload in sorted(m.sections.items()):
        kind, _, region = section_key.partition(":")
        seeder = seeders.SEEDERS.get(kind)
        if not seeder:
            continue
        use_region = region or (args.table_region if kind == "dynamodb_tables"
                                else args.regions[0])
        print(f"\n  [{kind}] region={use_region}")
        try:
            results = seeder(session, use_region, payload, apply,
                             target.account_id, use_region)
        except Exception as e:  # noqa: BLE001
            print(f"    FAILED: {type(e).__name__}: {e}")
            totals["failed"] = totals.get("failed", 0) + 1
            continue
        for r in results:
            totals[r.outcome] = totals.get(r.outcome, 0) + 1
            print(f"    {r.outcome:13s} {r.kind[:46]:46s} {r.detail[:70]}")

    print("\n  OUTCOMES: " + ", ".join(f"{k}={v}" for k, v in sorted(totals.items())))
    impossible = [k for k in resources.REGISTRY if not k.replicable]
    print(f"\n  {len(impossible)} kind(s) are NOT seeded here and cannot be — run `plan` "
          f"for the reason on each. The big three: Cost Explorer has no write API, "
          f"invocation history older than 14 days cannot be written, and backdated "
          f"metrics take 48h to become queryable.")
    if not apply:
        print("\n  Nothing was changed. Re-run as `seed ... --apply` to act.")
    return 0


def cmd_discover(args) -> int:
    return _run_seed(args, apply=False)


def cmd_seed(args) -> int:
    return _run_seed(args, apply=args.apply)


def cmd_access(args) -> int:
    """Deploy AVA's IAM role into the demo account and PROVE the grants."""
    import boto3

    _source, target = guards.preflight(
        args.source_profile, args.target_profile, args.regions[0], args.regions[0],
        args.confirm_target_account, require_target=True)
    print("ACCESS" + (" (APPLYING)" if args.apply else " (read-only)"))
    _print_identity("target", target)

    tpl_path = (Path(__file__).resolve().parents[2] / "infrastructure" / "iam"
                / "ava-govern-role.yaml")
    if not tpl_path.exists():
        print(f"  template not found at {tpl_path}")
        return 2
    body = tpl_path.read_text(encoding="utf-8")
    actions = access.declared_actions(tpl_path)
    print(f"  template declares {len(actions)} action(s) across "
          f"{len({a.split(':')[0] for a in actions})} service(s)")

    session = boto3.Session(profile_name=args.target_profile)
    cfn = session.client("cloudformation", region_name=args.regions[0])
    iam = session.client("iam")

    # THE TEMPLATE IS 114 KB AGAINST A 51,200-BYTE `TemplateBody` CAP, so it must go via
    # S3. See the block comment in `access.py`: this is the SECOND time this file has been
    # undeployable by the obvious path while its stack read CREATE_COMPLETE.
    size = len(body.encode("utf-8"))
    oversized = size > access.TEMPLATE_BODY_MAX
    print(f"  template size: {size:,} bytes "
          f"({'OVER' if oversized else 'within'} the {access.TEMPLATE_BODY_MAX:,}-byte "
          f"TemplateBody cap)")
    template_url = None
    if oversized:
        template_url, note = access.stage_template(
            session, args.regions[0], target.account_id, body, args.apply)
        print(f"  staging: {note}")

    # VALIDATE FIRST, so a broken template fails legibly rather than on demo day.
    err = access.validate_template(cfn, body, template_url)
    print(f"  template validates: {'YES' if not err else 'NO - ' + err[:160]}")
    if err:
        return 2

    # ── THE PARAMETERS THAT DECIDE WHAT THE DEMO CAN SHOW ──
    #
    # The template has nine feature flags. Measured 2026-11-18: eight default to 'true'
    # and ONLY `EnableWriteActions` defaults to 'false'. That single default is why a
    # first deploy showed 10 actions as not granted -- `bedrock:CreateInferenceProfile`,
    # `bedrock:CreateEvaluationJob`, `cloudwatch:PutMetricAlarm`, `budgets:CreateBudget`
    # and friends all live in the `AVAGovernWriteActions` managed policy, which carries
    # `Condition: UseWriteActions` and is therefore NOT CREATED at all by default.
    #
    # Every act surface this platform has depends on that policy: the deny-plan apply arm,
    # the EOL-alarm apply arm, inference-profile provisioning, the guardrail spot check.
    # A demo of AVA's *capabilities* with writes off would show each of them correctly
    # reporting access_denied -- honest, and not the demo anyone wants.
    #
    # So `--enable-writes` defaults ON here, and the default is stated in the output
    # rather than buried: this is a demo-account tool, and the opposite default belongs in
    # a customer's production deploy.
    params = [
        {"ParameterKey": "ComputeType", "ParameterValue": args.compute_type},
        {"ParameterKey": "EnableWriteActions",
         "ParameterValue": "false" if args.no_writes else "true"},
    ]
    if args.trust_principal:
        # WHO MAY ASSUME THE ROLE. Without this the trust policy admits only the compute
        # service principal for `ComputeType`, so an AVA running anywhere else -- a laptop,
        # a container against local creds -- cannot assume it and every client build
        # raises. `aws_clients` is explicit that it refuses rather than degrading, which
        # makes the failure loud; it does not make it self-explanatory.
        params.append({"ParameterKey": "TrustedPrincipalArns",
                       "ParameterValue": args.trust_principal})
    print("  parameters: " + ", ".join(
        f"{p['ParameterKey']}={p['ParameterValue'][:40]}" for p in params))
    if not args.trust_principal:
        print("    NOTE: TrustedPrincipalArns not set, so only the "
              f"{args.compute_type} service principal may assume this role. Pass "
              "--trust-principal <arn> for an AVA running elsewhere.")

    status = access.stack_status(cfn, access.STACK_NAME)
    print(f"  stack {access.STACK_NAME}: {status or 'DOES NOT EXIST'}")

    common_kwargs: dict = {
        "StackName": access.STACK_NAME,
        "Capabilities": ["CAPABILITY_NAMED_IAM", "CAPABILITY_IAM"],
        "Parameters": params,
    }
    if template_url:
        common_kwargs["TemplateURL"] = template_url
    else:
        common_kwargs["TemplateBody"] = body

    if args.apply and status is None:
        print("  creating stack...")
        cfn.create_stack(**common_kwargs)
        cfn.get_waiter("stack_create_complete").wait(
            StackName=access.STACK_NAME,
            WaiterConfig={"Delay": 10, "MaxAttempts": 90})
        print("  created")
    elif args.apply:
        print("  updating stack...")
        try:
            cfn.update_stack(**common_kwargs)
            cfn.get_waiter("stack_update_complete").wait(
                StackName=access.STACK_NAME,
                WaiterConfig={"Delay": 10, "MaxAttempts": 90})
            print("  updated")
        except Exception as e:  # noqa: BLE001
            if "No updates are to be performed" in str(e):
                print("  already up to date")
            else:
                print(f"  update FAILED: {type(e).__name__}: {e}")
                return 2
    elif status is None:
        print("  WOULD CREATE the stack (re-run with --apply)")
        return 0

    role_arn = access.deployed_role_arn(cfn, access.STACK_NAME)
    if not role_arn:
        print("  stack has no RoleArn output; cannot verify grants")
        return 2
    print(f"  role: {role_arn.split('/')[-1]}")
    print()
    res_map = access.action_facts(tpl_path)
    report = access.simulate_grants(iam, role_arn, actions, res_map)
    print(access.render_report(report, role_arn))
    print("\n  Set AVA_GOVERN_ROLE_ARN to this role for the deployed instance to assume "
          "it. `aws_clients` raises rather than degrading when assumption fails, so a "
          "misconfiguration is loud rather than silent.")
    return 0


def cmd_enable(args) -> int:
    """Enable the AWS services AVA reads. Cheapest-first; costs are stated per service."""
    import boto3

    _source, target = guards.preflight(
        args.source_profile, args.target_profile, args.regions[0], args.regions[0],
        args.confirm_target_account, require_target=True)
    print("ENABLE SERVICES" + (" (APPLYING)" if args.apply else " (dry run)"))
    _print_identity("target", target)
    print("  THESE COST MONEY and the bands differ by orders of magnitude -- see the "
          "module docstring in enable_services.py for what each one bills on.")

    session = boto3.Session(profile_name=args.target_profile)
    for region in args.regions:
        print(f"\n  [{region}]")
        for r in enable_services.run(session, region, args.apply, args.only):
            print(f"    {r.outcome:16s} {r.cost_band:9s} {r.service:16s} {r.detail[:78]}")
    if not args.apply:
        print("\n  Nothing was enabled. Re-run with --apply.")
    return 0


def cmd_not_ready(args) -> int:
    print(f"`{args.command}` is not implemented yet. "
          f"`export`, `plan`, `discover`, `seed` and `access` are.")
    return 2


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="ava_demo_account",
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = p.add_subparsers(dest="command", required=True)

    def common(sp, target=False):
        sp.add_argument("--source-profile", default=None,
                        help="named AWS profile for the LIVE account (never a key)")
        sp.add_argument("--regions", nargs="+", default=DEFAULT_REGIONS)
        sp.add_argument("--table-region", default=DEFAULT_TABLE_REGION,
                        help="where AVA's DynamoDB tables live (differs from the govern "
                             "region on this deployment)")
        if target:
            sp.add_argument("--target-profile", required=True,
                            help="named AWS profile for the DEMO account (never a key)")
            sp.add_argument("--confirm-target-account", required=False, default=None,
                            help="the target's account id, typed out. Required, so a "
                                 "mistyped profile cannot become the account written to.")
            sp.add_argument("--apply", action="store_true",
                            help="actually act. Dry run is the default.")

    e = sub.add_parser("export", help="read the live account into a manifest (READ-ONLY)")
    common(e)
    e.add_argument("--out", default=".demo-manifest.json")
    e.set_defaults(func=cmd_export)

    pl = sub.add_parser("plan", help="what can and cannot be replicated (no AWS calls)")
    pl.set_defaults(func=cmd_plan)

    d = sub.add_parser("discover", help="what the demo account already has (READ-ONLY)")
    common(d, target=True)
    d.add_argument("--manifest", default=".demo-manifest.json")
    d.set_defaults(func=cmd_discover)

    sd = sub.add_parser("seed", help="create what is missing in the demo account")
    common(sd, target=True)
    sd.add_argument("--manifest", default=".demo-manifest.json")
    sd.set_defaults(func=cmd_seed)

    ac = sub.add_parser("access", help="deploy AVA's IAM role and PROVE every grant")
    common(ac, target=True)
    ac.add_argument("--compute-type", default="ecs",
                    choices=["ecs", "eks", "ec2", "lambda", "apprunner"])
    ac.add_argument("--no-writes", action="store_true",
                    help="leave EnableWriteActions=false. Default is TRUE for a demo "
                         "account, because every act surface depends on it; the template's "
                         "own default is false, which is right for production.")
    ac.add_argument("--trust-principal", default=None,
                    help="ARN allowed to assume the role, for an AVA not running on the "
                         "--compute-type service principal (a laptop, for instance).")
    ac.set_defaults(func=cmd_access)

    en = sub.add_parser("enable", help="enable the AWS services AVA reads (COSTS MONEY)")
    common(en, target=True)
    en.add_argument("--only", nargs="+", default=None,
                    help="limit to these services, e.g. --only access-analyzer securityhub")
    en.set_defaults(func=cmd_enable)

    for name, helptext in (
        ("activity", "generate REAL traffic so time-series surfaces are live"),
        ("verify", "ask AVA's own probes what is live in the demo account"),
    ):
        s = sub.add_parser(name, help=helptext)
        common(s, target=True)
        s.add_argument("--manifest", default=".demo-manifest.json")
        s.add_argument("--budget-usd", type=float, default=5.0)
        s.set_defaults(func=cmd_not_ready)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except guards.GuardFailure as e:
        print(f"\n{e}", file=sys.stderr)
        return 3


if __name__ == "__main__":
    sys.exit(main())
