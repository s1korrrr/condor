import asyncio
import json
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from socketserver import UnixStreamServer
from tempfile import TemporaryDirectory
from threading import Thread

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from condor.web.auth import get_current_user
from condor.web.models import WebUser


def client(monkeypatch, *, access=True, authenticated=True, handler=None, owner_socket=None):
    from condor import research_read
    from condor.web.routes import research

    monkeypatch.setenv("CONDOR_RESEARCH_SERVER", "native-ok-rsi")

    class Config:
        def has_server_access(self, user_id, server):
            return access and user_id == 1 and server == "native-ok-rsi"

    monkeypatch.setattr(research, "get_config_manager", lambda: Config())
    transport = httpx.MockTransport(
        handler
        or (
            lambda req: httpx.Response(
                200, json={"items": [], "total": 0, "limit": 30, "offset": 0}
            )
        )
    )
    if owner_socket is None:
        monkeypatch.setattr(
            research_read, "_client", lambda: httpx.AsyncClient(transport=transport)
        )
    else:
        monkeypatch.setenv("CONDOR_RESEARCH_OWNER_SOCKET", owner_socket)
    app = FastAPI()
    app.include_router(research.router, prefix="/api/v1")
    if authenticated:
        app.dependency_overrides[get_current_user] = lambda: WebUser(id=1, role="admin")
    return TestClient(app)


@pytest.mark.parametrize("stage", ["TRANSPORT", "SCHEMA", "PROJECTION", "JSON"])
def test_research_bridge_reports_safe_failure_stage(monkeypatch, stage):
    from condor import research_read

    def handler(request):
        if stage == "TRANSPORT":
            raise httpx.ConnectError("private upstream detail")
        if stage == "JSON":
            return httpx.Response(200, content=b"private upstream detail", headers={"content-type": "application/json"})
        if stage == "SCHEMA":
            return httpx.Response(200, json={"invalid": "private upstream detail"})
        return httpx.Response(200, json={"counts": {}, "facets": {}, "limitations": [], "freshness": {"state": "CURRENT"}})

    def invalid_projection(data):
        raise ValueError("private upstream detail")

    monkeypatch.setattr(research_read, "_project", invalid_projection)
    response = client(monkeypatch, handler=handler).get("/api/v1/research/overview?server=native-ok-rsi")
    assert response.status_code == 502 and "private" not in response.text
    assert f"RESEARCH_{stage}" in response.json()["detail"]


def test_authenticated_research_reads_use_the_private_owner_socket(monkeypatch):
    seen = []

    class Owner(BaseHTTPRequestHandler):
        def address_string(self):
            return "unix"

        def do_GET(self):
            seen.append((self.path, self.headers.get("authorization"), self.headers.get("cookie")))
            body = b'{"items":[],"total":0,"limit":30,"offset":0}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with TemporaryDirectory(prefix="condor-") as directory:
        socket_path = str(Path(directory) / "owner.sock")
        route = "/api/v1/research/nodes?server=native-ok-rsi"
        with UnixStreamServer(socket_path, Owner) as owner:
            listener = Thread(target=owner.serve_forever)
            listener.start()
            try:
                with client(monkeypatch, owner_socket=socket_path) as web:
                    response = web.get(route, headers={"Authorization": "private", "Cookie": "private"})
                    assert response.status_code == 200
                    assert response.json()["data"]["total"] == 0
                    assert web.post(route).status_code == 405
                with client(monkeypatch, authenticated=False, owner_socket=socket_path) as web:
                    assert web.get(route).status_code in (401, 403)
            finally:
                owner.shutdown()
                listener.join()
        assert seen == [("/api/knowledge/nodes?limit=30&offset=0&projection=summary", None, None)]
        with client(monkeypatch, owner_socket=socket_path) as web:
            assert web.get(route).status_code == 502


def test_research_auth_and_exact_configured_server(monkeypatch):
    assert client(monkeypatch, authenticated=False).get(
        "/api/v1/research/nodes?server=native-ok-rsi"
    ).status_code in (401, 403)
    assert (
        client(monkeypatch, access=False)
        .get("/api/v1/research/nodes?server=native-ok-rsi")
        .status_code
        == 404
    )
    assert (
        client(monkeypatch).get("/api/v1/research/nodes?server=other").status_code
        == 404
    )


