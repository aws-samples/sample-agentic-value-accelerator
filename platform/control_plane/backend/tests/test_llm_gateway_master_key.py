"""Unit tests for LLM Gateway master-key resolution.

Covers the fix where the backend could not authenticate to a dynamically
deployed gateway (empty master key -> 401 -> 502). _resolve_master_key must:
  1. Prefer the instance's own master_key_secret_arn (from DDB outputs).
  2. Fall back to the LLM_GATEWAY_MASTER_KEY_SECRET_ARN env var.
  3. Fall back to plaintext env vars for local dev.
  4. Handle both JSON secrets ({"master_key": ...}) and plaintext secrets.

The route module imports `core.config` and FastAPI at import time; we stub
`core.config` (mirroring the importlib pattern used by the other tests) and
load the module directly so the Settings() chain isn't required.

The two route-level tests at the bottom patch `safe_fetch.fetch_internal`. They
used to patch `urllib.request.urlopen`, which the gateway calls no longer go
through: `_gateway_fetch` routes them via `core.safe_fetch` so a 302 cannot replay
the master key. `fetch_internal` is the same kind of seam urlopen was - the
transport, one level below the code under test - so `_gateway_fetch`'s own status
and truncation checks stay on the path. What these two tests are actually about
(the `name` -> `key_alias` mapping and the master-key fallback) is unchanged.
"""
import importlib.util
import os
import sys
import types

import pytest

# Imported before core is stubbed, and registered on the stub below: _gateway_fetch
# does a deferred `from core import safe_fetch`, which a bare ModuleType("core")
# answers with ImportError from inside the except block trying to report it.
#
# `aws_clients` is here for the SAME reason and was added 2026-11-25: the route gained a
# module-level `from core import aws_clients` in `dbe300b1` and this fake was never updated,
# so all eight tests in this file died on the import rather than on anything they assert.
# Both names must be bound BEFORE `sys.modules["core"]` becomes the stub - importing either
# one inside `_load_module` resolves against the stub and reproduces the failure.
from core import aws_clients, safe_fetch


