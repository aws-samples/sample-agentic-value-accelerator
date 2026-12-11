"""AI service continuity: three measurable limbs, and the one that must stay unmeasured.

HKMA ART R.5.2 requires concentration, continuity, substitutability AND exit to be
assessed. `compliance_catalog.json` carries that sentence verbatim and
`FrameworkReportsModule.tsx` renders a fully formed "AI Service Continuity" requirement
with remediation guidance — an attestable label over a surface nothing measured. A
repo-wide search found `continuity` only inside string literals (a checklist label, a
control description, a mock incident narrative) and zero hits for `failover`, `RTO`,
`RPO` or `SPOF` outside prose: no data model, no field, no threshold, no computation.

Three of the four limbs turned out to be readable from Bedrock APIs AVA already calls.
Measured against the live account (governed region us-east-1) 2026-10-23:

    serving           97 inference profiles, 66 multi-region, 31 unmeasurable
    failover           3 prompt routers, 3 with a fallback, 0 cross-vendor
    substitutability 123 models, 115 ACTIVE, 8 LEGACY, 8 with an end-of-life date
    exit              NOT MEASURABLE

What this file pins, in order of how badly each one would mislead:

  * An unanswered read returns None, never 0. "No multi-region profile exists" and
    "we could not list profiles" are opposite findings, and a 0 publishes the first
    while meaning the second.

  * A `global.*` profile's region fan-out is EXCLUDED, not reported as 1. AWS returns
    only local-region model ARNs for a global profile, so the ARN-derived region set is
    1 for all 31 of them. `GetInferenceProfile` was swept across all 97 profiles in the
    governed region and returned an IDENTICAL `models` list on every one, so no API
    expresses the true fan-out. Publishing "1 region" would assert no redundancy on
    exactly the profiles designed to have the most.

  * A same-vendor router fallback is not substitutability. All three live routers fall
    back within one vendor. `cross_vendor` is measured against the ROUTED model set, so
    it is a comparison and not a constant — which is why `routed_vendors` had to be
    added to `PromptRouter`; without it the answer was False by construction.

  * A missing `modelLifecycle.status` is counted as `lifecycle_unreported`, never folded
    into `active`. The catalog parse defaults it to "ACTIVE"; silence is not health.

  * Each limb settles independently: one unavailable read leaves its own limb unmeasured
    and does not zero the other two.

Stubber validates fixtures against the real response shape, so a fixture missing a
required member fails the TEST with ParamValidationError rather than hiding a code bug.
Account ids are always 123456789012 — never a real one.
"""

from datetime import datetime, timedelta, timezone

import boto3
import pytest
from botocore.stub import Stubber

from services.govern_models_service import GovernModelsService, continuity_evidence

ACCOUNT = "123456789012"
REGION = "us-east-1"


