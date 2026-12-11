"""The model dependency graph must not resolve an ambiguity or hide a failed read.

THE TWO DEFECTS THIS FILE EXISTS TO MAKE IMPOSSIBLE, both of which produce a MORE
REASSURING answer than the truth, which is why neither would be noticed by inspection:

  1. SILENTLY RESOLVING AN AMBIGUOUS EDGE. An observed edge names the execution role the
     invocation assumed, because that is the granularity `/aws/bedrock/model-invocations`
     records. Roles are shared: measured 2026-11-02 in us-east-1, two AgentCore SDK roles
     hold three fleet agents each, so 6 of the 15 attributable agents sit behind a role
     that cannot distinguish them. Picking the first candidate would fabricate a dependency
     for one agent AND leave its two co-occupants looking retirement-safe. The fixtures
     here therefore use a THREE-occupant role, which crosses the `> 1` boundary
     `observed_attribution` branches on. A one-occupant fixture would pass against a
     mutant that always returns `unique`.

  2. TURNING A FAILED READ INTO "NO DEPENDENCIES". A model with an empty edge list means
     nothing until the reads behind it are known to have answered. "No dependents" is a
     safe-to-retire signal; "we could not look" is not, and acting on the second breaks
     production. `retirement_signal` is therefore computed from the measured FLAGS, and the
     cases below hold the edge count FIXED AT ZERO while flipping the flags - which is the
     only fixture shape that can tell the two apart.

A third property, less dramatic and still load-bearing: a declared edge's `invocations` is
None, never 0. A config edge makes no traffic claim at all, and a 0 there would read as
"declared but never used".
"""

from types import SimpleNamespace

import pytest

from models.govern_model_dependencies import (
    ATTRIB_AMBIGUOUS,
    ATTRIB_NO_FLEET_OCCUPANT,
    ATTRIB_UNIQUE,
    KIND_BEDROCK_AGENT,
    KIND_EXECUTION_ROLE,
    KIND_INFERENCE_PROFILE,
    KIND_KNOWLEDGE_BASE,
    PROV_ABSENT,
    PROV_DECLARED,
    PROV_OBSERVED,
    PROVENANCE_VALUES,
    RETIRE_HAS_DEPENDENTS,
    RETIRE_NONE_MEASURED,
    RETIRE_UNKNOWN,
    WorkloadRef,
)
from services.govern_model_dependencies_service import (
    MAX_UNAMBIGUOUS_OCCUPANTS,
    GovernModelDependenciesService,
    _to_bool,
    build_rows,
    declared_edge,
    observed_attribution,
    observed_edge,
    retirement_signal,
    role_name_from_arn,
    workloads_for_agents,
)

MODEL = "anthropic.claude-sonnet-5"
OTHER = "amazon.nova-pro-v1:0"

#: A role with THREE occupants, matching the two real shared AgentCore SDK roles. This is
#: the fixture that crosses `observed_attribution`'s `> MAX_UNAMBIGUOUS_OCCUPANTS` boundary.
SHARED_ROLE = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-shared"
SHARED_OCCUPANTS = ["agentcore-aaa", "agentcore-bbb", "agentcore-ccc"]

#: A role with exactly ONE occupant. Both fixtures are needed: one proves ambiguity is
#: reported, the other proves certainty still is.
SOLE_ROLE = "AvaAgentRuntime-sole"
SOLE_OCCUPANTS = ["agentcore-zzz"]

OBSERVED_METHOD = "logs-insights 720h modelId x identity.arn"


# ===========================================================================
# 1. The ambiguity boundary
# ===========================================================================


def test_three_occupants_is_ambiguous_not_a_pick():
    assert observed_attribution(SHARED_OCCUPANTS) == ATTRIB_AMBIGUOUS


def test_two_occupants_is_already_ambiguous():
    """The boundary is > 1, not >= 3. Two co-occupants are just as indistinguishable."""
    assert observed_attribution(SHARED_OCCUPANTS[:2]) == ATTRIB_AMBIGUOUS


def test_one_occupant_is_unique():
    assert observed_attribution(SOLE_OCCUPANTS) == ATTRIB_UNIQUE


def test_no_occupant_is_not_a_failure_and_not_an_absence_of_dependency():
    """An application Lambda or KB execution role is a REAL dependent, just not an agent.

    On the live estate `ai-trust-platform-api-lambda-role` carries 8,956 of the window's
    invocations and occupies no fleet agent. Calling that `unique` would attribute it to
    nothing; calling it a failure would hide the single largest dependent in the account.
    """
    assert observed_attribution([]) == ATTRIB_NO_FLEET_OCCUPANT


def test_the_fan_out_disclosure_reports_the_delegates_real_pool_size():
    """The worker count is IMPORTED from the walk that owns it, not restated.

    A hand-copied constant beside a delegate that later changed would be a fan-out
    disclosure that lies about the fan-out it exists to disclose.
    """
    from services.govern_agent_killswitch_service import _ARMABILITY_WORKERS
    from services.govern_model_dependencies_service import _ROLE_WORKERS

    assert _ROLE_WORKERS == _ARMABILITY_WORKERS
    assert _ROLE_WORKERS > 0, "a 0 would mean the import fell back to its failure value"


def test_boundary_constant_is_one():
    """Pinned so a change to the constant has to be deliberate, and so the fixtures above
    are demonstrably on both sides of it."""
    assert MAX_UNAMBIGUOUS_OCCUPANTS == 1
    assert len(SOLE_OCCUPANTS) == MAX_UNAMBIGUOUS_OCCUPANTS
    assert len(SHARED_OCCUPANTS) > MAX_UNAMBIGUOUS_OCCUPANTS


