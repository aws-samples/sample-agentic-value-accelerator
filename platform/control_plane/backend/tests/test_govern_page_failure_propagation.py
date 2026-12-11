"""A failed paged read must reach the response as a CODE, and never as a zero.

`core.aws_paging.paginate_bounded` does not raise. It returns
`PageResult(items=[], failed=True, error_code=..., api=..., service=...)`, and the whole
value of carrying those three fields is lost at the last step if the call site throws them
away. Eight services did exactly that, in three distinguishable ways:

1. **The generic sentence.** `govern_controls_service` published "AWS Config not enabled or
   config:Describe* not granted" for BOTH of its two Config walks, in both failure modes.
   That string is the call site guessing at its own cause - the two halves need different
   operator actions, and AWS had already said which one applied.
2. **The pasted message.** `govern_rai_posture_service` and
   `govern_automated_reasoning_service` interpolated the masked botocore message
   (`_safe(read.error)`) into reasons the UI renders. The code was in there, buried in
   service free text, next to an ARN that only survived egress because somebody remembered
   to mask it at each site.
3. **The silent zero**, which is the one that gets believed. `govern_security_hub_ai_service`
   counted `len(r.items)` per category, so a denied SageMaker read contributed 0 to a
   `total` labelled "N AI assets discovered". `govern_data_catalog_service` did the same per
   database, and published `total_quality_rules: 0` for a denied ruleset listing - a finding
   about the customer's data-governance maturity, invented by a permission.

Each test below drives one real service through a stubbed denial and asserts the AWS code
and the IAM action reach the payload. The measured-zero tests are the load-bearing ones:
every fix here had to leave a genuine empty estate reporting 0 with no caveat at all, or it
would have swapped a false negative for a permanent false positive.
"""

from datetime import datetime, timezone

import boto3
import pytest
from botocore.stub import Stubber

NOW = datetime(2026, 10, 23, tzinfo=timezone.utc)

#: Never a real account id in a test.
ACCOUNT = "123456789012"


def _client(service, region="us-east-1"):
    return boto3.client(
        service, region_name=region,
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )


@pytest.fixture
def patched(monkeypatch):
    """`patch(module, {"glue": client, ...})` - pin a module's client factory to stubs.

    Patches `core.aws_clients.client` as imported BY THE MODULE under test, which is the
    scoped-role factory every one of these services builds through, rather than
    `boto3.client` underneath it. Any service not in the mapping raises, so a test cannot
    accidentally reach AWS and pass for the wrong reason.
    """
    def patch(module, clients):
        real = getattr(module, "aws_clients", None)
        assert real is not None, f"{module.__name__} does not build through core.aws_clients"

        def fake(service_name, region=None, **kw):
            assert service_name in clients, (
                f"{module.__name__} asked for an unstubbed client: {service_name}"
            )
            return clients[service_name]

        monkeypatch.setattr(module.aws_clients, "client", fake)

    return patch


# ─── govern_security_hub_ai_service: the silent zero ──────────────────────────────────


def _sh_inventory(bedrock_stub, agent_stub, sm_stub, sh_stub):
    """Drive the AI inventory with four stubbed clients, all activated."""
    import services.govern_security_hub_ai_service as mod

    for s in (bedrock_stub, agent_stub, sm_stub, sh_stub):
        s.activate()
    try:
        svc = mod.GovernSecurityHubAIService(region="us-east-1")
        return svc._fetch_ai_inventory()
    finally:
        for s in (bedrock_stub, agent_stub, sm_stub, sh_stub):
            s.deactivate()


@pytest.fixture
def ai_clients(patched):
    import services.govern_security_hub_ai_service as mod

    bedrock, agent, sm, sh = (
        _client("bedrock"), _client("bedrock-agent"),
        _client("sagemaker"), _client("securityhub"),
    )
    patched(mod, {
        "bedrock": bedrock, "bedrock-agent": agent,
        "sagemaker": sm, "securityhub": sh,
    })
    return bedrock, agent, sm, sh


