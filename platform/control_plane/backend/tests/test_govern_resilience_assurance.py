"""The five resilience limbs must not let a capability read as an outcome.

This surface's whole reason to exist is a distinction that eight Govern probes were
fixed for on 2026-10-23: a thing EXISTING is not that thing being attached and
enforcing. So the properties pinned here are the ones that keep the two apart.

  * a Well-Architected WORKLOAD existing is not a passed review, and 0 workloads
    makes 0 reviews not merely absent but IMPOSSIBLE
  * a Resilience Hub POLICY carrying an RTO/RPO is a declared target; with 0 apps
    it is attached to nothing and with 0 assessments it has never been evaluated
  * a FIS TEMPLATE is a plan, an EXPERIMENT is a drill, and only the second is
    evidence
  * a web ACL existing is not a web ACL with rules, and for a CLOUDFRONT-scope ACL
    association is NOT MEASURABLE — the 0 from ListResourcesForWebACL covers
    REGIONAL resources only and must never render as "unattached"
  * an Artifact report being listed is not that report being captured

Plus the envelope rules: a denied limb is unmeasured rather than zero, not-enabled
is distinguishable from enabled-and-empty, the five status buckets partition
`limbs_total`, and no single boolean stands in for five independent services.

Stubber validates fixtures against the real response shape, so a fixture missing a
required member fails the TEST with ParamValidationError — that reads like a code
bug and is not one. Resilience Hub's three list operations all have REQUIRED output
members (`appSummaries`, `assessmentSummaries`, `resiliencyPolicies`), and its app
and assessment items have required members of their own. Account ids are always
123456789012, never a real one.
"""

import datetime

import boto3
import pytest
from botocore.stub import Stubber

from models.govern_resilience_assurance import ResilienceAssuranceResponse
from services import govern_resilience_assurance_service as mod
from services.govern_assurance_reads import (
    READ_DENIED,
    READ_MEASURED,
    READ_NOT_ENABLED,
)
from services.govern_resilience_assurance_service import GovernResilienceAssuranceService

ACCOUNT = "123456789012"
REGION = "us-east-1"
NOW = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)

_SERVICES = ("wellarchitected", "resiliencehub", "fis", "wafv2", "artifact")


def _client(service, region=REGION):
    return boto3.client(
        service, region_name=region,
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )


class _Harness:
    """One Stubber per service. wafv2 is stubbed TWICE — the governed region for
    REGIONAL scope and us-east-1 for CLOUDFRONT — because the service builds a
    separate client per (service, region) and CLOUDFRONT is us-east-1 only.

    Here the two happen to coincide (the governed region IS us-east-1), so a single
    wafv2 client serves both and the two scope calls queue on it in order.
    """

    def __init__(self):
        self.svc = GovernResilienceAssuranceService(region=REGION)
        self.stub: dict[str, Stubber] = {}
        for service in _SERVICES:
            c = _client(service)
            self.stub[service] = Stubber(c)
            self.svc._clients[(service, REGION)] = c
        # mod._CLOUDFRONT_REGION is us-east-1; alias the same client so a CLOUDFRONT
        # call lands on the same Stubber rather than reaching real boto3.
        self.svc._clients[("wafv2", mod._CLOUDFRONT_REGION)] = self.stub["wafv2"].client

    # --- per-limb fixtures -------------------------------------------------

    def wa(self, workloads=(), lenses=()):
        self.stub["wellarchitected"].add_response(
            "list_workloads", {"WorkloadSummaries": list(workloads)}
        )
        self.stub["wellarchitected"].add_response(
            "list_lenses", {"LensSummaries": list(lenses)}
        )
        return self

    def wa_reviews(self, *per_workload):
        """One ListLensReviews body per workload, queued after `wa()`.

        Needed whenever `workloads` is non-empty: the review walk is an N+1 over the
        summaries already in hand, so it issues one call per workload.
        """
        for summaries in per_workload:
            self.stub["wellarchitected"].add_response(
                "list_lens_reviews", {"LensReviewSummaries": list(summaries)}
            )
        return self

    def wa_error(self, code="AccessDeniedException"):
        self.stub["wellarchitected"].add_client_error(
            "list_workloads", service_error_code=code
        )
        return self

    def rh(self, apps=(), assessments=(), policies=()):
        self.stub["resiliencehub"].add_response("list_apps", {"appSummaries": list(apps)})
        self.stub["resiliencehub"].add_response(
            "list_app_assessments", {"assessmentSummaries": list(assessments)}
        )
        self.stub["resiliencehub"].add_response(
            "list_resiliency_policies", {"resiliencyPolicies": list(policies)}
        )
        return self

    def rh_error(self, code="AccessDeniedException"):
        self.stub["resiliencehub"].add_client_error("list_apps", service_error_code=code)
        return self

    def fis(self, templates=(), experiments=()):
        self.stub["fis"].add_response(
            "list_experiment_templates", {"experimentTemplates": list(templates)}
        )
        self.stub["fis"].add_response("list_experiments", {"experiments": list(experiments)})
        return self

    def fis_error(self, code="AccessDeniedException"):
        self.stub["fis"].add_client_error(
            "list_experiment_templates", service_error_code=code
        )
        return self

    def waf(self, regional=(), cloudfront=(), details=()):
        """`details` is one GetWebACL body per inspected ACL, regional-then-cloudfront."""
        self.stub["wafv2"].add_response("list_web_acls", {"WebACLs": list(regional)})
        self.stub["wafv2"].add_response("list_web_acls", {"WebACLs": list(cloudfront)})
        for d in details:
            self.stub["wafv2"].add_response("get_web_acl", {"WebACL": d})
        return self

    def waf_error(self, code="AccessDeniedException"):
        self.stub["wafv2"].add_client_error("list_web_acls", service_error_code=code)
        return self

    def artifact(self, reports=()):
        self.stub["artifact"].add_response("list_reports", {"reports": list(reports)})
        return self

    def artifact_error(self, code="AccessDeniedException"):
        self.stub["artifact"].add_client_error("list_reports", service_error_code=code)
        return self

    def all_empty(self):
        return self.wa().rh().fis().waf().artifact()

    def __enter__(self):
        for s in self.stub.values():
            s.__enter__()
        return self

    def __exit__(self, *a):
        for s in self.stub.values():
            s.__exit__(*a)
        return False

    def run(self) -> ResilienceAssuranceResponse:
        """Call `_load` directly, bypassing the TTL cache — same shape as the SCP test."""
        with self:
            return self.svc._load()