def _load_module(monkeypatch):
    # Stub core.config.settings so importing the route module doesn't require
    # the full backend environment.
    fake_core = types.ModuleType("core")
    fake_config = types.ModuleType("core.config")
    fake_config.settings = types.SimpleNamespace(AWS_REGION="us-east-1")
    fake_core.config = fake_config
    fake_core.safe_fetch = safe_fetch
    monkeypatch.setitem(sys.modules, "core", fake_core)
    monkeypatch.setitem(sys.modules, "core.config", fake_config)
    monkeypatch.setitem(sys.modules, "core.safe_fetch", safe_fetch)

    # Stub core.rbac so the RBAC imports resolve without the full backend
    fake_rbac = types.ModuleType("core.rbac")

    class _FakeRole:
        VIEWER = 0
        OPERATOR = 1
        ADMIN = 2

    fake_rbac.Role = _FakeRole
    fake_rbac.require_role = lambda role: lambda: None
    # `authenticated_principal`, added 2026-11-25 for the same reason as `aws_clients`
    # below: the route imports it at module level and this fake did not have it. Returns a
    # principal rather than None because the route's import is unconditional - nothing here
    # exercises a path that reads it, so the shape only has to be truthy and inert.
    fake_rbac.authenticated_principal = lambda *a, **k: None
    monkeypatch.setitem(sys.modules, "core.rbac", fake_rbac)

    # core.region_config, for the DEPLOYMENTS table region. The route used to build its
    # DynamoDB resource from AWS_REGION, which silently disagreed with litellm.py's read of
    # the SAME table via DEPLOYMENTS_TABLE_REGION - so one reader saw the gateway instances
    # and the other got an empty list rather than an error. The stub records its argument so
    # the test can assert the table region is asked for by key, not hardcoded.
    fake_region_config = types.ModuleType("core.region_config")
    fake_region_config.asked_for = []

    def _table_region(key):
        fake_region_config.asked_for.append(key)
        return "us-east-1"

    fake_region_config.table_region = _table_region
    fake_core.region_config = fake_region_config
    monkeypatch.setitem(sys.modules, "core.region_config", fake_region_config)

    # core.aws_clients. The route does a module-level `from core import aws_clients` and
    # reaches it at six call sites (`resource` once for DynamoDB, `client` five times for
    # ssm/s3/ecs), so a `core` without it fails the IMPORT - every test in this file died
    # with `cannot import name 'aws_clients' from 'core' (unknown location)` rather than
    # with anything about the behaviour under test.
    #
    # THIS IS THE SECOND TIME THIS FILE HAS BEEN BITTEN THE SAME WAY. The header already
    # records it for `safe_fetch`: a hand-built `ModuleType("core")` has to be kept in step
    # with every `from core import X` the route acquires, and nothing makes that happen -
    # the route gained this import in `dbe300b1` and the fake was never updated. The real
    # product is unaffected (the app imports and serves 719 routes), which is exactly why it
    # went unnoticed: the failure is confined to this harness.
    #
    # Delegating to the REAL module rather than stubbing the calls: these tests are about
    # the master-key resolution and the display-model filter, neither of which touches AWS,
    # and a stub whose methods returned None would turn an unexpected call into a confusing
    # AttributeError instead of a clear boto3 failure. Any test here that does exercise an
    # AWS path patches `boto3.client` itself (see `_patch_boto3`).
    #
    # IMPORTED AT MODULE TOP LEVEL, NOT HERE, and that is not style: by this line
    # `sys.modules["core"]` is ALREADY the fake, so a local `from core import aws_clients`
    # resolves against the fake and fails with the very ImportError it is meant to fix. I
    # wrote it that way first. `safe_fetch` above is at the top for exactly this reason.
    fake_core.aws_clients = aws_clients
    monkeypatch.setitem(sys.modules, "core.aws_clients", aws_clients)

    path = os.path.join(os.path.dirname(__file__), os.pardir, "src", "api", "routes", "llm_gateway.py")
    spec = importlib.util.spec_from_file_location("llm_gateway_under_test", os.path.abspath(path))
    mod = importlib.util.module_from_spec(spec)
    # Register in sys.modules so pydantic can resolve the module globals
    # (List, Optional, ...) when rebuilding the model's forward refs.
    monkeypatch.setitem(sys.modules, spec.name, mod)
    spec.loader.exec_module(mod)
    mod.GatewayInstance.model_rebuild()
    return mod


class _FakeSM:
    def __init__(self, secret_string):
        self._s = secret_string

    def get_secret_value(self, SecretId=None):  # noqa: N803 (boto3 kwarg name)
        assert SecretId  # ensure an ARN was passed
        return {"SecretString": self._s}


def _patch_boto3(monkeypatch, mod, secret_string):
    import boto3

    monkeypatch.setattr(boto3, "client", lambda *a, **k: _FakeSM(secret_string))


def test_prefers_instance_secret_arn_json(monkeypatch):
    mod = _load_module(monkeypatch)
    # Even if an env ARN is set, the instance's ARN wins.
    monkeypatch.setenv("LLM_GATEWAY_MASTER_KEY_SECRET_ARN", "arn:env:should-not-be-used")
    _patch_boto3(monkeypatch, mod, '{"master_key": "sk-from-instance", "salt": "x"}')

    inst = mod.GatewayInstance(
        id="g", name="g", endpoint="http://gw", admin_ui_url="", status="DEPLOYED",
        region="us-east-1", environment="dev",
        master_key_secret_arn="arn:aws:secretsmanager:us-east-1:1:secret:llm-gateway-x",
    )
    assert mod._resolve_master_key(inst) == "sk-from-instance"


