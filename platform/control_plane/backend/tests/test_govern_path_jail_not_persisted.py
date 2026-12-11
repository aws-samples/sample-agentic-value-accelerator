"""The path jail rule store is process memory, and every response that carries a rule says so.

THE DEFECT UNDER TEST
---------------------
`api/routes/govern_path_jail.py` keeps custom rules in a MODULE-LEVEL list
(`_custom_rules`). `POST /govern/path-jail/rules` appended to it and returned the new rule
with a 200 and no qualification at all, so:

  * a rule an operator creates is gone after a restart — and worse than gone, the list
    reverts to three hardcoded example rules, so the UI then shows rules nobody in the
    deployment created while the operator's own rule has vanished;
  * with more than one worker process each worker holds a different list, so a rule
    created through one worker is invisible to a request served by another, and
    `GET /rules` legitimately returns different answers to identical requests;
  * `PUT` on a default rule mutates `rule.enabled` in process memory, so disabling a
    built-in protection pattern silently re-enables itself on restart.

This is a security control's configuration, which is what makes the silence costly: an
operator who adds a pattern to block a sensitive path has every reason to believe they
changed the jail, and the echoed rule is exactly the confirmation that belief needs.

THE PRECEDENT BEING FOLLOWED
----------------------------
`services/govern_compliance_evidence_service.py` / `models/govern_compliance_evidence.py`
declare `persisted: False` plus a note on every response derived from their in-memory
evidence store, with the field hardcoded rather than computed so that adding a cache can
never make it read True. These tests pin the same shape here.

NOT in scope: making the store durable. A `persisted: True` that is not backed by a table
is the defect inverted.
"""

import asyncio

import pytest

from api.routes.govern_path_jail import (
    RULES_NOT_PERSISTED_NOTE,
    PathJailRule,
    PathJailRuleCreate,
    PathJailRuleUpdate,
    PatternType,
    RuleScope,
    _custom_rules,
    _default_rules,
    create_rule,
    delete_rule,
    get_harness_overrides,
    get_rule,
    list_rules,
    update_rule,
)


@pytest.fixture
def clean_store():
    """Restore both module-level rule lists, and the default rules' mutable state.

    `_custom_rules` and `_default_rules` are module-level, so a test that creates a rule
    or toggles a default leaks into every later test in the session. The default rules are
    also mutated in place by `update_rule`, so their `enabled` / `updated_at` have to be
    put back, not just the list contents.
    """
    custom_before = list(_custom_rules)
    defaults_before = [(r.enabled, r.updated_at) for r in _default_rules]
    try:
        yield
    finally:
        _custom_rules[:] = custom_before
        for rule, (enabled, updated_at) in zip(_default_rules, defaults_before):
            rule.enabled = enabled
            rule.updated_at = updated_at


def _create(pattern: str = "**/not-durable-test*") -> PathJailRule:
    return asyncio.run(
        create_rule(
            PathJailRuleCreate(
                pattern=pattern,
                pattern_type=PatternType.GLOB,
                description="Created by a test; the store is in-process",
                scope=RuleScope.GLOBAL,
                harness_types=[],
                enabled=True,
            ),
            _=None,
        )
    )


# ---------------------------------------------------------------------------
# The note itself
# ---------------------------------------------------------------------------

def test_the_note_states_the_three_consequences():
    """Prose, but load-bearing prose: this string is the whole disclosure for a human
    reader, and each clause answers a question a `persisted: false` alone does not."""
    note = RULES_NOT_PERSISTED_NOTE.lower()
    assert "process memory" in note        # where it lives
    assert "restart" in note               # consequence 1
    assert "worker" in note                # consequence 2: per-replica divergence
    assert "default" in note               # consequence 3: a toggled default reverts
    # And it must not overstate in the other direction: the rules ARE enforced in-process.
    assert "enforced" in note


# ---------------------------------------------------------------------------
# Writes: create / update / delete
# ---------------------------------------------------------------------------

def test_creating_a_rule_declares_it_is_not_persisted(clean_store):
    """The load-bearing case. A 200 on POST /rules is the moment an operator concludes
    the jail is configured."""
    rule = _create()
    assert rule.persisted is False
    assert rule.note == RULES_NOT_PERSISTED_NOTE


def test_a_created_rule_really_is_only_in_the_module_list(clean_store):
    """Pins WHY the declaration is true, so the declaration cannot drift from reality: the
    rule is reachable only because this list holds it."""
    before = len(_custom_rules)
    rule = _create()
    assert len(_custom_rules) == before + 1
    assert any(r.id == rule.id for r in _custom_rules)
    # Simulating a restart is exactly "drop the list", which is the point.
    _custom_rules[:] = [r for r in _custom_rules if r.id != rule.id]
    with pytest.raises(Exception):
        asyncio.run(get_rule(rule.id, _=None))