def test_ambiguous_edge_keeps_every_candidate_and_names_the_role():
    e = observed_edge(
        model_id=MODEL,
        role_name=SHARED_ROLE,
        occupants=SHARED_OCCUPANTS,
        invocations=9,
        window_hours=720,
        fleet_session=True,
        method=OBSERVED_METHOD,
    )
    assert e.attribution == ATTRIB_AMBIGUOUS
    assert e.ambiguous is True
    # Every candidate, not one of them. This is the assertion that fails when somebody
    # "simplifies" the edge to a single agent id.
    assert e.candidates == SHARED_OCCUPANTS
    assert e.candidate_count == 3
    # The edge's identity is the role - the thing the log actually recorded.
    assert e.dependent_kind == KIND_EXECUTION_ROLE
    assert e.dependent_id == SHARED_ROLE
    assert e.dependent_id not in SHARED_OCCUPANTS


def test_ambiguous_boolean_cannot_disagree_with_the_verdict():
    """`ambiguous` is derived from `attribution` in one place, so the boolean a surface
    filters on and the three-way an auditor reads always agree."""
    for occupants, expect in (
        ([], False),
        (SOLE_OCCUPANTS, False),
        (SHARED_OCCUPANTS[:2], True),
        (SHARED_OCCUPANTS, True),
    ):
        e = observed_edge(
            model_id=MODEL,
            role_name=SHARED_ROLE,
            occupants=occupants,
            invocations=1,
            window_hours=720,
            fleet_session=None,
            method=OBSERVED_METHOD,
        )
        assert e.ambiguous is expect
        assert (e.attribution == ATTRIB_AMBIGUOUS) is expect


def test_ambiguous_agents_are_counted_but_not_added_to_the_certain_bucket():
    row = build_rows(
        declared=[],
        observed=[
            observed_edge(
                model_id=MODEL, role_name=SHARED_ROLE, occupants=SHARED_OCCUPANTS,
                invocations=9, window_hours=720, fleet_session=False, method=OBSERVED_METHOD,
            ),
            observed_edge(
                model_id=MODEL, role_name=SOLE_ROLE, occupants=SOLE_OCCUPANTS,
                invocations=13, window_hours=720, fleet_session=False, method=OBSERVED_METHOD,
            ),
        ],
        population=[MODEL],
        declared_measured=True,
        observed_measured=True,
    )[0]
    assert row.agents_unique == 1
    assert row.agents_ambiguous == 3
    # 4, not 1: a surface that showed only `agents_unique` would under-report the blast
    # radius of retiring this model by three agents.
    assert row.agents_unique + row.agents_ambiguous == 4
    assert row.observed_invocations == 22


def test_an_agent_certain_on_one_edge_is_not_also_counted_uncertain():
    """The two buckets are DISJOINT. Without the subtraction one agent appears in both and
    the pair sums to more than the fleet."""
    row = build_rows(
        declared=[],
        observed=[
            observed_edge(
                model_id=MODEL, role_name=SOLE_ROLE, occupants=["agentcore-aaa"],
                invocations=5, window_hours=720, fleet_session=False, method=OBSERVED_METHOD,
            ),
            observed_edge(
                model_id=MODEL, role_name=SHARED_ROLE, occupants=SHARED_OCCUPANTS,
                invocations=9, window_hours=720, fleet_session=False, method=OBSERVED_METHOD,
            ),
        ],
        population=[MODEL],
        declared_measured=True,
        observed_measured=True,
    )[0]
    assert row.agents_unique == 1
    assert row.agents_ambiguous == 2


# ===========================================================================
# 2. A failed read is UNKNOWN, never "no dependencies"
# ===========================================================================


@pytest.mark.parametrize(
    "declared_measured, observed_measured, expect",
    [
        (True, True, RETIRE_NONE_MEASURED),
        (True, False, RETIRE_UNKNOWN),
        (False, True, RETIRE_UNKNOWN),
        (False, False, RETIRE_UNKNOWN),
    ],
)
def test_zero_edges_means_nothing_until_the_reads_answered(
    declared_measured, observed_measured, expect
):
    """The edge count is held at ZERO across all four cases, so only the flags can decide.

    That is the whole fixture design: a case with edges would return has_dependents
    regardless of the flags and would pass against a mutant that ignored them entirely.
    """
    signal, reason = retirement_signal(
        declared_count=0,
        observed_count=0,
        declared_measured=declared_measured,
        observed_measured=observed_measured,
    )
    assert signal == expect
    assert reason


def test_the_two_zero_edge_answers_are_distinguishable():
    """`no_dependents_measured` and `unknown` must never be the same string. One is a
    safe-to-retire signal and acting on the other breaks production."""
    assert RETIRE_NONE_MEASURED != RETIRE_UNKNOWN
    measured = retirement_signal(
        declared_count=0, observed_count=0, declared_measured=True, observed_measured=True
    )
    unread = retirement_signal(
        declared_count=0, observed_count=0, declared_measured=True, observed_measured=False
    )
    assert measured[0] != unread[0]
    assert "could not look" in unread[1]


def test_a_found_edge_stands_even_when_a_sibling_read_failed():
    """Asymmetric on purpose: a partial read can only ever UNDERSTATE dependency."""
    signal, _ = retirement_signal(
        declared_count=1, observed_count=0, declared_measured=True, observed_measured=False
    )
    assert signal == RETIRE_HAS_DEPENDENTS


def test_observed_invocations_is_none_when_unmeasured_never_zero():
    """Zero invocations is the most flattering available answer for a retirement review, so
    an unmeasured read must not be allowed to produce it."""
    unread = build_rows(
        declared=[], observed=[], population=[MODEL],
        declared_measured=True, observed_measured=False,
    )[0]
    assert unread.observed_invocations is None
    assert unread.retirement_signal == RETIRE_UNKNOWN

    measured = build_rows(
        declared=[], observed=[], population=[MODEL],
        declared_measured=True, observed_measured=True,
    )[0]
    assert measured.observed_invocations == 0
    assert measured.retirement_signal == RETIRE_NONE_MEASURED


# ===========================================================================
# 3. Provenance is a field, and `absent` is one of its three words
# ===========================================================================


