"""FOUR ROUTES THAT FAILED OPEN: a failed read published a measured-looking answer.

Each of these returned a shape indistinguishable from a healthy measurement when the
read behind it did not happen:

1. `/govern/compliance/posture` and `/frameworks/{id}/summary` had no live/source/note.
   When `_check_table()` is false, `list_attestations` falls back to a CLASS-LEVEL
   in-memory dict, which on a fresh process is empty — so every count computes to 0 and
   the executive dashboard renders "0 of 826 controls assessed, 0%" under a Compliance
   posture Live badge. A MEASURED CLAIM THAT NOTHING IS ASSESSED, made when nothing was
   read. The fact needed to tell the two apart already existed and was already public —
   `attestation_store_is_persistent()` — and was wired to exactly one route no frontend
   calls.

2. `/govern/guardrails/list` was a bare array whose service caught `ClientError` and
   returned `[]`, so AccessDenied, a throttle and an unreachable region all rendered as
   "read successfully and is empty", pinned for the TTL by `should_cache=bool(r)`. It
   ALSO dropped any guardrail whose per-row `GetGuardrail` raised, with no counter
   anywhere, so an undercount looked like a smaller fleet.

3. `/govern/audit-manager/assessments/{id}` collapsed no-credentials, a network failure
   and an unparseable response into `404 Assessment not found` — a POSITIVE CLAIM ABOUT
   THE ESTATE — while reserving nothing for the `ResourceNotFoundException` it already
   distinguished three lines above.

The NEGATIVE tests carry as much weight as the positive ones: a caveat that fires when
nothing is wrong is unfalsifiable, and a measured ZERO must still be reachable.
"""

import pytest
from botocore.exceptions import ClientError

from models.govern_compliance import CompliancePosture, FrameworkSummary
import api.routes.govern_audit_manager as am
import api.routes.govern_compliance as gc
import api.routes.govern_guardrails as gg
from services.govern_guardrails_service import GuardrailListing


# ───────────────── 1. compliance posture / framework summary ─────────────────


class _FakeComplianceService:
    def __init__(self, persistent: bool):
        self._persistent = persistent

    def attestation_store_is_persistent(self) -> bool:
        return self._persistent

    def get_compliance_posture(self, frameworks):
        # EXACTLY what the real service produces off an empty in-memory fallback: a
        # full framework list with every count zero.
        return CompliancePosture(
            frameworks=[],
            overall_coverage_pct=0.0,
            total_controls=826,
            total_pass=0,
            total_gaps=0,
            total_assessed=0,
        )

    def get_framework_summary(self, framework_id, framework_name, total_controls):
        return FrameworkSummary(
            framework_id=framework_id,
            framework_name=framework_name,
            total_controls=total_controls,
            pass_count=0,
            in_progress_count=0,
            fail_count=0,
            not_started_count=total_controls,
            coverage_pct=0.0,
        )


@pytest.fixture
def unreachable_store(monkeypatch):
    monkeypatch.setattr(gc, "_get_service", lambda: _FakeComplianceService(False))


@pytest.fixture
def reachable_store(monkeypatch):
    monkeypatch.setattr(gc, "_get_service", lambda: _FakeComplianceService(True))


def test_posture_reports_live_false_when_the_attestation_store_is_unreachable(unreachable_store):
    r = gc.get_compliance_posture()
    assert r.live is False
    assert r.source == "in-memory-fallback"
    # The words matter: an operator reading "0 of 826" needs to be told it is not a zero.
    assert "NOT ASSESSED, not zero" in r.note
    # ...and the zeros are still on the payload. They are not hidden; they are DISOWNED.
    assert r.total_assessed == 0 and r.total_controls == 826


def test_posture_reports_live_true_when_the_store_answers(reachable_store):
    r = gc.get_compliance_posture()
    assert r.live is True
    assert r.source == "dynamodb"
    assert "unreachable" not in (r.note or "")


def test_a_measured_zero_is_still_reachable(reachable_store):
    # THE NEGATIVE CONTROL. An estate with nothing attested yet is a real, measured
    # finding of zero, and it must come back live=True. If `live` tracked the counts
    # instead of the STORE, this fix would have replaced one lie with another.
    r = gc.get_compliance_posture()
    assert (r.live, r.total_assessed) == (True, 0)


