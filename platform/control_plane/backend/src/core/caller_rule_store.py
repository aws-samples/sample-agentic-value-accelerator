"""Persistence for customer-editable caller attribution rules.

══════════════════════════════════════════════════════════════════════════════════════════
THE ONE DISTINCTION THIS MODULE EXISTS TO PROTECT
══════════════════════════════════════════════════════════════════════════════════════════

    table does not exist      ->  []    the feature was never provisioned, so there are
                                        NO RULES. That is a MEASUREMENT of an empty set.
    table exists, is empty    ->  []    same answer, same confidence.
    read DENIED or errored    ->  None  we could not look. Attribution is UNKNOWN.

`classify_caller` already branches on exactly this: `None` yields `MAP_UNREADABLE` and an
empty list yields `MAP_UNMAPPED`, and those are different claims a surface renders
differently. Returning `[]` on a failed read would publish "nobody claims this caller" over
an estate we failed to evaluate -- the same defect as a DENIED tag read counted as an
untagged agent in `core/use_case_scope`, and the same one found at the
`_ava_profile_names` seam on 2026-11-17 where returning `[]` on failure made
`MAP_UNREADABLE` unreachable from the service at all.

A MISSING TABLE IS DELIBERATELY NOT AN ERROR. `fsi-control-plane-govern-caller-rules` is
provisioned by Terraform and will not exist until that applies, and a customer who never
writes a rule should see "no rules configured" rather than a red banner. So
`ResourceNotFoundException` is the ONE exception mapped to the empty set; every other
failure is `None`.

══════════════════════════════════════════════════════════════════════════════════════════
WHAT A RULE IS WORTH ON A REAL ESTATE, STATED SO NOBODY OVER-INVESTS
══════════════════════════════════════════════════════════════════════════════════════════

Measured 2026-11-18 across both spend regions: of $2,273.82 apportioned Bedrock spend,
**$1.65 (0.1%)** sat in a principal KIND a use-case rule may legitimately claim. 97.1% was
one human IAM user; the rest was evaluation jobs, AVA's own platform tooling and a Bedrock
console role. This store is correct for a customer estate with real workloads. It will
honestly stay near-empty here, and `by_kind` on the attribution response is what makes
that visible instead of presenting 677 callers as a mapping backlog.
"""
from __future__ import annotations

import logging
from typing import Dict, List, NamedTuple, Optional, Tuple

from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.caller_attribution import CallerRule

logger = logging.getLogger(__name__)

#: Partition key for every rule row. One partition keeps `query` cheap and ordered, and
#: the rule count here is operator-scale (tens), not machine-scale.
RULE_PK = "caller-rule"

#: Hard cap on stored rules. `classify_caller` compiles and runs EVERY pattern against
#: EVERY caller, so this is O(rules x callers) -- 682 callers x 500 rules is 341,000 regex
#: searches on one request. The cap is a latency guard, not a product limit, and it is
#: enforced on WRITE so a reader never has to truncate (a truncated rule set would silently
#: stop claiming callers it used to claim, with no symptom).
MAX_RULES = 200

#: Longest accepted pattern. A customer-entered regex is untrusted input; an unbounded one
#: is a denial-of-service against our own request path.
MAX_PATTERN_LEN = 200


def _table(region: str, table_name: str):
    return aws_clients.resource("dynamodb", region).Table(table_name)


class CallerRuleRead(NamedTuple):
    """One read of the rule store, with WHETHER THE STORE EXISTS as a measured field.

    `provisioned` IS TRI-STATE AND THAT IS THE POINT. It used to be derivable only by
    substring-matching `note` from outside this module, which meant a correctness-bearing
    boolean rested on prose - reword the note and the flag silently flipped. Measured
    2026-12-01, that was one wording change away from rendering "the rule store is
    provisioned and empty" over a table that does not exist.

      * True  - the query SUCCEEDED, so the table is there.
      * False - MEASURED absent: DynamoDB said `ResourceNotFoundException`.
      * None  - UNKNOWN, because nothing was read (no table configured, or the read failed).
                Never collapse this to False: "no rules can exist" and "we could not find
                out whether any exist" are opposite claims to a reviewer.
    """

    rules: Optional[List[CallerRule]]
    note: str
    provisioned: Optional[bool]


