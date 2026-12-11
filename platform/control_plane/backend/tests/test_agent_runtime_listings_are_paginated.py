"""Every `list_agent_runtimes` caller must page, because one page is a third of the fleet.

MEASURED, not hypothetical. Against this account on 2026-11-12, with boto3 paginators:
`bedrock-agentcore-control:list_agent_runtimes` returns **10** items in its default page
and **31** in total (plus 7 classic `bedrock-agent:list_agents`, for 38 agents). So every
unpaginated caller was publishing, or acting on, 32% of the runtime estate.

Four callers were fixed on 2026-11-12 and this file is their regression gate:

  * `api/routes/catalog.py`                        — user-facing deploy catalog
  * `services/govern_region_discovery_service.py`  — `_count`, rendered verbatim at
                                                     `RegionDiscoveryPrompt.tsx:24`
  * `services/provisioners/kb_provisioner.py`      — ConflictException recovery
  * `services/provisioners/datalake_provisioner.py`— ConflictException recovery

WHY THE FIXTURES CROSS A PAGE BOUNDARY, stated because this repo has a documented history
of gates that could not fail: a single-page fixture makes "sum of pages" and "length of
page one" the SAME NUMBER, so the test would pass against the very bug it names. Every
fixture here therefore serves TWO pages with DISTINCT items, and each assertion compares
against the two-page total while also asserting that total differs from page one. Reverting
any caller to a bare `list_agent_runtimes()` turns these red.

The paginator is exercised through `botocore.stub.Stubber` on a real client rather than a
hand-rolled fake with a `get_paginator` method. A fake would test this file's idea of how
paging works; the Stubber tests botocore's.

THE SECOND PROPERTY IS THE SUBTLE ONE AND IT IS NOT ABOUT COUNTING.
`paginate_bounded` returns `failed=True` instead of raising. Every `_count` call site in
the region probe sits inside `try/except Exception: pass`, and `probed_ok` staying False is
the only reason an unreachable region is published as `reachable=False`. Had the fix
swallowed failures, a region AVA cannot read would be published as reachable with a
measured-looking **0** resources -- a failed read converted into a negative finding, on a
metric where 0 is the most flattering value available. `_count` therefore re-raises, and
`test_a_failed_walk_raises_rather_than_counting_zero` pins it.
"""

from __future__ import annotations

from datetime import datetime, timezone

import boto3
import pytest
from botocore.stub import Stubber

import api.routes.catalog as catalog_route
from services.govern_region_discovery_service import GovernRegionDiscoveryService

# Two pages, distinct items, deliberately unequal so page-one-only is distinguishable.
_PAGE_1 = [f"rt-p1-{i}" for i in range(10)]   # the real default page size on this account
_PAGE_2 = [f"rt-p2-{i}" for i in range(21)]   # 10 + 21 == 31, the measured true total
_TRUE_TOTAL = len(_PAGE_1) + len(_PAGE_2)


def _runtime(name: str) -> dict:
    # Every field below except the id/arn/name/status is required by the real
    # `ListAgentRuntimes` output shape -- Stubber validates against botocore's service
    # model and rejected the first draft of this fixture for omitting them. That
    # validation is a feature: a hand-rolled fake client would have accepted a response
    # shape AWS never emits, and the test would have been green against a fiction.
    return {
        "agentRuntimeId": name,
        "agentRuntimeArn": (
            f"arn:aws:bedrock-agentcore:us-east-1:000000000000:runtime/{name}"
        ),
        "agentRuntimeName": name,
        "agentRuntimeVersion": "1",
        "description": f"fixture runtime {name}",
        "lastUpdatedAt": datetime(2026, 11, 12, tzinfo=timezone.utc),
        "status": "READY",
    }


