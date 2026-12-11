"""The caller-rule store: a missing table is NO RULES, a denied read is UNKNOWN.

THE DISTINCTION THIS FILE DEFENDS, and it is the same one `core/use_case_scope` and
`_ava_profile_names` exist for:

    table does not exist   ->  []    the feature was never provisioned. A MEASUREMENT.
    table exists, empty    ->  []    same answer, same confidence.
    read denied / errored  ->  None  we could not look. Attribution is UNKNOWN.

`classify_caller` turns `None` into `MAP_UNREADABLE` and `[]` into `MAP_UNMAPPED`, which a
surface renders differently, so collapsing them publishes "nobody claims this caller" over
an estate we failed to evaluate.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from botocore.exceptions import ClientError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core import aws_clients  # noqa: E402
from core.caller_rule_store import (  # noqa: E402
    MAX_PATTERN_LEN,
    MAX_RULES,
    RULE_PK,
    _item_to_rule,
    load_rules,
    put_rule,
    validate_rule,
)

REGION = "us-east-2"
TABLE = "fsi-control-plane-govern-caller-rules"


class FakeTable:
    def __init__(self, items=None, error_code=None):
        self.items, self.error_code = items or [], error_code
        self.last_kwargs = None

    def query(self, **kw):
        self.last_kwargs = kw
        if self.error_code:
            raise ClientError({"Error": {"Code": self.error_code, "Message": "x"}}, "Query")
        return {"Items": self.items}


def wire(monkeypatch, table):
    class Res:
        def Table(self, name):  # noqa: N802
            return table
    monkeypatch.setattr(aws_clients, "resource", lambda *a, **k: Res())
    return table


# ───────────────────────── the three outcomes ─────────────────────────


def test_a_MISSING_table_is_the_empty_rule_set_not_a_failed_read(monkeypatch):
    """Terraform has not applied. The customer has no rules; that is a fact, not an error.

    Returning None here would make every estate that has not run Terraform report its
    whole Bedrock spend as UNKNOWN-attribution rather than unattributed.
    """
    wire(monkeypatch, FakeTable(error_code="ResourceNotFoundException"))
    rules, note = load_rules(REGION, TABLE)
    assert rules == [], "a missing table means no rules exist"
    assert rules is not None
    assert "no caller-rule store is provisioned" in note


def test_a_PROVISIONED_but_empty_table_is_also_the_empty_rule_set(monkeypatch):
    wire(monkeypatch, FakeTable(items=[]))
    rules, note = load_rules(REGION, TABLE)
    assert rules == []
    assert note == "", "nothing to say, so say nothing"


def test_a_DENIED_read_is_None_so_attribution_reads_UNKNOWN(monkeypatch):
    """Crosses the branch: the table is there and we could not look at it."""
    wire(monkeypatch, FakeTable(error_code="AccessDeniedException"))
    rules, note = load_rules(REGION, TABLE)
    assert rules is None, "a failed read is not an empty rule set"
    assert "could not be read" in note
    assert "AccessDenied" in note, "name the reason so an operator can fix it"


def test_an_unexpected_client_error_is_also_None(monkeypatch):
    wire(monkeypatch, FakeTable(error_code="ThrottlingException"))
    rules, _ = load_rules(REGION, TABLE)
    assert rules is None


def test_a_TRANSPORT_failure_is_also_None_not_an_empty_set(monkeypatch):
    """`BotoCoreError` is a different except arm from `ClientError`, and nothing crossed it.

    Found by mutation: replacing that arm's `return None` with `return []` left the whole
    suite green, because every fake raised a `ClientError`. A connection failure is the
    MOST likely real cause here -- this host has spent whole sessions with exhausted
    sockets, where `EndpointConnectionError` is exactly what comes back -- so the arm that
    handles it must not be the one that quietly says "you have no rules".
    """
    from botocore.exceptions import EndpointConnectionError

    class Unreachable:
        def query(self, **kw):
            raise EndpointConnectionError(endpoint_url="https://dynamodb.us-east-2.amazonaws.com")

    wire(monkeypatch, Unreachable())
    rules, note = load_rules(REGION, TABLE)
    assert rules is None, "a transport failure is not an empty rule set"
    assert "could not be read" in note


def test_no_configured_table_name_is_None_not_an_empty_set(monkeypatch):
    """An unset table name means we have no idea what the rules are -- different from
    knowing there are none."""
    rules, note = load_rules(REGION, "")
    assert rules is None
    assert "no caller-rule table is configured" in note


def test_it_queries_the_single_rule_partition(monkeypatch):
    t = wire(monkeypatch, FakeTable(items=[]))
    load_rules(REGION, TABLE)
    assert t.last_kwargs["ExpressionAttributeValues"] == {":pk": RULE_PK}


# ───────────────────────── row parsing ─────────────────────────


def test_a_usable_row_becomes_a_rule():
    r = _item_to_rule({"pattern": "checkout", "use_case_id": "uc-checkout",
                       "specificity": "5", "label": "prod"})
    assert r is not None
    assert (r.pattern, r.use_case_id, r.specificity, r.label) == ("checkout", "uc-checkout", 5, "prod")


@pytest.mark.parametrize("item,why", [
    ({"use_case_id": "x"}, "no pattern"),
    ({"pattern": "x"}, "no use case id"),
    ({"pattern": "  ", "use_case_id": "x"}, "blank pattern"),
    ({"pattern": "x", "use_case_id": "   "}, "blank use case id"),
    ({"pattern": "([unclosed", "use_case_id": "x"}, "uncompilable regex"),
    ({"pattern": "a" * (MAX_PATTERN_LEN + 1), "use_case_id": "x"}, "over the length cap"),
])
def test_an_unusable_row_is_rejected_rather_than_half_loaded(item, why):
    assert _item_to_rule(item) is None, why


def test_a_bad_specificity_falls_back_rather_than_crashing():
    r = _item_to_rule({"pattern": "x", "use_case_id": "y", "specificity": "not-a-number"})
    assert r is not None and r.specificity == 1


def test_ONE_BAD_ROW_DOES_NOT_TAKE_THE_WHOLE_SET_DOWN_and_is_counted(monkeypatch):
    """A typo must not escalate into an estate-wide UNKNOWN -- and must not vanish either.

    A stored row that cannot compile is a row the operator BELIEVES is in force, so they
    would think a caller is attributed when it is not. The good rule still loads and the
    bad one is named in the note.
    """
    wire(monkeypatch, FakeTable(items=[
        {"pattern": "([unclosed", "use_case_id": "broken"},
        {"pattern": "checkout", "use_case_id": "uc-checkout"},
    ]))
    rules, note = load_rules(REGION, TABLE)
    assert rules is not None
    assert len(rules) == 1
    assert rules[0].use_case_id == "uc-checkout"
    assert "1 stored caller rule(s) are malformed" in note
    assert "NOT in force" in note
    assert "unattributed" in note, "say what the consequence is, not just the count"


# ───────────────────────── write-time validation ─────────────────────────


def test_a_valid_rule_is_accepted():
    assert validate_rule("ai-trust-production-workload", "uc-checkout", 5) is None


@pytest.mark.parametrize("pattern", [".*", ".+", "^.*$", "^.+$", ".", "(.*)"])
def test_A_PATTERN_THAT_MATCHES_EVERYTHING_IS_REFUSED(pattern):
    """THE MOST DAMAGING RULE SOMEONE COULD STORE, and it is a legal regex.

    `.*` would claim every caller on the estate for one use case -- including the human IAM
    user that is 97.1% of this account's apportioned spend, and AVA's own platform tooling.
    A rule that cannot be wrong is not a rule. Refusing it at write time costs nothing;
    honouring it silently reassigns the entire bill.
    """
    err = validate_rule(pattern, "uc-anything", 5)
    assert err is not None
    assert "every caller" in err
    assert "Narrow it" in err, "refusing must come with the remedy"


@pytest.mark.parametrize("pattern,use_case,spec,fragment", [
    ("", "uc-x", 1, "pattern is required"),
    ("   ", "uc-x", 1, "pattern is required"),
    ("x", "", 1, "use_case_id is required"),
    ("([unclosed", "uc-x", 1, "not a valid regular expression"),
    ("a" * (MAX_PATTERN_LEN + 1), "uc-x", 1, "characters or fewer"),
    ("x", "uc-x", -1, "between 0 and 1000"),
    ("x", "uc-x", 10_000, "between 0 and 1000"),
])
def test_an_invalid_rule_is_refused_with_a_reason(pattern, use_case, spec, fragment):
    err = validate_rule(pattern, use_case, spec)
    assert err is not None, f"{pattern!r} should have been refused"
    assert fragment in err


# ───────────────────────── writing and deleting ─────────────────────────


class FakeWritableTable(FakeTable):
    def __init__(self, items=None, error_code=None, write_error=None):
        super().__init__(items, error_code)
        self.written, self.deleted, self.write_error = [], [], write_error

    def put_item(self, **kw):
        if self.write_error:
            raise ClientError({"Error": {"Code": self.write_error, "Message": "x"}}, "PutItem")
        self.written.append(kw["Item"])
        return {}

    def delete_item(self, **kw):
        self.deleted.append(kw["Key"])
        return {}


def test_a_rule_with_NO_AUTHOR_is_refused_rather_than_stored_as_unknown(monkeypatch):
    """THE DEFECT THIS REPO HAS ALREADY SHIPPED ONCE, in the opposite direction.

    A previous write stored `set_by: "unknown"` and produced a row nobody could correct,
    because nothing identified who set it. A rule REASSIGNS REAL MONEY between use cases,
    so an unattributable one is worse than an absent one -- it looks like a decision
    somebody made. The route therefore calls `audit_actor(..., default="")` instead of its
    usual `"unknown"`, and this refuses the empty result.
    """
    from core.caller_rule_store import put_rule

    t = wire(monkeypatch, FakeWritableTable(items=[]))
    for author in ("", "   ", None):
        written, msg = put_rule(REGION, TABLE, "r1", "checkout", "uc-x", 5, "", author or "")
        assert written is False, f"author {author!r} should be refused"
        assert "set_by is required" in msg
    assert t.written == [], "nothing may reach the table"


def test_a_valid_rule_is_written_with_its_author_and_keys(monkeypatch):
    from core.caller_rule_store import put_rule

    t = wire(monkeypatch, FakeWritableTable(items=[]))
    written, msg = put_rule(REGION, TABLE, "r1", "checkout", "uc-x", 5, "prod", "gs@example.com")
    assert written is True and "stored" in msg
    item = t.written[0]
    assert item["pk"] == RULE_PK and item["sk"] == "r1"
    assert item["pattern"] == "checkout" and item["use_case_id"] == "uc-x"
    assert item["specificity"] == 5
    assert item["set_by"] == "gs@example.com", "the author is recorded, not defaulted"


def test_validation_runs_BEFORE_the_write_so_a_bad_rule_never_lands(monkeypatch):
    """A rule that cannot compile, or that claims every caller, must not reach storage --
    otherwise `load_rules` has to report it as malformed forever after."""
    from core.caller_rule_store import put_rule

    t = wire(monkeypatch, FakeWritableTable(items=[]))
    for pattern in ("([unclosed", ".*", ""):
        written, _ = put_rule(REGION, TABLE, "r1", pattern, "uc-x", 5, "", "a@example.com")
        assert written is False, pattern
    assert t.written == []


def test_a_write_is_REFUSED_when_the_existing_set_could_not_be_read(monkeypatch):
    """Appending to a rule set we cannot read means we cannot tell the operator what is now
    in force -- the exact state this module exists to avoid publishing. It also risks
    silently exceeding the cap."""
    from core.caller_rule_store import put_rule

    t = wire(monkeypatch, FakeWritableTable(error_code="AccessDeniedException"))
    written, msg = put_rule(REGION, TABLE, "r1", "checkout", "uc-x", 5, "", "a@example.com")
    assert written is False
    assert "could not be read" in msg
    assert t.written == []


def test_the_rule_CAP_is_enforced_on_WRITE_not_on_read(monkeypatch):
    """A reader that truncated would silently stop claiming callers it used to claim, with
    no symptom on the surface. So the limit is refused at the door, with the reason."""
    from core.caller_rule_store import put_rule

    full = [{"pattern": f"p{i}", "use_case_id": "uc-x"} for i in range(MAX_RULES)]
    t = wire(monkeypatch, FakeWritableTable(items=full))
    written, msg = put_rule(REGION, TABLE, "new", "checkout", "uc-x", 5, "", "a@example.com")
    assert written is False
    assert str(MAX_RULES) in msg
    assert "multiplier on request cost" in msg, "say WHY the cap exists"
    assert t.written == []


def test_a_write_failure_is_reported_as_not_written(monkeypatch):
    from core.caller_rule_store import put_rule

    wire(monkeypatch, FakeWritableTable(items=[], write_error="ThrottlingException"))
    written, msg = put_rule(REGION, TABLE, "r1", "checkout", "uc-x", 5, "", "a@example.com")
    assert written is False
    assert "could not be written" in msg


def test_deleting_reports_NO_LONGER_PRESENT_rather_than_claiming_a_deletion(monkeypatch):
    """DynamoDB deletes are idempotent, so removing a row that was never there succeeds.
    Reporting that as "deleted" would let a no-op read as having removed something."""
    from core.caller_rule_store import delete_rule

    t = wire(monkeypatch, FakeWritableTable(items=[]))
    deleted, msg = delete_rule(REGION, TABLE, "r1")
    assert deleted is True
    assert "no longer present" in msg
    assert "deleted" not in msg
    assert t.deleted == [{"pk": RULE_PK, "sk": "r1"}]


def test_an_unconfigured_table_refuses_both_write_and_delete():
    from core.caller_rule_store import delete_rule, put_rule

    w, wm = put_rule(REGION, "", "r1", "checkout", "uc-x", 5, "", "a@example.com")
    d, dm = delete_rule(REGION, "", "r1")
    assert (w, d) == (False, False)
    assert "no caller-rule table is configured" in wm
    assert "no caller-rule table is configured" in dm


def test_the_caps_are_stated_as_latency_guards_not_arbitrary_limits():
    """`classify_caller` runs EVERY pattern against EVERY caller, so the rule count is a
    multiplier on request cost: 682 callers x 200 rules is 136,400 regex searches."""
    assert MAX_RULES == 200
    assert MAX_PATTERN_LEN == 200


# ═══════════════════════════════════════════════════════════════════════════════
# claims_overhead / declared_kind: stored, defaulted RESTRICTIVELY, validated on write
# ═══════════════════════════════════════════════════════════════════════════════
#
# Both were honoured by the store and the classifier from the day they were added while NO
# API COULD SET THEM -- the capability existed and was unreachable. These pin the round
# trip so that cannot recur silently.


def test_an_absent_flag_reads_as_the_RESTRICTIVE_default():
    """A rule written before these fields existed must not gain new powers.

    Absent `claims_overhead` must read False, not True: otherwise every pre-existing rule
    would silently acquire the right to claim overhead the moment the field was introduced.
    Absent `declared_kind` must read None, so no pre-existing rule starts reclassifying
    callers.
    """
    r = _item_to_rule({"pattern": "x", "use_case_id": "uc-a"})
    assert r is not None
    assert r.claims_overhead is False, "absent must mean no, never yes"
    assert r.declared_kind is None


def test_both_fields_round_trip_from_a_stored_item():
    r = _item_to_rule({
        "pattern": "x", "use_case_id": "uc-a",
        "claims_overhead": True, "declared_kind": "human",
    })
    assert r is not None
    assert r.claims_overhead is True
    assert r.declared_kind == "human"


def test_an_unrecognised_declared_kind_is_REFUSED_AT_WRITE_not_silently_stored(monkeypatch):
    """A typo must fail where the operator can see it, not at read time.

    resolve_principal_kind already IGNORES an unknown kind at runtime, which is the right
    behaviour -- a typo must not become truth. But accepting the write leaves a stored rule
    that does nothing, with no way to find out why. So the write is refused and the valid
    kinds are named.
    """
    class Writable(FakeTable):
        def __init__(self):
            super().__init__(items=[])
            self.put_calls = []

        def put_item(self, **kw):
            self.put_calls.append(kw)
            return {}

    t = Writable()
    wire(monkeypatch, t)
    written, message = put_rule(
        region=REGION, table_name=TABLE, rule_id="r1", pattern="x",
        use_case_id="uc-a", specificity=1, label="", set_by="someone@example.com",
        declared_kind="humann",
    )
    assert written is False, "a declaration that cannot be honoured must not be stored"
    assert "humann" in message and "not a principal kind" in message, message
    assert "human" in message, "the message must NAME the valid kinds, not just refuse"
    assert t.put_calls == [], "nothing may reach DynamoDB on a refused write"


def test_a_valid_declared_kind_is_accepted_and_only_written_when_set(monkeypatch):
    """And the attribute is omitted entirely when unset, so the restrictive read governs."""
    class Writable(FakeTable):
        def __init__(self):
            super().__init__(items=[])
            self.put_calls = []

        def put_item(self, **kw):
            self.put_calls.append(kw)
            return {}

    t = Writable()
    wire(monkeypatch, t)
    written, _ = put_rule(
        region=REGION, table_name=TABLE, rule_id="r1", pattern="x",
        use_case_id="uc-a", specificity=1, label="", set_by="someone@example.com",
        declared_kind="human", claims_overhead=True,
    )
    assert written is True
    item = t.put_calls[0]["Item"]
    assert item["declared_kind"] == "human"
    assert item["claims_overhead"] is True

    # An ordinary rule stores NEITHER attribute, so the read-path default is what applies.
    t2 = Writable()
    wire(monkeypatch, t2)
    put_rule(
        region=REGION, table_name=TABLE, rule_id="r2", pattern="y",
        use_case_id="uc-b", specificity=1, label="", set_by="someone@example.com",
    )
    plain = t2.put_calls[0]["Item"]
    assert "declared_kind" not in plain and "claims_overhead" not in plain, (
        f"an ordinary rule must store no new attributes: {sorted(plain)}"
    )
