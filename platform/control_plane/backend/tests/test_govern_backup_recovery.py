"""A backup PLAN, a RECOVERY POINT and a TESTED RESTORE are three different claims.

The defect this pins: AVA has no containment primitive beyond the kill switch and no
restore evidence of any kind, so the first thing a recovery read can do wrong is let the
weakest available fact stand in for the strongest. Specifically:

  * a plan existing is CONFIGURATION, and a plan with no selection covers nothing;
  * a recovery point is EVIDENCE a backup really happened;
  * only a COMPLETED restore job is evidence the data comes back.

And the question that decides whether any of it is AI evidence at all: does the plan cover
anything AVA governs? A backup plan protecting unrelated infrastructure is not AI recovery
evidence, and the measurement must say so rather than report a healthy-looking plan count.

Two traps are pinned because both are live states on the reference account:

  * a restore TESTING plan can exist, carry a cron schedule and report a
    `LastExecutionTime` of today while holding ZERO selections - so it tested nothing.
    `test_a_testing_plan_with_no_selections_is_not_a_passing_test`.
  * AWS Backup's own `GetSupportedResourceTypes` contains no Bedrock, AgentCore or
    SageMaker type, so the coverage gap is STRUCTURAL rather than incidental - no plan
    change could close it. `test_unsupported_ai_types_make_the_gap_structural`.

── FIXTURE-SHAPE TRAP ───────────────────────────────────────────────────────────────────

Stubber validates every fixture against the real response shape, so a member the service
model marks required fails the TEST with ParamValidationError even when nothing in the
code reads it. That reads like a code bug and is not one. Verified against botocore
1.43.108: none of the `backup` list operations used here marks a response member
required, which is why these fixtures are minimal - but `ListBackupVaults` DOES return
`Locked` and `NumberOfRecoveryPoints` per vault, so the lock posture needs no per-vault
describe fan-out and none is stubbed.

Account id is always the literal `123456789012`; `test_no_account_id_or_resource_arn_
reaches_the_response` asserts it does not survive into the response.
"""

from datetime import datetime, timedelta, timezone

import boto3
from botocore.stub import Stubber

from services.govern_backup_recovery_service import GovernBackupRecoveryService

ACCOUNT = "123456789012"
NOW = datetime.now(timezone.utc)
PLAN_ID = "11111111-2222-3333-4444-555555555555"
SELECTION_ID = "66666666-7777-8888-9999-000000000000"

# The 19 types AWS Backup actually supports, measured live 2026-10-23. None is an AI type.
SUPPORTED_TYPES = [
    "DynamoDB", "EBS", "RDS", "Storage Gateway", "EFS", "Aurora", "Redshift",
    "DocumentDB", "Neptune", "EC2", "FSx", "VirtualMachine", "SAP HANA on Amazon EC2",
    "S3", "Timestream", "CloudFormation", "Redshift Serverless", "DSQL", "EKS",
]