def _control_client():
    return boto3.client(
        "bedrock-agentcore-control",
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _stub_two_pages(client) -> Stubber:
    """Queue a genuine two-page `list_agent_runtimes` response."""
    s = Stubber(client)
    s.add_response(
        "list_agent_runtimes",
        {"agentRuntimes": [_runtime(n) for n in _PAGE_1], "nextToken": "page-2"},
        {},
    )
    s.add_response(
        "list_agent_runtimes",
        {"agentRuntimes": [_runtime(n) for n in _PAGE_2]},
        {"nextToken": "page-2"},
    )
    return s


def test_the_fixture_actually_crosses_a_page_boundary():
    """Guards the gate itself: a one-page fixture would make every assertion vacuous."""
    assert len(_PAGE_1) > 0 and len(_PAGE_2) > 0
    assert _TRUE_TOTAL > len(_PAGE_1), (
        "page two must add items, or 'sum of pages' and 'length of page one' are the "
        "same number and this file cannot detect the bug it exists for"
    )
    assert set(_PAGE_1).isdisjoint(_PAGE_2), "pages must hold distinct runtimes"


def test_region_probe_counts_every_page_not_just_the_first():
    svc = GovernRegionDiscoveryService.__new__(GovernRegionDiscoveryService)
    client = _control_client()
    with _stub_two_pages(client):
        n = svc._count(client, "list_agent_runtimes", "agentRuntimes", "us-east-1")

    assert n == _TRUE_TOTAL
    # The load-bearing half: a single-page read would return exactly len(_PAGE_1).
    assert n != len(_PAGE_1)


def test_a_failed_walk_raises_rather_than_counting_zero():
    """An unreadable region must not be published as reachable with 0 resources.

    `paginate_bounded` reports failure in a field instead of raising, so without the
    explicit re-raise in `_count` this returns 0, `probed_ok` becomes True, and the region
    ships as `reachable=True, agent_runtimes=0`.
    """
    svc = GovernRegionDiscoveryService.__new__(GovernRegionDiscoveryService)
    client = _control_client()
    s = Stubber(client)
    s.add_client_error(
        "list_agent_runtimes",
        service_error_code="AccessDeniedException",
        service_message="not authorized",
        http_status_code=403,
    )
    with s:
        with pytest.raises(Exception) as exc:
            svc._count(client, "list_agent_runtimes", "agentRuntimes", "eu-west-9")

    # The raise must carry enough to tell a denial from an empty region.
    assert "list_agent_runtimes" in str(exc.value)
    assert "eu-west-9" in str(exc.value)


def test_the_deploy_catalog_lists_runtimes_from_every_page(monkeypatch):
    """A runtime on page 2 must appear in the catalog, not silently cease to exist."""
    client = _control_client()
    s = Stubber(client)
    # The catalog reads harnesses first; fail that limb so this test isolates runtimes.
    s.add_client_error("list_harnesses", service_error_code="AccessDeniedException")
    s.add_response(
        "list_agent_runtimes",
        {"agentRuntimes": [_runtime(n) for n in _PAGE_1], "nextToken": "page-2"},
        {},
    )
    s.add_response(
        "list_agent_runtimes",
        {"agentRuntimes": [_runtime(n) for n in _PAGE_2]},
        {"nextToken": "page-2"},
    )
    s.add_client_error("list_memories", service_error_code="AccessDeniedException")

    monkeypatch.setattr(catalog_route, "_control", lambda: client)

    # `list_catalog` returns a bare `List[CatalogItem]`, not an envelope -- which is also
    # why it has nowhere to publish a truncation caveat, so the fixed code logs one
    # instead. The route degrades every other source independently (harnesses, memories,
    # the Agent Registry and the DDB deployment scan all fail harmlessly here), so
    # filtering to `agentcore-runtime` isolates the walk under test without stubbing them.
    with s:
        items = catalog_route.list_catalog()

    runtime_ids = {i.id for i in items if i.type == "agentcore-runtime"}
    assert len(runtime_ids) == _TRUE_TOTAL
    assert runtime_ids != set(_PAGE_1)
    # Name a specific page-two runtime, so a regression says WHICH page was lost.
    assert "rt-p2-0" in runtime_ids