# --- fixture builders -----------------------------------------------------


def _workload(i=1):
    return {"WorkloadId": f"{i:032d}", "WorkloadName": f"wl-{i}"}


def _lens(name, arn=None):
    return {"LensName": name, "LensType": "AWS_OFFICIAL",
            "LensArn": arn or f"arn:aws:wellarchitected::aws:lens/{name.lower()}"}


def _app(i=1):
    return {"appArn": f"arn:aws:resiliencehub:{REGION}:{ACCOUNT}:app/app-{i}",
            "name": f"app-{i}", "creationTime": NOW}


def _assessment(i=1):
    return {"assessmentArn": f"arn:aws:resiliencehub:{REGION}:{ACCOUNT}:app-assessment/a-{i}",
            "assessmentStatus": "Success"}


def _policy(name="target-1", region_rto=14400, region_rpo=3600):
    return {
        "policyName": name,
        "policyArn": f"arn:aws:resiliencehub:{REGION}:{ACCOUNT}:resiliency-policy/{name}",
        "policy": {
            "AZ": {"rtoInSecs": 600, "rpoInSecs": 3600},
            "Hardware": {"rtoInSecs": 1800, "rpoInSecs": 3600},
            "Region": {"rtoInSecs": region_rto, "rpoInSecs": region_rpo},
            "Software": {"rtoInSecs": 3600, "rpoInSecs": 3600},
        },
        "tier": "NotApplicable",
        "estimatedCostTier": "L3",
    }


def _acl(name="acl-1"):
    # `Description` is OMITTED on purpose. Its shape declares a minimum length of 1, so
    # Stubber rejects the empty string — and the empty string is exactly what the live
    # CLOUDFRONT web ACL returns. Stubber validates a response as strictly as a request
    # while a real parse does not, so the fixture has to be stricter than reality here;
    # that is a property of the test harness, not a defect in the code under test.
    return {"Name": name, "Id": "11111111-2222-3333-4444-555555555555",
            "ARN": f"arn:aws:wafv2:{REGION}:{ACCOUNT}:regional/webacl/{name}/x",
            "LockToken": "lt"}


def _acl_detail(name="acl-1", rules=0, default="Allow"):
    return {
        "Name": name, "Id": "11111111-2222-3333-4444-555555555555",
        "ARN": f"arn:aws:wafv2:{REGION}:{ACCOUNT}:regional/webacl/{name}/x",
        "DefaultAction": {default: {}},
        "VisibilityConfig": {"SampledRequestsEnabled": True,
                             "CloudWatchMetricsEnabled": True, "MetricName": "m"},
        "Rules": [
            {"Name": f"r{i}", "Priority": i,
             "Statement": {"ManagedRuleGroupStatement":
                           {"VendorName": "AWS", "Name": "AWSManagedRulesCommonRuleSet"}},
             "OverrideAction": {"None": {}},
             "VisibilityConfig": {"SampledRequestsEnabled": True,
                                  "CloudWatchMetricsEnabled": True, "MetricName": f"m{i}"}}
            for i in range(rules)
        ],
    }


def _report(i=1, category="Certifications and Attestations", series="SOC",
            acceptance="PASSTHROUGH"):
    return {"id": f"report-{i}", "name": f"r-{i}", "category": category,
            "series": series, "acceptanceType": acceptance, "state": "PUBLISHED",
            "version": 1}


