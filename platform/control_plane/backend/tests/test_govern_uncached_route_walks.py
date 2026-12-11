"""The three route handlers that had NO cache, and re-walked their APIs every request.

`/policies/engines`, `/memory/list` and `/knowledge/glue/databases` +
`/knowledge/athena/workgroups` each read AWS on every single request with no cache entry
at all, and each published a partial read as a complete one. The governed account these
were measured against holds zero policy engines, zero memory instances and zero Glue
databases, so the live reads cannot exercise the partial and failure paths - that is what
this file is for.

The sibling `test_govern_serial_walk_throttle.py` carries the shared pattern, the
documented rate limits and the retry-mode measurements. This file pins only the per-handler
behaviour.

Three defects recur across all three handlers:

  * **A fragment published as a count.** `policies.py` wrapped its per-engine
    `list_policies` walk in `except Exception: pass`, keeping the pages read before the
    failure. `memory.py` appended the un-hydrated summary of a row whose `GetMemory` was
    refused into the same array as the hydrated ones. `knowledge.py` showed a Glue
    database with an empty table list when `GetTables` was denied.
  * **A fabrication on the failure path.** `policies.py` returned a hand-built
    `{"status": "ACTIVE", "name": "FsiAgentKitPolicyEngine", "gateway_id": ...}` engine -
    a claim that Cedar authorization is in place, invented precisely when AWS could not be
    asked.
  * **A raw botocore message in the response body.** `memory.py` returned
    `{"memories": [], "warning": str(e)}`, and a denied `ClientError` message quotes the
    calling principal's own `assumed-role/<role>/<session>` ARN and the resource ARN.
"""

from __future__ import annotations

import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

# Never a real AWS account id in a test.
FAKE_ACCOUNT = "123456789012"

DENIED_MESSAGE = (
    f"User: arn:aws:sts::{FAKE_ACCOUNT}:assumed-role/ava-govern-reader/sess-1 is not "
    f"authorized to perform this action on account {FAKE_ACCOUNT}"
)


def _denied(op: str, code: str = "AccessDeniedException") -> ClientError:
    return ClientError(
        {
            "Error": {"Code": code, "Message": DENIED_MESSAGE},
            "ResponseMetadata": {"HTTPStatusCode": 400},
        },
        op,
    )


class _PageIter:
    """A botocore PageIterator double.

    `core.aws_paging.paginate_bounded` reads `page_iterator.resume_token` AFTER the loop -
    deliberately, because that token is botocore's own statement that it stopped early on
    MaxItems rather than because the service ran out of pages, and a manual `break` leaves
    it None regardless. A bare list or generator has no such attribute, so a double that
    is only iterable silently fails the walk with an AttributeError instead of exercising
    the code under test.

    `resume_token` defaults to None, i.e. "this was every page", which is what the
    not-truncated cases need.
    """

    def __init__(self, pages, resume_token=None, raise_after=None):
        self._pages = list(pages)
        self.resume_token = resume_token
        self._raise_after = raise_after

    def __iter__(self):
        for i, page in enumerate(self._pages):
            yield page
            if self._raise_after is not None and i + 1 >= self._raise_after:
                raise self._raise_after_exc
        if self._raise_after is not None:
            raise self._raise_after_exc


def _pages(pages, resume_token=None):
    """A `paginate(...)` return value that behaves like a real PageIterator."""
    return _PageIter(pages, resume_token=resume_token)


def _pages_then_raise(pages, exc):
    """Yield `pages`, then raise `exc` - a walk that dies partway through."""
    it = _PageIter(pages, resume_token=None, raise_after=len(pages))
    it._raise_after_exc = exc
    return it


# ────────────────────────────── /memory/list ──────────────────────────────────────────


def test_memory_list_excludes_rows_whose_enrichment_was_refused(monkeypatch):
    """A refused GetMemory EXCLUDES the row; it is never merged un-hydrated.

    The old handler appended the bare summary - no name, no strategies - into the same
    array as fully hydrated rows, so a partial row was indistinguishable from a complete
    one. That is the reference defect's exact shape: the row appears in the output AND in
    the failure log at the same time.
    """
    from api.routes import memory as mem

    client = MagicMock()
    client.can_paginate.return_value = True
    paginator = MagicMock()
    paginator.paginate.return_value = _pages(
        [{"memories": [{"memoryId": "m-ok"}, {"memoryId": "m-denied"}]}]
    )
    client.get_paginator.return_value = paginator

    def _get_memory(memoryId):
        if memoryId == "m-denied":
            raise _denied("GetMemory")
        return {"memory": {"memoryId": "m-ok", "name": "ok"}}

    client.get_memory.side_effect = _get_memory
    monkeypatch.setattr(mem, "_control", lambda: client)

    result = mem._load_memories()

    assert result["attempted"] == 2
    assert result["measured"] == 1
    assert result["unmeasured"] == 1
    assert result["measured"] + result["unmeasured"] == result["attempted"]
    # Only the hydrated row survives.
    assert len(result["memories"]) == 1
    # `live` is a FLOOR.
    assert result["live"] is False
    assert "AccessDeniedException" in result["note"]
    assert "EXCLUDED" in result["note"]
    # The AWS message tail must not reach the response.
    assert FAKE_ACCOUNT not in result["note"]
    assert "assumed-role" not in result["note"]