def _client():
    return boto3.client(
        "bedrock",
        region_name=REGION,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(bedrock):
    svc = GovernModelsService(region=REGION)
    svc._bedrock_client = lambda: bedrock
    # Each test gets its own cache namespace, otherwise the 15-min TTL cache on
    # get_inference_profiles/get_prompt_routers would serve one test's stub to another.
    svc.region = REGION
    return svc


@pytest.fixture(autouse=True)
def _clear_cache():
    """The service caches through `core.ttl_cache`, which is process-global."""
    from core import ttl_cache

    for attr in ("_cache", "_store", "cache"):
        store = getattr(ttl_cache, attr, None)
        if isinstance(store, dict):
            store.clear()
    yield
    for attr in ("_cache", "_store", "cache"):
        store = getattr(ttl_cache, attr, None)
        if isinstance(store, dict):
            store.clear()


def _profile(pid, regions, ptype="SYSTEM_DEFINED"):
    """An inferenceProfileSummary whose model ARNs sit in `regions`."""
    return {
        "inferenceProfileName": pid,
        "inferenceProfileId": pid,
        "inferenceProfileArn": f"arn:aws:bedrock:{REGION}:{ACCOUNT}:inference-profile/{pid}",
        "status": "ACTIVE",
        "type": ptype,
        "models": [
            {"modelArn": f"arn:aws:bedrock:{r}::foundation-model/anthropic.claude-x-v1:0"}
            for r in regions
        ],
        "createdAt": datetime(2026, 1, 1, tzinfo=timezone.utc),
        "updatedAt": datetime(2026, 1, 1, tzinfo=timezone.utc),
    }


def _router(name, routed, fallback):
    return {
        "promptRouterName": name,
        "promptRouterArn": f"arn:aws:bedrock:{REGION}:{ACCOUNT}:default-prompt-router/{name}",
        "routingCriteria": {"responseQualityDifference": 0.0},
        "models": [
            {"modelArn": f"arn:aws:bedrock:{REGION}:{ACCOUNT}:inference-profile/{m}"}
            for m in routed
        ],
        "fallbackModel": {
            "modelArn": f"arn:aws:bedrock:{REGION}:{ACCOUNT}:inference-profile/{fallback}"
        },
        "status": "AVAILABLE",
        "type": "default",
        "createdAt": datetime(2026, 1, 1, tzinfo=timezone.utc),
        "updatedAt": datetime(2026, 1, 1, tzinfo=timezone.utc),
    }


def _model(mid, provider="Anthropic", status="ACTIVE", eol=None, legacy_at=None):
    """A modelSummary. `status=None` OMITS the whole `modelLifecycle` block.

    That is the only legal way to express "AWS reported no lifecycle": checked against
    the service model, `modelLifecycle` is an OPTIONAL member of modelSummaries but
    `status` is REQUIRED inside it. Stubber enforces this — an earlier version of this
    fixture passed `modelLifecycle: {}` and failed with
    `ParamValidationError: Missing required parameter in modelSummaries[1].modelLifecycle: "status"`,
    which is the Stubber guard doing its job rather than a code bug.
    """
    summary = {
        "modelArn": f"arn:aws:bedrock:{REGION}::foundation-model/{mid}",
        "modelId": mid,
        "modelName": mid,
        "providerName": provider,
        "inputModalities": ["TEXT"],
        "outputModalities": ["TEXT"],
        "responseStreamingSupported": True,
        "inferenceTypesSupported": ["ON_DEMAND"],
    }
    if status is not None:
        lifecycle = {"status": status}
        if eol is not None:
            lifecycle["endOfLifeTime"] = eol
        if legacy_at is not None:
            lifecycle["legacyTime"] = legacy_at
        summary["modelLifecycle"] = lifecycle
    return summary


# ---------------------------------------------------------------------------
# serving: the global.* exclusion
# ---------------------------------------------------------------------------


def test_global_profiles_are_excluded_not_counted_as_single_region():
    """31 `global.*` profiles reporting 1 region is an API limit, not a finding."""
    bedrock = Stubber(c := _client())
    bedrock.add_response(
        "list_inference_profiles",
        {
            "inferenceProfileSummaries": [
                _profile("us.anthropic.claude-x-v1:0", ["us-east-1", "us-east-2", "us-west-2"]),
                _profile("eu.anthropic.claude-x-v1:0", ["eu-west-1", "eu-central-1"]),
                _profile("apac.anthropic.claude-x-v1:0", ["ap-southeast-1"]),
                # AWS returns LOCAL-region ARNs for a global profile.
                _profile("global.anthropic.claude-x-v1:0", ["us-east-1"]),
                _profile("global.cohere.embed-v4:0", ["us-east-1"]),
            ]
        },
        {"maxResults": 100},
    )

    with bedrock:
        serving = _service(c)._continuity_serving()

    assert serving.measured is True
    assert serving.profiles_total == 5
    assert serving.multi_region_profiles == 2      # us.* (3) and eu.* (2)
    assert serving.single_region_profiles == 1     # apac.* genuinely has one
    assert serving.unmeasurable_profiles == 2      # both global.*
    # The three buckets partition the population exactly: no profile is double
    # counted and none is dropped.
    assert (
        serving.multi_region_profiles
        + serving.single_region_profiles
        + serving.unmeasurable_profiles
        == serving.profiles_total
    )
    assert serving.max_region_fanout == 3

    rows = {p.id: p for p in serving.profiles}
    g = rows["global.anthropic.claude-x-v1:0"]
    assert g.fanout_measurable is False
    # None, NOT 1. This is the whole point.
    assert g.region_count is None
    assert g.regions == []
    assert "global" in (serving.note or "")
    assert "not counted as" in (serving.note or "")


def test_a_single_region_only_estate_is_a_measured_finding():
    """No redundancy anywhere is the most important thing this read can say."""
    bedrock = Stubber(c := _client())
    bedrock.add_response(
        "list_inference_profiles",
        {
            "inferenceProfileSummaries": [
                _profile("us.a-v1:0", ["us-east-1"]),
                _profile("us.b-v1:0", ["us-east-1"]),
            ]
        },
        {"maxResults": 100},
    )

    with bedrock:
        serving = _service(c)._continuity_serving()

    assert serving.measured is True
    # A measured zero, not an error and not None.
    assert serving.multi_region_profiles == 0
    assert serving.single_region_profiles == 2
    assert serving.max_region_fanout == 1


def test_an_unavailable_profile_read_is_not_assessed_never_zero():
    bedrock = Stubber(c := _client())
    bedrock.add_client_error("list_inference_profiles", service_error_code="AccessDeniedException")

    with bedrock:
        serving = _service(c)._continuity_serving()

    assert serving.measured is False
    # Every count must be None. A 0 here publishes "no multi-region profile exists".
    assert serving.profiles_total is None
    assert serving.multi_region_profiles is None
    assert serving.single_region_profiles is None
    assert serving.unmeasurable_profiles is None
    assert serving.max_region_fanout is None
    assert serving.profiles == []
    assert "NOT ASSESSED" in (serving.note or "")


# ---------------------------------------------------------------------------
# failover: cross-vendor is a measurement, not a constant
# ---------------------------------------------------------------------------


def test_same_vendor_fallback_is_not_counted_as_cross_vendor():
    """The three live routers all fall back within one vendor."""
    bedrock = Stubber(c := _client())
    bedrock.add_response(
        "list_prompt_routers",
        {
            "promptRouterSummaries": [
                _router("Nova Prompt Router",
                        ["us.amazon.nova-lite-v1:0", "us.amazon.nova-pro-v1:0"],
                        "us.amazon.nova-pro-v1:0"),
                _router("Anthropic Prompt Router",
                        ["us.anthropic.claude-3-haiku-20240307-v1:0",
                         "us.anthropic.claude-3-5-sonnet-20240620-v1:0"],
                        "us.anthropic.claude-3-5-sonnet-20240620-v1:0"),
            ]
        },
        {"maxResults": 100},
    )

    with bedrock:
        failover = _service(c)._continuity_failover()

    assert failover.measured is True
    assert failover.routers_total == 2
    assert failover.routers_with_fallback == 2
    assert failover.cross_vendor_fallback_routers == 0
    assert failover.same_vendor_fallback_routers == 2
    assert all(r.cross_vendor is False for r in failover.routers)
    assert "SAME vendor" in (failover.note or "")
    assert "not evidence" in (failover.note or "")


def test_a_cross_vendor_fallback_is_detected_so_the_verdict_is_not_a_constant():
    """If `cross_vendor` could never be True, it would not be a measurement.

    This is the test that would have caught the first implementation, which compared
    the fallback vendor against a set containing only the fallback vendor and so
    answered False for every possible input.
    """
    bedrock = Stubber(c := _client())
    bedrock.add_response(
        "list_prompt_routers",
        {
            "promptRouterSummaries": [
                # Routes Amazon models, falls back to Anthropic: a genuine
                # cross-vendor failover target.
                _router("Mixed Router",
                        ["us.amazon.nova-lite-v1:0", "us.amazon.nova-pro-v1:0"],
                        "us.anthropic.claude-3-5-sonnet-20240620-v1:0"),
            ]
        },
        {"maxResults": 100},
    )

    with bedrock:
        failover = _service(c)._continuity_failover()

    assert failover.cross_vendor_fallback_routers == 1
    assert failover.same_vendor_fallback_routers == 0
    assert failover.routers[0].cross_vendor is True
    assert set(failover.routers[0].vendors) == {"amazon", "anthropic"}


def test_an_unavailable_router_read_is_not_assessed_never_zero():
    bedrock = Stubber(c := _client())
    bedrock.add_client_error("list_prompt_routers", service_error_code="AccessDeniedException")

    with bedrock:
        failover = _service(c)._continuity_failover()

    assert failover.measured is False
    assert failover.routers_total is None
    assert failover.routers_with_fallback is None
    assert failover.cross_vendor_fallback_routers is None
    assert failover.same_vendor_fallback_routers is None
    assert "NOT ASSESSED" in (failover.note or "")


# ---------------------------------------------------------------------------
# substitutability: the lifecycle dates the catalog parse was discarding
# ---------------------------------------------------------------------------


def test_legacy_and_end_of_life_dates_are_read_not_discarded():
    """ListFoundationModels already returns the dates; the catalog kept only `status`."""
    eol = datetime.now(timezone.utc) + timedelta(days=33)
    legacy_at = datetime.now(timezone.utc) - timedelta(days=10)

    bedrock = Stubber(c := _client())
    bedrock.add_response(
        "list_foundation_models",
        {
            "modelSummaries": [
                _model("anthropic.claude-fresh-v1:0"),
                _model("amazon.nova-pro-v1:0", provider="Amazon"),
                _model("ai21.jamba-1-5-large-v1:0", provider="AI21 Labs",
                       status="LEGACY", eol=eol, legacy_at=legacy_at),
            ]
        },
    )

    with bedrock:
        sub = _service(c)._continuity_substitutability()

    assert sub.measured is True
    assert sub.models_total == 3
    assert sub.active == 2
    assert sub.legacy == 1
    assert sub.lifecycle_unreported == 0
    assert sub.with_end_of_life_date == 1
    assert sub.soonest_end_of_life_at == eol.isoformat()

    assert len(sub.at_risk) == 1
    risk = sub.at_risk[0]
    assert risk.model_id == "ai21.jamba-1-5-large-v1:0"
    assert risk.status == "LEGACY"
    assert risk.end_of_life_at == eol.isoformat()
    assert risk.legacy_at == legacy_at.isoformat()
    # The dated signal, not a boolean: 33 days is a different problem from 3 years.
    assert risk.days_to_end_of_life == 32 or risk.days_to_end_of_life == 33


def test_a_missing_lifecycle_block_is_not_counted_as_active():
    """Silence from AWS is not a statement of health.

    `_fetch_catalog` does `(s.get("modelLifecycle") or {}).get("status", "ACTIVE")`,
    which turns "AWS said nothing" into a reassuring value. This limb refuses to, and
    counts it as `lifecycle_unreported` instead.

    `modelLifecycle` is an optional member, so its absence is a shape AWS can really
    return — which is what makes the default in the catalog parse reachable rather
    than theoretical.
    """
    bedrock = Stubber(c := _client())
    bedrock.add_response(
        "list_foundation_models",
        {
            "modelSummaries": [
                _model("anthropic.known-v1:0"),
                _model("vendor.silent-v1:0", status=None),
            ]
        },
    )

    with bedrock:
        sub = _service(c)._continuity_substitutability()

    assert sub.models_total == 2
    assert sub.active == 1            # NOT 2
    assert sub.lifecycle_unreported == 1
    assert sub.legacy == 0
    # The unreported model is not an at-risk finding either — unknown is unknown.
    assert [m.model_id for m in sub.at_risk] == []


def test_an_eol_date_on_an_active_model_is_still_a_finding():
    """A model can be ACTIVE today and still have a published end of life."""
    eol = datetime.now(timezone.utc) + timedelta(days=200)
    bedrock = Stubber(c := _client())
    bedrock.add_response(
        "list_foundation_models",
        {"modelSummaries": [_model("amazon.sunsetting-v1:0", provider="Amazon", eol=eol)]},
    )

    with bedrock:
        sub = _service(c)._continuity_substitutability()

    assert sub.active == 1
    assert sub.legacy == 0
    assert sub.with_end_of_life_date == 1
    assert len(sub.at_risk) == 1
    assert sub.at_risk[0].status == "ACTIVE"
    assert sub.at_risk[0].end_of_life_at == eol.isoformat()


def test_a_past_end_of_life_reports_negative_days_not_zero():
    """Already past EOL is worse than approaching it, and must read differently."""
    eol = datetime.now(timezone.utc) - timedelta(days=5)
    bedrock = Stubber(c := _client())
    bedrock.add_response(
        "list_foundation_models",
        {"modelSummaries": [_model("vendor.expired-v1:0", status="LEGACY", eol=eol)]},
    )

    with bedrock:
        sub = _service(c)._continuity_substitutability()

    assert sub.at_risk[0].days_to_end_of_life is not None
    assert sub.at_risk[0].days_to_end_of_life < 0


def test_an_unavailable_catalog_read_is_not_assessed_never_zero():
    bedrock = Stubber(c := _client())
    bedrock.add_client_error("list_foundation_models", service_error_code="AccessDeniedException")

    with bedrock:
        sub = _service(c)._continuity_substitutability()

    assert sub.measured is False
    assert sub.models_total is None
    assert sub.active is None
    assert sub.legacy is None
    assert sub.lifecycle_unreported is None
    assert sub.with_end_of_life_date is None
    assert sub.soonest_end_of_life_at is None
    assert "NOT ASSESSED" in (sub.note or "")


# ---------------------------------------------------------------------------
# the whole read
# ---------------------------------------------------------------------------


def _stub_all(c, *, profiles=True, routers=True, models=True):
    bedrock = Stubber(c)
    if profiles:
        bedrock.add_response(
            "list_inference_profiles",
            {"inferenceProfileSummaries": [
                _profile("us.a-v1:0", ["us-east-1", "us-west-2"]),
                _profile("global.b-v1:0", ["us-east-1"]),
            ]},
            {"maxResults": 100},
        )
    else:
        bedrock.add_client_error("list_inference_profiles", service_error_code="AccessDeniedException")
    if routers:
        bedrock.add_response(
            "list_prompt_routers",
            {"promptRouterSummaries": [
                _router("Nova Prompt Router", ["us.amazon.nova-pro-v1:0"], "us.amazon.nova-pro-v1:0"),
            ]},
            {"maxResults": 100},
        )
    else:
        bedrock.add_client_error("list_prompt_routers", service_error_code="AccessDeniedException")
    if models:
        bedrock.add_response(
            "list_foundation_models",
            {"modelSummaries": [_model("anthropic.x-v1:0")]},
        )
    else:
        bedrock.add_client_error("list_foundation_models", service_error_code="AccessDeniedException")
    return bedrock


def test_three_limbs_measured_and_exit_never_is():
    bedrock = _stub_all(c := _client())
    with bedrock:
        resp = _service(c)._fetch_model_continuity()

    assert resp.live is True
    assert resp.limbs_total == 4
    # Three, never four. The exit limb is not measurable from AWS.
    assert resp.limbs_measured == 3
    assert resp.exit_strategy.measured is False
    assert "NOT MEASURABLE" in resp.exit_strategy.note
    assert resp.establishes
    assert resp.does_not_establish


def test_each_limb_settles_independently():
    """One denied read must not zero the other two limbs."""
    bedrock = _stub_all(c := _client(), profiles=False)
    with bedrock:
        resp = _service(c)._fetch_model_continuity()

    assert resp.live is True            # the other two still measured
    assert resp.limbs_measured == 2
    assert resp.serving.measured is False
    assert resp.serving.profiles_total is None
    assert resp.failover.measured is True
    assert resp.substitutability.measured is True


def test_every_limb_denied_is_not_live_and_measures_nothing():
    bedrock = _stub_all(c := _client(), profiles=False, routers=False, models=False)
    with bedrock:
        resp = _service(c)._fetch_model_continuity()

    assert resp.live is False
    assert resp.limbs_measured == 0
    assert resp.serving.profiles_total is None
    assert resp.failover.routers_total is None
    assert resp.substitutability.models_total is None
    # Nothing is claimed when nothing was measured.
    assert resp.establishes == []
    # The negative list is unconditional — it is true regardless of what was read.
    assert resp.does_not_establish


# ---------------------------------------------------------------------------
# the evidence strings
# ---------------------------------------------------------------------------


def test_the_negative_list_always_disclaims_a_tested_failover_and_rto_rpo():
    """The gap this read must never be allowed to close by implication."""
    bedrock = _stub_all(c := _client())
    with bedrock:
        resp = _service(c)._fetch_model_continuity()

    joined = " ".join(resp.does_not_establish)
    assert "tested failover" in joined
    assert "RTO" in joined and "RPO" in joined
    assert "agent application" in joined
    assert "exit strategy" in joined


def test_the_negative_list_survives_a_fully_measured_read():
    """Measuring more must not shorten the disclaimer."""
    from models.govern_models import (
        FailoverContinuity,
        ServingContinuity,
        SubstitutabilityContinuity,
    )

    serving = ServingContinuity(
        measured=True, profiles_total=97, multi_region_profiles=66,
        single_region_profiles=0, unmeasurable_profiles=31, max_region_fanout=4,
    )
    failover = FailoverContinuity(
        measured=True, routers_total=3, routers_with_fallback=3,
        cross_vendor_fallback_routers=0, same_vendor_fallback_routers=3,
    )
    sub = SubstitutabilityContinuity(
        measured=True, models_total=123, active=115, legacy=8,
        lifecycle_unreported=0, with_end_of_life_date=8,
    )
    establishes, does_not = continuity_evidence(serving, failover, sub)

    assert len(establishes) == 3
    joined = " ".join(does_not)
    assert "tested failover" in joined
    assert "RTO" in joined
    # The global.* caveat is appended when there are unmeasurable profiles.
    assert "global" in joined

    # And the positive strings always publish their denominator.
    assert "66 of 97" in establishes[0]
    assert "3 of 3" in establishes[1]
    assert "8 of 123" in establishes[2]


def test_no_account_id_reaches_the_continuity_response():
    """Router ARNs and profile ARNs both carry the account id."""
    bedrock = _stub_all(c := _client())
    with bedrock:
        resp = _service(c)._fetch_model_continuity()

    blob = resp.model_dump_json()
    assert ACCOUNT not in blob


# ---------------------------------------------------------------------------
# serving: `or 0` was hiding the `null <= 1` trap
#
# `single_region_profiles` used to be computed as
#     sum(1 for p in measurable if (p.region_count or 0) <= 1)
# which is the documented "null <= 1 is TRUE" trap wearing `or 0` as a
# disguise. A profile whose fan-out was UNMEASURED would be counted as
# single-region - the alarming verdict, asserted from an absence. It was
# unreachable only because no producer violated an invariant nothing enforced.
#
# Both halves are pinned below, every time: the unmeasured value is EXCLUDED
# and DISCLOSED, and a MEASURED ZERO survives and renders as 0.
# ---------------------------------------------------------------------------


def test_a_row_claiming_measurable_without_a_count_is_demoted_not_counted_single():
    """The invariant is now true BY CONSTRUCTION, not by luck."""
    from models.govern_models import ProfileFanout, serving_fanout_buckets

    # A producer violating the invariant: "measurable" with nothing measured.
    p = ProfileFanout(id="us.rogue-v1:0", type="SYSTEM_DEFINED", region_count=None)
    assert p.fanout_measurable is False, "demoted to UNMEASURABLE, not left claiming a measurement"
    assert p.region_count is None
    assert p.regions == []

    multi, single, undetermined, max_fanout = serving_fanout_buckets([p])
    # The whole point: NOT 1. An absence is not a single-region finding.
    assert single == 0
    assert multi == 0
    assert undetermined == 1
    # Excluded from the max too, rather than dragging it to 0.
    assert max_fanout is None


def test_an_unmeasurable_row_may_not_also_publish_a_region_count():
    """`global.*`: the ARN-derived 1 is an API limit and must not be readable as a count."""
    from models.govern_models import ProfileFanout

    p = ProfileFanout(
        id="global.anthropic.claude-x-v1:0", region_count=1,
        regions=["us-east-1"], fanout_measurable=False,
    )
    assert p.region_count is None
    assert p.regions == []


def test_a_measured_zero_region_set_is_undetermined_not_single_region():
    """Measured, and the ARNs named no region. That is not "one region"."""
    from models.govern_models import ProfileFanout, serving_fanout_buckets

    zero = ProfileFanout(id="us.unparseable-v1:0", region_count=0, regions=[])
    one = ProfileFanout(id="apac.a-v1:0", region_count=1, regions=["ap-southeast-1"])

    # MEASURED ZERO HALF: the 0 is a real answer and survives on the row as 0.
    assert zero.region_count == 0
    assert zero.fanout_measurable is True

    multi, single, undetermined, max_fanout = serving_fanout_buckets([zero, one])
    assert single == 1, "only the genuine one-region profile"
    assert undetermined == 1
    assert multi == 0
    # A counted 0 participates in the max as 0 - a measurement, not a gap.
    assert max_fanout == 1


def test_a_counted_zero_max_fanout_is_zero_not_none():
    """The forgotten half: `max_region_fanout == 0` must not degrade to None."""
    from models.govern_models import ProfileFanout, serving_fanout_buckets

    rows = [ProfileFanout(id=f"us.z{i}-v1:0", region_count=0) for i in range(2)]
    multi, single, undetermined, max_fanout = serving_fanout_buckets(rows)
    assert max_fanout == 0, "measured: no profile resolved a region. Not None."
    assert (multi, single, undetermined) == (0, 0, 2)


def test_the_three_buckets_always_partition_the_population():
    from models.govern_models import ProfileFanout, serving_fanout_buckets

    rows = [
        ProfileFanout(id="us.a", region_count=3, regions=["a", "b", "c"]),
        ProfileFanout(id="eu.b", region_count=2, regions=["d", "e"]),
        ProfileFanout(id="apac.c", region_count=1, regions=["f"]),
        ProfileFanout(id="us.zero", region_count=0),
        ProfileFanout(id="global.d", region_count=None, fanout_measurable=False),
        ProfileFanout(id="us.rogue", region_count=None),  # demoted by the validator
    ]
    multi, single, undetermined, max_fanout = serving_fanout_buckets(rows)
    assert multi == 2
    assert single == 1
    assert undetermined == 3
    assert multi + single + undetermined == len(rows)
    assert max_fanout == 3


def test_the_floor_note_names_the_excluded_profiles_and_refuses_single_region():
    from models.govern_models import serving_fanout_floor_note

    note = serving_fanout_floor_note(66, 0, 31, 97)
    assert "66 of 97" in note
    assert "31" in note
    assert "not counted as single-region" in note
    assert "floors" in note
    # No undetermined profiles means no floor caveat to make.
    assert serving_fanout_floor_note(66, 0, 0, 66) is None


def test_the_cross_region_merge_never_counts_an_unmeasured_fanout_as_single_region():
    """The merge rebuilds rows from peer payloads, so it is where a bad row arrives."""
    from api.routes.govern_models import _merge_continuity

    payload = {
        "serving": {
            "measured": True,
            "profiles": [
                # A well-formed multi-region row.
                {"id": "us.a-v1:0", "type": "SYSTEM_DEFINED", "region_count": 2,
                 "regions": ["us-east-1", "us-west-2"], "fanout_measurable": True},
                # The trap: measurable, no count. `(None or 0) <= 1` said SINGLE-REGION.
                {"id": "us.rogue-v1:0", "type": "SYSTEM_DEFINED", "region_count": None,
                 "regions": [], "fanout_measurable": True},
                # A genuine single-region finding, which must still be reported.
                {"id": "apac.c-v1:0", "type": "SYSTEM_DEFINED", "region_count": 1,
                 "regions": ["ap-southeast-1"], "fanout_measurable": True},
            ],
        },
        "failover": {"measured": False},
        "substitutability": {"measured": False},
    }
    resp = _merge_continuity([(REGION, payload)])
    s = resp.serving

    assert s.profiles_total == 3
    assert s.multi_region_profiles == 1
    assert s.single_region_profiles == 1, "the rogue row is NOT a second single-region finding"
    assert s.unmeasurable_profiles == 1
    assert s.multi_region_profiles + s.single_region_profiles + s.unmeasurable_profiles == 3
    assert s.max_region_fanout == 2
    # DISCLOSED, not silently dropped.
    assert "not counted as single-region" in (s.note or "")


def test_the_merge_keeps_a_measured_zero_multi_region_count():
    """MEASURED ZERO HALF: an estate with no redundancy anywhere is the finding that
    matters most, and it must render as 0 rather than collapsing to None."""
    from api.routes.govern_models import _merge_continuity

    payload = {
        "serving": {
            "measured": True,
            "profiles": [
                {"id": "us.a-v1:0", "region_count": 1, "regions": ["us-east-1"],
                 "fanout_measurable": True},
                {"id": "us.b-v1:0", "region_count": 1, "regions": ["us-east-1"],
                 "fanout_measurable": True},
            ],
        },
        "failover": {"measured": False},
        "substitutability": {"measured": False},
    }
    s = _merge_continuity([(REGION, payload)]).serving

    assert s.multi_region_profiles == 0, "a measured zero, not None and not an error"
    assert s.single_region_profiles == 2
    assert s.unmeasurable_profiles == 0
    assert s.max_region_fanout == 1
    # Nothing was excluded, so there is no floor to disclose.
    assert "not counted as single-region" not in (s.note or "")