# --------------------------------------------------------------------------
# Capability versus outcome — the reason this surface exists
# --------------------------------------------------------------------------


def test_zero_workloads_makes_a_review_impossible_not_merely_absent():
    """ListLensReviews REQUIRES a WorkloadId, so with no workload there is no review to
    find — `reviewed_workloads` is an EXACT 0 reached without another call, and the
    walk is complete rather than skipped."""
    r = _Harness().wa(workloads=(), lenses=(_lens("AWS Well-Architected Framework"),)) \
        .rh().fis().waf().artifact().run()

    wa = r.well_architected
    assert wa.status == READ_MEASURED
    assert wa.workloads == 0
    assert wa.reviewed_workloads == 0          # exact, not a guess
    assert wa.review_walk_complete is True
    assert "zero lens reviews are POSSIBLE" in wa.note
    assert any("NOT a passed review" in s for s in r.does_not_establish)


def test_an_available_lens_is_not_an_applied_lens():
    """16 lenses available and 0 workloads: the catalog is full and nothing is reviewed.
    A single "lenses" number would read as coverage."""
    lenses = [_lens(f"Lens {i}") for i in range(15)]
    lenses.append(_lens("Generative AI Lens", "arn:aws:wellarchitected::aws:lens/genai"))
    r = _Harness().wa(workloads=(), lenses=lenses).rh().fis().waf().artifact().run()

    wa = r.well_architected
    assert wa.lenses_available == 16
    assert wa.workloads == 0
    assert wa.genai_lens_available is True
    # The catalog has no agentic lens, so AVA's Agentic AI Lens score has no
    # counterpart in the tool — measured, not assumed.
    assert wa.agentic_lens_available is False
    assert any("no counterpart in the tool" in s for s in r.establishes)


def test_the_genai_lens_is_found_by_arn_because_lens_alias_is_usually_absent():
    """Only 4 of 16 official lenses populate LensAlias on the live account, so an
    alias match would report the Generative AI Lens absent while it sits in the
    catalog. This fixture has NO alias at all, exactly like the real response."""
    r = _Harness().wa(
        workloads=(),
        lenses=({"LensName": "Generative AI Lens", "LensType": "AWS_OFFICIAL",
                 "LensArn": "arn:aws:wellarchitected::aws:lens/genai"},),
    ).rh().fis().waf().artifact().run()

    assert r.well_architected.genai_lens_available is True


def test_declared_rto_rpo_attached_to_no_application_is_reported_as_binding_nothing():
    """THE LIVE FINDING. 1 policy with four RTO/RPO pairs, 0 apps, 0 assessments: a
    complete set of recovery targets that governs nothing. Three separate fields
    because a policy declares, an app binds, and an assessment evaluates."""
    r = _Harness().wa().rh(apps=(), assessments=(), policies=(_policy(),)) \
        .fis().waf().artifact().run()

    rh = r.resilience_hub
    assert rh.status == READ_MEASURED
    assert rh.policies == 1
    assert rh.apps == 0
    assert rh.assessments == 0
    assert len(rh.targets) == 4                       # AZ, Hardware, Region, Software
    assert rh.policies_with_rto == 1
    assert rh.strictest_region_rto_seconds == 14400
    assert rh.policy_attached_to_apps is False        # declared, attached to nothing
    assert "attached to NOTHING" in rh.note
    assert "no assessment has ever run" in rh.note.lower()
    assert any("govern NOTHING" in s for s in r.establishes)
    assert any("NOT a tested recovery" in s for s in r.does_not_establish)


def test_an_rto_is_never_presented_as_a_measured_recovery():
    """Unconditional. No read in these five APIs can establish a tested recovery, so
    the caveat is not gated on a limb succeeding — it is present on an all-empty
    response, on a fully-populated one, and on a totally failed one alike."""
    for r in (
        _Harness().all_empty().run(),
        _Harness().wa(workloads=(_workload(),), lenses=(_lens("L"),)).wa_reviews(())
        .rh(apps=(_app(),), assessments=(_assessment(),), policies=(_policy(),))
        .fis(templates=({"id": "t1"},), experiments=({"id": "e1"},))
        .waf(regional=(_acl(),), details=(_acl_detail(rules=3),))
        .artifact(reports=(_report(),)).run(),
        _Harness().wa_error().rh_error().fis_error().waf_error().artifact_error().run(),
    ):
        does_not = r.does_not_establish
        assert any("NOT a tested recovery" in s for s in does_not)
        assert any("commitment on paper" in s for s in does_not)
        assert any("NOT a drill result" in s for s in does_not)
        assert any("NOT a passed review" in s for s in does_not)


