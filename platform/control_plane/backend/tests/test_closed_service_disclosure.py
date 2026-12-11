"""A service AWS has closed must not read as merely unconfigured.

THE DISTINCTION THIS DEFENDS. `connected_empty` means "reachable, 0 records", which
invites an operator to go and create one. For three services in this registry that is
impossible: AWS has closed them to accounts without prior usage. "Empty because nobody
configured it" is a gap somebody could close; "empty because AWS will not let anyone
start" is a permanent fact about AWS. They render identically without disclosure and they
imply opposite actions.

WHY THE PROBE CANNOT DETECT IT, which is why the field is declarative. The list call
succeeds and returns zero -- the closure only bites on CREATE -- so no exception reaches
`_classify_exception`. Measured 2026-11-19 by attempting each create:

    bedrock:CreateAgent                     "Bedrock Agents is in Maintenance Mode..."
    cloudtrail:CreateEventDataStore         "CloudTrail Lake is no longer accepting new
                                             customers."
    sagemaker:CreateDataQualityJobDefinition "This operation is in maintenance mode and is
                                             not available to new customers."

A DECLARATIVE FIELD THAT NOTHING CHECKS IS THE HAND-MAINTAINED-LIST TRAP this repo keeps
paying for, so these tests assert the PROPERTY (every closure is disclosed wherever it is
published) rather than pinning a list of three names. Adding a fourth closed service only
needs the field set; nothing here has to be edited.
"""
from __future__ import annotations

import pytest

from services import govern_data_source_probes as probes


def _specs():
    return list(probes.PROBE_SPECS)


def test_the_registry_is_non_trivial():
    """Guards the gate: a registry that stopped resolving must not read as agreement."""
    assert len(_specs()) > 40, (
        f"only {len(_specs())} probe specs found; the population has stopped resolving "
        f"and every assertion below is vacuous."
    )


def test_at_least_one_closure_is_declared():
    """If this fails, the field has been silently dropped from every spec.

    Pinned deliberately: the whole mechanism could be deleted and every other test here
    would still pass vacuously, because they are all "for each closed spec..." loops over
    an empty set. That is the vacuous-accounting-identity failure this repo has hit before.
    """
    declared = [s for s in _specs() if s.closed_to_new_accounts]
    assert declared, (
        "no probe declares closed_to_new_accounts. Three services were measured as closed "
        "to new accounts on 2026-11-19 (Bedrock Agents, CloudTrail Lake, SageMaker Model "
        "Monitor); if the field is now empty everywhere, either the mechanism was removed "
        "or AWS reopened all three -- and the second is worth confirming before deleting."
    )


@pytest.mark.parametrize("spec", [s for s in probes.PROBE_SPECS if s.closed_to_new_accounts],
                         ids=lambda s: s.source_id)
def test_a_closed_service_says_why_and_says_it_is_permanent(spec):
    reason = spec.closed_to_new_accounts
    assert len(reason) > 40, (
        f"{spec.source_id}: the reason is too short to be useful to a reader -- it has to "
        f"explain that the zero is permanent, not just flag a boolean."
    )
    # The reason must attribute the closure to AWS. Without that, a reader cannot tell
    # whether WE failed to configure something or AWS declined to allow it.
    assert "AWS" in reason, (
        f"{spec.source_id}: the reason must name AWS as the party that closed the "
        f"service, or it reads as our own omission: {reason!r}"
    )


def test_the_reason_is_published_in_the_result_not_just_held_in_the_spec():
    """The field only matters if it reaches a caller.

    A reason held in a dataclass and never serialised is documentation, not disclosure.
    This drives the real `run_probe` assembly with a stubbed call so the published dict is
    the thing under test -- no AWS, no network.
    """
    closed = [s for s in _specs() if s.closed_to_new_accounts]
    spec = closed[0]

    empty_reading = probes.ProbeReading(found=False, exact_count=0, unit="things")
    stub = probes.ProbeSpec(
        source_id=spec.source_id, group=spec.group, label=spec.label, api=spec.api,
        boto_service=spec.boto_service, region_kind=spec.region_kind,
        call=lambda _c: empty_reading,
        closed_to_new_accounts=spec.closed_to_new_accounts,
    )
    # Neutralise the client build: the stub never touches it.
    original = probes._client
    try:
        probes._client = lambda *_a, **_k: object()
        result = probes.run_probe(stub)
    finally:
        probes._client = original

    assert result["closed_to_new_accounts"] == spec.closed_to_new_accounts, (
        "the closure reason must be its own field in the published result, so a consumer "
        "can branch on truthiness instead of keeping its own list of closed services."
    )
    assert spec.closed_to_new_accounts in (result["detail"] or ""), (
        "the reason must ALSO be appended to `detail`, because that is the field "
        "DataSourceIndicator renders today -- a surface that has not been taught the new "
        "field would otherwise still show a bare 'reachable, 0 X'."
    )
    assert result["remediation"] == "service-closed", (
        "remediation must not stay 'none' (which reads as nothing to do) nor become "
        "'enable-service' (which would send someone to enable a service AWS has closed)."
    )


def test_a_closure_note_never_overwrites_a_real_failure():
    """If the call itself broke, THAT is the finding; a closure note would bury it."""
    closed = [s for s in _specs() if s.closed_to_new_accounts][0]

    def _boom(_c):
        raise RuntimeError("the actual problem")

    stub = probes.ProbeSpec(
        source_id=closed.source_id, group=closed.group, label=closed.label,
        api=closed.api, boto_service=closed.boto_service,
        region_kind=closed.region_kind, call=_boom,
        closed_to_new_accounts=closed.closed_to_new_accounts,
    )
    original = probes._client
    try:
        probes._client = lambda *_a, **_k: object()
        result = probes.run_probe(stub)
    finally:
        probes._client = original

    assert result["status"] not in (probes.STATUS_CONNECTED,
                                    probes.STATUS_CONNECTED_EMPTY)
    assert result["remediation"] != "service-closed", (
        "a failing probe must keep its own remediation; labelling it 'service-closed' "
        "would explain away a real error as an AWS policy decision."
    )