def read_rules(region: str, table_name: str) -> CallerRuleRead:
    """-> CallerRuleRead. `rules is None` means THE READ FAILED, never "no rules".

    See the module docstring: a missing table is the empty set, a denied read is None.
    Prefer this over `load_rules` in any caller that needs to say whether the store EXISTS;
    `load_rules` is the two-value wrapper kept for callers that only need the rules.
    """
    if not table_name:
        # Nothing was read, so provisioned-ness is UNKNOWN rather than False.
        return CallerRuleRead(
            None, "no caller-rule table is configured for this deployment", None
        )
    try:
        resp = _table(region, table_name).query(
            KeyConditionExpression="pk = :pk",
            ExpressionAttributeValues={":pk": RULE_PK},
        )
    except ClientError as e:
        code = (e.response.get("Error") or {}).get("Code", "")
        if code == "ResourceNotFoundException":
            # NOT an error. The feature is simply not provisioned yet, which is a
            # measurement of an empty rule set rather than a failure to read one.
            return CallerRuleRead(
                [], "no caller-rule store is provisioned, so no custom rules exist", False
            )
        logger.warning("caller-rule store unreadable in %s/%s: %s", region, table_name, e)
        return CallerRuleRead(
            None, f"the caller-rule store could not be read ({code or 'ClientError'})", None
        )
    except (BotoCoreError, ValueError) as e:
        logger.warning("caller-rule store unreadable: %s", e)
        return CallerRuleRead(None, "the caller-rule store could not be read", None)

    rules: List[CallerRule] = []
    skipped = 0
    for item in resp.get("Items", []) or []:
        rule = _item_to_rule(item)
        if rule is None:
            skipped += 1
            continue
        rules.append(rule)

    # SILENT WHEN THERE IS NOTHING TO SAY. An earlier version always returned
    # "N custom caller rule(s) loaded", which pushed a line into the response note on
    # every clean read -- and a note that always speaks is a note nobody reads. The note is
    # reserved for things an operator should act on; the rule COUNT is derivable from the
    # rules themselves.
    if skipped:
        # NAMED, not dropped silently. A row that cannot be parsed is a row an operator
        # believes is in force, so its absence has to be visible.
        return CallerRuleRead(
            rules,
            (
                f"{skipped} stored caller rule(s) are malformed and are NOT in force, so any "
                f"caller they were meant to claim is unattributed"
            ),
            True,
        )
    # The query succeeded, so the table EXISTS. That is a measurement, independent of
    # whether it holds any rows - "provisioned and empty" and "not provisioned" are the two
    # states this field exists to keep apart.
    return CallerRuleRead(rules, "", True)


def load_rules(region: str, table_name: str) -> Tuple[Optional[List[CallerRule]], str]:
    """-> (rules, note). The two-value view of `read_rules`, for callers that need only these.

    KEPT AS A WRAPPER RATHER THAN WIDENED IN PLACE. Three call sites unpack this as a pair
    and one of them RETURNS it onward, so widening the tuple would have changed a contract
    two modules away from the defect being fixed. A caller that needs provisioned-ness calls
    `read_rules` directly.
    """
    read = read_rules(region, table_name)
    return read.rules, read.note


def _item_to_rule(item: Dict) -> Optional[CallerRule]:
    """One stored row -> a CallerRule, or None when the row is unusable.

    Returns None rather than raising: one bad row must not make the whole rule set
    unreadable, because that would turn a typo into an estate-wide UNKNOWN.
    """
    pattern = (item.get("pattern") or "").strip()
    use_case_id = (item.get("use_case_id") or "").strip()
    if not pattern or not use_case_id:
        return None
    if len(pattern) > MAX_PATTERN_LEN:
        return None
    try:
        specificity = int(item.get("specificity") or 1)
    except (TypeError, ValueError):
        specificity = 1
    rule = CallerRule(
        pattern=pattern,
        use_case_id=use_case_id,
        label=(item.get("label") or "").strip(),
        specificity=specificity,
        # Absent means False. A stored rule written before this field existed must not
        # suddenly gain the power to claim overhead, so the default is the restrictive one
        # -- an unset attribute reads as "did not opt in", never as "opted in".
        claims_overhead=bool(item.get("claims_overhead") or False),
        # Absent means "do not override", so a pre-existing rule cannot start
        # reclassifying callers. An unrecognised value is refused downstream by
        # resolve_principal_kind rather than here, so the rule still loads and only its
        # declaration is ignored -- a typo must not delete a working use-case mapping.
        declared_kind=(item.get("declared_kind") or None),
    )
    # An unparseable pattern is rejected HERE as well as being inert in
    # `classify_caller`, so a stored rule that can never match is reported as malformed
    # rather than sitting in the set looking active.
    if rule.compiled() is None:
        return None
    return rule


