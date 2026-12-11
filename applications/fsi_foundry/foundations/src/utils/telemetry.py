"""
Telemetry Utilities Module.

Centralized OTEL tracing setup for all agent frameworks. AgentCore/CloudWatch
via the AWS Distro for OpenTelemetry (ADOT) is the PRIMARY, standards-conformant
destination; Langfuse is optional and additive.

Why the ordering matters
------------------------
Every AgentCore container is launched as `opentelemetry-instrument python -m main`
(see foundations/docker/Dockerfile.agentcore). That wrapper installs the ADOT
distro and configures the global OTel TracerProvider -- including its span
exporter -- at INTERPRETER STARTUP, before this module is ever imported. Two
consequences drive the design below:

  1. Mutating OTEL_EXPORTER_OTLP_* from Python cannot retarget ADOT's exporter.
     The exporter already read those variables and holds its own copy. Exporter
     configuration for ADOT therefore belongs in the runtime environment
     (iac/agentcore/runtime/agentcore_runtime.yaml), not here.
  2. `opentelemetry.trace.set_tracer_provider()` is set-ONCE (it is guarded by
     `_TRACER_PROVIDER_SET_ONCE.do_once`). A second caller is refused with the
     warning "Overriding of current TracerProvider is not allowed".

(2) is a trap that silently broke Langfuse. `StrandsTelemetry()` constructed
with no arguments creates a brand-new SDKTracerProvider and tries to install it
globally. Under `opentelemetry-instrument` that install is REFUSED, so the new
provider is left orphaned -- and `setup_otlp_exporter()` then attaches the
Langfuse exporter to that orphan, which never receives a span. Strands' own
Tracer resolves `trace_api.get_tracer_provider()` at use time
(strands/telemetry/tracer.py), i.e. the real global provider, so Strands never
needed StrandsTelemetry in the first place when ADOT is active. The no-arg
constructor also calls `propagate.set_global_textmap(...)`, which is NOT
set-once and would overwrite ADOT's propagators.

So: when ADOT owns the global provider we leave it alone and ADD Langfuse as a
second span processor on that same provider, with the endpoint and headers
passed EXPLICITLY rather than through shared environment variables.

Modes (selected by configuration, no separate switch to keep in sync)
---------------------------------------------------------------------
  enable_tracing=False
      Nothing is exported anywhere.
  enable_tracing=True, no langfuse_host/langfuse_secret_name  [DEFAULT]
      AgentCore/CloudWatch ADOT only.
  enable_tracing=True, langfuse_host + langfuse_secret_name set
      Both. ADOT keeps exporting to CloudWatch and Langfuse is attached as an
      additional destination; every span goes to both. Langfuse is never made
      the sole destination and is never silently disabled.
  enable_tracing=True, Langfuse set, running WITHOUT opentelemetry-instrument
      (local FastAPI / lambda entrypoints) -- there is no ADOT provider to
      attach to, so the legacy env-var path is used and Langfuse owns the
      provider, exactly as it did before.

The Langfuse host URL and secret name are injected from Terraform outputs
via the control plane (${LANGFUSE_HOST}, ${LANGFUSE_SECRET_NAME}).
"""

import os
import json
import base64
from typing import Any, Optional

import boto3

from config.settings import settings
from utils.logging import get_logger

logger = get_logger(__name__)

# Module-level state
_tracing_initialized = False


def _fetch_langfuse_keys(secret_name: str, region: str) -> dict:
    """Fetch Langfuse API keys from AWS Secrets Manager.

    Uses an aggressive timeout (3s connect / 5s read) so a slow Secrets
    Manager response on a fresh AgentCore container can't blow the 120s
    init budget. boto3 defaults are 60s/60s which is too forgiving here.
    """
    from botocore.config import Config
    cfg = Config(
        connect_timeout=3,
        read_timeout=5,
        retries={"max_attempts": 2, "mode": "standard"},
    )
    client = boto3.client("secretsmanager", region_name=region, config=cfg)
    response = client.get_secret_value(SecretId=secret_name)
    return json.loads(response["SecretString"])


