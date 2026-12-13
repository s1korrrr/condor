"""``fleet-summary.v1`` against the response shapes a LIVE deployment publishes (synthesized, not captured).

The first version of the summary was written against fakes of the quant endpoints. A live stack differs:

* a V1 bot (``ok_rsi``) publishes bootstrap, fills, positions and ``quant-summary`` (admitted for all three live bots
  on 2026-10-25), but no ``quant-cycles``;
* a V3 bot publishes quant projections whose scope is unverified (``operational_label`` ``UNKNOWN``, no pairs, quote
  ``unknown``, no fees) and a runtime report with one controller row per pair that carries no per-pair inventory;
* every bot has a ``bootstrap`` runtime observation (controllers, held positions, active executors). Cards read it
  for executors and trading capability only; inventory is the one ``fleet-holdings.v1`` projection of the owner's
  quant view.

Each case below states the number a reader should see and the honest null it should not invent.
"""

import asyncio
import copy
import json
from pathlib import Path

import httpx
from fastapi import HTTPException

from condor.web import fleet_summary as fs
from condor.web import holdings
from condor.web.routes import fleet_summary as routes
from condor.web.routes import trading_visuals

from tests.test_fleet_summary import (  # noqa: F401  (store is a fixture)
    NOW_MS,
    SERVER,
    FakeReaders,
    card,
    client_for,
    fills,
    iso,
    quant_cycles,
    quant_summary,
    store,
    sync,
)

LIVE_BOTS = ["ok_rsi", "meridian_v3", "rsi_modular_v2"]


def runtime(bot, controllers, *, positions=(), active=(), age_s=4, **extra):
    return {
        "runtime_status": {
            "bot_name": bot,
            "updated_at": iso(NOW_MS - age_s * 1000),
            "controllers": controllers,
            "positions_held": list(positions),
            "active_executors": list(active),
            **extra,
        },
        "monitoring": {"bot_name": bot, "stale_threshold_seconds": 180.0},
    }


def controller(ident, pair, **extra):
    return {
        "controller_id": ident,
        "pair": pair,
        "observation_status": "available",
        "custom_info": {},
        **extra,
    }


def v1_bootstrap():
    return runtime(
        "ok_rsi",
        [
            controller("ok-rsi-bnb", "BNB-USDC"),
            controller("ok-rsi-eth", "ETH-USDC"),
            controller("ok-rsi-sol", "SOL-USDC"),
        ],
        positions=[
            {"controller_id": "ok-rsi-bnb", "pair": "BNB-USDC", "amount_base": 0.7},
            {"controller_id": "ok-rsi-eth", "pair": "ETH-USDC", "amount_base": 0.2},
        ],
    )


def v3_bootstrap():
    shared = {
        "controller_id": "m3-unified",
        "observation_status": "unavailable",
        "pair_projection_source": "native_owner_symbols",
        "custom_info": {},
    }
    executors = [
        {
            "executor_id": f"x{i}",
            "pair": pair,
            "controller_id": "m3-unified",
            "side": "buy",
            "executor_type": "position",
            "remaining_position_amount_base": "0.5",
        }
        for i, pair in enumerate(("BNB-USDC", "ETH-USDC", "SOL-USDC"))
    ]
    return runtime(
        "meridian_v3",
        [dict(shared, pair=p) for p in ("BNB-USDC", "ETH-USDC", "SOL-USDC")],
        active=executors,
    )


def v2_bootstrap():
    return runtime(
        "rsi_modular_v2",
        [
            controller(
                "c1",
                "ETH-USDC",
                custom_info={"episode": {"enabled": True, "base": "1.5"}},
            ),
            controller("c2", "BTC-USDC"),
        ],
    )


def v3_summary():
    body = quant_summary("meridian_v3", NOW_MS - 3_000, pairs=[])
    body["data"]["operational_label"] = "UNKNOWN"
    return body