def test_declared_edge_makes_no_traffic_claim():
    e = declared_edge(
        model_id=MODEL,
        dependent_kind=KIND_BEDROCK_AGENT,
        dependent_id="bedrock-ABC",
        dependent_name="soc-triage-agent",
        method="bedrock-agent:GetAgent.agent.foundationModel",
    )
    assert e.provenance == PROV_DECLARED
    # None, NOT 0. A 0 would read as "declared but never used", which GetAgent cannot say.
    assert e.invocations is None
    assert e.window_hours is None
    assert e.attribution is None
    assert e.ambiguous is False
    # The method names the API AND the field, so a reader never has to guess the source.
    assert "GetAgent" in e.method and "foundationModel" in e.method


def test_observed_edge_declares_its_window_and_predicate():
    e = observed_edge(
        model_id=MODEL, role_name=SOLE_ROLE, occupants=SOLE_OCCUPANTS,
        invocations=13, window_hours=720, fleet_session=True, method=OBSERVED_METHOD,
    )
    assert e.provenance == PROV_OBSERVED
    assert e.invocations == 13
    assert e.window_hours == 720
    assert e.fleet_session is True


def test_provenance_vocabulary_has_all_three_words():
    assert set(PROVENANCE_VALUES) == {PROV_DECLARED, PROV_OBSERVED, PROV_ABSENT}


def test_fleet_session_none_is_not_false():
    """Logs Insights omits the field when the assumed-role parse did not match. "We could
    not tell whether this was a fleet session" is not "it was not one"."""
    assert _to_bool(None) is None
    assert _to_bool("") is None
    assert _to_bool("0") is False
    assert _to_bool("1") is True


def test_agentcore_absence_is_published_as_a_class_fact():
    from services.govern_model_dependencies_service import _agentcore_absence

    a = _agentcore_absence(31)
    assert a.provenance == PROV_ABSENT
    assert a.declared_edges_found == 0
    assert a.population == 31
    # The reason must say there is NO FIELD, not that none was found - otherwise 31
    # runtimes read as 31 runtimes that use no model.
    assert "no model field" in a.reason
    assert "must not be synthesised" in a.reason


def test_absence_population_is_none_when_the_fleet_was_not_enumerated():
    from services.govern_model_dependencies_service import _agentcore_absence

    assert _agentcore_absence(None).population is None


# ===========================================================================
# 4. Keying, population and the join to the spine
# ===========================================================================


def test_rows_cover_the_whole_population_not_only_what_was_found():
    rows = build_rows(
        declared=[
            declared_edge(
                model_id=MODEL, dependent_kind=KIND_KNOWLEDGE_BASE, dependent_id="kb-1",
                dependent_name="regulatory-docs-kb", method="GetKnowledgeBase",
            )
        ],
        observed=[],
        population=[MODEL, OTHER, "meta.llama-unused"],
        declared_measured=True,
        observed_measured=True,
    )
    ids = [r.model_id for r in rows]
    assert ids == sorted([MODEL, OTHER, "meta.llama-unused"])
    byid = {r.model_id: r for r in rows}
    assert byid[MODEL].retirement_signal == RETIRE_HAS_DEPENDENTS
    # The models nothing depends on are the POINT of a retirement review, so they are rows.
    assert byid[OTHER].retirement_signal == RETIRE_NONE_MEASURED


def test_an_edge_to_a_model_the_population_does_not_hold_is_added_not_dropped():
    """A live dependency on a delisted model is exactly what a retirement review needs."""
    rows = build_rows(
        declared=[],
        observed=[
            observed_edge(
                model_id="anthropic.claude-retired", role_name=SOLE_ROLE,
                occupants=SOLE_OCCUPANTS, invocations=4, window_hours=720,
                fleet_session=False, method=OBSERVED_METHOD,
            )
        ],
        population=[MODEL],
        declared_measured=True,
        observed_measured=True,
    )
    assert {r.model_id for r in rows} == {MODEL, "anthropic.claude-retired"}
    retired = next(r for r in rows if r.model_id == "anthropic.claude-retired")
    assert retired.retirement_signal == RETIRE_HAS_DEPENDENTS


def test_declared_and_observed_edges_for_one_model_stay_in_separate_lists():
    row = build_rows(
        declared=[
            declared_edge(
                model_id=MODEL, dependent_kind=KIND_INFERENCE_PROFILE, dependent_id="p-1",
                dependent_name="ava-nist_csf_specialist", method="ListInferenceProfiles",
            )
        ],
        observed=[
            observed_edge(
                model_id=MODEL, role_name=SOLE_ROLE, occupants=SOLE_OCCUPANTS,
                invocations=13, window_hours=720, fleet_session=False, method=OBSERVED_METHOD,
            )
        ],
        population=[MODEL],
        declared_measured=True,
        observed_measured=True,
    )[0]
    assert row.declared_count == 1 and row.observed_count == 1
    assert all(e.provenance == PROV_DECLARED for e in row.declared_edges)
    assert all(e.provenance == PROV_OBSERVED for e in row.observed_edges)


# ===========================================================================
# 5. The workload chain
# ===========================================================================


def test_an_ambiguous_edge_carries_every_candidates_workload():
    """The traffic really came from one of the three, so every candidate's use case is a
    POSSIBLE workload. Narrowing to one would be the same fabrication the attribution
    refuses to make."""
    by_agent = {
        "agentcore-aaa": WorkloadRef(
            use_case_id="uc-1", use_case_name="GRC: Regulatory Framework Advisory",
            owner="owner-a", resolved=True, agents=1,
        ),
        "agentcore-bbb": WorkloadRef(
            use_case_id="uc-1", use_case_name="GRC: Regulatory Framework Advisory",
            owner="owner-a", resolved=True, agents=1,
        ),
        "agentcore-ccc": WorkloadRef(
            use_case_id="uc-2", use_case_name="GRC: AI Output Assurance",
            owner="owner-b", resolved=True, agents=1,
        ),
    }
    wl = workloads_for_agents(SHARED_OCCUPANTS, by_agent)
    assert [(w.use_case_id, w.agents) for w in wl] == [("uc-1", 2), ("uc-2", 1)]


