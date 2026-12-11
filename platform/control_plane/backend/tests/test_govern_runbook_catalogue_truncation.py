"""The remediation-document catalogue must say when it stopped, in a FIELD not in prose.

`_fetch_ssm_runbooks` hand-bounded its ListDocuments walk with `if len(docs) >= max_docs:
break` and disclosed the cap only by assigning a `note` reading "Showing first 250
Command/Automation documents". Two frontend surfaces in this module were reduced to
pattern-matching that sentence to decide whether a count was a floor, and
`catalogueTruncation` in `operations/RemediationPlaybooks.tsx` said in its own comment that
this was the argument for fixing the endpoint. `AwsConfigRulesResponse` and `AwsScpResponse`
are the two precedents; this is the same fix for a DIFFERENT endpoint, with its own fields.

What is pinned here, and why each one needs a test rather than a comment:

  * Truncation comes from the paginator's own `resume_token`, NOT from comparing
    `len(docs)` against the cap. An account holding EXACTLY `max_docs` documents is not
    truncated, and a length test cannot tell those two cases apart. This is the assertion
    the whole change exists for: with the old code, `total == 250` was reported as a floor
    whether or not anything remained.

  * A complete walk acquires NO caveat. `truncated` False and `note` None. Returning a
    reflexive caveat on an exact count is its own small dishonesty, and an unfalsifiable
    one, since a reader cannot distinguish a real caveat from a defensive one.

  * Notes are MERGED, not assigned. The old single `if` meant the cap message was the only
    thing `note` could ever carry, so a deadline stop had nowhere to report. Two disclosures
    must be able to coexist, which also matters because `get_ssm_runbooks` appends a cache
    stamp to the same field.

  * A failed read is not a measured empty catalogue. `live=False` keeps it out of the cache
    (`should_cache=lambda r: r.live`) and keeps `total: 0` from reading as "this account
    holds no remediation documents".

Stubber validates fixtures against the real response shape, so a fixture missing a required
member fails the TEST rather than hiding a code bug. Account ids are always 123456789012.
"""

import boto3
import pytest
from botocore.stub import ANY, Stubber

from services.govern_operations_service import GovernOperationsService

ACCOUNT = "123456789012"