def test_memory_list_absent_resource_is_a_measured_zero(monkeypatch):
    """ResourceNotFoundException means AgentCore has no memory here - MEASURED, cacheable.

    Without this distinction the surface would be permanently uncacheable and permanently
    badged degraded in a region that simply has no memory resource, which is what made the
    reference fix need the same carve-out.
    """
    from api.routes import memory as mem

    client = MagicMock()
    client.can_paginate.return_value = True
    paginator = MagicMock()
    paginator.paginate.side_effect = ClientError(
        {"Error": {"Code": "ResourceNotFoundException", "Message": "no memory here"}},
        "ListMemories",
    )
    client.get_paginator.return_value = paginator
    monkeypatch.setattr(mem, "_control", lambda: client)

    result = mem._load_memories()

    assert result["memories"] == []
    assert result["live"] is True, "a definitive 'no such resource' is measured-absent"
    assert "measured zero, not a failed read" in result["note"]


def test_memory_list_failure_never_publishes_the_raw_aws_message(monkeypatch):
    """`{"warning": str(e)}` leaked the caller's own role ARN and account id."""
    from api.routes import memory as mem

    client = MagicMock()
    client.can_paginate.return_value = True
    paginator = MagicMock()
    paginator.paginate.side_effect = _denied("ListMemories")
    client.get_paginator.return_value = paginator
    monkeypatch.setattr(mem, "_control", lambda: client)

    result = mem._load_memories()

    assert result["live"] is False
    blob = str(result)
    assert FAKE_ACCOUNT not in blob
    assert "assumed-role" not in blob
    assert "ava-govern-reader" not in blob
    # The actionable part - the error CODE - is still there.
    assert "AccessDeniedException" in result["note"]
    # And the old key is gone entirely.
    assert "warning" not in result


# ──────────────────────────── /policies/engines ───────────────────────────────────────


def test_policy_engines_never_fabricate_an_engine_on_failure(monkeypatch):
    """A failed ListPolicyEngines returns an EMPTY array, not a synthetic ACTIVE engine.

    The deleted fallback invented an engine with `status: ACTIVE` attached to a named
    gateway - a claim that Cedar authorization is in place, fabricated precisely when AWS
    could not be asked, and with no `live` flag anywhere for the frontend to notice.
    """
    from api.routes import policies as pol

    client = MagicMock()
    client.can_paginate.return_value = True
    paginator = MagicMock()
    paginator.paginate.side_effect = _denied("ListPolicyEngines")
    client.get_paginator.return_value = paginator
    monkeypatch.setattr(pol.aws_clients, "client", lambda *a, **kw: client)

    result = pol._load_policy_engines()

    assert result["engines"] == []
    assert result["live"] is False
    assert result["source"] == "unavailable-fallback"
    # Nothing resembling the fabricated row, by name or by claim.
    assert "FsiAgentKitPolicyEngine" not in str(result)
    assert "ACTIVE" not in str(result["engines"])
    assert FAKE_ACCOUNT not in str(result)


