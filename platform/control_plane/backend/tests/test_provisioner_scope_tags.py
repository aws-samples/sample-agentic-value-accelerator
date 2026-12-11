"""The two `CreateAgentRuntime` call sites tag at creation, or write nothing at all.

WHY THIS FILE EXISTS
--------------------
`DeploymentService._tag_runtime_with_use_case` was the only place that bound a runtime
to its registered use case, and it is a POST-CREATION call on the deploy path. Two other
sites mint AgentCore runtimes - `provisioners/kb_provisioner.py` and
`provisioners/datalake_provisioner.py` - and neither passed a tag. A runtime created
there is discovered by the Govern fleet read and reported as shadow A.I., because an
untagged runtime IS the shadow-A.I. finding. Tagging some creation paths and not others
produces a partially-attributable fleet, which is harder to reason about than none: the
coverage number moves for reasons that have nothing to do with governance.

THE TWO HALVES, AND WHY BOTH ARE ASSERTED
-----------------------------------------
Every test here comes in a pair, because each half fails in a different direction:

  PRESENCE  a declared use case reaches `create_agent_runtime(tags=...)`. Without this,
            the grant and the plumbing can both be wrong and nothing notices.
  ABSENCE   an UNDECLARED use case writes NO `tags` key at all - not `tags={}`, and
            emphatically not a key with an empty or guessed value. A runtime carrying
            `ava:use-case-id=""` looks BOUND to every reader and binds to nothing, which
            is the one outcome worse than being untagged. `scope_tags` refuses to invent
            an id, and the API rejects an empty map, so the kwarg must be omitted.

NO TEST HERE REACHES AWS
------------------------
Both provisioners build their clients through `core.aws_clients` and their `__init__`
calls `sts.get_caller_identity()`. So `aws_clients` is patched ON THE PROVISIONER MODULE
for construction AND for the call. Patching `<module>.boto3` would not intercept:
these modules still import boto3 but no longer route the AgentCore client through it,
and the failure mode is silent rather than loud - the mock records nothing while a real
client is built and a REAL `bedrock-agentcore:CreateAgentRuntime` is attempted. That has
bitten this repo twice, once on this exact API family (a test fired a live
`bedrock-agentcore:TagResource`, got AccessDenied, recorded nothing, and still passed).
`test_no_real_client_is_constructed` pins the property rather than trusting the reviewer.
"""

from unittest.mock import MagicMock, patch

import pytest

from core.use_case_scope import AGENT_USE_CASE_TAG, scope_tags
from services.provisioners import datalake_provisioner, kb_provisioner

VALID_UC = "uc-1c17682f77"
OTHER_UC = "uc-24120035db"


# --- scope_tags: the pure helper both call sites share ----------------------------------


def test_scope_tags_builds_the_map_for_a_valid_id():
    assert scope_tags(VALID_UC) == {AGENT_USE_CASE_TAG: VALID_UC}


def test_scope_tags_uses_the_shared_constant_not_a_literal():
    """A second spelling of this key was a shipped bug: the two Govern surfaces read
    different keys, so a tag written to satisfy one was invisible to the other."""
    (key,) = scope_tags(VALID_UC).keys()
    assert key is AGENT_USE_CASE_TAG


def test_scope_tags_normalizes_case_and_whitespace():
    """A value off a spreadsheet or a path parameter is usable; the STORED form is the
    lowercase one, so the `pk = USECASE#<id>` lookup stays an exact match."""
    assert scope_tags(f"  {VALID_UC.upper()}  ") == {AGENT_USE_CASE_TAG: VALID_UC}


@pytest.mark.parametrize("bad", [
    None,                  # undeclared - the common case, and not an error
    "",
    "   ",
    "kyc_banking",         # a Foundry slug is a DIFFERENT id space, not a uc- id
    "foundry-kyc_banking",
    "uc-1c17682f7",        # 9 hex - one short
    "uc-1c17682f770",      # 11 hex - one long
    "uc-1C17682F7G",       # G is not hex
    "USECASE#uc-1c17682f77",
    12345,                 # a DynamoDB Decimal / int arrives from a raw scan
    {"use_case_id": VALID_UC},
])
def test_scope_tags_is_empty_for_anything_that_is_not_a_uc_id(bad):
    """EMPTY MAP, never a key with a falsy or best-guess value.

    This is the absence half. `{}` is what makes the caller omit the kwarg entirely, so
    the runtime is honestly untagged rather than dishonestly bound.
    """
    assert scope_tags(bad) == {}


def test_scope_tags_never_emits_a_key_with_an_empty_value():
    """Stronger than the equality above: no input produces a present-but-empty binding."""
    for bad in (None, "", "   ", "not-a-uc-id", "uc-", 0, False):
        result = scope_tags(bad)
        assert result == {}, f"{bad!r} produced {result!r}"
        assert AGENT_USE_CASE_TAG not in result


# --- provisioner wiring -----------------------------------------------------------------


def _kb(fake_clients):
    with patch.object(kb_provisioner, "aws_clients", fake_clients):
        return kb_provisioner.KBProvisioner(MagicMock())


