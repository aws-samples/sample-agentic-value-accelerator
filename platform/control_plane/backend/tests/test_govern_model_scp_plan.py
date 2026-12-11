"""The SCP allowlist arm: deny-by-default, allow-on-approval.

Gates the three things that decide whether this control is honest:

  1. THE SHAPE. An allowlist is not a preference — a denylist of this catalog does not FIT
     in an SCP. The fixture crosses that boundary with real ARN lengths rather than asserting
     a remembered number.
  2. THE REFUSAL. `can_take_effect` must be `None` when nothing was measured and `False`
     only on a measured blocker. A failed read rendering as "SCPs cannot work here" is the
     defect class this module exists to prevent.
  3. THE CEILING. The size budget must be published BEFORE it is hit, because a control that
     becomes unwritable as approvals accumulate fails at the moment it starts working.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from services.govern_model_scp_service import (  # noqa: E402
    SCP_ACTIONS,
    SCP_GRANTS_NOT_IN_TEMPLATE,
    SCP_MAX_BYTES,
    SCP_POLICY_NAME,
    SCP_READ_GRANTS,
    SCP_SCAFFOLD_BYTES,
    SCP_WRITE_GRANTS,
    GovernModelScpService,
    ScpTopology,
    model_arn,
)

TEMPLATE = (
    Path(__file__).resolve().parents[2] / "infrastructure" / "iam" / "ava-govern-role.yaml"
)


@pytest.fixture()
def svc() -> GovernModelScpService:
    return GovernModelScpService(region="us-east-1")


# ───────────────────────── 1. the shape is forced by arithmetic ─────────────────────────


def test_a_denylist_of_a_real_catalog_does_not_fit_in_an_scp(svc):
    """THE MEASUREMENT THAT CHOSE THE DESIGN, recomputed rather than quoted.

    Measured 2026-11-13 against this account: 126 foundation models, ~69 bytes per
    JSON-encoded ARN entry, 8,632 bytes for all of them — against a 5,120-byte AWS limit.
    So "deny the unapproved ones" is UNWRITABLE and deny-by-default is the only shape
    available. This builds a 126-entry document from realistic ids and asserts it overflows,
    so the claim is arithmetic rather than memory.
    """
    ids = [f"vendor{i}.some-model-name-v{i}:0" for i in range(126)]
    doc, size = svc.build_document(ids)
    assert size > SCP_MAX_BYTES, (
        f"a 126-entry allowlist is {size} bytes, which no longer exceeds the "
        f"{SCP_MAX_BYTES} limit — re-derive the design note before relaxing this"
    )
    # And the document is still structurally valid; it is the SIZE that disqualifies it.
    assert doc["Statement"][0]["Effect"] == "Deny"


def test_todays_approved_set_fits_comfortably(svc):
    """The other side of the boundary, or the test above proves nothing about the design."""
    _doc, size = svc.build_document(["anthropic.claude-sonnet-4-5-20250929-v1:0",
                                     "amazon.nova-pro-v1:0"])
    assert size < SCP_MAX_BYTES
    budget = svc.budget(size, 2)
    assert budget["would_exceed"] is False
    assert budget["entries"] == 2


def test_the_ceiling_is_published_and_is_not_a_round_number(svc):
    """A ceiling nobody can see is a cliff.

    `entries_max_estimate` must be derived from the real limit and scaffold rather than being
    a comfortable-looking constant.
    """
    budget = svc.budget(500, 2)
    expected = (SCP_MAX_BYTES - SCP_SCAFFOLD_BYTES) // 69
    assert budget["entries_max_estimate"] == expected
    assert 50 < budget["entries_max_estimate"] < 80, (
        "the ceiling moved far from the measured ~68; re-derive bytes_per_entry"
    )
    assert budget["size_limit_bytes"] == SCP_MAX_BYTES
    assert "5120" in budget["note"] or str(SCP_MAX_BYTES) in budget["note"]


# ───────────────────────── 2. the document is deny-by-default ─────────────────────────


def test_the_policy_denies_by_default_via_NotResource(svc):
    """`NotResource` IS the mechanism: everything is denied except what is approved.

    A `Resource` list would enumerate what to block, which is the denylist that does not
    fit — and it would leave a model nobody has assessed INVOCABLE, which inverts the
    posture this control exists to create.
    """
    doc, _ = svc.build_document(["anthropic.claude-opus-4-1-20250805-v1:0"])
    stmt = doc["Statement"][0]
    assert stmt["Effect"] == "Deny"
    assert "NotResource" in stmt
    assert "Resource" not in stmt, "a Resource key would make this a denylist"
    assert stmt["NotResource"] == [model_arn("anthropic.claude-opus-4-1-20250805-v1:0")]


def test_all_four_invocation_actions_are_covered(svc):
    """Denying only InvokeModel leaves Converse and both streaming variants open.

    Pinned against the IAM arm's list deliberately: two mechanisms enforcing different
    action sets is a gap neither surface could display.
    """
    doc, _ = svc.build_document(["a.b-v1:0"])
    assert doc["Statement"][0]["Action"] == SCP_ACTIONS
    for action in ("bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream",
                   "bedrock:Converse", "bedrock:ConverseStream"):
        assert action in SCP_ACTIONS


def test_an_empty_allowlist_denies_everything_and_stays_valid(svc):
    """Nothing approved is a REAL state and must not emit `NotResource: []`.

    AWS rejects an empty resource array, so an empty allowlist would make the write fail
    with a schema error at the exact moment the posture is strictest. A sentinel ARN that
    matches no model keeps the document valid while denying all.
    """
    doc, size = svc.build_document([])
    arns = doc["Statement"][0]["NotResource"]
    assert arns, "an empty NotResource is rejected by AWS"
    assert len(arns) == 1
    assert "__none_approved__" in arns[0]
    assert size < SCP_MAX_BYTES
    # It must still be the Deny posture, not an accidental allow.
    assert doc["Statement"][0]["Effect"] == "Deny"


def test_arns_are_region_wildcarded(svc):
    """A region-pinned ARN leaves the same model invocable in the next region.

    The same decision the IAM arm documents, asserted here so the two cannot diverge.
    """
    doc, _ = svc.build_document(["amazon.nova-lite-v1:0"])
    arn = doc["Statement"][0]["NotResource"][0]
    assert arn.startswith("arn:aws:bedrock:*::foundation-model/")
    assert "us-east-1" not in arn


def test_duplicate_approvals_do_not_inflate_the_document(svc):
    """Two approvals of one model are one ARN. Otherwise the ceiling arrives early."""
    doc, _ = svc.build_document(["x.y-v1:0", "x.y-v1:0", "x.y-v1:0"])
    assert len(doc["Statement"][0]["NotResource"]) == 1


# ───────────────────────── 3. the refusal is measured, never assumed ─────────────────────


def test_an_unmeasured_topology_is_None_not_False():
    """THE MOST IMPORTANT ASSERTION IN THIS FILE.

    A failed Organizations read must render as UNKNOWN. `False` here means "SCPs cannot
    govern this account", which is a finding — publishing it from an absent measurement is
    exactly the fabricated-negative this module spends its time removing.
    """
    topo = ScpTopology()
    assert topo.measured is False
    assert topo.can_take_effect is None
    assert topo.reasons() == [], "an unmeasured topology must not publish reasons"


def test_a_management_only_org_cannot_take_effect_and_says_both_reasons():
    """The measured state of this deployment on 2026-11-13.

    The policy type is ENABLED, so a naive check would report "ready". It is not: one
    account, and it is the management account, which SCPs never apply to.
    """
    topo = ScpTopology(
        policy_type_enabled=True, account_count=1, is_management_account=True,
        ou_count=0, measured=True,
    )
    assert topo.can_take_effect is False
    reasons = " ".join(topo.reasons())
    assert "MANAGEMENT account" in reasons
    assert "one account" in reasons
    # It must NOT blame the policy type, which is enabled.
    assert "does not have the SERVICE_CONTROL_POLICY type enabled" not in reasons


def test_a_disabled_policy_type_is_its_own_reason():
    topo = ScpTopology(
        policy_type_enabled=False, account_count=4, is_management_account=False,
        measured=True,
    )
    assert topo.can_take_effect is False
    assert any("SERVICE_CONTROL_POLICY" in r for r in topo.reasons())


def test_a_member_account_org_with_the_type_enabled_can_take_effect():
    """The positive case, or every assertion above would pass on a function returning False."""
    topo = ScpTopology(
        policy_type_enabled=True, account_count=3, is_management_account=False,
        ou_count=1, measured=True,
    )
    assert topo.can_take_effect is True
    assert topo.reasons() == []


def test_the_management_account_blocks_even_with_member_accounts_present():
    """A multi-account org still cannot govern the management account ITSELF.

    This is the case most likely to be got wrong later: adding a member account makes the
    org governable, but AVA running IN the management account is still unreachable by SCP.
    """
    topo = ScpTopology(
        policy_type_enabled=True, account_count=5, is_management_account=True,
        measured=True,
    )
    reasons = " ".join(topo.reasons())
    assert "MANAGEMENT account" in reasons
    # can_take_effect is True for the ORG, and the reason still warns about this account.
    # The distinction is deliberate: the SCP works, just not on the account AVA runs in.
    assert topo.can_take_effect is True


# ───────────────────────── 4. the grant gap is named, not assumed ─────────────────────────


def test_the_template_does_not_yet_grant_what_this_needs(svc):
    """A DECLARED grant is not a DEPLOYED one, and neither is an ABSENT one a surprise.

    Measured against the real template: it grants `organizations:ListPolicies`,
    `ListTargetsForPolicy`, `DescribeOrganization` and `ListTagsForResource` — and none of
    `ListRoots`, `DescribePolicy`, `CreatePolicy`, `UpdatePolicy`, `AttachPolicy`. The
    response names the gap so a deployment is not left discovering it through a denial that
    reads like a bug.
    """
    text = TEMPLATE.read_text(encoding="utf-8") if TEMPLATE.exists() else None
    assert text is not None, f"template not found at {TEMPLATE}"
    missing = svc.grants_missing(text)
    # The write verbs are certainly absent today.
    for verb in SCP_WRITE_GRANTS:
        assert verb in missing, f"{verb} is unexpectedly granted; re-derive the gap"
    # And at least one read verb is absent (ListRoots / DescribePolicy).
    assert any(v in missing for v in ("organizations:ListRoots",
                                      "organizations:DescribePolicy"))
    # DescribeOrganization IS granted, so it must not be reported missing — otherwise the
    # field is a constant list rather than a measurement.
    assert "organizations:DescribeOrganization" not in missing


def test_the_policy_name_is_stable(svc):
    """The apply arm must UPDATE its own policy, not create a new one per approval.

    An unstable name would accumulate policies until the org hits its policy quota, and
    nothing would be enforcing in the meantime because the attached one would be the stale
    first.
    """
    assert SCP_POLICY_NAME == "AvaModelGovernanceAllowlist"
    assert "Ava" in SCP_POLICY_NAME


def test_the_document_is_json_serialisable_at_the_size_we_report(svc):
    """The reported size must be the size of what would actually be sent."""
    doc, size = svc.build_document(["a.b-v1:0", "c.d-v2:0"])
    assert size == len(json.dumps(doc, separators=(",", ":")).encode("utf-8"))


def test_the_route_reads_fields_that_exist_on_the_spine():
    """THE GATE THAT WAS MISSING, and the 500 it would have caught.

    The route first read `r.canonical_model_id` and returned HTTP 500 with
    `'ModelOnboardingRow' object has no attribute 'canonical_model_id'`. The field is
    `model_id`; `canonical_model_id` is the name of the HELPER that produces the value, and
    its own Field description says so ("Canonical id via canonical_model_id; the join key").

    EVERY ONE OF THIS FILE'S OTHER TESTS WAS GREEN THROUGHOUT. They cover the document
    builder and the topology -- real logic, worth having -- and none of them touches the
    onboarding spine, so no unit test in the repo exercised that attribute access. It took
    driving the live route to find it.

    So this asserts the route's field access against the REAL model class rather than
    against a fixture, which is the only version that can fail for the right reason: a
    renamed field breaks it, and a fixture built to match my assumption would not.
    """
    from models.govern_model_onboarding import (
        ModelOnboardingResponse,
        ModelOnboardingRow,
    )

    row_fields = set(ModelOnboardingRow.model_fields)
    for field in ("model_id", "approved"):
        assert field in row_fields, (
            f"the SCP route reads row.{field}; ModelOnboardingRow has no such field. "
            f"Available: {sorted(row_fields)}"
        )
    assert "canonical_model_id" not in row_fields, (
        "if this field now exists, the route may use it -- but the comment explaining the "
        "500 must be updated rather than left describing a problem that no longer applies"
    )

    response_fields = set(ModelOnboardingResponse.model_fields)
    for field in ("rows", "approvals_measured"):
        assert field in response_fields, (
            f"the SCP route reads spine.{field}; ModelOnboardingResponse has no such field"
        )

    # `approved` must stay tri-state. The route withholds the allowlist when the store did
    # not answer, and that is only meaningful if None is distinguishable from False.
    assert "Optional" in str(ModelOnboardingRow.model_fields["approved"].annotation) or (
        type(None) in getattr(ModelOnboardingRow.model_fields["approved"].annotation,
                              "__args__", ())
    ), "approved must remain Optional[bool]; an unreadable store must not read as False"


def test_the_route_source_uses_model_id_not_the_helper_name():
    """The assertion above checks the MODEL; this one checks the ROUTE.

    WHY BOTH ARE NEEDED, and the first version of this gate was weaker than it looked:
    `test_the_route_reads_fields_that_exist_on_the_spine` asserts that
    `ModelOnboardingRow.model_fields` contains `model_id`. That is true no matter what the
    route does -- so reverting the route to `r.canonical_model_id` leaves it GREEN and the
    500 comes straight back. A gate on the data shape is not a gate on the caller.

    COMMENTS ARE STRIPPED FIRST, which is not optional here: the route carries a comment
    explaining the original bug and that comment CONTAINS the string
    `canonical_model_id`. A raw-source negative assertion would therefore be red for
    documenting its own fix -- the exact trap this repo records for source assertions.
    """
    import re

    src = (
        Path(__file__).resolve().parents[1]
        / "src" / "api" / "routes" / "govern_model_enforcement.py"
    ).read_text(encoding="utf-8")

    # Strip full-line `#` comments and docstrings, so prose cannot satisfy or break either
    # direction of this assertion.
    code = re.sub(r'"""[\s\S]*?"""', "", src)
    code = "\n".join(
        line for line in code.splitlines() if not line.strip().startswith("#")
    )

    scp = code[code.index("def get_model_scp_plan"):]
    assert "r.model_id" in scp, "the SCP route must read the row's model_id field"
    assert "canonical_model_id" not in scp, (
        "the route is reading `canonical_model_id`, which is the HELPER name and not a "
        "field on ModelOnboardingRow. This returns HTTP 500."
    )




def test_the_constant_matches_the_template():
    """THE ONLY THING KEEPING `SCP_GRANTS_NOT_IN_TEMPLATE` HONEST, and it has to live here.

    `grants_missing()` returns a CONSTANT at runtime because the IAM template IS NOT IN THE
    CONTAINER -- measured 2026-11-13, `find / -name ava-govern-role.yaml` inside the backend
    image returns nothing. Two route versions computed a path to it and both read nothing,
    so the live response reported every verb as absent including two that are granted.

    This test runs on the HOST, where the template exists, and is therefore the one place
    the independent population can actually be consulted. It fails in BOTH directions:
    a verb that becomes granted must leave the constant, and a grant that is removed must
    join it. Without this the constant is a hand-written list summed over itself -- the
    shape this repo has 29 recorded instances of.
    """
    text = TEMPLATE.read_text(encoding="utf-8")
    derived = sorted(
        g for g in SCP_READ_GRANTS + SCP_WRITE_GRANTS if g not in text
    )
    assert sorted(SCP_GRANTS_NOT_IN_TEMPLATE) == derived, (
        "SCP_GRANTS_NOT_IN_TEMPLATE has drifted from the template. "
        f"constant: {sorted(SCP_GRANTS_NOT_IN_TEMPLATE)} "
        f"template: {derived}. "
        "Re-derive the constant rather than editing this assertion."
    )
    # And the runtime path must return exactly the constant, with no file involved.
    assert GovernModelScpService(region="us-east-1").grants_missing() == list(
        SCP_GRANTS_NOT_IN_TEMPLATE
    )


def test_the_route_does_not_read_the_template_at_request_time():
    """The template is not in the image, so a runtime read is a guaranteed silent failure.

    Pinned as a NEGATIVE on the route source because the failure mode is invisible: the read
    returns None, the fallback returns "everything missing", and that is indistinguishable
    from a genuinely un-deployed feature.
    """
    import re

    src = (
        Path(__file__).resolve().parents[1] / "src" / "api" / "routes"
        / "govern_model_enforcement.py"
    ).read_text(encoding="utf-8")
    code = re.sub(r'"""[\s\S]*?"""', "", src)
    code = "\n".join(
        line for line in code.splitlines() if not line.strip().startswith("#")
    )
    scp = code[code.index("def get_model_scp_plan"):]
    assert "ava-govern-role.yaml" not in scp, (
        "the SCP route is reading the IAM template at request time. That file is not in the "
        "container and the read fails silently."
    )
    assert "grants_missing()" in scp, "the route must use the constant form"