def test_framework_summary_carries_the_same_triple(unreachable_store):
    r = gc.get_framework_summary("nist-ai-rmf")
    assert r.live is False
    assert "NOT ASSESSED, not zero" in r.note
    assert r.assessed_count == 0


def test_framework_summary_still_404s_an_unknown_framework(reachable_store):
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as e:
        gc.get_framework_summary("not-a-framework")
    assert e.value.status_code == 404


def test_the_note_is_said_in_one_place():
    # Two routes, one sentence. Written as a constant so they cannot drift into
    # describing the same outage differently.
    assert gc._attestation_read_triple(_FakeComplianceService(False))["note"] is gc._STORE_UNREACHABLE_NOTE
    assert gc._attestation_read_triple(_FakeComplianceService(True))["note"] is gc._STORE_PERSISTENT_NOTE


# ───────────────────────── 2. /govern/guardrails/list ─────────────────────────


class _Response:
    def __init__(self):
        self.headers = {}


def _listing(read_ok=True, n=0, dropped=0, code=None):
    return GuardrailListing(
        templates=[object()] * n, read_ok=read_ok, dropped=dropped, read_error_code=code
    )


def test_guardrails_list_503s_when_no_region_answered(monkeypatch):
    monkeypatch.setattr(
        gg, "run_over_regions",
        lambda fn: [("us-east-1", _listing(read_ok=False, code="AccessDeniedException")),
                    ("us-east-2", _listing(read_ok=False, code="ReadFailed"))],
    )
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as e:
        gg.list_guardrails(_Response())
    assert e.value.status_code == 503
    assert "NOT ASSESSED" in e.value.detail
    assert "not an empty guardrail estate" in e.value.detail


def test_guardrails_list_serves_a_measured_zero_as_200(monkeypatch):
    # THE NEGATIVE CONTROL, and the one that makes 503 meaningful: an account that really
    # has no guardrails must still get an empty array with a 200.
    monkeypatch.setattr(
        gg, "run_over_regions",
        lambda fn: [("us-east-1", _listing(read_ok=True, n=0))],
    )
    resp = _Response()
    out = gg.list_guardrails(resp)
    assert out == []
    assert resp.headers["X-Guardrails-Regions-Measured"] == "1/1"
    assert resp.headers["X-Guardrails-Dropped"] == "0"


def test_a_partial_region_read_is_reported_rather_than_shrinking_the_list(monkeypatch):
    monkeypatch.setattr(
        gg, "run_over_regions",
        lambda fn: [("us-east-1", _listing(read_ok=True, n=7)),
                    ("us-east-2", _listing(read_ok=False, code="ReadFailed"))],
    )
    resp = _Response()
    out = gg.list_guardrails(resp)
    assert len(out) == 7
    assert resp.headers["X-Guardrails-Regions-Measured"] == "1/2"


def test_dropped_rows_are_counted_so_the_list_is_known_to_be_a_floor(monkeypatch):
    monkeypatch.setattr(
        gg, "run_over_regions",
        lambda fn: [("us-east-1", _listing(read_ok=True, n=5, dropped=2))],
    )
    resp = _Response()
    assert len(gg.list_guardrails(resp)) == 5
    # THE DEFECT: these two were dropped with only a per-row log line behind them.
    assert resp.headers["X-Guardrails-Dropped"] == "2"


def test_a_failed_list_read_is_never_cached(monkeypatch):
    # `should_cache` used to be `bool(r)` — non-empty — which pinned nothing on failure
    # but also refused to cache a measured zero. The predicate is now `read_ok`.
    import services.govern_guardrails_service as svc
    src = open(svc.__file__, encoding="utf-8").read()
    assert "should_cache=lambda r: r.read_ok," in src
    assert "self._fetch_guardrails_list, should_cache=lambda r: bool(r)," not in src


# ─────────────────── 3. Audit Manager assessment detail ───────────────────


def _client_error(code, msg="nope"):
    return ClientError({"Error": {"Code": code, "Message": msg}}, "GetAssessment")


def test_only_resource_not_found_yields_a_404(monkeypatch):
    monkeypatch.setattr(am, "_am_client", lambda: (_ for _ in ()).throw(
        _client_error("ResourceNotFoundException")))
    assert am._fetch_assessment_detail("a-1") is None

    from fastapi import HTTPException
    monkeypatch.setattr(am, "_fetch_assessment_detail", lambda aid: None)
    with pytest.raises(HTTPException) as e:
        am.get_assessment("a-1")
    assert e.value.status_code == 404