def put_rule(
    region: str,
    table_name: str,
    rule_id: str,
    pattern: str,
    use_case_id: str,
    specificity: int,
    label: str,
    set_by: str,
    claims_overhead: bool = False,
    declared_kind: Optional[str] = None,
) -> Tuple[bool, str]:
    """Store one rule. -> (written, message). Validates BEFORE writing.

    `set_by` IS REQUIRED AND IS NEVER DEFAULTED. A rule reassigns real money between use
    cases, so "who decided this" is part of the record -- and this repo has already shipped
    the opposite: a write that stored `set_by: "unknown"` produced a row nobody could
    correct because nothing identified its author. An empty author is refused here rather
    than written as a placeholder.

    ENFORCES `MAX_RULES` ON WRITE, not on read. A reader that truncated would silently stop
    claiming callers it used to claim, with no symptom on the surface.
    """
    if not table_name:
        return False, "no caller-rule table is configured for this deployment"
    if not (set_by or "").strip():
        return False, "set_by is required: a rule that reassigns spend must record who set it"
    # Validated AT WRITE TIME, not only honoured-or-ignored at read time. An unrecognised
    # kind is already ignored by resolve_principal_kind -- which is the right runtime
    # behaviour, since a typo must not become truth -- but silently accepting the write
    # leaves an operator with a stored rule that does nothing and no way to know why.
    # Refuse here and name the valid kinds.
    if declared_kind:
        from core.caller_attribution import KIND_META
        if declared_kind not in KIND_META:
            return False, (
                f"declared_kind {declared_kind!r} is not a principal kind this system "
                f"recognises. Valid kinds: {', '.join(sorted(KIND_META))}. The rule was "
                "NOT stored - a declaration that cannot be honoured would sit in the set "
                "looking active."
            )

    err = validate_rule(pattern, use_case_id, specificity)
    if err:
        return False, err
    if not (rule_id or "").strip():
        return False, "rule_id is required"

    existing, _note = load_rules(region, table_name)
    if existing is None:
        # Refuse rather than write blind. Appending to a rule set we could not read risks
        # exceeding the cap and, worse, means we cannot tell the operator what is now in
        # force -- which is the state this whole module is built to avoid publishing.
        return False, "the existing rule set could not be read, so a new rule was not written"
    if len(existing) >= MAX_RULES:
        return False, (
            f"the rule limit of {MAX_RULES} is reached. Every pattern is evaluated against "
            f"every caller, so the count is a multiplier on request cost -- delete a rule "
            f"before adding one."
        )

    try:
        _table(region, table_name).put_item(Item={
            "pk": RULE_PK,
            "sk": rule_id.strip(),
            "pattern": pattern.strip(),
            "use_case_id": use_case_id.strip(),
            "specificity": int(specificity),
            "label": (label or "").strip(),
            "set_by": set_by.strip(),
            # Written only when True, so an ordinary rule stores no attribute at all
            # and the read path's restrictive default governs it.
            **({"claims_overhead": True} if claims_overhead else {}),
            **({"declared_kind": declared_kind} if declared_kind else {}),
        })
    except (ClientError, BotoCoreError, ValueError) as e:
        logger.warning("caller-rule write failed: %s", e)
        return False, f"the rule could not be written ({type(e).__name__})"
    return True, f"rule {rule_id.strip()!r} stored"


def delete_rule(region: str, table_name: str, rule_id: str) -> Tuple[bool, str]:
    """Remove one rule. -> (deleted, message).

    Idempotent by DynamoDB's semantics: deleting a row that is not there succeeds. That is
    reported honestly as "no longer present" rather than as a deletion, so an operator
    cannot read a no-op as having removed something that was never there.
    """
    if not table_name:
        return False, "no caller-rule table is configured for this deployment"
    if not (rule_id or "").strip():
        return False, "rule_id is required"
    try:
        _table(region, table_name).delete_item(
            Key={"pk": RULE_PK, "sk": rule_id.strip()},
            ReturnValues="ALL_OLD",
        )
    except (ClientError, BotoCoreError, ValueError) as e:
        logger.warning("caller-rule delete failed: %s", e)
        return False, f"the rule could not be deleted ({type(e).__name__})"
    return True, f"rule {rule_id.strip()!r} is no longer present"


def validate_rule(pattern: str, use_case_id: str, specificity: int) -> Optional[str]:
    """-> an error string, or None when the rule is acceptable. Pure; no AWS.

    REJECTS A PATTERN THAT MATCHES EVERYTHING. `.*` compiles, is a legitimate regex, and
    would claim every caller on the estate for one use case -- including the human IAM user
    that is 97.1% of this account's spend. A rule that cannot be wrong is not a rule, so
    the cost of refusing it is far lower than the cost of honouring it.
    """
    pattern = (pattern or "").strip()
    use_case_id = (use_case_id or "").strip()
    if not pattern:
        return "pattern is required"
    if len(pattern) > MAX_PATTERN_LEN:
        return f"pattern must be {MAX_PATTERN_LEN} characters or fewer"
    if not use_case_id:
        return "use_case_id is required"
    if pattern in {".*", ".+", "^.*$", "^.+$", ".", "(.*)"}:
        return (
            "a pattern that matches every caller would claim the whole estate for one use "
            "case, including human and platform-tooling principals. Narrow it to a role or "
            "session name."
        )
    try:
        CallerRule(pattern=pattern, use_case_id=use_case_id).compiled()
    except Exception:  # noqa: BLE001
        return "pattern is not a valid regular expression"
    if CallerRule(pattern=pattern, use_case_id=use_case_id).compiled() is None:
        return "pattern is not a valid regular expression"
    if not isinstance(specificity, int) or not (0 <= specificity <= 1000):
        return "specificity must be an integer between 0 and 1000"
    return None
