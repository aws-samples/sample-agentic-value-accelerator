"""AWS Continuum / Security Agent: a MEASURED zero and a FAILED read must not look alike.

This file pins the one distinction the whole integration exists to make. On the reference
account AWS Security Agent is adopted (1 application, 1 agent space), its pentest
precondition is satisfied (1 target domain in `VERIFIED` state), and 0 penetration tests /
0 threat models / 0 code reviews have ever been run. Those zeros are FACTS about the
account and a damning exposure-governance gap. An `AccessDeniedException` on the same call
produces no number at all. The two support opposite conclusions - one is a finding about
the customer, the other a finding about AVA's permissions - so:

  * a measured zero renders as `0` and keeps `live` true for that source;
  * a failed read renders as `None`, never `0`, and names the AWS error code;
  * `continuum`'s client being absent from the installed boto3 is a THIRD thing again:
    unmeasured for a client-library reason, not an AWS one, and it must not crash.

The second defect pinned here is the three-bucket one: `spaces_measured + spaces_unmeasured
== agent_spaces_total`, and a space whose artifact reads did not ALL answer is unmeasured
rather than "never validated". Proving the absence of activity needs every read to have
answered; proving its presence needs only one. That asymmetry is tested directly.

The third is existence-as-coverage: an agent space existing with zero artifacts must be a
FAILING control (`outcome == "fail"`), never a pass.

These tests drive REAL botocore clients through `Stubber`, like
test_govern_automated_reasoning_coverage.py and test_govern_agentcore_posture_envelope.py,
because the behaviour under test rests on how botocore reports a denial and on whether a
response member is even present - both of which a hand-written fake would get to decide
for itself. Stubber also validates fixtures against the response shape, so a fixture
missing a required member fails the TEST with ParamValidationError; that reads like a code
bug and is not one. Required members are named on each builder below.

Never a real account id (123456789012 throughout) and never the real application, agent
space or target domain id from the reference account - the ids here are obviously
synthetic.
"""

from datetime import datetime, timezone
from unittest import mock

import boto3
import pytest
from botocore.exceptions import UnknownServiceError
from botocore.stub import Stubber

from core import ttl_cache
from services import govern_continuum_service as mod
from services.govern_continuum_service import GovernContinuumService

NOW = datetime(2026, 10, 23, tzinfo=timezone.utc)

ACCOUNT = "123456789012"
REGION = "us-east-1"

# Deliberately synthetic. The reference account's real ids are not quoted anywhere in this
# repo; `GET /govern/continuum/exposure` returns them (masked) at runtime, which is where
# an identifier belongs.
APP_ID = "app-00000000-fake-0000-0000-000000000000"
APP_DOMAIN = "app-00000000-fake-0000-0000-000000000000.securityagent.global.app.aws"
SPACE_ID = "as-fake000000000001"
SPACE_NAME = "fake_space_1"
DOMAIN_ID = "td-fake000000000001"
DOMAIN_NAME = "fake-target.example.com"