def test_the_note_is_not_written_into_the_stored_rule(clean_store):
    """`create_rule` returns a `model_copy`, so the stored object stays clean. Otherwise
    one rule in every later list response would carry the note while its siblings carried
    None, which reads as a per-rule property rather than a store-wide one."""
    rule = _create()
    stored = next(r for r in _custom_rules if r.id == rule.id)
    assert stored.note is None
    assert stored.persisted is False


def test_updating_a_custom_rule_declares_it_is_not_persisted(clean_store):
    rule = _create()
    updated = asyncio.run(
        update_rule(rule.id, PathJailRuleUpdate(description="edited"), _=None)
    )
    assert updated.persisted is False
    assert updated.note == RULES_NOT_PERSISTED_NOTE


def test_disabling_a_default_rule_declares_it_is_not_persisted(clean_store):
    """The quietest arm, and a security-relevant one: turning OFF a built-in pattern that
    blocks credentials reverts on restart, so a deployment can believe a pattern is
    permanently disabled when it is disabled only for this process."""
    target = _default_rules[0].id
    updated = asyncio.run(
        update_rule(target, PathJailRuleUpdate(enabled=False), _=None)
    )
    assert updated.enabled is False
    assert updated.persisted is False
    assert updated.note == RULES_NOT_PERSISTED_NOTE


def test_a_default_toggle_does_not_leak_the_note_into_the_store(clean_store):
    target = _default_rules[0].id
    asyncio.run(update_rule(target, PathJailRuleUpdate(enabled=False), _=None))
    stored = next(r for r in _default_rules if r.id == target)
    assert stored.note is None


def test_deleting_a_rule_declares_the_deletion_is_not_persisted(clean_store):
    """A delete is no more durable than a create: the three hardcoded example rules
    reappear on restart even after being deleted."""
    rule = _create()
    result = asyncio.run(delete_rule(rule.id, _=None))
    assert result["status"] == "deleted"
    assert result["persisted"] is False
    assert result["note"] == RULES_NOT_PERSISTED_NOTE


# ---------------------------------------------------------------------------
# Reads
# ---------------------------------------------------------------------------

def test_listing_rules_declares_non_persistence(clean_store):
    """`custom_count` in particular reads as a count of operator-created rules that are
    still there."""
    resp = asyncio.run(list_rules(include_disabled=False, _=None))
    assert resp.persisted is False
    assert resp.note == RULES_NOT_PERSISTED_NOTE


def test_harness_overrides_declare_non_persistence(clean_store):
    """Same response model, a second route onto the same list. A declaration that only one
    of two readers of a store carries is a declaration a consumer can miss."""
    resp = asyncio.run(get_harness_overrides("claude-code", _=None))
    assert resp.persisted is False
    assert resp.note == RULES_NOT_PERSISTED_NOTE


def test_every_listed_rule_carries_the_persisted_field(clean_store):
    """Including the built-ins. A default rule's existence survives a restart because it is
    declared in code, but its `enabled` state does not — so False is the honest value for
    the whole set, and a per-rule True would be a subtler version of the original claim."""
    _create()
    resp = asyncio.run(list_rules(include_disabled=True, _=None))
    assert resp.rules, "expected the default rule set at minimum"
    assert all(r.persisted is False for r in resp.rules)


def test_persisted_is_hardcoded_false_and_not_derived_from_the_store(clean_store):
    """Per the precedent: a COMPUTED value would read as True the day someone adds a cache,
    which is not the same as durability. No store state may flip it."""
    _custom_rules[:] = []
    assert asyncio.run(list_rules(_=None)).persisted is False
    _create("**/a*")
    _create("**/b*")
    assert asyncio.run(list_rules(_=None)).persisted is False


def test_a_single_rule_read_still_declares_non_persistence(clean_store):
    """GET /rules/{id} returns a bare rule, so the field on the rule is the only carrier."""
    rule = _create()
    fetched = asyncio.run(get_rule(rule.id, _=None))
    assert fetched.persisted is False


# ---------------------------------------------------------------------------
# The declaration must not be mistaken for the control being fictional
# ---------------------------------------------------------------------------

def test_rules_are_still_enforced_while_the_process_lives(clean_store):
    """`persisted: False` says EPHEMERAL, not INERT. A reader who concluded the jail does
    nothing would be as wrong as one who concluded it was durable — the distinction the
    note's "enforced for the life of this process" clause exists to keep."""
    from api.routes.govern_path_jail import _test_path_against_rules

    _create("**/ephemeral-but-enforced/**")
    result = _test_path_against_rules("src/ephemeral-but-enforced/x.txt")
    assert result.would_be_blocked is True
    assert any("ephemeral-but-enforced" in r.pattern for r in result.matching_rules)
