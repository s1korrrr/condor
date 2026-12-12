"""Bounded read projection of the existing Research OS knowledge HTTP API."""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
import re
from datetime import datetime, timezone
from time import monotonic

import anyio
import httpx
from fastapi import HTTPException
from fastapi.responses import StreamingResponse

ORIGIN = "http://127.0.0.1:8873/api/knowledge"
# Whole-request deadlines (connect, status and complete body). A missed deadline is
# reported as 504, not as an unusable observation: the owner may still be computing.
READ_DEADLINE_SECONDS = 15
LONG_READ_DEADLINE_SECONDS = 45
LONG_READ_ENDPOINTS = {"network", "archive", "archive-record", "archive-overview"}
NATIVE_BUSY_ERROR = "Research reader is busy; retry the request"
NATIVE_BUSY_MAX_BYTES = 256
# Retry-After is exactly one second. The deadline remains the effective limit;
# this cap only prevents an earlier attempt-count cutoff during a long read.
NATIVE_BUSY_MAX_ATTEMPTS = math.ceil(LONG_READ_DEADLINE_SECONDS) + 1
MAX_BYTES = 1024 * 1024
DETAIL_MAX_BYTES = 4 * MAX_BYTES
NETWORK_MAX_BYTES = (
    64 * MAX_BYTES
)  # Current complete native topology: 32,566,250 bytes.
ARCHIVE_RECORD_MAX_BYTES = 64 * MAX_BYTES
# Native learning pages retain supervisor trials and source evidence. The
# current complete 28-record page is 5,062,459 bytes at both limit=30 and 50.
# Other native pages/receipts measured below 66 KiB at their maximum page size.
PAGED_MAX_BYTES = {
    "learning": 16 * MAX_BYTES,
    "queue": 4 * MAX_BYTES,
    "unresolved": 4 * MAX_BYTES,
    "archive": 4 * MAX_BYTES,
    "archive-overview": 4 * MAX_BYTES,
}
# Match local path tokens inside prose/serialized receipts without treating
# HTTPS URLs or ordinary slash-separated prose as filesystem paths.
LOCAL_LOCATOR = re.compile(
    r"(?<![\w:/])(?:file://)?(?:/[A-Za-z0-9._-]+){2,}[^\s\"'<>]*"
    r"|(?<![\w:/])(?:[A-Za-z]:[\\/]|~/)[^\s\"'<>]+"
)
PARAMETERS = {
    "health": set(),
    "overview": set(),
    "nodes": {"kind", "q", "family", "lane", "limit", "offset"},
    "node": {"id", "relation_limit", "relation_offset"},
    "graph": {"id", "limit"},
    "comparisons": {"idea_id"},
    "clusters": set(),
    "network": set(),
    "queue": {"q", "family", "lane", "limit", "offset"},
    "learning": {"q", "family", "lane", "limit", "offset"},
    "unresolved": {"q", "kind", "limit", "offset"},
    "archive": {"q", "kind", "family", "lane", "status", "limit", "offset"},
    "archive-record": {"id"},
    "archive-overview": set(),
    "document": {"scope", "id", "ref"},
}
KINDS = {
    "artifact_bundle",
    "assessment",
    "claim",
    "decision",
    "evidence",
    "experiment",
    "idea",
    "idea_revision",
    "metrics",
    "paper",
    "paper_version",
    "report",
    "run",
    "source",
}
LANES = {"FUTURES", "MIXED", "PROXY", "SPOT", "UNAVAILABLE"}
# Record provenance hashes and origin remain visible; filesystem locators and
# executable/raw payloads do not become a second source-file delivery endpoint.
PRIVATE_FIELDS = {
    "path",
    "event_path",
    "source_root",
    "store",
    "cwd",
    "argv",
    "command",
    "env",
    "environment",
    "password",
    "passphrase",
    "api_key",
    "secret_key",
    "private_key",
    "credentials",
    "secret",
    "token",
    "access_token",
    "refresh_token",
    "authorization",
    "cookie",
    "cookies",
    "entrypoints",
    "input_files",
    "snapshot_dir",
    "workspace",
    "html",
    "raw",
    "content",
    "file_path",
    "artifact_path",
    "source_path",
    "output_path",
    "root_path",
}