def test_research_nodes_fixed_origin_bounded_envelope_and_no_forwarded_auth(
    monkeypatch,
):
    def handler(req):
        assert str(req.url).startswith("http://127.0.0.1:8873/api/knowledge/nodes?")
        assert "server" not in req.url.params
        assert "authorization" not in req.headers and "cookie" not in req.headers
        return httpx.Response(
            200, json={"items": [], "total": 0, "limit": 30, "offset": 0}
        )

    response = client(monkeypatch, handler=handler).get(
        "/api/v1/research/nodes?server=native-ok-rsi",
        headers={"Authorization": "private", "Cookie": "private"},
    )
    assert response.status_code == 200
    assert response.json()["source"]["owner"] == "research_os"
    assert response.json()["data"]["total"] == 0
    assert response.headers["cache-control"] == "no-store"


def test_metrics_is_an_allowed_research_node_kind(monkeypatch):
    def handler(req):
        assert req.url.params["kind"] == "metrics"
        return httpx.Response(
            200,
            json={"items": [], "total": 0, "limit": 30, "offset": 0},
        )

    response = client(monkeypatch, handler=handler).get(
        "/api/v1/research/nodes?server=native-ok-rsi&kind=metrics"
    )
    assert response.status_code == 200


@pytest.mark.parametrize(
    "query",
    [
        "limit=51",
        "limit=-1",
        "offset=1000001",
        "q=a&q=b",
        "url=http://example.com",
        "path=/etc/passwd",
    ],
)
def test_research_rejects_bad_queries(monkeypatch, query):
    assert (
        client(monkeypatch)
        .get("/api/v1/research/nodes?server=native-ok-rsi&" + query)
        .status_code
        == 400
    )


@pytest.mark.parametrize(
    "path", ["sync", "run", "source", "../source", "node/anything"]
)
def test_research_rejects_unlisted_paths(monkeypatch, path):
    assert (
        client(monkeypatch)
        .get("/api/v1/research/" + path + "?server=native-ok-rsi")
        .status_code
        == 404
    )


@pytest.mark.parametrize("method", ["post", "put", "delete", "patch"])
def test_research_mutations_absent(monkeypatch, method):
    assert (
        getattr(client(monkeypatch), method)(
            "/api/v1/research/nodes?server=native-ok-rsi"
        ).status_code
        == 405
    )


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(302, headers={"location": "http://example.com/private"}),
        httpx.Response(503, text="private upstream path"),
        httpx.Response(200, text="<html>source file</html>"),
        httpx.Response(
            200, json={"items": [], "total": "unknown", "limit": 30, "offset": 0}
        ),
        httpx.Response(
            200,
            content=b'{"items":[], "total":NaN}',
            headers={"content-type": "application/json"},
        ),
        httpx.Response(
            200,
            content=b"x" * (1024 * 1024 + 1),
            headers={"content-type": "application/json"},
        ),
    ],
)
def test_research_malformed_or_oversized_never_becomes_success(monkeypatch, response):
    result = client(monkeypatch, handler=lambda req: response).get(
        "/api/v1/research/nodes?server=native-ok-rsi"
    )
    assert result.status_code == 502
    assert "private" not in result.text and "source file" not in result.text


def _native_busy_response():
    return httpx.Response(
        503,
        json={"error": "Research reader is busy; retry the request"},
        headers={"Retry-After": "1"},
    )


def _fast_native_retry_sleep(monkeypatch):
    from condor import research_read

    actual_sleep = asyncio.sleep
    waits = []

    async def sleep(seconds):
        if seconds == 1:
            waits.append(seconds)
            await actual_sleep(0)
        else:
            await actual_sleep(seconds)

    monkeypatch.setattr(research_read.asyncio, "sleep", sleep)
    return waits


def test_research_ordinary_read_survives_four_exact_native_busy_responses(monkeypatch):
    waits = _fast_native_retry_sleep(monkeypatch)
    responses = []
    payload = {"items": [], "total": 0, "limit": 30, "offset": 0}

    def handler(req):
        assert req.url.path == "/api/knowledge/queue"
        assert not responses or responses[-1].is_closed
        if len(responses) < 4:
            response = _native_busy_response()
            responses.append(response)
            return response
        return httpx.Response(200, json=payload)

    result = client(monkeypatch, handler=handler).get(
        "/api/v1/research/queue?server=native-ok-rsi"
    )
    assert result.status_code == 200
    assert result.json()["data"] == payload
    assert len(responses) == 4 and all(response.is_closed for response in responses)
    assert waits == [1] * 4


