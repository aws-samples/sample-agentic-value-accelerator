"""A service-approval run must JOIN to a use case, and an outage must never read as a refusal.

WHY THIS FILE EXISTS
--------------------
`models/govern_use_case_gates.py` records REQ-22 "Service approval granted" as unmeasurable,
and its recorded reason is a missing JOIN rather than a missing store, verbatim:

    "AVA does have a service-approval surface - `ServiceApprovalService` /
     `/service-approval` - and it is keyed on a SERVICE SLUG, with no use-case field
     anywhere on the run record. So a granted approval cannot be attributed to a use case,
     and a use case cannot be shown to hold one."

`scope_use_case_id` is that field. What this file pins is that the join is TRUSTWORTHY,
because a join key that is merely present is the failure this repo has already paid for
twice: `BusinessCase.scope_use_case_id` is declared, validated, has a backend writer and is
populated by no frontend path (REQ-05's recorded blocker), and `Deployment.scope_use_case_id`
is the same story one table over.

THE SIX WAYS THIS COULD GO WRONG QUIETLY, one section each below
----------------------------------------------------------------
1. A MALFORMED id collapsing to None instead of raising. "No use case" and "a broken
   reference to a use case" render identically downstream and only one is the operator's
   fault, so a typo must be refused at the boundary - never a None in the store.

2. A NULL OR AN EMPTY STRING instead of an omission. `_to_item` flattens the whole model
   onto the item, and `model_dump_json()` emits every field including the unset ones - so
   the sparse rule here needs a `pop` and the helper, and both have to be defended. A
   stored NULL asserts the run is attributed to nothing in particular, which is a different
   claim from "not attributed", and once `scope-use-case-index` is keyed on the attribute a
   NULL or "" key value makes DynamoDB reject the whole PutItem.

3. AN UNREADABLE STORE READING AS "NOT APPROVED". The single most important property here.
   There are FIVE independent ways the read can fail to measure - a failed Query, a
   truncated Query, a dropped row, an unreadable approval report, an unparseable one - and
   every one of them must produce `unknown`, never `not-granted`. A gate that maps
   `not-granted` to UNMET would publish a governance finding manufactured out of an outage.

4. A COMPLETED RUN COUNTED AS A GRANT. `RunStatus.COMPLETED` means the pipeline finished.
   The pipeline's own verdict is `APPROVED | APPROVED WITH EXCEPTIONS | REQUIRES
   REMEDIATION` and lives only in `07-summarize/APPROVAL-REPORT.md`, so a `REQUIRES
   REMEDIATION` run is byte-identical on the row to an approved one. Reading the status as
   the verdict would reproduce REQ-22's own recorded `source_defect` - "the service approval
   is asserted from the approval stage it is supposed to be evidence for" - through a new
   mechanism.

5. A SUPERSEDED GRANT STAYING GRANTED. A service approved last year and re-assessed this
   year as REQUIRES REMEDIATION must not remain granted on the strength of the older run.

6. AN UNATTRIBUTED RUN MAKING A ZERO LOOK MEASURED, or worse, being handed to the use case
   that happened to be asked about. The second is a fabricated join and is worse than the
   zero it replaces, because it is unfalsifiable from the response.

HOW THE PATCHING WORKS, STATED BECAUSE GETTING IT WRONG ONCE WROTE 251 LIVE ROWS
--------------------------------------------------------------------------------
`ServiceApprovalService` consults `self._table` (see `_has_ddb` and `_load_scope`) and
`self._s3` (see `_has_s3` and `_read_approval_report`), both assigned in `__init__`. Those
are the attributes these tests replace - verified by reading the source, and defended by
`test_the_fakes_are_actually_consulted`, which asserts the fake recorded the call. The
standing failure in this repo is a test that patches a GUESSED accessor name (`_ddb`,
`_dynamo`, `_approvals_table`), silently patches nothing, and reaches a live table;
`tests/conftest.py` blocks the traffic at the transport, but only after the test has stopped
testing what it thinks it is. A patch that targets a non-existent attribute is a no-op that
reads as a precaution.

Faked by hand. This repo uses neither moto nor responses.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError
from pydantic import ValidationError

from core.ttl_cache import clear_all
from models.service_approval import (
    CANONICAL_APPROVAL_REPORT_PATH,
    GRANTING_REPORT_VERDICTS,
    REPORT_MEASURED_SOURCES,
    REPORT_SOURCE_LOCAL,
    REPORT_SOURCE_NO_REPORT,
    REPORT_SOURCE_NOT_APPLICABLE,
    REPORT_SOURCE_S3,
    REPORT_SOURCE_UNPARSEABLE,
    REPORT_SOURCE_UNREADABLE,
    AttributedServiceApprovalRun,
    Framework,
    ReportVerdict,
    RunStatus,
    ServiceApprovalRun,
    ServiceApprovalRunCreate,
    ServiceApprovalVerdict,
    default_phases,
    parse_report_verdict,
    service_approval_verdict,
)
# Aliased so pytest does not try to COLLECT it: a module-level name beginning `Test`
# is a candidate test class, and this enum has an `__init__`, which pytest reports as a
# PytestCollectionWarning on every run of this file.
from models.service_approval import TestingMode as _TestingMode
from services import service_approval_service as sas
from services.service_approval_service import ServiceApprovalService

_UC = "uc-a1b2c3d4e5"
_UC_OTHER = "uc-0f1e2d3c4b"
_TABLE = "fake-service-approval-runs"
_BUCKET = "fake-service-approval-artifacts"

_APPROVED_REPORT = (
    "# Approval Report - Amazon Bedrock\n\n**Verdict:** APPROVED\n\n## Coverage\n- 56%\n"
)
_EXCEPTIONS_REPORT = (
    "# Approval Report\n\n- **Verdict**: APPROVED WITH EXCEPTIONS\n\nTwo controls deferred.\n"
)
_REMEDIATION_REPORT = "# Approval Report\n\nVerdict: REQUIRES REMEDIATION\n"


# ===========================================================================
# Fakes
# ===========================================================================


class FakeRunTable:
    """A `pk`/`sk` Table supporting put_item and a paginated query.

    `query` really pages, because truncation is one of the five unmeasured states section 3
    is about and a fake that returned everything in one page could not reach it.
    """

    def __init__(self, items: Optional[List[dict]] = None) -> None:
        self.items: List[dict] = [dict(i) for i in (items or [])]
        self.puts: List[dict] = []
        self.query_calls = 0
        #: Raise this on `query` instead of answering.
        self.query_error: Optional[Exception] = None
        #: Hand back a LastEvaluatedKey on every page, so the page budget is exhausted.
        self.always_more = False
        #: Rows per page when `always_more` is set.
        self.page_size = 1

    def put_item(self, Item: dict):  # noqa: N803 - boto3's own parameter name
        self.puts.append(dict(Item))
        self.items = [
            i for i in self.items if (i.get("pk"), i.get("sk")) != (Item.get("pk"), Item.get("sk"))
        ]
        self.items.append(dict(Item))
        return {}

    def query(self, **kwargs):
        self.query_calls += 1
        if self.query_error is not None:
            raise self.query_error
        if self.always_more:
            start = int((kwargs.get("ExclusiveStartKey") or {}).get("n", 0))
            page = self.items[start : start + self.page_size]
            return {"Items": [dict(i) for i in page], "LastEvaluatedKey": {"n": start + 1}}
        return {"Items": [dict(i) for i in self.items]}

    def get_item(self, Key: dict):  # noqa: N803
        for item in self.items:
            if (item.get("pk"), item.get("sk")) == (Key.get("pk"), Key.get("sk")):
                return {"Item": dict(item)}
        return {}


class _Body:
    def __init__(self, payload: bytes) -> None:
        self._payload = payload

    def read(self) -> bytes:
        return self._payload


class FakeS3:
    """Serves report bytes by `<slug>/<path>` key, or raises a chosen ClientError."""

    def __init__(self, objects: Optional[Dict[str, str]] = None) -> None:
        self.objects: Dict[str, str] = dict(objects or {})
        self.get_calls: List[str] = []
        #: `{key: error_code}` - raise a ClientError with this code for that key.
        self.errors: Dict[str, str] = {}

    def get_object(self, Bucket: str, Key: str):  # noqa: N803
        self.get_calls.append(Key)
        if Key in self.errors:
            raise ClientError(
                {"Error": {"Code": self.errors[Key], "Message": "forced by test"}},
                "GetObject",
            )
        if Key not in self.objects:
            raise ClientError(
                {"Error": {"Code": "NoSuchKey", "Message": "absent"}}, "GetObject"
            )
        return {"Body": _Body(self.objects[Key].encode("utf-8"))}


@pytest.fixture(autouse=True)
def _no_boto_clients(monkeypatch):
    """Stop `__init__` building real clients, and clear the TTL cache around every test.

    `__init__` calls `aws_clients.resource` / `aws_clients.client` unconditionally, before
    it looks at the table name, and every call is wrapped in `except Exception`. Raising
    here therefore leaves `_table`, `_s3` and `_agentcore` all None, which is exactly the
    blank slate these tests then fill in by hand.
    """

    def _refuse(*_args, **_kwargs):
        raise RuntimeError("tests must not build real AWS clients")

    monkeypatch.setattr(sas.aws_clients, "resource", _refuse)
    monkeypatch.setattr(sas.aws_clients, "client", _refuse)
    clear_all()
    yield
    clear_all()


def make_service(
    *,
    table: Optional[FakeRunTable] = None,
    s3: Optional[FakeS3] = None,
    table_name: str = _TABLE,
    bucket_name: str = _BUCKET,
    local_root: Optional[str] = None,
) -> ServiceApprovalService:
    svc = ServiceApprovalService(
        table_name=table_name,
        bucket_name=bucket_name,
        region="us-east-1",
        agent_runtime_arn="",
        local_artifacts_root=local_root,
    )
    # THE ATTRIBUTES THE SOURCE ACTUALLY CONSULTS. `_has_ddb` reads `table_name` AND
    # `_table`; `_has_s3` reads `bucket_name` AND `_s3`. Both are set here and both are
    # asserted to have been reached by `test_the_fakes_are_actually_consulted`.
    assert "_table" in vars(svc) and "_s3" in vars(svc), (
        "ServiceApprovalService no longer assigns _table / _s3 in __init__, so these "
        "fakes patch nothing. Re-read the source before trusting any result in this file."
    )
    svc._table = table
    svc._s3 = s3
    return svc


def run_row(
    *,
    slug: str,
    service: str = "Amazon Bedrock",
    status: RunStatus = RunStatus.COMPLETED,
    use_case: Optional[str] = _UC,
    created_at: Optional[datetime] = None,
    report_path: Optional[str] = CANONICAL_APPROVAL_REPORT_PATH,
) -> ServiceApprovalRun:
    now = created_at or datetime(2026, 11, 1, 12, 0, tzinfo=timezone.utc)
    return ServiceApprovalRun(
        slug=slug,
        service=service,
        framework=Framework.CCMV4,
        testing_mode=_TestingMode.SKIP,
        status=status,
        created_at=now,
        updated_at=now,
        phases=default_phases(),
        approval_report_path=report_path,
        scope_use_case_id=use_case,
    )


def seeded(rows: List[ServiceApprovalRun]) -> FakeRunTable:
    """A table pre-loaded through the REAL `_to_item`, so the round trip is genuine."""
    writer = make_service(table=FakeRunTable())
    return FakeRunTable([writer._to_item(r) for r in rows])


# ===========================================================================
# 1. A malformed anchor is REFUSED, not nulled
# ===========================================================================


@pytest.mark.parametrize(
    "bad",
    [
        "nope",
        "uc-SHORT",
        "uc-a1b2c3d4e",  # nine hex, one short
        "uc-a1b2c3d4e5f",  # eleven hex, one long
        "uc-g1h2i3j4k5",  # right length, not hex
        "USECASE#uc-a1b2c3d4e5",
        12345,
    ],
)
def test_malformed_anchor_is_refused_on_the_create_request(bad):
    with pytest.raises(ValidationError):
        ServiceApprovalRunCreate(service="Amazon Bedrock", scope_use_case_id=bad)


def test_malformed_anchor_is_refused_on_the_run_record_too():
    """The record validates as well as the request, because it is rehydrated from storage.

    A hand-edited or earlier-schema row carrying a broken anchor must not parse into a run
    whose anchor silently became None - that would publish a broken pointer as "this run is
    not attributed", which is the one outcome the coercion exists to prevent.
    """
    with pytest.raises(ValidationError):
        run_row(slug="s-1", use_case="uc-not-hex!!")


def test_a_well_formed_anchor_is_normalised_not_merely_accepted():
    created = ServiceApprovalRunCreate(
        service="Amazon Bedrock", scope_use_case_id="  UC-A1B2C3D4E5  "
    )
    assert created.scope_use_case_id == _UC


# ===========================================================================
# 2. An unset anchor is OMITTED - never null, never ""
# ===========================================================================


@pytest.mark.parametrize("unset", [None, "", "   "])
def test_an_unset_anchor_is_omitted_from_the_stored_item(unset):
    """Absent means NOT ATTRIBUTED. A stored NULL or "" is a different, false claim.

    Asserts on the KEY'S PRESENCE rather than on its value, because `item.get(...)` returns
    None for both "omitted" and "stored as NULL" - the two states this test exists to tell
    apart. `assertIn`-style key checks are the only form that can fail over the defect.
    """
    svc = make_service(table=FakeRunTable())
    run = run_row(slug="s-1", use_case=None)
    run.scope_use_case_id = unset if unset is None else None
    item = svc._to_item(run)

    assert "scope_use_case_id" not in item, (
        "an unattributed run must carry NO scope attribute at all; boto3 serialises None as "
        f"a DynamoDB NULL, which is a stored value. Got {item.get('scope_use_case_id')!r}."
    )
    # And the whole item must be free of the sentinel in any other spelling, because the
    # flat `_to_item` could reintroduce it through `model_dump_json()`.
    assert "" not in [v for k, v in item.items() if k.startswith("scope")]


def test_a_blank_anchor_from_the_api_boundary_never_reaches_the_item():
    """`scope_use_case_id=""` on the request coerces to None and then to an omission.

    The two halves are separate defences and this crosses both: the model's coercion, and
    `scope_item_attrs`' sparse write.
    """
    created = ServiceApprovalRunCreate(service="Amazon Bedrock", scope_use_case_id="")
    assert created.scope_use_case_id is None
    svc = make_service(table=FakeRunTable())
    run = run_row(slug="s-1", use_case=created.scope_use_case_id)
    assert "scope_use_case_id" not in svc._to_item(run)


def test_a_set_anchor_round_trips_through_the_item_under_the_platform_spelling():
    svc = make_service(table=FakeRunTable())
    item = svc._to_item(run_row(slug="s-1", use_case=_UC))

    assert item["scope_use_case_id"] == _UC
    # The PLATFORM spelling and no synonym. `govern_use_case_conditions_service._to_item`
    # writes a second bare `use_case_id` key beside it; that is a known defect there and
    # must not be reproduced, because two accepted spellings means two places a run can be
    # claimed from and no rule for resolving a disagreement.
    assert "use_case_id" not in item
    assert svc._from_item(item).scope_use_case_id == _UC


def test_create_run_persists_the_anchor_end_to_end():
    table = FakeRunTable()
    svc = make_service(table=table)
    svc.create_run(
        ServiceApprovalRunCreate(service="Amazon Bedrock", scope_use_case_id=_UC),
        created_by="someone@example.net",
    )
    assert table.puts, "create_run wrote nothing"
    assert table.puts[-1]["scope_use_case_id"] == _UC


def test_create_run_omits_the_anchor_when_none_was_given():
    table = FakeRunTable()
    svc = make_service(table=table)
    svc.create_run(ServiceApprovalRunCreate(service="Amazon Bedrock"))
    assert table.puts
    assert "scope_use_case_id" not in table.puts[-1]


# ===========================================================================
# 3. THE LOAD-BEARING PROPERTY: an unreadable store is never "not approved"
# ===========================================================================


def test_a_failed_query_reports_unknown_not_not_granted():
    table = FakeRunTable()
    table.query_error = ClientError(
        {"Error": {"Code": "ProvisionedThroughputExceededException", "Message": "x"}},
        "Query",
    )
    state = make_service(table=table).service_approval_state(_UC)

    assert state.verdict is ServiceApprovalVerdict.UNKNOWN
    assert state.verdict is not ServiceApprovalVerdict.NOT_GRANTED
    assert state.live is False
    assert state.source == sas.SCOPE_SOURCE_UNAVAILABLE
    assert "UNKNOWN" in (state.note or "")
    assert state.claim.startswith("Nothing")


def test_no_table_handle_reports_unknown_not_not_granted():
    """A configured table with no handle is an outage, not an empty store."""
    state = make_service(table=None).service_approval_state(_UC)
    assert state.verdict is ServiceApprovalVerdict.UNKNOWN
    assert state.source == sas.SCOPE_SOURCE_UNAVAILABLE


def test_a_truncated_query_reports_unknown_not_not_granted():
    """A short read is wrong in BOTH directions, so it cannot establish either verdict.

    It can hide a run that grants AND a newer run that supersedes one, which is why
    truncation forces unknown here rather than merely lowering a count.
    """
    table = seeded([run_row(slug="s-1", use_case=_UC_OTHER)])
    table.always_more = True
    state = make_service(table=table).service_approval_state(_UC)

    assert state.truncated is True
    assert state.verdict is ServiceApprovalVerdict.UNKNOWN
    assert "both directions" in (state.note or "")


def test_an_unparseable_stored_row_reports_unknown_not_not_granted():
    """A dropped row LOWERS the attributed count, which reads as 'no approval granted'."""
    table = seeded([run_row(slug="s-1", use_case=_UC_OTHER)])
    table.items.append({"pk": "GLOBAL", "sk": "broken", "service": "Amazon Bedrock"})
    state = make_service(table=table).service_approval_state(_UC)

    assert state.unparseable == 1
    assert state.verdict is ServiceApprovalVerdict.UNKNOWN


def test_a_hand_edited_bad_anchor_in_storage_is_an_unparseable_row_not_a_silent_drop():
    """It must be COUNTED, so the verdict goes unknown rather than quietly shrinking."""
    table = seeded([run_row(slug="s-1", use_case=_UC)])
    bad = dict(table.items[0])
    bad["sk"] = "s-2"
    bad["slug"] = "s-2"
    bad["scope_use_case_id"] = "uc-NOT-HEX!!"
    table.items.append(bad)
    state = make_service(table=table).service_approval_state(_UC)

    assert state.unparseable == 1
    assert state.verdict is ServiceApprovalVerdict.UNKNOWN


def test_an_unreadable_approval_report_reports_unknown_not_not_granted():
    """An S3 denial on the report is an outage, not a refused approval.

    This is the second level at which the three-valued rule has to hold: the run store read
    fine, the run completed, and the EVIDENCE could not be fetched.
    """
    table = seeded([run_row(slug="s-1", use_case=_UC)])
    s3 = FakeS3()
    s3.errors[f"s-1/{CANONICAL_APPROVAL_REPORT_PATH}"] = "AccessDenied"
    state = make_service(table=table, s3=s3).service_approval_state(_UC)

    assert s3.get_calls, "the report was never fetched, so this proves nothing"
    assert state.runs[0].report_source == REPORT_SOURCE_UNREADABLE
    assert state.runs[0].report_verdict is None
    assert state.verdict is ServiceApprovalVerdict.UNKNOWN
    assert state.unmeasured_total == 1
    assert "not a withheld approval" in (state.note or "")


def test_an_unparseable_approval_report_reports_unknown_not_not_granted():
    """Bytes arrived with no recognisable verdict line. A formatting problem, not a refusal."""
    table = seeded([run_row(slug="s-1", use_case=_UC)])
    s3 = FakeS3(
        {
            f"s-1/{CANONICAL_APPROVAL_REPORT_PATH}": (
                "# Approval Report\n\n## Verdict\n[Verdict string with date, service]\n"
            )
        }
    )
    state = make_service(table=table, s3=s3).service_approval_state(_UC)

    assert state.runs[0].report_source == REPORT_SOURCE_UNPARSEABLE
    assert state.verdict is ServiceApprovalVerdict.UNKNOWN


def test_no_artifact_store_at_all_reports_unknown_not_a_missing_report():
    """Without S3 and without a local root, "there is no report" was never measured."""
    table = seeded([run_row(slug="s-1", use_case=_UC)])
    svc = make_service(table=table, s3=None, bucket_name="", local_root=None)
    state = svc.service_approval_state(_UC)

    assert state.runs[0].report_source == REPORT_SOURCE_UNREADABLE
    assert state.verdict is ServiceApprovalVerdict.UNKNOWN


def test_a_malformed_anchor_on_the_read_asks_nothing_and_says_so():
    table = seeded([run_row(slug="s-1", use_case=_UC)])
    state = make_service(table=table).service_approval_state("not-a-use-case")

    assert state.verdict is ServiceApprovalVerdict.UNKNOWN
    assert state.source == sas.SCOPE_SOURCE_INVALID_ID
    assert table.query_calls == 0, "a malformed anchor must not cost a store read"


def test_the_pure_verdict_function_refuses_to_answer_off_an_unusable_read():
    """The arm order is the whole function, so it is pinned directly as well as through I/O."""
    granting = AttributedServiceApprovalRun(
        slug="s-1",
        service="Amazon Bedrock",
        framework=Framework.CCMV4,
        status=RunStatus.COMPLETED,
        created_at=datetime(2026, 11, 1, tzinfo=timezone.utc),
        updated_at=datetime(2026, 11, 1, tzinfo=timezone.utc),
        report_verdict=ReportVerdict.APPROVED,
        report_source=REPORT_SOURCE_S3,
    )
    unmeasured = granting.model_copy(
        update={"report_verdict": None, "report_source": REPORT_SOURCE_UNREADABLE}
    )
    refused = granting.model_copy(
        update={"report_verdict": ReportVerdict.REQUIRES_REMEDIATION}
    )

    assert (
        service_approval_verdict([granting], read_usable=False)
        is ServiceApprovalVerdict.UNKNOWN
    )
    assert (
        service_approval_verdict([granting], read_usable=True)
        is ServiceApprovalVerdict.GRANTED
    )
    # A grant beside an unmeasured run is still a grant: the grant was READ.
    assert (
        service_approval_verdict([granting, unmeasured], read_usable=True)
        is ServiceApprovalVerdict.GRANTED
    )
    # A refusal beside an unmeasured run is NOT a measured refusal.
    assert (
        service_approval_verdict([refused, unmeasured], read_usable=True)
        is ServiceApprovalVerdict.UNKNOWN
    )
    assert (
        service_approval_verdict([refused], read_usable=True)
        is ServiceApprovalVerdict.NOT_GRANTED
    )
    assert (
        service_approval_verdict([], read_usable=True)
        is ServiceApprovalVerdict.NOT_GRANTED
    )


# ===========================================================================
# 4. A COMPLETED run is not a grant. The verdict must be READ.
# ===========================================================================


def test_a_completed_run_whose_report_requires_remediation_is_not_granted():
    table = seeded([run_row(slug="s-1", use_case=_UC)])
    s3 = FakeS3({f"s-1/{CANONICAL_APPROVAL_REPORT_PATH}": _REMEDIATION_REPORT})
    state = make_service(table=table, s3=s3).service_approval_state(_UC)

    assert state.runs[0].status is RunStatus.COMPLETED
    assert state.runs[0].report_verdict is ReportVerdict.REQUIRES_REMEDIATION
    assert state.verdict is ServiceApprovalVerdict.NOT_GRANTED
    assert state.granted_total == 0
    assert state.not_granted_total == 1


def test_a_completed_run_with_an_approving_report_is_granted():
    table = seeded([run_row(slug="s-1", use_case=_UC)])
    s3 = FakeS3({f"s-1/{CANONICAL_APPROVAL_REPORT_PATH}": _APPROVED_REPORT})
    state = make_service(table=table, s3=s3).service_approval_state(_UC)

    assert state.runs[0].report_verdict is ReportVerdict.APPROVED
    assert state.verdict is ServiceApprovalVerdict.GRANTED
    assert state.granted_total == 1
    assert state.approved_with_exceptions_total == 0
    assert state.live is True
    assert state.source == sas.SCOPE_SOURCE_DYNAMODB


def test_approved_with_exceptions_is_not_collapsed_into_plain_approved():
    """The phrase scan is LONGEST FIRST; the prefix overlap is the trap.

    "APPROVED WITH EXCEPTIONS" starts with "APPROVED", so a shortest-first scan silently
    promotes an exception-bearing approval to a clean one and the exceptions stop being
    visible anywhere.
    """
    assert (
        parse_report_verdict(_EXCEPTIONS_REPORT)
        is ReportVerdict.APPROVED_WITH_EXCEPTIONS
    )
    table = seeded([run_row(slug="s-1", use_case=_UC)])
    s3 = FakeS3({f"s-1/{CANONICAL_APPROVAL_REPORT_PATH}": _EXCEPTIONS_REPORT})
    state = make_service(table=table, s3=s3).service_approval_state(_UC)

    assert state.runs[0].report_verdict is ReportVerdict.APPROVED_WITH_EXCEPTIONS
    assert state.verdict is ServiceApprovalVerdict.GRANTED
    assert state.approved_with_exceptions_total == 1


def test_a_run_that_never_completed_is_a_measured_non_grant_and_costs_no_report_read():
    table = seeded([run_row(slug="s-1", use_case=_UC, status=RunStatus.FAILED)])
    s3 = FakeS3({f"s-1/{CANONICAL_APPROVAL_REPORT_PATH}": _APPROVED_REPORT})
    state = make_service(table=table, s3=s3).service_approval_state(_UC)

    assert state.runs[0].report_source == REPORT_SOURCE_NOT_APPLICABLE
    assert s3.get_calls == [], "a failed run has no verdict to read"
    assert state.verdict is ServiceApprovalVerdict.NOT_GRANTED


def test_a_completed_run_with_no_report_object_is_a_measured_non_grant():
    """`NoSuchKey` is a fact about the estate. Any other error is a fact about our read."""
    table = seeded([run_row(slug="s-1", use_case=_UC)])
    state = make_service(table=table, s3=FakeS3()).service_approval_state(_UC)

    assert state.runs[0].report_source == REPORT_SOURCE_NO_REPORT
    assert state.verdict is ServiceApprovalVerdict.NOT_GRANTED
    assert REPORT_SOURCE_NO_REPORT in REPORT_MEASURED_SOURCES
    assert REPORT_SOURCE_UNREADABLE not in REPORT_MEASURED_SOURCES


def test_the_canonical_report_path_is_used_when_the_stored_row_carried_none():
    """`_refresh_phase_counts` discovers the path on a GET and never re-saves it.

    So a real completed AgentCore run can sit in DynamoDB with a null path while the object
    exists. Trusting the stored field alone reports that run as having produced nothing.
    """
    table = seeded([run_row(slug="s-1", use_case=_UC, report_path=None)])
    s3 = FakeS3({f"s-1/{CANONICAL_APPROVAL_REPORT_PATH}": _APPROVED_REPORT})
    state = make_service(table=table, s3=s3).service_approval_state(_UC)

    assert s3.get_calls == [f"s-1/{CANONICAL_APPROVAL_REPORT_PATH}"]
    assert state.verdict is ServiceApprovalVerdict.GRANTED


# ===========================================================================
# 5. Supersession: the CURRENT run per service decides
# ===========================================================================


def test_a_newer_remediation_run_supersedes_an_older_grant_for_the_same_service():
    old = datetime(2026, 1, 1, tzinfo=timezone.utc)
    new = old + timedelta(days=300)
    table = seeded(
        [
            run_row(slug="s-old", use_case=_UC, created_at=old),
            run_row(slug="s-new", use_case=_UC, created_at=new),
        ]
    )
    s3 = FakeS3(
        {
            f"s-old/{CANONICAL_APPROVAL_REPORT_PATH}": _APPROVED_REPORT,
            f"s-new/{CANONICAL_APPROVAL_REPORT_PATH}": _REMEDIATION_REPORT,
        }
    )
    state = make_service(table=table, s3=s3).service_approval_state(_UC)

    assert [r.slug for r in state.runs] == ["s-new"]
    assert state.superseded_count == 1
    assert state.attributed_total == 2
    assert state.verdict is ServiceApprovalVerdict.NOT_GRANTED


def test_two_different_services_both_count_and_either_can_grant():
    table = seeded(
        [
            run_row(slug="s-bedrock", service="Amazon Bedrock", use_case=_UC),
            run_row(slug="s-kendra", service="Amazon Kendra", use_case=_UC),
        ]
    )
    s3 = FakeS3(
        {
            f"s-bedrock/{CANONICAL_APPROVAL_REPORT_PATH}": _REMEDIATION_REPORT,
            f"s-kendra/{CANONICAL_APPROVAL_REPORT_PATH}": _APPROVED_REPORT,
        }
    )
    state = make_service(table=table, s3=s3).service_approval_state(_UC)

    assert state.superseded_count == 0
    assert len(state.runs) == 2
    assert state.verdict is ServiceApprovalVerdict.GRANTED
    assert state.granted_total == 1
    assert state.not_granted_total == 1


# ===========================================================================
# 6. Unattributed runs: a floor, never a fabricated join
# ===========================================================================


def test_an_unattributed_run_is_never_handed_to_the_use_case_being_asked_about():
    table = seeded(
        [
            run_row(slug="s-anon", use_case=None),
            run_row(slug="s-other", use_case=_UC_OTHER),
        ]
    )
    s3 = FakeS3(
        {
            f"s-anon/{CANONICAL_APPROVAL_REPORT_PATH}": _APPROVED_REPORT,
            f"s-other/{CANONICAL_APPROVAL_REPORT_PATH}": _APPROVED_REPORT,
        }
    )
    state = make_service(table=table, s3=s3).service_approval_state(_UC)

    assert state.runs == []
    assert state.attributed_total == 0
    assert state.verdict is ServiceApprovalVerdict.NOT_GRANTED
    assert state.unattributed_total == 1
    assert state.store_total == 2


def test_a_zero_publishes_the_unattributed_remainder_as_a_floor():
    table = seeded([run_row(slug="s-anon", use_case=None)])
    state = make_service(table=table, s3=FakeS3()).service_approval_state(_UC)

    assert state.verdict is ServiceApprovalVerdict.NOT_GRANTED
    assert "FLOOR" in (state.note or "")
    assert "1 of 1" in (state.note or "")


def test_a_measured_empty_attribution_says_so_rather_than_implying_a_refusal():
    table = seeded([run_row(slug="s-other", use_case=_UC_OTHER)])
    state = make_service(table=table, s3=FakeS3()).service_approval_state(_UC)

    assert state.verdict is ServiceApprovalVerdict.NOT_GRANTED
    assert "measured absence of attribution" in (state.note or "")
    assert "A MEASURED" in state.claim


def test_does_not_claim_names_the_coverage_limit_on_every_verdict():
    """The many-to-many limit must travel with the verdict, not live in a docstring."""
    table = seeded([run_row(slug="s-1", use_case=_UC)])
    s3 = FakeS3({f"s-1/{CANONICAL_APPROVAL_REPORT_PATH}": _APPROVED_REPORT})
    for uc in (_UC, _UC_OTHER, "garbage"):
        state = make_service(table=table, s3=s3).service_approval_state(uc)
        assert state.does_not_claim.strip(), f"empty does_not_claim for {uc}"
    granted = make_service(table=table, s3=s3).service_approval_state(_UC)
    assert "every AWS service this use case depends on" in granted.does_not_claim


# ===========================================================================
# The in-memory store, and the fakes themselves
# ===========================================================================


def test_the_in_memory_store_is_measured_but_not_live(tmp_path: Path):
    """No table configured means this process's dict IS the store, so it is measurable.

    `live=False` because nothing here is durable - the same split the artefact store draws
    between `memory` and `unavailable`, and the reason a boolean cannot carry it.
    """
    report_dir = tmp_path / "s-mem" / "07-summarize"
    report_dir.mkdir(parents=True)
    (report_dir / "APPROVAL-REPORT.md").write_text(_APPROVED_REPORT, encoding="utf-8")

    svc = make_service(table=None, table_name="", bucket_name="", local_root=str(tmp_path))
    svc._local_runs["s-mem"] = run_row(slug="s-mem", use_case=_UC)
    state = svc.service_approval_state(_UC)

    assert state.source == sas.SCOPE_SOURCE_MEMORY
    assert state.live is False
    assert state.runs[0].report_source == REPORT_SOURCE_LOCAL
    assert state.verdict is ServiceApprovalVerdict.GRANTED
    assert "not survive a restart" in (state.note or "")


def test_the_fakes_are_actually_consulted():
    """The guard against the patch-a-guessed-name no-op. 251 live rows once came of it.

    A patch that targets a non-existent attribute reads as a precaution and tests nothing,
    so this asserts the fakes RECORDED the calls rather than asserting they were installed.
    """
    table = seeded([run_row(slug="s-1", use_case=_UC)])
    s3 = FakeS3({f"s-1/{CANONICAL_APPROVAL_REPORT_PATH}": _APPROVED_REPORT})
    svc = make_service(table=table, s3=s3)
    assert svc._has_ddb is True and svc._has_s3 is True

    svc.service_approval_state(_UC)
    assert table.query_calls == 1, "the fake table was never queried"
    assert s3.get_calls, "the fake S3 was never read"


def test_the_scope_read_is_not_cached_when_it_is_unusable():
    """One transient failure must not pin every use case to unknown for a TTL window."""
    table = FakeRunTable()
    table.query_error = ClientError({"Error": {"Code": "Throttling"}}, "Query")
    svc = make_service(table=table, s3=FakeS3())
    assert svc.service_approval_state(_UC).verdict is ServiceApprovalVerdict.UNKNOWN

    table.query_error = None
    table.items = [svc._to_item(run_row(slug="s-1", use_case=_UC))]
    svc._s3.objects[f"s-1/{CANONICAL_APPROVAL_REPORT_PATH}"] = _APPROVED_REPORT
    assert svc.service_approval_state(_UC).verdict is ServiceApprovalVerdict.GRANTED


def test_granting_verdicts_is_exactly_the_two_approving_values():
    """A cardinality pin: the set is small, hand-made, and decides every MET verdict."""
    assert GRANTING_REPORT_VERDICTS == {
        ReportVerdict.APPROVED,
        ReportVerdict.APPROVED_WITH_EXCEPTIONS,
    }
    assert ReportVerdict.REQUIRES_REMEDIATION not in GRANTING_REPORT_VERDICTS
    assert len(ReportVerdict) == 3
