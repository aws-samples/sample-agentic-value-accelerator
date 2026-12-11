"""Every data-source probe must read the result key its AWS operation actually returns.

A wrong key here CANNOT RAISE. `response.get("items", [])` on a response with no `items`
member yields an empty list, so the probe degrades to a confident measured zero -
"reachable, 0 policy engines, found: false" - which is the one failure mode this module
exists to prevent. A hand-written stub does not catch it either, because a fixture tends
to use whatever key the code already reads.

Found live on 2026-10-23: `_p_agentcore_policies` read `items` where ListPolicyEngines
returns `policyEngines`, so the DataSourceIndicator tile for the ONE Cedar surface in this
estate that actually enforces anything - 1 engine ACTIVE, 2 policies at enforcementMode
ACTIVE - displayed as empty.

The trap is that `items` is CORRECT for its immediate neighbour: in
`bedrock-agentcore-control`, ListGateways and ListGatewayTargets both return `items`,
while ListPolicyEngines, ListMemories, ListWorkloadIdentities and ListAgentRuntimes each
return their own name. Copying the line above is how it happened.

Nothing here is hand-maintained. The expectations are DERIVED from `PROBE_SPECS` itself -
each spec already declares its `boto_service` and an `api` string of the form
`service:Operation` - and compared against the installed botocore service model. So a new
probe is covered the moment it is added, and the test fails on either kind of drift: a
typo in the probe, or AWS renaming a result member. It also validates the `api` strings,
which are the user-facing statement of what AVA calls.

No AWS call is made: only the service MODEL is read.
"""

import ast
import inspect
import re

import boto3
import pytest

from services import govern_data_source_probes as probes

#: `api` strings name the SERVICE as AWS documents it; a few differ from the boto3 client
#: id. Only aliases that genuinely differ belong here - an entry that merely restates the
#: name would hide a real mismatch.
SERVICE_ALIASES = {
    "bedrock-agentcore": "bedrock-agentcore-control",
    # ── THREE ADDED 2026-11-05, each of which had been SILENTLY SKIPPING its probe. ──
    #
    # Found by an audit of this file's failure path, not by reading it: an unresolvable
    # service hits `pytest.skip` at the parametrized test below, so a missing alias here
    # produced a PASSING run with the probe unchecked. Measured before the fix:
    # "55 passed, 3 skipped" with `access-analyzer`, `service-quotas-ai` and `resource-tags`
    # pinned by nothing at all.
    #
    # None of the three is an absent service — every one is in this botocore under a
    # different id, which is exactly the case this table exists for:
    "access-analyzer": "accessanalyzer",          # the `api` string hyphenates; boto3 does not
    "servicequotas": "service-quotas",            # and here it is the other way round
    "tag": "resourcegroupstaggingapi",            # the IAM prefix is `tag`, the client is not
}

#: Probes whose `.get()` key cannot be checked against a single output member, each for a
#: stated reason. Keeping the reason here is the point: an unexplained exemption is how a
#: pinning test quietly stops pinning.
NOT_A_SINGLE_MEMBER = {
    # Reaches into a nested shape or a sub-key rather than a top-level result member.
    "_p_bedrock_invocation_logs": "reads loggingConfig sub-members, not a list member",
    "_p_securityhub": "batch_get_account_status -> accounts[].  checked by its own test",
    "_p_aws_health": "organization-view shape differs by enablement",
    "_p_agentcore_registry": "agent-registry is not a public botocore service",
    "_p_cost_explorer": "ce get_cost_and_usage ResultsByTime is nested",
    "_p_cost_forecast": "ce get_cost_forecast has no list member",
    "_p_cost_anomalies": "ce get_anomalies AnomalyList is checked by the cost tests",
    "_p_cost_resources": "ce get_cost_and_usage_with_resources is nested",
    "_p_trusted_advisor": "support describe_trusted_advisor_checks is nested",
}