def test_research_retries_exact_native_busy_after_closing_response(monkeypatch):
    prior = []
    network = {
        "revision": "rev",
        "node_fields": ["id", "kind", "title", "family", "lane"],
        "nodes": [],
        "edge_fields": ["source", "target", "relation", "basis"],
        "edges": [],
        "total_nodes": 0,
        "total_edges": 0,
        "unresolved_edges": 0,
        "stats": {key: [] for key in ("kinds", "relations", "families", "lanes")},
    }

    def handler(req):
        assert not prior or prior[-1].is_closed
        if not prior:
            response = _native_busy_response()
            prior.append(response)
            return response
        return httpx.Response(200, json=network)

    result = client(monkeypatch, handler=handler).get(
        "/api/v1/research/network?server=native-ok-rsi"
    )
    assert result.status_code == 200
    assert result.json()["data"] == network
    assert len(prior) == 1 and prior[0].is_closed


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(
            503, json={"error": "other failure"}, headers={"Retry-After": "1"}
        ),
        httpx.Response(
            503, json={"error": "Research reader is busy; retry the request"}
        ),
        httpx.Response(
            503,
            json={
                "error": "Research reader is busy; retry the request",
                "private": "path",
            },
            headers={"Retry-After": "1"},
        ),
        httpx.Response(
            503,
            content=b'{"error":"other","error":"Research reader is busy; retry the request"}',
            headers={"Content-Type": "application/json", "Retry-After": "1"},
        ),
        httpx.Response(
            503,
            text="Research reader is busy; retry the request",
            headers={"Retry-After": "1"},
        ),
        httpx.Response(
            503,
            content=b"x" * 1024,
            headers={"Content-Type": "application/json", "Retry-After": "1"},
        ),
    ],
)
def test_research_does_not_retry_other_or_malformed_503(monkeypatch, response):
    calls = 0

    def handler(req):
        nonlocal calls
        calls += 1
        return response

    result = client(monkeypatch, handler=handler).get(
        "/api/v1/research/nodes?server=native-ok-rsi"
    )
    assert result.status_code == 502
    assert calls == 1
    assert "private" not in result.text


def test_research_native_busy_retries_are_finite_and_sanitized(monkeypatch):
    from condor import research_read

    waits = _fast_native_retry_sleep(monkeypatch)
    calls = 0

    def handler(req):
        nonlocal calls
        calls += 1
        return _native_busy_response()

    result = client(monkeypatch, handler=handler).get(
        "/api/v1/research/nodes?server=native-ok-rsi"
    )
    assert result.status_code == 503
    assert result.headers["Retry-After"] == "1"
    assert result.json()["detail"] == "Research reader is busy; retry the request"
    assert calls == research_read.NATIVE_BUSY_MAX_ATTEMPTS
    assert research_read.NATIVE_BUSY_MAX_ATTEMPTS == 1 + int(
        research_read.LONG_READ_DEADLINE_SECONDS
    )
    assert waits == [1] * (calls - 1)


@pytest.mark.parametrize(
    "endpoint,deadline_name",
    [("nodes", "READ_DEADLINE_SECONDS"), ("network", "LONG_READ_DEADLINE_SECONDS")],
)
def test_research_native_busy_keeps_whole_request_deadline(
    monkeypatch, endpoint, deadline_name
):
    from condor import research_read

    monkeypatch.setattr(research_read, deadline_name, 0.05)
    result = client(monkeypatch, handler=lambda req: _native_busy_response()).get(
        f"/api/v1/research/{endpoint}?server=native-ok-rsi"
    )
    assert result.status_code == 504


@pytest.mark.parametrize("phase", ["decode", "validate", "project"])
@pytest.mark.parametrize(
    "endpoint,deadline",
    [("nodes", 15), ("archive-overview", 45)],
)
def test_research_cpu_stages_share_the_transport_deadline(
    monkeypatch, phase, endpoint, deadline
):
    from condor import research_read

    elapsed = [0.0]
    monkeypatch.setattr(research_read, "monotonic", lambda: elapsed[0], raising=False)

    def handler(req):
        # Transport consumes most of the same endpoint request budget.
        elapsed[0] = deadline - 1.0
        body = (
            {"items": [], "total": 0, "limit": 30, "offset": 0}
            if endpoint == "nodes"
            else {
                "revision": "r",
                "counts": {},
                "coverage": {},
                "preservation": {},
                "provenance": {},
                "facets": {},
                "documents": [],
            }
        )
        return httpx.Response(200, json=body)

    if phase == "decode":

        class TimedJson:
            def loads(self, *args, **kwargs):
                decoded = json.loads(*args, **kwargs)
                elapsed[0] = deadline + 1.0
                return decoded

            def dumps(self, *args, **kwargs):
                return json.dumps(*args, **kwargs)

        monkeypatch.setattr(research_read, "json", TimedJson())
    else:
        target = "_valid_shape" if phase == "validate" else "_project"
        original = getattr(research_read, target)

        def timed(*args, **kwargs):
            result = original(*args, **kwargs)
            elapsed[0] = deadline + 1.0
            return result

        monkeypatch.setattr(research_read, target, timed)

    result = client(monkeypatch, handler=handler).get(
        f"/api/v1/research/{endpoint}?server=native-ok-rsi"
    )
    assert result.status_code == 504
    assert f"{deadline} s read deadline" in result.json()["detail"]