def v3_cycles():
    body = quant_cycles("meridian_v3")
    body["quote_currency"] = "unknown"
    body["cycle_counts"] = {"open": 3, "closed_scored": 4}
    body["statistics"] = {"fill_count": 22, "fees_quote": None}
    return body


class LiveShapeReaders(FakeReaders):
    def __init__(self, store, **kwargs):
        super().__init__(store, registry=LIVE_BOTS, **kwargs)
        self.ledger_rows = None

    async def owner(self, bot, path, params):
        self.calls.append((bot, path))
        ledger = lambda base: fills(bot, base)  # noqa: E731
        if path == "bootstrap":
            return fs.OwnerRead(
                {
                    "ok_rsi": v1_bootstrap,
                    "meridian_v3": v3_bootstrap,
                    "rsi_modular_v2": v2_bootstrap,
                }[bot]()
            )
        if path == "fills":
            payload = ledger(NOW_MS - 120_000)
            if self.ledger_rows is not None:
                payload["rows"] = payload["rows"][: self.ledger_rows]
            return fs.OwnerRead(payload)
        if bot == "ok_rsi" and path == "quant-summary":
            return fs.OwnerRead(quant_summary(bot, NOW_MS - 4_000, pairs=[
                {"pair": "BNB-USDC", "units": "0.7"}, {"pair": "ETH-USDC", "units": "0.2"}, {"pair": "SOL-USDC", "units": "0"},
            ]))
        if bot == "ok_rsi" and path == "quant-cycles":
            return fs.OwnerRead(None, fs.SOURCE_UNAVAILABLE)  # V1 publishes no lifecycle projection
        if bot == "meridian_v3" and path == "quant-summary":
            return fs.OwnerRead(v3_summary())
        if bot == "meridian_v3" and path == "quant-cycles":
            return fs.OwnerRead(v3_cycles())
        if bot == "rsi_modular_v2" and path == "quant-summary":
            return fs.OwnerRead(quant_summary(bot, NOW_MS - 60_000))
        return await super().owner(bot, path, params)


async def build_live(store, view="full", **kwargs):
    readers = LiveShapeReaders(store, **kwargs)
    return await fs.build_fleet_summary(
        SERVER, view, readers, NOW_MS, is_admin=True, user_id=7
    )


@sync
async def test_report_clock_comes_from_the_source_that_establishes_currentness(store):
    class Readers(LiveShapeReaders):
        async def owner(self, bot, path, params):
            if bot == "meridian_v3" and path == "quant-summary":
                return fs.OwnerRead(quant_summary(bot, NOW_MS - 240_000))
            return await super().owner(bot, path, params)

    body = await fs.build_fleet_summary(
        SERVER, "full", Readers(store), NOW_MS, is_admin=True, user_id=7
    )
    v3 = card(body, "meridian_v3")
    assert v3["report_stale"] is False
    assert v3["report_at_ms"] == NOW_MS - 4_000


@sync
async def test_v1_inventory_from_the_owner_quant_view_and_counts_from_runtime_and_fill_ledger(store):
    body = await build_live(store)
    v1 = card(body, "ok_rsi")
    assert v1["positions"] == {"held": 2, "registered": 3, "current": True}
    assert (v1["executors"], v1["executors_basis"]) == (0, "runtime_active_executors")
    assert v1["fees"] == {"amount": "0.8", "unit": "USDC"}
    # No lifecycle projection: the 24h cycle counts are unknown, never zero.
    assert v1["trades"] == {"lifetime": 2, "opened_24h": None, "closed_24h": None}
    assert v1["report_at_ms"] == NOW_MS - 4_000 and v1["report_stale"] is False
    # The recorded runtime shape predates the owner's trading capability: that absence is named, not hidden.
    assert [g for g in v1["missing"] if g["field"] != "pnl_day"] == [{"field": "trading", "reason": fs.INVALID}]
    assert not [m for m in body["missing"] if m.get("bot") == "ok_rsi" and m.get("section") == "bots"
                and m["field"] not in ("pnl_day", "trading")]