@pytest.mark.parametrize("code", ["AccessDeniedException", "ThrottlingException",
                                  "ValidationException", "UnrecognizedClientException"])
def test_every_other_client_error_is_live_false_not_a_404(monkeypatch, code):
    monkeypatch.setattr(am, "_am_client", lambda: (_ for _ in ()).throw(_client_error(code)))
    d = am._fetch_assessment_detail("a-1")
    assert d is not None, f"{code} must not masquerade as ResourceNotFound"
    assert d.live is False
    assert d.source == "error"
    assert "NOT evidence that the assessment does not exist" in d.note
    # The route hands it straight through rather than raising — a 200 with live:false.
    # (The previous version of this line was `assert ... if hasattr(...) else True`,
    # which is unfalsifiable; it asserted nothing at all.)
    served = am.get_assessment("a-1")
    assert served.live is False and served.source == "error"


def test_a_non_aws_failure_is_also_live_false(monkeypatch):
    monkeypatch.setattr(am, "_am_client", lambda: (_ for _ in ()).throw(
        RuntimeError("connection reset")))
    d = am._fetch_assessment_detail("a-1")
    assert d.live is False
    assert "connection reset" in d.note


def test_a_live_detail_is_still_live(monkeypatch):
    class _AM:
        def get_assessment(self, assessmentId):
            return {"assessment": {
                "metadata": {
                    "id": assessmentId, "name": "SOC 2", "status": "ACTIVE",
                    "roles": [{"roleArn": "arn:aws:iam::123456789012:role/Owner"}],
                    "delegations": [{"roleArn": "arn:aws:iam::123456789012:role/Reviewer"}],
                    "scope": {"awsAccounts": [{"id": "123456789012"}]},
                    "assessmentReportsDestination": {
                        "destination": "s3://bucket-123456789012/reports"},
                },
                "framework": {"id": "fw-1", "metadata": {"name": "SOC 2"}},
            }}
    monkeypatch.setattr(am, "_am_client", lambda: _AM())
    d = am._fetch_assessment_detail("a-1")
    assert d.live is True
    assert d.framework_id == "fw-1" and d.framework_name == "SOC 2"
    # roles comes from `roles`, delegated_roles from `delegations`. They used to be the
    # same list, sourced from `delegations`.
    assert d.roles != d.delegated_roles
    assert len(d.roles) == 1 and len(d.delegated_roles) == 1
    # MASKED ON THE SUCCESS PATH. Everything below crossed the boundary raw.
    for blob in (str(d.roles), str(d.delegated_roles), str(d.scope),
                 str(d.assessment_reports_destination)):
        assert "123456789012" not in blob, blob


# ───────────────── 4. Audit Manager cache keys (item 23) ─────────────────


def test_cache_keys_are_stamped_with_the_region_the_read_used(monkeypatch):
    monkeypatch.setattr(am, "get_governed_regions", lambda: ["eu-west-1", "us-east-1"])
    key = am._am_cache_key("assessments")
    assert "eu-west-1" in key
    # BOTH regions, as the posture service in this module does: either one moving must
    # invalidate the entry.
    assert am.settings.AWS_REGION in key


def test_a_governed_region_change_changes_every_key(monkeypatch):
    before = {}
    monkeypatch.setattr(am, "get_governed_regions", lambda: ["us-east-1"])
    for kind in ("assessments", "control-sets", "evidence-folders"):
        before[kind] = am._am_cache_key(kind, "a-1")
    # `POST /govern/regions/govern mode="replace"` can do exactly this with no restart.
    monkeypatch.setattr(am, "get_governed_regions", lambda: ["eu-west-1"])
    for kind in ("assessments", "control-sets", "evidence-folders"):
        after = am._am_cache_key(kind, "a-1")
        assert after != before[kind], (
            f"{kind} key is byte-identical across a governed-region change, so the old "
            "region's answer is served for the rest of the 900s TTL under live:true"
        )