def test_research_cpu_stages_within_whole_deadline_keep_valid_observation(monkeypatch):
    from condor import research_read

    elapsed = [0.0]
    monkeypatch.setattr(research_read, "monotonic", lambda: elapsed[0], raising=False)

    def handler(req):
        elapsed[0] = 14.0
        return httpx.Response(
            200, json={"items": [], "total": 0, "limit": 30, "offset": 0}
        )

    original = research_read._project

    def project(*args, **kwargs):
        result = original(*args, **kwargs)
        elapsed[0] = 14.5
        return result

    monkeypatch.setattr(research_read, "_project", project)
    result = client(monkeypatch, handler=handler).get(
        "/api/v1/research/nodes?server=native-ok-rsi"
    )
    assert result.status_code == 200
    assert result.json()["data"] == {
        "items": [],
        "total": 0,
        "limit": 30,
        "offset": 0,
    }


def test_research_native_busy_retry_is_cancellable(monkeypatch):
    from condor import research_read

    calls = 0
    first_seen = asyncio.Event()

    def handler(req):
        nonlocal calls
        calls += 1
        first_seen.set()
        return _native_busy_response()

    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(
        research_read, "_client", lambda: httpx.AsyncClient(transport=transport)
    )

    async def cancel_wait():
        task = asyncio.create_task(
            research_read.read_research("nodes", {}, "native-ok-rsi")
        )
        await asyncio.wait_for(first_seen.wait(), 1)
        assert calls == 1 and not task.done()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(cancel_wait())


def _document_url():
    return (
        "/api/v1/research/document?server=native-ok-rsi&scope=node&id=a&ref=" + "a" * 64
    )


def test_research_document_retries_exact_native_busy_and_closes_prior_stream(
    monkeypatch,
):
    from condor import research_read

    busy_responses = []
    upstream_clients = []
    waits = _fast_native_retry_sleep(monkeypatch)

    def handler(req):
        assert req.url.path == "/api/knowledge/document"
        assert req.headers["accept-encoding"] == "identity"
        if len(busy_responses) < 4:
            response = _native_busy_response()
            busy_responses.append(response)
            return response
        assert busy_responses[-1].is_closed
        return httpx.Response(
            200,
            content=b"complete source",
            headers={"Content-Type": "text/plain", "Content-Length": "15"},
        )

    route_client = client(monkeypatch, handler=handler)

    def make_client():
        upstream = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        upstream_clients.append(upstream)
        return upstream

    monkeypatch.setattr(research_read, "_client", make_client)
    result = route_client.get(_document_url())
    assert result.status_code == 200
    assert result.content == b"complete source"
    assert result.headers["content-length"] == "15"
    assert len(busy_responses) == 4 and all(
        response.is_closed for response in busy_responses
    )
    assert waits == [1] * 4
    assert len(upstream_clients) == 1 and upstream_clients[0].is_closed


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(
            503, json={"error": "other failure"}, headers={"Retry-After": "1"}
        ),
        httpx.Response(
            503, json={"error": "Research reader is busy; retry the request"}
        ),
        httpx.Response(
            503,
            json={
                "error": "Research reader is busy; retry the request",
                "private": "path",
            },
            headers={"Retry-After": "1"},
        ),
        httpx.Response(
            503,
            content=b'{"error":"other","error":"Research reader is busy; retry the request"}',
            headers={"Content-Type": "application/json", "Retry-After": "1"},
        ),
        httpx.Response(
            503,
            content=b"x" * 1024,
            headers={"Content-Type": "application/json", "Retry-After": "1"},
        ),
    ],
)
def test_research_document_does_not_retry_unrelated_or_malformed_503(
    monkeypatch, response
):
    calls = 0

    def handler(req):
        nonlocal calls
        calls += 1
        return response

    result = client(monkeypatch, handler=handler).get(_document_url())
    assert result.status_code == 502
    assert calls == 1
    assert response.is_closed
    assert "private" not in result.text


