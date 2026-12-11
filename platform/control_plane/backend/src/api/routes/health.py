"""
Health check API routes
"""

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from sqlalchemy import text
from datetime import datetime
import logging
import os

from core.database import get_db
from core.config import settings

logger = logging.getLogger(__name__)

router = APIRouter(tags=["health"])


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/health")
def health_check(db: Session = Depends(get_db)):
    """
    Health check endpoint

    Checks:
    - API is running
    - Database is accessible
    - S3 is accessible (skipped in local mode)

    Returns:
        Health status
    """
    status_checks = {
        "status": "healthy",
        "timestamp": datetime.utcnow().isoformat(),
        "checks": {}
    }

    # Check database connectivity
    try:
        db.execute(text("SELECT 1"))
        status_checks["checks"]["database"] = "connected"
    except Exception as e:
        logger.error(f"Database health check failed: {e}")
        status_checks["status"] = "unhealthy"
        status_checks["checks"]["database"] = f"error: {str(e)}"

    # Check S3 accessibility (skip in local mode — only Bedrock calls go to AWS)
    if os.getenv("LOCAL_MODE", "").lower() in ("true", "1", "yes"):
        status_checks["checks"]["s3"] = "skipped (local mode)"
    else:
        try:
            from services import S3Service
            s3_service = S3Service()
            if s3_service.check_bucket_accessible():
                status_checks["checks"]["s3"] = "accessible"
            else:
                status_checks["status"] = "degraded"
                status_checks["checks"]["s3"] = "not accessible"
        except Exception as e:
            logger.error(f"S3 health check failed: {e}")
            status_checks["status"] = "degraded"
            status_checks["checks"]["s3"] = f"error: {str(e)}"

    return status_checks


@router.get("/ping")
async def ping():
    """
    Simple ping endpoint

    Returns:
        Pong response
    """
    return {"ping": "pong", "timestamp": datetime.utcnow().isoformat()}


# ── ASYNC ON PURPOSE, FOR TWO INDEPENDENT REASONS ─────────────────────────────────────
#
# This one handler is deliberately exempt from the "blocking handlers must be `def`"
# rule above (it is named in tests/test_api_route_handlers_are_sync.py's allowlist), and
# both reasons are load-bearing:
#
#   1. IT COULD NOT WORK AS `def`. The number it reports lives in an anyio ``RunVar``
#      scoped to the running event loop. A `def` handler runs in a worker thread where
#      there is no loop, so `current_default_thread_limiter()` raises NoEventLoopError
#      and the gauge would report itself unmeasured on every single call.
#   2. IT MUST ANSWER WHEN THE POOL IS FULL. A `def` version would need a pool token to
#      run, so it would queue behind exactly the saturation it exists to report - the
#      gauge would go dark at the only moment anyone reads it. Same argument as /ping
#      (measured: 0 /ping timeouts with 67 requests queued behind a full pool), and the
#      same reason this is NOT folded into `/health` above: `/health` is sync, does a DB
#      round-trip and an S3 call, and therefore cannot answer under saturation either.
#
# It does no I/O: reading `CapacityLimiter.statistics()` is two `len()` calls over
# in-process state, so it costs the loop microseconds.
@router.get("/health/threadpool")
async def threadpool_status():
    """Live worker-threadpool utilisation - the concurrency ceiling for every blocking
    route handler in this process.

    Exists because saturation was previously only observable AFTER THE FACT, as a
    timeout. 704 of 761 route handlers are plain `def` and therefore run in anyio's
    default thread limiter, whose capacity (40 unless BACKEND_THREADPOOL_SIZE says
    otherwise) is the whole backend's ceiling - uvicorn runs a single worker.

    Watch it during a demo with:

        watch -n1 'curl -s localhost:8000/health/threadpool | jq "{in_use, capacity, queue_depth, saturated}"'

    `queue_depth > 0` is the signal: the pool is full and requests are waiting on each
    other. `in_use` at capacity with `queue_depth == 0` is a pool exactly full and
    coping. See core/threadpool.py for the measured sweep behind the chosen capacity,
    and for the three things anyio will not report (live OS worker-thread count, a
    continuous high-water mark, and total inbound backlog) - each is declared absent
    there rather than replaced with a derived figure.
    """
    from core.threadpool import read_stats

    return read_stats()