def test_a_denied_ai_category_is_unmeasured_not_zero(ai_clients):
    """The defect: a denied SageMaker read contributed 0 to "N AI assets discovered".

    `sagemaker_models` is now None - unmeasured - `total` excludes it rather than adding a
    zero nobody read, and the note carries the code AND the action, so the operator has
    something to grant.
    """
    bedrock, agent, sm, sh = ai_clients
    bs, as_, ss, hs = Stubber(bedrock), Stubber(agent), Stubber(sm), Stubber(sh)

    bs.add_response("list_foundation_models", {"modelSummaries": []})
    bs.add_response("list_guardrails", {"guardrails": []})
    as_.add_response("list_agents", {"agentSummaries": []})
    as_.add_response("list_knowledge_bases", {"knowledgeBaseSummaries": []})
    ss.add_response("list_endpoints", {"Endpoints": []})
    ss.add_client_error("list_models", service_error_code="AccessDeniedException")
    hs.add_response("get_findings", {"Findings": []})

    result = _sh_inventory(bs, as_, ss, hs)

    assert result.sagemaker_models is None            # unmeasured, NOT 0
    assert result.sagemaker_endpoints == 0            # a measured zero survives
    assert result.degraded is True
    assert result.complete is False
    assert result.live is True                        # five categories did answer
    assert "AccessDeniedException" in result.note
    assert "sagemaker:ListModels" in result.note
    assert "undercount" in result.note


def test_a_fully_measured_empty_estate_carries_no_caveat_at_all(ai_clients):
    """The negative case. An account that genuinely runs no AI gets `0`, `complete`, and
    `note=None` - because a caveat on an exact count is unfalsifiable, and a reader who
    cannot tell a reflexive caveat from a real one will ignore both."""
    bedrock, agent, sm, sh = ai_clients
    bs, as_, ss, hs = Stubber(bedrock), Stubber(agent), Stubber(sm), Stubber(sh)

    bs.add_response("list_foundation_models", {"modelSummaries": []})
    bs.add_response("list_guardrails", {"guardrails": []})
    as_.add_response("list_agents", {"agentSummaries": []})
    as_.add_response("list_knowledge_bases", {"knowledgeBaseSummaries": []})
    ss.add_response("list_endpoints", {"Endpoints": []})
    ss.add_response("list_models", {"Models": []})
    hs.add_response("get_findings", {"Findings": []})

    result = _sh_inventory(bs, as_, ss, hs)

    assert result.total == 0
    assert result.sagemaker_models == 0
    assert result.with_findings == 0                  # Security Hub answered: real zero
    assert result.degraded is False
    assert result.complete is True
    assert result.note is None


def test_denied_security_hub_findings_are_unknown_not_a_clean_bill_of_health(ai_clients):
    """`with_findings` is the field a reader treats as reassurance, so 0 from a refused
    scan is the worst possible default. The AI test runs client-side over whatever the walk
    returned, so a failed walk means "no AI finding matched" out of a population of
    nothing."""
    bedrock, agent, sm, sh = ai_clients
    bs, as_, ss, hs = Stubber(bedrock), Stubber(agent), Stubber(sm), Stubber(sh)

    bs.add_response("list_foundation_models", {"modelSummaries": []})
    bs.add_response("list_guardrails", {"guardrails": []})
    as_.add_response("list_agents", {"agentSummaries": []})
    as_.add_response("list_knowledge_bases", {"knowledgeBaseSummaries": []})
    ss.add_response("list_endpoints", {"Endpoints": []})
    ss.add_response("list_models", {"Models": []})
    hs.add_client_error("get_findings", service_error_code="AccessDeniedException")

    result = _sh_inventory(bs, as_, ss, hs)

    assert result.with_findings is None
    assert result.critical_high is None
    assert result.degraded is True
    assert "securityhub:GetFindings" in result.note


# ─── govern_data_catalog_service: the per-database zero ───────────────────────────────


def test_a_database_whose_tables_are_denied_reports_an_unknown_count(patched):
    """`table_count` was 0 for a refused read, identical to an empty database, and the
    only trace of the difference was a clause in the note. The row now says unknown, the
    total excludes it, and the note names the code."""
    import services.govern_data_catalog_service as mod

    glue = _client("glue")
    patched(mod, {"glue": glue})
    s = Stubber(glue)
    s.add_response("get_databases", {"DatabaseList": [
        {"Name": "readable"}, {"Name": "denied"},
    ]})
    s.add_response("get_tables", {"TableList": [{"Name": "t1"}, {"Name": "t2"}]})
    s.add_client_error("get_tables", service_error_code="AccessDeniedException")
    s.add_response("list_data_quality_rulesets", {"Rulesets": []})

    with s:
        result = mod.GovernDataCatalogService(region="us-east-1")._fetch_catalog()

    rows = {d.name: d.table_count for d in result.domains}
    assert rows == {"readable": 2, "denied": None}
    assert result.total_tables == 2                   # the refused database adds nothing
    assert result.degraded is True
    assert result.complete is False
    assert "AccessDeniedException" in result.note
    assert "glue:GetTables" in result.note
    assert "unknown table count, not zero" in result.note