def test_research_document_busy_exhaustion_is_finite_and_closes_resources(monkeypatch):
    from condor import research_read

    responses = []
    upstream_clients = []
    waits = _fast_native_retry_sleep(monkeypatch)

    def handler(req):
        if responses:
            assert responses[-1].is_closed
        response = _native_busy_response()
        responses.append(response)
        return response

    route_client = client(monkeypatch, handler=handler)

    def make_client():
        upstream = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        upstream_clients.append(upstream)
        return upstream

    monkeypatch.setattr(research_read, "_client", make_client)
    result = route_client.get(_document_url())
    assert result.status_code == 503
    assert result.headers["Retry-After"] == "1"
    assert result.json()["detail"] == "Research reader is busy; retry the request"
    assert len(responses) == research_read.NATIVE_BUSY_MAX_ATTEMPTS
    assert all(response.is_closed for response in responses)
    assert waits == [1] * (len(responses) - 1)
    assert len(upstream_clients) == 1 and upstream_clients[0].is_closed


def test_research_document_busy_retries_share_one_open_deadline(monkeypatch):
    from condor import research_read

    calls = 0

    def handler(req):
        nonlocal calls
        calls += 1
        return _native_busy_response()

    monkeypatch.setattr(research_read, "LONG_READ_DEADLINE_SECONDS", 0.05)
    result = client(monkeypatch, handler=handler).get(_document_url())
    assert result.status_code == 504
    assert calls == 1
    assert "private" not in result.text


def test_research_offline_error_is_sanitized(monkeypatch):
    def unavailable(req):
        raise httpx.ConnectError("/private/path credential", request=req)

    response = client(monkeypatch, handler=unavailable).get(
        "/api/v1/research/nodes?server=native-ok-rsi"
    )
    assert response.status_code == 502 and "credential" not in response.text


def test_research_preserves_source_freshness_and_omits_filesystem_locators(monkeypatch):
    payload = {
        "counts": {"ideas": 3},
        "facets": {},
        "limitations": ["Counts are not economic support"],
        "generated_at": "2026-01-01T00:00:00Z",
        "source_revision": "source-sha",
        "revision": "graph-sha",
        "source_root": "/private/workspace",
        "store": "/private/store",
        "freshness": {
            "state": "PENDING",
            "last_sync": "2026-01-01T00:00:00Z",
            "pending_events": 2,
        },
    }
    response = client(
        monkeypatch, handler=lambda req: httpx.Response(200, json=payload)
    ).get("/api/v1/research/overview?server=native-ok-rsi")
    data = response.json()["data"]
    assert data["freshness"] == payload["freshness"]
    assert data["generated_at"] == payload["generated_at"]
    assert data["revision"] == "graph-sha" and data["source_revision"] == "source-sha"
    assert "source_root" not in data and "store" not in data


def test_research_detail_identity_and_record_projection(monkeypatch):
    node = {
        "id": "idea:one",
        "kind": "idea",
        "title": "<script>plain text</script>",
        "status": "PROPOSED",
        "source": {
            "path": "/private/data.json",
            "sha256": "exact-hash",
            "origin": "registered_idea",
        },
        "data": {
            "hypothesis": "Unproven mechanism",
            "api_key": "not-visible",
            "command": ["execute"],
            "verdict": "UNAVAILABLE",
        },
    }
    payload = {
        "node": node,
        "edges": [],
        "related": [],
        "usage": {"valid_evaluations": 0},
    }
    c = client(monkeypatch, handler=lambda req: httpx.Response(200, json=payload))
    response = c.get("/api/v1/research/node?server=native-ok-rsi&id=idea:one")
    projected = response.json()["data"]["node"]
    assert projected["source"] == {"sha256": "exact-hash", "origin": "registered_idea"}
    assert projected["data"] == {
        "hypothesis": "Unproven mechanism",
        "verdict": "UNAVAILABLE",
    }
    assert projected["title"] == node["title"]
    assert (
        c.get("/api/v1/research/node?server=native-ok-rsi&id=idea:other").status_code
        == 502
    )