def validated_parameters(endpoint, pairs):
    if endpoint not in PARAMETERS:
        raise HTTPException(404, "Research route not found")
    parameters = {}
    for key, value in pairs:
        if key in parameters or key not in PARAMETERS[endpoint]:
            raise HTTPException(400, "Unknown or repeated research query parameter")
        maximum = 512 if key in {"id", "idea_id"} else 256
        if len(value) > maximum or any(
            ord(char) < 32 or ord(char) == 127 for char in value
        ):
            raise HTTPException(
                400, "Research query is too long or contains control characters"
            )
        parameters[key] = value
    for key, maximum, default in [("limit", 50, 30), ("offset", 1_000_000, 0)]:
        if key in PARAMETERS[endpoint]:
            value = parameters.get(key, str(default))
            minimum = 1 if key == "limit" else 0
            if (
                not value.isascii()
                or not value.isdecimal()
                or not minimum <= int(value) <= maximum
            ):
                raise HTTPException(
                    400, "Research pagination is outside its allowed bounds"
                )
            parameters[key] = str(int(value))
    if endpoint == "node" and any(
        key in parameters for key in ("relation_limit", "relation_offset")
    ):
        for key, minimum, maximum, default in [
            ("relation_limit", 1, 150, 150),
            ("relation_offset", 0, 1_000_000, 0),
        ]:
            value = parameters.get(key, str(default))
            if (
                not value.isascii()
                or not value.isdecimal()
                or not minimum <= int(value) <= maximum
            ):
                raise HTTPException(
                    400,
                    "Research relationship pagination is outside its allowed bounds",
                )
            parameters[key] = str(int(value))
    if (
        endpoint in {"node", "graph", "archive-record", "document"}
        and not parameters.get("id", "").strip()
    ):
        raise HTTPException(400, "A research node identity is required")
    if endpoint == "comparisons" and not parameters.get("idea_id", "").strip():
        raise HTTPException(400, "A research idea identity is required")
    if endpoint == "unresolved" and parameters.get("kind", "") not in {
        "",
        "recorded_gap",
        "unresolved_edge",
    }:
        raise HTTPException(400, "Unknown research evidence gap kind")
    if (
        endpoint not in {"unresolved", "archive"}
        and parameters.get("kind")
        and parameters["kind"] not in KINDS
    ):
        raise HTTPException(400, "Unknown research node kind")
    if (
        endpoint != "archive"
        and parameters.get("lane")
        and parameters["lane"] not in LANES
    ):
        raise HTTPException(400, "Unknown research accounting lane")
    if endpoint == "document" and (
        parameters.get("scope") not in {"node", "archive", "receipt"}
        or not re.fullmatch(r"[0-9a-f]{64}", parameters.get("ref", ""))
    ):
        raise HTTPException(400, "Document requires a bound scope and opaque reference")
    return parameters


def _client():
    owner_socket = os.environ.get("CONDOR_RESEARCH_OWNER_SOCKET")
    transport = (
        httpx.AsyncHTTPTransport(uds=owner_socket, trust_env=False)
        if owner_socket else None
    )
    return httpx.AsyncClient(
        timeout=45, follow_redirects=False, trust_env=False, transport=transport
    )


def _project(value, depth=0):
    if depth > 24:
        raise ValueError("Research payload nesting exceeded")
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("Research payload contains a nonfinite number")
    if isinstance(value, dict):
        projected = {}
        for key, item in value.items():
            if key.lower() in PRIVATE_FIELDS or key.lower().endswith(
                (
                    "_password",
                    "_secret_key",
                    "_api_key",
                    "_passphrase",
                    "_path",
                    "_argv",
                    "_command",
                    "_token",
                    "_secret",
                    "_dir",
                )
            ):
                continue
            public_key = (
                "local-locator:" + hashlib.sha256(key.encode()).hexdigest()
                if key.startswith(("/", "~/", "file://", "\\\\"))
                or LOCAL_LOCATOR.search(key)
                else key
            )
            if public_key in projected:
                raise ValueError("Research projection key collision")
            projected[public_key] = _project(item, depth + 1)
        return projected
    if isinstance(value, list):
        return [_project(item, depth + 1) for item in value]
    if isinstance(value, str) and value.endswith("… [preview; full source retained]"):
        return "Preview withheld; full native fields remain in the owner source."
    if isinstance(value, str) and (
        value.lstrip().startswith("{")
        or re.match(r'^\s*\[\s*(?:[\[{"\]\d-]|true|false|null|$)', value)
    ):
        # Native graph compaction serializes nested records into string previews.
        # Apply the same boundary to complete previews; an incomplete container
        # cannot be safely redacted. Preserve string type for existing consumers.
        try:
            decoded = json.loads(value)
        except (ValueError, RecursionError):
            return "Preview withheld; full native fields remain in the owner source."
        return json.dumps(_project(decoded, depth + 1), ensure_ascii=False)
    if isinstance(value, str) and (
        value.startswith(("/", "~/", "file://", "\\\\"))
        or re.match(r"^[A-Za-z]:[\\/]", value)
    ):
        return "[local locator withheld]"
    if isinstance(value, str):
        return LOCAL_LOCATOR.sub("[local locator withheld]", value)
    return value