def test_a_reviewed_workload_is_counted_but_still_not_a_passed_review():
    """Two workloads, one with a lens review. `reviewed_workloads` counts workloads
    with a review ON RECORD — it says nothing about the score, and the caveat stays."""
    h = _Harness().wa(workloads=(_workload(1), _workload(2)), lenses=(_lens("L"),))
    h.wa_reviews(
        ({"LensAlias": "wellarchitected", "LensArn": "arn:aws:wellarchitected::aws:lens/wellarchitected"},),
        (),   # second workload has no review
    )
    r = h.rh().fis().waf().artifact().run()

    wa = r.well_architected
    assert wa.status == READ_MEASURED
    assert wa.workloads == 2
    assert wa.reviewed_workloads == 1
    assert wa.review_walk_complete is True
    assert any("NOT a passed review" in s for s in r.does_not_establish)


def test_a_refused_lens_review_is_skipped_not_counted_as_unreviewed():
    """"0 reviews" is a finding; unknown is not. The walk flips `review_walk_complete`
    rather than silently reporting the workload as unreviewed."""
    h = _Harness().wa(workloads=(_workload(1), _workload(2)), lenses=(_lens("L"),))
    h.stub["wellarchitected"].add_client_error(
        "list_lens_reviews", service_error_code="AccessDeniedException"
    )
    h.stub["wellarchitected"].add_response(
        "list_lens_reviews",
        {"LensReviewSummaries": [{"LensAlias": "wellarchitected"}]},
    )
    r = h.rh().fis().waf().artifact().run()

    wa = r.well_architected
    assert wa.workloads == 2
    assert wa.reviewed_workloads == 1          # a FLOOR — one was readable
    assert wa.review_walk_complete is False


def test_the_review_walk_cap_makes_the_count_a_floor():
    original = mod._MAX_WORKLOAD_REVIEWS
    mod._MAX_WORKLOAD_REVIEWS = 1
    try:
        h = _Harness().wa(workloads=(_workload(1), _workload(2)), lenses=(_lens("L"),))
        h.wa_reviews(({"LensAlias": "wellarchitected"},))
        r = h.rh().fis().waf().artifact().run()
    finally:
        mod._MAX_WORKLOAD_REVIEWS = original

    assert r.well_architected.workloads == 2       # both LISTED
    assert r.well_architected.reviewed_workloads == 1
    assert r.well_architected.review_walk_complete is False


def test_policy_attached_to_apps_is_none_when_there_are_no_policies():
    """None means the question does not arise, which is not the same as False."""
    r = _Harness().wa().rh(apps=(), assessments=(), policies=()).fis().waf().artifact().run()
    assert r.resilience_hub.policies == 0
    assert r.resilience_hub.policy_attached_to_apps is None


def test_a_fis_template_is_not_a_drill():
    """Templates exist, nothing was ever run. The two counts stay separate and the
    note says which one is evidence."""
    # An ExperimentTemplateSummary has NO `name` member — it is id / arn / description /
    # creationTime / lastUpdateTime / tags. Stubber rejects the extra key, which is the
    # harness doing its job.
    r = _Harness().wa().rh().fis(
        templates=({"id": "t1", "description": "tpl"},), experiments=(),
    ).waf().artifact().run()

    fis = r.fault_injection
    assert fis.experiment_templates == 1
    assert fis.experiments_run == 0
    assert "NONE has ever been run" in fis.note
    assert any("NOT a drill result" in s for s in r.does_not_establish)


def test_zero_fis_templates_reports_the_r41_gap_rather_than_a_bare_zero():
    r = _Harness().all_empty().run()
    assert r.fault_injection.experiment_templates == 0
    assert r.fault_injection.experiments_run == 0
    assert "R.4.1" in r.fault_injection.note


def test_a_web_acl_with_no_rules_is_counted_separately_from_one_that_exists():
    """A web ACL with zero rules enforces nothing. Counting it as protection is the
    conflation this surface is built to avoid."""
    r = _Harness().wa().rh().fis().waf(
        regional=(_acl("empty-acl"),), cloudfront=(),
        details=(_acl_detail("empty-acl", rules=0),),
    ).artifact().run()

    waf = r.web_acl
    assert waf.regional_web_acls == 1
    assert waf.web_acls_with_rules == 0          # exists, enforces nothing
    assert waf.rule_groups == 0
    assert waf.rule_inspection_complete is True


def test_cloudfront_association_is_declared_unmeasurable_not_rendered_unattached():
    """THE LIVE SHAPE: 0 REGIONAL, 1 CLOUDFRONT with 7 managed rule groups, and
    ListResourcesForWebACL returning 0 because it covers REGIONAL resources ONLY.

    Reporting that 0 as "attached to nothing" would be a fabricated finding, so
    association is declared unmeasurable instead.
    """
    r = _Harness().wa().rh().fis().waf(
        regional=(), cloudfront=(_acl("CreatedByCloudFront-9355f4a0"),),
        details=(_acl_detail("CreatedByCloudFront-9355f4a0", rules=7),),
    ).artifact().run()

    waf = r.web_acl
    assert waf.regional_web_acls == 0
    assert waf.cloudfront_web_acls == 1
    assert waf.cloudfront_region == "us-east-1"
    assert waf.web_acls_with_rules == 1
    assert waf.rule_groups == 7
    assert waf.default_allow_web_acls == 1
    assert waf.association_measurable is False
    assert "ASSOCIATION is not established" in waf.note
    assert any("never proof of non-association" in s for s in r.does_not_establish)
    assert any("NOT a default-deny posture" in s for s in r.does_not_establish)