@sync
async def test_v3_with_unverified_quant_keeps_unknown_inventory_null_but_counts_executors_and_fees(store):
    v3 = card(await build_live(store), "meridian_v3")
    # The owner's quant view is not admitted (no coverage, UNKNOWN label): held is unknown, not zero.
    assert v3["positions"] is None
    assert {"field": "positions", "reason": fs.SOURCE_UNAVAILABLE} in v3["missing"]
    assert (v3["executors"], v3["executors_basis"]) == (3, "runtime_active_executors")
    # Cycles publish no fees and an unknown quote: the fill ledger supplies both.
    assert v3["fees"] == {"amount": "0.8", "unit": "USDC"}
    assert v3["trades"]["lifetime"] == 22 and v3["trades"]["opened_24h"] == 2
    assert not [g for g in v3["missing"] if g["field"] in ("fees", "trades", "executors")]


@sync
async def test_held_inventory_is_the_owner_quant_view_not_a_bootstrap_rederivation(store):
    # The bootstrap carries an episode bag (ETH 1.5) and a flat BTC controller; the owner's quant view
    # (ETH 1.2, BTC 0, SOL 3, 60 s old) is the inventory. Episode bags are the owner's rule to count.
    v2 = card(await build_live(store), "rsi_modular_v2")
    assert v2["positions"] == {"held": 2, "registered": 3, "current": False}
    assert v2["fees"] == {"amount": "0.42", "unit": "USDC"}  # cycles stay the first source


@sync
async def test_a_stale_runtime_observation_is_labelled_and_lifecycle_executors_win(store):
    class Stale(LiveShapeReaders):
        async def owner(self, bot, path, params):
            if path == "bootstrap" and bot == "rsi_modular_v2":
                return fs.OwnerRead(
                    runtime(
                        bot, [controller("c1", "ETH-USDC")], age_s=100, active=[]
                    )
                )
            return await super().owner(bot, path, params)

    body = await fs.build_fleet_summary(
        SERVER, "full", Stale(store), NOW_MS, is_admin=True, user_id=7
    )
    v2 = card(body, "rsi_modular_v2")
    assert v2["positions"]["current"] is False
    assert v2["executors_basis"] == "open_lifecycle_cycles"


@sync
async def test_a_runtime_observation_of_another_bot_is_not_admitted(store):
    class Mixed(LiveShapeReaders):
        async def owner(self, bot, path, params):
            if path == "bootstrap" and bot == "ok_rsi":
                return fs.OwnerRead(v3_bootstrap())  # identity mismatch
            return await super().owner(bot, path, params)

    body = await fs.build_fleet_summary(
        SERVER, "full", Mixed(store), NOW_MS, is_admin=True, user_id=7
    )
    v1 = card(body, "ok_rsi")
    # The runtime report is rejected: executors fall back to the owner's open cycles, and inventory still
    # follows the owner's own quant view. Nothing is taken from the other bot's observation.
    assert (v1["executors"], v1["executors_basis"]) == (2, "open_lifecycle_cycles")
    assert v1["positions"] == {"held": 2, "registered": 3, "current": True}
    assert v1["trading"] is None


@sync
async def test_a_fill_ledger_cut_at_the_page_limit_is_never_a_lifetime_total(store, monkeypatch):
    monkeypatch.setattr(fs, "OWNER_FILL_LIMIT", 2)  # the synthesized ledger has 2 rows of its own bot
    v1 = card(await build_live(store), "ok_rsi")
    assert v1["fees"] is None and v1["trades"] is None
    assert {"field": "fees", "reason": fs.INVALID} in v1["missing"]
    assert {"field": "trades", "reason": fs.INVALID} in v1["missing"]