def _node(value):
    return isinstance(value, dict) and all(
        isinstance(value.get(key), str) for key in ("id", "kind", "title", "status")
    )


def _valid_shape(endpoint, data, parameters):
    if not isinstance(data, dict):
        return False
    if endpoint == "health":
        model = data.get("read_model")
        return (
            data.get("status") in {"ready", "degraded", "unavailable"}
            and isinstance(data.get("checked_at"), str)
            and isinstance(model, dict)
            and type(model.get("readable")) is bool
            and (
                model.get("revision") is None or isinstance(model.get("revision"), str)
            )
            and isinstance(data.get("freshness"), dict)
            and data.get("freshness_basis") == "synchronization_receipt"
            and (data.get("reason") is None or isinstance(data.get("reason"), str))
        )
    if endpoint == "network":
        return _valid_network(data)
    if endpoint in {"archive", "learning", "queue", "unresolved"}:
        return (
            isinstance(data.get("items"), list)
            and len(data["items"]) <= int(parameters["limit"])
            and all(
                isinstance(item, dict) and isinstance(item.get("id"), str)
                for item in data["items"]
            )
            and type(data.get("total")) is int
            and data["total"] >= len(data["items"])
            and data.get("limit") == int(parameters["limit"])
            and data.get("offset") == int(parameters["offset"])
        )
    if endpoint == "archive-record":
        return (
            isinstance(data.get("record"), dict)
            and data["record"].get("id") == parameters["id"]
            and isinstance(data.get("revision"), str)
            and isinstance(data.get("documents"), list)
        )
    if endpoint == "archive-overview":
        return (
            isinstance(data.get("revision"), str)
            and all(
                isinstance(data.get(key), dict)
                for key in (
                    "counts",
                    "coverage",
                    "preservation",
                    "provenance",
                    "facets",
                )
            )
            and isinstance(data.get("documents"), list)
        )
    if endpoint == "comparisons":
        return (
            isinstance(data.get("items"), list)
            and isinstance(data.get("limitations"), list)
            and all(
                isinstance(item, dict)
                and isinstance(item.get("conditions"), dict)
                and all(
                    isinstance(item.get(key), str)
                    for key in (
                        "id",
                        "label",
                        "unit",
                        "metric",
                        "baseline",
                        "comparable_group",
                        "verdict",
                    )
                )
                and type(item.get("value")) in (int, float)
                for item in data["items"]
            )
        )
    if endpoint == "clusters":
        return (
            isinstance(data.get("items"), list)
            and isinstance(data.get("basis"), str)
            and type(data.get("total")) is int
            and data["total"] == len(data["items"])
            and all(
                isinstance(item, dict)
                and isinstance(item.get("family"), str)
                and isinstance(item.get("lane"), str)
                and all(
                    type(item.get(key)) is int and item[key] >= 0
                    for key in ("node_count", "idea_count", "experiment_count")
                )
                for item in data["items"]
            )
        )
    if endpoint == "overview":
        return (
            isinstance(data.get("counts"), dict)
            and all(
                type(value) is int and value >= 0 for value in data["counts"].values()
            )
            and isinstance(data.get("facets"), dict)
            and isinstance(data.get("limitations"), list)
            and isinstance(data.get("freshness"), dict)
            and data["freshness"].get("state") in {"CURRENT", "PENDING", "UNAVAILABLE"}
        )
    if endpoint == "nodes":
        return (
            isinstance(data.get("items"), list)
            and len(data["items"]) <= int(parameters["limit"])
            and all(_node(item) for item in data["items"])
            and type(data.get("total")) is int
            and data["total"] >= 0
            and data.get("limit") == int(parameters["limit"])
            and data.get("offset") == int(parameters["offset"])
        )
    if endpoint == "node":
        return (
            _node(data.get("node"))
            and data["node"]["id"] == parameters["id"]
            and isinstance(data.get("edges"), list)
            and isinstance(data.get("related"), list)
            and all(_node(item) for item in data["related"])
            and _valid_relations_page(data, parameters)
        )
    return (
        isinstance(data.get("nodes"), list)
        and len(data["nodes"]) <= int(parameters["limit"])
        and all(_node(item) for item in data["nodes"])
        and isinstance(data.get("edges"), list)
        and any(item["id"] == parameters["id"] for item in data["nodes"])
        and type(data.get("truncated")) is bool
    )