def test_policy_engine_count_discards_a_partial_walk(monkeypatch):
    """A failed policy walk marks the count UNMEASURED and keeps NONE of its pages.

    `except Exception: pass` used to keep the pages already read, so a walk that died on
    page 3 of 5 reported the first two pages as the policy count - an understated
    enforcement posture under no caveat at all.
    """
    from api.routes import policies as pol

    client = MagicMock()
    client.can_paginate.return_value = True

    def _get_paginator(op):
        p = MagicMock()
        if op == "list_policy_engines":
            p.paginate.return_value = _pages(
                [{"policyEngines": [
                    {"policyEngineId": "pe-1", "name": "e1", "status": "ACTIVE"}
                ]}]
            )
        elif op == "list_gateways":
            p.paginate.return_value = _pages([{"items": []}])
        else:
            # Two full pages, then a throttle. Both pages must be discarded.
            p.paginate.side_effect = lambda **kw: _pages_then_raise(
                [{"policies": [{"status": "ACTIVE"}] * 100},
                 {"policies": [{"status": "ACTIVE"}] * 100}],
                ClientError(
                    {"Error": {"Code": "ThrottledException", "Message": "slow down"}},
                    "ListPolicies",
                ),
            )
        return p

    client.get_paginator.side_effect = _get_paginator
    monkeypatch.setattr(pol.aws_clients, "client", lambda *a, **kw: client)

    result = pol._load_policy_engines()

    assert result["attempted"] == 1
    assert result["measured"] == 0
    assert result["unmeasured"] == 1
    row = result["engines"][0]
    # The 200 policies already read are GONE, and the count is NULL rather than 0.
    #
    # `is None` rather than `== 0`: this assertion used to accept the 0, and the 0 is what
    # let `PolicyEngineList.tsx` render "0 policies" for a throttled walk. A flag alone did
    # not protect it, because the value itself was indistinguishable from a measured zero.
    # `== 0` would also pass for `None` under a truthiness test, so this is `is None`.
    assert row["policy_count"] is None
    assert row["policy_count_measured"] is False
    assert "UNMEASURED" in row["note"]
    assert "indistinguishable" in row["note"]
    assert result["live"] is False
    assert "ThrottledException" in result["note"]


def test_an_engine_with_genuinely_no_policies_still_reports_zero(monkeypatch):
    """THE OTHER HALF. A MEASURED zero must survive and must still be `0`, not null.

    This is the assertion that gets forgotten. Making the unmeasured path `None` is only
    half a fix: if a COMPLETED walk that found nothing also came back `None`, the surface
    would say "not measured" about an engine it had successfully read, and an engine
    enforcing no policies at all - a real and serious finding on a Cedar surface - would
    be indistinguishable from a throttled walk. The two paths must disagree:

        completed walk, no policies   -> policy_count == 0,    measured is True
        incomplete walk               -> policy_count is None, measured is False

    `== 0` AND `is not None` are both asserted, because `assert row["policy_count"] == 0`
    alone would pass if the value were `False`, and a truthiness test would pass for both
    `0` and `None` - which is the exact confusion this pair of tests exists to prevent.
    """
    from api.routes import policies as pol

    client = MagicMock()
    client.can_paginate.return_value = True

    def _get_paginator(op):
        p = MagicMock()
        if op == "list_policy_engines":
            p.paginate.return_value = _pages(
                [{"policyEngines": [
                    {"policyEngineId": "pe-1", "name": "e1", "status": "ACTIVE"}
                ]}]
            )
        elif op == "list_gateways":
            p.paginate.return_value = _pages([{"items": []}])
        else:
            # A COMPLETE walk that legitimately returned no policies.
            p.paginate.return_value = _pages([{"policies": []}])
        return p

    client.get_paginator.side_effect = _get_paginator
    monkeypatch.setattr(pol.aws_clients, "client", lambda *a, **kw: client)

    result = pol._load_policy_engines()

    row = result["engines"][0]
    assert row["policy_count"] == 0
    assert row["policy_count"] is not None
    assert row["policy_count_measured"] is True
    # No per-row note: there is nothing to explain about a successful read.
    assert row["note"] is None
    # And the engine counts as MEASURED in the envelope, not as an unmeasured one.
    assert result["measured"] == 1
    assert result["unmeasured"] == 0


def test_a_refused_gateway_walk_is_unknown_attachment_not_unattached(monkeypatch):
    """A denied ListGateways must not render as "this engine has no gateway".

    On an enforcement surface "no gateway" is a FINDING - it means Cedar is attached to
    nothing. The old code swallowed the failure at `logger.debug` and left
    `gateway_id=None`, which is that finding, asserted from a read that never happened.
    """
    from api.routes import policies as pol

    client = MagicMock()
    client.can_paginate.return_value = True

    def _get_paginator(op):
        p = MagicMock()
        if op == "list_policy_engines":
            p.paginate.return_value = _pages(
                [{"policyEngines": [
                    {"policyEngineId": "pe-1", "name": "e1", "status": "ACTIVE"}
                ]}]
            )
        elif op == "list_gateways":
            p.paginate.side_effect = _denied("ListGateways")
        else:
            p.paginate.return_value = _pages([{"policies": [{"status": "ACTIVE"}]}])
        return p

    client.get_paginator.side_effect = _get_paginator
    monkeypatch.setattr(pol.aws_clients, "client", lambda *a, **kw: client)

    result = pol._load_policy_engines()

    row = result["engines"][0]
    assert row["gateway_id"] is None
    # ...but flagged, so the absence is not read as a measurement.
    assert row["attachment_measured"] is False
    assert result["live"] is False
    assert "UNKNOWN, not because they" in result["note"]
    # The policy count was still measured independently of the gateway failure - one
    # payload's liveness must not be borrowed for another.
    assert row["policy_count_measured"] is True
    assert row["policy_count"] == 1