def test_the_cloudfront_region_is_pinned_to_us_east_1():
    """CLOUDFRONT-scope web ACLs are resolvable ONLY in us-east-1. A read issued in the
    governed region would fail wherever that is not us-east-1 and read as a broken
    integration rather than as a scope rule."""
    assert mod._CLOUDFRONT_REGION == "us-east-1"
    r = _Harness().all_empty().run()
    assert r.web_acl.cloudfront_region == "us-east-1"


def test_artifact_reports_are_enumerated_and_never_claimed_as_captured():
    """GetReport requires a termToken from GetTermForReport, so no unattended
    collector can fetch one. Listing is read-only; capture is not."""
    reports = [_report(i, series="SOC") for i in range(3)]
    reports += [_report(i + 10, series="ISO", acceptance="EXPLICIT") for i in range(2)]
    r = _Harness().wa().rh().fis().waf().artifact(reports=reports).run()

    art = r.aws_artifact
    assert art.reports == 5
    assert art.by_series == {"SOC": 3, "ISO": 2}
    assert art.explicit_acceptance_reports == 2
    assert art.download_requires_terms_acceptance is True
    assert "CAPTURE is not" in art.note
    assert any("NOT evidence in hand" in s for s in r.does_not_establish)
    # And they are AWS's attestations, not this account's.
    assert any("NOT AVA's own compliance" in s for s in r.does_not_establish)


# --------------------------------------------------------------------------
# None versus zero, and not-enabled versus enabled-and-empty
# --------------------------------------------------------------------------


def test_a_denied_limb_is_unmeasured_not_zero():
    """A 0 on a limb we were refused would assert an empty Resilience Hub."""
    r = _Harness().wa().rh_error().fis().waf().artifact().run()

    rh = r.resilience_hub
    assert rh.status == READ_DENIED
    assert rh.apps is None            # NOT 0
    assert rh.assessments is None
    assert rh.policies is None
    assert rh.targets == []
    assert rh.policy_attached_to_apps is None
    assert r.limbs_denied == 1
    assert r.limbs_measured == 4


def test_not_enabled_is_distinguishable_from_enabled_and_empty():
    """Both are non-green and neither yields a count, but one needs a customer
    enablement step and the other needs nothing."""
    empty = _Harness().all_empty().run()
    off = _Harness().wa().rh().fis(
    ).waf().artifact_error(code="SubscriptionRequiredException").run()

    assert empty.aws_artifact.status == READ_MEASURED
    assert empty.aws_artifact.reports == 0            # measured zero
    assert off.aws_artifact.status == READ_NOT_ENABLED
    assert off.aws_artifact.reports is None           # unmeasured
    assert empty.aws_artifact.status != off.aws_artifact.status
    assert off.limbs_not_enabled == 1
    assert off.limbs_denied == 0


def test_a_denied_limb_does_not_blank_the_four_that_answered():
    """One failing leg must never take the working ones with it."""
    r = _Harness().wa_error().rh(policies=(_policy(),)).fis().waf().artifact(
        reports=(_report(),)
    ).run()

    assert r.well_architected.status == READ_DENIED
    assert r.resilience_hub.status == READ_MEASURED
    assert r.resilience_hub.policies == 1
    assert r.aws_artifact.reports == 1
    assert r.live is True
    assert r.limbs_measured == 4


def test_a_cloudfront_failure_leaves_the_regional_reading_intact():
    """The two scopes are independent namespaces. A CLOUDFRONT denial must degrade the
    CloudFront count to None — not to 0, and not take REGIONAL with it."""
    h = _Harness().wa().rh().fis().artifact()
    h.stub["wafv2"].add_response("list_web_acls", {"WebACLs": [_acl("regional-1")]})
    h.stub["wafv2"].add_client_error("list_web_acls", service_error_code="AccessDeniedException")
    h.stub["wafv2"].add_response("get_web_acl", {"WebACL": _acl_detail("regional-1", rules=3)})
    r = h.run()

    waf = r.web_acl
    assert waf.status == READ_MEASURED
    assert waf.regional_web_acls == 1
    assert waf.cloudfront_web_acls is None       # UNMEASURED, not zero
    assert "UNMEASURED (not zero)" in waf.note
    assert waf.rule_groups == 3


