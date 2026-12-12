"""Authenticated, server-scoped reads from explicit local reporting sources."""

from __future__ import annotations

import asyncio
import json
import os
import re
import stat
import time
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response

from condor.web.auth import get_current_user
from condor.web import holdings
from condor.web.models import WebUser
from config_manager import get_config_manager

router = APIRouter(prefix='/trading-visuals', tags=['trading-visuals'])
REPORTING_MAX_BYTES = 16 * 1024 * 1024
HOME_WATCH_MAX_BYTES = 1024 * 1024
REPORTING_TOTAL_TIMEOUT = 20.0
READ_ROUTES = frozenset({
    'operations', 'health', 'bootstrap', 'overview', 'bots', 'orders', 'fills', 'executors',
    'positions', 'pnl-series', 'attribution', 'incidents', 'trade-journal',
    'activity-tape', 'operator-summary', 'quant-summary', 'quant-events', 'quant-execution',
    'quant-cycles', 'chart-series', 'drilldown',
})


def _sources() -> dict[str, dict[str, str]]:
    try:
        sources = json.loads(os.environ.get('CONDOR_TRADING_VISUALS_SOURCES', '{}'))
        if not isinstance(sources, dict):
            raise ValueError('Expected mapping')
        for bot, source in sources.items():
            if not re.fullmatch(r'[A-Za-z0-9_-]+', bot) or not isinstance(source, dict):
                raise ValueError('Invalid bot source')
            server, url = source['server'], source['url']
            parsed = urlsplit(url)
            if (not isinstance(server, str) or not server or parsed.scheme != 'http'
                    or parsed.hostname not in {'127.0.0.1', 'localhost', '::1'}
                    or parsed.username or parsed.password or parsed.query or parsed.fragment
                    or parsed.path.rstrip('/') not in {'/api/v1', '/trading-visuals'}):
                raise ValueError('Expected explicit loopback reporting endpoint')
            _ = parsed.port  # reject malformed port before constructing a request
            auth_keys = (source.get('username_env'), source.get('password_env'))
            if any(auth_keys) and not all(
                isinstance(key, str) and re.fullmatch(r'[A-Z][A-Z0-9_]+', key)
                and os.environ.get(key) for key in auth_keys
            ):
                raise ValueError('Missing configured backend credentials')
        return sources
    except (ValueError, TypeError, KeyError, AttributeError):
        raise HTTPException(503, 'Trading Visuals source configuration is invalid') from None


def source_auth(source: dict[str, str]) -> httpx.BasicAuth | None:
    """Backend credentials for one validated source, read from the process environment the stack injects."""
    if not source.get('username_env'):
        return None
    return httpx.BasicAuth(os.environ[source['username_env']], os.environ[source['password_env']])


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=30, follow_redirects=False, trust_env=False)


def _read_home_watch(path: str) -> dict | None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > HOME_WATCH_MAX_BYTES:
                return None
            data = stream.read(HOME_WATCH_MAX_BYTES + 1)
        if len(data) > HOME_WATCH_MAX_BYTES:
            return None
        payload = json.loads(data)
    except (OSError, ValueError, UnicodeError, RecursionError):
        return None
    if not isinstance(payload, dict) or type(payload.get('schema_version')) is not int or payload['schema_version'] != 1:
        return None
    return {key: payload[key] for key in ('schema_version', 'state', 'generated_at', 'monitor', 'incidents', 'detail')
            if key in payload}


def _home_operations(content: bytearray, server: str) -> bytearray | bytes:
    watch_path = os.environ.get('CONDOR_HOME_WATCH_FILE')
    if not watch_path or server != os.environ.get('CONDOR_RESEARCH_SERVER'):
        return content
    try:
        body = json.loads(content)
    except (ValueError, UnicodeError, RecursionError):
        return content
    if not isinstance(body, dict):
        return content
    health = body.get('health')
    expected = health.get('expected_services') if isinstance(health, dict) else None
    if isinstance(expected, list) and all(isinstance(service, str) for service in expected):
        health['restart_expected_services'] = [service for service in expected if service != 'research']
    # This projection is available only through the administrator's Operations
    # route. Reporting's incident store remains the notification worker's input.
    body['home_watch'] = _read_home_watch(watch_path)
    return json.dumps(body, separators=(',', ':'), ensure_ascii=False).encode()


@router.get('/sources')
async def list_sources(user: WebUser = Depends(get_current_user)):
    """Optional mode comes only from a current, identity-bound owner observation."""
    from condor.web.routes import fleet_summary

    cm = get_config_manager()
    sources = [
        {'bot': bot, 'server': source['server']}
        for bot, source in _sources().items()
        if cm.has_server_access(user.id, source['server'])
    ]
    reads = await asyncio.gather(*(
        fleet_summary.READERS.owner(row['bot'], 'quant-summary', {}) for row in sources
    ))
    now_ms = time.time() * 1000
    for row, read in zip(sources, reads):
        admitted = holdings.admit(read.payload, row['bot'], now_ms)
        if read.reason is None and admitted['state'] == holdings.CURRENT:
            row['mode'] = 'paper' if admitted['simulated'] else 'live'
    return {'sources': sources}


@router.get('/{path:path}')
async def read_visuals(path: str, request: Request, user: WebUser = Depends(get_current_user)):
    if path == 'operations' and not get_config_manager().is_admin(user.id):
        raise HTTPException(403, 'Operations requires administrator access')
    download = re.fullmatch(r'export/(orders|executors)\.(csv|json)', path)
    if path not in READ_ROUTES and not re.fullmatch(r'drilldown/[a-f0-9]+', path) and not download:
        raise HTTPException(404, 'Trading Visuals route not found')
    bots = request.query_params.getlist('bot')
    if len(bots) > 1:
        raise HTTPException(400, 'Specify one monitoring bot')
    registered = _sources()
    bot = bots[0] if bots else next(iter(registered), None)
    source = registered.get(bot) if bot else None
    if source is None or not get_config_manager().has_server_access(user.id, source['server']):
        raise HTTPException(404, 'Monitoring source not found')
    try:
        auth = source_auth(source)
        async with asyncio.timeout(REPORTING_TOTAL_TIMEOUT):
            async with _client() as client:
                async with client.stream(
                    'GET', source['url'].rstrip('/') + '/' + path,
                    params=request.query_params.multi_items(), auth=auth,
                ) as upstream:
                    if 300 <= upstream.status_code < 400:
                        raise HTTPException(502, 'Reporting backend returned an unexpected redirect')
                    content = bytearray()
                    async for chunk in upstream.aiter_bytes():
                        if len(content) + len(chunk) > REPORTING_MAX_BYTES:
                            raise HTTPException(502, 'Reporting response exceeds the 16 MiB limit')
                        content.extend(chunk)
        headers = {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}
        if download:
            headers['Content-Disposition'] = f'attachment; filename="{path.split("/")[-1]}"'
        if path == 'operations' and upstream.status_code == 200:
            content = _home_operations(content, source['server'])
        return Response(
            content=bytes(content), status_code=upstream.status_code,
            media_type=upstream.headers.get('content-type', 'application/json'), headers=headers,
        )
    except TimeoutError:
        raise HTTPException(502, 'Reporting backend exceeded the total request deadline') from None
    except httpx.HTTPError:
        raise HTTPException(502, 'Reporting backend unavailable') from None