@pytest.fixture(autouse=True)
def _clear_cache():
    """The service TTL-caches a live result for 10 minutes, so without this the second
    test in the file would assert against the first test's response."""
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def _client():
    return boto3.client(
        "securityagent",
        region_name=REGION,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(client, continuum=None):
    """A service wired to a stubbed securityagent client.

    `continuum=None` means "the installed boto3 has no continuum client", which is the
    default here: it keeps every other test focused on the Security Agent half instead of
    silently reaching AWS.
    """
    svc = GovernContinuumService(region=REGION)
    svc._sa_client = lambda: client
    if continuum is None:
        svc._continuum_client = lambda: _absent(svc)
    else:
        svc._continuum_client = lambda: continuum
    return svc


def _absent(svc):
    """Drive the service's REAL client-absent branch, on ANY installed boto3.

    Deliberately not "skip when the installed boto3 already has the client". An earlier
    version did exactly that, and the consequence was that 19 of the 20 tests in this file
    SKIPPED on boto3 1.43.118 - which is the floor `requirements.txt` now pins, so the
    whole file would have stopped running on the version it was written for while still
    reporting green. A test that disappears on the shipping configuration is worse than no
    test.

    So the error botocore raises below the floor is injected instead of being provoked:
    the client factory is patched inside the SERVICE module for the duration of the one
    call the service still makes there, and the real `_continuum_client` runs. That means
    the note text, the log line and the note memoisation are the production ones rather
    than a copy that could drift.

    Patched on `core.aws_clients`, not on `boto3`, because the service builds its clients
    through the scoped-role factory now. That is the seam the code actually goes through,
    so it is the seam the test has to take.
    """
    def _raise(*_args, **_kwargs):
        raise UnknownServiceError(
            service_name="continuum", known_service_names=["securityagent"]
        )

    with mock.patch.object(mod.aws_clients, "client", _raise):
        return GovernContinuumService._continuum_client(svc)


# ── fixtures ─────────────────────────────────────────────────────────────────────────


def _app_summary():
    """`applicationId`, `applicationName`, `domain` are required."""
    return {
        "applicationId": APP_ID,
        "applicationName": "SecurityAgent",
        "domain": APP_DOMAIN,
    }


def _space_summary(space_id=SPACE_ID, name=SPACE_NAME):
    """`agentSpaceId`, `name` are required; the timestamps are not."""
    return {
        "agentSpaceId": space_id,
        "name": name,
        "createdAt": NOW,
        "updatedAt": NOW,
    }


def _domain_summary(status="VERIFIED"):
    """`targetDomainId`, `domainName` are required; `verificationStatus` is optional."""
    row = {"targetDomainId": DOMAIN_ID, "domainName": DOMAIN_NAME}
    if status is not None:
        row["verificationStatus"] = status
    return row


def _pentest_summary(pentest_id="pt-fake01", space_id=SPACE_ID):
    """`pentestId`, `agentSpaceId`, `title` are required."""
    return {"pentestId": pentest_id, "agentSpaceId": space_id, "title": "fake pentest"}


DENIED = {
    "Error": {"Code": "AccessDeniedException", "Message": "not authorized"},
    "ResponseMetadata": {"HTTPStatusCode": 403},
}


def _stub_adoption(stub, apps=None, spaces=None):
    """The three account-level reads, in the order the service makes them."""
    stub.add_response(
        "list_applications",
        {"applicationSummaries": apps if apps is not None else [_app_summary()]},
        {},
    )
    stub.add_response(
        "list_agent_spaces",
        {"agentSpaceSummaries": spaces if spaces is not None else [_space_summary()]},
        {},
    )


def _stub_artifacts(stub, pentests=None, threat_models=None, code_reviews=None, space_id=SPACE_ID):
    """The three per-space reads, in `_ACTIVITIES` order."""
    stub.add_response(
        "list_pentests",
        {"pentestSummaries": pentests or []},
        {"agentSpaceId": space_id},
    )
    stub.add_response(
        "list_threat_models",
        {"threatModelSummaries": threat_models or []},
        {"agentSpaceId": space_id},
    )
    stub.add_response(
        "list_code_reviews",
        {"codeReviewSummaries": code_reviews or []},
        {"agentSpaceId": space_id},
    )


def _stub_domains(stub, domains=None):
    stub.add_response(
        "list_target_domains",
        {"targetDomainSummaries": domains if domains is not None else [_domain_summary()]},
        {},
    )


# ══════════════════════════════════════════════════════════════════════════════════════
# 1. THE MEASURED ZERO
# ══════════════════════════════════════════════════════════════════════════════════════


def _measured_zero_response():
    client = _client()
    with Stubber(client) as stub:
        _stub_adoption(stub)
        _stub_domains(stub)
        _stub_artifacts(stub)
        return _service(client).get_exposure()


def test_zero_pentests_with_one_agent_space_is_measured_not_missing():
    """The reference-account shape: adopted, and never used.

    Every artifact total is the integer 0 and every artifact source is `live`. This is the
    assertion that keeps a real finding from rendering as "no data".
    """
    r = _measured_zero_response()

    assert r.agent_spaces_total == 1
    assert r.applications_total == 1

    by_activity = {a.activity: a for a in r.validation}
    assert set(by_activity) == {"pentests", "threat_models", "code_reviews"}
    for activity, row in by_activity.items():
        assert row.total == 0, f"{activity} must be a measured 0, not {row.total!r}"
        assert row.total is not None
        assert row.live is True
        assert row.spaces_measured == 1
        assert row.spaces_unmeasured == 0

    # The per-space row carries the same zeros, and `validated` is the measured False -
    # all three reads answered, so the absence of activity IS established here.
    (space,) = r.agent_spaces
    assert (space.pentests, space.threat_models, space.code_reviews) == (0, 0, 0)
    assert space.validated is False
    assert space.unmeasured_reason is None


def test_a_measured_zero_keeps_the_surface_live_and_counts_its_sources():
    r = _measured_zero_response()
    assert r.live is True
    # 6 of 8: the two continuum operations are unmeasured because the client is absent.
    assert r.sources_measured == 6
    assert r.sources_total == 8
    assert "6 of 8 sources answered" in (r.note or "")


def test_existence_is_not_coverage_so_an_unused_agent_space_FAILS():
    """An agent space existing with zero artifacts must never pass a control.

    This is the arm that stops the conflation the whole module is built against: a probe
    answering "is Security Agent enabled?" would report this account green.
    """
    r = _measured_zero_response()
    assert r.verdict == "enabled-but-never-validated"
    assert r.outcome == "fail"
    assert r.spaces_validated == 0
    assert r.spaces_never_validated == 1
    assert "never been used" in (r.note or "")


def test_a_verified_target_domain_rules_out_the_precondition_excuse():
    """A VERIFIED domain is the stronger finding, so the sentence has to say so.

    AWS requires proven domain ownership before a penetration test may run, so an
    unverified domain would be a legitimate cause of zero pentests. Here it is verified,
    which removes that explanation.
    """
    r = _measured_zero_response()
    assert r.target_domains_total == 1
    assert r.target_domains_verified == 1
    assert r.target_domains_unverified == 0
    assert [s.model_dump() for s in r.target_domains_by_status] == [
        {"status": "VERIFIED", "count": 1}
    ]
    assert "RULES OUT" in r.pentest_precondition


def test_an_unverified_target_domain_is_offered_as_the_cause_of_zero_pentests():
    client = _client()
    with Stubber(client) as stub:
        _stub_adoption(stub)
        _stub_domains(stub, domains=[_domain_summary(status="PENDING")])
        _stub_artifacts(stub)
        r = _service(client).get_exposure()

    assert r.target_domains_verified == 0
    assert r.target_domains_unverified == 1
    assert "is VERIFIED" in r.pentest_precondition
    assert "DNS TXT record" in r.pentest_precondition


def test_one_measured_artifact_is_enough_to_prove_activity():
    client = _client()
    with Stubber(client) as stub:
        _stub_adoption(stub)
        _stub_domains(stub)
        _stub_artifacts(stub, pentests=[_pentest_summary()])
        r = _service(client).get_exposure()

    (space,) = r.agent_spaces
    assert space.pentests == 1
    assert space.validated is True
    assert r.spaces_validated == 1
    assert r.spaces_never_validated == 0
    assert r.outcome == "pass"
    assert r.verdict == "every-measured-space-validated"


def test_no_agent_spaces_at_all_is_a_measured_zero_of_artifacts():
    """An account with nothing that COULD hold an artifact is a measured answer.

    Not an unknown: `ListAgentSpaces` answered. Same arm the Automated Reasoning service
    uses for an account with no guardrails.
    """
    client = _client()
    with Stubber(client) as stub:
        _stub_adoption(stub, apps=[], spaces=[])
        _stub_domains(stub, domains=[])
        r = _service(client).get_exposure()

    assert r.agent_spaces_total == 0
    assert r.spaces_measured == 0
    assert r.spaces_unmeasured == 0
    for row in r.validation:
        assert row.live is True
        assert row.total == 0
    assert r.verdict == "security-agent-not-adopted"
    assert r.outcome == "fail"


# ══════════════════════════════════════════════════════════════════════════════════════
# 2. THE FAILED READ
# ══════════════════════════════════════════════════════════════════════════════════════


def test_a_denied_pentest_read_is_None_and_never_zero():
    """`AccessDeniedException` on ListPentests must not become "0 pentests".

    A systematic denial here would otherwise render as "this account has never run a
    penetration test", which is a finding AVA would have invented about the customer.
    """
    client = _client()
    with Stubber(client) as stub:
        _stub_adoption(stub)
        _stub_domains(stub)
        stub.add_client_error(
            "list_pentests", service_error_code="AccessDeniedException", http_status_code=403
        )
        stub.add_response(
            "list_threat_models", {"threatModelSummaries": []},
            {"agentSpaceId": SPACE_ID},
        )
        stub.add_response(
            "list_code_reviews", {"codeReviewSummaries": []},
            {"agentSpaceId": SPACE_ID},
        )
        r = _service(client).get_exposure()

    by_activity = {a.activity: a for a in r.validation}
    pentests = by_activity["pentests"]
    assert pentests.total is None, "a denied read must be None, not 0"
    assert pentests.live is False
    assert pentests.spaces_measured is None
    assert "AccessDeniedException" in (pentests.note or "")

    # The other two still answered. Liveness is never borrowed between payloads.
    assert by_activity["threat_models"].total == 0
    assert by_activity["threat_models"].live is True
    assert by_activity["code_reviews"].live is True

    # 5 of 8: applications, agent spaces, threat models, code reviews, target domains.
    assert r.sources_measured == 5


def test_a_partly_read_space_is_unmeasured_not_never_validated():
    """Proving the ABSENCE of activity requires every read to have answered.

    0 threat models + 0 code reviews + a denied ListPentests does NOT establish that this
    space has never been validated, so it lands in `spaces_unmeasured` and is excluded
    from both the numerator and the denominator.
    """
    client = _client()
    with Stubber(client) as stub:
        _stub_adoption(stub)
        _stub_domains(stub)
        stub.add_client_error(
            "list_pentests", service_error_code="AccessDeniedException", http_status_code=403
        )
        stub.add_response(
            "list_threat_models", {"threatModelSummaries": []},
            {"agentSpaceId": SPACE_ID},
        )
        stub.add_response(
            "list_code_reviews", {"codeReviewSummaries": []},
            {"agentSpaceId": SPACE_ID},
        )
        r = _service(client).get_exposure()

    (space,) = r.agent_spaces
    assert space.pentests is None
    assert (space.threat_models, space.code_reviews) == (0, 0)
    assert space.validated is None, "must NOT be False - the absence was not established"
    assert "not all three artifact lists answered" in (space.unmeasured_reason or "")

    assert r.spaces_measured == 0
    assert r.spaces_unmeasured == 1
    # None, not 0: a 0 here would be a measured claim over an empty denominator.
    assert r.spaces_validated is None
    assert r.spaces_never_validated is None
    # Three buckets, and they still partition the agent spaces.
    assert r.spaces_measured + r.spaces_unmeasured == r.agent_spaces_total


def test_a_denied_agent_space_list_does_not_become_three_artifact_zeros():
    """The failure that would silently fabricate the headline finding.

    If `ListAgentSpaces` is refused, the three artifact operations cannot even be
    attempted (each requires an `agentSpaceId`). They must be published as unmeasured
    rows, not as zeros, and must not borrow the agent space read's liveness.
    """
    client = _client()
    with Stubber(client) as stub:
        stub.add_response(
            "list_applications", {"applicationSummaries": [_app_summary()]},
            {},
        )
        stub.add_client_error(
            "list_agent_spaces", service_error_code="AccessDeniedException", http_status_code=403
        )
        _stub_domains(stub)
        r = _service(client).get_exposure()

    assert r.agent_spaces_total is None
    assert r.agent_spaces_live is False
    assert "AccessDeniedException" in (r.agent_spaces_note or "")
    assert "securityagent:ListAgentSpaces" in (r.agent_spaces_note or "")

    assert len(r.validation) == 3
    for row in r.validation:
        assert row.total is None, f"{row.activity} must be unmeasured, not 0"
        assert row.live is False
        assert "unknown, not zero" in (row.note or "")

    assert r.spaces_measured is None
    assert r.spaces_unmeasured is None
    # Adoption still measured 1 application, so the surface is a partial, not an unknown.
    assert r.applications_total == 1
    assert r.live is True
    assert r.sources_measured == 2  # applications + target domains
    assert r.verdict == "continuum-exposure-not-measured"
    assert r.outcome == "partial"


def test_every_securityagent_read_denied_measures_nothing_and_asserts_nothing():
    client = _client()
    with Stubber(client) as stub:
        for op in ("list_applications", "list_agent_spaces", "list_target_domains"):
            stub.add_client_error(
                op, service_error_code="AccessDeniedException", http_status_code=403
            )
        r = _service(client).get_exposure()

    assert r.live is False
    assert r.sources_measured == 0
    assert r.applications_total is None
    assert r.agent_spaces_total is None
    assert r.target_domains_total is None
    assert r.target_domains_verified is None
    assert r.spaces_validated is None
    assert r.verdict == "continuum-exposure-not-measured"
    assert "no count on this response is a measurement" in (r.note or "")
    assert "AccessDeniedException" in (r.note or "")


def test_a_denied_result_is_not_cached():
    """`should_cache=lambda r: r.live` - a region that answered nothing must not be pinned.

    Asserted by making the SECOND call succeed: if the degrade had been cached, the stubbed
    success would never be reached and the queue would be left unconsumed.
    """
    client = _client()
    with Stubber(client) as stub:
        for op in ("list_applications", "list_agent_spaces", "list_target_domains"):
            stub.add_client_error(
                op, service_error_code="AccessDeniedException", http_status_code=403
            )
        svc = _service(client)
        first = svc.get_exposure()
        assert first.live is False

        _stub_adoption(stub)
        _stub_domains(stub)
        _stub_artifacts(stub)
        second = svc.get_exposure()

    assert second.live is True
    assert second.agent_spaces_total == 1
    stub.assert_no_pending_responses()


# ══════════════════════════════════════════════════════════════════════════════════════
# 3. THE CONTINUUM CLIENT BEING ABSENT
# ══════════════════════════════════════════════════════════════════════════════════════


def test_an_absent_continuum_client_is_unmeasured_with_an_honest_note():
    """A missing client library is a THIRD state: not zero, not an AWS failure, not a crash."""
    r = _measured_zero_response()

    assert r.continuum_client_available is False
    assert r.continuum_environments_total is None, "must be None, not 0"
    assert r.continuum_collectors_total is None, "must be None, not 0"
    assert r.continuum_environments_live is False
    assert r.continuum_collectors_live is False

    note = r.continuum_client_note or ""
    assert "no `continuum` client" in note
    assert "1.43.118" in note, "the note must name the version that adds the client"
    assert "not zero" in note
    # The Security Agent half is unaffected: its liveness is never borrowed from this.
    assert r.applications_live is True
    assert r.agent_spaces_live is True


def test_the_absent_continuum_note_does_not_carry_botocores_whole_service_list():
    """botocore's UnknownServiceError message appends ~700 service names (~7KB).

    It was interpolated into three fields on this response, putting ~21KB of irrelevant
    text into one payload and burying the actionable sentence. The note must stay short.
    """
    r = _measured_zero_response()
    assert len(r.continuum_client_note or "") < 400
    assert "accessanalyzer" not in (r.continuum_client_note or "")
    assert "accessanalyzer" not in (r.note or "")


def test_a_present_continuum_client_contributes_two_measured_sources():
    """With the client available, 8 of 8 sources answer and its zeros are MEASURED.

    Verified live against the reference account on boto3 1.43.118 (0 environments, 0
    collectors); stubbed here so the assertion holds on either floor. `list_collectors`
    is called directly rather than paged - its output shape carries only `items`, with no
    `nextToken` at all.

    Every `expected_params` below is `{}` or just `{"agentSpaceId": ...}` on purpose:
    `PaginationConfig` and `MaxItems` are consumed by the paginator LOCALLY and never
    reach the wire, and no `page_size` is passed, so no `maxResults` is sent either. A
    stub expecting `PaginationConfig` fails with a StubAssertionError that the service
    then correctly reports as a degraded read - which looks like a code bug and is not one.
    """
    if not _has_continuum():
        # Skipping is the honest outcome below the floor, not a hidden pass: the
        # client-absent path is covered by its own two tests above, and
        # `requirements.txt` pins >=1.43.118 so this skip disappears on a rebuilt image.
        pytest.skip("installed boto3 has no `continuum` client (floor is below 1.43.118)")

    continuum = boto3.client(
        "continuum",
        region_name=REGION,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )
    client = _client()
    with Stubber(client) as sa_stub, Stubber(continuum) as c_stub:
        _stub_adoption(sa_stub)
        _stub_domains(sa_stub)
        _stub_artifacts(sa_stub)
        c_stub.add_response("list_environments", {"items": []}, {})
        c_stub.add_response("list_collectors", {"items": []}, {})
        r = _service(client, continuum=continuum).get_exposure()

    assert r.continuum_client_available is True
    assert r.continuum_environments_total == 0
    assert r.continuum_collectors_total == 0
    assert r.continuum_environments_live is True
    assert r.continuum_collectors_live is True
    assert r.continuum_note is None
    assert r.sources_measured == 8
    assert r.sources_total == 8


def _has_continuum() -> bool:
    try:
        boto3.client("continuum", region_name=REGION)
    except Exception:
        return False
    return True


# ══════════════════════════════════════════════════════════════════════════════════════
# 4. MASKING
# ══════════════════════════════════════════════════════════════════════════════════════


def test_identifiers_and_hostnames_are_masked_but_names_are_not():
    """The masking choices, asserted so they cannot be relaxed by accident.

    Masked: the application / agent space / target domain ids (each is the join key a
    `Start*` write action takes) and both hostnames (the application `domain` embeds the
    application UUID and is a live console endpoint; the target `domainName` is the literal
    target of a simulated attack). NOT masked: the customer-chosen agent space name, which
    is the only field an operator can act on and which carries no account id or ARN.
    """
    r = _measured_zero_response()

    (app,) = r.applications
    assert app.application_id != APP_ID
    assert app.application_id.endswith("****")
    assert APP_DOMAIN not in (app.domain or "")
    assert app.domain == "****.securityagent.global.app.aws"
    assert app.name == "SecurityAgent"  # customer-chosen name, deliberately unmasked

    (space,) = r.agent_spaces
    assert space.agent_space_id != SPACE_ID
    assert space.agent_space_id.endswith("****")
    assert space.name == SPACE_NAME

    (domain,) = r.target_domains
    assert domain.target_domain_id != DOMAIN_ID
    assert domain.domain_name == "****.example.com"
    assert "fake-target" not in (domain.domain_name or "")
    assert domain.verification_status == "VERIFIED"


def test_no_raw_account_id_or_arn_reaches_the_response():
    client = _client()
    with Stubber(client) as stub:
        _stub_adoption(stub)
        _stub_domains(stub)
        _stub_artifacts(stub)
        r = _service(client).get_exposure()

    blob = r.model_dump_json()
    assert ACCOUNT not in blob
    assert "arn:aws" not in blob


# ══════════════════════════════════════════════════════════════════════════════════════
# 5. SHAPE INVARIANTS
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_region_read_is_the_one_published():
    """A tier-2 region mistake fails SILENTLY - AWS answers the wrong region with that
    region's empty inventory - so the region actually read has to be on the response."""
    client = _client()
    with Stubber(client) as stub:
        _stub_adoption(stub)
        _stub_domains(stub)
        _stub_artifacts(stub)
        r = _service(client).get_exposure()
    assert r.region == REGION


def test_sources_total_matches_the_declared_operation_list():
    from services.govern_continuum_service import SOURCE_OPERATIONS

    r = _measured_zero_response()
    assert r.sources_total == len(SOURCE_OPERATIONS) == 8
    assert 0 <= r.sources_measured <= r.sources_total
    assert r.live == (r.sources_measured > 0)
    for op in SOURCE_OPERATIONS:
        assert op in r.source


def test_no_write_action_is_named_anywhere_on_the_response():
    """A penetration test is an active attack. This surface observes; it never starts one,
    and no write action may appear even as a string a consumer could be tempted to call."""
    r = _measured_zero_response()
    blob = r.model_dump_json()
    for forbidden in (
        "StartPentestJob", "StartThreatModelJob", "StartCodeReviewJob",
        "StartCodeRemediation", "UpdateFinding", "VerifyTargetDomain",
        "CreatePentest", "DeleteAgentSpace",
    ):
        assert forbidden not in blob