def test_a_dangling_tag_is_kept_separate_from_a_resolved_one():
    """"Tagged to a use case the registry does not hold" is a finding, and a different one
    from "tagged and resolved". Merging them would hide the dangling reference."""
    by_agent = {
        "a1": WorkloadRef(use_case_id="uc-9", use_case_name="Real", resolved=True, agents=1),
        "a2": WorkloadRef(use_case_id="uc-9", use_case_name=None, resolved=False, agents=1),
    }
    wl = workloads_for_agents(["a1", "a2"], by_agent)
    assert len(wl) == 2
    assert {w.resolved for w in wl} == {True, False}
    unresolved = next(w for w in wl if w.resolved is False)
    assert unresolved.use_case_name is None


def test_resolved_is_tri_state_and_the_three_never_merge():
    """`resolved` carries three genuinely different facts about ONE use-case id, and the
    rollup must keep all three apart: resolved, measured-dangling, and registry-unreadable.
    Keying on truthiness instead of identity would fold the last two together, which is the
    conflation that produced 30 false dangling references on a live run."""
    by_agent = {
        "a1": WorkloadRef(use_case_id="uc-9", use_case_name="Real", resolved=True, agents=1),
        "a2": WorkloadRef(use_case_id="uc-9", use_case_name=None, resolved=False, agents=1),
        "a3": WorkloadRef(use_case_id="uc-9", use_case_name=None, resolved=None, agents=1),
    }
    wl = workloads_for_agents(["a1", "a2", "a3"], by_agent)
    assert len(wl) == 3
    assert sorted((w.resolved for w in wl), key=str) == [False, None, True]


def test_an_untagged_agent_contributes_no_workload_rather_than_a_blank_one():
    assert workloads_for_agents(["unknown-agent"], {}) == []


def test_the_row_level_union_also_keeps_a_dangling_tag_separate():
    """`_merge_workloads` is the SECOND place a dangling tag could be collapsed into the
    resolved row for the same use-case id. Both sites need the test: a mutation of this one
    survived while the per-agent rollup's test stayed green."""
    from services.govern_model_dependencies_service import _merge_workloads

    resolved = WorkloadRef(
        use_case_id="uc-9", use_case_name="GRC: AI Output Assurance", resolved=True, agents=2
    )
    dangling = WorkloadRef(use_case_id="uc-9", use_case_name=None, resolved=False, agents=1)
    merged = _merge_workloads(
        [
            declared_edge(
                model_id=MODEL, dependent_kind=KIND_BEDROCK_AGENT, dependent_id="bedrock-A",
                dependent_name="a", method="GetAgent", workloads=[resolved],
            )
        ],
        [
            observed_edge(
                model_id=MODEL, role_name=SOLE_ROLE, occupants=SOLE_OCCUPANTS, invocations=1,
                window_hours=720, fleet_session=None, method=OBSERVED_METHOD,
                workloads=[dangling],
            )
        ],
    )
    assert len(merged) == 2, "a dangling reference must not be absorbed into a resolved row"
    assert [(w.resolved, w.agents) for w in merged] == [(True, 2), (False, 1)]


def test_the_row_level_union_sums_agents_for_the_same_use_case():
    """The other side of the same boundary: two edges on ONE resolved use case must merge
    into one row with the counts summed, or a workload appears twice."""
    from services.govern_model_dependencies_service import _merge_workloads

    w = WorkloadRef(use_case_id="uc-1", use_case_name="GRC", resolved=True, agents=1)
    merged = _merge_workloads(
        [
            declared_edge(
                model_id=MODEL, dependent_kind=KIND_BEDROCK_AGENT, dependent_id="bedrock-A",
                dependent_name="a", method="GetAgent", workloads=[w],
            ),
            declared_edge(
                model_id=MODEL, dependent_kind=KIND_KNOWLEDGE_BASE, dependent_id="KB1",
                dependent_name="kb", method="GetKnowledgeBase", workloads=[w],
            ),
        ],
        [],
    )
    assert len(merged) == 1
    assert merged[0].agents == 2
    # The source WorkloadRef must not have been mutated in place by the merge.
    assert w.agents == 1


# ===========================================================================
# 6. Role-name join key
# ===========================================================================


@pytest.mark.parametrize(
    "arn, expect",
    [
        ("arn:aws:iam::000000000000:role/soc-agent-bedrock-role", "soc-agent-bedrock-role"),
        ("arn:aws:iam::000000000000:role/svc/path/Nested", "Nested"),
        ("", None),
        (None, None),
        ("arn:aws:iam::000000000000:user/not-a-role", None),
    ],
)
def test_role_name_from_arn(arn, expect):
    """None rather than a guess: a wrong role name attributes an edge to the wrong agent,
    which is worse than publishing no attribution."""
    assert role_name_from_arn(arn) == expect


# ===========================================================================
# 7. End to end over the service's join, with every AWS read faked
# ===========================================================================