def test_metrics_node_detail_preserves_receipt_values_and_redacts_locators(monkeypatch):
    node = {
        "id": "run:attempt:metrics",
        "kind": "metrics",
        "title": "Metrics for attempt",
        "family": "UNAVAILABLE",
        "lane": "UNAVAILABLE",
        "status": "CAPTURED",
        "recorded_at": "2026-09-29T00:00:00Z",
        "source": {"path": "/private/store/metrics.json", "sha256": "receipt-hash"},
        "data": {
            "metrics_state": "CAPTURED",
            "pair": "ETH-USDC",
            "net_pnl_quote": 0.0,
            "return_fraction": 0.0,
            "max_drawdown_quote": 0.0,
            "max_drawdown_over_initial_cash": 0.0,
            "initial_cash_quote": 500.0,
            "trades": 0,
            "window_start_utc": "2026-05-01T00:00:00Z",
            "window_end_utc": "2026-09-01T00:00:00Z",
            "source": {"path": "/private/result.json", "sha256": "result-hash"},
        },
    }
    payload = {"node": node, "edges": [], "related": []}
    response = client(
        monkeypatch, handler=lambda req: httpx.Response(200, json=payload)
    ).get("/api/v1/research/node?server=native-ok-rsi&id=run:attempt:metrics")
    assert response.status_code == 200
    projected = response.json()["data"]["node"]
    assert projected["kind"] == "metrics" and projected["status"] == "CAPTURED"
    assert projected["data"]["metrics_state"] == "CAPTURED"
    assert projected["data"]["net_pnl_quote"] == 0.0
    assert projected["data"]["trades"] == 0
    assert projected["source"] == {"sha256": "receipt-hash"}
    assert projected["data"]["source"] == {"sha256": "result-hash"}


def test_research_graph_preserves_relation_basis_and_truncation(monkeypatch):
    node = {"id": "idea:one", "kind": "idea", "title": "Idea", "status": "PROPOSED"}
    payload = {
        "nodes": [node],
        "edges": [
            {
                "source": "idea:one",
                "target": "idea:one",
                "relation": "revision_of",
                "basis": "EXPLICIT",
                "resolved": True,
            }
        ],
        "truncated": True,
    }
    response = client(
        monkeypatch, handler=lambda req: httpx.Response(200, json=payload)
    ).get("/api/v1/research/graph?server=native-ok-rsi&id=idea:one")
    assert response.json()["data"] == payload


def test_research_graph_accepts_bounded_large_native_records_without_shipping_details(
    monkeypatch,
):
    node = {
        "id": "idea:one",
        "kind": "idea",
        "title": "Idea",
        "status": "PROPOSED",
        "source": {"sha256": "source-hash"},
        "data": {"native_evidence": "x" * 1_300_000},
    }
    payload = {"nodes": [node], "edges": [], "truncated": False}
    response = client(
        monkeypatch, handler=lambda req: httpx.Response(200, json=payload)
    ).get("/api/v1/research/graph?server=native-ok-rsi&id=idea:one")
    assert response.status_code == 200
    projected = response.json()["data"]["nodes"][0]
    assert projected == {key: value for key, value in node.items() if key != "data"}
    assert len(response.content) < 2000


def test_research_graph_still_rejects_source_over_four_megabytes(monkeypatch):
    payload = {
        "nodes": [
            {
                "id": "idea:one",
                "kind": "idea",
                "title": "Idea",
                "status": "PROPOSED",
                "data": {"native_evidence": "x" * (4 * 1024 * 1024)},
            }
        ],
        "edges": [],
        "truncated": False,
    }
    response = client(
        monkeypatch, handler=lambda req: httpx.Response(200, json=payload)
    ).get("/api/v1/research/graph?server=native-ok-rsi&id=idea:one")
    assert response.status_code == 502


def test_research_large_node_retains_native_evidence_for_detail(monkeypatch):
    node = {
        "id": "idea:one",
        "kind": "idea",
        "title": "Idea",
        "status": "PROPOSED",
        "data": {"native_evidence": "x" * 1_300_000, "net_pnl_quote": -12.5},
    }
    payload = {"node": node, "edges": [], "related": []}
    response = client(
        monkeypatch, handler=lambda req: httpx.Response(200, json=payload)
    ).get("/api/v1/research/node?server=native-ok-rsi&id=idea:one")
    assert response.status_code == 200
    assert response.json()["data"]["node"]["data"] == node["data"]


def test_research_missing_configuration_is_explicit(monkeypatch):
    c = client(monkeypatch)
    monkeypatch.delenv("CONDOR_RESEARCH_SERVER")
    assert c.get("/api/v1/research/overview?server=native-ok-rsi").status_code == 503