def _live_sdk_tracer_provider() -> Optional[Any]:
    """Return the global OTel SDK TracerProvider if one is already installed.

    Under `opentelemetry-instrument` the ADOT distro installs and configures
    this at interpreter startup. `add_span_processor` is the capability marker
    that distinguishes a real SDK provider from the API's no-op
    ProxyTracerProvider (returned when nothing has been configured).

    Returns:
        The live SDK TracerProvider, or None if tracing was never configured
        by a wrapper (e.g. plain `python main.py` in local FastAPI mode).
    """
    try:
        from opentelemetry import trace as trace_api
    except ImportError:
        return None

    provider = trace_api.get_tracer_provider()
    if hasattr(provider, "add_span_processor"):
        return provider
    return None


def _attach_langfuse_span_processor(provider: Any, host: str, auth: str) -> bool:
    """Add Langfuse as an ADDITIONAL span destination on an existing provider.

    Deliberately does not touch OTEL_EXPORTER_OTLP_ENDPOINT / _HEADERS. Those
    are shared, process-wide, and already consumed by ADOT's exporter; writing
    to them cannot retarget ADOT but can leak into any exporter constructed
    later (logs, metrics), which is how a "Langfuse-only" misconfiguration
    starts. Passing endpoint and headers explicitly keeps the two destinations
    independent.

    Args:
        provider: The live SDK TracerProvider to fan out from.
        host: Langfuse base URL, e.g. https://langfuse.example.net
        auth: Pre-computed base64 "public_key:secret_key" basic-auth value.

    Returns:
        True if the Langfuse processor was attached.
    """
    try:
        from opentelemetry.sdk.trace.export import BatchSpanProcessor
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import (
            OTLPSpanExporter,
        )
    except ImportError as ie:
        logger.warning("langfuse_fanout_unavailable", error=str(ie))
        return False

    # Full signal path, not the base path. An endpoint passed explicitly is
    # used verbatim by the HTTP exporter; only the value inherited from
    # OTEL_EXPORTER_OTLP_ENDPOINT gets "/v1/traces" appended for you. Passing
    # the base URL here would POST to the wrong path and drop every span.
    endpoint = f"{host.rstrip('/')}/api/public/otel/v1/traces"
    try:
        provider.add_span_processor(
            BatchSpanProcessor(
                OTLPSpanExporter(
                    endpoint=endpoint,
                    headers={"Authorization": f"Basic {auth}"},
                )
            )
        )
    except Exception as e:  # noqa: BLE001 - never let telemetry break the agent
        logger.warning("langfuse_fanout_failed", error=str(e))
        return False

    logger.info("langfuse_fanout_attached", endpoint=endpoint)
    return True


def set_session_id(session_id: str) -> bool:
    """Put `session.id` into OTel baggage so it lands on every subsequent span.

    When the caller invokes an AgentCore runtime with the
    `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` request header, ADOT already
    sets session_id correctly and this function is unnecessary. It exists for
    the paths AgentCore does not mediate (local FastAPI, Lambda, direct
    framework calls), which is the case the AgentCore doc's baggage snippet
    covers.

    Session id is load-bearing for the per-hop audit view: a span's session.id
    is byte-identical to the session segment of the per-runtime log stream
    name, which makes it the only non-inferential way to join spans to logs
    across hops. Nothing in this module overwrites or strips it -- ADOT's
    propagators (which include baggage) are left intact precisely so this
    keeps working.

    Returns:
        True if the baggage context was attached.
    """
    if not session_id:
        return False
    try:
        from opentelemetry import baggage
        from opentelemetry.context import attach
    except ImportError:
        return False

    try:
        attach(baggage.set_baggage("session.id", session_id))
    except Exception as e:  # noqa: BLE001
        logger.debug("session_id_baggage_failed", error=str(e))
        return False
    return True