def _svc_with(monkeypatch, *, observed_rows_measured=True, roles_measured=True,
              classic_measured=True, kb_measured=True, profiles_measured=True,
              population_measured=True, workloads_measured=True, registry_measured=True):
    svc = GovernModelDependenciesService(region="us-east-1")
    from services.govern_model_dependencies_service import _WorkloadReading

    def _wl():
        if not workloads_measured:
            return _WorkloadReading({}, False, False, None, None, None, None)
        if not registry_measured:
            # Tags READ, registry SILENT: resolved is None, and no dangling count.
            return _WorkloadReading(
                {
                    "agentcore-aaa": WorkloadRef(
                        use_case_id="uc-1", use_case_name=None, owner=None,
                        resolved=None, agents=1,
                    )
                },
                True, False, 38, 30, None, None,
            )
        return _WorkloadReading(
            {
                "agentcore-aaa": WorkloadRef(
                    use_case_id="uc-1", use_case_name="GRC: Regulatory Framework Advisory",
                    owner="owner-a", resolved=True, agents=1,
                )
            },
            True, True, 38, 30, 30, 0,
        )

    monkeypatch.setattr(svc, "_fetch_workloads", _wl)
    monkeypatch.setattr(
        svc, "_fetch_classic_agent_edges",
        lambda w: (
            [
                declared_edge(
                    model_id=OTHER, dependent_kind=KIND_BEDROCK_AGENT,
                    dependent_id="bedrock-CLASSIC1", dependent_name="soc-triage-agent",
                    method="bedrock-agent:GetAgent.agent.foundationModel",
                )
            ], True, 7, 7,
        ) if classic_measured else ([], False, 0, 0),
    )
    monkeypatch.setattr(
        svc, "_fetch_kb_edges",
        lambda: (
            [
                declared_edge(
                    model_id="amazon.titan-embed-text-v2:0",
                    dependent_kind=KIND_KNOWLEDGE_BASE, dependent_id="KB1",
                    dependent_name="regulatory-docs-kb", method="GetKnowledgeBase",
                )
            ], True, 6, 6,
        ) if kb_measured else ([], False, 0, 0),
    )
    monkeypatch.setattr(
        svc, "_fetch_profile_edges",
        lambda: ([], True, 16) if profiles_measured else ([], False, 0),
    )
    # THREE traffic rows, and each one crosses a boundary the code branches on:
    #   * SHARED_ROLE  -- three occupants, so `observed_attribution` must say ambiguous.
    #   * SOLE_ROLE    -- one occupant, and DELIBERATELY `agentcore-aaa`, who is also a
    #     SHARED_ROLE co-occupant. That overlap is the only fixture shape that exercises
    #     the `ambiguous -= unique` subtraction in the coverage rollup: with disjoint sets
    #     the subtraction is a no-op and a mutation that deletes it survives (it did).
    #   * the application Lambda role -- no fleet occupant at all, which is a real
    #     dependent and the largest one in the account.
    rows = [
        {"mid": f"us.{MODEL}", "_role": SHARED_ROLE, "fleet_session": "1", "invocations": "9"},
        {"mid": f"us.{OTHER}", "_role": SOLE_ROLE, "fleet_session": "1", "invocations": "5"},
        {"mid": f"us.{OTHER}", "_role": "ai-trust-platform-api-lambda-role",
         "fleet_session": "0", "invocations": "8956"},
    ]
    if observed_rows_measured:
        # 49 invocations carried no parseable assumed-role identity, matching the live
        # reading. Held non-zero so the FLOOR disclosure branch is exercised.
        svc._invocations_total = 9019
        svc._invocations_with_role = 8970

    monkeypatch.setattr(
        svc, "_fetch_observed_pairs",
        lambda: (rows, True) if observed_rows_measured else ([], False),
    )
    monkeypatch.setattr(
        svc, "_fetch_fleet_roles",
        lambda deadline: (
            {SHARED_ROLE: list(SHARED_OCCUPANTS), SOLE_ROLE: ["agentcore-aaa"]}, 38, 0, True
        )
        if roles_measured else ({}, 0, 0, False),
    )
    monkeypatch.setattr(
        svc, "_fetch_population",
        lambda: (
            [MODEL, OTHER, "amazon.titan-embed-text-v2:0", "meta.llama-unused"],
            {MODEL: "Claude Sonnet 5"}, True, "govern-model-onboarding-spine",
        ) if population_measured else ([], {}, False, "spine-unavailable"),
    )
    return svc


def test_end_to_end_publishes_the_ambiguity_and_the_denominators(monkeypatch):
    svc = _svc_with(monkeypatch)
    resp = svc._fetch_dependencies()

    assert resp.live is True
    assert resp.observed_measured is True
    byid = {r.model_id: r for r in resp.rows}

    # The regional `us.` prefix was stripped, so the edge joins to the spine's bare id.
    assert MODEL in byid, "observed edge must key on canonical_model_id"
    sonnet = byid[MODEL]
    assert sonnet.observed_count == 1
    edge = sonnet.observed_edges[0]
    assert edge.ambiguous is True
    assert edge.candidates == SHARED_OCCUPANTS
    assert sonnet.agents_ambiguous == 3
    assert sonnet.agents_unique == 0
    # And the workload chain reaches the ambiguous candidates.
    assert [w.use_case_id for w in sonnet.workloads] == ["uc-1"]

    # The unmatched role is an edge too, with a zero candidate count that is visibly zero.
    nova = byid[OTHER]
    unmatched = [e for e in nova.observed_edges if e.attribution == ATTRIB_NO_FLEET_OCCUPANT]
    assert len(unmatched) == 1
    assert unmatched[0].candidate_count == 0
    assert unmatched[0].invocations == 8956
    # Nova also has the classic agent's DECLARED edge, so both provenances coexist, and
    # `agentcore-aaa` is CERTAIN here while being merely possible on Claude Sonnet 5.
    assert nova.declared_count == 1
    assert nova.agents_unique == 2
    assert nova.agents_ambiguous == 0

    cov = resp.coverage
    assert cov.fleet_agents_total == 38
    # 2, not 3: `agentcore-aaa` is attributed with certainty on nova, so it is NOT also
    # counted as an uncertain attribution. Without that subtraction one agent sits in both
    # buckets and the pair over-reports the fleet's covered set.
    assert cov.fleet_agents_attributed_ambiguously == 2
    assert cov.fleet_agents_attributed_uniquely == 2
    assert cov.fleet_agents_with_model_edge == 4
    # The denominator half: 34 agents have NO measured model edge.
    assert cov.fleet_agents_without_model_edge == 34
    assert cov.observed_role_groups_matched_to_fleet == 2
    assert cov.observed_role_groups_unmatched == 1
    assert cov.observed_role_groups_total == 3
    assert cov.application_profiles_total == 16
    assert cov.knowledge_bases_total == 6
    assert cov.models_total == 4
    assert cov.models_with_any_edge == 3
    assert cov.models_without_any_edge == 1
    # The invocation denominator, and the 49 that cannot be joined to anything.
    assert cov.invocations_in_window == 9019
    assert cov.invocations_with_a_role == 8970
    assert cov.invocations_without_a_role == 49

    assert "AMBIGUOUS" in (resp.note or "")
    assert "of 38 fleet agents have a measured model edge" in (resp.note or "")
    assert "49 of 9019 invocations" in (resp.note or "")
    assert "FLOOR" in (resp.note or "")
    # The absent class is always published.
    assert [a.dependent_kind for a in resp.absent_declared_classes] == ["agentcore_runtime"]


