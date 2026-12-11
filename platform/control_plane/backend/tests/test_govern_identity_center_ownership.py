"""The ownership measurement must keep THREE states apart, not two.

The defect this pins: `ExceptionAgent.owner` annotates itself as "the named owner HKMA
Principle A.2 requires" and nothing has ever checked that the string names anybody. A
two-state check (valid / invalid) cannot express the difference between the two findings
that matter, and collapsing them is how an ownership panel claims coverage it lacks:

  * an owner IS declared and matches nothing  -> measured NO, a real finding
  * no owner is declared at all               -> UNMEASURABLE, a different finding,
                                                 already counted by FleetSummary.ownerless
  * the directory could not be read           -> UNMEASURABLE, and emphatically not
                                                 "0 resolvable"

Each of those is a separate test below, plus the two arithmetic invariants
(`measured == resolvable + not_resolvable`, `measured + unmeasurable == fleet_total`) and
a leak test asserting no human name or email can reach the response.

── FIXTURE-SHAPE TRAP ───────────────────────────────────────────────────────────────────

Stubber validates every fixture against the real response shape, so a member the service
model marks required fails the TEST with ParamValidationError even when nothing in the
code reads it. That reads like a code bug and is not one. Members present only to satisfy
the model are commented as such below.

Verified against botocore 1.43.118 (`requirements.txt` floor): `ListUsersResponse`
requires `Users`, and each `User` requires `IdentityStoreId`, `UserId`, `UserArn` and
`Revision` - NOT `UserName`. Each `Group` requires `IdentityStoreId`, `GroupId`,
`GroupArn` and `Revision`. sso-admin ListInstances has no required members at all.

`UserArn`/`Revision` (and `GroupArn`/`Revision`) are NEWER THAN SOME FLOORS: botocore
1.43.100 does not declare them at all and 1.43.108 declares them required. So an
environment below the floor fails this file with "Unknown parameter ... UserArn" while an
environment at the floor fails WITHOUT it. If you see either error, check
`botocore.__version__` against `requirements.txt` before editing this fixture.

── PERSONAL DATA IN FIXTURES ────────────────────────────────────────────────────────────

Every name below is invented and every email uses an RFC 2606 domain (`example.com`). The
account id is always the literal `123456789012`. `test_no_directory_identity_reaches_the_
response` then asserts that none of it survives into the serialized response, which is
the real guard - Identity Center returns live human names and email addresses in
production and this module's contract is that it publishes counts only.
"""

import boto3
from botocore.stub import Stubber

from services.govern_identity_center_service import GovernIdentityCenterService

ACCOUNT = "123456789012"
STORE_ID = "d-1234567890"
INSTANCE_ARN = "arn:aws:sso:::instance/ssoins-1234567890abcdef"
PS_ARN = "arn:aws:sso:::permissionSet/ssoins-1234567890abcdef/ps-1234567890abcdef"

# Identity Store ids are `<store suffix>-<uuid>` and its ARNs are ACCOUNTLESS - the real
# pattern is `arn:aws:identitystore:::(user|group|membership)/<id>`, with THREE colons and
# no account id, min length 60. botocore's ParamValidator checks `min` but NOT `pattern`,
# so a made-up ARN would stub fine and still be a shape no caller can ever receive; these
# are regex-checked against the live `UserArn`/`GroupArn`/`UserId`/`GroupId` patterns.
# An account id in one of these would also give the leak test below a fake thing to catch
# - the account id it must really catch arrives via ListInstances.OwnerAccountId.
USER_ID = "1234567890-11112222-3333-4444-5555-666677778888"
GROUP_ID = "1234567890-aaaabbbb-cccc-dddd-eeee-ffff00001111"

# Invented identities. RFC 2606 domain throughout - see the module docstring.
PERSON_NAME = "Dana Example"
PERSON_EMAIL = "dana.example@example.com"
GROUP_NAME = "AI Platform Engineering"