def _valid_relations_page(data, parameters):
    page = data.get("relations_page")
    if page is None:
        return "relation_limit" not in parameters
    edges = data["edges"]
    if not all(
        isinstance(edge, dict)
        and all(
            isinstance(edge.get(key), str) and edge[key]
            for key in ("id", "source", "target", "relation")
        )
        and parameters["id"] in (edge["source"], edge["target"])
        for edge in edges
    ):
        return False
    endpoints = {
        edge["target"] if edge["source"] == parameters["id"] else edge["source"]
        for edge in edges
    }
    if (
        len({edge["id"] for edge in edges}) != len(edges)
        or len({item["id"] for item in data["related"]}) != len(data["related"])
        or any(item["id"] not in endpoints for item in data["related"])
    ):
        return False
    return (
        isinstance(page, dict)
        and isinstance(data.get("revision"), str)
        and bool(data["revision"])
        and all(type(page.get(key)) is int for key in ("total", "limit", "offset"))
        and page["total"] >= len(data["edges"])
        and 1 <= page["limit"] <= 150
        and 0 <= page["offset"] <= 1_000_000
        and len(data["edges"])
        == min(page["limit"], max(page["total"] - page["offset"], 0))
        and page["limit"] == int(parameters.get("relation_limit", "150"))
        and page["offset"] == int(parameters.get("relation_offset", "0"))
    )


def _valid_network(data):
    nodes, edges = data.get("nodes"), data.get("edges")
    if not (
        isinstance(nodes, list)
        and isinstance(edges, list)
        and isinstance(data.get("revision"), str)
        and data["revision"]
        and data.get("node_fields") == ["id", "kind", "title", "family", "lane"]
        and data.get("edge_fields") == ["source", "target", "relation", "basis"]
        and type(data.get("total_nodes")) is int
        and data["total_nodes"] == len(nodes)
        and type(data.get("unresolved_edges")) is int
        and data["unresolved_edges"] >= 0
        and type(data.get("total_edges")) is int
        and data["total_edges"] == len(edges) + data["unresolved_edges"]
        and isinstance(data.get("stats"), dict)
    ):
        return False
    if not all(
        isinstance(node, list)
        and len(node) == 5
        and all(isinstance(value, str) for value in node)
        for node in nodes
    ):
        return False
    if len({node[0] for node in nodes}) != len(nodes):
        return False
    for key in ("kinds", "relations", "families", "lanes"):
        groups = data["stats"].get(key)
        if not isinstance(groups, list) or not all(
            isinstance(group, dict)
            and isinstance(group.get("key"), str)
            and type(group.get("count")) is int
            and group["count"] >= 0
            for group in groups
        ):
            return False
        expected = data["total_edges"] if key == "relations" else data["total_nodes"]
        if sum(group["count"] for group in groups) != expected:
            return False
    return all(
        isinstance(edge, list)
        and len(edge) == 4
        and all(type(index) is int and 0 <= index < len(nodes) for index in edge[:2])
        and all(isinstance(value, str) for value in edge[2:])
        for edge in edges
    )


async def _native_reader_busy(response: httpx.Response) -> bool:
    if (
        response.status_code != 503
        or response.headers.get("retry-after") != "1"
        or response.headers.get("content-type", "").split(";", 1)[0].strip()
        != "application/json"
    ):
        return False
    declared = response.headers.get("content-length", "")
    if not declared.isdecimal() or int(declared) > NATIVE_BUSY_MAX_BYTES:
        return False
    payload = bytearray()
    async for chunk in response.aiter_bytes(chunk_size=NATIVE_BUSY_MAX_BYTES):
        if len(payload) + len(chunk) > NATIVE_BUSY_MAX_BYTES:
            return False
        payload.extend(chunk)
    if len(payload) != int(declared):
        return False
    try:
        # A duplicate or extra key is not the native admission response.
        fields = json.loads(payload, object_pairs_hook=lambda pairs: pairs)
    except (UnicodeError, ValueError, TypeError):
        return False
    return fields == [("error", NATIVE_BUSY_ERROR)]