def test_the_masked_policy_arn_never_carries_the_account_id():
    """Resilience Hub policy ARNs embed the account id and reach an API response."""
    r = _Harness().wa().rh(policies=(_policy(),)).fis().waf().artifact().run()
    for t in r.resilience_hub.targets:
        assert ACCOUNT not in (t.policy_ref or "")
        assert not (t.policy_ref or "").startswith("arn:")


def test_a_denied_limb_message_is_account_masked():
    from botocore.exceptions import ClientError
    from services.govern_assurance_reads import classify_read_error

    exc = ClientError(
        {"Error": {"Code": "AccessDeniedException",
                   "Message": f"User: arn:aws:sts::{ACCOUNT}:assumed-role/r/s is not "
                              f"authorized to perform: wellarchitected:ListWorkloads"}},
        "ListWorkloads",
    )
    _, note = classify_read_error(exc)
    assert ACCOUNT not in note


# --------------------------------------------------------------------------
# The envelope: a count, never a boolean
# --------------------------------------------------------------------------


def test_the_limb_buckets_partition_the_total():
    """Five independent limbs, every one in exactly one bucket, summing to the
    denominator. A census whose buckets do not close is how a dropped leg vanishes."""
    for r in (
        _Harness().all_empty().run(),
        _Harness().wa_error().rh().fis().waf().artifact().run(),
        _Harness().wa_error().rh_error(code="OptInRequiredException").fis_error()
        .waf_error().artifact_error().run(),
    ):
        total = (r.limbs_measured + r.limbs_denied + r.limbs_not_enabled
                 + r.limbs_failed + r.limbs_unmeasured)
        assert total == r.limbs_total == 5


def test_live_is_a_floor_and_the_envelope_carries_the_count():
    """ConnectorCensus's lesson applied to five services: one readable limb must not
    badge the whole panel live with nothing to qualify it."""
    r = _Harness().wa_error().rh_error().fis_error().waf_error().artifact(
        reports=(_report(),)
    ).run()

    assert r.live is True                 # the floor
    assert r.limbs_measured == 1          # the truth
    assert "1 of 5" in r.note
    assert "FLOOR" in r.note
    assert any("NOT a complete assurance picture" in s for s in r.does_not_establish)


def test_every_unmeasured_limb_is_named_in_does_not_establish():
    """An unmeasured limb is not a limb with nothing in it, and the reader is told
    which ones they are by name."""
    r = _Harness().wa_error().rh_error().fis().waf().artifact().run()
    text = " ".join(r.does_not_establish)
    assert "well_architected" in text
    assert "resilience_hub" in text
    assert "fault_injection" not in text      # this one answered


def test_a_total_failure_is_not_live_and_claims_nothing():
    r = _Harness().wa_error().rh_error().fis_error().waf_error().artifact_error().run()

    assert r.live is False
    assert r.limbs_measured == 0
    assert r.establishes == []
    assert r.limbs_denied == 5
    assert "0 of 5" in r.note


def test_all_five_limbs_measured_reports_a_complete_picture():
    r = _Harness().all_empty().run()
    assert r.limbs_measured == 5
    assert r.limbs_total == 5
    assert r.live is True
    assert not any("NOT a complete assurance picture" in s for s in r.does_not_establish)
    assert r.region == REGION


def test_the_region_is_the_governed_one_and_is_published():
    """The control-plane and governed regions differ here and the tiers fail SILENTLY
    when swapped — every call still succeeds, it just describes the wrong estate."""
    r = _Harness().all_empty().run()
    assert r.region == REGION
    assert r.source == "aws-resilience-assurance"


# --------------------------------------------------------------------------
# Caps and deadlines
# --------------------------------------------------------------------------


def test_the_web_acl_inspection_cap_is_disclosed_and_leaves_counts_as_floors():
    original = mod._MAX_WEB_ACL_INSPECTIONS
    mod._MAX_WEB_ACL_INSPECTIONS = 1
    try:
        h = _Harness().wa().rh().fis().artifact()
        h.stub["wafv2"].add_response(
            "list_web_acls", {"WebACLs": [_acl("a1"), _acl("a2")]}
        )
        h.stub["wafv2"].add_response("list_web_acls", {"WebACLs": []})
        h.stub["wafv2"].add_response("get_web_acl", {"WebACL": _acl_detail("a1", rules=4)})
        r = h.run()
    finally:
        mod._MAX_WEB_ACL_INSPECTIONS = original

    waf = r.web_acl
    assert waf.regional_web_acls == 2            # both were LISTED
    assert waf.rule_inspection_complete is False  # only one was INSPECTED
    assert waf.rule_groups == 4                   # a floor
    assert "cap" in waf.note