def _operation_for(spec) -> tuple[str, str] | None:
    """(boto3 service id, operation name) from the spec's own `api` declaration."""
    m = re.match(r"^([a-z0-9-]+):([A-Za-z]+)", spec.api or "")
    if not m:
        return None
    service, operation = m.group(1), m.group(2)
    return SERVICE_ALIASES.get(service, service), operation


def _get_keys(fn) -> list[str]:
    """String literals this probe passes to `.get(...)`, read from its own source."""
    src = inspect.getsource(fn)
    tree = ast.parse(re.sub(r"^\s+", "", src, count=1) if src.startswith(" ") else src)
    return [
        node.args[0].value
        for node in ast.walk(tree)
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "get"
        and node.args
        and isinstance(node.args[0], ast.Constant)
        and isinstance(node.args[0].value, str)
    ]


def _model(service, operation):
    client = boto3.client(
        service, region_name="us-east-1",
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )
    return client.meta.service_model.operation_model(operation)


def _all_members(shape, depth: int = 4, _seen: frozenset[str] = frozenset()) -> set[str]:
    """Every member name within `depth` levels of a shape's tree, not just the top level.

    A probe legitimately reaches into nested structures - `_p_inspector` reads
    `accounts[].state.status`, where `status` is real but is not a top-level member. A
    flat top-level check flags that as a bug, which it is not. Walking the tree keeps the
    check meaningful (`items` appears NOWHERE in ListPolicyEngines' tree) without the
    false positive.

    Two things this function learned the hard way:

    * The cycle guard keys on shape NAME, not `id()`. Botocore builds a NEW Shape object
      on every `.members` access, so an id-based `seen` set never matches and a
      self-referential shape recurses until RecursionError. Several AWS shapes are
      self-referential.
    * `depth` is bounded because an unbounded walk over a large service model took ~86s
      for the suite. No probe in this module reaches deeper than three levels, so four is
      slack without being slow.
    """
    if shape is None or depth <= 0:
        return set()
    name = getattr(shape, "name", None)
    if name and name in _seen:
        return set()
    seen = _seen | ({name} if name else frozenset())

    out: set[str] = set()
    members = getattr(shape, "members", None)
    if members:
        out |= set(members)
        for sub in members.values():
            out |= _all_members(sub, depth - 1, seen)
    for attr in ("member", "value"):                 # list shapes, map shapes
        sub = getattr(shape, attr, None)
        if sub is not None:
            out |= _all_members(sub, depth - 1, seen)
    return out


CHECKABLE = [
    s for s in probes.PROBE_SPECS
    if getattr(s.call, "__name__", "") not in NOT_A_SINGLE_MEMBER
    and _operation_for(s) is not None
]


#: Probes whose service genuinely is not in this botocore, each with the reason. A SKIP for
#: one of these is correct; a skip for anything else is a missing `SERVICE_ALIASES` entry.
#:
#: EMPTY ON PURPOSE, and that is the finding. Before 2026-11-05 three probes were skipping
#: here -- `access-analyzer`, `service-quotas-ai` and `resource-tags` -- and all three were
#: alias gaps rather than absent services. Adding the aliases took this file from
#: "55 passed, 3 skipped" to "58 passed", and all three keys turned out to be correct.
UNRESOLVABLE_SERVICES: dict[str, str] = {}