def _dl(fake_clients):
    with patch.object(datalake_provisioner, "aws_clients", fake_clients):
        return datalake_provisioner.DataLakeProvisioner(MagicMock())


def _create_kwargs(fake_clients):
    """The kwargs of the single `create_agent_runtime` call."""
    agentcore = fake_clients.client.return_value
    assert agentcore.create_agent_runtime.call_count == 1, (
        f"expected one create_agent_runtime call, got "
        f"{agentcore.create_agent_runtime.call_count}"
    )
    return agentcore.create_agent_runtime.call_args.kwargs


def _run_kb(scope_use_case_id):
    fake = MagicMock()
    fake.client.return_value.create_agent_runtime.return_value = {
        "agentRuntimeId": "rt-1", "agentRuntimeArn": "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/rt-1",
    }
    svc = _kb(fake)
    with patch.object(kb_provisioner, "aws_clients", fake):
        svc._ensure_runtime("ava-knowledge-abc", "arn:aws:iam::123456789012:role/r",
                            "KB123", "model-x", scope_use_case_id=scope_use_case_id)
    return fake


def _run_dl(scope_use_case_id):
    fake = MagicMock()
    fake.client.return_value.create_agent_runtime.return_value = {
        "agentRuntimeId": "rt-2", "agentRuntimeArn": "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/rt-2",
    }
    svc = _dl(fake)
    with patch.object(datalake_provisioner, "aws_clients", fake):
        svc._ensure_runtime("ava-knowledge-def", "arn:aws:iam::123456789012:role/r",
                            ["db1"], "wg", scope_use_case_id=scope_use_case_id)
    return fake


@pytest.mark.parametrize("runner", [_run_kb, _run_dl], ids=["kb", "datalake"])
def test_declared_use_case_is_tagged_at_creation(runner):
    """PRESENCE half. At creation, not in a follow-up call: a separate tag_resource
    leaves a window in which the runtime exists untagged, and a fleet read landing in
    that window reports a brand-new runtime as shadow A.I."""
    kwargs = _create_kwargs(runner(VALID_UC))
    assert kwargs["tags"] == {AGENT_USE_CASE_TAG: VALID_UC}


@pytest.mark.parametrize("runner", [_run_kb, _run_dl], ids=["kb", "datalake"])
def test_the_tag_value_is_the_declared_id_and_not_a_derived_one(runner):
    """Pinned against a SECOND id so a hard-coded or template-derived value fails."""
    kwargs = _create_kwargs(runner(OTHER_UC))
    assert kwargs["tags"] == {AGENT_USE_CASE_TAG: OTHER_UC}


@pytest.mark.parametrize("runner", [_run_kb, _run_dl], ids=["kb", "datalake"])
@pytest.mark.parametrize("undeclared", [None, "", "kyc_banking", "not-a-uc-id"])
def test_undeclared_use_case_omits_the_tags_kwarg_entirely(runner, undeclared):
    """ABSENCE half, and the assertion is `not in` rather than `== {}`.

    CreateAgentRuntime rejects an empty tags map, so passing `tags={}` would turn an
    undeclared use case into a failed provision - an unrelated feature breaking because
    nobody named a use case. Omission is the only shape that is correct both ways.
    """
    kwargs = _create_kwargs(runner(undeclared))
    assert "tags" not in kwargs


@pytest.mark.parametrize("runner", [_run_kb, _run_dl], ids=["kb", "datalake"])
def test_omitting_the_argument_is_the_same_as_declaring_nothing(runner):
    """The parameter defaults to None, so an existing caller that never passes it keeps
    working and tags nothing - rather than raising, which would make adding attribution a
    breaking change to an unrelated provision path."""
    kwargs = _create_kwargs(runner(None))
    assert "tags" not in kwargs


@pytest.mark.parametrize(
    "module", [kb_provisioner, datalake_provisioner], ids=["kb", "datalake"]
)
def test_no_real_client_is_constructed(module):
    """The anti-regression for the monkeypatch hazard in this file's docstring.

    If a provisioner ever builds its AgentCore client through `boto3` directly instead of
    `core.aws_clients`, patching `aws_clients` stops intercepting and these tests would
    fire REAL CreateAgentRuntime calls while still passing. Assert the routing, not the
    reviewer's attention.
    """
    import inspect
    src = inspect.getsource(module)
    assert 'aws_clients.client("bedrock-agentcore-control"' in src, (
        f"{module.__name__} must build its AgentCore client through core.aws_clients, "
        "or every test in this file silently starts calling real AWS"
    )
    assert 'boto3.client("bedrock-agentcore-control"' not in src


def test_both_creation_paths_import_the_shared_helper():
    """Pins that neither site re-implements the conditional. A local
    `{AGENT_USE_CASE_TAG: config.get(...)}` would skip normalization and could write a
    slug or an empty string - the exact failure `scope_tags` exists to prevent."""
    import inspect
    for module in (kb_provisioner, datalake_provisioner):
        src = inspect.getsource(module)
        assert "from core.use_case_scope import scope_tags" in src, module.__name__
        assert "scope_tags(" in src, module.__name__