def test_the_gateway_map_is_built_once_not_per_engine(monkeypatch):
    """ListGateways + GetGateway must cost gateways, not engines x gateways.

    `list_gateways()` used to be called INSIDE the per-engine loop with `get_gateway()`
    once per gateway inside that, so three engines and four gateways cost three
    ListGateways walks and twelve GetGateway calls. The map is now built once.
    """
    from api.routes import policies as pol

    calls = {"list_gateways": 0, "get_gateway": 0}
    client = MagicMock()
    client.can_paginate.return_value = True

    def _get_paginator(op):
        p = MagicMock()
        if op == "list_policy_engines":
            p.paginate.return_value = _pages(
                [{"policyEngines": [
                    {"policyEngineId": f"pe-{i}", "name": f"e{i}", "status": "ACTIVE"}
                    for i in range(3)
                ]}]
            )
        elif op == "list_gateways":
            def _gw(**kwargs):
                calls["list_gateways"] += 1
                return _pages([{"items": [{"gatewayId": f"gw-{i}", "name": f"g{i}"}
                                          for i in range(4)]}])
            p.paginate.side_effect = _gw
        else:
            p.paginate.return_value = _pages([{"policies": []}])
        return p

    def _get_gateway(gatewayIdentifier):
        calls["get_gateway"] += 1
        return {"policyEngineConfiguration": {
            "arn": f"arn:aws:bedrock-agentcore:us-east-1:{FAKE_ACCOUNT}:"
                   f"policy-engine/pe-0",
            "mode": "ENFORCE",
        }}

    client.get_paginator.side_effect = _get_paginator
    client.get_gateway.side_effect = _get_gateway
    monkeypatch.setattr(pol.aws_clients, "client", lambda *a, **kw: client)

    result = pol._load_policy_engines()

    # ONE gateway walk for THREE engines, and one GetGateway per GATEWAY.
    assert calls["list_gateways"] == 1, (
        "the gateway list is being re-walked per engine; the map must be built once"
    )
    assert calls["get_gateway"] == 4, (
        f"expected one GetGateway per gateway (4), got {calls['get_gateway']} - the "
        f"fan-out is multiplicative again"
    )

    # And the exact-match join works: only pe-0 is attached, not every engine whose id is
    # a substring of the ARN.
    by_id = {e["engine_id"]: e for e in result["engines"]}
    assert by_id["pe-0"]["gateway_id"] == "gw-0"
    assert by_id["pe-0"]["mode"] == "ENFORCE"
    assert by_id["pe-1"]["gateway_id"] is None
    assert by_id["pe-2"]["gateway_id"] is None
    assert result["live"] is True


# ─────────────────── /knowledge/glue/databases + athena/workgroups ────────────────────


def test_glue_databases_exclude_a_database_whose_table_walk_failed(monkeypatch):
    """A refused GetTables EXCLUDES the database rather than showing it with no tables.

    Showing it with the tables we happened to get - or with none - puts the database in
    the list AND in the failure note at once, and the registration form downstream offers
    the user exactly this list.
    """
    from api.routes import knowledge as kn

    glue = MagicMock()
    glue.can_paginate.return_value = True

    def _get_paginator(op):
        p = MagicMock()
        if op == "get_databases":
            p.paginate.return_value = _pages(
                [{"DatabaseList": [{"Name": "db_ok"}, {"Name": "db_denied"}]}]
            )
        else:
            def _tables(**kwargs):
                if kwargs.get("DatabaseName") == "db_denied":
                    raise _denied("GetTables")
                return _pages([{"TableList": [{"Name": "t1", "TableType": "EXTERNAL"}]}])
            p.paginate.side_effect = _tables
        return p

    glue.get_paginator.side_effect = _get_paginator
    monkeypatch.setattr(kn, "_glue_client", lambda: glue)

    result = kn._load_glue_databases()

    assert result.databases_attempted == 2
    assert result.databases_measured == 1
    assert result.databases_unmeasured == 1
    assert (result.databases_measured + result.databases_unmeasured
            == result.databases_attempted)
    assert [d.name for d in result.databases] == ["db_ok"]
    assert result.live is False
    assert "AccessDeniedException" in result.note
    assert "EXCLUDED" in result.note
    assert FAKE_ACCOUNT not in result.note


