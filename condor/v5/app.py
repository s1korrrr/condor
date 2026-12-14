"""Independent reports-only FastAPI application for the RSI V5 workspace.

This app intentionally does not import ``condor.web.app``, AgentStore,
TickEngine, MCP tools, Hummingbot controls, or any general Condor router.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import re
import stat
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException as StarletteHTTPException

from .agents import AgentCatalog, AgentDefinition
from .candles import MAX_TIMESTAMP, CandleOwner, OwnerUnavailable, validate_query
from .config import Settings, read_secret_file
from .dashboard import dashboard_profile, read_compatibility_path
from .daily_money import BOTS as MONEY_REPORT_BOTS, MAX_REPORT_DAYS, daily_report
from .evidence import MAX_EXPORT, CursorError, SnapshotChangedError, build_id as served_build_id, export_rows, install_log_redaction, registry as gap_registry
from .helm import EXECUTOR_COLUMNS, read_helm_executors, read_helm_status
from .http_pool import SharedSession
from .money import DAY_MS, MoneyLedger, daily as money_daily, helm_row, seconds_to_next_slot, v5_row
from .learning import FixtureLearningAPI, learning_router
from .learning_projection import PROJECTION_PATHS, ResearchOwnerLearningSource
from .paper import PaperObservation, read_paper_status
from .read_bridge import read_research, read_tradepad, research_route, tradepad_route
from .state import StateCapacityError, WorkspaceState
from . import timing
from .upstream import UPSTREAM_AUTH_REJECTION_STATUSES, UpstreamError, V5Upstream

logger = logging.getLogger(__name__)
COOKIE_NAME = "rsi_v5_session"
SESSION_ID_RE = re.compile(r"^[a-f0-9]{32}$")
MARKET_PAGE_COINS = frozenset({"BTC", "ETH", "BNB", "SOL", "XRP"})
MAX_JSON_BODY_BYTES = 16_384
LOGIN_FAILURE_WINDOW_SEC = 60
LOGIN_FAILURE_LIMIT = 8
MAX_LOGIN_FAILURE_KEYS = 1024
MAX_TICKS_PER_LOOP = 96
MIN_LOOP_FREQUENCY_SEC = 900
ADVISOR_TASK_IDS = ("market_context", "source_quality")
# Read and requested only while a paper status file is configured.
PAPER_TASK_ID = "decision_review"
KNOWN_TASK_IDS = (*ADVISOR_TASK_IDS, PAPER_TASK_ID)
_USD_STRING = re.compile(r"^(?:0|[1-9]\d*)(?:\.\d+)?$")
_SCHEDULER_REASON = re.compile(r"[A-Za-z0-9][A-Za-z0-9 _.:,()=-]{0,127}")


def _safe_policy_metadata(
    payload: Any, task_ids: tuple[str, ...] = ADVISOR_TASK_IDS
) -> tuple[dict[str, str], dict[str, Any]]:
    if not isinstance(payload, dict):
        return {}, {}
    raw_budget = payload.get("budget_policy")
    budget: dict[str, str] = {}
    if isinstance(raw_budget, dict):
        for key in (
            "pilot_usd",
            "daily_usd",
            "authorized_ceiling_usd",
            "remaining_pilot_usd",
        ):
            value = raw_budget.get(key)
            if (
                isinstance(value, str)
                and len(value) <= 64
                and _USD_STRING.fullmatch(value)
            ):
                budget[key] = value
    raw_scheduler = payload.get("scheduler")
    scheduler: dict[str, Any] = {}
    if isinstance(raw_scheduler, dict):
        if isinstance(raw_scheduler.get("enabled"), bool):
            scheduler["enabled"] = raw_scheduler["enabled"]
        for key in ("last_status", "last_reason", "task_id", "last_task_id"):
            value = raw_scheduler.get(key)
            if isinstance(value, str) and len(value) <= 128:
                if key == "last_reason" and not _SCHEDULER_REASON.fullmatch(value):
                    continue  # the owner's refusal reason: a short code or sentence, never markup or a path
                if key not in ("task_id", "last_task_id") or value in task_ids:  # last_task_id: the task the owner binds the last result to
                    scheduler[key] = value
        value = raw_scheduler.get("last_attempt_ms")
        if isinstance(value, int) and not isinstance(value, bool) and value > 0:
            scheduler["last_attempt_ms"] = value
    return budget, scheduler


_WATERMARK_REASON = re.compile(r"[A-Z_]{1,32}(?::[a-z_,]{1,96})?")
_ADVISOR_TIME_KEYS = ("requested_at_ms", "received_at_ms", "expires_at_ms", "input_cutoff_ms", "input_available_at_ms")


def _valid_advisor_time(value: Any) -> bool:
    return type(value) is int and 0 < value <= MAX_TIMESTAMP * 1000


def _utc_minute(ms: Any) -> str | None:
    """Format a journal timestamp as "20 Nov 2026 06:12 UTC", or None for a non-time."""
    if not _valid_advisor_time(ms):
        return None
    at = datetime.fromtimestamp(ms / 1000, timezone.utc)
    return f"{at.day} {at:%b %Y %H:%M} UTC"


def _safe_history_advice(advice: Any) -> dict[str, Any]:
    if not isinstance(advice, dict):
        raise ValueError("invalid projected history advice")
    projected: dict[str, Any] = {}
    for key in ("assessment", "summary"):
        if key in advice:
            value = advice[key]
            if not isinstance(value, str) or len(value) > 1_000:
                raise ValueError("invalid projected history text")
            projected[key] = value
    for key, limit, length in (("reason_codes", 8, 64), ("evidence_refs", 32, 128)):
        total_key = f"{key}_total"
        if key in advice or total_key in advice:
            values, total = advice.get(key), advice.get(total_key)
            if (
                not isinstance(values, list) or len(values) > limit
                or any(not isinstance(value, str) or len(value) > length for value in values)
                or type(total) is not int or not len(values) <= total <= 1_000_000
            ):
                raise ValueError("invalid projected history identifiers")
            projected[key], projected[total_key] = values, total
    if "truncated_fields" in advice:
        fields = advice["truncated_fields"]
        if (
            not isinstance(fields, list) or not 1 <= len(fields) <= 2
            or any(not isinstance(field, str) or field not in ("assessment", "summary") for field in fields)
            or fields != sorted(set(fields))
            or any(field not in projected or len(projected[field]) != 1_000 for field in fields)
        ):
            raise ValueError("invalid projected history excerpts")
        projected["truncated_fields"] = fields
    return projected


def _safe_task_latest(task_id: str, payload: Any) -> dict[str, Any]:
    """Project only a report whose request and result both name this task."""
    status = payload.get("status") if isinstance(payload, dict) else None
    result: dict[str, Any] = {
        "task_id": task_id,
        "status": status[:64] if isinstance(status, str) else "UNAVAILABLE",
        "effect": "NONE",
        "record": None,
    }
    watermark = payload.get("validity_watermark") if isinstance(payload, dict) else None
    if isinstance(watermark, dict):
        moved_at, reason = watermark.get("watermark_ms"), watermark.get("reason")
        if (
            type(moved_at) is int
            and moved_at > 0
            and isinstance(reason, str)
            and _WATERMARK_REASON.fullmatch(reason)
        ):
            result["validity_watermark"] = {"watermark_ms": moved_at, "reason": reason}
    record = payload.get("record") if isinstance(payload, dict) else None
    if not isinstance(record, dict):
        return result
    request_input = record.get("input")
    report = record.get("result")
    if (
        not isinstance(request_input, dict)
        or request_input.get("task_id") != task_id
        or not isinstance(report, dict)
        or report.get("task_id") != task_id
    ):
        result["status"] = "TASK_IDENTITY_MISMATCH"
        return result

    safe_report: dict[str, Any] = {"task_id": task_id, "effect": "NONE"}
    for key in ("status", "model", "reason"):
        value = report.get(key)
        if isinstance(value, str) and len(value) <= 256:
            safe_report[key] = value
    rejection = report.get("rejection")
    if isinstance(rejection, str):
        # Application-written by the advisor; never model text.
        safe_report["rejection"] = rejection[:300]
    coverage_status = report.get("coverage_status")
    if isinstance(coverage_status, str) and coverage_status in {
        "COMPLETE_OBSERVED_COHORT", "PARTIAL_OR_UNKNOWN"
    }:
        safe_report["coverage_status"] = coverage_status
    for key in _ADVISOR_TIME_KEYS:
        value = report.get(key)
        if _valid_advisor_time(value):
            safe_report[key] = value
    actual_usd = report.get("actual_usd")
    if actual_usd is None or (
        isinstance(actual_usd, str)
        and len(actual_usd) <= 64
        and _USD_STRING.fullmatch(actual_usd)
    ):
        safe_report["actual_usd"] = actual_usd
    advice = report.get("advice")
    if isinstance(advice, dict):
        safe_advice: dict[str, Any] = {}
        for key in ("assessment", "summary"):
            value = advice.get(key)
            if isinstance(value, str):
                safe_advice[key] = value[:1_000]
        for key, limit, length in (("reason_codes", 8, 64), ("evidence_refs", 32, 128)):
            values = advice.get(key)
            if isinstance(values, list):
                safe_advice[key] = [
                    item[:length] for item in values[:limit] if isinstance(item, str)
                ]
        safe_report["advice"] = safe_advice
    request_id = record.get("request_id")
    safe_record: dict[str, Any] = {"result": safe_report}
    if isinstance(request_id, str) and len(request_id) <= 128:
        safe_record["request_id"] = request_id
    snapshot_id = request_input.get("snapshot_id")
    if isinstance(snapshot_id, str) and len(snapshot_id) <= 128:
        safe_record["snapshot_id"] = snapshot_id
    result["record"] = safe_record
    return result


def _safe_feed_refresh(payload: Any) -> dict[str, Any]:
    if (
        not isinstance(payload, dict)
        or payload.get("schema_version") != "v5-feed-refresh-status.v1"
    ):
        return {"schema_version": "v5-feed-refresh-status.v1", "state": "UNKNOWN"}
    result: dict[str, Any] = {"schema_version": "v5-feed-refresh-status.v1"}
    if payload.get("state") in {"HEALTHY", "FAILED", "RUNNING", "NOT_READY", "UNKNOWN"}:
        result["state"] = payload["state"]
    else:
        result["state"] = "UNKNOWN"
    for key in (
        "last_attempt_at_ms",
        "last_success_at_ms",
        "last_success_cutoff_ms",
        "observed_at_ms",
        "feed_fresh_until_ms",
    ):
        value = payload.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value > 0:
            result[key] = value
    for key, allowed in (
        ("feed_freshness", {"FRESH", "UNAVAILABLE"}),
        ("refresher_status", {"CURRENT", "STALE"}),
    ):
        value = payload.get(key)
        if value in allowed:
            result[key] = value
    error = payload.get("error")
    if isinstance(error, str) and len(error) <= 128:
        result["error"] = error
    return result


class RequestBodyLimit:
    """Enforce the byte cap on wire input before FastAPI JSON decoding."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (
            scope["type"] != "http" or scope["method"] not in {"POST", "PUT", "PATCH"}
            or scope["path"] in PROJECTION_PATHS
        ):
            return await self.app(scope, receive, send)
        data = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            data.extend(message.get("body", b""))
            if len(data) > MAX_JSON_BODY_BYTES:
                return await JSONResponse(
                    {"detail": {"code": "request_too_large"}}, status_code=413
                )(scope, receive, send)
            if not message.get("more_body", False):
                break
        delivered = False

        async def replay():
            nonlocal delivered
            if not delivered:
                delivered = True
                return {"type": "http.request", "body": bytes(data), "more_body": False}
            return await receive()

        return await self.app(scope, replay, send)


class LoginBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(min_length=16, max_length=4096)


class ReportLoopBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    loop_id: str = Field(min_length=1, max_length=64)
    frequency_sec: int = Field(ge=MIN_LOOP_FREQUENCY_SEC, le=86_400)
    max_ticks: int = Field(ge=1, le=MAX_TICKS_PER_LOOP)


class NotesBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str = Field(max_length=8_000)


def create_app(
    *,
    settings: Settings | None = None,
    upstream: V5Upstream | Any | None = None,
    state: WorkspaceState | None = None,
    catalog: AgentCatalog | None = None,
    static_dir: Path | None = None,
    clock=lambda: time.time_ns() // 1_000_000,
    learning_source: FixtureLearningAPI | None = None,
    projection_source: ResearchOwnerLearningSource | None = None,
    reuse_bridge_connections: bool = True,
) -> FastAPI:
    config = settings or Settings.from_env()
    store = state or WorkspaceState(config.runtime_root, clock=clock)
    agents = catalog or AgentCatalog(config)
    # The decision-review task exists only with a configured paper status file.
    task_ids = (
        KNOWN_TASK_IDS if config.paper_status_file is not None else ADVISOR_TASK_IDS
    )
    api = upstream or V5Upstream(config)
    # The upstreams can share an origin. Give each its own connection limit.
    bridge_sessions = {
        owner: SharedSession(owner=owner) for owner in ("Tradepad", "Research")
    } if reuse_bridge_connections else {}
    candle_owner = (
        CandleOwner(str(config.candle_store_socket))
        if config.candle_store_socket
        else None
    )
    money = MoneyLedger(config.runtime_root)
    money_task: asyncio.Task | None = None
    # The recorder's own last failure, shown by the money route; a failure never stops the loop.
    money_errors: dict[str, Any] = {"count": 0, "last": None, "at_ms": None}
    active_loop_task: asyncio.Task[dict[str, Any] | None] | None = None
    active_loop_stop: asyncio.Event | None = None
    login_failures: dict[str, list[float]] = {}
    dashboard_token_error_logged = False

    async def money_section(path: str) -> dict | None:
        """The same validated paper read the pages use; None when the owner read is refused or fails."""
        paper = await current_paper()
        if paper is None:
            return None
        try:
            result = read_compatibility_path(path, paper, resolve_paper_reads=True)
            if not (isinstance(result, dict) and "source_route" in result):
                return result if isinstance(result, dict) else None
            payload = await api.observation(result["source_route"])
            read = read_compatibility_path(
                path, paper, paper_read=payload, paper_read_now_ms=clock()
            )
            return read if isinstance(read, dict) else None
        except (HTTPException, UpstreamError):
            return None

    async def money_sample() -> None:
        now = clock()
        rows = []
        if config.paper_status_file is not None:
            prefix = "/api/v1/servers/rsibot-v5/"
            wallet = await money_section(prefix + "account-balances")
            snapshot = wallet.get("snapshot_id") if wallet and wallet.get("state") == "available" else None
            pin = "?" + urlencode({"snapshot_id": snapshot}) if snapshot else ""
            accounting = await money_section(prefix + "fleet/accounting" + pin)
            rows.append(v5_row(wallet, accounting, now))
        if config.helm_status_file is not None:
            # Judge Helm's file against the time it is read, not the slot time taken before the paper reads (those
            # can take seconds, and Helm rewrites its status every second, which read as clock skew).
            helm = await run_in_threadpool(read_helm_status, config.helm_status_file, now=clock() / 1000)
            rows.append(helm_row(helm, now))
        if rows:
            await run_in_threadpool(money.append, rows)

    async def money_loop() -> None:
        while True:
            try:
                await money_sample()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                # Counted and shown on the page (the missing sample is itself the gap). Writing a gap row could fail
                # the same way (for example a full disk), so the failure is kept in memory, not retried here.
                money_errors.update(count=money_errors["count"] + 1, last=type(exc).__name__, at_ms=clock())
            await asyncio.sleep(seconds_to_next_slot(clock()))

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        nonlocal money_task
        if config.money_sampler:
            money_task = asyncio.create_task(money_loop())
        try:
            yield
        finally:
            if money_task is not None:
                money_task.cancel()
                try:
                    await money_task
                except asyncio.CancelledError:
                    pass
            if active_loop_task is not None and not active_loop_task.done():
                active_loop_task.cancel()
                try:
                    await active_loop_task
                except asyncio.CancelledError:
                    pass
            close = getattr(store, "close", None)
            try:
                if callable(close):
                    close()
            finally:
                try:
                    await asyncio.gather(*(session.close() for session in bridge_sessions.values()))
                finally:
                    api_close = getattr(api, "close", None)  # V5Upstream owns a shared session; test doubles have none
                    if api_close is not None:
                        await api_close()

    app = FastAPI(
        title="RSI V5 Workspace",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    install_log_redaction(__name__, "uvicorn.access", "uvicorn.error")
    app.add_middleware(RequestBodyLimit)
    app.state.v5_settings = config
    app.state.v5_state = store
    app.state.v5_catalog = agents

    @app.middleware("http")
    async def safe_headers(request: Request, call_next):
        # scope["path"], not request.url: building the URL decodes the raw query string, which a hostile non-UTF-8
        # query must not be able to fail before the route rejects it.
        timed, token = timing.begin() if request.scope["path"].startswith("/api/v5/") else (None, None)
        try:
            response = await call_next(request)
        except Exception:
            if timed is None:
                raise
            logger.exception("Unhandled V5 request error")
            response = PlainTextResponse("Internal Server Error", status_code=500)
        finally:
            if token is not None:
                timing.end(token)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-V5-Authority"] = "reports-only"
        if timed is not None:
            response.headers["Server-Timing"] = timed.header()
        # Every response: HTML entry routes include /agents, /sessions/... and
        # /settings, and JSON never needs a weaker policy.
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
            "script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
        )
        return response

    def dashboard_token() -> str:
        nonlocal dashboard_token_error_logged
        token = read_secret_file(config.dashboard_token_file)
        if not token:
            if not dashboard_token_error_logged:
                logger.error(
                    "V5 dashboard token file is unreadable or invalid; "
                    "check the V5_DASHBOARD_TOKEN_FILE mount and permissions"
                )
                dashboard_token_error_logged = True
            raise HTTPException(503, detail={"code": "server_token_unavailable"})
        dashboard_token_error_logged = False
        return token

    def caller_key(request: Request) -> str:
        host = request.client.host if request.client else "unknown"
        try:
            return str(ipaddress.ip_address(host))
        except ValueError:
            return "unknown"

    def check_origin(request: Request) -> None:
        origin = request.headers.get("origin", "").rstrip("/")
        site = request.headers.get("sec-fetch-site", "")
        if not hmac.compare_digest(
            origin.encode("utf-8"), config.dashboard_origin.encode("utf-8")
        ):
            raise HTTPException(403, detail={"code": "same_origin_required"})
        if site and site not in {"same-origin", "none"}:
            raise HTTPException(403, detail={"code": "same_origin_required"})

    async def require_auth(request: Request) -> None:
        expected = dashboard_token()
        supplied = request.cookies.get(COOKIE_NAME, "")
        if not supplied or not hmac.compare_digest(supplied, expected):
            if projection is not None and request.url.path in PROJECTION_PATHS:
                projection.invalidate()
            raise HTTPException(401, detail={"code": "authentication_required"})

    # Production projection source only when fully configured (V5_LEARNING_*); otherwise the routes answer a
    # typed UNAVAILABLE. A fixture source is only ever injected explicitly (tests) and never replaces a failed read.
    projection = projection_source or (
        ResearchOwnerLearningSource(config.learning_projection, clock=clock)
        if config.learning_projection is not None
        else None
    )
    app.include_router(
        learning_router(
            source=learning_source or FixtureLearningAPI(),
            require_auth=require_auth,
            check_origin=check_origin,
            now=clock,
            projection=projection,
        )
    )

    @app.get("/health")
    async def health():
        return {
            "status": "RUNNING",
            "readiness": "UNCHECKED",
            "execution_enabled": False,
            "authority": "reports-only",
        }

    @app.get("/api/v5/auth")
    async def auth_status(request: Request):
        token = dashboard_token()
        supplied = request.cookies.get(COOKIE_NAME, "")
        authenticated = bool(supplied and hmac.compare_digest(supplied, token))
        if authenticated and projection is not None:
            scope = {
                "authenticated": True,
                "learning_scope_id": projection.config.scope_id,
                "learning_scope_membership": projection.config.membership.summary(),
            }
            if projection.config.stage_b:
                return {
                    **scope,
                    "learning_scope_sha256": projection.config.scope_sha256,
                    "learning_projection_revision": projection.config.projection_revision,
                }
            return scope
        return {"authenticated": authenticated}

    def paper_observation() -> PaperObservation | None:
        """One bounded read of the configured paper status; None when not configured."""
        if config.paper_status_file is None:
            return None
        started = time.perf_counter()
        try:
            return read_paper_status(config.paper_status_file, now=clock() / 1000)
        finally:
            timing.record_parse(time.perf_counter() - started)

    async def current_paper() -> PaperObservation | None:
        if config.paper_status_file is None:
            return None
        return await run_in_threadpool(paper_observation)

    def paper_blocker(paper: PaperObservation | None) -> str | None:
        if paper is None:
            return "paper_owner_unbound"
        if paper.state == "STALE":
            return "paper_owner_stale"
        if paper.state != "FRESH":
            return f"paper_owner_unavailable:{paper.reason}"
        return None

    @app.get("/api/v5/dashboard/profile", dependencies=[Depends(require_auth)])
    async def dashboard_compatibility_profile():
        paper = await current_paper()
        profile = dashboard_profile() if paper is None else dashboard_profile(paper)
        if config.research_url:
            profile["readiness"].update(research_owner="CONFIGURED", research_owner_reason="Configured; owner reachability is not yet checked.")
        if config.tradepad_url and config.tradepad_campaign_id:
            profile["readiness"].update(tradepad_owner="CONFIGURED", tradepad_owner_reason="Configured; owner reachability is not yet checked.")
        if config.tradepad_campaign_id:
            profile["tradepad_campaign_id"] = config.tradepad_campaign_id
        if candle_owner is not None:
            profile["candle_store"] = {"configured": True}
        return profile

    @app.get("/api/v5/money", dependencies=[Depends(require_auth)])
    async def money_read(range: str = Query(default="7d", pattern="^(24h|7d)$")):
        """Recorded money samples (read-only): raw rows for the range and daily summaries from the whole record."""
        now = clock()
        span = {"24h": 86_400_000, "7d": 7 * 86_400_000}[range]
        record = await run_in_threadpool(money.read, 0)
        started = record[0]["at_ms"] if record else None
        report_end = (now // DAY_MS + 1) * DAY_MS
        window_start = report_end - MAX_REPORT_DAYS * DAY_MS
        earliest = min((row["at_ms"] for row in record if row.get("bot") in MONEY_REPORT_BOTS
                        and 0 <= row["at_ms"] <= now), default=now)
        report_start = max(window_start, earliest // DAY_MS * DAY_MS)
        report = await run_in_threadpool(daily_report, record, report_start, report_end, now)
        return JSONResponse(
            {"sampler": config.money_sampler, "started_at_ms": started, "now_ms": now, "range": range,
             "rows": [row for row in record if row["at_ms"] >= now - span], "daily": money_daily(record), "daily_report": report, "recorder_errors": dict(money_errors)},
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/v5/helm", dependencies=[Depends(require_auth)])
    async def helm_status():
        """Read-only Helm paper runtime status; never a control path."""
        if config.helm_status_file is None:
            return JSONResponse({"state": "UNBOUND", "reason": "V5_HELM_STATUS_FILE is not configured", "bot": None, "status": None}, headers={"Cache-Control": "no-store"})
        result = await run_in_threadpool(read_helm_status, config.helm_status_file, now=clock() / 1000)
        return JSONResponse(result, headers={"Cache-Control": "no-store"})

    @app.get("/api/v5/evidence/gaps", dependencies=[Depends(require_auth)])
    async def evidence_gaps():
        """The one gap registry: what an owner does not publish, who owns it and the id the pages cite."""
        return JSONResponse({"effect": "NONE", "gaps": gap_registry()}, headers={"Cache-Control": "no-store"})

    @app.get("/api/v5/helm/executors", dependencies=[Depends(require_auth)])
    async def helm_executors(cursor: str | None = None, limit: int = 50, since: float | None = None, until: float | None = None,
                             format: str = "page"):
        """Stable cursor paging over every Helm executor the status file publishes; ``format=csv|json`` exports the window.

        Newest first by (opened_at, id). ``since`` is inclusive and ``until`` exclusive (epoch seconds). An export
        needs a window, returns at most MAX_EXPORT rows and says when it was cut. It reads only the status file.
        """
        if config.helm_status_file is None:
            return JSONResponse({"state": "UNBOUND", "reason": "V5_HELM_STATUS_FILE is not configured", "bot": None, "executors": None}, headers={"Cache-Control": "no-store"})
        if format not in ("page", "csv", "json"):
            raise HTTPException(422, detail={"code": "format_invalid"})
        exporting = format != "page"
        if exporting and (since is None or until is None or until <= since):
            raise HTTPException(422, detail={"code": "export_window_required"})
        if exporting and cursor is not None:
            # An export is the whole requested window from one snapshot; a cursor would skip rows that its coverage counts
            # could then not tell apart from rows outside the window.
            raise HTTPException(422, detail={"code": "export_takes_no_cursor"})
        try:
            result = await run_in_threadpool(
                read_helm_executors, config.helm_status_file, now=clock() / 1000, cursor=cursor,
                limit=MAX_EXPORT if exporting else limit, since=since, until=until, maximum=MAX_EXPORT if exporting else 200,
            )
        except SnapshotChangedError:
            raise HTTPException(409, detail={"code": "cursor_snapshot_changed"}) from None
        except CursorError:
            raise HTTPException(422, detail={"code": "cursor_invalid"}) from None
        if not exporting or result["executors"] is None:
            return JSONResponse(result, headers={"Cache-Control": "no-store"})
        executors = result["executors"]
        truncated = executors["next_cursor"] is not None
        # The export says what the page says: how many rows the owner published, whether that count is confirmed, why not
        # and how many published values were withheld. It is complete when every published row in the requested scope is in
        # the file. Rows without an event time cannot be placed in or out of a window, so they make it incomplete; rows with
        # a time outside the requested window are out of scope, counted in outside_window but not a gap.
        untimed = executors["untimed"]
        outside_window = max(0, executors["published"] - untimed - executors["in_window"])
        incomplete = [
            *executors["incomplete"],
            *(["untimed_rows_not_in_window"] if untimed else []),
            *(["export_truncated"] if truncated else []),
        ]
        complete = executors["complete"] and executors["returned"] == executors["published"] - outside_window and not incomplete
        meta = {
            "complete": complete, "incomplete": incomplete, "truncated": truncated,
            "published": executors["published"], "returned": executors["returned"], "withheld": executors["withheld"],
            "untimed": untimed, "outside_window": outside_window,
        }
        media, body = export_rows(executors["rows"], EXECUTOR_COLUMNS, format, meta)
        return Response(body, media_type=media, headers={
            "Cache-Control": "no-store", "X-Export-Truncated": "true" if truncated else "false",
            "X-Export-Complete": "true" if complete else "false",
            "X-Export-Incomplete": ",".join(incomplete),
            "X-Export-Untimed": str(untimed), "X-Export-Outside-Window": str(outside_window),
            "X-Export-Withheld": str(executors["withheld"]),
            "X-Export-Published": str(executors["published"]), "X-Export-Returned": str(executors["returned"]),
            "Content-Disposition": f'attachment; filename="helm-executors.{format}"',
        })

    @app.get("/api/v5/candle-store/{view}", dependencies=[Depends(require_auth)])
    async def candle_store_read(view: str, request: Request):
        if candle_owner is None:
            raise HTTPException(404)
        try:
            query = validate_query(view, list(request.query_params.multi_items()))
        except KeyError:
            raise HTTPException(404) from None
        except ValueError:
            raise HTTPException(422, detail={"code": "invalid_candle_query"}) from None
        started = time.perf_counter()
        try:
            data = await (
                candle_owner.read_summary()
                if view == "summary"
                else candle_owner.read(view, query)
            )
            return JSONResponse(
                {"state": "AVAILABLE", "reason": None, "data": data},
                headers={"Cache-Control": "no-store"},
            )
        except OwnerUnavailable as exc:
            return JSONResponse(
                {"state": "UNAVAILABLE", "reason": str(exc), "data": None},
                status_code=503,
                headers={"Cache-Control": "no-store"},
            )
        finally:
            timing.record_owner(time.perf_counter() - started)

    @app.get("/api/v5/dashboard/read", dependencies=[Depends(require_auth)])
    async def dashboard_compatibility_read(
        path: str = Query(min_length=1, max_length=2048),
    ):
        tradepad = tradepad_route(path, config.tradepad_campaign_id)
        if tradepad is not None:
            raw = await read_tradepad(config.tradepad_url, *tradepad, bridge_sessions.get("Tradepad"))
            return Response(raw, media_type="application/json", headers={"Cache-Control": "no-store"})
        research = research_route(path)
        if research is not None:
            raw = await read_research(config.research_url, *research, bridge_sessions.get("Research"))
            return Response(raw, media_type="application/json", headers={"Cache-Control": "no-store"})
        paper = await current_paper()
        result = (
            read_compatibility_path(path)
            if paper is None
            else read_compatibility_path(path, paper, resolve_paper_reads=True)
        )
        if paper is not None and isinstance(result, dict) and "source_route" in result:
            if (
                result.get("section") == "operations"
                and config.host_operations_file is not None
            ):
                from .host_operations import read_host_operations

                try:
                    payload = await asyncio.to_thread(
                        read_host_operations, config.host_operations_file, clock()
                    )
                except (OSError, ValueError):
                    raise HTTPException(
                        503, detail={"code": "HOST_OPERATIONS_INVALID"}
                    ) from None
                read_at_ms = clock()
                payload = dict(
                    payload,
                    bot_id=paper.bot_name,
                    read_at_ms=read_at_ms,
                    observed_at_ms=payload.get("observed_at_ms"),
                    source_at_ms=payload.get("generated_at_ms"),
                    capabilities=[],
                    source={"owner": "host_monitor_export"},
                )
                return read_compatibility_path(
                    path, paper, paper_read=payload, paper_read_now_ms=read_at_ms
                )
            try:
                payload = await api.observation(result["source_route"])
            except UpstreamError as exc:
                if exc.http_status in UPSTREAM_AUTH_REJECTION_STATUSES:
                    raise HTTPException(
                        502, detail={"code": "upstream_auth_rejected"}
                    ) from None
                if result.get("section") == "accounting" and exc.http_status in {
                    404,
                    501,
                }:
                    result.pop("source_route")
                    result.update(
                        state="collecting",
                        reason="Lifetime accounting export is not yet published by the observation API.",
                    )
                    return result
                raise HTTPException(
                    exc.http_status,
                    detail={"code": exc.code, **exc.upstream_detail},
                ) from exc
            return read_compatibility_path(
                path, paper, paper_read=payload, paper_read_now_ms=clock()
            )
        return result

    @app.post("/api/v5/auth/login")
    async def login(payload: LoginBody, request: Request, response: Response):
        check_origin(request)
        expected = dashboard_token()
        if not hmac.compare_digest(payload.token.encode(), expected.encode("ascii")):
            now = time.monotonic()
            key = caller_key(request)
            if key not in login_failures and len(login_failures) >= MAX_LOGIN_FAILURE_KEYS:
                for caller, recorded in list(login_failures.items()):
                    if now - recorded[-1] >= LOGIN_FAILURE_WINDOW_SEC:
                        del login_failures[caller]
                if len(login_failures) >= MAX_LOGIN_FAILURE_KEYS:
                    raise HTTPException(429, detail={"code": "login_rate_limited"})
            attempts = [
                stamp
                for stamp in login_failures.get(key, [])
                if now - stamp < LOGIN_FAILURE_WINDOW_SEC
            ]
            if len(attempts) >= LOGIN_FAILURE_LIMIT:
                raise HTTPException(429, detail={"code": "login_rate_limited"})
            attempts.append(now)
            login_failures[key] = attempts
            raise HTTPException(401, detail={"code": "invalid_dashboard_token"})
        response.set_cookie(
            COOKIE_NAME,
            expected,
            httponly=True,
            secure=config.cookie_secure,
            samesite="strict",
            path="/",
            max_age=86_400,
        )
        return {"authenticated": True}

    @app.post("/api/v5/auth/logout")
    async def logout(
        request: Request, response: Response, _auth: None = Depends(require_auth)
    ):
        check_origin(request)
        response.delete_cookie(
            COOKIE_NAME,
            path="/",
            secure=config.cookie_secure,
            httponly=True,
            samesite="strict",
        )
        return {"authenticated": False}

    async def authorized_post(request: Request):
        check_origin(request)
        await require_auth(request)

    async def get_json(path: str) -> dict[str, Any]:
        return await api.observation(path)

    @app.get("/api/v5/advisor/history", dependencies=[Depends(require_auth)])
    async def advisor_history(request: Request):
        params = request.query_params.multi_items()
        if len(params) != 2 or set(key for key, _ in params) != {"task_id", "limit"}:
            raise HTTPException(400, detail={"code": "INVALID_HISTORY_QUERY"})
        values = dict(params)
        task_id, limit = values["task_id"], values["limit"]
        if (
            task_id not in KNOWN_TASK_IDS
            or re.fullmatch(r"[1-5]", limit) is None
            or request.scope["query_string"] not in {
                f"task_id={task_id}&limit={limit}".encode(),
                f"limit={limit}&task_id={task_id}".encode(),
            }
        ):
            raise HTTPException(400, detail={"code": "INVALID_HISTORY_QUERY"})
        try:
            payload = await api.observation(
                f"/v1/advice/history/projected?task_id={task_id}&limit={limit}"
            )
        except UpstreamError as exc:
            code = "ADVISOR_PROJECTED_HISTORY_UNAVAILABLE" if exc.http_status in {404, 405} else "ADVISOR_HISTORY_UNAVAILABLE"
            raise HTTPException(503, detail={"code": code}) from None
        records = payload.get("records") if isinstance(payload, dict) else None
        if (
            not isinstance(records, list)
            or len(records) > int(limit)
            or payload.get("effect") != "NONE"
        ):
            raise HTTPException(502, detail={"code": "INVALID_HISTORY_RESPONSE"})
        projected = []
        for record in records:
            if (
                not isinstance(record, dict)
                or record.get("task_id") != task_id
                or not isinstance(record.get("request_id"), str)
                or not 0 < len(record["request_id"]) <= 128
                or not isinstance(record.get("status"), str)
                or record.get("effect") != "NONE"
                or not any(key in record for key in _ADVISOR_TIME_KEYS[:2])
                or any(key in record and not _valid_advisor_time(record[key]) for key in _ADVISOR_TIME_KEYS)
            ):
                raise HTTPException(502, detail={"code": "INVALID_HISTORY_RESPONSE"})
            try:
                advice = _safe_history_advice(record.get("advice", {}))
            except ValueError:
                raise HTTPException(502, detail={"code": "INVALID_HISTORY_RESPONSE"}) from None
            if record["status"] == "RESULT_NOT_PUBLISHED":
                projected.append({
                    "task_id": task_id, "status": "RESULT_NOT_PUBLISHED",
                    "effect": "NONE", "record": None,
                })
                continue
            item = _safe_task_latest(task_id, {"status": "HISTORY", "record": {
                "request_id": record["request_id"], "input": {"task_id": record["task_id"]}, "result": record,
            }})
            if item["record"] is None:
                raise HTTPException(502, detail={"code": "INVALID_HISTORY_RESPONSE"})
            if "advice" in record:
                item["record"]["result"]["advice"] = advice
            projected.append(item)
        return {"effect": "NONE", "records": projected}

    def task_rows(payload: dict[str, Any]) -> list[dict[str, Any]]:
        rows = payload.get("tasks", [])
        allowed = set(task_ids)
        credential_status = payload.get("credential_status")
        if credential_status not in {"READY", "API_KEY_REQUIRED"}:
            credential_status = None
        result = []
        if not isinstance(rows, list):
            return result
        for row in rows[:16]:
            if not isinstance(row, dict) or row.get("task_id") not in allowed:
                continue
            profile = {"task_id": row["task_id"]}
            if isinstance(row.get("model"), str):
                profile["model"] = row["model"][:128]
            if isinstance(row.get("enabled"), bool):
                profile["enabled"] = row["enabled"]
            else:
                profile["enablement_error"] = (
                    "task_enablement_invalid"
                    if "enabled" in row
                    else "task_enablement_not_published"
                )
            if isinstance(row.get("reason"), str):
                profile["reason"] = row["reason"][:200]
            if credential_status in {"READY", "API_KEY_REQUIRED"}:
                profile["credential_status"] = credential_status
            result.append(profile)
        return result

    def task_ready(task_id: str, rows: list[dict[str, Any]]) -> tuple[bool, str | None]:
        profile = next((item for item in rows if item.get("task_id") == task_id), None)
        if profile is None:
            return False, "task_profile_unavailable"
        if profile.get("enabled") is not True and profile.get("enabled") is not False:
            return False, (
                "task_enablement_invalid"
                if profile.get("enablement_error") == "task_enablement_invalid"
                else "task_enablement_not_published"
            )
        if profile.get("enabled") is False:
            reason = profile.get("reason")
            return False, (
                str(reason)[:200]
                if isinstance(reason, str) and reason
                else "task_disabled"
            )
        return True, None

    def safe_advisor_status(status: dict[str, Any]) -> dict[str, Any]:
        allowed = (
            "enabled",
            "model",
            "calls_today",
            "spent_usd",
            "reserved_usd",
            "mode",
            "effect",
            "journal_status",
            "baseline_binding_hash",
            "native_v5_parity",
        )
        return {key: status[key] for key in allowed if key in status}

    def apply_task_status(
        agent: AgentDefinition,
        rows: list[dict[str, Any]],
        paper: PaperObservation | None = None,
    ) -> dict[str, Any]:
        value = agent.summary()
        if agent.task_id:
            ready, reason = task_ready(agent.task_id, rows)
            blockers = [] if ready else [reason or "task_enablement_not_published"]
            if agent.id in agents.paper_roles:
                owner = paper_blocker(paper)
                blockers = ([owner] if owner else []) + blockers
                if blockers:
                    # A blocked paper role exposes no tools (empty means deny all).
                    value["tools"] = []
            if blockers:
                value["status"] = "blocked"
                value["blockers"] = blockers
            else:
                profile = next(
                    (item for item in rows if item.get("task_id") == agent.task_id), {}
                )
                model = profile.get("model")
                value["model"] = model[:128] if isinstance(model, str) else None
        return value

    async def collect_sources() -> (
        tuple[dict[str, Any], list[dict[str, Any]], list[str]]
    ):
        paths = {
            "context": "/v1/context",
            "source_refresh": "/v1/source/status",
            "identity": "/v1/identity",
            "advisor": "/v1/advice/status",
        }
        names = list(paths)
        results = await asyncio.gather(
            *(get_json(paths[name]) for name in names),
            api.task_profiles(),
            *(api.latest_task_report(task_id) for task_id in task_ids),
            return_exceptions=True,
        )
        source: dict[str, Any] = {}
        errors: list[str] = []
        for name, result in zip(names, results[: len(names)]):
            if isinstance(result, BaseException):
                errors.append(
                    f"{name}:{result.code if isinstance(result, UpstreamError) else 'unavailable'}"
                )
            else:
                source[name] = (
                    _safe_feed_refresh(result) if name == "source_refresh" else result
                )
        task_result = results[len(names)]
        if isinstance(task_result, BaseException):
            errors.append(
                f"task_profiles:{task_result.code if isinstance(task_result, UpstreamError) else 'unavailable'}"
            )
            rows = []
        else:
            rows = task_rows(task_result)
            source["budget_policy"], source["scheduler"] = _safe_policy_metadata(
                task_result, task_ids
            )
        latest_by_task: dict[str, dict[str, Any]] = {}
        for task_id, report_result in zip(task_ids, results[len(names) + 1 :]):
            if isinstance(report_result, BaseException):
                errors.append(
                    f"latest_{task_id}:{report_result.code if isinstance(report_result, UpstreamError) else 'unavailable'}"
                )
                latest_by_task[task_id] = _safe_task_latest(task_id, None)
            else:
                latest_by_task[task_id] = _safe_task_latest(task_id, report_result)
        source["latest_by_task"] = latest_by_task
        return source, rows, errors

    def blocking_errors(errors: list[str], task_id: str | None) -> list[str]:
        """A missing decision-review report never blocks the market roles."""
        return [
            error
            for error in errors
            if task_id == PAPER_TASK_ID
            or not error.startswith(f"latest_{PAPER_TASK_ID}:")
        ]

    @app.get("/api/v5/workspace", dependencies=[Depends(require_auth)])
    async def workspace():
        source, rows, errors = await collect_sources()
        context = source.get("context")
        identity = source.get("identity", {})
        status = safe_advisor_status(source.get("advisor", {}))
        budget = {
            key: source["advisor"][key]
            for key in ("calls_today", "spent_usd", "reserved_usd")
            if key in source.get("advisor", {})
        }
        if "budget" in source.get("advisor", {}) and isinstance(
            source["advisor"]["budget"], dict
        ):
            budget.update(
                {
                    key: value
                    for key, value in source["advisor"]["budget"].items()
                    if key in {"calls_today", "spent_usd", "reserved_usd"}
                }
            )
        status.update(budget)
        source_error = ";".join(errors) if errors else None
        paper = await current_paper()
        sessions = store.sessions()
        return {
            "schema_version": "v5-workspace.v1",
            "identity": {
                "name": "RSI V5",
                "host": "razer",
                "mode": "reports-only",
                "execution_enabled": False,
                "baseline_binding": None,
                "upstream_revision": identity.get(
                    "upstream_revision",
                    identity.get("revision", identity.get("api_declared_commit")),
                ),
            },
            "context": context,
            "source_refresh": source.get(
                "source_refresh",
                {"schema_version": "v5-feed-refresh-status.v1", "state": "UNKNOWN"},
            ),
            "advisor": {
                **status,
                "task_profiles": rows,
                "latest_by_task": source.get("latest_by_task", {}),
                "budget_policy": source.get("budget_policy", {}),
                "scheduler": source.get("scheduler", {}),
            },
            "agents": [
                apply_task_status(agent, rows, paper)
                for agent_id in agents.ids()
                if (agent := agents.get(agent_id)) is not None
            ],
            "sessions": sessions,
            "storage": store.storage_status(),
            "source_error": source_error,
        }

    def agent_or_404(agent_id: str) -> AgentDefinition:
        agent = agents.get(agent_id)
        if agent is None:
            raise HTTPException(404, detail={"code": "agent_not_found"})
        return agent

    @app.get("/api/v5/agents/{agent_id}", dependencies=[Depends(require_auth)])
    async def agent_detail(agent_id: str):
        agent = agent_or_404(agent_id)
        _, rows, errors = await collect_sources()
        value = apply_task_status(agent, rows, await current_paper())
        value.update(
            playbook=agent.playbook,
            skills=[dict(skill) for skill in agent.skills],
            notes=agent.notes,
            policy={
                # The effective allowlist: a blocked paper role exposes none.
                "allowed_tools": list(value["tools"]),
                "execution_enabled": False,
                "tool_policy_mode": "explicit_v5_allowlist",
                "empty_allowlist_means": "deny_all",
            },
            source_error=";".join(errors) if errors else None,
        )
        return value

    async def authorized_mutation(request: Request):
        await authorized_post(request)

    def session_response(session_id: str) -> dict[str, Any]:
        value = store.session(session_id)
        if value is None:
            raise HTTPException(404, detail={"code": "session_not_found"})
        return value

    @app.post("/api/v5/agents/{agent_id}/inspect")
    async def inspect_agent(agent_id: str, request: Request):
        await authorized_mutation(request)
        agent_or_404(agent_id)  # unknown agents are 404 before any session exists
        try:
            session = store.create_session(
                agent_id, kind="inspect", summary="Source inspection started"
            )
        except StateCapacityError as exc:
            raise HTTPException(
                507, detail={"code": "workspace_storage_capacity"}
            ) from exc
        if agent_id in agents.paper_roles:
            paper = await current_paper()
            blocker = paper_blocker(paper)
            if blocker is not None:
                summary = "Blocked: no fresh read-only V5 paper owner status"
                store.add_tick(
                    session["id"], status="BLOCKED", summary=summary, error=blocker
                )
                store.finish_session(session["id"], "BLOCKED", summary)
                return session_response(session["id"])
            owner = paper.status
            ready = {True: "ready", False: "not ready"}.get(
                owner["ready"], "readiness not published"
            )
            summary = (
                f"Inspected paper status {paper.bot_name}; {ready}; "
                f"controllers={len(owner['controllers'])}; mode=PAPER (simulated wallet)"
            )
            store.add_tick(
                session["id"],
                status="COMPLETED",
                summary=summary,
                evidence_refs=[f"paper:{paper.bot_name}:{owner['process_boot_id']}"],
            )
            store.finish_session(session["id"], "COMPLETED", summary)
            return session_response(session["id"])
        if agent_id == "decision_reviewer":
            summary = (
                "Blocked: exact native V5 baseline and decision trace are not bound"
            )
            store.add_tick(
                session["id"],
                status="BLOCKED",
                summary=summary,
                error="baseline_unbound",
            )
            store.finish_session(session["id"], "BLOCKED", summary)
            return session_response(session["id"])
        try:
            context = await get_json("/v1/context")
        except Exception as exc:
            code = exc.code if isinstance(exc, UpstreamError) else "source_unavailable"
            summary = "Source inspection could not read current market evidence"
            store.add_tick(session["id"], status="FAILED", summary=summary, error=code)
            store.finish_session(session["id"], "FAILED", summary)
            return session_response(session["id"])
        snapshot_id = context.get("snapshot_id") if isinstance(context, dict) else None
        refs = [snapshot_id] if isinstance(snapshot_id, str) and snapshot_id else []
        availability = (
            context.get("available_at_ms") if isinstance(context, dict) else None
        )
        if not refs:
            summary = "Source inspection found no qualified snapshot identity"
            store.add_tick(
                session["id"],
                status="BLOCKED",
                summary=summary,
                error="snapshot_identity_unavailable",
            )
            store.finish_session(session["id"], "BLOCKED", summary)
        else:
            available = _utc_minute(availability)
            summary = f"Inspected source snapshot {snapshot_id}; " + (
                f"available {available}" if available else "availability not reported"
            )
            store.add_tick(
                session["id"], status="COMPLETED", summary=summary, evidence_refs=refs
            )
            store.finish_session(session["id"], "COMPLETED", summary)
        return session_response(session["id"])

    async def perform_report(agent: AgentDefinition, session_id: str) -> dict[str, Any]:
        if agent.task_id is None or agent.id not in agents.report_roles:
            store.add_tick(
                session_id,
                status="BLOCKED",
                summary="This role has no enabled public-data task",
                error="task_not_allowed",
            )
            store.finish_session(
                session_id,
                "BLOCKED",
                "This role is blocked until the native baseline is bound",
            )
            return session_response(session_id)
        if agent.id in agents.paper_roles:
            blocker = paper_blocker(await current_paper())
            if blocker is not None:
                store.add_tick(
                    session_id,
                    status="BLOCKED",
                    summary="No fresh read-only V5 paper owner status",
                    error=blocker,
                )
                store.finish_session(
                    session_id, "BLOCKED", "Paper owner is not bound and fresh"
                )
                return session_response(session_id)
        try:
            source, rows, source_errors = await collect_sources()
            if blocking_errors(source_errors, agent.task_id):
                raise UpstreamError("source_unavailable")
            enabled, reason = task_ready(agent.task_id, rows)
            if not enabled:
                detail = reason or "task_enablement_not_published"
                store.add_tick(
                    session_id,
                    status="BLOCKED",
                    summary="Advisor task is not enabled",
                    error=detail,
                )
                store.finish_session(
                    session_id, "BLOCKED", "Advisor task is not enabled"
                )
                return session_response(session_id)
            context = source.get("context")
            snapshot_id = (
                context.get("snapshot_id") if isinstance(context, dict) else None
            )
            if not isinstance(snapshot_id, str) or not snapshot_id:
                raise UpstreamError("snapshot_identity_unavailable")
            envelope = await api.request_report(agent.task_id, snapshot_id)
            result_status = str(envelope.get("status", "UNKNOWN"))[:64]
            advice = envelope.get("advice")
            summary_text = advice.get("summary") if isinstance(advice, dict) else None
            summary = (
                summary_text
                if isinstance(summary_text, str) and summary_text
                else f"Report request completed with status {result_status}"
            )
            tick_status = (
                "COMPLETED"
                if result_status
                in {"ACCEPTED", "COMPLETED", "CURRENT_REPORT", "HISTORICAL_REPORT"}
                else "BLOCKED"
            )
            if tick_status == "BLOCKED":
                error = str(envelope.get("reason", result_status))[:160]
            else:
                error = None
            evidence_refs = (
                advice.get("evidence_refs", []) if isinstance(advice, dict) else []
            )
            store.add_tick(
                session_id,
                status=tick_status,
                summary=summary,
                evidence_refs=evidence_refs if isinstance(evidence_refs, list) else [],
                report=envelope,
                error=error,
            )
            store.finish_session(session_id, tick_status, summary)
        except UpstreamError as exc:
            status = "BLOCKED" if exc.http_status == 409 else "FAILED"
            summary = (
                "Advisor refused the report request"
                if status == "BLOCKED"
                else "Advisor report request is unavailable"
            )
            refusal = exc.body.get("status") if isinstance(exc.body, dict) else None
            detail = (
                f"{exc.code}:{refusal}"
                if isinstance(refusal, str) and refusal
                else exc.code
            )
            store.add_tick(
                session_id, status=status, summary=summary, error=detail[:128]
            )
            store.finish_session(session_id, status, summary)
        except Exception as exc:
            logger.warning("V5 report request failed: %s", type(exc).__name__)
            summary = "Advisor report request is unavailable"
            store.add_tick(
                session_id,
                status="FAILED",
                summary=summary,
                error="upstream_unavailable",
            )
            store.finish_session(session_id, "FAILED", summary)
        return session_response(session_id)

    @app.post("/api/v5/agents/{agent_id}/report")
    async def request_agent_report(agent_id: str, request: Request):
        await authorized_mutation(request)
        agent = agent_or_404(agent_id)
        try:
            session = store.create_session(
                agent_id, kind="report", summary="Report request started"
            )
        except StateCapacityError as exc:
            raise HTTPException(
                507, detail={"code": "workspace_storage_capacity"}
            ) from exc
        return await perform_report(agent, session["id"])

    async def loop_runner(
        agent: AgentDefinition,
        session_id: str,
        frequency_sec: int,
        max_ticks: int,
        stop: asyncio.Event,
    ) -> dict[str, Any] | None:
        try:
            for _ in range(max_ticks):
                try:
                    await asyncio.wait_for(stop.wait(), timeout=frequency_sec)
                    break
                except asyncio.TimeoutError:
                    pass
                if stop.is_set():
                    break
                # Each loop tick gets a child session journal row and is bounded
                # by the API worker's own call, price and spend caps.
                tick_session = store.create_session(
                    agent.id,
                    kind="report",
                    loop_id=f"{agent.id}_monitor",
                    summary="Loop report tick",
                )
                result = await perform_report(agent, tick_session["id"])
                detail = result.get("ticks", [])
                latest = detail[-1] if detail else {}
                store.add_tick(
                    session_id,
                    status=latest.get("status", "FAILED"),
                    summary=latest.get("summary", "Report tick unavailable"),
                    evidence_refs=latest.get("evidence_refs", []),
                    report=latest.get("report"),
                    error=latest.get("error"),
                )
                current = store.session(session_id)
                if current is None or current["status"] != "RUNNING":
                    return current
            else:
                return store.finish_session(
                    session_id,
                    "COMPLETED",
                    f"Bounded loop completed {max_ticks} report ticks",
                )
            return store.finish_session(session_id, "STOPPED", "Report loop stopped")
        except asyncio.CancelledError:
            store.finish_session(
                session_id,
                "INTERRUPTED",
                "Process stopped; pending work was not replayed",
            )
            raise
        except Exception as exc:
            logger.warning("V5 report loop failed: %s", type(exc).__name__)
            summary = (
                "Report loop stopped because journal capacity was reached"
                if isinstance(exc, StateCapacityError)
                else "Report loop stopped after an internal error"
            )
            return store.finish_session(session_id, "FAILED", summary)

    @app.post("/api/v5/agents/{agent_id}/loops/start")
    async def start_loop(agent_id: str, payload: ReportLoopBody, request: Request):
        nonlocal active_loop_task, active_loop_stop
        await authorized_mutation(request)
        agent = agent_or_404(agent_id)
        allowed_loop = f"{agent_id}_monitor"
        if agent_id not in agents.report_roles or payload.loop_id != allowed_loop:
            raise HTTPException(403, detail={"code": "loop_not_allowed"})
        if agent.id in agents.paper_roles:
            blocker = paper_blocker(await current_paper())
            if blocker is not None:
                raise HTTPException(409, detail={"code": blocker})
        source, rows, errors = await collect_sources()
        if (
            blocking_errors(errors, agent.task_id)
            or not isinstance(source.get("context"), dict)
            or not source["context"].get("snapshot_id")
        ):
            raise HTTPException(409, detail={"code": "source_unavailable"})
        enabled, reason = task_ready(agent.task_id, rows)
        if not enabled:
            raise HTTPException(
                409, detail={"code": reason or "task_enablement_not_published"}
            )
        if active_loop_task is not None and not active_loop_task.done():
            raise HTTPException(409, detail={"code": "active_loop_exists"})
        if store.active_loop() is not None:
            raise HTTPException(409, detail={"code": "active_loop_exists"})
        active_loop_stop = asyncio.Event()
        try:
            session = store.create_session(
                agent_id,
                kind="loop",
                loop_id=allowed_loop,
                summary="Bounded reports-only loop scheduled",
                reserve_bytes=payload.max_ticks * 24 * 1024,
                expected_sessions=payload.max_ticks,
                expected_ticks=payload.max_ticks * 2,
            )
        except StateCapacityError as exc:
            raise HTTPException(
                507, detail={"code": "workspace_storage_capacity"}
            ) from exc
        except RuntimeError as exc:
            raise HTTPException(409, detail={"code": "active_loop_exists"}) from exc
        active_loop_task = asyncio.create_task(
            loop_runner(
                agent,
                session["id"],
                payload.frequency_sec,
                payload.max_ticks,
                active_loop_stop,
            )
        )
        return session_response(session["id"])

    @app.post("/api/v5/sessions/{session_id}/stop")
    async def stop_session(session_id: str, request: Request):
        nonlocal active_loop_task, active_loop_stop
        await authorized_mutation(request)
        if not SESSION_ID_RE.fullmatch(session_id):
            raise HTTPException(404, detail={"code": "session_not_found"})
        session = store.session(session_id)
        if session is None:
            raise HTTPException(404, detail={"code": "session_not_found"})
        if session.get("kind") != "loop":
            raise HTTPException(409, detail={"code": "session_not_a_loop"})
        if session.get("status") != "RUNNING":
            return session
        if active_loop_stop:
            active_loop_stop.set()
        task = active_loop_task
        if task is not None:
            # Let an in-flight upstream call reach its bounded timeout and be
            # journaled. The task carries the terminal receipt through pruning.
            terminal = await task
            if active_loop_task is task:
                active_loop_task = None
                active_loop_stop = None
        else:
            terminal = store.finish_session(
                session_id, "STOPPED", "Report loop stopped by operator"
            )
        if terminal is None:
            raise HTTPException(404, detail={"code": "session_not_found"})
        return terminal

    @app.get("/api/v5/sessions", dependencies=[Depends(require_auth)])
    async def list_sessions():
        return {"sessions": store.sessions()}

    @app.get("/api/v5/sessions/{session_id}", dependencies=[Depends(require_auth)])
    async def get_session(session_id: str):
        if not SESSION_ID_RE.fullmatch(session_id):
            raise HTTPException(404, detail={"code": "session_not_found"})
        return session_response(session_id)

    @app.put("/api/v5/agents/{agent_id}/notes")
    async def put_notes(agent_id: str, payload: NotesBody, request: Request):
        await authorized_mutation(request)
        agent_or_404(agent_id)
        try:
            agents.save_notes(agent_id, payload.text)
        except ValueError as exc:
            raise HTTPException(400, detail={"code": "notes_invalid"}) from exc
        return {"agent_id": agent_id, "notes": payload.text}

    @app.get("/api/v5/settings", dependencies=[Depends(require_auth)])
    async def settings_view():
        source, rows, errors = await collect_sources()
        advisor = source.get("advisor", {})
        identity = source.get("identity", {})
        return {
            "identity": {
                "name": "RSI V5",
                "host": "razer",
                "mode": "reports-only",
                "execution_enabled": False,
                "baseline_binding": None,
                "upstream_revision": identity.get(
                    "upstream_revision",
                    identity.get("revision", identity.get("api_declared_commit")),
                ),
            },
            "model": advisor.get("model"),
            "budget": {
                key: advisor[key]
                for key in (
                    "enabled",
                    "model",
                    "calls_today",
                    "spent_usd",
                    "reserved_usd",
                    "effect",
                )
                if key in advisor
                and (key != "enabled" or isinstance(advisor[key], bool))
            },
            "advisor_enabled_error": (
                "not a boolean"
                if "enabled" in advisor and not isinstance(advisor["enabled"], bool)
                else None
            ),
            "task_profiles": rows,
            "budget_policy": source.get("budget_policy", {}),
            "scheduler": source.get("scheduler", {}),
            "source_refresh": source.get(
                "source_refresh",
                {"schema_version": "v5-feed-refresh-status.v1", "state": "UNKNOWN"},
            ),
            "effective_policy": {
                "allowed_tools": sorted(
                    {
                        tool
                        for spec in agents.specs.values()
                        for tool in spec["allowed_tools"]
                    }
                ),
                "execution_enabled": False,
                "report_requests_require_explicit_user_action": True,
                "provider_key_exposed_to_dashboard": False,
            },
            "source_readiness": "AVAILABLE" if not errors else "PARTIAL",
            "source_error": ";".join(errors) if errors else None,
            "storage": store.storage_status(),
        }

    static_root = (
        static_dir
        or config.frontend_dist
        or Path(__file__).resolve().parents[2] / "frontend" / "dist-v5"
    ).resolve()
    html_path = static_root / "v5.html"
    assets_path = static_root / "assets"
    if assets_path.is_dir():
        app.mount("/assets", StaticFiles(directory=assets_path), name="v5-assets")
    root_media_types = {
        ".png": "image/png",
        ".svg": "image/svg+xml",
        ".jpeg": "image/jpeg",
        ".ico": "image/vnd.microsoft.icon",
    }
    root_static_hashes = {}
    manifest_path = static_root.parent / "v5-reviewed-build.json"
    if manifest_path.is_file() and not manifest_path.is_symlink():
        try:
            manifest = json.loads(manifest_path.read_text())
            files = manifest["files"]
            if not isinstance(files, dict):
                raise ValueError("manifest files must be an object")
            root_static_hashes = {
                name: digest
                for name, digest in files.items()
                if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name)
                and Path(name).suffix in root_media_types
                and isinstance(digest, str)
                and re.fullmatch(r"[0-9a-f]{64}", digest)
            }
        except (OSError, ValueError, KeyError, TypeError):
            logging.getLogger(__name__).warning("V5 root statics withheld: invalid reviewed manifest")
    else:
        logging.getLogger(__name__).warning("V5 root statics withheld: missing reviewed manifest")

    @app.get("/", response_class=HTMLResponse)
    async def root_page():
        if html_path.is_file() and not html_path.is_symlink():
            return FileResponse(html_path, media_type="text/html")
        return HTMLResponse(
            "V5 workspace frontend has not been built.", status_code=503
        )

    @app.get("/api/v5/build")
    async def served_build():
        """The entry script of the page being served, so an open page can tell it has been replaced."""
        return JSONResponse({"build_id": served_build_id(html_path)}, headers={"Cache-Control": "no-store"})

    @app.get("/condor_old.jpeg")
    async def dashboard_logo():
        image = static_root / "condor_old.jpeg"
        if not image.is_file() or image.is_symlink():
            raise HTTPException(404)
        return FileResponse(image, media_type="image/jpeg")

    for ui_path in (
        "/market",
        "/capital",
        "/bots",
        "/helm",
        "/money",
        "/operations",
        "/system",
        "/system/checks",
        "/system/data-feeds",
        "/system/engine-inputs",
        "/system/readiness",
        "/system/settings",
        "/system/operations",
        "/research",
        "/learning",
        "/research-factory",
        "/decision-lineage",
        "/backtests",
        "/settings",
        "/market/evidence",
        "/market/candles",
        "/market/stocks",
        "/v5/readiness",
        "/agents",
        "/agents/decisions",
        "/decisions",
        "/sessions",
    ):
        app.add_api_route(
            ui_path,
            root_page,
            methods=["GET"],
            response_class=HTMLResponse,
            include_in_schema=False,
        )

    @app.get("/agents/{agent_id}", response_class=HTMLResponse)
    async def agent_page(agent_id: str):
        if agent_id not in agents.ids():
            raise HTTPException(404)
        return await root_page()

    @app.get("/sessions/{session_id}", response_class=HTMLResponse)
    async def session_page(session_id: str):
        if not SESSION_ID_RE.fullmatch(session_id):
            raise HTTPException(404)
        return await root_page()

    @app.get("/market/{coin}", response_class=HTMLResponse)
    async def market_coin_page(coin: str):
        # A linkable coin detail (/market/BTC); only the coins the Market page shows.
        if coin not in MARKET_PAGE_COINS:
            raise HTTPException(404)
        return await root_page()

    def root_static(request: Request):
        asset_name = request.url.path.removeprefix("/")
        name = "favicon.svg" if asset_name == "favicon.ico" and asset_name not in root_static_hashes else asset_name
        digest = root_static_hashes.get(name)
        image = static_root / name
        if digest is None:
            raise HTTPException(404)
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
        limit = 8 * 1024 * 1024
        try:
            descriptor = os.open(image, flags)
            try:
                metadata = os.fstat(descriptor)
                if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > limit:
                    raise HTTPException(404)
                with os.fdopen(descriptor, "rb", closefd=False) as source:
                    content = source.read(limit + 1)
            finally:
                os.close(descriptor)
        except OSError:
            raise HTTPException(404) from None
        if len(content) > limit or not hmac.compare_digest(hashlib.sha256(content).hexdigest(), digest):
            raise HTTPException(404)
        return Response(
            b"" if request.method == "HEAD" else content,
            media_type=root_media_types[image.suffix],
            headers={"content-length": str(len(content))},
        )

    root_static_names = set(root_static_hashes) - {"condor_old.jpeg"}
    if "favicon.svg" in root_static_hashes:
        root_static_names.add("favicon.ico")
    for asset_name in sorted(root_static_names):
        app.add_api_route(
            f"/{asset_name}", root_static, methods=["GET", "HEAD"], include_in_schema=False
        )

    @app.exception_handler(StarletteHTTPException)
    async def not_found_page(request: Request, exc: StarletteHTTPException):
        # A browser asking for an unknown page gets the app (status 404), which shows "Page not found" with a way back,
        # instead of raw JSON. API, asset and non-GET requests keep the JSON error unchanged.
        page = (
            exc.status_code == 404
            and request.method == "GET"
            and not request.url.path.startswith(("/api/", "/assets/"))
            and "text/html" in request.headers.get("accept", "")
            and html_path.is_file()
            and not html_path.is_symlink()
        )
        if page:
            return FileResponse(html_path, media_type="text/html", status_code=404)
        return JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=getattr(exc, "headers", None))

    return app