async def read_research(endpoint, parameters, server):
    upstream_parameters = dict(parameters)
    if endpoint in {"nodes", "node", "graph"}:
        upstream_parameters["projection"] = "summary"
    deadline = (
        LONG_READ_DEADLINE_SECONDS
        if endpoint in LONG_READ_ENDPOINTS
        else READ_DEADLINE_SECONDS
    )
    expires_at = monotonic() + deadline
    stage = "TRANSPORT"

    def check_deadline():
        # The asyncio timeout cannot interrupt synchronous JSON and projection
        # work. Check their elapsed time before accepting a successful read.
        if monotonic() >= expires_at:
            raise TimeoutError

    try:
        async with asyncio.timeout(deadline):
            async with _client() as client:
                for attempt in range(NATIVE_BUSY_MAX_ATTEMPTS):
                    busy = False
                    async with client.stream(
                        "GET", ORIGIN + "/" + endpoint, params=upstream_parameters
                    ) as response:
                        if await _native_reader_busy(response):
                            if attempt + 1 == NATIVE_BUSY_MAX_ATTEMPTS:
                                raise HTTPException(
                                    503,
                                    NATIVE_BUSY_ERROR,
                                    headers={"Retry-After": "1"},
                                )
                            busy = True
                        elif response.status_code in {
                            403,
                            404,
                            409,
                            413,
                        } and endpoint in {
                            "archive",
                            "archive-record",
                            "archive-overview",
                        }:
                            raise HTTPException(
                                response.status_code,
                                "Research archive or source revision is unavailable",
                            )
                        elif response.status_code == 404 and endpoint in {
                            "node",
                            "graph",
                            "comparisons",
                        }:
                            raise HTTPException(404, "Research node not found")
                        elif response.status_code != 200:
                            raise HTTPException(
                                502, "Research OS read service is unavailable (RESEARCH_UPSTREAM)"
                            )
                        else:
                            if (
                                response.headers.get("content-type", "")
                                .split(";")[0]
                                .strip()
                                != "application/json"
                            ):
                                raise HTTPException(502, "Research OS expected JSON (RESEARCH_JSON)")
                            payload = bytearray()
                            async for chunk in response.aiter_bytes(chunk_size=65536):
                                payload.extend(chunk)
                                maximum = (
                                    NETWORK_MAX_BYTES
                                    if endpoint == "network"
                                    else (
                                        ARCHIVE_RECORD_MAX_BYTES
                                        if endpoint == "archive-record"
                                        else PAGED_MAX_BYTES.get(
                                            endpoint,
                                            (
                                                DETAIL_MAX_BYTES
                                                if endpoint in {"graph", "node"}
                                                else MAX_BYTES
                                            ),
                                        )
                                    )
                                )
                                if len(payload) > maximum:
                                    if endpoint in PAGED_MAX_BYTES:
                                        raise HTTPException(
                                            413,
                                            f"Complete research {endpoint} response exceeds the explicit "
                                            f"{maximum}-byte read limit; no records were silently sampled",
                                        )
                                    if endpoint in {"network", "archive-record"}:
                                        raise HTTPException(
                                            413,
                                            "Complete research response exceeds the explicit 64 MiB read limit; no records were silently sampled",
                                        )
                                    raise HTTPException(
                                        502, "Research response exceeds allowed size (RESEARCH_SIZE)"
                                    )
                    if not busy:
                        break
                    # The upstream stream has closed before waiting or retrying.
                    await asyncio.sleep(1)
        check_deadline()
        stage = "JSON"
        data = json.loads(
            payload,
            parse_constant=lambda value: (_ for _ in ()).throw(
                ValueError("Nonfinite JSON")
            ),
        )
        check_deadline()
        stage = "SCHEMA"
        valid_shape = _valid_shape(endpoint, data, parameters)
        check_deadline()
        if not valid_shape:
            raise ValueError("Invalid knowledge read model")
        if endpoint == "graph":
            # The native graph includes full evidence records. The graph needs
            # identity/provenance and edges; details stay on the node endpoint.
            data = dict(
                data,
                nodes=[
                    {key: value for key, value in node.items() if key != "data"}
                    for node in data["nodes"]
                ],
            )
            check_deadline()
        stage = "PROJECTION"
        projected = _project(data)
        check_deadline()
        if endpoint == "network":
            valid_network = _valid_network(projected)
            check_deadline()
            if not valid_network:
                raise ValueError(
                    "Research identity cannot be preserved by privacy projection"
                )
        result = {
            "data": projected,
            "source": {
                "owner": "research_os",
                "server": server,
                "read_only": True,
                "fetched_at": datetime.now(timezone.utc).isoformat(),
                "projection": "knowledge_records_without_file_locators",
                "freshness_note": "Fetch time is transport observation only. Research indexing freshness is the owner overview.freshness.",
            },
        }
        check_deadline()
        return result
    except HTTPException:
        raise
    except (TimeoutError, httpx.TimeoutException):
        raise HTTPException(
            504,
            f"Research OS did not answer within the {deadline:g} s read deadline",
        ) from None
    except (httpx.HTTPError, ValueError, TypeError, RecursionError):
        raise HTTPException(
            502, f"Research OS read failed (RESEARCH_{stage})"
        ) from None