def _client():
    return boto3.client(
        "backup",
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(backup=None, agents=None, fleet_live=True):
    """Build the service with the backup client and the fleet read stubbed.

    Client injected by instance-attribute override (the house pattern). The factory takes
    a region, so the lambda must accept and ignore one.
    """
    svc = GovernBackupRecoveryService(region="us-east-1")
    if backup is not None:
        svc._backup = lambda region: backup
    if agents is not None or not fleet_live:
        if fleet_live:
            ids = {(a.get("id") or "").split("-", 1)[-1] for a in agents or []}
            svc._fleet_resource_ids = lambda: (len(agents or []), ids, None)
        else:
            svc._fleet_resource_ids = lambda: (None, None, "fleet unreadable")
    return svc


def _plan(name="EC2-Daily-Default"):
    return {
        "BackupPlanId": PLAN_ID,
        "BackupPlanArn": f"arn:aws:backup:us-east-1:{ACCOUNT}:backup-plan:{PLAN_ID}",
        "BackupPlanName": name,
        "CreationDate": NOW - timedelta(days=200),
        "LastExecutionDate": NOW - timedelta(hours=3),
    }


def _vault(name="Default", recovery_points=70, locked=False):
    return {
        "BackupVaultName": name,
        "BackupVaultArn": f"arn:aws:backup:us-east-1:{ACCOUNT}:backup-vault:{name}",
        "NumberOfRecoveryPoints": recovery_points,
        "Locked": locked,
        "CreationDate": NOW - timedelta(days=200),
    }


def _protected(resource_arn=None, rtype="EC2", hours_ago=3):
    return {
        "ResourceArn": resource_arn or f"arn:aws:ec2:us-east-1:{ACCOUNT}:instance/i-0abc123def456789a",
        "ResourceType": rtype,
        "LastBackupTime": NOW - timedelta(hours=hours_ago),
        "LastBackupVaultArn": f"arn:aws:backup:us-east-1:{ACCOUNT}:backup-vault:Default",
    }


def _stub_full_read(
    b,
    plans=None,
    selection_resources=None,
    vaults=None,
    protected=None,
    restore_jobs=None,
    testing_plans=None,
    testing_selections=None,
    supported_types=None,
):
    """Every read `_read_region` issues, in the order it issues them.

    The order is load-bearing and will be the first thing to break if the sub-reads in
    `_read_region` are reordered: plans -> (per plan: selections -> get_backup_selection)
    -> vaults -> protected -> restore jobs -> testing plans -> (per plan: testing
    selections) -> supported types.
    """
    plans = [_plan()] if plans is None else plans
    b.add_response("list_backup_plans", {"BackupPlansList": plans})
    for _ in plans:
        b.add_response(
            "list_backup_selections",
            {
                "BackupSelectionsList": [
                    {"SelectionId": SELECTION_ID, "SelectionName": "EC2", "BackupPlanId": PLAN_ID}
                ]
            },
        )
        b.add_response(
            "get_backup_selection",
            {
                "BackupSelection": {
                    "SelectionName": "EC2",
                    "IamRoleArn": f"arn:aws:iam::{ACCOUNT}:role/service-role/AWSBackupDefaultServiceRole",
                    "Resources": (
                        ["arn:aws:ec2:*:*:instance/*"]
                        if selection_resources is None
                        else selection_resources
                    ),
                    "ListOfTags": [],
                }
            },
        )
    b.add_response("list_backup_vaults", {"BackupVaultList": [_vault()] if vaults is None else vaults})
    b.add_response(
        "list_protected_resources",
        {"Results": [_protected()] if protected is None else protected},
    )
    b.add_response("list_restore_jobs", {"RestoreJobs": restore_jobs or []})
    tplans = testing_plans if testing_plans is not None else []
    b.add_response("list_restore_testing_plans", {"RestoreTestingPlans": tplans})
    for idx, _ in enumerate(tplans):
        sels = (testing_selections or [[]])[idx] if testing_selections else []
        b.add_response("list_restore_testing_selections", {"RestoreTestingSelections": sels})
    b.add_response(
        "get_supported_resource_types",
        {"ResourceTypes": SUPPORTED_TYPES if supported_types is None else supported_types},
    )


# ---------------------------------------------------------------------------
# the three evidence levels stay distinct
# ---------------------------------------------------------------------------


def test_the_three_evidence_levels_are_reported_as_three_separate_claims():
    """A plan, a recovery point and a tested restore must not collapse into one sentence."""
    b = Stubber(c := _client())
    _stub_full_read(b)

    with b:
        result = _service(backup=c, agents=[{"id": "agentcore-rt1"}])._fetch_recovery_evidence()

    assert result.live is True
    assert result.limbs_measured == 4
    assert result.limbs_total == 4

    assert result.configuration.measured is True
    assert result.configuration.plans_total == 1
    assert result.configuration.selection_services == ["ec2"]

    assert result.recovery_points.measured is True
    assert result.recovery_points.recovery_points_total == 70
    assert result.recovery_points.protected_resources_total == 1

    assert result.restore_tests.measured is True
    assert result.restore_tests.restore_jobs_total == 0
    assert result.restore_tests.restore_jobs_completed == 0

    joined = " ".join(result.establishes)
    assert "CONFIGURATION:" in joined
    assert "EVIDENCE OF A BACKUP:" in joined
    assert "TESTED RESTORE:" in joined
    # And the negative list keeps the strongest claim off the table.
    negatives = " ".join(result.does_not_establish)
    assert "NOT a tested recovery of the AI estate" in negatives
    assert "NOT an RTO or an RPO" in negatives
    assert "NOT a proven restore" in negatives     # zero completed restore jobs
    assert "NOT a containment primitive" in negatives


def test_zero_recovery_points_is_a_measured_zero_not_a_failure_to_look():
    """A plan that never ran is a finding, and the limb must still be measured."""
    b = Stubber(c := _client())
    _stub_full_read(b, vaults=[_vault(recovery_points=0)], protected=[])

    with b:
        result = _service(backup=c, agents=[])._fetch_recovery_evidence()

    assert result.recovery_points.measured is True          # measured, not degraded
    assert result.recovery_points.recovery_points_total == 0
    assert result.recovery_points.protected_resources_total == 0
    assert result.recovery_points.newest_backup_age_hours is None
    assert "measured zero" in (result.recovery_points.note or "")


def test_an_unreadable_backup_api_is_unmeasured_not_an_unprotected_account():
    """A denial must never render as "nothing is backed up"."""
    b = Stubber(c := _client())
    for op in (
        "list_backup_plans",
        "list_backup_vaults",
        "list_protected_resources",
        "list_restore_jobs",
        "list_restore_testing_plans",
        "get_supported_resource_types",
    ):
        b.add_client_error(op, service_error_code="AccessDeniedException")

    with b:
        result = _service(backup=c, agents=[])._fetch_recovery_evidence()

    assert result.live is False
    assert result.limbs_measured == 0
    assert result.configuration.measured is False
    assert result.configuration.plans_total is None             # None, never 0
    assert result.recovery_points.recovery_points_total is None
    assert result.restore_tests.restore_jobs_total is None
    assert result.ai_coverage.structurally_impossible is None   # never asserted from a failed read
    assert "UNMEASURED" in (result.configuration.note or "")
    assert result.establishes == []


def test_a_plan_with_no_selection_covers_nothing_and_says_so():
    b = Stubber(c := _client())
    b.add_response("list_backup_plans", {"BackupPlansList": [_plan()]})
    b.add_response("list_backup_selections", {"BackupSelectionsList": []})
    b.add_response("list_backup_vaults", {"BackupVaultList": [_vault()]})
    b.add_response("list_protected_resources", {"Results": []})
    b.add_response("list_restore_jobs", {"RestoreJobs": []})
    b.add_response("list_restore_testing_plans", {"RestoreTestingPlans": []})
    b.add_response("get_supported_resource_types", {"ResourceTypes": SUPPORTED_TYPES})

    with b:
        result = _service(backup=c, agents=[])._fetch_recovery_evidence()

    assert result.configuration.measured is True
    assert result.configuration.plans_total == 1
    assert result.configuration.selections_total == 0
    assert result.configuration.plans_without_selection == 1
    assert "cover NOTHING" in (result.configuration.note or "")
    assert "NOT full plan coverage" in " ".join(result.does_not_establish)


def test_a_testing_plan_with_no_selections_is_not_a_passing_test():
    """The live trap: scheduled, executed today, and testing nothing."""
    b = Stubber(c := _client())
    _stub_full_read(
        b,
        testing_plans=[
            {
                # `CreationTime`, `RestoreTestingPlanArn`, `RestoreTestingPlanName` and
                # `ScheduleExpression` are ALL required by the service model even though
                # the code reads only the name. Omitting any one fails the TEST with
                # ParamValidationError, which reads like a code bug and is not one -
                # ListRestoreTestingPlans and ListRestoreTestingSelections are the only
                # two backup list ops in this file that mark response members required.
                "CreationTime": NOW - timedelta(days=200),
                "RestoreTestingPlanName": "DailyRestoreTest",
                "RestoreTestingPlanArn": (
                    f"arn:aws:backup:us-east-1:{ACCOUNT}:restore-testing-plan:DailyRestoreTest-abc"
                ),
                "ScheduleExpression": "cron(30 0 ? * * *)",
                "LastExecutionTime": NOW - timedelta(hours=6),
            }
        ],
        testing_selections=[[]],   # the trap: a plan with zero selections
    )

    with b:
        result = _service(backup=c, agents=[])._fetch_recovery_evidence()

    assert result.restore_tests.measured is True
    assert result.restore_tests.restore_testing_plans_total == 1
    assert result.restore_tests.restore_testing_selections_total == 0
    assert result.restore_tests.testing_plans_without_selection == 1
    assert "test nothing" in (result.restore_tests.note or "")
    assert "NOT a passing restore test" in " ".join(result.does_not_establish)


def test_a_completed_restore_job_is_the_only_thing_that_proves_recovery():
    """The positive arm, so a zero elsewhere is a measurement and not a broken detector."""
    b = Stubber(c := _client())
    _stub_full_read(
        b,
        restore_jobs=[{"Status": "COMPLETED"}, {"Status": "FAILED"}, {"Status": "RUNNING"}],
    )

    with b:
        result = _service(backup=c, agents=[])._fetch_recovery_evidence()

    assert result.restore_tests.restore_jobs_total == 3
    assert result.restore_tests.restore_jobs_completed == 1
    assert "NOT a proven restore" not in " ".join(result.does_not_establish)


def test_an_unlocked_vault_is_not_immutable_evidence():
    b = Stubber(c := _client())
    _stub_full_read(b, vaults=[_vault(locked=False), _vault(name="Locked", locked=True)])

    with b:
        result = _service(backup=c, agents=[])._fetch_recovery_evidence()

    assert result.recovery_points.vaults_total == 2
    assert result.recovery_points.vaults_locked == 1
    assert result.recovery_points.vaults_unlocked == 1
    assert "NOT immutable evidence" in " ".join(result.does_not_establish)


# ---------------------------------------------------------------------------
# the question that decides relevance: does it cover what AVA governs?
# ---------------------------------------------------------------------------


def test_a_plan_protecting_nothing_ava_governs_is_not_ai_recovery_evidence():
    """The pin. An EC2-only backup estate is not evidence about the AI estate."""
    b = Stubber(c := _client())
    _stub_full_read(b)

    with b:
        result = _service(
            backup=c, agents=[{"id": "agentcore-rt1"}, {"id": "bedrock-AGENT123"}]
        )._fetch_recovery_evidence()

    assert result.ai_coverage.measured is True
    assert result.ai_coverage.fleet_total == 2
    assert result.ai_coverage.fleet_agents_protected == 0     # measured zero overlap
    assert result.ai_coverage.ai_protected_resources == 0
    assert "do not intersect" in (result.ai_coverage.note or "")
    assert "NOT AI recovery evidence" in " ".join(result.does_not_establish)


def test_unsupported_ai_types_make_the_gap_structural_not_incidental():
    """The strongest form of the finding: no configuration could close it."""
    b = Stubber(c := _client())
    _stub_full_read(b)

    with b:
        result = _service(backup=c, agents=[{"id": "agentcore-rt1"}])._fetch_recovery_evidence()

    assert result.ai_coverage.supported_resource_types_total == 19
    assert result.ai_coverage.ai_types_supported == 0
    assert result.ai_coverage.structurally_impossible is True
    assert "STRUCTURAL" in (result.ai_coverage.note or "")
    assert "NOT closable with AWS Backup" in " ".join(result.does_not_establish)


def test_a_supported_ai_type_downgrades_the_finding_to_a_configuration_gap():
    """The negative control: if AWS ever supports Bedrock, this stops being structural."""
    b = Stubber(c := _client())
    _stub_full_read(b, supported_types=SUPPORTED_TYPES + ["Bedrock"])

    with b:
        result = _service(backup=c, agents=[{"id": "agentcore-rt1"}])._fetch_recovery_evidence()

    assert result.ai_coverage.ai_types_supported == 1
    assert result.ai_coverage.structurally_impossible is False
    assert "configuration gap" in (result.ai_coverage.note or "")
    assert "NOT closable with AWS Backup" not in " ".join(result.does_not_establish)


def test_a_protected_ai_resource_is_detected_so_a_zero_is_a_measurement():
    """Positive arm for the cross-reference itself, by both the id and the namespace check."""
    b = Stubber(c := _client())
    agent_runtime_id = "rt1"
    _stub_full_read(
        b,
        protected=[
            _protected(
                resource_arn=(
                    f"arn:aws:bedrock-agentcore:us-east-1:{ACCOUNT}:runtime/{agent_runtime_id}"
                ),
                rtype="BedrockAgentCore",
            )
        ],
    )

    with b:
        result = _service(backup=c, agents=[{"id": f"agentcore-{agent_runtime_id}"}])._fetch_recovery_evidence()

    assert result.ai_coverage.fleet_agents_protected == 1
    assert result.ai_coverage.ai_protected_resources == 1
    assert "do not intersect" not in (result.ai_coverage.note or "")


def test_an_unreadable_fleet_makes_coverage_unmeasurable_not_zero():
    """An unreadable fleet cannot prove an absence of overlap."""
    b = Stubber(c := _client())
    _stub_full_read(b)

    with b:
        result = _service(backup=c, fleet_live=False)._fetch_recovery_evidence()

    assert result.ai_coverage.measured is False
    assert result.ai_coverage.fleet_agents_protected is None      # None, never 0
    assert result.ai_coverage.fleet_total is None
    # The structural answer survives, because it never depended on the fleet.
    assert result.ai_coverage.structurally_impossible is True
    # live is still a floor: the other three limbs answered.
    assert result.live is True
    assert result.limbs_measured == 3
    assert result.limbs_total == 4
    assert "1 of 4 limbs could not be measured" in (result.note or "")
    assert "AI coverage" in (result.note or "")


def test_no_account_id_or_resource_arn_reaches_the_response():
    """Masking contract: account ids are masked and no resource ARN is published."""
    b = Stubber(c := _client())
    _stub_full_read(
        b,
        selection_resources=[f"arn:aws:ec2:us-east-1:{ACCOUNT}:instance/*"],
    )

    with b:
        result = _service(backup=c, agents=[{"id": "agentcore-rt1"}])._fetch_recovery_evidence()

    blob = result.model_dump_json()
    assert ACCOUNT not in blob                   # account id masked out of the patterns
    assert "i-0abc123def456789a" not in blob     # no protected-resource id
    assert PLAN_ID not in blob                   # no plan id
    assert SELECTION_ID not in blob              # no selection id
    # The selection pattern IS published, with the account masked - that is the point of it.
    assert any("instance/*" in p for p in result.configuration.selection_resource_patterns)
    assert result.configuration.selection_services == ["ec2"]


def test_a_selection_naming_concrete_resources_publishes_reach_not_identifiers():
    """A selection MAY name concrete resources; the reach is publishable, the ids are not.

    The reference account's selection is a wildcard and carries no identifier, so this
    arm is not exercised by the live data - which is exactly why it needs a test. An
    instance id in a selection would otherwise reach the wire under a Live badge.
    """
    b = Stubber(c := _client())
    _stub_full_read(
        b,
        selection_resources=[
            f"arn:aws:ec2:us-east-1:{ACCOUNT}:instance/i-0abc123def456789a",
            f"arn:aws:ec2:us-east-1:{ACCOUNT}:volume/vol-0fedcba987654321b",
            f"arn:aws:rds:us-east-1:{ACCOUNT}:db:11111111-2222-3333-4444-555555555555",
        ],
    )

    with b:
        result = _service(backup=c, agents=[])._fetch_recovery_evidence()

    patterns = result.configuration.selection_resource_patterns
    blob = result.model_dump_json()
    assert "i-0abc123def456789a" not in blob      # instance id generalised
    assert "vol-0fedcba987654321b" not in blob    # volume id generalised
    assert "11111111-2222-3333-4444-555555555555" not in blob  # uuid generalised
    assert ACCOUNT not in blob
    # The REACH survives: service, resource type, and that it is now a wildcard.
    assert any(p.endswith("instance/*") for p in patterns)
    assert any(p.endswith("volume/*") for p in patterns)
    assert sorted(result.configuration.selection_services) == ["ec2", "rds"]