def test_glue_database_list_failure_discards_its_partial_rows(monkeypatch):
    """If the database walk itself fails, no database list is offered at all."""
    from api.routes import knowledge as kn

    glue = MagicMock()
    glue.can_paginate.return_value = True
    p = MagicMock()

    p.paginate.side_effect = lambda **kw: _pages_then_raise(
        [{"DatabaseList": [{"Name": "db_a"}]}],
        _denied("GetDatabases", code="ThrottlingException"),
    )
    glue.get_paginator.return_value = p
    monkeypatch.setattr(kn, "_glue_client", lambda: glue)

    result = kn._load_glue_databases()

    assert result.databases == [], "the partial database list must be discarded"
    assert result.live is False
    assert "ThrottlingException" in result.note
    assert FAKE_ACCOUNT not in result.note


def test_glue_measured_zero_survives(monkeypatch):
    """An account with no Glue databases is live=True and cacheable."""
    from api.routes import knowledge as kn

    glue = MagicMock()
    glue.can_paginate.return_value = True
    p = MagicMock()
    p.paginate.return_value = _pages([{"DatabaseList": []}])
    glue.get_paginator.return_value = p
    monkeypatch.setattr(kn, "_glue_client", lambda: glue)

    result = kn._load_glue_databases()

    assert result.databases == []
    assert result.live is True
    assert "measured zero, not a failed read" in result.note


def test_athena_workgroups_page_with_the_manual_pager(monkeypatch):
    """ListWorkGroups is NOT paginable in botocore, so the manual pager must be used.

    Verified on botocore 1.43.118: `athena.can_paginate("list_work_groups")` is False, so
    `paginate_bounded` raises ValueError by design. Getting this wrong would turn the fix
    into a 500 on a surface that previously worked.
    """
    from api.routes import knowledge as kn

    athena = MagicMock()
    # The manual pager must not consult can_paginate, but make it honest anyway.
    athena.can_paginate.return_value = False
    pages = [
        {"WorkGroups": [{"Name": "primary", "State": "ENABLED"}], "NextToken": "t1"},
        {"WorkGroups": [{"Name": "adhoc", "State": "DISABLED"}]},
    ]
    seen = {"max_results": []}

    def _list(**kwargs):
        seen["max_results"].append(kwargs.get("MaxResults"))
        return pages[len(seen["max_results"]) - 1]

    athena.list_work_groups.side_effect = _list
    monkeypatch.setattr(kn, "_athena_client", lambda: athena)

    result = kn._load_athena_workgroups()

    # BOTH pages were read - the old code took only the first.
    assert [w.name for w in result.workgroups] == ["primary", "adhoc"]
    assert result.live is True
    # The documented maximum (50) was sent on every request.
    assert seen["max_results"] == [kn._ATHENA_PAGE_SIZE, kn._ATHENA_PAGE_SIZE]
    assert kn._ATHENA_PAGE_SIZE == 50


# ────────────────────────────── The caching half ──────────────────────────────────────


def test_all_four_route_handlers_are_cached_with_a_live_predicate():
    """Each handler must go through get_or_load with should_cache gated on liveness.

    The point of the caching half: these four re-walked their AWS APIs on EVERY request,
    and a partial read must not then be pinned in the shared cache for a full TTL.
    """
    import inspect

    from api.routes import knowledge, memory, policies

    for fn in (
        policies.list_policy_engines,
        memory.list_memories,
        knowledge.list_glue_databases,
        knowledge.list_athena_workgroups,
    ):
        src = inspect.getsource(fn)
        assert "get_or_load(" in src, f"{fn.__name__} is still uncached"
        assert "should_cache=" in src, (
            f"{fn.__name__} caches unconditionally; a live=False read must not be pinned"
        )
        assert ('r["live"]' in src) or ("r.live" in src), (
            f"{fn.__name__}'s should_cache does not gate on liveness"
        )


def test_the_cache_keys_are_region_scoped():
    """A key missing its region would serve one region's inventory for another.

    REGION TIERS fail SILENTLY when swapped (core/region_config.py): the AgentCore reads
    here are tier 2 (governed fleet, GOVERN_AWS_REGION) and the Glue/Athena discovery
    reads are tier 1 (control plane, AWS_REGION). A shared un-scoped key would cross them.
    """
    import inspect

    from api.routes import knowledge, memory, policies

    assert "GOVERN_AWS_REGION" in inspect.getsource(policies.list_policy_engines)
    for fn in (memory.list_memories, knowledge.list_glue_databases,
               knowledge.list_athena_workgroups):
        assert "AWS_REGION" in inspect.getsource(fn), (
            f"{fn.__name__}'s cache key is not region-scoped"
        )