def _client(service):
    return boto3.client(
        service,
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(sso=None, ids=None, trail=None, agents=None, fleet_live=True):
    """Build the service with every AWS client and the fleet read stubbed.

    Clients are injected by instance-attribute override, which is the house pattern (see
    tests/test_govern_scp_truncation.py). The factories take a region, so the lambdas
    must accept and ignore one.
    """
    svc = GovernIdentityCenterService(region="us-east-1")
    if sso is not None:
        svc._sso_admin = lambda region: sso
    if ids is not None:
        svc._identitystore = lambda region: ids
    if trail is not None:
        svc._cloudtrail = lambda region: trail
    # The fleet read is stubbed at the service boundary rather than through Stubber: it
    # reaches DynamoDB and two Bedrock control planes via GovernFleetService, which is a
    # different service's contract and not what this file is pinning.
    if agents is not None or not fleet_live:
        note = None if fleet_live else "Bedrock unreachable"
        svc._fleet_agents = lambda: (agents if fleet_live else None, note)
    return svc


def _agent(i, owner=None, technical_owner=None):
    """One fleet agent dict in the shape `_blank_agent` produces."""
    return {
        "id": f"agentcore-rt{i}",
        "name": f"agent-{i}",
        "platform": "agentcore-runtime",
        "owner": owner,
        "technical_owner": technical_owner,
    }


def _user(user_id=USER_ID, username=PERSON_EMAIL, display=PERSON_NAME, email=PERSON_EMAIL):
    # `IdentityStoreId`, `UserId`, `UserArn` and `Revision` are all REQUIRED by the
    # identitystore service model even though the code reads none of them - it only needs
    # the join keys. Omitting any one fails the TEST with ParamValidationError, which
    # reads like a code bug and is not one.
    out = {
        "IdentityStoreId": STORE_ID,
        "UserId": user_id,
        "UserArn": f"arn:aws:identitystore:::user/{user_id}",
        "Revision": "1",
        "UserName": username,
    }
    if display:
        out["DisplayName"] = display
    if email:
        out["Emails"] = [{"Value": email, "Type": "work", "Primary": True}]
    out["Name"] = {"GivenName": "Dana", "FamilyName": "Example"}
    return out


def _group(group_id=GROUP_ID, display=GROUP_NAME):
    # Same trap as _user: IdentityStoreId / GroupId / GroupArn (min 60) / Revision are all
    # required by the model and none is read by the code.
    return {
        "IdentityStoreId": STORE_ID,
        "GroupId": group_id,
        "GroupArn": f"arn:aws:identitystore:::group/{group_id}",
        "Revision": "1",
        "DisplayName": display,
    }


def _instance(status="ACTIVE"):
    return {
        "InstanceArn": INSTANCE_ARN,
        "IdentityStoreId": STORE_ID,
        "OwnerAccountId": ACCOUNT,
        "Status": status,
    }


def _stub_directory(sso, ids, users=None, groups=None):
    """A readable directory in the first probed region, with the assignment walk stubbed.

    Note the call sequence: `_measure_directory` calls ListInstances once to discover the
    instance, and `_count_assignments` calls it AGAIN to recover the instance ARN - so a
    full walk issues ListInstances twice. The stub order below depends on that and will be
    the first thing to break if those two reads are merged.
    """
    sso.add_response("list_instances", {"Instances": [_instance()]})
    ids.add_response("list_users", {"Users": users if users is not None else [_user()]})
    ids.add_response("list_groups", {"Groups": groups if groups is not None else [_group()]})
    sso.add_response("list_instances", {"Instances": [_instance()]})
    sso.add_response("list_permission_sets", {"PermissionSets": [PS_ARN]})
    sso.add_response("list_accounts_for_provisioned_permission_set", {"AccountIds": [ACCOUNT]})
    sso.add_response(
        "list_account_assignments",
        {
            "AccountAssignments": [
                {
                    "AccountId": ACCOUNT,
                    "PermissionSetArn": PS_ARN,
                    "PrincipalType": "USER",
                    "PrincipalId": "u-1",
                }
            ]
        },
    )


# ---------------------------------------------------------------------------
# the three states
# ---------------------------------------------------------------------------


def test_an_unresolvable_owner_is_a_measured_no_not_an_unmeasured_gap():
    """The headline finding. A declared owner that matches nothing is measured NO.

    This is the state the real fleet is in: every declared owner is a ROLE TITLE and the
    directory holds people, so the join finds nothing. That must be a NO with a
    denominator, not an absence.
    """
    sso, ids = Stubber(s := _client("sso-admin")), Stubber(i := _client("identitystore"))
    _stub_directory(sso, ids)

    agents = [_agent(1, owner="Head of Security Operations")]
    with sso, ids:
        svc = _service(sso=s, ids=i, agents=agents)
        directory, keys = svc._measure_directory()
        result = svc._measure_ownership(keys)

    assert directory.measured is True
    assert directory.instance_present is True
    assert result.measured is True
    assert result.owner_not_resolvable == 1       # measured NO
    assert result.owner_resolvable == 0
    assert result.owner_unmeasurable == 0         # an owner WAS declared
    assert result.owner_measured == 1
    assert "match no identity" in (result.note or "")
    assert "no heuristic" in (result.note or "").lower()


def test_a_missing_owner_is_unmeasurable_and_is_not_the_same_as_unresolvable():
    """The pin. An ownerless agent is excluded from BOTH numerator and denominator.

    Counting it as a not_resolvable would double-charge it (FleetSummary.ownerless already
    reports it) and inflate the denominator, making the resolvable rate look worse than
    measured and the fleet look more measured than it is.
    """
    sso, ids = Stubber(s := _client("sso-admin")), Stubber(i := _client("identitystore"))
    _stub_directory(sso, ids)

    agents = [
        _agent(1, owner="Head of Model Risk"),  # declared, unresolvable -> measured NO
        _agent(2, owner=None),                  # not declared -> unmeasurable
        _agent(3, owner=""),                    # empty string, also unmeasurable
    ]
    with sso, ids:
        svc = _service(sso=s, ids=i, agents=agents)
        _directory, keys = svc._measure_directory()
        result = svc._measure_ownership(keys)

    assert result.fleet_total == 3
    assert result.owner_not_resolvable == 1
    assert result.owner_unmeasurable == 2        # None AND "" both land here
    assert result.owner_resolvable == 0
    # The two arithmetic invariants.
    assert result.owner_measured == result.owner_resolvable + result.owner_not_resolvable
    assert result.owner_measured + result.owner_unmeasurable == result.fleet_total
    assert "declare no business owner" in (result.note or "")


def test_a_failed_directory_read_is_unmeasured_not_zero_resolvable():
    """The other pin. Nobody could look != we looked and nobody matched.

    A denial on every candidate region must leave the limb unmeasured with None counts, so
    a permissions failure can never render as a fleet with zero resolvable owners.
    """
    sso = Stubber(s := _client("sso-admin"))
    # Three candidate regions are probed; every one is denied. The service builds a client
    # per region but the override returns this one stubber, so three errors are queued.
    for _ in range(3):
        sso.add_client_error("list_instances", service_error_code="AccessDeniedException")

    agents = [_agent(1, owner="Head of Security Operations")]
    with sso:
        svc = _service(sso=s, agents=agents)
        directory, keys = svc._measure_directory()
        result = svc._measure_ownership(keys)

    assert directory.measured is False
    assert directory.regions_unreadable >= 1
    assert directory.users_total is None          # None, never 0
    assert directory.match_keys_available is None
    assert keys == {}

    assert result.measured is False
    assert result.owner_resolvable is None        # NOT 0 - nothing was resolved either way
    assert result.owner_not_resolvable is None
    assert result.owner_unmeasurable == 1         # every agent is unmeasurable
    assert "UNMEASURABLE" in (result.note or "")


def test_a_resolvable_owner_distinguishes_a_person_from_a_group():
    """A group is a named entity but not a named person; A.2 asks for a person."""
    sso, ids = Stubber(s := _client("sso-admin")), Stubber(i := _client("identitystore"))
    _stub_directory(sso, ids)

    agents = [
        _agent(1, owner=PERSON_EMAIL),        # resolves to a USER via the email key
        _agent(2, owner=GROUP_NAME),          # resolves to a GROUP display name
        _agent(3, owner="Head of Nothing"),   # resolves to nothing
    ]
    with sso, ids:
        svc = _service(sso=s, ids=i, agents=agents)
        directory, keys = svc._measure_directory()
        result = svc._measure_ownership(keys)

    assert result.owner_resolvable == 2
    assert result.owner_not_resolvable == 1
    assert result.resolved_to_user == 1
    assert result.resolved_to_group == 1
    assert result.owner_measured == 3
    assert result.owner_measured + result.owner_unmeasurable == result.fleet_total
    assert directory.match_keys_available >= 3   # username, display name, email, group


def test_matching_is_case_and_whitespace_insensitive_but_never_fuzzy():
    """Normalization is casefold + collapsed whitespace ONLY.

    Anything more would start manufacturing matches, which is the one thing this
    measurement must not do - a fabricated match converts a governance gap into a green
    number.
    """
    sso, ids = Stubber(s := _client("sso-admin")), Stubber(i := _client("identitystore"))
    _stub_directory(sso, ids)

    agents = [
        _agent(1, owner="  DANA   EXAMPLE  "),   # same identity, different spacing/case
        _agent(2, owner="D. Example"),           # an initialism - must NOT match
        _agent(3, owner="Dana"),                 # a substring - must NOT match
    ]
    with sso, ids:
        svc = _service(sso=s, ids=i, agents=agents)
        _directory, keys = svc._measure_directory()
        result = svc._measure_ownership(keys)

    assert result.owner_resolvable == 1          # only the normalization-equal one
    assert result.owner_not_resolvable == 2      # no fuzzy, no substring, no initialism


def test_an_assignment_walk_cut_short_by_the_budget_reports_none_not_zero():
    """A real defect, caught against the live account on 2026-10-23.

    A freshly recreated container exceeded the directory budget before the assignment walk
    started, and the walk returned its initialised 0 - publishing
    `account_assignments_total: 0` for a directory that genuinely has one assignment. That
    asserts "no principal is bound to any account" from a read that never ran. The budget
    was also raised, but the arithmetic fix is this one: a walk that never happened must
    report None.
    """
    sso = Stubber(s := _client("sso-admin"))
    sso.add_response("list_instances", {"Instances": [_instance()]})
    sso.add_response("list_permission_sets", {"PermissionSets": [PS_ARN]})

    with sso:
        # An already-expired outer deadline: the permission sets are listed, then the
        # per-set walk is skipped entirely.
        ps_total, assignments, failures, truncated = _service(sso=s)._count_assignments(
            "us-east-1", outer_deadline=0.0
        )

    assert ps_total == 1               # the sets WERE listed
    assert assignments is None         # the walk did not run - None, never 0
    assert failures == 0               # and it is not a failure either
    assert truncated is True           # disclosed as a floor


# ---------------------------------------------------------------------------
# invocation attribution
# ---------------------------------------------------------------------------


def _event(user_identity):
    import json

    return {"CloudTrailEvent": json.dumps({"eventName": "Converse", "userIdentity": user_identity})}


def test_an_iam_user_is_a_named_principal_but_not_a_directory_identity():
    """Conflating the two would overstate attribution.

    This is the live shape: 391 of 400 sampled Bedrock/AgentCore events were `IAMUser`,
    i.e. a long-lived access key. Named, but no directory record and no attestation a
    human was present.
    """
    trail = Stubber(t := _client("cloudtrail"))
    trail.add_response(
        "lookup_events",
        {"Events": [_event({"type": "IAMUser", "userName": "svc-caller", "arn": f"arn:aws:iam::{ACCOUNT}:user/svc-caller"})]},
    )
    trail.add_response(
        "lookup_events",
        {"Events": [_event({"type": "AssumedRole", "arn": f"arn:aws:sts::{ACCOUNT}:assumed-role/task/abc",
                            "sessionContext": {"sessionIssuer": {"type": "Role", "userName": "task"}}})]},
    )

    with trail:
        result = _service(trail=t)._measure_invocation_attribution("us-east-1")

    assert result.measured is True
    assert result.events_sampled == 2
    assert result.events_with_directory_principal == 0   # no Identity Center anywhere
    assert result.events_with_human_principal == 1       # the IAMUser, counted separately
    assert result.principal_type_counts == {"IAMUser": 1, "AssumedRole": 1}
    assert "structural gap" in (result.note or "")


def test_an_sso_assumed_role_does_count_as_a_directory_principal():
    """The positive arm, so a 0 elsewhere is a measurement and not a broken detector."""
    trail = Stubber(t := _client("cloudtrail"))
    sso_arn = f"arn:aws:sts::{ACCOUNT}:assumed-role/AWSReservedSSO_AdministratorAccess_abc/dana"
    trail.add_response(
        "lookup_events",
        {"Events": [_event({"type": "AssumedRole", "arn": sso_arn,
                            "sessionContext": {"sessionIssuer": {"type": "Role",
                                                                 "userName": "AWSReservedSSO_AdministratorAccess_abc"}}})]},
    )
    trail.add_response("lookup_events", {"Events": []})

    with trail:
        result = _service(trail=t)._measure_invocation_attribution("us-east-1")

    assert result.events_with_directory_principal == 1
    assert result.events_with_human_principal == 1


def test_an_unreadable_cloudtrail_is_unmeasured_not_zero_attributable():
    trail = Stubber(t := _client("cloudtrail"))
    for _ in range(2):
        trail.add_client_error("lookup_events", service_error_code="AccessDeniedException")

    with trail:
        result = _service(trail=t)._measure_invocation_attribution("us-east-1")

    assert result.measured is False
    assert result.events_sampled is None                      # None, never 0
    assert result.events_with_directory_principal is None
    assert result.sources_unreadable == 2
    assert "UNMEASURED, not zero" in (result.note or "")


# ---------------------------------------------------------------------------
# envelope + leak
# ---------------------------------------------------------------------------


def test_a_partial_read_is_a_floor_that_discloses_its_own_count():
    """live is a FLOOR and the envelope must carry the measured/attempted count.

    Three independent reads reduced to one boolean is the defect ConnectorCensus and
    AgentCorePostureResponse.categories_measured were both fixed for.
    """
    sso, ids = Stubber(s := _client("sso-admin")), Stubber(i := _client("identitystore"))
    _stub_directory(sso, ids)
    trail = Stubber(t := _client("cloudtrail"))
    for _ in range(2):
        trail.add_client_error("lookup_events", service_error_code="AccessDeniedException")

    with sso, ids, trail:
        svc = _service(sso=s, ids=i, trail=t, agents=[_agent(1, owner="Head of Security Operations")])
        result = svc._fetch_accountability()

    assert result.live is True                 # the floor is honest: two limbs did answer
    assert result.limbs_measured == 2
    assert result.limbs_total == 3
    assert "1 of 3 limbs could not be measured" in (result.note or "")
    assert "invocation attribution" in (result.note or "")   # names the one, not just a count
    assert result.invocation_attribution.measured is False


def test_zero_resolvable_against_a_real_directory_says_the_join_does_not_exist():
    """A measured zero must be distinguishable from a failed read, and must say why."""
    sso, ids = Stubber(s := _client("sso-admin")), Stubber(i := _client("identitystore"))
    _stub_directory(sso, ids)
    trail = Stubber(t := _client("cloudtrail"))
    trail.add_response("lookup_events", {"Events": []})
    trail.add_response("lookup_events", {"Events": []})

    with sso, ids, trail:
        svc = _service(
            sso=s, ids=i, trail=t,
            agents=[_agent(1, owner="Head of Security Operations"), _agent(2, owner=None)],
        )
        result = svc._fetch_accountability()

    assert result.live is True
    assert result.limbs_measured == 3
    assert result.ownership.owner_resolvable == 0            # measured zero
    assert result.ownership.owner_not_resolvable == 1
    assert result.ownership.owner_unmeasurable == 1
    assert result.directory.match_keys_available > 0         # against a NON-EMPTY directory
    joined = " ".join(result.does_not_establish)
    assert "NOT a join that exists" in joined
    assert "NOT closable by populating the directory" in joined


def test_no_directory_identity_reaches_the_response():
    """The masking contract. Identity Center returns personal data; this publishes counts.

    Asserted over the whole serialized response rather than field by field, so a future
    field that happens to carry a name fails this test instead of shipping.
    """
    sso, ids = Stubber(s := _client("sso-admin")), Stubber(i := _client("identitystore"))
    _stub_directory(sso, ids)
    trail = Stubber(t := _client("cloudtrail"))
    trail.add_response("lookup_events", {"Events": []})
    trail.add_response("lookup_events", {"Events": []})

    with sso, ids, trail:
        svc = _service(sso=s, ids=i, trail=t, agents=[_agent(1, owner=PERSON_EMAIL)])
        result = svc._fetch_accountability()

    blob = result.model_dump_json()
    assert PERSON_EMAIL not in blob          # no email address
    assert PERSON_NAME not in blob           # no display name
    assert "Dana" not in blob                # no given name
    assert "example.com" not in blob         # no email domain either
    assert ACCOUNT not in blob               # no account id
    assert STORE_ID not in blob              # no identity-store id
    assert "ssoins-" not in blob             # no instance arn
    # And the measurement still happened - the leak test must not pass by returning nothing.
    assert result.ownership.owner_resolvable == 1