@sync
async def test_a_ledger_row_without_a_fee_leaves_fees_null_but_keeps_the_count(store):
    class NoFee(LiveShapeReaders):
        async def owner(self, bot, path, params):
            result = await super().owner(bot, path, params)
            if path == "fills" and bot == "ok_rsi":
                result = fs.OwnerRead(copy.deepcopy(result.payload))
                del result.payload["rows"][0]["exact_trade_fee_in_quote"]
            return result

    body = await fs.build_fleet_summary(
        SERVER, "full", NoFee(store), NOW_MS, is_admin=True, user_id=7
    )
    v1 = card(body, "ok_rsi")
    assert v1["fees"] is None and v1["trades"]["lifetime"] == 2


@sync
async def test_recent_fills_come_from_the_wide_ledger_read_and_exclude_paper(store):
    body = await build_live(store)
    assert body["sections"]["fills"]["status"] == "ok"
    assert len(body["fills"]) == 2
    assert {row["bot"] for row in body["fills"]} == {"ok_rsi"}
    assert all(card(body, bot)["paper"] is None for bot in ("meridian_v3", "rsi_modular_v2"))
    readers = LiveShapeReaders(store)
    await fs.build_fleet_summary(SERVER, "glance", readers, NOW_MS, is_admin=True, user_id=7)
    assert ("ok_rsi", "bootstrap") in readers.calls and ("ok_rsi", "fills") in readers.calls


# ── the live readers: the same authenticated mechanism the trading-visuals proxy uses ──


SOURCES = {
    "ok_rsi": {
        "server": "v2",
        "url": "http://127.0.0.1:8000/trading-visuals",
        "username_env": "TEST_NATIVE_USER",
        "password_env": "TEST_NATIVE_PASS",
    },
    "rsi_modular_v2": {"server": "v2", "url": "http://127.0.0.1:8000/trading-visuals"},
}


def serve(monkeypatch, handler):
    monkeypatch.setattr(trading_visuals, "_sources", lambda: SOURCES)
    monkeypatch.setattr(
        trading_visuals,
        "_client",
        lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )


def test_live_owner_read_sends_the_proxys_basic_auth_path_and_bot_scope(monkeypatch):
    monkeypatch.setenv("TEST_NATIVE_USER", "reader")
    monkeypatch.setenv("TEST_NATIVE_PASS", "not-a-real-secret")
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, json={"rows": []})

    serve(monkeypatch, handler)
    read = asyncio.run(routes.LiveReaders().owner("ok_rsi", "fills", {"limit": "500"}))
    assert read.payload == {"rows": []} and read.reason is None
    request = seen[0]
    assert request.url.path == "/trading-visuals/fills"
    assert dict(request.url.params) == {"bot": "ok_rsi", "limit": "500"}
    assert request.headers["authorization"].startswith("Basic ")


def test_live_owner_read_reasons_are_honest(monkeypatch):
    monkeypatch.setenv("TEST_NATIVE_USER", "reader")
    monkeypatch.setenv("TEST_NATIVE_PASS", "not-a-real-secret")
    serve(
        monkeypatch,
        lambda request: httpx.Response(404 if "quant" in request.url.path else 200, json={}),
    )
    live = routes.LiveReaders()
    assert asyncio.run(live.owner("ok_rsi", "quant-summary", {})).reason == fs.SOURCE_UNAVAILABLE
    assert asyncio.run(live.owner("unregistered", "fills", {})).reason == fs.NOT_CONFIGURED

    def broken():
        raise HTTPException(503, "invalid")

    monkeypatch.setattr(trading_visuals, "_sources", broken)
    assert asyncio.run(live.owner("ok_rsi", "fills", {})).reason == fs.NOT_CONFIGURED


def test_the_proxy_and_the_summary_share_one_credential_helper(monkeypatch):
    monkeypatch.setenv("TEST_NATIVE_USER", "reader")
    monkeypatch.setenv("TEST_NATIVE_PASS", "not-a-real-secret")
    assert trading_visuals.source_auth(SOURCES["rsi_modular_v2"]) is None
    assert isinstance(trading_visuals.source_auth(SOURCES["ok_rsi"]), httpx.BasicAuth)


