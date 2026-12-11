"""Background scheduler for the guardrail-efficacy probe. OFF BY DEFAULT.

Follows the established pattern in `core/cache_prewarm.py` - a daemon thread, an
interval from the environment, failures swallowed - with ONE deliberate inversion:

    cache_prewarm defaults to ON (interval 150s), because its calls are free
    internal HTTP GETs. THIS defaults to OFF, because every sweep spends money.

`GOVERN_GUARDRAIL_PROBE_INTERVAL` is seconds between runs. `<= 0`, absent, or
unparseable all mean DISABLED, and disabled is the default. There is no "run once at
startup" value: `cache_prewarm` uses 0 for that, and borrowing the convention here
would mean a developer who typed 0 expecting "off" got a billed run instead.

A separate module rather than an addition to `cache_prewarm`:

  * `cache_prewarm` is a CACHE warmer. Its contract is that it changes nothing except
    latency, and it is on by default on that basis. A billable AWS call with a
    CloudWatch side effect does not belong behind that promise, and a future reader
    deciding whether prewarming is safe to enable should not have to discover that it
    also bills.
  * Its `_ENDPOINTS` list is internal HTTP self-calls. This is a direct service call,
    because routing a billable job through a GET is exactly the read path the whole
    design rejects - there must be no URL that runs the suite.
  * That file is being edited concurrently.

WHY THE JOB STORES RATHER THAN RETURNS
======================================

The read path (`GET /govern/controls/guardrail-efficacy`) serves what this thread
last stored, with an age. That separation is the point of the build: a pass rate has
to be a measurement with a window rather than a number computed at render time, and
anything computed at render time here would also bill and would also manufacture the
guardrail CloudWatch events that `/govern/guardrails/telemetry` reports as fleet
activity.
"""

from __future__ import annotations

import logging
import os
import threading
import time

logger = logging.getLogger(__name__)

#: Let uvicorn finish binding, and keep a billed call out of the startup path where a
#: slow one would delay the first request.
_STARTUP_DELAY_S = 20

#: Floor on the interval. A misread env var (seconds vs minutes) is the realistic way
#: this turns into a runaway bill, so an interval below this is clamped UP and the
#: clamp is logged rather than silently honoured. 15 minutes is already far more often
#: than a configuration-efficacy measurement needs.
_MIN_INTERVAL_S = 900

_started = threading.Event()


def _read_interval() -> int:
    """Seconds between runs; <= 0 means disabled. Disabled is the default."""
    raw = os.environ.get("GOVERN_GUARDRAIL_PROBE_INTERVAL", "-1")
    try:
        return int(raw)
    except ValueError:
        logger.info(
            "GOVERN_GUARDRAIL_PROBE_INTERVAL=%r is not an integer; the guardrail probe "
            "stays DISABLED. A billable job is never enabled by a parse failure.",
            raw,
        )
        return -1


def start_probe_scheduler() -> bool:
    """Start the probe thread if explicitly enabled. Returns whether it started.

    Safe and free to call at import time: with no env var set it logs one line and
    returns. Idempotent - a second call is a no-op, so importing from more than one
    route module cannot double-bill.
    """
    interval = _read_interval()
    if interval <= 0:
        logger.info(
            "Guardrail efficacy probe DISABLED (GOVERN_GUARDRAIL_PROBE_INTERVAL<=0). "
            "It is billable, so off is the default."
        )
        return False

    if _started.is_set():
        logger.info("Guardrail efficacy probe scheduler already running; not starting a second one")
        return False

    if interval < _MIN_INTERVAL_S:
        logger.warning(
            "GOVERN_GUARDRAIL_PROBE_INTERVAL=%ss is below the %ss floor and has been "
            "clamped up. Every run bills and emits guardrail CloudWatch intervention "
            "events; a sub-floor interval is almost always a seconds/minutes mix-up.",
            interval, _MIN_INTERVAL_S,
        )
        interval = _MIN_INTERVAL_S

    store = os.environ.get("GOVERN_GUARDRAIL_PROBE_STORE", "1").strip().lower() not in (
        "0", "false", "no",
    )

    def _loop() -> None:
        time.sleep(_STARTUP_DELAY_S)
        while True:
            start = time.monotonic()
            try:
                # Imported inside the loop, not at module scope: this module is
                # imported at app build time and must not drag the service, its boto3
                # clients or its models into that path just to decide it is disabled.
                from services.govern_guardrail_efficacy_service import (
                    GovernGuardrailEfficacyService,
                )

                run = GovernGuardrailEfficacyService().run_suite(store=store, trigger="scheduler")
                # Log the METERED cost, not an estimate - it is the only place an
                # operator sees what the job actually spent, and `usage` is the only
                # honest source for it.
                logger.info(
                    "Guardrail efficacy probe run %s: %s/%s probes measured, %s fired, "
                    "%s unmeasurable(NONE-action), %s billable calls, $%s metered, "
                    "%s guardrail CloudWatch events emitted, corpus=%s, stored=%s, %.1fs",
                    run.run_id,
                    run.census.measured,
                    run.census.total,
                    run.census.fired,
                    run.census.unmeasurable_none_action,
                    run.cost.billable_calls,
                    f"{run.cost.usd:.5f}",
                    run.telemetry_events_emitted,
                    run.corpus_version,
                    store,
                    time.monotonic() - start,
                )
            except Exception as exc:  # noqa: BLE001 - best-effort; never affect the app
                # Swallowed like cache_prewarm's sweep: a probe failure is a gap in a
                # governance measurement, not an application fault. %r because an AWS
                # message can carry a CR/LF and forge a second log line.
                logger.warning("Guardrail efficacy probe run failed: %r", exc)
            time.sleep(interval)

    _started.set()
    threading.Thread(target=_loop, daemon=True, name="govern-guardrail-probe").start()
    logger.warning(
        "Guardrail efficacy probe ENABLED (interval=%ss, store=%s). This job makes "
        "BILLABLE bedrock-runtime:ApplyGuardrail calls and emits guardrail CloudWatch "
        "intervention events that /govern/guardrails/telemetry will report as fleet "
        "activity. Each run publishes its metered cost and its event count.",
        interval, store,
    )
    return True
