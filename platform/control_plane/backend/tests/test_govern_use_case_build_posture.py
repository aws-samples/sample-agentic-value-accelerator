"""Gates for the per-use-case BUILD posture: execution roles, monitoring, Stop-all reach.

WHAT THESE TESTS DEFEND, in order of how badly it would hurt to lose it:

1. **"NO DATAPOINTS" NEVER BECOMES "MONITORING OFF".** The single most important property
   here, and REQ-25's own stated reason for being unmeasurable: "an agent that returned no
   datapoints is not the same fact as monitoring being switched off". So an agent with a
   complete delivery configuration and ZERO CloudWatch datapoints must report
   `state=delivery-complete` with `datapoints_present=False`, and the only state that
   supports "monitoring is not active" is `delivery-absent`, which comes from a
   CONFIGURATION read. Losing this converts an absence of traffic into a control failure -
   a finding manufactured from a quiet week.

2. **AN UNREADABLE THING IS NEVER AN ABSENT THING, in three separate places.** A DENIED
   `GetAgent` makes the role `role-denied` (live=False), never `role-absent` (live=True).
   An unreadable use-case tag makes every count a FLOOR and `role_exclusive` None rather
   than True. An unreadable policy document makes the least-privilege verdict UNKNOWN
   rather than clean. Each collapse would publish an IAM gap as an estate finding.

3. **LEAST PRIVILEGE CAN FAIL BUT CAN NEVER PASS.** `over-granted` on measured evidence;
   `no-overgrant-detected` only when every role is exclusive, fully read, and
   wildcard-free - and even then it is NOT the requirement met. A verdict that could pass
   on "we found no wildcard among the policies we could read" is the same substitution
   REQ-24's `source_defect` records, reached by a longer route.

4. **STOP-ALL IS REACH, NOT ENGAGEMENT.** `agents_currently_armed` must not move
   `killswitch.state`. An armed switch means the agents are stopped right now - an
   incident, not a control in good standing - and a surface that scored it as in-place
   would read green exactly while the use case is disabled.

5. **THE FLEET READ STAYS OPT-IN.** With `include_live_signals=False` every join is
   `not-requested` and NOTHING touches AWS. The read is ~38-66s cold.

6. **ONE RESOLVER, AND ITS CONTRACT IS UNCHANGED.** `_agents_by_use_case` now delegates to
   `use_case_agent_join`; the delegation must preserve the tuple shape, the source strings
   and the floor note, because a demo-visible board reads them.

NO NETWORK. `tests/conftest.py` hooks `botocore.httpsession.URLLib3Session.send` and
raises on a real DynamoDB request. Every dependency here is INJECTED through a constructor
or passed as an argument - nothing is monkeypatched BY NAME. That is deliberate: the
standing failure in this repo is a test that patches a GUESSED attribute (`_table`,
`_ddb`), silently patches nothing, and reaches the live account. There is no attribute
name to guess here, except in the two tests that exercise `_read_one_role`, which take a
fake IAM client as an explicit argument.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError

from core.execution_role_reading import (
    ROLE_ABSENT,
    ROLE_DENIED,
    ROLE_ERROR,
    ROLE_MEASURED_SOURCES,
    ROLE_NOT_READ,
    ROLE_PRESENT,
    classify_execution_role_arn,
    role_name_from_arn,
    role_read_failure,
)
from core.use_case_scope import AGENT_USE_CASE_TAG
from models.govern_use_case_build_posture import (
    LEAST_PRIVILEGE_CLAIM,
    KillSwitchReach,
    LeastPrivilegeVerdict,
    MonitoringState,
    STATE_AGENTS_UNKNOWN,
    STATE_NO_AGENTS,
    STATE_NOT_REQUESTED,
)
from services.govern_use_case_build_posture_service import (
    GovernUseCaseBuildPostureService,
    _RolePermissions,
    _resource_scope,
    _role_occupancy,
)
from services.use_case_agent_join import (
    attribute_agent_rows,
    resolve_agents_by_use_case,
)

#: The backend package root, for the two source-level gates below. Read off THIS file's
#: location rather than `process.cwd()`: pytest can be invoked from the repo root or from
#: `backend/`, and a cwd-relative path silently resolves to a non-existent file - which
#: makes a `read_text` raise rather than a gate fail, and that is the better of the two
#: outcomes only because it is loud.
_ROOT = Path(__file__).resolve().parent.parent


def _code_only(source: str) -> str:
    """`source` with every comment and string literal removed. The Python `codeOnly`.

    WHY THIS EXISTS, and it is not hypothetical - it caught me on the first run of
    `test_neither_reader_fetches_the_fleet_twice`. That gate counts `_fetch_all_agents(`
    occurrences, and it went RED against a correct tree because the COMMENT explaining
    the removal says "the `_fetch_all_agents()` call ... are GONE". The comment describing
    the fix satisfied the pattern looking for the bug.

    This repo's CLAUDE.md records the same trap in the opposite direction on the frontend
    (`toContain('apply: true')` passing over a call mutated to `apply: false`, because the
    docblock mentioned the string) and prescribes asserting over `codeOnly(...)`. There
    was no Python equivalent, so this is it.

    `tokenize`, not a regex: a regex for `#.*$` eats a `#` inside a string literal and
    gets confused by nested quotes, and docstrings are not comments at all - they are
    STRING tokens, which is why those are dropped too. Newlines are preserved so a
    failure message's line numbers still mean something.
    """
    import io
    import tokenize

    out: List[str] = []
    try:
        for tok in tokenize.generate_tokens(io.StringIO(source).readline):
            if tok.type in (tokenize.COMMENT, tokenize.STRING):
                # Keep the line structure, drop the content.
                out.append("\n" * tok.string.count("\n"))
                continue
            out.append(tok.string if tok.type != tokenize.NL else "\n")
    except tokenize.TokenError:  # pragma: no cover - a syntax error is a louder failure
        pytest.fail("source did not tokenize; a syntax error is the real finding here")
    return "".join(out)


def test_the_code_only_helper_actually_strips_comments():
    """The gate ON the gate. An unfailable stripper would make the next test unfailable."""
    sample = 'x = 1  # _fetch_all_agents(\ndef f():\n    """_fetch_all_agents("""\n    return 2\n'
    stripped = _code_only(sample)
    assert stripped.count("_fetch_all_agents(") == 0
    # And it must not eat the CODE it is meant to leave behind.
    assert "def" in stripped and "return" in stripped
    # A real call survives, or the stripper would make every count zero and the gate
    # below would pass over anything at all.
    assert _code_only("a = b._fetch_all_agents()\n").count("_fetch_all_agents(") == 1

UC_A = "uc-aaaaaaaaaa"
UC_B = "uc-bbbbbbbbbb"

# A SYNTHETIC account id, and it is deliberately not a plausible-looking real one. The
# repo's staged-secret scanner looks for 12-digit runs, and a fixture that happens to
# match a real account is how a leak gets committed inside a test.
ROLE_A = "arn:aws:iam::000000000000:role/AvaAgentRoleA"
ROLE_B = "arn:aws:iam::000000000000:role/AvaAgentRoleB"


# ───────────────────────────── fixtures / fakes ─────────────────────────────


def _agent(
    agent_id: str,
    name: str,
    *,
    uc: Optional[str] = None,
    scope_live: bool = True,
    platform: str = "agentcore-runtime",
    role_arn: Optional[str] = ROLE_A,
    role_source: str = ROLE_PRESENT,
) -> Dict[str, Any]:
    """One fleet row, in the shape `_fetch_all_agents` actually returns."""
    return {
        "id": agent_id,
        "name": name,
        "platform": platform,
        "scope_live": scope_live,
        "scope_use_case_id": uc,
        "execution_role_arn": role_arn,
        "execution_role_name": role_name_from_arn(role_arn) if role_arn else None,
        "execution_role_source": role_source,
        "execution_role_live": role_source in ROLE_MEASURED_SOURCES,
        "execution_role_note": None,
    }


class FakeFleet:
    def __init__(self, agents: List[Dict[str, Any]], *, raises: bool = False) -> None:
        self._agents = agents
        self._raises = raises
        self.calls = 0

    def _fetch_all_agents(self):
        self.calls += 1
        if self._raises:
            raise RuntimeError("fleet unavailable")
        return self._agents, True, "fake", None


class FakeDeliveryRow:
    def __init__(self, runtime_name: str, logs: bool, traces: bool, undelivered=()) -> None:
        self.runtime_name = runtime_name
        self.has_logs_source = logs
        self.has_traces_source = traces
        self.undelivered_sources = list(undelivered)


class FakeObservability:
    def __init__(self, rows, *, live: bool = True, ts: Optional[bool] = True) -> None:
        self.runtimes = rows
        self.live = live
        self.transaction_search_enabled = ts
        self.note = None


class FakeAgentCore:
    def __init__(self, setup, *, raises: bool = False) -> None:
        self._setup = setup
        self._raises = raises

    def get_observability_setup(self):
        if self._raises:
            raise RuntimeError("delivery read failed")
        return self._setup


class FakeRoleArmability:
    def __init__(self, role: str, state, agents: List[str], role_class="dedicated") -> None:
        self.role = role
        self.state = state
        self.agents = agents
        self.role_class = role_class
        self.detail = "fake probe"

    @property
    def agent_count(self) -> int:
        return len(self.agents)


class FakeArmability:
    def __init__(self, roles, *, live: bool = True) -> None:
        self.roles = roles
        self.live = live
        self.note = ""


def _svc(
    agents: List[Dict[str, Any]],
    *,
    fleet_raises: bool = False,
    observability: Any = "default",
    agentcore_raises: bool = False,
    permissions: Optional[Dict[str, _RolePermissions]] = None,
    perms_note: Optional[str] = None,
    armability: Any = "default",
    arm_note: Optional[str] = None,
) -> GovernUseCaseBuildPostureService:
    """A service with every AWS-touching read replaced by an injected fake.

    `_read_role_permissions`, `_read_delivery` and `_read_armability` are replaced on the
    INSTANCE, not on the class, and each one is a method that exists - so a rename breaks
    these tests loudly instead of leaving a no-op patch that reads as a precaution. That is
    the repo's standing failure mode and the reason the rest of the dependencies come
    through the constructor.
    """
    from services.govern_agent_killswitch_service import RoleArmability

    if observability == "default":
        observability = FakeObservability(
            [FakeDeliveryRow("A", True, True), FakeDeliveryRow("B", True, True)]
        )
    if armability == "default":
        armability = FakeArmability(
            [
                FakeRoleArmability(
                    "AvaAgentRoleA",
                    RoleArmability.PROVEN_ARMABLE,
                    [a["id"] for a in agents],
                )
            ]
        )
    svc = GovernUseCaseBuildPostureService(
        region="us-east-1",
        fleet=FakeFleet(agents, raises=fleet_raises),
        agentcore=FakeAgentCore(observability, raises=agentcore_raises),
    )
    svc._read_role_permissions = lambda arns: (permissions or {}, perms_note)  # type: ignore[assignment]
    svc._read_delivery = lambda: (  # type: ignore[assignment]
        (None, "delivery unavailable") if agentcore_raises else (observability, None)
    )
    svc._read_armability = lambda: (armability, arm_note)  # type: ignore[assignment]
    # TRAFFIC IS OFF BY DEFAULT IN THESE FIXTURES, and that is itself the point of
    # property 1: with no traffic read at all, `datapoints_present` is None and the state
    # must still be decided purely on configuration. The two monitoring tests that care
    # about traffic override this.
    svc._read_traffic = lambda agents_, rows: (None, None)  # type: ignore[assignment]
    return svc


def _posture(svc, uc_id=UC_A):
    """Run the whole compose path for one use case, bypassing the TTL cache.

    `_load_one`, not `get_build_posture`: the cache is keyed by region+id and shared
    process-wide, so successive tests in one session would read each other's results.
    `get_build_posture`'s own gating is asserted separately in
    `test_flag_off_is_not_requested_and_touches_no_aws`.
    """
    return svc._load_one(uc_id)


# ───────────────────────── 1. the role-reading vocabulary ─────────────────────────


def test_role_name_is_never_guessed_from_a_non_arn():
    """A `.split('/')[-1]` would yield a plausible token for a value that is not a role."""
    assert role_name_from_arn(ROLE_A) == "AvaAgentRoleA"
    assert role_name_from_arn("arn:aws:iam::000000000000:role/some/path/Nested") == "Nested"
    for bad in (None, "", "   ", "not-an-arn", "some/thing", 42, "arn:aws:s3:::bucket/key"):
        assert role_name_from_arn(bad) is None, bad


def test_a_denied_read_is_not_a_measured_absence():
    """THE core collapse. `role-denied` is live=False; `role-absent` is live=True."""
    absent = classify_execution_role_arn(None, api="svc:Op")
    denied = role_read_failure("AccessDeniedException", "svc:Op", denied=True)
    errored = role_read_failure("ThrottlingException", "svc:Op", denied=False)

    assert (absent.source, absent.live, absent.measured) == (ROLE_ABSENT, True, True)
    assert (denied.source, denied.live, denied.measured) == (ROLE_DENIED, False, False)
    assert (errored.source, errored.live, errored.measured) == (ROLE_ERROR, False, False)
    # The two falsy role_arns are NOT interchangeable, and only `live` tells them apart.
    assert absent.role_arn is denied.role_arn is None
    assert absent.live != denied.live
    # `ROLE_MEASURED_SOURCES` must not admit a failure, or every consumer testing
    # membership instead of `live` inherits the collapse.
    assert ROLE_DENIED not in ROLE_MEASURED_SOURCES
    assert ROLE_ERROR not in ROLE_MEASURED_SOURCES
    assert ROLE_NOT_READ not in ROLE_MEASURED_SOURCES


def test_a_deleted_resource_is_its_own_state_not_a_generic_error():
    """The third failure mode, and it was a MUTATION SURVIVOR before this test existed.

    Emptying `ROLE_NOT_FOUND_CODES` changed nothing that any test could see, which meant
    the deleted-resource branch was unreachable-by-assertion - a defence that reads like a
    defence and checks nothing. The distinction is worth keeping: a resource that vanished
    between the inventory listing and the describe is a RACE (re-read the inventory),
    whereas a throttle is a RETRY and a denial is a GRANT. Three remedies, three states.
    """
    from core.execution_role_reading import ROLE_NOT_FOUND, ROLE_NOT_FOUND_CODES

    # Both spellings AWS uses, taken from the constant rather than retyped - a test that
    # hardcoded the strings would keep passing if the set were emptied.
    assert ROLE_NOT_FOUND_CODES, "the not-found code set must not be empty"
    for code in sorted(ROLE_NOT_FOUND_CODES):
        reading = role_read_failure(code, "svc:Op", denied=False)
        assert reading.source == ROLE_NOT_FOUND, code
        assert reading.live is False
        assert reading.measured is False
        assert "deleted between the inventory listing and the" in (reading.note or "")

    # And it must NOT be reached by a code outside the set, or the state means nothing.
    other = role_read_failure("ThrottlingException", "svc:Op", denied=False)
    assert other.source == ROLE_ERROR
    # A denial outranks not-found even for a not-found code: `denied` is the caller's
    # explicit statement and the canonical denial set lives elsewhere, so it wins.
    denied_nf = role_read_failure(
        sorted(ROLE_NOT_FOUND_CODES)[0], "svc:Op", denied=True
    )
    assert denied_nf.source == ROLE_DENIED


def test_a_failure_note_carries_the_code_and_never_a_message():
    """An AccessDenied MESSAGE quotes the caller's own ARN, account id included."""
    reading = role_read_failure("AccessDeniedException", "iam:GetRole", denied=True)
    assert reading.error_code == "AccessDeniedException"
    assert "AccessDeniedException" in (reading.note or "")
    assert "UNKNOWN, not absent" in (reading.note or "")
    # No ARN-shaped or account-shaped text may ride along in the note.
    assert "arn:aws" not in (reading.note or "")


# ───────────────────── 2. the fleet carries the role at zero cost ─────────────────────


class _StubClassicClient:
    """`bedrock-agent` stub. Records calls so the ZERO-EXTRA-CALL claim is measurable."""

    def __init__(self, agent: Dict[str, Any], *, raise_code: Optional[str] = None) -> None:
        self._agent = agent
        self._raise_code = raise_code
        self.get_agent_calls = 0
        self.list_tags_calls = 0

    def get_agent(self, agentId):  # noqa: N803 - the boto3 parameter name
        self.get_agent_calls += 1
        if self._raise_code:
            raise ClientError(
                {"Error": {"Code": self._raise_code, "Message": "nope"}}, "GetAgent"
            )
        return {"agent": self._agent}

    def list_tags_for_resource(self, resourceArn):  # noqa: N803
        self.list_tags_calls += 1
        return {"tags": {AGENT_USE_CASE_TAG: UC_A}}


def _fleet_service():
    from services.govern_fleet_service import GovernFleetService

    return GovernFleetService.__new__(GovernFleetService)


def test_classic_enricher_takes_the_role_from_the_call_it_already_makes():
    """ZERO additional AWS calls: exactly one GetAgent, and the role comes out of it."""
    svc = _fleet_service()
    client = _StubClassicClient(
        {
            "agentArn": "arn:aws:bedrock:us-east-1:000000000000:agent/A1",
            "agentResourceRoleArn": ROLE_A,
            "foundationModel": "m",
        }
    )
    svc._bedrock_agent = lambda region: client  # type: ignore[assignment]
    row = svc._enrich_classic_agent("us-east-1", {"agentId": "A1", "agentName": "A"})

    assert row["execution_role_arn"] == ROLE_A
    assert row["execution_role_name"] == "AvaAgentRoleA"
    assert row["execution_role_source"] == ROLE_PRESENT
    assert row["execution_role_live"] is True
    # THE COST CLAIM, asserted rather than described. One GetAgent, one ListTags - the
    # same two calls this enricher made before the role was carried. If a future change
    # resolves the role through a second call, this goes red.
    assert client.get_agent_calls == 1
    assert client.list_tags_calls == 1


def test_a_denied_get_agent_leaves_the_role_unknown_not_absent():
    """The alarming direction: a permissions error must not read as a role-less agent."""
    svc = _fleet_service()
    client = _StubClassicClient({}, raise_code="AccessDeniedException")
    svc._bedrock_agent = lambda region: client  # type: ignore[assignment]
    row = svc._enrich_classic_agent("us-east-1", {"agentId": "A1", "agentName": "A"})

    assert row["execution_role_source"] == ROLE_DENIED
    assert row["execution_role_live"] is False
    assert row["execution_role_arn"] is None
    assert "UNKNOWN, not absent" in (row["execution_role_note"] or "")


def test_agentcore_enricher_reads_role_arn_off_the_describe():
    svc = _fleet_service()
    calls = {"n": 0}

    class _Ctl:
        def get_agent_runtime(self, agentRuntimeId):  # noqa: N803
            calls["n"] += 1
            return {"roleArn": ROLE_B, "networkConfiguration": {"networkMode": "PUBLIC"}}

        def list_tags_for_resource(self, resourceArn):  # noqa: N803
            return {"tags": {AGENT_USE_CASE_TAG: UC_B}}

    svc._agentcore = lambda region: _Ctl()  # type: ignore[assignment]
    row = svc._enrich_agentcore_runtime(
        "us-east-1",
        {
            "agentRuntimeId": "R1",
            "agentRuntimeName": "R",
            "agentRuntimeArn": "arn:aws:bedrock-agentcore:us-east-1:000000000000:runtime/R1",
        },
    )
    assert row["execution_role_arn"] == ROLE_B
    assert row["execution_role_source"] == ROLE_PRESENT
    assert calls["n"] == 1


def test_a_runtime_with_no_role_field_is_a_measured_absence():
    """The describe ANSWERED, so None here is an estate fact and live is True."""
    svc = _fleet_service()

    class _Ctl:
        def get_agent_runtime(self, agentRuntimeId):  # noqa: N803
            return {"networkConfiguration": {}}

        def list_tags_for_resource(self, resourceArn):  # noqa: N803
            return {"tags": {}}

    svc._agentcore = lambda region: _Ctl()  # type: ignore[assignment]
    row = svc._enrich_agentcore_runtime(
        "us-east-1",
        {
            "agentRuntimeId": "R1",
            "agentRuntimeName": "R",
            "agentRuntimeArn": "arn:aws:bedrock-agentcore:us-east-1:000000000000:runtime/R1",
        },
    )
    assert row["execution_role_source"] == ROLE_ABSENT
    assert row["execution_role_live"] is True
    assert row["execution_role_arn"] is None


# ─────────────────── 3. the one resolver, and its coverage floor ───────────────────


def test_scope_live_is_read_before_the_id():
    """An unreadable tag must land in `unmeasured`, never in the untagged bucket."""
    join = resolve_agents_by_use_case(
        FakeFleet(
            [
                _agent("agentcore-1", "A", uc=UC_A),
                _agent("agentcore-2", "B", uc=None),              # measured untagged
                _agent("agentcore-3", "C", uc=None, scope_live=False),  # unreadable
            ]
        )
    )
    assert list(join.by_use_case) == [UC_A]
    assert join.measured == 2
    assert join.unmeasured == 1
    # The measured-untagged agent is CARRIED, not dropped: it makes a shared role
    # non-exclusive and is the shadow-AI finding in its own right.
    assert [a["name"] for a in join.unattributed] == ["B"]
    assert join.coverage.complete is False
    assert "FLOOR" in (join.coverage.note or "")


def test_a_complete_read_has_no_floor_note():
    """The note must be absent when it does not apply, or it stops meaning anything."""
    join = resolve_agents_by_use_case(FakeFleet([_agent("agentcore-1", "A", uc=UC_A)]))
    assert join.coverage.complete is True
    assert join.coverage.note is None
    assert join.unattributed == []


def test_a_fully_read_untagged_estate_says_so_and_is_not_a_floor():
    """THE LIVE STATE in us-east-1 on 2026-11-25: 55 agents, 55 readable, 0 attributed.

    `complete=True` beside an empty `by_use_case` is the one case where a zero is the
    honest answer and the counts are NOT a floor - nothing was denied, the estate simply
    carries no tags. But with `note=None` a caller cannot tell that apart from a read that
    quietly returned nothing, which is the unexplained-empty defect this module exists to
    prevent. So the zero has to carry its own sentence.
    """
    join = attribute_agent_rows(
        [_agent(f"agentcore-{i}", f"A{i}", uc=None) for i in range(55)]
    )
    assert join.live is True
    assert join.by_use_case == {}
    assert (join.measured, join.unmeasured) == (55, 0)
    # NOT a floor, and `complete` must say so.
    assert join.coverage.complete is True
    note = join.coverage.note or ""
    assert "All 55 agents" in note
    assert "MEASURED ZERO" in note
    assert "not a failed read and not a floor" in note
    # The floor language from the OTHER branch must not appear here - the two notes make
    # opposite claims about whether the counts can be trusted, and only one applies.
    assert "FLOOR" not in note.replace("not a failed read and not a floor", "")
    # And it must NOT restate CLAUDE.md's "30 of 38", which is not reproducible here.
    assert "30 of 38" not in note


def test_a_measured_empty_estate_is_distinguished_from_an_untagged_one():
    join = attribute_agent_rows([])
    assert join.live is True
    assert join.coverage.complete is True
    assert "contains no agents" in (join.coverage.note or "")
    assert "MEASURED ZERO" not in (join.coverage.note or "")


def test_either_tag_key_spelling_resolves():
    """The defect this fixed: the fleet rows carry `use_case_id`, not `scope_use_case_id`.

    Measured against live us-east-1 on 2026-11-25: `scope_use_case_id` is ABSENT from the
    rows entirely, so a reader keyed on it alone was statically None across all 55 agents
    and could only ever report an empty population - silently, under a live badge. Both
    spellings are asserted, because fixing it by SWAPPING the key would simply move the
    defect to whichever surface writes the other one.
    """
    for key in ("use_case_id", "scope_use_case_id"):
        join = attribute_agent_rows(
            [{"id": "a", "name": "A", "scope_live": True, key: UC_A}]
        )
        assert list(join.by_use_case) == [UC_A], key


def test_neither_reader_fetches_the_fleet_twice():
    """A SOURCE-LEVEL GATE, and it guards the worst defect in this change set.

    Re-pointing `govern_use_case_gate_service._load_agents` at the shared resolver while
    leaving its own `_fetch_all_agents()` call standing made the method read the fleet
    TWICE, at ~38-66s cold each. That is far worse than the key bug being fixed, and it is
    INVISIBLE to a behavioural test: every test here injects a fake or warm fleet, so the
    only symptom is wall-clock time in production.

    So this counts occurrences rather than asserting presence. The gate service must not
    call `_fetch_all_agents` at all (the resolver owns the fetch); the evidence service
    must call it EXACTLY ONCE (it keeps its own fetch deliberately, to run the failure
    through `_denial_reason`, and takes the pure body instead).
    """
    # BOTH SOURCES ARE READ OFF DISK, and neither module is IMPORTED. The first version
    # used `inspect.getsource(ev)`, which needs the import - and that made this gate fail
    # with a `NameError` raised inside `models/govern_use_case_gates.py`, a file another
    # workstream was mid-edit in and which this assertion has nothing to do with. A
    # SOURCE-level gate that needs a working import graph reports other people's breakage
    # as its own, and the noise is indistinguishable from a real finding.
    def _read(*parts: str) -> str:
        return _code_only((_ROOT.joinpath(*parts)).read_text(encoding="utf-8"))

    gate_src = _read("src", "services", "govern_use_case_gate_service.py")
    ev_src = _read("src", "services", "govern_use_case_evidence_service.py")

    # OVER `_code_only`, and that is load-bearing rather than fastidious: this assertion
    # went RED on its first run against a CORRECT tree, because the comment explaining the
    # removal reads "the `_fetch_all_agents()` call ... are GONE". The prose describing the
    # fix satisfied the pattern hunting the bug.
    assert gate_src.count("_fetch_all_agents(") == 0, (
        "govern_use_case_gate_service must not fetch the fleet itself - "
        "resolve_agents_by_use_case owns the fetch, and a second one costs ~38-66s cold."
    )
    assert ev_src.count("_fetch_all_agents(") == 1, (
        "govern_use_case_evidence_service keeps exactly one fetch (for _denial_reason) "
        "and must use attribute_agent_rows, not the fetching wrapper."
    )
    # The replacement must actually be wired, or the counts above pass over a reader that
    # no longer attributes anything at all.
    assert gate_src.count("resolve_agents_by_use_case(") == 1
    assert ev_src.count("attribute_agent_rows(") == 1
    # And neither may keep its own copy of the attribution loop. The old bodies tested
    # `scope_use_case_id` directly; one occurrence of that expression in either file means
    # a fourth copy of the rule has grown back.
    assert gate_src.count('agent.get("scope_use_case_id")') == 0
    assert ev_src.count('agent.get("scope_use_case_id")') == 0


def test_a_failed_fleet_read_is_unknown_not_empty():
    join = resolve_agents_by_use_case(FakeFleet([], raises=True))
    assert join.live is False
    assert join.coverage.source == "unavailable"
    assert join.by_use_case == {}
    assert "Do not render zero agents" in (join.coverage.note or "")


def test_portfolio_delegation_preserves_the_published_contract():
    """`_agents_by_use_case` is read by a demo-visible board; its shape must not move."""
    from services.govern_use_case_portfolio_service import (
        GovernUseCasePortfolioService,
        _agent_rows,
    )

    svc = GovernUseCasePortfolioService.__new__(GovernUseCasePortfolioService)
    svc.fleet = FakeFleet(
        [
            _agent("agentcore-1", "A", uc=UC_A),
            _agent("agentcore-2", "B", uc=UC_A),
            _agent("agentcore-3", "C", uc=None, scope_live=False),
        ]
    )
    names, coverage = svc._agents_by_use_case()
    assert names == {UC_A: ["A", "B"]}
    assert coverage.source == f"aws-resource-tag:{AGENT_USE_CASE_TAG}"
    assert (coverage.measured, coverage.unmeasured, coverage.complete) == (2, 1, False)

    # The `not-requested` branch keeps THIS board's own latency reason.
    svc.fleet = None
    names, coverage = svc._agents_by_use_case()
    assert names == {}
    assert coverage.source == "not-requested"
    assert "NOT zero agents" in (coverage.note or "")

    # The re-exported alias two other services import must still work and must still
    # return None - not [] - for an unrecognised shape.
    assert _agent_rows(([{"x": 1}], True, "s", None)) == [{"x": 1}]
    assert _agent_rows(object()) is None


# ───────────────────────────── 4. the role join ─────────────────────────────


def _perms(
    name: str,
    *,
    actions=("bedrock:InvokeModel",),
    wildcards=(),
    resources=("arn:aws:bedrock:::foundation-model/x",),
    unreadable: int = 0,
    listed: bool = True,
    armed: Optional[bool] = False,
) -> _RolePermissions:
    return _RolePermissions(
        role_name=name,
        actions=set(actions) | set(wildcards),
        wildcards=set(wildcards),
        sensitive=set(wildcards),
        resources=set(resources),
        policies_read=1 if listed else 0,
        policies_unreadable=unreadable,
        killswitch_armed=armed,
        listed=listed,
    )


def test_a_wildcard_grant_is_a_measured_overgrant():
    svc = _svc(
        [_agent("agentcore-1", "A", uc=UC_A)],
        permissions={"AvaAgentRoleA": _perms("AvaAgentRoleA", wildcards=("iam:*",))},
    )
    role = _posture(svc).role
    assert role.least_privilege_verdict is LeastPrivilegeVerdict.OVER_GRANTED
    assert role.overgranted_roles == ["AvaAgentRoleA"]
    assert role.roles[0].wildcard_actions == ["iam:*"]
    assert "MEASURED OVER-GRANT" in (role.roles[0].note or "")


def test_no_wildcard_is_not_least_privilege():
    """The asymmetry. A clean read reaches `no-overgrant-detected`, which is NOT a pass."""
    svc = _svc(
        [_agent("agentcore-1", "A", uc=UC_A)],
        permissions={"AvaAgentRoleA": _perms("AvaAgentRoleA")},
    )
    role = _posture(svc).role
    assert role.least_privilege_verdict is LeastPrivilegeVerdict.NO_OVERGRANT_DETECTED
    # There is NO member of the enum that means "least privilege is in place", and the
    # claim text says so unconditionally. Both halves are asserted, because a future
    # author adding a reassuring member is the regression this guards.
    assert {v.value for v in LeastPrivilegeVerdict} == {
        "over-granted",
        "no-overgrant-detected",
        "unknown",
    }
    assert role.least_privilege_claim == LEAST_PRIVILEGE_CLAIM
    assert "It does NOT establish least privilege" in role.least_privilege_claim
    assert "weaker than the requirement" in role.least_privilege_claim


def test_one_unreadable_policy_makes_the_verdict_unknown_not_clean():
    """The document we could not read may be the one granting `*`."""
    svc = _svc(
        [_agent("agentcore-1", "A", uc=UC_A)],
        permissions={"AvaAgentRoleA": _perms("AvaAgentRoleA", unreadable=1)},
    )
    role = _posture(svc).role
    assert role.least_privilege_verdict is LeastPrivilegeVerdict.UNKNOWN
    assert role.roles[0].policies_unreadable == 1
    assert "UNKNOWN rather than clean" in (role.roles[0].note or "")


def test_an_unlistable_role_reports_unknown_grants_not_zero_grants():
    svc = _svc(
        [_agent("agentcore-1", "A", uc=UC_A)],
        permissions={
            "AvaAgentRoleA": _RolePermissions(
                role_name="AvaAgentRoleA",
                listed=False,
                error_code="AccessDeniedException",
                denied=True,
            )
        },
    )
    role = _posture(svc).role
    finding = role.roles[0]
    # None, NOT 0. A zero here reads as a role that grants nothing, which is safe to deny.
    assert finding.action_count is None
    assert finding.policies_read is None
    assert finding.permissions_source == "denied:AccessDeniedException"
    assert "NOT an absence of grants" in (finding.note or "")
    assert role.least_privilege_verdict is LeastPrivilegeVerdict.UNKNOWN


def test_a_shared_role_is_named_and_not_exclusive():
    """A role's grants are a fact about every agent on it, not about one use case."""
    svc = _svc(
        [
            _agent("agentcore-1", "A", uc=UC_A, role_arn=ROLE_A),
            _agent("agentcore-2", "B", uc=UC_B, role_arn=ROLE_A),
        ],
        permissions={"AvaAgentRoleA": _perms("AvaAgentRoleA")},
    )
    finding = _posture(svc).role.roles[0]
    assert finding.role_exclusive is False
    assert finding.shared_with_use_cases == [UC_B]
    assert "SHARED" in (finding.note or "")
    assert UC_B in (finding.note or "")


def test_an_unattributed_agent_on_the_role_breaks_exclusivity_too():
    """A measured-untagged agent is carried by the join precisely so this can be seen."""
    svc = _svc(
        [
            _agent("agentcore-1", "A", uc=UC_A, role_arn=ROLE_A),
            _agent("agentcore-2", "B", uc=None, role_arn=ROLE_A),
        ],
        permissions={"AvaAgentRoleA": _perms("AvaAgentRoleA")},
    )
    finding = _posture(svc).role.roles[0]
    assert finding.role_exclusive is False
    assert finding.shared_with_unattributed_agents == 1
    assert finding.shared_with_use_cases == []


def test_exclusivity_is_unproven_not_false_when_a_tag_is_unreadable():
    """None is not False. An agent we could not read might be on this very role."""
    svc = _svc(
        [
            _agent("agentcore-1", "A", uc=UC_A, role_arn=ROLE_A),
            _agent("agentcore-9", "Z", uc=None, scope_live=False, role_arn=ROLE_A),
        ],
        permissions={"AvaAgentRoleA": _perms("AvaAgentRoleA")},
    )
    role = _posture(svc).role
    finding = role.roles[0]
    assert finding.role_exclusive is None
    assert "UNPROVEN - not disproven" in (finding.note or "")
    # An unproven exclusivity must also drag the verdict to UNKNOWN: the grants may
    # belong to another initiative, so "no over-grant here" is not a statement about
    # this use case.
    assert role.least_privilege_verdict is LeastPrivilegeVerdict.UNKNOWN


def test_an_absent_role_and_an_unreadable_role_are_counted_separately():
    svc = _svc(
        [
            _agent("agentcore-1", "A", uc=UC_A, role_arn=ROLE_A),
            _agent("agentcore-2", "B", uc=UC_A, role_arn=None, role_source=ROLE_ABSENT),
            _agent("agentcore-3", "C", uc=UC_A, role_arn=None, role_source=ROLE_DENIED),
        ],
        permissions={"AvaAgentRoleA": _perms("AvaAgentRoleA")},
    )
    role = _posture(svc).role
    assert role.agents_total == 3
    assert role.agents_with_role == 1
    assert role.agents_role_absent == 1
    assert role.agents_role_unreadable == 1
    assert role.state == "roles-partial"
    # The two notes must BOTH be present and must say different things - an accounting
    # identity in prose. Counting the matches rather than asserting presence once,
    # because a single `in` is satisfied by either sentence.
    note = role.note or ""
    assert note.count("UNREADABLE execution role") == 1
    assert note.count("exposing NO execution role") == 1
    assert "FLOOR" in note


def test_resource_scope_distinguishes_unread_from_unscoped():
    """`None` means nothing was read; `*` means a statement really is unscoped."""
    assert _resource_scope(set()) is None
    assert _resource_scope({"*"}) == "* (all resources)"
    # `mask_arn` reduces an ARN to its resource TAIL, so the published value is the tail.
    assert _resource_scope({"arn:a"}) == "a"
    assert "+2 more" in (_resource_scope({f"arn:{i}" for i in range(6)}) or "")


def test_no_account_id_or_full_arn_reaches_the_response():
    """A LEAK GATE. These fields carry IAM policy Resources and role NAMES verbatim.

    There is no masking middleware behind this response, and both inputs routinely embed
    the 12-digit account id:

      * a policy `Resource` is a full ARN, so the account is in the segment - and for an
        S3 ARN the account segment is EMPTY and the id rides inside the BUCKET NAME
        (`arn:aws:s3:::sagemaker-us-east-1-<account>`), which is why stripping the segment
        alone is not enough and `mask_arn`'s second pass exists.
      * a role NAME can embed one too (`AmazonSageMakerProvisioning-<account>` is a real
        shape on this estate).

    The digits below are a SYNTHETIC id; the assertion is that they do not survive.
    """
    acct = "9" * 12
    perms = _perms(
        f"AvaRole-{acct}",
        wildcards=("s3:*",),
        resources=(f"arn:aws:s3:::sagemaker-us-east-1-{acct}",),
    )
    svc = _svc(
        [_agent("agentcore-1", "A", uc=UC_A)],
        permissions={f"AvaRole-{acct}": perms},
    )
    # The fleet row's role ARN has to name the same role for the join to find it.
    svc._fleet = FakeFleet(  # type: ignore[assignment]
        [
            _agent(
                "agentcore-1",
                "A",
                uc=UC_A,
                role_arn=f"arn:aws:iam::000000000000:role/AvaRole-{acct}",
            )
        ]
    )
    out = _posture(svc)
    blob = out.model_dump_json()

    assert acct not in blob, "a 12-digit account id reached the response body"
    # And no full ARN either - `mask_arn` reduces to the resource tail, so an
    # `arn:aws:...:...:` prefix surviving anywhere means a field bypassed the mask.
    assert "arn:aws:iam::" not in blob
    assert "arn:aws:s3:::" not in blob
    # The gate must be able to FAIL: prove the masked artefacts are actually present, or
    # an empty/short-circuited response would pass this test vacuously.
    finding = out.role.roles[0]
    assert finding.role_name.startswith("AvaRole-")
    assert "*" in finding.resource_scope or "sagemaker" in finding.resource_scope
    assert finding.wildcard_actions == ["s3:*"]


# ───────────────────────── 5. monitoring: THE distinction ─────────────────────────


def test_no_datapoints_does_not_mean_monitoring_is_off():
    """PROPERTY 1. Configured delivery + zero traffic is the control WORKING."""
    agents = [_agent("agentcore-1", "A", uc=UC_A)]
    svc = _svc(
        agents,
        observability=FakeObservability([FakeDeliveryRow("A", True, True)]),
    )
    # Traffic is read and comes back EMPTY, which is the exact input that used to be the
    # only available reading and would have turned an absence of traffic into a failure.
    svc._read_traffic = lambda a, rows: (False, "probed, nothing came back")  # type: ignore[assignment]

    mon = _posture(svc).monitoring
    assert mon.state == MonitoringState.DELIVERY_COMPLETE.value
    assert mon.datapoints_present is False
    assert mon.delivery_configured == 1
    assert mon.delivery_absent == 0
    # The state must NOT be any form of "off", and the response must carry the sentence
    # that says why. Asserted on the constant AND on its substance.
    assert mon.state != MonitoringState.DELIVERY_ABSENT.value
    assert "grades nothing" in mon.traffic_is_not_the_control
    assert "absence of work into a finding" in mon.traffic_is_not_the_control


def test_only_a_configuration_read_supports_monitoring_being_off():
    """A runtime present in the denominator and absent from the delivery config."""
    agents = [_agent("agentcore-1", "A", uc=UC_A)]
    svc = _svc(agents, observability=FakeObservability([]))
    # Traffic PRESENT, configuration ABSENT: the two must not cancel out. Monitoring is
    # off even though data is flowing (which is possible - metrics are published by AWS
    # regardless of whether vended logs are delivered anywhere).
    svc._read_traffic = lambda a, rows: (True, None)  # type: ignore[assignment]

    mon = _posture(svc).monitoring
    assert mon.state == MonitoringState.DELIVERY_ABSENT.value
    assert mon.delivery_absent == 1
    assert mon.datapoints_present is True
    assert "NO delivery source" in (mon.agents[0].note or "")


def test_partial_delivery_is_named_per_agent_and_never_averaged():
    agents = [
        _agent("agentcore-1", "A", uc=UC_A),
        _agent("agentcore-2", "B", uc=UC_A),
    ]
    svc = _svc(
        agents,
        observability=FakeObservability(
            [FakeDeliveryRow("A", True, True), FakeDeliveryRow("B", True, False)]
        ),
    )
    mon = _posture(svc).monitoring
    assert mon.state == MonitoringState.DELIVERY_PARTIAL.value
    assert (mon.delivery_configured, mon.delivery_absent) == (1, 1)
    by_name = {a.agent_name: a for a in mon.agents}
    assert by_name["A"].delivery_configured is True
    assert by_name["B"].delivery_configured is False
    assert "no traces delivery" in (by_name["B"].note or "")


def test_a_classic_bedrock_agent_is_unknown_not_unmonitored():
    """The delivery read enumerates AgentCore runtimes; a classic agent is out of scope."""
    agents = [_agent("bedrock-1", "A", uc=UC_A, platform="bedrock-agent")]
    svc = _svc(agents, observability=FakeObservability([]))
    mon = _posture(svc).monitoring
    assert mon.state == MonitoringState.NOT_READABLE_FOR_PLATFORM.value
    assert mon.delivery_unknown == 1
    assert mon.delivery_absent == 0
    row = mon.agents[0]
    assert row.delivery_configured is None
    assert row.configured_source == "not-readable-for-platform"
    assert "NOT a measured absence" in (row.note or "")
    # The unknown agent must be EXCLUDED from both buckets, and the note must say so -
    # otherwise a platform limitation lands in the reassuring or the alarming count.
    assert "excluded from both" in (mon.note or "")


def test_an_unreadable_delivery_config_is_not_an_absent_one():
    agents = [_agent("agentcore-1", "A", uc=UC_A)]
    svc = _svc(agents, agentcore_raises=True)
    mon = _posture(svc).monitoring
    assert mon.state == "unavailable"
    assert mon.delivery_absent is None
    assert mon.delivery_configured is None
    assert mon.live is False


def test_a_delivery_read_with_no_denominator_is_unavailable():
    """`live=False` on the delivery response means there was no denominator."""
    agents = [_agent("agentcore-1", "A", uc=UC_A)]
    svc = _svc(agents, observability=FakeObservability([], live=False))
    mon = _posture(svc).monitoring
    assert mon.state == "unavailable"
    assert mon.agents[0].delivery_configured is None
    assert "UNKNOWN, not absent" in (mon.agents[0].note or "")


# ───────────────────── 6. kill switch: reach, not engagement ─────────────────────


def test_stop_all_is_reach_and_an_armed_switch_does_not_improve_it():
    """PROPERTY 4. Armed means the agents are STOPPED - an incident, not a good score."""
    from services.govern_agent_killswitch_service import RoleArmability

    agents = [_agent("agentcore-1", "A", uc=UC_A)]
    probe = FakeArmability(
        [FakeRoleArmability("AvaAgentRoleA", RoleArmability.PROVEN_ARMABLE, ["agentcore-1"])]
    )
    disarmed = _svc(
        agents,
        armability=probe,
        permissions={"AvaAgentRoleA": _perms("AvaAgentRoleA", armed=False)},
    )
    armed = _svc(
        agents,
        armability=probe,
        permissions={"AvaAgentRoleA": _perms("AvaAgentRoleA", armed=True)},
    )
    ks_off = _posture(disarmed).killswitch
    ks_on = _posture(armed).killswitch

    # THE STATE IS IDENTICAL. Engagement is reported on its own field and changes nothing.
    assert ks_off.state == ks_on.state == KillSwitchReach.REACHES_ALL.value
    assert ks_off.agents_currently_armed == 0
    assert ks_on.agents_currently_armed == 1
    assert "incident in progress, not" in (ks_on.note or "")
    # And the blast-radius warning is unconditional, because a role is shared.
    assert ks_on.arming_is_fleet_wide is True


def test_one_unreachable_agent_is_the_finding():
    from services.govern_agent_killswitch_service import RoleArmability

    agents = [
        _agent("agentcore-1", "A", uc=UC_A, role_arn=ROLE_A),
        _agent("agentcore-2", "B", uc=UC_A, role_arn=ROLE_B),
    ]
    svc = _svc(
        agents,
        armability=FakeArmability(
            [
                FakeRoleArmability("A", RoleArmability.PROVEN_ARMABLE, ["agentcore-1"]),
                FakeRoleArmability("B", RoleArmability.PROVEN_NOT_ARMABLE, ["agentcore-2"]),
            ]
        ),
    )
    ks = _posture(svc).killswitch
    assert ks.state == KillSwitchReach.CANNOT_REACH.value
    assert (ks.agents_reachable, ks.agents_not_reachable) == (1, 1)


def test_an_unprobed_role_is_undetermined_not_reachable():
    """Coverage unproven is not coverage - and it must not read as reachable."""
    from services.govern_agent_killswitch_service import RoleArmability

    agents = [
        _agent("agentcore-1", "A", uc=UC_A),
        _agent("agentcore-2", "B", uc=UC_A),
    ]
    svc = _svc(
        agents,
        armability=FakeArmability(
            [FakeRoleArmability("A", RoleArmability.PROVEN_ARMABLE, ["agentcore-1"])]
        ),
    )
    ks = _posture(svc).killswitch
    assert ks.state == KillSwitchReach.UNDETERMINED.value
    assert ks.agents_undetermined == 1
    missing = [a for a in ks.agents if a.agent_name == "B"][0]
    assert missing.armability is None
    assert "UNDETERMINED" in (missing.detail or "")


def test_a_default_service_role_is_not_counted_as_reachable():
    """AWS owns that role's purpose, so a Deny on it is not a contained per-agent act."""
    from services.govern_agent_killswitch_service import RoleArmability

    agents = [_agent("agentcore-1", "A", uc=UC_A)]
    svc = _svc(
        agents,
        armability=FakeArmability(
            [
                FakeRoleArmability(
                    "A",
                    RoleArmability.ARMABLE_ONLY_VIA_DEFAULT_SERVICE_ROLE,
                    ["agentcore-1"],
                    role_class="default_service_role",
                )
            ]
        ),
    )
    ks = _posture(svc).killswitch
    assert ks.state == KillSwitchReach.DEFAULT_SERVICE_ROLE_ONLY.value
    assert ks.agents_reachable == 0
    assert "NOT counted as reachable" in (ks.note or "")


def test_armed_state_is_unknown_not_false_when_iam_was_not_read():
    from services.govern_agent_killswitch_service import RoleArmability

    agents = [_agent("agentcore-1", "A", uc=UC_A)]
    svc = _svc(
        agents,
        armability=FakeArmability(
            [FakeRoleArmability("A", RoleArmability.PROVEN_ARMABLE, ["agentcore-1"])]
        ),
        permissions={},  # no permissions read at all
    )
    ks = _posture(svc).killswitch
    assert ks.agents[0].currently_armed is None
    assert ks.agents_currently_armed is None  # None, NOT 0
    assert "UNKNOWN rather than false" in (ks.note or "")


# ─────────────────── 7. the opt-in flag and the two empty states ───────────────────


def test_flag_off_is_not_requested_and_touches_no_aws():
    """PROPERTY 5. The fleet read is ~38-66s cold; nothing here may be on an arrival path."""
    fleet = FakeFleet([_agent("agentcore-1", "A", uc=UC_A)])
    svc = GovernUseCaseBuildPostureService(region="us-east-1", fleet=fleet)
    out = svc.get_build_posture(UC_A, include_live_signals=False)

    assert out is not None
    assert out.role.state == STATE_NOT_REQUESTED
    assert out.monitoring.state == STATE_NOT_REQUESTED
    assert out.killswitch.state == STATE_NOT_REQUESTED
    assert out.live is False
    # THE COST ASSERTION. Not "it returned not-requested" but "it never read the fleet".
    assert fleet.calls == 0
    assert "NOT zero agents" in (out.note or "")
    assert "include_live_signals=true" in (out.note or "")
    # And the board accessor must be equally free.
    assert svc.get_portfolio_build_posture(include_live_signals=False) == {}
    assert fleet.calls == 0


def test_a_malformed_id_is_none_rather_than_an_empty_posture():
    svc = GovernUseCaseBuildPostureService(region="us-east-1", fleet=FakeFleet([]))
    for bad in ("", "uc-xyz", "uc-0123456789abc", "nonsense", "uc-ZZZZZZZZZZ", None):
        assert svc.get_build_posture(bad, include_live_signals=False) is None, bad

    # UPPER CASE IS NOT MALFORMED, and this case is pinned rather than omitted because my
    # first version of this test asserted the opposite and was wrong.
    # `core.use_case_scope.normalize_uc_id` lower-cases and strips BEFORE matching, by
    # design - "a value arriving from a path parameter or a spreadsheet is usable" - so a
    # mixed-case anchor is the SAME use case and must resolve, not 404. Asserting it as
    # malformed would have pinned a defect that rejects a valid id typed by hand.
    accepted = svc.get_build_posture("UC-0123456789", include_live_signals=False)
    assert accepted is not None
    assert accepted.use_case_id == "uc-0123456789"


def test_measured_zero_and_failed_read_are_different_states():
    """Both give an empty `agents` list, and only `state` tells them apart."""
    measured = _posture(_svc([_agent("agentcore-1", "A", uc=UC_B)]), UC_A)
    assert measured.role.state == STATE_NO_AGENTS
    assert measured.role.agents_total == 0
    assert "measured zero" in (measured.note or "")

    failed = _posture(_svc([], fleet_raises=True), UC_A)
    assert failed.role.state == STATE_AGENTS_UNKNOWN
    # None, NOT 0: nothing was measured.
    assert failed.role.agents_total is None
    assert failed.agents == measured.agents == []
    assert failed.role.state != measured.role.state


# ─────────────────── 8. the IAM read's own None contract ───────────────────


class _FakeIam:
    def __init__(self, *, attached=(), inline=(), fail_list=None, fail_doc=False) -> None:
        self._attached = list(attached)
        self._inline = list(inline)
        self._fail_list = fail_list
        self._fail_doc = fail_doc

    def _boom(self, code, op):
        raise ClientError({"Error": {"Code": code, "Message": "x"}}, op)

    def list_attached_role_policies(self, RoleName):  # noqa: N803
        if self._fail_list:
            self._boom(self._fail_list, "ListAttachedRolePolicies")
        return {"AttachedPolicies": self._attached}

    def list_role_policies(self, RoleName):  # noqa: N803
        if self._fail_list:
            self._boom(self._fail_list, "ListRolePolicies")
        return {"PolicyNames": self._inline}

    def get_role_policy(self, RoleName, PolicyName):  # noqa: N803
        if self._fail_doc:
            self._boom("AccessDeniedException", "GetRolePolicy")
        return {
            "PolicyDocument": {
                "Statement": [
                    {"Effect": "Allow", "Action": "s3:*", "Resource": "*"},
                    {"Effect": "Deny", "Action": "iam:*", "Resource": "*"},
                ]
            }
        }


def test_a_failed_list_leaves_grants_unknown_and_armed_unknown():
    """`listed=False` is the shape that stops an empty action set reading as 'grants none'."""
    svc = GovernUseCaseBuildPostureService(region="us-east-1")
    perms = svc._read_one_role(_FakeIam(fail_list="AccessDeniedException"), "R")
    assert perms.listed is False
    assert perms.actions == set()
    assert perms.killswitch_armed is None  # the deny policy is inline; we never listed
    assert perms.denied is True
    assert perms.source == "denied:AccessDeniedException"


def test_only_allow_statements_count_and_the_killswitch_rides_along_free():
    svc = GovernUseCaseBuildPostureService(region="us-east-1")
    from services.govern_agent_killswitch_service import KILLSWITCH_POLICY_NAME

    perms = svc._read_one_role(
        _FakeIam(inline=["p1", KILLSWITCH_POLICY_NAME]), "R"
    )
    assert perms.listed is True
    # The Deny statement in the fixture must NOT appear: this reads effective GRANTS.
    assert "s3:*" in perms.actions
    assert "iam:*" not in perms.actions
    assert perms.wildcards == {"s3:*"}
    # Measured from the SAME ListRolePolicies call - no extra AWS request for it.
    assert perms.killswitch_armed is True


def test_an_unfetchable_document_is_counted_not_ignored():
    svc = GovernUseCaseBuildPostureService(region="us-east-1")
    perms = svc._read_one_role(_FakeIam(inline=["p1"], fail_doc=True), "R")
    assert perms.listed is True
    assert perms.policies_unreadable == 1
    assert perms.policies_read == 0
    assert perms.actions == set()


def test_role_occupancy_sees_both_use_cases_and_the_untagged():
    join = resolve_agents_by_use_case(
        FakeFleet(
            [
                _agent("agentcore-1", "A", uc=UC_A, role_arn=ROLE_A),
                _agent("agentcore-2", "B", uc=UC_B, role_arn=ROLE_A),
                _agent("agentcore-3", "C", uc=None, role_arn=ROLE_A),
                _agent("agentcore-4", "D", uc=UC_A, role_arn=ROLE_B),
            ]
        )
    )
    occ = _role_occupancy(join)
    assert occ[ROLE_A].use_cases == {UC_A, UC_B}
    assert occ[ROLE_A].unattributed == 1
    assert occ[ROLE_B].use_cases == {UC_A}
    assert occ[ROLE_B].unattributed == 0