def test_denied_quality_rulesets_say_so_instead_of_reporting_no_rules(patched):
    """This one published `total_quality_rules: 0` with NOTHING in the note - the failure
    was logged at DEBUG and nowhere else - so a denial read as "this catalog has no data
    quality rules at all"."""
    import services.govern_data_catalog_service as mod

    glue = _client("glue")
    patched(mod, {"glue": glue})
    s = Stubber(glue)
    s.add_response("get_databases", {"DatabaseList": [{"Name": "db"}]})
    s.add_response("get_tables", {"TableList": []})
    s.add_client_error(
        "list_data_quality_rulesets", service_error_code="AccessDeniedException"
    )

    with s:
        result = mod.GovernDataCatalogService(region="us-east-1")._fetch_catalog()

    assert result.degraded is True
    assert "data quality rules could not be read" in result.note
    assert "AccessDeniedException" in result.note
    assert "glue:ListDataQualityRulesets" in result.note
    assert "unknown rather than zero" in result.note


# ─── govern_controls_service: the generic sentence ────────────────────────────────────


@pytest.mark.parametrize(
    "fail_on, expect_subject, expect_action",
    [
        ("describe_config_rules", "AWS Config rules", "config:DescribeConfigRules"),
        ("describe_compliance_by_config_rule", "AWS Config rule compliance",
         "config:DescribeComplianceByConfigRule"),
    ],
)
def test_each_config_walk_names_its_own_failure(patched, fail_on, expect_subject,
                                                expect_action):
    """Both walks published the SAME sentence, so a reader could not tell which call had
    failed - and they fail for different reasons and need different grants."""
    import services.govern_controls_service as mod

    config = _client("config")
    patched(mod, {"config": config})
    s = Stubber(config)
    if fail_on == "describe_config_rules":
        s.add_client_error(fail_on, service_error_code="AccessDeniedException")
    else:
        s.add_response("describe_config_rules", {"ConfigRules": []})
        s.add_client_error(fail_on, service_error_code="AccessDeniedException")

    with s:
        result = mod.GovernControlsService(region="us-east-1")._fetch_config_rules(100)

    assert result.live is False
    assert result.note.startswith(expect_subject)
    assert "AccessDeniedException" in result.note
    assert expect_action in result.note
    assert "not a count of zero" in result.note
    # The old string committed to neither cause and named neither call.
    assert "not enabled or config:Describe* not granted" not in result.note


# ─── govern_rai_posture_service / automated_reasoning: the pasted message ─────────────


def test_rai_guardrail_census_reports_the_code_not_the_botocore_message(patched):
    """Four RAI dimensions render this reason. It used to be the masked AWS message; the
    masking was the only thing keeping the caller's own role ARN out of the response."""
    import services.govern_rai_posture_service as mod

    bedrock = _client("bedrock")
    patched(mod, {"bedrock": bedrock})
    s = Stubber(bedrock)
    s.add_client_error(
        "list_guardrails", service_error_code="AccessDeniedException",
        service_message=f"User: arn:aws:sts::{ACCOUNT}:assumed-role/AVAGovernRole/x denied",
    )

    with s:
        census = mod.GovernRaiPostureService(region="us-east-1")._fetch_guardrail_policies()

    assert census.list_failed is True
    assert census.total is None                       # never 0 guardrails
    note = " ".join(census.notes)
    assert "AccessDeniedException" in note
    assert "bedrock:ListGuardrails" in note
    assert "not a report of zero" in note
    assert ACCOUNT not in note                        # the message tail does not egress


def test_automated_reasoning_inventory_reports_the_code_not_the_message(patched):
    import services.govern_automated_reasoning_service as mod

    bedrock = _client("bedrock")
    patched(mod, {"bedrock": bedrock})
    s = Stubber(bedrock)
    s.add_client_error(
        "list_automated_reasoning_policies",
        service_error_code="AccessDeniedException",
        service_message=f"User: arn:aws:sts::{ACCOUNT}:assumed-role/AVAGovernRole/x denied",
    )

    with s:
        policies, live, note, is_floor = (
            mod.GovernAutomatedReasoningService(region="us-east-1")._fetch_policies()
        )

    assert policies == [] and live is False and is_floor is False
    assert "AccessDeniedException" in note
    assert "bedrock:ListAutomatedReasoningPolicies" in note
    assert "not a count of zero" in note
    assert ACCOUNT not in note