def setup_tracing() -> bool:
    """
    Configure OTEL tracing, with AgentCore/CloudWatch (ADOT) as the primary
    destination and Langfuse as an optional additional one.

    Does NOT configure ADOT itself. Under `opentelemetry-instrument` that has
    already happened at interpreter startup from the runtime's environment
    variables; this function detects that and is careful not to disturb it.
    What it does do:
      - initializes framework instrumentation (Strands, LangChain) against
        whichever TracerProvider legitimately owns the process;
      - if Langfuse is configured, attaches it as a second span destination
        (or, with no ADOT provider present, as the only one).

    Reads langfuse_host and langfuse_secret_name from settings (populated from
    Terraform outputs) and fetches API keys from Secrets Manager.

    Returns:
        True if tracing was initialized. A Langfuse-specific failure (missing
        keys, unreachable host) does not make this return False while
        CloudWatch export is still healthy — those are independent destinations
        and conflating them previously disabled both.
    """
    global _tracing_initialized

    if _tracing_initialized:
        return True

    if not settings.enable_tracing:
        logger.info("tracing_disabled", reason="enable_tracing is False")
        return False

    # Langfuse is additive, never a replacement. See the module docstring for
    # the full mode table.
    langfuse_mode = bool(settings.langfuse_host and settings.langfuse_secret_name)

    # Is ADOT (or any wrapper) already holding the global TracerProvider? This
    # single fact decides everything below, because the global provider can
    # only be installed once per process.
    adot_provider = _live_sdk_tracer_provider()
    logger.info(
        "tracing_mode",
        adot_provider_active=adot_provider is not None,
        langfuse_requested=langfuse_mode,
        primary="agentcore_adot" if adot_provider is not None else "langfuse_standalone",
    )

    try:
        langfuse_auth = ""
        if langfuse_mode:
            # Fetch API keys from Secrets Manager
            keys = _fetch_langfuse_keys(settings.langfuse_secret_name, settings.aws_region)
            public_key = keys.get("langfuse_public_key", "")
            secret_key = keys.get("langfuse_secret_key", "")

            if not public_key or not secret_key:
                # Degrade to ADOT-only rather than disabling tracing outright.
                # Previously this returned False, which took CloudWatch export
                # down too even though it has nothing to do with Langfuse keys.
                logger.error(
                    "langfuse_disabled",
                    reason="API keys missing from secret",
                    still_tracing=adot_provider is not None,
                )
                langfuse_mode = False
            else:
                # Env vars for the Langfuse SDK itself (not the OTel exporter).
                os.environ["LANGFUSE_HOST"] = settings.langfuse_host
                os.environ["LANGFUSE_PUBLIC_KEY"] = public_key
                os.environ["LANGFUSE_SECRET_KEY"] = secret_key
                langfuse_auth = base64.b64encode(
                    f"{public_key}:{secret_key}".encode()
                ).decode()

        if langfuse_mode and adot_provider is None:
            # No wrapper installed a provider, so there is no ADOT export to
            # protect and the shared OTLP env vars are free to use. This is the
            # original behaviour, preserved for local FastAPI / Lambda runs.
            os.environ["OTEL_EXPORTER_OTLP_ENDPOINT"] = (
                f"{settings.langfuse_host}/api/public/otel"
            )
            os.environ["OTEL_EXPORTER_OTLP_HEADERS"] = (
                f"Authorization=Basic {langfuse_auth}"
            )

        if langfuse_mode and adot_provider is not None:
            # Both destinations. Fan out to Langfuse WITHOUT disturbing the
            # env-configured ADOT exporter already attached to this provider.
            _attach_langfuse_span_processor(
                adot_provider, settings.langfuse_host, langfuse_auth
            )

        # Strands OTEL setup.
        #
        # Only construct StrandsTelemetry when nothing else owns the global
        # provider. With ADOT active, the no-arg constructor is actively
        # harmful: its new provider cannot be installed (set-once), so the
        # exporter it attaches is orphaned and receives nothing, and its
        # set_global_textmap() call would replace ADOT's propagators. Strands'
        # own Tracer resolves get_tracer_provider() lazily, so its spans flow
        # to the ADOT provider with no setup required.
        if adot_provider is not None:
            logger.info(
                "strands_otel_using_global_provider",
                detail="ADOT owns the TracerProvider; StrandsTelemetry not constructed",
            )
        else:
            try:
                from strands.telemetry import StrandsTelemetry
                StrandsTelemetry().setup_otlp_exporter()
                logger.info("strands_otel_exporter_initialized")
            except ImportError:
                logger.debug("strands_telemetry_not_available")

        # Initialize LangChain OTEL instrumentor (for LangGraph/LangChain agents)
        try:
            from opentelemetry.instrumentation.langchain import LangchainInstrumentor
            LangchainInstrumentor().instrument()
            logger.info("langchain_otel_instrumentor_initialized")
        except ImportError:
            logger.debug("langchain_otel_instrumentor_not_available")
        except Exception as le:
            logger.debug("langchain_otel_instrumentor_failed", error=str(le))

        # Initialize Langfuse v4 client (auto-registers as OTEL span processor
        # for LangGraph/LangChain agents via @observe or manual tracing).
        # Skip in ADOT-only mode — there's no Langfuse server to talk to.
        #
        # IMPORTANT: this MUST NOT block module import. AgentCore enforces a
        # hard 120s container init timeout. If the Langfuse host's CloudFront
        # auto-login flow takes too long (or the Langfuse SDK's auth_check
        # follows redirects into a session-establishment chain), it can blow
        # past the init budget and the container is killed before it ever
        # registers — manifesting as a 502 RuntimeClientError.
        #
        # The client + auth_check are purely diagnostic; trace export is
        # handled by the span processor / env vars set above. We run the init in
        # a daemon thread with a short timeout and continue regardless.
        if langfuse_mode:
            import threading

            def _init_langfuse_client():
                try:
                    from langfuse import get_client
                    client = get_client()
                    if client.auth_check():
                        logger.info("langfuse_client_initialized")
                    else:
                        logger.warning("langfuse_auth_check_failed")
                except Exception as le:
                    logger.debug("langfuse_client_init_skipped", detail=str(le))

            t = threading.Thread(target=_init_langfuse_client, daemon=True, name="langfuse-init")
            t.start()
            t.join(timeout=5.0)
            if t.is_alive():
                logger.warning("langfuse_client_init_timeout", detail="proceeding without auth_check; OTEL export still active")

        _tracing_initialized = True
        logger.info(
            "tracing_enabled",
            # Destinations, not an exclusive mode — both can be active at once.
            agentcore_cloudwatch=adot_provider is not None,
            langfuse=langfuse_mode,
            langfuse_host=settings.langfuse_host if langfuse_mode else None,
        )
        return True

    except Exception as e:
        logger.error("tracing_setup_failed", error=str(e))
        return False