def test_falls_back_to_env_secret_arn(monkeypatch):
    mod = _load_module(monkeypatch)
    monkeypatch.setenv("LLM_GATEWAY_MASTER_KEY_SECRET_ARN", "arn:env:used")
    _patch_boto3(monkeypatch, mod, '{"master_key": "sk-from-env-arn"}')

    inst = mod.GatewayInstance(
        id="g", name="g", endpoint="http://gw", admin_ui_url="", status="DEPLOYED",
        region="us-east-1", environment="dev",  # no master_key_secret_arn
    )
    assert mod._resolve_master_key(inst) == "sk-from-env-arn"


def test_plaintext_secret_is_returned_as_is(monkeypatch):
    mod = _load_module(monkeypatch)
    _patch_boto3(monkeypatch, mod, "sk-plaintext-key")

    inst = mod.GatewayInstance(
        id="g", name="g", endpoint="http://gw", admin_ui_url="", status="DEPLOYED",
        region="us-east-1", environment="dev",
        master_key_secret_arn="arn:aws:secretsmanager:us-east-1:1:secret:plain",
    )
    assert mod._resolve_master_key(inst) == "sk-plaintext-key"


def test_plaintext_env_fallback_when_no_arn(monkeypatch):
    mod = _load_module(monkeypatch)
    monkeypatch.delenv("LLM_GATEWAY_MASTER_KEY_SECRET_ARN", raising=False)
    monkeypatch.delenv("LLM_GATEWAY_MASTER_KEY", raising=False)
    monkeypatch.setenv("LITELLM_MASTER_KEY", "sk-local-dev")

    inst = mod.GatewayInstance(
        id="g", name="g", endpoint="http://gw", admin_ui_url="", status="DEPLOYED",
        region="us-east-1", environment="dev",
    )
    assert mod._resolve_master_key(inst) == "sk-local-dev"


def test_filter_display_models_keeps_all_when_only_raw_ids(monkeypatch):
    """Configs that use inference-profile IDs as model names must not be
    filtered to empty (regression: UI showed no models)."""
    mod = _load_module(monkeypatch)
    models = [
        {"id": "us.anthropic.claude-haiku-4-5-20251001-v1:0"},
        {"id": "us.amazon.nova-pro-v1:0"},
        {"id": "us.amazon.nova-2-lite-v1:0"},
        {"id": "us.anthropic.claude-sonnet-5"},
    ]
    out = mod._filter_display_models(models)
    assert [m["id"] for m in out] == [m["id"] for m in models]


def test_filter_display_models_dedupes_when_aliases_present(monkeypatch):
    """When display aliases exist alongside raw IDs, keep only the aliases."""
    mod = _load_module(monkeypatch)
    models = [
        {"id": "Claude Haiku 4.5"},
        {"id": "us.anthropic.claude-haiku-4-5-20251001-v1:0"},
        {"id": "Amazon Nova Pro"},
        {"id": "us.amazon.nova-pro-v1:0"},
    ]
    out = [m["id"] for m in mod._filter_display_models(models)]
    assert out == ["Claude Haiku 4.5", "Amazon Nova Pro"]


def _fake_fetch_internal(monkeypatch, captured, payload):
    """Patch the transport seam and record what the route sent.

    Returns a real `SafeResponse`, not a duck, so `_gateway_fetch`'s status and
    truncation checks and `.json()` all behave as they do in production.
    """
    import json

    def fake(url, *, timeout=None, method="GET", headers=None, body=None, **kwargs):
        assert timeout, "a timeout is mandatory on every gateway call"
        captured["url"] = url
        captured["method"] = method
        captured["headers"] = headers or {}
        captured["body"] = json.loads(body) if body else None
        return safe_fetch.SafeResponse(
            status=200,
            body=json.dumps(payload).encode(),
            final_url=url,
            headers={"content-type": "application/json"},
        )

    monkeypatch.setattr(safe_fetch, "fetch_internal", fake)