# ── selected-view cache reuse ──


def test_glance_cache_never_satisfies_full_but_full_cache_serves_glance(
    monkeypatch, store
):
    client = client_for(monkeypatch, store)
    monkeypatch.setattr(routes, "CACHE_TTL_SECONDS", 60)
    readers = routes.READERS
    glance = client.get(f"/api/v1/servers/{SERVER}/fleet/summary?view=glance")
    glance_calls = len(readers.calls)
    full = client.get(f"/api/v1/servers/{SERVER}/fleet/summary")
    assert glance.status_code == full.status_code == 200 and glance_calls > 0
    assert len(readers.calls) > glance_calls
    assert ("ok_rsi_paper", "quant-cycles") in readers.calls
    assert ("ok_rsi_paper", "fills") in readers.calls
    assert "paper_fills" in full.json()
    assert glance.json()["market"] is not None and full.json()["market"] is not None
    assert glance.json()["generated_at_ms"] == full.json()["generated_at_ms"]
    assert glance.headers["ETag"] != full.headers["ETag"]

    routes._cache.clear()
    readers.calls.clear()
    full = client.get(f"/api/v1/servers/{SERVER}/fleet/summary?view=full")
    full_calls = len(readers.calls)
    glance = client.get(f"/api/v1/servers/{SERVER}/fleet/summary?view=glance")
    assert glance.status_code == full.status_code == 200
    assert glance.json() == fs.glance(full.json())
    assert len(glance.json()["fills"]) == fs.RECENT_FILLS["glance"]
    assert len(readers.calls) == full_calls


def _v3_fixture(name):
    return json.loads(
        (Path(__file__).parent / "fixtures" / "fleet_summary" / name).read_text()
    )


def test_owner_coverage_not_the_unknown_label_admits_a_current_v3_summary():
    # Real reporting envelope: the unified controller publishes no per-pair state, so the label stays UNKNOWN
    # while the owner admits the source through `coverage`. Shared with the browser test (quant-roster).
    admitted = _v3_fixture("quant_summary_meridian_v3_admitted.json")
    assert admitted["data"]["operational_label"] == "UNKNOWN"
    clock = fs._instant_ms(admitted["generated_at"]) + 1_000
    assert fs.project_quant_summary(admitted, "meridian_v3", clock)["admitted"] is True
    assert fs.project_quant_summary(admitted, "meridian_v3", clock)["open_cycles"] == 10
    view = holdings.project_bot(admitted, "meridian_v3", clock)
    assert view["state"] == "current"
    assert [p["pair"] for p in view["pairs"]] == [
        "BNB-USDC",
        "BTC-USDC",
        "ETH-USDC",
        "SOL-USDC",
        "XRP-USDC",
    ]
    assert view["held_pair_count"] == 5
    # Two minutes later the same observation is last known, labelled stale: never current, never dropped.
    stale = holdings.project_bot(admitted, "meridian_v3", clock + 120_000)
    assert stale["state"] == "stale" and stale["held_pair_count"] == 5


def test_an_owner_declared_unverified_scope_stays_unadmitted():
    unverified = _v3_fixture("quant_summary_meridian_v3_unverified.json")
    clock = fs._instant_ms(unverified["generated_at"]) + 1_000
    forged = copy.deepcopy(unverified)
    forged["data"]["operational_label"] = "HOLDING"
    forged["data"]["pairs"] = [{"pair": "ETH-USDC", "units": "1"}]
    for payload in (unverified, forged):
        view = fs.project_quant_summary(payload, "meridian_v3", clock)
        assert view["current"] is True and view["admitted"] is False
        inventory = holdings.project_bot(payload, "meridian_v3", clock)
        assert inventory["state"] == "unavailable" and inventory["pairs"] == []