def build_trace_attributes(
    agent_name: str,
    session_id: Optional[str] = None,
    user_id: Optional[str] = None,
    tags: Optional[list] = None,
) -> dict:
    """
    Build trace attributes dict for Strands agents.

    Args:
        agent_name: Name of the agent (used for filtering in Langfuse UI)
        session_id: Session identifier for grouping conversation turns
        user_id: User identifier
        tags: List of tags for filtering

    Returns:
        Dict of trace attributes to pass to Agent(trace_attributes=...)
    """
    attrs = {
        "langfuse.tags": tags or [settings.use_case_id, agent_name],
        "model.id": settings.effective_bedrock_model_id,
        "environment": settings.app_env,
        "agent.name": agent_name,
        "use_case": settings.use_case_id,
    }
    if session_id:
        attrs["session.id"] = session_id
    if user_id:
        attrs["user.id"] = user_id
    return attrs


def get_langfuse_callback_handler():
    """
    Get a Langfuse callback handler for LangChain/LangGraph agents.

    Supports both Langfuse v3 (langfuse.callback.CallbackHandler)
    and v4 (OTEL-native, no callback handler needed).

    Returns:
        CallbackHandler instance, or None if tracing is not enabled or using v4 OTEL.
    """
    if not _tracing_initialized:
        if not setup_tracing():
            return None

    # Langfuse v3: uses CallbackHandler
    try:
        from langfuse.callback import CallbackHandler
        return CallbackHandler()
    except ImportError:
        pass

    # Langfuse v4: OTEL-native, no callback handler needed.
    # Tracing is handled via OTEL env vars + opentelemetry-instrument wrapper.
    logger.info("langfuse_v4_otel_mode", detail="Using OTEL-native tracing (no callback handler)")
    return None