def test_research_comparisons_preserve_contract_groups_and_missing_curves(monkeypatch):
    conditions = {
        "capital_model": "SPOT_1X",
        "costs_identity": "cost-hash",
        "execution_identity": "owner-hash",
        "window": {"start": "2026-05-01", "end": "2026-09-01"},
    }
    item = {
        "id": "assessment:1",
        "label": "evaluation:1",
        "value": -3.2,
        "unit": "USDC",
        "metric": "net_pnl",
        "baseline": "owner:baseline",
        "comparable_group": "group:spot",
        "verdict": "CONTRADICTED",
        "conditions": conditions,
        "source_refs": [{"path": "/private/evidence", "sha256": "evidence-hash"}],
        "validity": "VALID",
        "attribution": "ISOLATED",
    }
    payload = {
        "items": [item],
        "limitations": [
            "Separate groups must not be pooled. Missing curves are unavailable."
        ],
    }

    def handler(req):
        assert req.url.path == "/api/knowledge/comparisons"
        assert req.url.params["idea_id"] == "idea:one"
        return httpx.Response(200, json=payload)

    c = client(monkeypatch, handler=handler)
    response = c.get(
        "/api/v1/research/comparisons?server=native-ok-rsi&idea_id=idea:one"
    )
    assert response.status_code == 200
    data = response.json()["data"]
    assert data["items"][0]["conditions"] == conditions
    assert (
        data["items"][0]["value"] == -3.2
        and data["items"][0]["comparable_group"] == "group:spot"
    )
    assert data["items"][0]["source_refs"] == [{"sha256": "evidence-hash"}]
    assert data["limitations"] == payload["limitations"]
    assert c.get("/api/v1/research/comparisons?server=native-ok-rsi").status_code == 400
    assert (
        c.get(
            "/api/v1/research/comparisons?server=native-ok-rsi&idea_id=a&idea_id=b"
        ).status_code
        == 400
    )


def test_research_clusters_preserve_source_counts_and_basis(monkeypatch):
    payload = {
        "items": [
            {
                "family": "ok_rsi",
                "lane": "SPOT",
                "node_count": 4,
                "idea_count": 1,
                "experiment_count": 1,
            }
        ],
        "total": 1,
        "basis": "Recorded family and accounting lane; not inferred performance similarity",
    }
    c = client(monkeypatch, handler=lambda req: httpx.Response(200, json=payload))
    response = c.get("/api/v1/research/clusters?server=native-ok-rsi")
    assert response.status_code == 200 and response.json()["data"] == payload
    assert (
        c.get("/api/v1/research/clusters?server=native-ok-rsi&limit=10").status_code
        == 400
    )


@pytest.mark.parametrize(
    "endpoint,payload",
    [
        ("comparisons", {"items": [{"value": 1}], "limitations": []}),
        ("clusters", {"items": [], "total": 8, "basis": "Recorded"}),
    ],
)
def test_research_new_read_shapes_fail_closed(monkeypatch, endpoint, payload):
    c = client(monkeypatch, handler=lambda req: httpx.Response(200, json=payload))
    assert (
        c.get(
            f"/api/v1/research/{endpoint}?server=native-ok-rsi"
            + ("&idea_id=idea:one" if endpoint == "comparisons" else "")
        ).status_code
        == 502
    )


def test_projection_redacts_nested_local_locators_and_credentials():
    from condor.research_read import _project

    data = {
        "execution": {
            "python": "/Users/operator/env/bin/python",
            "entrypoints": ["/tmp/run.py"],
            "snapshot_dir": "/private/tmp/evidence",
            "workspace": "/Users/operator/work",
        },
        "sources": [{"git": {"repository": "/Users/operator/repo", "sha": "abc"}}],
        "input_files": ["/Users/operator/input.csv"],
        "access_token": "private-token",
        "nested": {"secret": "private", "authorization": "Bearer private"},
        "hypothesis": "Drawdown / exposure ratio",
        "source_refs": ["evidence:abc"],
    }
    projected = _project(data)
    import json

    encoded = json.dumps(projected)
    assert (
        "/Users/" not in encoded
        and "/private/" not in encoded
        and "/tmp/" not in encoded
    )
    assert "private-token" not in encoded and "Bearer private" not in encoded
    assert projected["hypothesis"] == data["hypothesis"]
    assert projected["source_refs"] == ["evidence:abc"]


def test_catalog_and_graph_request_owner_summary_projection(monkeypatch):
    def handler(req):
        assert req.url.params["projection"] == "summary"
        return httpx.Response(
            200, json={"items": [], "total": 0, "limit": 30, "offset": 0}
        )

    assert (
        client(monkeypatch, handler=handler)
        .get("/api/v1/research/nodes?server=native-ok-rsi")
        .status_code
        == 200
    )


def test_projection_redacts_locators_embedded_in_rationale_without_hiding_evidence():
    from condor.research_read import _project

    data = {
        "rationale": 'Qualification HELD. Proofs [{"path":"/Users/operator/evidence/check.json","sha256":"abc"}]',
        "link": "https://example.org/papers/one",
        "ratio": "gross / net",
    }
    result = _project(data)
    assert "/Users/operator" not in result["rationale"]
    assert (
        "Qualification HELD" in result["rationale"]
        and '"sha256":"abc"' in result["rationale"]
    )
    assert result["link"] == data["link"] and result["ratio"] == data["ratio"]