def test_a_failed_get_web_acl_is_skipped_rather_than_counted_as_rule_less():
    """"0 rules" is a finding; unknown is not. Same reason `attached_target_count` is
    Optional in the SCP walk."""
    h = _Harness().wa().rh().fis().artifact()
    h.stub["wafv2"].add_response("list_web_acls", {"WebACLs": [_acl("a1"), _acl("a2")]})
    h.stub["wafv2"].add_response("list_web_acls", {"WebACLs": []})
    h.stub["wafv2"].add_client_error("get_web_acl", service_error_code="AccessDeniedException")
    h.stub["wafv2"].add_response("get_web_acl", {"WebACL": _acl_detail("a2", rules=2)})
    r = h.run()

    waf = r.web_acl
    assert waf.regional_web_acls == 2
    assert waf.web_acls_with_rules == 1          # the one we could read
    assert waf.rule_groups == 2
    assert waf.rule_inspection_complete is False


def test_an_untriggered_cap_emits_no_caveat():
    """A disclosure on every response is a disclosure nobody can act on."""
    r = _Harness().all_empty().run()
    assert r.resilience_hub.truncated is False
    assert r.aws_artifact.truncated is False
    assert "floor" not in (r.resilience_hub.note or "")
    assert "cap" not in (r.aws_artifact.note or "")


def test_a_starved_limb_is_unmeasured_and_never_a_measured_zero():
    """THE REGRESSION, and the worst bug this surface could have.

    An earlier draft had `_wa_workloads` return its empty accumulator when the budget
    stopped the first page, so `len([]) == 0` published `workloads: 0` under status
    `measured` — a fabricated measured zero about an account nobody looked at. Here the
    deadline is already past when the fan-out starts, so NOTHING may be reported.
    """
    original = mod._TOTAL_DEADLINE_S
    mod._TOTAL_DEADLINE_S = -1.0      # exhausted before the first take()
    try:
        r = _Harness().svc._load()    # no stubs queued: no call may be attempted
    finally:
        mod._TOTAL_DEADLINE_S = original

    assert r.limbs_measured == 0
    assert r.limbs_unmeasured == 5
    assert r.live is False
    for limb in (r.well_architected, r.resilience_hub, r.fault_injection,
                 r.web_acl, r.aws_artifact):
        assert limb.status == "unmeasured"
        assert "NOT ATTEMPTED" in (limb.note or "")
    # Every count is None — none of them is 0.
    assert r.well_architected.workloads is None
    assert r.resilience_hub.apps is None
    assert r.resilience_hub.policies is None
    assert r.fault_injection.experiment_templates is None
    assert r.web_acl.regional_web_acls is None
    assert r.aws_artifact.reports is None
    # And the buckets still partition.
    assert (r.limbs_measured + r.limbs_denied + r.limbs_not_enabled
            + r.limbs_failed + r.limbs_unmeasured) == 5


def test_a_truncated_read_is_not_cached_but_a_denied_one_is():
    """`should_cache=lambda r: r.live` is too weak here, and the gap was measured: the
    first request after a container recreate had the lens walk cut short by the clock,
    `live` was True, and the degraded answer was PINNED for the full 15-minute TTL.

    The asymmetry is whose fault the gap is. A denial is a stable fact about the
    account and caches. A deadline or cap is a fact about our contention and must not.
    """
    from services.govern_resilience_assurance_service import _was_cut_short

    complete = _Harness().all_empty().run()
    assert _was_cut_short(complete) is False      # cacheable

    denied = _Harness().wa_error().rh().fis().waf().artifact().run()
    assert denied.live is True
    assert denied.limbs_denied == 1
    assert _was_cut_short(denied) is False        # a denial is stable — cache it

    original = mod._MAX_WEB_ACL_INSPECTIONS
    mod._MAX_WEB_ACL_INSPECTIONS = 1
    try:
        h = _Harness().wa().rh().fis().artifact()
        h.stub["wafv2"].add_response("list_web_acls", {"WebACLs": [_acl("a1"), _acl("a2")]})
        h.stub["wafv2"].add_response("list_web_acls", {"WebACLs": []})
        h.stub["wafv2"].add_response("get_web_acl", {"WebACL": _acl_detail("a1", rules=4)})
        truncated = h.run()
    finally:
        mod._MAX_WEB_ACL_INSPECTIONS = original

    assert truncated.live is True
    assert truncated.web_acl.rule_inspection_complete is False
    assert _was_cut_short(truncated) is True      # transient — do NOT cache


def test_an_unread_lens_catalog_is_never_rendered_as_the_word_none():
    """A null interpolated into prose reads like a measurement. The live defect was the
    sentence "None lens(es) are available to apply"."""
    from services.govern_resilience_assurance_service import _establishes
    from models.govern_resilience_assurance import (
        ArtifactAssurance, FaultInjectionAssurance, ResilienceHubAssurance,
        WebAclAssurance, WellArchitectedAssurance,
    )

    wa = WellArchitectedAssurance(
        status=READ_MEASURED, workloads=0, lenses_available=None,
        reviewed_workloads=0, review_walk_complete=False,
    )
    lines = _establishes(wa, ResilienceHubAssurance(), FaultInjectionAssurance(),
                         WebAclAssurance(), ArtifactAssurance())
    joined = " ".join(lines)
    assert "None lens" not in joined
    assert "None " not in joined
    assert "unknown rather than zero" in joined