async def read_research_document(parameters):
    """Stream a record-bound owner file with no path or credential forwarding.

    Documents are never buffered as JSON or silently truncated. Exact declared
    length is checked during delivery; invalid/unknown length fails before 200.
    The browser receives attachment and opaque sandbox policies even for HTML.
    """
    client = _client()
    response = None
    handed_off = False
    closed = False

    async def close_resources():
        nonlocal closed
        if closed:
            return
        # ASGI disconnects cancel an AnyIO scope. Teardown must still reach its
        # checkpoints, and a response close failure must not skip client close.
        with anyio.CancelScope(shield=True):
            try:
                if response is not None:
                    await response.aclose()
            finally:
                await client.aclose()
                closed = True

    class DocumentResponse(StreamingResponse):
        async def __call__(self, scope, receive, send):
            try:
                await super().__call__(scope, receive, send)
            finally:
                # Also covers a disconnect while response headers are sent,
                # before the body generator has started and acquired its finally.
                await close_resources()

    try:
        # Admission retries share one budget for opening the document. Delivery
        # remains streamed and retains its own declared-length checks below.
        async with asyncio.timeout(LONG_READ_DEADLINE_SECONDS):
            for attempt in range(NATIVE_BUSY_MAX_ATTEMPTS):
                request = client.build_request(
                    "GET",
                    ORIGIN + "/document",
                    params=parameters,
                    headers={"Accept-Encoding": "identity"},
                )
                response = await client.send(request, stream=True)
                if not await _native_reader_busy(response):
                    break
                await response.aclose()
                response = None
                if attempt + 1 == NATIVE_BUSY_MAX_ATTEMPTS:
                    raise HTTPException(
                        503,
                        NATIVE_BUSY_ERROR,
                        headers={"Retry-After": "1"},
                    )
                await asyncio.sleep(1)
        if response.status_code in {400, 403, 404, 409, 413}:
            raise HTTPException(
                response.status_code,
                "Research document is unavailable, denied, or belongs to a different source revision",
            )
        if response.status_code != 200:
            raise HTTPException(502, "Research document source is unavailable")
        raw_length = response.headers.get("content-length", "")
        if not raw_length.isascii() or not raw_length.isdecimal():
            raise ValueError("Research document requires a known content length")
        length = int(raw_length)
        if response.headers.get("content-encoding", "identity") != "identity":
            raise ValueError("Research document encoding changes declared byte length")
        media = response.headers.get("content-type", "application/octet-stream")
        if not re.fullmatch(
            r"[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+(?:; charset=utf-8)?", media
        ):
            raise ValueError("Invalid document media type")

        async def content():
            received = 0
            try:
                async for chunk in response.aiter_bytes(chunk_size=65536):
                    received += len(chunk)
                    if received > length:
                        raise RuntimeError(
                            "Research source exceeded its declared length"
                        )
                    yield chunk
                if received != length:
                    raise RuntimeError(
                        "Research source ended before its declared length"
                    )
            finally:
                await close_resources()

        result = DocumentResponse(
            content(),
            headers={
                "Content-Type": media,
                "Content-Length": str(length),
                "Content-Disposition": "attachment",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "Content-Security-Policy": "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'",
            },
        )
        handed_off = True
        return result
    except (TimeoutError, httpx.TimeoutException):
        raise HTTPException(
            504,
            f"Research OS did not answer within the {LONG_READ_DEADLINE_SECONDS:g} s read deadline",
        ) from None
    except (HTTPException, httpx.HTTPError, ValueError) as error:
        if isinstance(error, HTTPException):
            raise
        raise HTTPException(
            502, "Research OS returned no usable document stream"
        ) from None
    finally:
        if not handed_off:
            # Includes CancelledError and unexpected failures awaiting headers.
            await close_resources()