def test_every_checkable_probe_resolves_to_a_real_botocore_operation():
    """THE GATE ON THE SKIP PATH ITSELF.

    The parametrized test below calls `pytest.skip` when a service will not resolve, so a
    missing alias produced a GREEN run with that probe pinned by nothing. The file's own
    header already says it of the other exemption list -- "an unexplained exemption is how a
    pinning test quietly stops pinning" -- and the skip was precisely that, unexplained and
    uncounted.

    This asserts the population directly: every checkable probe resolves, except those named
    in `UNRESOLVABLE_SERVICES` with a reason. Both directions, so a stale entry fails too.
    """
    unresolved: dict[str, str] = {}
    for spec in CHECKABLE:
        service, operation = _operation_for(spec)
        try:
            _model(service, operation)
        except Exception as exc:  # noqa: BLE001 - the inability to resolve IS the finding
            unresolved[spec.source_id] = f"{service}:{operation} ({type(exc).__name__})"

    unexplained = {k: v for k, v in unresolved.items() if k not in UNRESOLVABLE_SERVICES}
    assert not unexplained, (
        "These probes do not resolve to a botocore operation, so the test below SKIPS them "
        "and their `.get()` keys are pinned by nothing:\n  "
        + "\n  ".join(f"{k}: {v}" for k, v in sorted(unexplained.items()))
        + "\n\nAlmost always this is a missing SERVICE_ALIASES entry rather than an absent "
        "service - check the boto3 client id against the `api` string. If the service really "
        "is not in this botocore, add it to UNRESOLVABLE_SERVICES with the reason."
    )

    stale = sorted(set(UNRESOLVABLE_SERVICES) - set(unresolved))
    assert not stale, (
        "These are listed as unresolvable but now resolve; delete them from "
        f"UNRESOLVABLE_SERVICES: {stale}"
    )


@pytest.mark.parametrize("spec", CHECKABLE, ids=lambda s: s.source_id)
def test_the_probe_reads_a_key_the_operation_actually_returns(spec):
    service, operation = _operation_for(spec)
    try:
        model = _model(service, operation)
    except Exception as exc:  # noqa: BLE001 - an unknown service/op IS the finding
        pytest.skip(f"{spec.source_id}: {service}:{operation} not in this botocore ({exc})")

    members = _all_members(model.output_shape)
    if not members:
        pytest.skip(f"{operation} declares no output shape")

    keys = _get_keys(spec.call)
    if not keys:
        pytest.skip(f"{spec.source_id} reads no literal .get() key")

    for key in keys:
        assert key in members, (
            f"{spec.source_id} ({spec.call.__name__}) reads '{key}', which appears "
            f"NOWHERE in {operation}'s output shape tree. A wrong key does NOT raise - "
            f"it yields [] and publishes a measured zero."
        )


def test_policy_engines_specifically_does_not_read_items():
    """The regression. `items` is right for ListGateways next door and wrong here."""
    keys = _get_keys(probes._p_agentcore_policies)
    assert "items" not in keys
    assert "policyEngines" in keys


def test_gateways_really_does_read_items():
    """Guards the over-correction: do not "fix" the neighbour that was always right."""
    assert "items" in _get_keys(probes._p_agentcore_gateways)


def test_the_agentcore_list_operations_do_not_share_one_result_key():
    """Why this file exists. If AWS ever unifies them, this fails and the comment in the
    probe module should be simplified rather than left misleading."""
    keys = {}
    for op in ("ListGateways", "ListPolicyEngines", "ListMemories",
               "ListWorkloadIdentities", "ListAgentRuntimes"):
        model = _model("bedrock-agentcore-control", op)
        keys[op] = [m for m in model.output_shape.members if m != "nextToken"]
    assert keys["ListGateways"] == ["items"]
    assert keys["ListPolicyEngines"] == ["policyEngines"]
    assert len({tuple(v) for v in keys.values()}) > 1, "result keys are no longer distinct"


def test_the_exemption_list_names_only_real_probes():
    """An exemption for a probe that no longer exists silently shrinks the coverage."""
    live = {getattr(s.call, "__name__", "") for s in probes.PROBE_SPECS}
    stale = set(NOT_A_SINGLE_MEMBER) - live
    assert not stale, f"exemptions name probes that no longer exist: {sorted(stale)}"


def test_coverage_is_not_vacuous():
    """The parametrisation is derived, so a refactor that empties it must fail loudly
    rather than reporting a green run over nothing."""
    assert len(CHECKABLE) >= 25, (
        f"only {len(CHECKABLE)} of {len(probes.PROBE_SPECS)} probes are being checked; "
        f"either PROBE_SPECS shrank or _operation_for stopped parsing the api strings"
    )