def test_projection_anonymizes_local_locator_dictionary_keys_without_losing_hashes():
    from condor.research_read import _project

    data = {
        "code_sha256": {
            "/Users/operator/one.py": "hash-one",
            "/Users/operator/two.py": "hash-two",
        }
    }
    projected = _project(data)
    assert all("/Users/" not in key for key in projected["code_sha256"])
    assert sorted(projected["code_sha256"].values()) == ["hash-one", "hash-two"]
    assert _project(data) == projected


@pytest.mark.parametrize("reverse", [False, True])
def test_projection_rejects_anonymized_key_collision_without_losing_evidence(reverse):
    import hashlib

    from condor.research_read import _project

    key = "/Users/operator/one.py"
    values = [
        (key, "source-hash"),
        (
            "local-locator:" + hashlib.sha256(key.encode()).hexdigest(),
            "literal-key-hash",
        ),
    ]
    with pytest.raises(ValueError, match="key collision"):
        _project(dict(reversed(values) if reverse else values))


def test_serialized_native_preview_redacts_fields_and_preserves_safe_values():
    from condor.research_read import _project

    source = {
        "inputs": json.dumps(
            {
                "env": {"api_key": "SENTINEL"},
                "path": "/private/source",
                "metrics": {"net_pnl_quote": 0},
                "label": "Observed result",
            }
        )
    }
    result = _project(source)
    assert json.loads(result["inputs"]) == {
        "metrics": {"net_pnl_quote": 0},
        "label": "Observed result",
    }
    assert source["inputs"].find("SENTINEL") >= 0


@pytest.mark.parametrize(
    "preview",
    [
        '{"path":"/private/source","metrics": … [preview; full source retained]',
        '[{"env":{"api_key":"SENTINEL"}}',
        '{"password":"SENTINEL"',
    ],
)
def test_truncated_or_malformed_serialized_preview_is_withheld(preview):
    from condor.research_read import _project

    result = _project(
        {"artifacts": preview, "title": "A useful title", "net_pnl_quote": 0}
    )
    assert (
        result["artifacts"]
        == "Preview withheld; full native fields remain in the owner source."
    )
    assert result["title"] == "A useful title"
    assert result["net_pnl_quote"] == 0


def test_plain_bracketed_prose_remains_visible_and_nested_previews_are_redacted():
    from condor.research_read import _project

    nested = json.dumps(
        {"result": json.dumps({"password": "SENTINEL", "fees_quote": 0})}
    )
    result = _project({"title": "[P2] Historical result", "inputs": nested})
    assert result["title"] == "[P2] Historical result"
    assert json.loads(json.loads(result["inputs"])["result"]) == {"fees_quote": 0}


@pytest.mark.parametrize("offset", [10020, 1000000])
def test_full_owner_pagination_range_is_forwarded(monkeypatch, offset):
    def handler(request):
        assert request.url.params["offset"] == str(offset)
        assert request.url.params["limit"] == "20"
        assert request.url.params["projection"] == "summary"
        return httpx.Response(
            200, json={"items": [], "total": 180935, "limit": 20, "offset": offset}
        )

    response = client(monkeypatch, handler=handler).get(
        f"/api/v1/research/nodes?server=native-ok-rsi&limit=20&offset={offset}"
    )
    assert response.status_code == 200


def test_pagination_still_rejects_offsets_past_owner_bound(monkeypatch):
    response = client(monkeypatch).get(
        "/api/v1/research/nodes?server=native-ok-rsi&offset=1000001"
    )
    assert response.status_code == 400


@pytest.mark.parametrize("slow", ["deadline", "transport"])
def test_research_timeout_is_reported_as_gateway_timeout(monkeypatch, slow):
    # Live 2026-10-05: Research OS /queue took 81 s and /overview 27 s; a missed
    # deadline must say so instead of claiming an unusable upstream observation.
    import asyncio

    from condor import research_read

    monkeypatch.setattr(research_read, "READ_DEADLINE_SECONDS", 0.05)

    async def handler(req):
        if slow == "transport":
            raise httpx.ReadTimeout("/private/path timed out", request=req)
        await asyncio.sleep(1)
        return httpx.Response(200, json={"items": [], "total": 0})

    response = client(monkeypatch, handler=handler).get(
        "/api/v1/research/queue?server=native-ok-rsi&limit=6&offset=0"
    )
    assert response.status_code == 504
    assert "did not answer within" in response.json()["detail"]
    assert "private" not in response.text