def test_a_failed_observed_read_does_not_say_no_dependencies(monkeypatch):
    """THE defect this endpoint could most easily ship. With the traffic read dead, a model
    whose ONLY dependents are observed must read `unknown`, not `no_dependents_measured`."""
    svc = _svc_with(monkeypatch, observed_rows_measured=False)
    resp = svc._fetch_dependencies()

    assert resp.observed_measured is False
    byid = {r.model_id: r for r in resp.rows}
    sonnet = byid[MODEL]
    assert sonnet.observed_count == 0
    assert sonnet.observed_invocations is None, "a dead read must not produce a 0"
    assert sonnet.retirement_signal == RETIRE_UNKNOWN
    # Nothing in the response may claim a safe-to-retire model while the read is dead.
    assert all(r.retirement_signal != RETIRE_NONE_MEASURED for r in resp.rows)
    assert resp.window_hours is None
    assert resp.coverage.invocations_in_window is None
    assert resp.coverage.fleet_agents_with_model_edge is None
    assert "for want of a READ" in (resp.note or "")


def test_an_unreadable_role_map_makes_observed_edges_unknown_not_absent(monkeypatch):
    """The traffic rows arrived but nothing can be attributed against them. An
    unattributable pair cannot say whether a fleet agent is behind it, so the observed arm
    is unmeasured rather than a list of no-fleet-occupant edges."""
    svc = _svc_with(monkeypatch, roles_measured=False)
    resp = svc._fetch_dependencies()

    assert resp.observed_measured is False
    assert all(r.observed_count == 0 for r in resp.rows)
    assert all(r.retirement_signal != RETIRE_NONE_MEASURED for r in resp.rows)
    assert "could not be attributed" in (resp.note or "")


def test_one_silent_declared_read_blocks_the_retirement_shortlist(monkeypatch):
    """`declared_measured` is a strict conjunction of three reads. A model is only MEASURED
    to have no declared dependents when all three answered."""
    svc = _svc_with(monkeypatch, profiles_measured=False)
    resp = svc._fetch_dependencies()

    assert resp.profiles_measured is False
    unused = next(r for r in resp.rows if r.model_id == "meta.llama-unused")
    assert unused.retirement_signal == RETIRE_UNKNOWN
    assert "UNKNOWN rather than absent" in (resp.note or "")


def test_all_reads_answering_does_produce_a_retirement_shortlist(monkeypatch):
    """The other side of the same boundary. Without this the test above would pass against
    a mutant that returned `unknown` unconditionally."""
    svc = _svc_with(monkeypatch)
    resp = svc._fetch_dependencies()
    unused = next(r for r in resp.rows if r.model_id == "meta.llama-unused")
    assert unused.retirement_signal == RETIRE_NONE_MEASURED
    assert "measured to have no dependents" in (resp.note or "")


def test_a_dead_population_read_leaves_rows_a_floor(monkeypatch):
    svc = _svc_with(monkeypatch, population_measured=False)
    resp = svc._fetch_dependencies()
    assert resp.population_measured is False
    assert resp.coverage.models_total is None
    assert resp.coverage.models_without_any_edge is None
    # Only the models an edge named survive, which is strictly fewer than the population.
    assert "meta.llama-unused" not in {r.model_id for r in resp.rows}
    # The SPECIFIC consequence, not merely the word "FLOOR" - this response carries two
    # other FLOOR disclosures (unjoinable invocations, unmatched role groups), and a bare
    # substring match on it is satisfied by either of them. A mutation that deleted this
    # whole sentence survived against the looser assertion.
    assert "retirement shortlist is not computable" in (resp.note or "")


def test_the_role_walk_gets_its_full_budget_not_the_requests_leftovers(monkeypatch):
    """The fan-out deadline must start when the role walk starts.

    It was originally taken at the top of the request, before four AWS reads that take ~70s
    on the live estate, so the role walk received an ALREADY-EXPIRED budget: it enumerated
    nothing, `roles_measured` went False, and the observed arm degraded to UNKNOWN on
    EVERY call. The honest degrade worked perfectly and that is exactly what hid the bug —
    the surface said "we could not look" forever and nothing looked broken.

    Asserted as "the budget handed over is still in the future", which is the property,
    rather than as a timing, which would be a flake.
    """
    import time as _time

    from services.govern_model_dependencies_service import _ROLE_DEADLINE_S

    seen = {}
    svc = _svc_with(monkeypatch)

    def _roles(deadline):
        seen["remaining"] = deadline - _time.monotonic()
        return {SOLE_ROLE: ["agentcore-aaa"]}, 38, 0, True

    monkeypatch.setattr(svc, "_fetch_fleet_roles", _roles)
    svc._fetch_dependencies()
    assert seen["remaining"] > 0, "the role walk was handed an already-expired deadline"
    # Nearly the whole budget, not a sliver left over from the earlier reads.
    assert seen["remaining"] > _ROLE_DEADLINE_S * 0.9


def test_a_partial_role_walk_does_not_shrink_the_denominator(monkeypatch):
    """A partial read must never make coverage look BETTER.

    The execution-role walk stops paginating at its deadline. When its reach was used as
    the fleet denominator, a walk that reached 20 of 38 agents reported a 20-agent fleet —
    so "agents without a model edge" shrank in step and the surface looked more complete
    the worse the read had gone. The denominator is the fleet walk's count; the role walk's
    reach is published beside it, and the two disagreeing is the FLOOR signal.
    """
    svc = _svc_with(monkeypatch)
    # The role walk reached only 20 of the fleet's 38.
    monkeypatch.setattr(
        svc, "_fetch_fleet_roles",
        lambda deadline: (
            {SHARED_ROLE: list(SHARED_OCCUPANTS), SOLE_ROLE: ["agentcore-aaa"]}, 20, 0, True
        ),
    )
    cov = svc._fetch_dependencies().coverage
    assert cov.fleet_agents_total == 38, "the fleet walk's count, not the role walk's reach"
    assert cov.role_walk_agents_discovered == 20
    assert cov.fleet_agents_without_model_edge == 34
    note = svc._fetch_dependencies().note or ""
    assert "reached 20 of 38 agents" in note