def test_create_virtual_key_maps_name_to_key_alias(monkeypatch):
    """The create payload must send LiteLLM's `key_alias`, not `name`,
    otherwise created keys show a blank alias in the UI."""
    import asyncio

    mod = _load_module(monkeypatch)

    inst = mod.GatewayInstance(
        id="g", name="g", endpoint="http://gw", admin_ui_url="", status="DEPLOYED",
        region="us-east-1", environment="dev",
        master_key_secret_arn="arn:aws:secretsmanager:us-east-1:1:secret:llm-gateway-x",
    )

    def fake_get_instance(gateway_id):
        return inst

    monkeypatch.setattr(mod, "_get_instance_by_id", fake_get_instance)
    monkeypatch.setattr(mod, "_resolve_master_key", lambda i: "sk-master")

    captured = {}
    _fake_fetch_internal(monkeypatch, captured, {"key": "sk-new", "key_alias": "my-key"})

    req = mod.VirtualKeyCreate(name="my-key", budget_duration="30d")
    mod.create_virtual_key("g", req)

    assert captured["url"].endswith("/key/generate")
    assert captured["method"] == "POST"
    assert captured["body"].get("key_alias") == "my-key"
    assert "name" not in captured["body"]


def test_playground_falls_back_to_master_key_when_no_virtual_key(monkeypatch):
    """Empty virtual key in the Playground must use the resolved gateway master
    key (the UI hint says "uses master key if empty")."""
    import asyncio

    mod = _load_module(monkeypatch)

    inst = mod.GatewayInstance(
        id="g", name="g", endpoint="http://gw", admin_ui_url="", status="DEPLOYED",
        region="us-east-1", environment="dev",
        master_key_secret_arn="arn:aws:secretsmanager:us-east-1:1:secret:llm-gateway-x",
    )

    def fake_get_instance(gateway_id):
        return inst

    monkeypatch.setattr(mod, "_get_instance_by_id", fake_get_instance)
    monkeypatch.setattr(mod, "_resolve_master_key", lambda i: "sk-master-resolved")

    captured = {}
    _fake_fetch_internal(monkeypatch, captured, {"choices": [{"message": {"content": "hi"}}]})

    req = mod.PlaygroundRequest(model="m", messages=[{"role": "user", "content": "hi"}], virtual_key=None)
    # `request` became a required parameter when the handler started ATTRIBUTING SPEND to
    # the caller: it reads `authenticated_principal(request)` and sends the result as the
    # OpenAI-compatible `user` field, which LiteLLM maps to `end_user` in its spend log.
    # Passing a sentinel rather than a real Starlette Request because the stubbed
    # `authenticated_principal` on the fake `core.rbac` never inspects it - the point is to
    # satisfy the signature and then PIN the attribution, below, so a handler that silently
    # stopped sending `user` fails here instead of quietly re-creating the nameless
    # end-user bucket the docstring describes.
    # PATCHED ON `mod`, NOT ON `core.rbac`. The route does
    # `from core.rbac import authenticated_principal` at module level, so it holds its OWN
    # binding and re-pointing the source module afterwards does nothing - I tried that
    # first and the assertion below failed with `KeyError: 'user'`, which is the route
    # correctly omitting the field for a falsy actor. `raising=True` is the default and is
    # wanted: if the route ever stops importing this name, patching a non-existent
    # attribute should fail loudly rather than become a silent no-op that reads as a
    # precaution.
    monkeypatch.setattr(mod, "authenticated_principal", lambda _r: "someone@example.test")
    out = mod.playground("g", req, object())

    assert captured["headers"].get("Authorization") == "Bearer sk-master-resolved"
    assert out == {"choices": [{"message": {"content": "hi"}}]}
    # THE ATTRIBUTION IS THE REASON `request` EXISTS, so assert it rather than just
    # tolerating the extra argument. Measured on the reference account 2026-11-23: the
    # gateway's own task role accounted for 58 of ~90 logged Bedrock calls, and no
    # caller-attribution work on the Bedrock side can split that back out - the identity is
    # gone before the call is made. This field is the only place it survives.
    assert captured["body"]["user"] == "someone@example.test", (
        "the playground stopped attributing spend to the caller; LiteLLM's spend log will "
        "show one nameless end-user bucket for everybody"
    )


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