def test_the_shared_deadline_bounds_the_whole_response_not_each_limb():
    """Five limbs at a 12s per-limb deadline bounds the REQUEST at 60s, which is long
    enough to be the problem the deadline was meant to prevent. One shared clock is the
    only thing that bounds what a caller actually waits for."""
    assert not hasattr(mod, "_LIMB_DEADLINE_S"), "the per-limb deadline is gone on purpose"
    assert mod._TOTAL_DEADLINE_S <= 45.0
    assert mod._MAX_TOTAL_READS >= 20


def test_the_envelope_discloses_the_shared_budget_when_it_bites():
    """A budget that bit in limb two is WHY limb five is unmeasured, so the disclosure
    belongs on the envelope where a reader sees it next to the counts."""
    original = mod._TOTAL_DEADLINE_S
    mod._TOTAL_DEADLINE_S = -1.0
    try:
        r = _Harness().svc._load()
    finally:
        mod._TOTAL_DEADLINE_S = original

    assert "deadline" in r.note
    assert "floor" in r.note
    assert "0 of 5" in r.note


def test_the_artifact_walk_follows_pagination():
    """397 reports on the live account, 50 per page — page one is not the total."""
    h = _Harness().wa().rh().fis().waf()
    h.stub["artifact"].add_response(
        "list_reports", {"reports": [_report(i) for i in range(50)], "nextToken": "more"}
    )
    h.stub["artifact"].add_response("list_reports", {"reports": [_report(99)]})
    r = h.run()

    assert r.aws_artifact.reports == 51
    assert r.aws_artifact.truncated is False


# --------------------------------------------------------------------------
# Operation names and result keys, against the installed service model
# --------------------------------------------------------------------------

#: (boto3 service, operation, result key) for every read this service makes.
_READS = (
    ("wellarchitected", "ListWorkloads", "WorkloadSummaries"),
    ("wellarchitected", "ListLenses", "LensSummaries"),
    ("wellarchitected", "ListLensReviews", "LensReviewSummaries"),
    ("resiliencehub", "ListApps", "appSummaries"),
    ("resiliencehub", "ListAppAssessments", "assessmentSummaries"),
    ("resiliencehub", "ListResiliencyPolicies", "resiliencyPolicies"),
    ("fis", "ListExperimentTemplates", "experimentTemplates"),
    ("fis", "ListExperiments", "experiments"),
    ("wafv2", "ListWebACLs", "WebACLs"),
    ("wafv2", "GetWebACL", "WebACL"),
    ("artifact", "ListReports", "reports"),
)


@pytest.mark.parametrize("service,operation,key", _READS,
                         ids=[f"{s}:{o}" for s, o, _ in _READS])
def test_every_read_uses_a_real_operation_and_a_real_result_key(service, operation, key):
    """A wrong result key CANNOT RAISE — it yields [] and publishes a measured zero,
    which is exactly how `_p_agentcore_policies` reported one ACTIVE Cedar engine as
    empty. Checked against botocore, not against a fixture that would just restate
    whatever the code reads."""
    c = _client(service)
    model = c.meta.service_model.operation_model(operation)   # raises if absent
    assert key in model.output_shape.members, (
        f"{service}:{operation} has no '{key}' output member; it has "
        f"{sorted(model.output_shape.members)}"
    )


def test_list_web_acls_requires_an_explicit_scope():
    """Scope is a REQUIRED input, and the two scopes are separate namespaces — so a
    single probe cannot cover both and an implicit default does not exist."""
    c = _client("wafv2")
    model = c.meta.service_model.operation_model("ListWebACLs")
    assert "Scope" in model.input_shape.required_members


def test_control_towers_list_landing_zones_cap_is_exactly_one():
    """The trap behind the BadRequestException. maxResults is declared min=1 AND max=1,
    botocore does NOT enforce integer ranges client-side, and BadRequestException is in
    `NOT_ENABLED_CODES` — so maxResults=5 would have published OUR parameter bug as the
    finding "AWS Control Tower is not enabled". Measured live: maxResults=1 returns 200
    with zero landing zones."""
    c = _client("controltower")
    meta = c.meta.service_model.operation_model("ListLandingZones").input_shape.members[
        "maxResults"
    ].metadata
    assert meta.get("min") == 1 and meta.get("max") == 1

    from services import govern_data_source_probes as probes
    import inspect
    src = inspect.getsource(probes._p_controltower_landing_zones)
    assert "maxResults=1" in src


def test_artifact_report_download_needs_a_term_token():
    """Why `download_requires_terms_acceptance` is hardcoded True rather than probed:
    it is a property of the API, not of the account."""
    c = _client("artifact")
    model = c.meta.service_model.operation_model("GetReport")
    assert "termToken" in model.input_shape.required_members
    assert "reportId" in model.input_shape.required_members