def test_a_complete_role_walk_publishes_no_floor_warning(monkeypatch):
    """The other side of that comparison, so the test above cannot pass against a mutant
    that warned unconditionally."""
    svc = _svc_with(monkeypatch)
    cov = svc._fetch_dependencies().coverage
    assert cov.role_walk_agents_discovered == cov.fleet_agents_total == 38
    assert "may simply not have been walked" not in (svc._fetch_dependencies().note or "")


def test_an_unreadable_use_case_registry_is_not_30_dangling_references(monkeypatch):
    """THE defect a live run actually produced, before the tri-state existed.

    The prioritization table lives in a different region from the governed fleet. Pointed
    at the wrong one, its `Scan` returns `ResourceNotFoundException` — and the first version
    of this service reported all 30 tagged agents as DANGLING: a failed read rendered as 30
    governance findings, every one of them plausible.

    The fixture holds the TAG read successful and the REGISTRY read dead, which is the only
    combination that can tell the two apart. A fixture with both live, or both dead, passes
    against the conflated code.
    """
    svc = _svc_with(monkeypatch, registry_measured=False)
    resp = svc._fetch_dependencies()

    assert resp.workloads_measured is True, "the tag read DID answer"
    assert resp.workload_registry_measured is False
    cov = resp.coverage
    assert cov.workload_tagged_agents == 30, "the tag read is still a real measurement"
    # None, NOT 30, and None, NOT 0.
    assert cov.workload_dangling_agents is None
    assert cov.workload_resolved_agents is None

    byid = {r.model_id: r for r in resp.rows}
    wl = byid[MODEL].workloads
    assert len(wl) == 1
    assert wl[0].resolved is None, "None is not False: we could not look"
    assert wl[0].use_case_id == "uc-1", "the TAG itself was measured and is kept"
    assert wl[0].use_case_name is None
    assert "NO tag is called dangling" in (resp.note or "")


def test_a_readable_registry_does_report_a_real_dangling_count(monkeypatch):
    """The other side of the same boundary, so the test above cannot pass against a mutant
    that suppressed the dangling count unconditionally."""
    svc = _svc_with(monkeypatch)
    resp = svc._fetch_dependencies()
    assert resp.workload_registry_measured is True
    assert resp.coverage.workload_dangling_agents == 0
    assert resp.coverage.workload_resolved_agents == 30
    byid = {r.model_id: r for r in resp.rows}
    assert byid[MODEL].workloads[0].resolved is True
    assert byid[MODEL].workloads[0].use_case_name


def test_everything_dead_is_not_live(monkeypatch):
    svc = _svc_with(
        monkeypatch, observed_rows_measured=False, roles_measured=False,
        classic_measured=False, kb_measured=False, profiles_measured=False,
        population_measured=False, workloads_measured=False,
    )
    resp = svc._fetch_dependencies()
    assert resp.live is False
    assert resp.rows == []


def test_response_leaks_no_account_id(monkeypatch):
    """A 12-digit account id must not reach a response field. Checked over the whole
    serialised body, not only the fields that look risky."""
    import re

    svc = _svc_with(monkeypatch)
    body = svc._fetch_dependencies().model_dump_json()
    assert not re.search(r"(?<!\d)\d{12}(?!\d)", body)


# ===========================================================================
# 8. The declared reads, over fakes
# ===========================================================================


class _FakeBedrockAgent:
    def __init__(self, agents, fail_get=()):
        self._agents = agents
        self._fail_get = set(fail_get)

    def list_agents(self, **kw):
        return {"agentSummaries": [{"agentId": a["agentId"]} for a in self._agents]}

    def get_agent(self, agentId):
        if agentId in self._fail_get:
            raise BotoError()
        for a in self._agents:
            if a["agentId"] == agentId:
                return {"agent": a}
        raise KeyError(agentId)


class BotoError(Exception):
    """Stands in for a ClientError on the GetAgent path."""


def test_a_refused_get_agent_leaves_the_denominator_intact(monkeypatch):
    """A refused GetAgent is NOT a classic agent that declares no model. It stays in the
    denominator and out of the numerator, so the published pair is 1 of 2 rather than a
    quietly shrunken 1 of 1."""
    from botocore.exceptions import ClientError

    class _Agent(_FakeBedrockAgent):
        def get_agent(self, agentId):
            if agentId in self._fail_get:
                raise ClientError({"Error": {"Code": "AccessDeniedException"}}, "GetAgent")
            return super().get_agent(agentId)

    svc = GovernModelDependenciesService(region="us-east-1")
    monkeypatch.setattr(
        svc, "_bedrock_agent_client",
        lambda: _Agent(
            [
                {"agentId": "A1", "agentName": "ok", "foundationModel": f"us.{OTHER}"},
                {"agentId": "A2", "agentName": "denied", "foundationModel": f"us.{MODEL}"},
            ],
            fail_get=["A2"],
        ),
    )
    edges, measured, total, with_model = svc._fetch_classic_agent_edges({})
    assert measured is True
    assert total == 2
    assert with_model == 1
    assert [e.model_id for e in edges] == [OTHER]


def test_a_refused_list_agents_is_unmeasured_not_zero_agents(monkeypatch):
    from botocore.exceptions import ClientError

    class _Dead:
        def list_agents(self, **kw):
            raise ClientError({"Error": {"Code": "AccessDeniedException"}}, "ListAgents")

    svc = GovernModelDependenciesService(region="us-east-1")
    monkeypatch.setattr(svc, "_bedrock_agent_client", lambda: _Dead())
    edges, measured, total, with_model = svc._fetch_classic_agent_edges({})
    assert measured is False
    assert edges == [] and total == 0 and with_model == 0