def test_no_cache_key_still_embeds_settings_aws_region_alone():
    src = open(am.__file__, encoding="utf-8").read()
    for stale in (
        'f"audit-manager:assessments:{settings.AWS_REGION}"',
        'f"audit-manager:control-sets:{settings.AWS_REGION}:{assessment_id}"',
        'f"audit-manager:evidence-folders:{settings.AWS_REGION}:{assessment_id}"',
    ):
        assert stale not in src


def test_assessment_summary_no_longer_publishes_a_fabricated_framework():
    # `framework_id` was assigned `delegations[0].roleArn` — a delegation ROLE ARN
    # published as a framework identifier under live:true. `list_assessments` carries no
    # framework field at all, so there is no correct value and the field is gone.
    assert "framework_id" not in am.AssessmentSummary.model_fields
    assert "framework_name" not in am.AssessmentSummary.model_fields
    # The detail model keeps them, because `get_assessment` really does carry them.
    assert "framework_id" in am.AssessmentDetail.model_fields


def test_the_docblock_no_longer_advertises_a_field_list_assessments_lacks():
    src = open(am.__file__, encoding="utf-8").read()
    head = src[: src.index("import logging")]
    assert "IT CARRIES NO FRAMEWORK FIELD AT ALL" in head
    assert "list_assessments → assessments[]{id, name, status, roles, frameworkId" not in head


# ─────────── 2b. the service's own counting, not just the route's headers ───────────
#
# The route tests above stub `run_over_regions` with a fabricated `GuardrailListing`, so
# they gate the HEADER PLUMBING and not the counting. Mutating `dropped.append(gid)` to
# `pass` left all of them green, which is exactly the "fixture that does not cross the
# branch" shape. These exercise `_fetch_guardrails_listing` against a stubbed client.


class _StubBedrock:
    """ListGuardrails returns `ids`; GetGuardrail raises for ids in `failing`."""

    def __init__(self, ids, failing=()):
        self._ids = list(ids)
        self._failing = set(failing)

    def list_guardrails(self, **kwargs):
        return {"guardrails": [{"id": i, "name": i, "status": "READY"} for i in self._ids]}

    def get_guardrail(self, guardrailIdentifier, guardrailVersion):
        if guardrailIdentifier in self._failing:
            raise _client_error("AccessDeniedException", "no GetGuardrail for you")
        return {
            "name": guardrailIdentifier,
            "status": "READY",
            "guardrailArn": f"arn:aws:bedrock:us-east-1:123456789012:guardrail/{guardrailIdentifier}",
        }


def _svc_with(stub, monkeypatch):
    from services.govern_guardrails_service import GovernGuardrailsService
    s = GovernGuardrailsService(region="us-east-1")
    monkeypatch.setattr(s, "_bedrock_client", lambda: stub)
    return s


def test_the_service_counts_every_row_it_had_to_drop(monkeypatch):
    svc = _svc_with(_StubBedrock(["g1", "g2", "g3", "g4"], failing=["g2", "g4"]), monkeypatch)
    listing = svc._fetch_guardrails_listing()
    assert listing.read_ok is True
    assert len(listing.templates) == 2
    # THE DEFECT: these two vanished with only a per-row log line behind them, so an
    # undercount was indistinguishable from a smaller fleet.
    assert listing.dropped == 2


def test_dropped_is_zero_when_nothing_was_dropped(monkeypatch):
    # The negative control: a caveat that fires when nothing is wrong is unfalsifiable.
    svc = _svc_with(_StubBedrock(["g1", "g2"]), monkeypatch)
    listing = svc._fetch_guardrails_listing()
    assert (listing.read_ok, len(listing.templates), listing.dropped) == (True, 2, 0)


def test_a_list_read_failure_is_read_ok_false_and_not_an_empty_estate(monkeypatch):
    class _Boom:
        def list_guardrails(self, **kwargs):
            raise _client_error("AccessDeniedException", "denied")

    svc = _svc_with(_Boom(), monkeypatch)
    listing = svc._fetch_guardrails_listing()
    assert listing.read_ok is False
    assert listing.templates == []
    assert listing.read_error_code == "AccessDeniedException"


def test_a_genuinely_empty_estate_is_read_ok_true(monkeypatch):
    svc = _svc_with(_StubBedrock([]), monkeypatch)
    listing = svc._fetch_guardrails_listing()
    assert (listing.read_ok, listing.templates, listing.dropped) == (True, [], 0)