def _client():
    return boto3.client(
        "ssm",
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(ssm):
    svc = GovernOperationsService(table_name="test-table", region="us-east-1")
    svc._ssm = lambda: ssm
    return svc


def _doc(i, doc_type="Command", owner=ACCOUNT):
    return {
        "Name": f"AVA-Runbook-{i}",
        "Owner": owner,
        "PlatformTypes": ["Linux"],
        "DocumentVersion": "1",
        "DocumentType": doc_type,
        "DocumentFormat": "YAML",
    }


def _page(docs, next_token=None):
    out = {"DocumentIdentifiers": docs}
    if next_token:
        out["NextToken"] = next_token
    return out


def _expect(stub, docs, next_token=None):
    """One list_documents call.

    Filters are ANY: the owner/type filter set is not what this module is testing, and
    pinning it here would make an unrelated filter change fail a truncation test.

    `MaxResults` is deliberately NOT expected. `PaginationConfig={"MaxItems": n}` is a
    CLIENT-SIDE bound — botocore requests whole pages and stops itself — so no limit
    parameter reaches the wire unless `PageSize` is also set. That is precisely what makes
    `resume_token` meaningful: the token it declined to follow is one the service really
    handed back, so a walk that merely ran out of pages holds nothing.
    """
    stub.add_response(
        "list_documents",
        _page(docs, next_token),
        {"Filters": ANY},
    )


# ─────────────────────────── A complete walk is exact ───────────────────────────


def test_a_complete_walk_is_not_marked_truncated():
    ssm = Stubber(c := _client())
    # Self owns two, Amazon owns one. Both walks run out of pages on their own.
    _expect(ssm, [_doc(1), _doc(2, "Automation")])
    _expect(ssm, [_doc(3, owner="Amazon")])

    with ssm:
        result = _service(c)._fetch_ssm_runbooks(max_docs=250)

    assert result.live is True
    assert result.truncated is False
    assert result.total == 3
    assert result.scanned == 3
    assert result.command_count == 2
    assert result.automation_count == 1
    # No caveat on an exact count.
    assert result.note is None


def test_exactly_max_docs_is_not_truncation():
    """The reason `resume_token` is used instead of `len(docs) >= max_docs`.

    The service returned everything it had and happened to fill the cap exactly. The old
    code reported this as a floor and printed `>=4`; it is a total.
    """
    ssm = Stubber(c := _client())
    _expect(ssm, [_doc(1), _doc(2)])
    _expect(ssm, [_doc(3, owner="Amazon"), _doc(4, owner="Amazon")])

    with ssm:
        result = _service(c)._fetch_ssm_runbooks(max_docs=4)

    assert result.total == 4
    assert result.truncated is False
    assert result.note is None
    assert "floor" not in (result.note or "")


def test_a_measured_empty_catalogue_stays_live_and_exact():
    ssm = Stubber(c := _client())
    _expect(ssm, [])
    _expect(ssm, [])

    with ssm:
        result = _service(c)._fetch_ssm_runbooks(max_docs=250)

    # A region with no Command/Automation document is a fact about the region.
    assert result.live is True
    assert result.total == 0
    assert result.truncated is False
    assert result.source.startswith("ssm:")


# ─────────────────────────── Hitting the bound is disclosed ───────────────────────────


def test_hitting_the_cap_publishes_a_floor_and_says_so():
    """A NextToken the paginator declines to follow means more documents exist."""
    ssm = Stubber(c := _client())
    # MaxItems=2 for the Self walk: botocore stops itself and retains a resume token.
    _expect(ssm, [_doc(1), _doc(2)], next_token="more-self-docs")

    with ssm:
        result = _service(c)._fetch_ssm_runbooks(max_docs=2)

    assert result.live is True          # the two that were read are real
    assert result.truncated is True
    assert result.total == 2            # a FLOOR, and the note has to say so
    assert result.scanned == 2
    assert "floor" in result.note


def test_a_cap_filled_by_the_first_owner_discloses_the_owner_nobody_read():
    """An owner never reached is a truncation, not an absence.

    With the cap filled by `Self`, the `Amazon` walk is never issued. Reporting
    `automation_count: 0` without saying so would be a claim about Amazon-owned documents
    that no call was made to support.
    """
    ssm = Stubber(c := _client())
    _expect(ssm, [_doc(1), _doc(2)])   # exactly fills max_docs=2, no NextToken

    with ssm:
        result = _service(c)._fetch_ssm_runbooks(max_docs=2)

    assert result.truncated is True
    assert "Amazon" in result.note
    # The gap is named as a gap in the READ.
    assert "not a fact about the account" in result.note


def test_truncated_counts_are_all_floors_together():
    ssm = Stubber(c := _client())
    _expect(ssm, [_doc(1), _doc(2, "Automation")], next_token="more")

    with ssm:
        result = _service(c)._fetch_ssm_runbooks(max_docs=2)

    assert result.truncated is True
    # total / command_count / automation_count are one claim, bounded in one direction.
    assert result.total == 2
    assert result.command_count == 1
    assert result.automation_count == 1
    assert result.command_count + result.automation_count == result.total


# ─────────────────────────── A failed read is not a zero ───────────────────────────


def test_a_denied_read_is_not_a_measured_empty_catalogue():
    ssm = Stubber(c := _client())
    ssm.add_client_error("list_documents", service_error_code="AccessDeniedException")

    with ssm:
        result = _service(c)._fetch_ssm_runbooks(max_docs=250)

    assert result.live is False
    assert result.total == 0
    # Not True: nothing was BOUNDED, nothing was read at all. Claiming a floor here would
    # imply a partial walk that never happened.
    assert result.truncated is False
    assert result.scanned == 0
    assert "unreachable" in result.note


def test_the_response_fields_exist_even_on_the_failure_path():
    """The frontend tests `truncated === true` / `=== false` and degrades on `undefined`,
    so the fields must be present on EVERY arm or the failure path silently re-enables the
    prose fallback."""
    ssm = Stubber(c := _client())
    ssm.add_client_error("list_documents", service_error_code="AccessDeniedException")

    with ssm:
        result = _service(c)._fetch_ssm_runbooks(max_docs=250)

    dumped = result.model_dump()
    assert "truncated" in dumped
    assert "scanned" in dumped
    assert isinstance(dumped["truncated"], bool)


# ─────────────────────────── The cache stamp must not confuse it ──────────────────────


def test_the_cache_stamp_does_not_disturb_the_truncation_fields():
    """`_add_cache_stamp` appends to `note` via `model_copy`, which is the whole reason
    "a note exists" was never a usable truncation signal. The explicit fields have to
    survive that copy."""
    ssm = Stubber(c := _client())
    _expect(ssm, [_doc(1), _doc(2)], next_token="more")

    with ssm:
        svc = _service(c)
        result = svc._fetch_ssm_runbooks(max_docs=2)

    # 60s of simulated cache age.
    import time as _time

    stamped = svc._add_cache_stamp(result, _time.time() - 60)
    assert stamped.truncated is True
    assert stamped.scanned == 2
    assert "Cached" in stamped.note
    assert "floor" in stamped.note   # the original disclosure is MERGED, not replaced


@pytest.mark.parametrize("max_docs", [2, 5, 250])
def test_no_cap_value_can_make_a_complete_walk_look_bounded(max_docs):
    ssm = Stubber(c := _client())
    # One document in total, leaving budget for the second owner's walk at every cap here.
    _expect(ssm, [_doc(1)])
    _expect(ssm, [])

    with ssm:
        result = _service(c)._fetch_ssm_runbooks(max_docs=max_docs)

    assert result.total == 1
    assert result.truncated is False


def test_a_cap_consumed_exactly_by_the_first_owner_is_still_a_truncation():
    """The boundary the parametrisation above deliberately excludes.

    `max_docs=1` filled by one `Self` document leaves nothing for the `Amazon` walk, which
    is therefore never issued. There is no `resume_token` to consult — the token for the
    Self walk is None, because that walk really did run out of pages — and yet the catalogue
    is incomplete, because a whole owner went unread. This is the case that needs the
    explicit `owners_skipped` bookkeeping rather than the paginator's token, and asserting
    it here stops a future simplification from collapsing the two signals into one.
    """
    ssm = Stubber(c := _client())
    _expect(ssm, [_doc(1)])

    with ssm:
        result = _service(c)._fetch_ssm_runbooks(max_docs=1)

    assert result.total == 1
    assert result.truncated is True
    assert "Amazon" in result.note