def test_application_profiles_require_typeequals_and_dedupe_their_regions(monkeypatch):
    """Two properties in one fixture, both real on this estate:

      * `typeEquals="APPLICATION"` is passed. Omitting it returns only SYSTEM_DEFINED and
        makes all 16 application profiles invisible - a known trap in this repo.
      * one profile lists the SAME model once per routed region (3 on this estate), and all
        three reduce to one canonical id, so the app must appear as ONE dependency.
    """
    seen = {}

    class _Bedrock:
        def list_inference_profiles(self, **kw):
            seen.update(kw)
            return {
                "inferenceProfileSummaries": [
                    {
                        "inferenceProfileName": "ava-nist_csf_specialist-us-claude",
                        "inferenceProfileId": "ava-nist_csf_specialist",
                        "models": [
                            {"modelArn": f"arn:aws:bedrock:us-east-1::foundation-model/{MODEL}"},
                            {"modelArn": f"arn:aws:bedrock:us-east-2::foundation-model/{MODEL}"},
                            {"modelArn": f"arn:aws:bedrock:us-west-2::foundation-model/{MODEL}"},
                        ],
                    }
                ]
            }

    svc = GovernModelDependenciesService(region="us-east-1")
    monkeypatch.setattr(svc, "_bedrock_client", lambda: _Bedrock())
    edges, measured, total = svc._fetch_profile_edges()
    assert seen.get("typeEquals") == "APPLICATION"
    assert measured is True and total == 1
    assert len(edges) == 1, "three regional ARNs for one model are ONE app dependency"
    assert edges[0].model_id == MODEL
    assert edges[0].dependent_kind == KIND_INFERENCE_PROFILE
    assert "typeEquals is " in edges[0].method


def _fake_fleet(monkeypatch, agents, live=True):
    """Replace `GovernFleetService` so `_fetch_workloads`'s REAL body runs.

    The end-to-end tests above monkeypatch `_fetch_workloads` itself, which means they
    assert the behaviour of a fake. Three mutations of the real body survived against them
    for exactly that reason, so the registry tri-state needs this direct exercise.
    """
    import services.govern_fleet_service as fleet_mod

    class _Fleet:
        def __init__(self, region):
            pass

        def _fetch_all_agents(self):
            return agents, live, "fake", None

    monkeypatch.setattr(fleet_mod, "GovernFleetService", _Fleet)
    return GovernModelDependenciesService(region="us-east-1")


_AGENT_RESOLVED = {
    "id": "agentcore-aaa", "use_case_id": "uc-1",
    "use_case_name": "GRC: Regulatory Framework Advisory", "owner": "owner-a",
    "governance_declarations_live": True,
}
_AGENT_DANGLING = {
    "id": "agentcore-bbb", "use_case_id": "uc-nope", "use_case_name": None, "owner": None,
    "governance_declarations_live": True,
}


def test_fetch_workloads_reports_a_real_dangling_tag(monkeypatch):
    """Registry READABLE and the tag does not resolve: a genuine dangling reference."""
    svc = _fake_fleet(monkeypatch, [_AGENT_RESOLVED, _AGENT_DANGLING])
    wl = svc._fetch_workloads()
    assert wl.tags_measured is True and wl.registry_measured is True
    assert (wl.agents_total, wl.tagged, wl.resolved, wl.dangling) == (2, 2, 1, 1)
    assert wl.by_agent["agentcore-aaa"].resolved is True
    assert wl.by_agent["agentcore-bbb"].resolved is False


def test_fetch_workloads_calls_nothing_dangling_when_the_registry_is_unreadable(monkeypatch):
    """THE live defect, tested against the REAL function body.

    Same two agents, same tags, and the ONLY change is that the fleet service reports the
    prioritization registry as unreadable - which is what a wrong-region `Scan` produces.
    Every number that is a FINDING must become null, and `resolved` must become None
    rather than False, or a failed read is published as two governance findings.
    """
    agents = [
        {**_AGENT_RESOLVED, "governance_declarations_live": False},
        {**_AGENT_DANGLING, "governance_declarations_live": False},
    ]
    svc = _fake_fleet(monkeypatch, agents)
    wl = svc._fetch_workloads()
    assert wl.tags_measured is True, "the TAG read still answered"
    assert wl.registry_measured is False
    # The tag count survives; the two derived FINDINGS do not.
    assert wl.tagged == 2
    assert wl.resolved is None and wl.dangling is None
    for a in ("agentcore-aaa", "agentcore-bbb"):
        assert wl.by_agent[a].resolved is None, "None is not False"
        assert wl.by_agent[a].use_case_name is None
        assert wl.by_agent[a].owner is None
        # The tag id itself was measured and must be kept - it is evidence of intent.
        assert wl.by_agent[a].use_case_id


def test_fetch_workloads_degrades_when_the_fleet_walk_itself_is_not_live(monkeypatch):
    svc = _fake_fleet(monkeypatch, [_AGENT_RESOLVED], live=False)
    wl = svc._fetch_workloads()
    assert wl.tags_measured is False and wl.registry_measured is False
    assert wl.by_agent == {}
    assert wl.tagged is None and wl.resolved is None and wl.dangling is None


def test_fetch_workloads_skips_untagged_agents_without_inventing_a_use_case(monkeypatch):
    svc = _fake_fleet(
        monkeypatch,
        [_AGENT_RESOLVED, {"id": "agentcore-ccc", "governance_declarations_live": True}],
    )
    wl = svc._fetch_workloads()
    assert wl.agents_total == 2, "an untagged agent is still in the denominator"
    assert wl.tagged == 1
    assert "agentcore-ccc" not in wl.by_agent


def test_kb_edges_degrade_to_unmeasured_when_the_delegate_is_not_live(monkeypatch):
    svc = GovernModelDependenciesService(region="us-east-1")
    import services.govern_model_dependencies_service as mod

    class _NotLive:
        def __init__(self, region):
            pass

        def get_knowledge_bases(self):
            return SimpleNamespace(live=False, knowledge_bases=[])

    monkeypatch.setitem(
        __import__("sys").modules,
        "services.govern_knowledge_bases_service",
        SimpleNamespace(GovernKnowledgeBasesService=_NotLive),
    )
    edges, measured, total, with_model = svc._fetch_kb_edges()
    assert measured is False
    assert edges == [] and total == 0 and with_model == 0
    assert mod.LOG_GROUP == "/aws/bedrock/model-invocations"
