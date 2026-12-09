"""``fleet-summary.v1``: assembly, honest-null semantics, glance budget, ETag and the HTTP route."""

import asyncio
import copy
import functools
import json
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from condor.performance_history import PerformanceHistory
from condor.web import fleet_pnl
from condor.web import fleet_summary as fs
from condor.web import market_verdict as mv
from condor.web.auth import get_current_user
from condor.web.models import WebUser
from condor.web.routes import fleet_summary as routes

FRAME = json.loads(
    (Path(__file__).parent / "fixtures" / "market-picture.240.fixture.json").read_text()
)
CUTOFF = FRAME["cutoff_ms"]
NOW_MS = CUTOFF + 30_000
NOW_S = NOW_MS / 1000
SERVER = "v2"
BOTS = ["ok_rsi", "rsi_modular_v2", "ok_rsi_paper"]


def sync(test):
    """Run an async test on its own loop (this suite has no async plugin)."""

    @functools.wraps(test)
    def wrapper(*args, **kwargs):
        return asyncio.run(test(*args, **kwargs))

    return wrapper


def iso(ms):
    return (
        datetime.fromtimestamp(ms / 1000, tz=timezone.utc)
        .isoformat()
        .replace("+00:00", "Z")
    )


def account_analytics(
    observed_ms=NOW_MS - 30_000, *, amount="1000", complete=True, unpriced=()
):
    return {
        "schema_version": 1,
        "quote_currency": "USDT",
        "scope": {
            "account": "master_account",
            "connector": "okx",
            "market": "spot",
            "identity": "account-revision-1",
        },
        "capture_mode": "observation-driven",
        "current": {
            "observed_at": iso(observed_ms),
            "priced_total": amount,
            "valuation_complete": complete,
            "unpriced_assets": list(unpriced),
            "holdings": [],
        },
        "history": None,
        "changes": [],
        "performance": {"available": False, "reason": "Cash flows not reconciled"},
    }


def seed(store, bots=("ok_rsi", "rsi_modular_v2")):
    rows = {
        "ok_rsi": [(1439, 1, 0.5), (600, 2, 1), (1, 4, 2)],
        "rsi_modular_v2": [(300, 0, 0), (1, 1.5, 1.0)],
        "ok_rsi_paper": [(60, 5, 2), (1, 9, 4)],
    }
    with store._connect() as conn:
        for bot in bots:
            for minutes, total, realized in rows.get(bot, [(300, 0, 0), (1, 1, 0.5)]):
                conn.execute(
                    # A paper bot's simulated history lives apart from live points.
                    f"INSERT INTO {'paper_points' if fs.is_paper(bot) else 'points'} VALUES (?,?,?,?,?,?,?,?,?)",
                    (
                        SERVER,
                        bot,
                        NOW_S - minutes * 60,
                        f"boot-{bot}",
                        f"seg-{bot}",
                        "USDC",
                        str(realized),
                        str(round(total - realized, 10)),
                        str(total),
                    ),
                )
    store.record_wallet(
        SERVER,
        {
            "ok_rsi": {
                "timestamp": NOW_S - 30,
                "currency": "USDC",
                "value_quote": "1000",
                "balances": [
                    {
                        "asset": "USDC",
                        "total": "600",
                        "available": "600",
                        "value": "600",
                    },
                    {
                        "asset": "ETH",
                        "total": "0.2",
                        "available": "0.2",
                        "value": "400",
                    },
                ],
            }
        },
        now=NOW_S,
    )


def quant_summary(bot, heartbeat_ms, pairs=None, open_cycles=2):
    return {
        "schema_version": "rsibot.quant_ops.v1",
        "execution_authorized": False,
        "generated_at": iso(NOW_MS - 1000),
        # Live owners always publish their verified quote currency (read 2026-10-25).
        "scope": {"bot_key": bot, "execution_mode": "live", "quote_currency": "USDC"},
        "data": {
            "bot_id": bot,
            "heartbeat": iso(heartbeat_ms),
            "operational_label": "RUNNING",
            "pairs": (
                pairs
                if pairs is not None
                else [
                    {"pair": "ETH-USDC", "units": "1.2"},
                    {"pair": "BTC-USDC", "units": "0"},
                    {"pair": "SOL-USDC", "units": "3"},
                ]
            ),
            "cycle_counts": {"open": open_cycles},
        },
    }


def quant_cycles(bot):
    return {
        "bot_id": bot,
        "execution_authorized": False,
        "source": "executor_lifecycle",
        "quote_currency": "USDC",
        "cycle_counts": {"open": 1, "closed_scored": 3},
        "statistics": {"fill_count": 12, "fees_quote": "0.4200"},
        "cycles": [
            {
                "cycle_id": "c1",
                "outcome": "closed",
                "first_fill_at": iso(NOW_MS - 3600_000),
                "closed_at": iso(NOW_MS - 1800_000),
                "fill_count": 2,
            },
            {
                "cycle_id": "c2",
                "outcome": "closed",
                "first_fill_at": iso(NOW_MS - 3 * 86_400_000),
                "closed_at": iso(NOW_MS - 2 * 86_400_000),
                "fill_count": 2,
            },
            {
                "cycle_id": "c3",
                "outcome": "open",
                "first_fill_at": iso(NOW_MS - 600_000),
                "closed_at": None,
                "fill_count": 1,
            },
        ],
    }


def fills(bot, base):
    return {
        "rows": [
            {
                "fill_id": f"{bot}-1",
                "bot_name": bot,
                "pair": "ETH-USDC",
                "side": "BUY",
                "exact_amount": "0.1",
                "exact_price": "2000.5",
                "value_quote_exact": "200.05",
                "exact_trade_fee_in_quote": "0.2",
                # As reporting emits an admitted receipt (sqlite_reader._normalized_fills).
                "exact_receipt_source": "order_filled_event_v1",
                "receipt_precision": {"amount": "exact_decimal", "price": "exact_decimal", "fee_quote": "exact_decimal"},
                "timestamp": iso(base),
            },
            {
                "fill_id": f"{bot}-2",
                "bot_name": bot,
                "pair": "BTC-USDC",
                "side": "SELL",
                "amount_base": 0.01,
                "price_quote": 60000,
                "gross_volume_quote": 600,
                "fee_quote": 0.6,
                "receipt_precision": {"amount": "legacy_6dp", "price": "legacy_6dp", "fee_quote": "legacy_6dp"},
                "timestamp": iso(base - 60_000),
            },
            {
                "fill_id": "other",
                "bot_name": "someone_else",
                "pair": "X-Y",
                "timestamp": iso(base),
            },
        ]
    }


INCIDENTS = {
    "incident_store": {
        "state": "available",
        "generated_at": iso(NOW_MS - 5000),
        "detail": "ok",
        "monitor": {"state": "healthy", "last_cycle_at": iso(NOW_MS - 5000)},
        "incidents": [
            {"id": "1", "state": "open", "severity": "critical"},
            {"id": "2", "state": "open", "severity": "warning"},
            {"id": "3", "state": "resolved", "severity": "warning"},
        ],
    }
}


def market_items():
    return [
        {
            "cutoff_ms": CUTOFF - k * 60_000,
            "gap_before": False,
            "snapshot_id": "ab" * 32,
            "breadth": {h: {"pressure": "-0.4"} for h in mv.HORIZONS},
        }
        for k in range(60, 0, -1)
    ]


def bots_status():
    def bot(pnl):
        return {
            "status": "running",
            "performance": {
                "rsi_okx_ETH-USDC": {
                    "status": "running",
                    "performance": {
                        "realized_pnl_quote": pnl / 2,
                        "unrealized_pnl_quote": pnl / 2,
                        "global_pnl_quote": pnl,
                        "volume_traded": 10,
                    },
                }
            },
        }

    return {
        "data": {"ok_rsi": bot(3.5), "rsi_modular_v2": bot(1.5), "ok_rsi_paper": bot(9)}
    }


class FakeReaders:
    def __init__(
        self,
        store,
        *,
        registry=BOTS,
        status=True,
        market=True,
        owners=True,
        wallet=True,
    ):
        (
            self.store,
            self.registry,
            self.status,
            self.with_market,
            self.with_owners,
            self.with_wallet,
        ) = (store, registry, status, market, owners, wallet)
        self.calls = []
        self.performance_calls = []

    def registered_bots(self, server):
        return list(self.registry) if self.registry is not None else None

    async def bots_status(self, server):
        return bots_status() if self.status else None

    async def account(self, server, user_id):
        return (
            fs.OwnerRead(account_analytics())
            if self.with_wallet
            else fs.OwnerRead(None, fs.SOURCE_UNAVAILABLE)
        )

    def performance(self, server, bot, range_, now_s):
        self.performance_calls.append((bot, range_))
        return self.store.read(server, bot, range_, now_s)

    def wallet(self, server, bot, range_, now_s):
        if not self.with_wallet:
            raise OSError("wallet store unavailable")
        return self.store.read_wallet(server, bot, range_, now_s)

    async def market(self, server, user_id):
        if not self.with_market:
            return fs.MarketRead(reason=fs.FRAME_UNAVAILABLE)
        return fs.MarketRead(frame=copy.deepcopy(FRAME), history=market_items())

    async def owner(self, bot, path, params):
        self.calls.append((bot, path))
        if not self.with_owners:
            return fs.OwnerRead(None, fs.SOURCE_UNAVAILABLE)
        if path == "quant-summary":
            return fs.OwnerRead(
                quant_summary(
                    bot, NOW_MS - (60_000 if bot == "rsi_modular_v2" else 5_000)
                )
            )
        if path == "quant-cycles":
            return fs.OwnerRead(quant_cycles(bot))
        if path == "fills":
            # The ledger was fetched 2 s before NOW, as a live owner read records its fetch time.
            return fs.OwnerRead(
                fills(bot, NOW_MS - (7 * 60_000 if bot == "ok_rsi" else 2 * 60_000)),
                read_at_ms=NOW_MS - 2_000,
            )
        if path == "operations":
            return fs.OwnerRead(getattr(self, "incident_payload", INCIDENTS))
        raise AssertionError(path)


@pytest.fixture
def store(tmp_path):
    store = PerformanceHistory(tmp_path / "native-performance.sqlite3")
    seed(store, ("ok_rsi", "rsi_modular_v2", "ok_rsi_paper"))
    return store


async def build(store, view="full", *, admin=True, now_ms=NOW_MS, **kwargs):
    return await fs.build_fleet_summary(
        SERVER, view, FakeReaders(store, **kwargs), now_ms, is_admin=admin, user_id=7
    )


def card(body, bot):
    return next(c for c in body["bots"] if c["bot"] == bot)


@sync
async def test_full_summary_golden_numbers(store):
    body = await build(store)
    assert (
        body["schema_version"] == "fleet-summary.v1"
        and body["view"] == "full"
        and body["server"] == SERVER
    )
    assert body["generated_at_ms"] == NOW_MS

    assert body["wallet"] == {
        "equity": "1000",
        "unit": "USDT",
        "observed_at_ms": NOW_MS - 30_000,
        "source_bot": None,
        "source": "native_account_portfolio",
        "account_scope": {
            "account": "master_account",
            "connector": "okx",
            "market": "spot",
            "identity": "account-revision-1",
        },
        "valuation_complete": True,
        "unpriced_assets": [],
        "unpriced_count": 0,
        "stale": False,
        "held": False,
    }

    pnl = body["pnl"]
    # ok_rsi day 1->4 = 3 (full 24h coverage); rsi_modular_v2 day 0->1.5 (starts 5h ago: partial). The paper bot is not capital.
    assert pnl["unit"] == "USDC"
    assert (
        pnl["day"]["total"] == "4.5"
        and pnl["day"]["realized"] == "2.5"
        and pnl["day"]["unrealized"] == "2"
    )
    assert (
        pnl["day"]["counted"] == 2
        and pnl["day"]["expected"] == 2
        and pnl["day"]["partial"] is True
        and pnl["day"]["missing"] == []
    )
    assert (
        pnl["week"]["total"] == "4.5"
        and pnl["month"]["total"] == "4.5"
        and pnl["all"]["total"] == "4.5"
    )
    assert [b["bot"] for b in pnl["day"]["bots"]] == ["ok_rsi", "rsi_modular_v2"]
    assert (
        pnl["day"]["since_ms"] == NOW_MS - 1439 * 60_000
        and pnl["day"]["latest_at_ms"] == NOW_MS - 60_000
    )

    # The verdict is the browser rule on the stored frame and history.
    expected = mv.market_verdict(
        mv.frame_from_raw(FRAME),
        "60",
        history=mv.history_from_items(market_items(), CUTOFF),
    )
    assert body["market"]["verdict"] == expected and expected["horizon_label"] == "1h"
    assert (
        body["market"]["frame"]["freshness"] == "fresh"
        and body["market"]["frame"]["cutoff_ms"] == CUTOFF
    )
    assert body["market"]["history_points"] == 60

    ok, v2, paper = (
        card(body, "ok_rsi"),
        card(body, "rsi_modular_v2"),
        card(body, "ok_rsi_paper"),
    )
    assert (
        ok["display_name"],
        ok["generation"],
        v2["display_name"],
        v2["generation"],
        paper["generation"],
    ) == ("ok_rsi", "V1", "rsi_modular_v2", "V2", None)
    assert ok["status"] == "running" and ok["controllers"] == 1
    assert ok["positions"] == {"held": 2, "registered": 3, "current": True}
    assert ok["executors"] == 1 and ok["executors_basis"] == "open_lifecycle_cycles"
    assert ok["report_at_ms"] == NOW_MS - 5000 and ok["report_stale"] is False
    assert (
        v2["report_stale"] is True
    )  # heartbeat 60s old: older than the 30s owner currency window
    # The fixture's day window sums across unrecorded time; like the fleet window, the bot's
    # own day keeps `partial` for a late history start and carries the gap in `uncovered_ms`.
    ok_day_gap = next(
        b["uncovered_ms"] for b in body["pnl"]["day"]["bots"] if b["bot"] == "ok_rsi"
    )
    assert ok_day_gap > 0
    assert ok["pnl_day"] == {
        "change": "3",
        "unit": "USDC",
        "partial": False,
        "stale": False,
        "uncovered_ms": ok_day_gap,
    }
    assert v2["pnl_day"]["partial"] is True
    # The fixture status is not a current native observation, so (as in the dashboard's
    # projectControllerPnl) the controller sum is not used; the newest saved sample stands in.
    assert ok["net_now"] == {"value": "4", "unit": "USDC", "source": "history"}
    assert ok["fees"] == {"amount": "0.42", "unit": "USDC"}
    assert ok["trades"] == {"lifetime": 12, "opened_24h": 2, "closed_24h": 1}
    # A paper card carries its own simulated numbers; they never enter the fleet windows above.
    assert paper["paper"] is True and paper["missing"] == []
    assert paper["pnl_day"] == {
        "change": "4",
        "unit": "USDC",
        "partial": True,
        "stale": False,
        "uncovered_ms": 3_540_000,
        "simulated": True,
    }
    assert paper["net_now"] == {
        "value": "9",
        "unit": "USDC",
        "source": "history",
        "simulated": True,
    }
    assert all(m.get("bot") != "ok_rsi_paper" for m in body["missing"])

    assert [(f["bot"], f["fill_id"]) for f in body["fills"]][:3] == [
        ("rsi_modular_v2", "rsi_modular_v2-1"),
        ("rsi_modular_v2", "rsi_modular_v2-2"),
        ("ok_rsi", "ok_rsi-1"),
    ]
    assert (
        body["fills"][0]["price"] == "2000.5"
        and body["fills"][1]["volume"] == "600"
        and len(body["fills"]) == 4
        and all(f["fill_id"] != "other" for f in body["fills"])
    )

    assert (
        body["incidents"]["open"] == 2
        and body["incidents"]["critical"] == 1
        and body["incidents"]["state"] == "critical"
    )

    assert {name: s["status"] for name, s in body["sections"].items()} == {
        "wallet": "ok",
        "pnl": "partial",
        "market": "ok",
        "bots": "stale",
        "fills": "ok",
        "incidents": "ok",
    }
    assert body["sections"]["pnl"]["observed_at_ms"] == NOW_MS - 60_000
    assert body["sections"]["market"]["observed_at_ms"] == CUTOFF
    json.dumps(body, allow_nan=False)


@sync
async def test_nothing_is_invented_when_every_source_fails(store):
    body = await build(store, status=False, market=False, owners=False, wallet=False)
    assert (
        body["wallet"] is None
        and body["market"] is None
        and body["fills"] is None
        and body["incidents"] is None
    )
    assert (
        body["sections"]["wallet"]["status"] == "missing"
        and body["sections"]["market"]["reason"] == fs.FRAME_UNAVAILABLE
    )
    # PnL still comes from the stored history, which needs no live owner.
    assert body["pnl"]["day"]["total"] == "4.5"
    for c in body["bots"]:
        assert (
            c["status"] is None
            and c["positions"] is None
            and c["executors"] is None
            and c["fees"] is None
            and c["trades"] is None
        )
        assert {"field": "fees", "reason": fs.SOURCE_UNAVAILABLE} in c["missing"]
    reasons = {(m["section"], m.get("field"), m["reason"]) for m in body["missing"]}
    assert ("market", None, fs.FRAME_UNAVAILABLE) in reasons and (
        "wallet",
        None,
        fs.NO_REGISTRY,
    ) not in reasons
    assert ("fills", None, fs.SOURCE_UNAVAILABLE) in reasons and (
        "incidents",
        None,
        fs.SOURCE_UNAVAILABLE,
    ) in reasons
    assert "navailable" not in json.dumps(body).replace(
        "SOURCE_UNAVAILABLE", ""
    ).replace("FRAME_UNAVAILABLE", "").replace("HISTORY_UNAVAILABLE", "")


@sync
async def test_no_registry_falls_back_to_status_and_says_so(store):
    body = await build(store, registry=None)
    assert [c["bot"] for c in body["bots"]] == [
        "ok_rsi",
        "rsi_modular_v2",
        "ok_rsi_paper",
    ]
    assert {"section": "bots", "reason": fs.REGISTRY_FROM_STATUS} in body["missing"]
    empty = await build(store, registry=None, status=False)
    assert (
        empty["bots"] == []
        and empty["pnl"] is None
        and empty["sections"]["bots"]["reason"] == fs.NO_REGISTRY
        and empty["sections"]["pnl"]["reason"] == fs.NO_REGISTRY
    )


@sync
async def test_incidents_are_admin_only(store):
    readers = FakeReaders(store)
    body = await fs.build_fleet_summary(
        SERVER, "full", readers, NOW_MS, is_admin=False, user_id=7
    )
    assert (
        body["incidents"] is None
        and body["sections"]["incidents"]["reason"] == fs.FORBIDDEN
    )
    assert not [
        call for call in readers.calls if call[1] == "operations"
    ], "a non-admin never triggers the operations read"


@sync
async def test_full_incident_projection_details_are_bounded_and_glance_stays_compact(
    store,
):
    payload = copy.deepcopy(INCIDENTS)
    payload["incident_store"]["incidents"] = [
        {"id": "disk", "service": "host", "code": "host_storage_degraded", "severity": "warning", "state": "open",
         "title": "Storage degraded", "detail": "3.84 GiB available", "first_seen_at": iso(NOW_MS - 30000),
         "last_seen_at": iso(NOW_MS - 5000)},
        {"id": "recovery", "severity": "warning", "state": "resolved", "title": "Previous warning",
         "first_seen_at": iso(NOW_MS - 60000), "last_seen_at": iso(NOW_MS - 50000), "resolved_at": iso(NOW_MS - 40000)},
    ]
    readers = FakeReaders(store)
    readers.incident_payload = payload
    full = await fs.build_fleet_summary(SERVER, "full", readers, NOW_MS, is_admin=True, user_id=7)
    assert full["incidents"]["open"] == 1
    assert full["incidents"]["items"] == [
        {"id": "disk", "service": "host", "code": "host_storage_degraded", "severity": "warning", "state": "open",
         "title": "Storage degraded", "detail": "3.84 GiB available", "first_seen_at_ms": NOW_MS - 30000,
         "last_seen_at_ms": NOW_MS - 5000, "resolved_at_ms": None, "bot": None, "subject": None},
        {"id": "recovery", "service": None, "code": None, "severity": "warning", "state": "resolved",
         "title": "Previous warning", "detail": None, "first_seen_at_ms": NOW_MS - 60000,
         "last_seen_at_ms": NOW_MS - 50000, "resolved_at_ms": NOW_MS - 40000, "bot": None, "subject": None},
    ]
    assert full["incidents"]["items_truncated"] is False
    glance = await fs.build_fleet_summary(SERVER, "glance", readers, NOW_MS, is_admin=True, user_id=7)
    assert glance["incidents"] == {"state": "degraded", "open": 1, "critical": 0}
    assert "items" not in glance["incidents"]


@sync
async def test_incident_details_reject_malformed_rows_and_prioritize_open_then_recent(
    store,
):
    payload = copy.deepcopy(INCIDENTS)
    payload["incident_store"]["incidents"] = [
        {"id": f"resolved-{n}", "severity": "warning", "state": "resolved", "first_seen_at": iso(NOW_MS - 100000 + n),
         "last_seen_at": iso(NOW_MS - 10000 + n), "resolved_at": iso(NOW_MS - 5000 + n)}
        for n in range(25)
    ] + [
        {"id": "active", "severity": "critical", "state": "open", "first_seen_at": iso(NOW_MS - 100000),
         "last_seen_at": iso(NOW_MS - 1000)},
        {"id": "bad-clock", "severity": "warning", "state": "resolved", "first_seen_at": "not-a-time"},
    ]
    projected = fs.project_incidents(payload, NOW_MS)
    assert len(projected["items"]) == 20
    assert projected["items"][0]["id"] == "active"
    assert projected["items"][1]["id"] == "resolved-24"
    assert projected["items_truncated"] is True


@sync
async def test_resolved_incident_history_sorts_by_recency_across_severities(store):
    payload = copy.deepcopy(INCIDENTS)
    payload["incident_store"]["incidents"] = [
        {
            "id": "old-critical-resolved",
            "severity": "critical",
            "state": "resolved",
            "first_seen_at": iso(NOW_MS - 100_000),
            "last_seen_at": iso(NOW_MS - 50_000),
            "resolved_at": iso(NOW_MS - 40_000),
        },
        {
            "id": "recent-warning-resolved",
            "severity": "warning",
            "state": "resolved",
            "first_seen_at": iso(NOW_MS - 10_000),
            "last_seen_at": iso(NOW_MS - 2_000),
            "resolved_at": iso(NOW_MS - 1_000),
        },
        {
            "id": "recent-warning-open",
            "severity": "warning",
            "state": "open",
            "first_seen_at": iso(NOW_MS - 5_000),
            "last_seen_at": iso(NOW_MS - 500),
        },
        {
            "id": "older-critical-open",
            "severity": "critical",
            "state": "open",
            "first_seen_at": iso(NOW_MS - 20_000),
            "last_seen_at": iso(NOW_MS - 10_000),
        },
    ]
    projected = fs.project_incidents(payload, NOW_MS)
    assert [item["id"] for item in projected["items"]] == [
        "older-critical-open",
        "recent-warning-open",
        "recent-warning-resolved",
        "old-critical-resolved",
    ]


@sync
async def test_incident_detail_timestamps_keep_missing_values_and_reject_contradictions(
    store,
):
    payload = copy.deepcopy(INCIDENTS)
    payload["incident_store"]["incidents"] = [
        {"id": "unknown-clock", "severity": "warning", "state": "open"},
        {"id": "reversed", "severity": "warning", "state": "open",
         "first_seen_at": iso(NOW_MS - 1000), "last_seen_at": iso(NOW_MS - 2000)},
        {"id": "resolved-too-early", "severity": "warning", "state": "resolved",
         "first_seen_at": iso(NOW_MS - 10000), "last_seen_at": iso(NOW_MS - 5000),
         "resolved_at": iso(NOW_MS - 6000)},
        {"id": "future", "severity": "warning", "state": "open",
         "first_seen_at": iso(NOW_MS + 10000)},
    ]
    projected = fs.project_incidents(payload, NOW_MS)
    assert [item["id"] for item in projected["items"]] == ["unknown-clock"]
    assert projected["items"][0]["first_seen_at_ms"] is None
    assert projected["items"][0]["last_seen_at_ms"] is None
    assert projected["items_truncated"] is True


@sync
async def test_long_incident_text_is_clipped_without_losing_the_incident(store):
    payload = copy.deepcopy(INCIDENTS)
    payload["incident_store"]["incidents"] = [
        {"id": "large-detail", "severity": "warning", "state": "open",
         "title": "T" * 121, "detail": "D" * 301}
    ]
    projected = fs.project_incidents(payload, NOW_MS)
    assert projected["open"] == 1
    assert len(projected["items"]) == 1
    assert projected["items"][0]["title"] == "T" * 119 + "…"
    assert projected["items"][0]["detail"] == "D" * 299 + "…"
    assert projected["items_truncated"] is True


@sync
async def test_a_paper_bot_alone_does_not_make_the_bots_section_partial(tmp_path):
    empty = PerformanceHistory(tmp_path / "native-performance.sqlite3")
    seed(empty, ("ok_rsi",))  # the paper bot has no recorded history yet

    class LiveRuntime(FakeReaders):
        async def owner(self, bot, path, params):
            if bot == "ok_rsi" and path == "bootstrap":  # the live bot's capability is published
                body = _observed(_capability())
                body["runtime_status"]["bot_name"] = body["monitoring"]["bot_name"] = bot
                return fs.OwnerRead(body)
            return await super().owner(bot, path, params)

    body = await fs.build_fleet_summary(
        SERVER, "full", LiveRuntime(empty, registry=["ok_rsi", "ok_rsi_paper"]), NOW_MS,
        is_admin=True, user_id=7,
    )
    paper = card(body, "ok_rsi_paper")
    assert paper["pnl_day"] is None
    # No history and no current native controller observation: both day change and net are unknown.
    assert [(m["field"], m["reason"]) for m in paper["missing"]] == [
        ("pnl_day", fleet_pnl.NO_SAMPLES), ("net_now", fleet_pnl.NO_SAMPLES)]
    assert all(m.get("bot") != "ok_rsi_paper" for m in body["missing"])
    assert body["sections"]["bots"]["status"] == "ok", body["sections"]["bots"]
    assert body["sections"]["bots"]["reason"] is None


@sync
async def test_paper_numbers_never_enter_the_fleet_pnl_wallet_or_fills(store):
    with_paper = await build(store)
    without = await build(store, registry=["ok_rsi", "rsi_modular_v2"])
    for key in ("pnl", "wallet", "fills"):
        assert with_paper[key] == without[key], key
    assert [f["bot"] for f in with_paper["paper_fills"]] == ["ok_rsi_paper"] * len(
        with_paper["paper_fills"]
    )
    assert with_paper["paper_fills"] and all(
        f["simulated"] is True for f in with_paper["paper_fills"]
    )
    assert without["paper_fills"] is None
    glance_body = await build(store, "glance")
    assert "paper_fills" not in glance_body
    paper = next(b for b in glance_body["bots"] if b["bot"] == "ok_rsi_paper")
    assert paper["paper"] is True and paper["pnl_day"] == "4"


@sync
async def test_paper_summary_clears_exchange_time_even_when_owner_omits_simulation_flags(store, monkeypatch):
    original = fills

    def attested(bot, base):
        payload = original(bot, base)
        for row in payload["rows"]:
            row.update(connector_name="okx", execution_timestamp_ms=fs._instant_ms(row["timestamp"])-2000,
                       execution_timestamp_source="okx.fillTime")
        return payload

    monkeypatch.setitem(globals(), "fills", attested)
    body = await build(store)
    assert any(row["execution_timestamp_source"] == "okx.fillTime" for row in body["fills"])
    assert body["paper_fills"]
    for row in body["paper_fills"]:
        assert row["simulated"] is True
        assert row["execution_timestamp_ms"] is None
        assert row["execution_timestamp_source"] is None


@sync
async def test_staleness_is_flagged_not_hidden(store):
    body = await build(store, now_ms=NOW_MS + 10 * 60_000)
    assert (
        body["wallet"]["stale"] is True
        and body["sections"]["wallet"]["status"] == "stale"
    )
    assert (
        body["pnl"]["day"]["stale"] is True
        and body["sections"]["pnl"]["status"] == "stale"
    )
    assert (
        body["market"]["frame"]["freshness"] == "stale"
        and body["sections"]["market"]["status"] == "stale"
    )
    assert (
        body["wallet"]["equity"] == "1000"
    ), "the last known value stays visible next to its stale flag"


@sync
async def test_market_history_failure_degrades_the_verdict_honestly(store):
    class NoHistory(FakeReaders):
        async def market(self, server, user_id):
            return fs.MarketRead(
                frame=copy.deepcopy(FRAME), history_reason=fs.HISTORY_UNAVAILABLE
            )

    body = await fs.build_fleet_summary(
        SERVER, "full", NoHistory(store), NOW_MS, is_admin=True
    )
    assert (
        body["market"]["history_points"] is None
        and body["market"]["verdict"]["smoothed"] is False
    )
    assert {
        "section": "market",
        "field": "history",
        "reason": fs.HISTORY_UNAVAILABLE,
    } in body["missing"]
    assert body["sections"]["market"]["status"] == "partial"


@sync
async def test_unusable_frame_gives_a_null_market_with_a_reason(store):
    class Warming(FakeReaders):
        async def market(self, server, user_id):
            warming = json.loads(
                (
                    Path(__file__).parent / "fixtures" / "market-picture.v1.json"
                ).read_text()
            )
            return fs.MarketRead(frame=warming, history=[])

    body = await fs.build_fleet_summary(
        SERVER, "full", Warming(store), NOW_MS, is_admin=True
    )
    assert (
        body["market"] is None
        and body["sections"]["market"]["reason"] == fs.NO_COMPONENTS
    )
    assert {
        "section": "market",
        "field": "verdict",
        "reason": fs.NO_COMPONENTS,
    } in body["missing"]


@sync
async def test_glance_is_a_consistent_compact_projection(store):
    full, glance = await build(store), await build(store, "glance")
    assert (
        glance["view"] == "glance"
        and glance["schema_version"] == full["schema_version"]
    )
    assert glance["wallet"] == full["wallet"] and glance["sections"] == full["sections"]
    for name in ("day", "week", "month", "all"):
        assert glance["pnl"][name] == {
            k: full["pnl"][name][k]
            for k in (
                "unit",
                "total",
                "partial",
                "counted",
                "expected",
                "stale",
                "uncovered_ms",
            )
        }
    verdict = full["market"]["verdict"]
    assert (
        glance["market"]["state"] == verdict["state"]
        and glance["market"]["score"] == verdict["score"]
    )
    assert len(glance["fills"]) == 3 and [f["fill_id"] for f in full["fills"][:3]] == [
        f"{f['bot']}-{n}" for f, n in zip(full["fills"][:3], (1, 2, 1))
    ]
    assert glance["incidents"] == {"state": "critical", "open": 2, "critical": 1}
    assert [b["bot"] for b in glance["bots"]] == [b["bot"] for b in full["bots"]]


@sync
async def test_compact_periods_keep_their_own_currency(store):
    full = await build(store, "full")
    # Different windows may admit different majority quotes. The legacy global
    # unit describes the first available window, not every period's money.
    full["pnl"]["unit"] = full["pnl"]["day"]["unit"] = "USDC"
    full["pnl"]["week"]["unit"] = full["pnl"]["month"]["unit"] = "USDT"
    compact = fs.glance(full)
    for period in ("day", "week", "month", "all"):
        assert compact["pnl"][period]["unit"] == full["pnl"][period]["unit"]
        assert compact["pnl"][period]["total"] == full["pnl"][period]["total"]


@sync
async def test_aggregate_running_count_matches_case_insensitive_client_status(store):
    class Readers(FakeReaders):
        async def bots_status(self, server):
            page = bots_status()
            for row in page["data"].values():
                row["status"] = "Running"
            return page

    full = await fs.build_fleet_summary(
        SERVER, "full", Readers(store), NOW_MS, is_admin=True, user_id=7
    )
    assert full["bot_counts"]["live_running"] == 2
    assert fs.glance(full)["bot_counts"] == full["bot_counts"]


@sync
async def test_glance_stays_under_the_watch_budget_even_with_many_bots(store):
    names = [f"bot_v2_{n:02d}" for n in range(38)] + ["ok_rsi", "ok_rsi_paper"]
    seed(store, names[:12])
    # Worst case for size: every owner read fails, so `missing` is as long as it can get.
    body = await build(
        store, "glance", registry=names, owners=False, market=False, wallet=False
    )
    size = len(fs.canonical_json(body))
    assert size < 8192, size
    assert len(body["bots"]) == fs.GLANCE_MAX_BOTS and body["bots_total"] == 40
    assert body["bot_counts"]["live_total"] == 39
    assert body["bot_counts"]["paper_total"] == 1
    assert (
        len(body["missing"]) == fs.GLANCE_MAX_MISSING
        and body["missing_total"] > fs.GLANCE_MAX_MISSING
    )
    # With the Watch-sized fleet and everything healthy the payload is far below the budget.
    healthy = await build(store, "glance")
    assert len(fs.canonical_json(healthy)) < 4096 and healthy["bots_total"] == 3


def test_numeric_summary_admission_and_exact_fee_controller_sums():
    for bad in ("1_000", " 1", "١", "1e1000000", "1e-1000000"):
        assert fs._dec(bad) is None
    assert fs._dec("0.1") == fleet_pnl.Decimal("0.1")
    huge = "1" + "0" * 30
    # Controller net admits only finite JSON numbers (see test_fleet_summary_sync_fixes); exact
    # decimal sums are still exercised through the owner fee ledger below.
    exact = fleet_pnl.Decimal(huge[:-1] + "1")
    assert fleet_pnl.exact_sum([fs._dec(huge), fs._dec("1")]) == exact
    assert fs._dec("9" * 128) is None
    fills = {
        "rows": [
            {
                "bot_name": "bot",
                "fill_id": f"fill-{index}",
                "pair": "ETH-USDC",
                "exact_trade_fee_in_quote": fee,
                "receipt_precision": {"fee_quote": "exact_decimal"},
            }
            for index, fee in enumerate((huge, "1"))
        ]
    }
    assert fs.project_fill_totals(fills, "bot", 500)["fees"] == exact
    fills["rows"][0]["exact_trade_fee_in_quote"] = "9" * 128
    assert fs.project_fill_totals(fills, "bot", 500)["fees"] is None


@sync
async def test_card_inventory_is_the_holdings_projection_zero_when_verified_empty_unknown_when_missing(
    store,
):
    """Bot cards render ``fleet-holdings.v1`` (the owner's quant view); the bootstrap is not an inventory source."""

    class Readers(FakeReaders):
        def __init__(self, store, pairs):
            super().__init__(store)
            self.pairs = pairs

        async def owner(self, bot, path, params):
            if path == "quant-summary" and bot == "ok_rsi":
                return fs.OwnerRead(
                    quant_summary(bot, NOW_MS - 5_000, pairs=self.pairs)
                )
            if path == "bootstrap":
                # A runtime report that would claim a held pair must not change the inventory count.
                return fs.OwnerRead(
                    {
                        "runtime_status": {
                            "bot_name": bot,
                            "updated_at": iso(NOW_MS - 1_000),
                            "controllers": [{"pair": "ETH-USDC", "controller_id": "c"}],
                            "active_executors": [],
                            "lifecycle_executors": [],
                            "positions_held": [
                                {
                                    "pair": "ETH-USDC",
                                    "controller_id": "c",
                                    "amount_base": 5,
                                }
                            ],
                        },
                        "monitoring": {"bot_name": bot, "stale_threshold_seconds": 30},
                    }
                )
            return await super().owner(bot, path, params)

    async def ok_rsi(pairs):
        body = await fs.build_fleet_summary(
            SERVER, "full", Readers(store, pairs), NOW_MS, is_admin=True, user_id=7
        )
        return card(body, "ok_rsi")

    empty = await ok_rsi([{"pair": "ETH-USDC", "units": "0"}])
    assert empty["positions"] == {"held": 0, "registered": 1, "current": True}
    unknown = await ok_rsi([{"pair": "ETH-USDC", "units": None}])
    assert unknown["positions"] is None
    assert {"field": "positions", "reason": fs.PARTIAL_COVERAGE} in unknown["missing"]
    assert "held" not in fs.project_runtime_view(
        {
            "runtime_status": {
                "bot_name": "b",
                "updated_at": iso(NOW_MS),
                "controllers": [],
                "active_executors": [],
            },
            "monitoring": {"bot_name": "b", "stale_threshold_seconds": 30},
        },
        "b",
        NOW_MS,
    )


def _capability(**overrides):
    body = {
        "schema_version": 1,
        "evidence": "fresh",
        "coverage": "partial",
        "buy": "restricted",
        "sell": "can_trade",
        "restrictions": [
            {
                "pair": "ETH-USDC",
                "side": "buy",
                "state": "restricted",
                "reason_code": "entry_decision_unavailable",
                "since": "2026-10-22T10:37:23.815105+00:00",
                "detail": "database is locked",
                "alert": True,
            }
        ],
    }
    body.update(overrides)
    return body


def _observed(capability, updated_ms=NOW_MS - 1_000):
    return {
        "runtime_status": {
            "bot_name": "bot",
            "updated_at": iso(updated_ms),
            "controllers": [{"pair": "ETH-USDC", "controller_id": "c"}],
            "active_executors": [],
            "lifecycle_executors": [],
            "positions_held": [],
            "trading_capability": capability,
        },
        "monitoring": {"bot_name": "bot", "stale_threshold_seconds": 30},
    }


def test_runtime_view_carries_the_owner_trading_capability():
    trading = fs.project_runtime_view(_observed(_capability()), "bot", NOW_MS)["trading"]
    assert (trading["buy"], trading["sell"], trading["coverage"]) == ("restricted", "can_trade", "partial")
    [item] = trading["restrictions"]
    assert (item["pair"], item["side"], item["reason_code"], item["alert"]) == (
        "ETH-USDC", "buy", "entry_decision_unavailable", True)
    assert item["since_ms"] == fs._instant_ms("2026-10-22T10:37:23.815105+00:00")
    assert (item["subject"], item["why"]) == ("ETH-USDC buying", "buy decision could not be stored")


def test_old_or_unfresh_capability_never_reads_as_able_to_trade():
    old = fs.project_runtime_view(_observed(_capability(buy="can_trade"), NOW_MS - 120_000), "bot", NOW_MS)
    assert (old["trading"]["buy"], old["trading"]["sell"]) == ("unverified", "unverified")
    assert old["trading"]["restrictions"][0]["reason_code"] == "entry_decision_unavailable"
    unfresh = fs.project_runtime_view(_observed(_capability(evidence="stale")), "bot", NOW_MS)
    assert unfresh["trading"]["buy"] == "unverified"


def test_malformed_or_absent_capability_is_none_not_healthy():
    assert fs.project_runtime_view(_observed(None), "bot", NOW_MS)["trading"] is None
    for bad in (
        _capability(buy="fine"),
        _capability(restrictions=[{"pair": "eth", "side": "buy", "state": "restricted",
                                   "reason_code": "x", "alert": True}]),
        _capability(restrictions=[{"pair": None, "side": "up", "state": "restricted",
                                   "reason_code": "x", "alert": True}]),
        _capability(restrictions=[{"pair": None, "side": "buy", "state": "restricted",
                                   "reason_code": "Bad Code", "alert": True}]),
        _capability(restrictions="none"),
    ):
        assert fs.project_runtime_view(_observed(bad), "bot", NOW_MS)["trading"] is None


def test_alerting_restrictions_survive_the_bound():
    quiet = {"pair": None, "side": "buy", "state": "restricted", "reason_code": "trade_mode_sell_only",
             "alert": False}
    loud = {"pair": "BTC-USDC", "side": "sell", "state": "blocked", "reason_code": "price_unavailable",
            "alert": True}
    trading = fs.project_runtime_view(
        _observed(_capability(restrictions=[quiet] * 30 + [loud])), "bot", NOW_MS)["trading"]
    assert len(trading["restrictions"]) == fs.TRADING_MAX_RESTRICTIONS
    assert trading["restrictions_total"] == 31
    assert trading["restrictions"][0]["reason_code"] == "price_unavailable"


def test_glance_word_preserves_legacy_attention_semantics():
    quiet = {"alert": False, "state": "restricted"}
    loud = {"alert": True, "state": "restricted"}
    blocked = {"alert": True, "state": "blocked"}
    assert fs.trading_word({"buy": "restricted", "sell": "can_trade", "restrictions": [quiet]}) == "ok"
    assert fs.trading_word({"buy": "restricted", "sell": "can_trade", "restrictions": [loud]}) == "restricted"
    assert fs.trading_word({"buy": "blocked", "sell": "blocked", "restrictions": [quiet, blocked]}) == "blocked"
    assert fs.trading_word({"buy": "unverified", "sell": "unverified", "restrictions": []}) == "unverified"


@sync
async def test_glance_keeps_restricted_buy_and_source_age(store):
    full = await build(store, "full")
    row = full["bots"][0]
    row["trading"] = {
        "buy": "restricted", "sell": "can_trade", "observed_ms": NOW_MS - 1000,
        "held": False, "restrictions": [{"alert": False, "state": "restricted"}],
    }
    compact = fs.glance(full)
    assert compact["bots"][0]["trading"] == "ok"
    assert compact["bots"][0]["trading_detail"] == {
        "buy": "restricted", "sell": "can_trade", "observed_ms": NOW_MS - 1000,
        "held": False, "alert": False,
    }
    path = Path(__file__).parent / "fixtures" / "fleet_summary" / "summary_policy_glance.example.json"
    if os.environ.get("FLEET_SUMMARY_WRITE_EXAMPLES") == "1":
        path.write_text(json.dumps(compact, indent=1, ensure_ascii=False) + "\n")
    assert json.loads(path.read_text()) == compact


def test_glance_keeps_stale_alert_with_unverified_sides():
    trading = {
        "buy": "unverified", "sell": "unverified", "observed_ms": NOW_MS - 45_000,
        "held": True, "restrictions": [{"alert": True, "state": "restricted"}],
    }
    assert fs.glance_trading(trading) == {
        "trading": "restricted",
        "trading_detail": {
            "buy": "unverified", "sell": "unverified", "observed_ms": NOW_MS - 45_000,
            "held": True, "alert": True,
        },
    }


@sync
@pytest.mark.parametrize(("long_ids", "current_days"), [(False, True), (True, True), (True, False)])
async def test_extreme_glance_retains_current_amounts_and_trading_detail(store, long_ids, current_days):
    full = await build(store, "full")
    amount = "9" * 38 + "0" * 90
    assert len(amount) == fleet_pnl.MAX_DECIMAL_TEXT_CHARS
    assert fleet_pnl.decimal_text(fs._dec(amount)) == amount
    full["bots"] = [copy.deepcopy(full["bots"][0]) for _ in range(fs.GLANCE_MAX_BOTS)]
    for index, bot in enumerate(full["bots"]):
        bot["bot"] = f"bot-{index:02d}" + ("x" * 55 if long_ids else "")
        bot["display_name"] = bot["bot"]
        bot["pnl_day"] = {"change": amount} if current_days else None
        bot["trading"] = {"buy": "unverified", "sell": "unverified", "coverage": "partial",
                          "held": False, "observed_ms": NOW_MS,
                          "restrictions": [{"alert": True}] * fs.TRADING_MAX_RESTRICTIONS}
    for period in ("day", "week", "month", "all"):
        full["pnl"][period]["total"] = amount
    full["wallet"]["equity"] = amount
    for fill in full["fills"][: fs.RECENT_FILLS["glance"]]:
        fill["volume"] = amount
    compact = fs.glance(full)
    assert len(compact["bots"]) == 16
    expected_day = amount if current_days else None
    assert all(row["pnl_day"] == expected_day for row in compact["bots"])
    assert all(row["trading_detail"]["observed_ms"] == NOW_MS for row in compact["bots"])
    # This admitted edge exceeds the soft 8 KiB target. Keep the current
    # values and verify the projection stays far below the client's read cap.
    assert len(fs.canonical_json(compact)) < 16 * 1024


@sync
async def test_etag_tracks_data_not_the_clock(store):
    first, again = await build(store), await build(store, now_ms=NOW_MS + 1000)
    assert first["generated_at_ms"] != again["generated_at_ms"]
    assert fs.etag_for(first) == fs.etag_for(again)
    changed = copy.deepcopy(first)
    changed["pnl"]["day"]["total"] = "5"
    assert fs.etag_for(changed) != fs.etag_for(first)
    assert fs.etag_for(first).startswith('"') and len(fs.etag_for(first)) == 66


@sync
async def test_example_payloads_are_the_builders_output(store):
    """The documented examples (and the frontend client test's inputs) are real builder output, never hand-edited.

    Regenerate with FLEET_SUMMARY_WRITE_EXAMPLES=1 after an intentional contract change.
    """
    for view in ("full", "glance"):
        body = await build(store, view)
        path = (
            Path(__file__).parent
            / "fixtures"
            / "fleet_summary"
            / f"summary_{view}.example.json"
        )
        if os.environ.get("FLEET_SUMMARY_WRITE_EXAMPLES") == "1":
            path.write_text(json.dumps(body, indent=1, ensure_ascii=False) + "\n")
        assert json.loads(path.read_text()) == body, f"{path.name} is stale"


def test_names_and_generations():
    assert (
        fs.display_name("ok_rsi") == "ok_rsi"
        and fs.display_name("rsi_v5") == "RSI v5"
        and fs.display_name("meridian_v3") == "meridian_v3"
    )
    assert [
        fs.generation(b)
        for b in (
            "ok_rsi",
            "rsi_v5",
            "rsi_modular_v2",
            "meridian_v3",
            "meridian_v4_paper",
            "meridian_v4_d2h_paper",
            "mystery",
            "v40_bot",
        )
    ] == ["V1", "V5", "V2", "V3", "V4", "V4", None, None]
    assert (
        fs.is_paper("meridian_v4_paper")
        and fs.is_paper("meridian_v4_d2h_paper")
        and fs.is_paper("ok_rsi_paper")
        and fs.is_paper("paper-v2")
        and not fs.is_paper("papermill")
    )


@sync
async def test_operator_holds_do_not_make_active_fleet_pnl_partial(store, tmp_path, monkeypatch):
    held = tmp_path / "held-bots.json"
    held.write_text(json.dumps({"bots": ["rsi_modular_v2", "ok_rsi_sui_sell_only"], "observed_at_ms": NOW_MS}))
    monkeypatch.setenv("CONDOR_HELD_BOTS_FILE", str(held))
    monkeypatch.setenv("CONDOR_HELD_BOTS_SERVER", SERVER)
    class HeldReaders(FakeReaders):
        async def bots_status(self, server):
            rows = await super().bots_status(server)
            rows["data"]["rsi_modular_v2"]["status"] = "stopped"
            return rows

    seed(store, ("meridian_v3",))
    readers = HeldReaders(store, registry=["rsi_modular_v2", "meridian_v3"])
    body = await fs.build_fleet_summary(SERVER, "full", readers, NOW_MS, is_admin=True)
    assert card(body, "rsi_modular_v2")["status"] == "held"
    assert card(body, "rsi_modular_v2")["report_stale"] is False
    assert card(body, "ok_rsi_sui_sell_only")["status"] == "held"
    assert all(bot != "ok_rsi_sui_sell_only" for bot, _ in readers.calls)
    assert body["pnl"]["day"]["expected"] == 1
    assert body["sections"]["bots"]["status"] != "stale"
    assert all(bot != "rsi_modular_v2" for bot, _ in readers.performance_calls)
    assert ("meridian_v3", "operations") in readers.calls
    cached = await fs.gather_fleet_inputs(SERVER, "full", readers, NOW_MS, is_admin=True)
    expired = fs.project_fleet_summary(cached, NOW_MS + 91_000)
    assert card(expired, "rsi_modular_v2")["status"] != "held"
    assert all(bot["bot"] != "ok_rsi_sui_sell_only" for bot in expired["bots"])
    assert expired["pnl"]["day"]["expected"] == 2


def test_app_identity_uses_native_ids_and_distinguishes_helm():
    assert fs.generation("rsi_v5") == "V5"
    assert fs.is_paper("rsi_v5")
    assert fs.display_name("helm_v5_paper") == "Helm r5"
    assert fs.display_name("ok_rsi") == "ok_rsi"
    from condor.fleet_identity import IDENTITIES
    from condor.push.events import bot_tag
    assert bot_tag("helm_v5_paper", labels={"helm_v5_paper": IDENTITIES["helm_v5_paper"]["push_label"]}) == "Helm r5 PAPER"


def test_retired_v4_is_removed_from_the_reporting_roster(monkeypatch):
    definitions = {
        bot: {"server": SERVER, "url": "http://127.0.0.1:5111/api/v1"}
        for bot in ("meridian_v4_paper", "meridian_v4_d2h_paper", "meridian_v5_paper", "helm_v5_paper")
    }
    monkeypatch.setenv("CONDOR_TRADING_VISUALS_SOURCES", json.dumps(definitions))
    assert routes.LiveReaders().registered_bots(SERVER) == ["meridian_v5_paper", "helm_v5_paper"]


# ── HTTP ──


class Config:
    def __init__(self, *, admin=True):
        self.admin = admin

    def has_server_access(self, user_id, name):
        return name == SERVER and user_id == 7

    def is_admin(self, user_id):
        return user_id == 7 and self.admin


def client_for(monkeypatch, store, *, authenticated=True, admin=True, readers=None):
    monkeypatch.setattr(routes, "get_config_manager", lambda: Config(admin=admin))
    monkeypatch.setattr(routes, "READERS", readers or FakeReaders(store))
    monkeypatch.setattr(routes, "CACHE_TTL_SECONDS", 0)
    monkeypatch.setattr(routes.time, "time", lambda: NOW_S)
    routes._cache.clear()
    app = FastAPI()
    app.include_router(routes.router, prefix="/api/v1")
    if authenticated:
        app.dependency_overrides[get_current_user] = lambda: WebUser(id=7, role="admin")
    return TestClient(app)


def test_route_requires_authentication_and_server_access(monkeypatch, store):
    anonymous = client_for(monkeypatch, store, authenticated=False)
    assert anonymous.get(f"/api/v1/servers/{SERVER}/fleet/summary").status_code in {
        401,
        403,
    }
    client = client_for(monkeypatch, store)
    assert client.get("/api/v1/servers/other/fleet/summary").status_code == 404
    assert FakeReaders(store).calls == []


@pytest.mark.parametrize(
    "query", ["view=huge", "view=full&view=glance", "foo=1", "schema=fleet-summary.v2"]
)
def test_route_rejects_unsupported_queries(monkeypatch, store, query):
    assert (
        client_for(monkeypatch, store)
        .get(f"/api/v1/servers/{SERVER}/fleet/summary?{query}")
        .status_code
        == 400
    )


def test_route_serves_full_and_glance_with_a_validator(monkeypatch, store):
    client = client_for(monkeypatch, store)
    response = client.get(f"/api/v1/servers/{SERVER}/fleet/summary")
    assert response.status_code == 200
    assert response.headers["X-Fleet-Summary-Schema"] == "fleet-summary.v1"
    assert response.headers[
        "Cache-Control"
    ] == "private, no-cache" and response.headers["ETag"].startswith('"')
    body = response.json()
    assert (
        body["view"] == "full"
        and body["pnl"]["day"]["total"] == "4.5"
        and body["incidents"]["open"] == 2
    )

    again = client.get(
        f"/api/v1/servers/{SERVER}/fleet/summary",
        headers={"If-None-Match": response.headers["ETag"]},
    )
    assert (
        again.status_code == 304
        and again.content == b""
        and again.headers["ETag"] == response.headers["ETag"]
    )
    stale = client.get(
        f"/api/v1/servers/{SERVER}/fleet/summary", headers={"If-None-Match": '"nope"'}
    )
    assert stale.status_code == 200

    glance = client.get(
        f"/api/v1/servers/{SERVER}/fleet/summary?view=glance&schema=fleet-summary.v1"
    )
    assert (
        glance.status_code == 200
        and glance.json()["view"] == "glance"
        and len(glance.content) < 8192
    )
    assert glance.headers["ETag"] != response.headers["ETag"]


def test_route_micro_cache_serves_a_burst_from_one_computation(monkeypatch, store):
    client = client_for(monkeypatch, store)
    monkeypatch.setattr(routes, "CACHE_TTL_SECONDS", 60)
    readers = routes.READERS
    first = client.get(f"/api/v1/servers/{SERVER}/fleet/summary?view=glance")
    calls = len(readers.calls)
    second = client.get(f"/api/v1/servers/{SERVER}/fleet/summary?view=glance")
    assert first.content == second.content and len(readers.calls) == calls and calls > 0


def test_warm_full_cache_serves_the_v1_glance_projection(monkeypatch, store):
    readers = FakeReaders(store)
    client = client_for(monkeypatch, store, readers=readers)
    monkeypatch.setattr(routes, "CACHE_TTL_SECONDS", 60)
    routes._cache.clear()

    full = client.get(f"/api/v1/servers/{SERVER}/fleet/summary?view=full")
    calls = (list(readers.calls), list(readers.performance_calls))
    glance = client.get(f"/api/v1/servers/{SERVER}/fleet/summary?view=glance")

    assert full.status_code == glance.status_code == 200
    assert glance.json() == fs.glance(full.json())
    assert len(glance.json()["fills"]) == fs.RECENT_FILLS["glance"]
    assert (readers.calls, readers.performance_calls) == calls


@sync
async def test_live_activity_glance_for_uses_the_selected_read_set(monkeypatch, store):
    readers = FakeReaders(store)
    client_for(monkeypatch, store, readers=readers)
    expected = await build(store, "glance")
    routes._cache.clear()
    readers.calls.clear()
    readers.performance_calls.clear()

    body = await routes.glance_for(SERVER, 7)

    assert body == expected
    assert ("ok_rsi_paper", "quant-cycles") not in readers.calls
    assert ("ok_rsi_paper", "fills") not in readers.calls
    assert ("ok_rsi", "quant-cycles") in readers.calls
    assert ("ok_rsi", "fills") in readers.calls
    assert ("ok_rsi_paper", "1D") in readers.performance_calls


@sync
async def test_summary_deadline_includes_waiting_for_the_same_view_cache_lock(
    monkeypatch, store, caplog
):
    readers = FakeReaders(store)
    client_for(monkeypatch, store, readers=readers)
    monkeypatch.setattr(routes, "TOTAL_TIMEOUT", 0.01)
    key = (SERVER, True)
    lock = asyncio.Lock()
    monkeypatch.setattr(routes, "_locks", {(*key, "glance"): lock})
    await lock.acquire()
    asyncio.get_running_loop().call_later(0.1, lock.release)

    with pytest.raises(TimeoutError):
        await routes.cached_summary(
            SERVER, admin=True, user_id=7, view="glance"
        )

    assert readers.calls == []
    assert key not in routes._cache
    timeout_record = next(
        record
        for record in caplog.records
        if record.getMessage().startswith("event=fleet_summary_timeout")
    )
    assert '"cache.lock_wait"' in timeout_record.getMessage()


@sync
async def test_summary_timeout_reports_active_source_phase_without_identifiers(
    monkeypatch, store, caplog
):
    readers = FakeReaders(store)

    async def stalled_status(server):
        await asyncio.Event().wait()

    readers.bots_status = stalled_status
    client_for(monkeypatch, store, readers=readers)
    monkeypatch.setattr(routes, "READERS", readers)
    monkeypatch.setattr(routes, "TOTAL_TIMEOUT", 0.01)
    routes._cache.clear()

    with pytest.raises(TimeoutError):
        await routes.cached_summary(SERVER, admin=True, user_id=7, view="glance")

    timeout_record = next(
        record
        for record in caplog.records
        if record.getMessage().startswith("event=fleet_summary_timeout")
    )
    message = timeout_record.getMessage()
    assert '"status_read"' in message
    assert '"summary.build"' in message
    assert "ok_rsi" not in message and "user_id" not in message


@sync
async def test_stalled_status_read_is_bounded_and_waiting_summary_recovers(
    monkeypatch, store
):
    from condor import server_data_service

    started = asyncio.Event()
    release_fetch = asyncio.Event()

    class StatusService:
        def __init__(self):
            self.fetch_task = None
            self.fetch_count = 0

        async def fetch(self):
            self.fetch_count += 1
            started.set()
            await release_fetch.wait()
            return bots_status()

        async def get_or_fetch(self, server, data_type):
            if self.fetch_task is None:
                self.fetch_task = asyncio.create_task(self.fetch())
            return await asyncio.shield(self.fetch_task)

    service = StatusService()
    monkeypatch.setattr(server_data_service, "get_server_data_service", lambda: service)
    monkeypatch.setattr(routes, "OWNER_TIMEOUT", 0.02)
    monkeypatch.setattr(routes, "TOTAL_TIMEOUT", 0.3)
    readers = FakeReaders(store)

    async def bounded_status(server):
        return await routes.LiveReaders.bots_status(readers, server)

    readers.bots_status = bounded_status
    client_for(monkeypatch, store, readers=readers)
    monkeypatch.setattr(routes, "CACHE_TTL_SECONDS", 5)

    first = asyncio.create_task(
        routes.cached_summary(SERVER, admin=True, user_id=7, view="glance")
    )
    await asyncio.wait_for(started.wait(), 0.1)
    second = asyncio.create_task(
        routes.cached_summary(SERVER, admin=True, user_id=7, view="glance")
    )
    await asyncio.sleep(0)
    assert not second.done(), "the second request must wait behind the active build"

    try:
        first_body, second_body = await asyncio.gather(first, second)
    finally:
        release_fetch.set()
        if service.fetch_task is not None:
            await service.fetch_task
        routes._locks.clear()
    assert first_body["bots"][0]["status"] is None
    assert second_body["bots"][0]["status"] is None
    assert service.fetch_count == 1, "the shared SDS fetch remains coalesced"
    assert second_body == first_body, "the waiting request reuses the completed view"
    assert readers.calls, "owner reads must finish while status is unavailable"


@sync
async def test_cancelled_summary_releases_same_view_lock_for_next_request(
    monkeypatch, store
):
    from condor import server_data_service

    started = asyncio.Event()
    status_calls = 0

    class StatusService:
        async def get_or_fetch(self, server, data_type):
            nonlocal status_calls
            status_calls += 1
            if status_calls == 1:
                started.set()
                await asyncio.Event().wait()
            return bots_status()

    monkeypatch.setattr(
        server_data_service, "get_server_data_service", lambda: StatusService()
    )
    monkeypatch.setattr(routes, "OWNER_TIMEOUT", 0.2)
    monkeypatch.setattr(routes, "TOTAL_TIMEOUT", 0.5)
    readers = FakeReaders(store)

    async def bounded_status(server):
        return await routes.LiveReaders.bots_status(readers, server)

    readers.bots_status = bounded_status
    client_for(monkeypatch, store, readers=readers)
    first = asyncio.create_task(
        routes.cached_summary(SERVER, admin=True, user_id=7, view="glance")
    )
    await asyncio.wait_for(started.wait(), 0.1)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first

    next_body = await asyncio.wait_for(
        routes.cached_summary(SERVER, admin=True, user_id=7, view="glance"), 0.2
    )
    assert next_body["bots"][0]["status"] == "running"
    assert status_calls == 2
    routes._locks.clear()


@pytest.mark.parametrize("phase_name", ["market.latest", "owner.quant-summary"])
@sync
async def test_summary_timeout_trace_identifies_remote_read_group(
    monkeypatch, store, caplog, phase_name
):
    readers = FakeReaders(store)
    stalled = asyncio.Event()

    if phase_name == "market.latest":

        async def stalled_market(server, user_id):
            async with fs.phase_span("market.latest"):
                await stalled.wait()

        readers.market = stalled_market
    else:

        async def stalled_owner(bot, path, params):
            if path == "quant-summary":
                await stalled.wait()
            return fs.OwnerRead(None, fs.SOURCE_UNAVAILABLE)

        readers.owner = stalled_owner

    client_for(monkeypatch, store, readers=readers)
    monkeypatch.setattr(routes, "READERS", readers)
    monkeypatch.setattr(routes, "TOTAL_TIMEOUT", 0.01)

    with pytest.raises(TimeoutError):
        await routes.cached_summary(SERVER, admin=True, user_id=7, view="glance")

    timeout_record = next(
        record
        for record in caplog.records
        if record.getMessage().startswith("event=fleet_summary_timeout")
    )
    assert f'"{phase_name}"' in timeout_record.getMessage()


@sync
async def test_inner_source_timeout_is_not_mislabeled_as_total_deadline(
    monkeypatch, store, caplog
):
    client_for(monkeypatch, store)
    monkeypatch.setattr(routes, "TOTAL_TIMEOUT", 5)

    async def source_timeout(*args, **kwargs):
        raise TimeoutError("private upstream details")

    monkeypatch.setattr(fs, "gather_fleet_inputs", source_timeout)
    with pytest.raises(TimeoutError):
        await routes.cached_summary(SERVER, admin=True, user_id=7, view="glance")

    timeout_record = next(
        record
        for record in caplog.records
        if record.getMessage().startswith("event=fleet_summary_timeout")
    )
    assert "kind=source_timeout" in timeout_record.getMessage()
    assert "private upstream details" not in timeout_record.getMessage()


@pytest.mark.parametrize(
    ("admin", "owners", "market"),
    [(True, True, True), (False, False, False)],
)
def test_route_glance_matches_full_projection_without_paper_detail_reads(
    monkeypatch, store, admin, owners, market
):
    readers = FakeReaders(store, owners=owners, market=market)
    client = client_for(monkeypatch, store, admin=admin, readers=readers)
    expected_full = asyncio.run(
        fs.build_fleet_summary(
            SERVER, "full", readers, NOW_MS, is_admin=admin, user_id=7
        )
    )
    expected_glance = fs.glance(expected_full)
    if expected_glance["fills"] is not None:
        assert len(expected_glance["fills"]) <= fs.RECENT_FILLS["glance"]

    projected = []
    project_quant_cycles = fs.project_quant_cycles
    project_fill_totals = fs.project_fill_totals
    project_fills = fs.project_fills

    def track_projection(name, project):
        def tracked(payload, bot, *args):
            projected.append((name, bot))
            return project(payload, bot, *args)

        return tracked

    monkeypatch.setattr(
        fs,
        "project_quant_cycles",
        track_projection("quant-cycles", project_quant_cycles),
    )
    monkeypatch.setattr(
        fs, "project_fill_totals", track_projection("fill-totals", project_fill_totals)
    )
    monkeypatch.setattr(fs, "project_fills", track_projection("fills", project_fills))

    routes._cache.clear()
    readers.calls.clear()
    readers.performance_calls.clear()
    full_response = client.get(f"/api/v1/servers/{SERVER}/fleet/summary?view=full")
    assert full_response.status_code == 200
    assert full_response.json() == expected_full
    assert ("ok_rsi_paper", "quant-cycles") in readers.calls
    assert ("ok_rsi_paper", "fills") in readers.calls
    assert ("quant-cycles", "ok_rsi_paper") in projected
    assert ("fill-totals", "ok_rsi_paper") in projected
    assert ("fills", "ok_rsi_paper") in projected

    routes._cache.clear()
    readers.calls.clear()
    readers.performance_calls.clear()
    projected.clear()
    response = client.get(f"/api/v1/servers/{SERVER}/fleet/summary?view=glance")

    assert response.status_code == 200
    assert response.json() == expected_glance
    assert ("ok_rsi", "quant-cycles") in readers.calls
    assert ("ok_rsi", "fills") in readers.calls
    assert ("ok_rsi_paper", "quant-summary") in readers.calls
    assert ("ok_rsi_paper", "bootstrap") in readers.calls
    assert ("ok_rsi_paper", "quant-cycles") not in readers.calls
    assert ("ok_rsi_paper", "fills") not in readers.calls
    assert all(bot != "ok_rsi_paper" for _, bot in projected)
    assert ("ok_rsi_paper", "1D") in readers.performance_calls
    assert ("ok_rsi", "1D") in readers.performance_calls
    assert ("ok_rsi", "ALL") in readers.performance_calls
    assert ("ok_rsi", "operations") in readers.calls if admin else (
        "ok_rsi", "operations"
    ) not in readers.calls


@sync
async def test_a_recording_gap_makes_pnl_incomplete_even_with_full_coverage(tmp_path):
    # Contract (fleet-summary-v1.md `gaps`): a window with an unrecorded stretch is incomplete. Every bot
    # covers every window here, so only the 5 h day gap can make the section partial.
    store = PerformanceHistory(tmp_path / "gapped.sqlite3")
    rows = []
    for bot in BOTS:
        for minutes in range(41 * 1440, 0, -1):
            if bot == "rsi_modular_v2" and 300 <= minutes <= 600:
                continue
            total = 1 + minutes / 1e5
            rows.append((SERVER, bot, NOW_S - minutes * 60, f"boot-{bot}", f"seg-{bot}", "USDC",
                         str(total / 2), str(total / 2), str(total)))
    with store._connect() as conn:
        conn.executemany("INSERT INTO points VALUES (?,?,?,?,?,?,?,?,?)", rows)
    body = await build(store)
    day = body["pnl"]["day"]
    assert day["counted"] == day["expected"] == 2 and day["partial"] is False, "both live bots cover the day (paper is not in fleet PnL)"
    assert [gap["bot"] for gap in day["gaps"]] == ["rsi_modular_v2"]
    assert all(
        body["pnl"][name]["counted"] == 2 and not body["pnl"][name]["partial"] for name in ("week", "month")
    ), "every window is fully covered; only the unrecorded stretch is incomplete"
    assert body["sections"]["pnl"]["status"] == "partial"
    assert day["uncovered_ms"] == day["gaps"][0]["uncovered_ms"] > 0
    glance = await build(store, "glance")
    assert glance["sections"]["pnl"]["status"] == "partial"
    # The glance carries no `gaps` list: each window's own unrecorded total is what the Watch can show.
    assert glance["pnl"]["day"]["uncovered_ms"] == day["uncovered_ms"]


@sync
async def test_an_older_gap_leaves_the_current_day_complete(tmp_path):
    # A gap two days ago is incomplete for the week, month and all windows only; the day is fully observed.
    store = PerformanceHistory(tmp_path / "old-gap.sqlite3")
    rows = []
    for bot in BOTS:
        for minutes in range(41 * 1440, 0, -1):
            if bot == "rsi_modular_v2" and 2 * 1440 <= minutes <= 2 * 1440 + 300:
                continue
            total = 1 + minutes / 1e5
            rows.append((SERVER, bot, NOW_S - minutes * 60, f"boot-{bot}", f"seg-{bot}", "USDC",
                         str(total / 2), str(total / 2), str(total)))
    with store._connect() as conn:
        conn.executemany("INSERT INTO points VALUES (?,?,?,?,?,?,?,?,?)", rows)
    for view in ("full", "glance"):
        pnl = (await build(store, view))["pnl"]
        assert pnl["day"]["uncovered_ms"] == 0 and not pnl["day"]["partial"], view
        assert all(pnl[name]["uncovered_ms"] > 0 for name in ("week", "month", "all")), view


@sync
async def test_registered_roster_allows_status_and_owner_reads_to_overlap(store):
    expected = await build(store, "glance")
    readers = FakeReaders(store)
    owner_started = asyncio.Event()
    original_owner = readers.owner
    original_status = readers.bots_status

    async def status_waits_for_independent_owner(server):
        await asyncio.wait_for(owner_started.wait(), timeout=0.05)
        return await original_status(server)

    async def observed_owner(bot, path, params):
        owner_started.set()
        return await original_owner(bot, path, params)

    readers.bots_status = status_waits_for_independent_owner
    readers.owner = observed_owner
    result = await fs.build_fleet_summary(
        SERVER, 'glance', readers, NOW_MS, is_admin=True, user_id=7
    )
    assert owner_started.is_set()
    assert result == expected
    assert len(result['bots']) == len(BOTS)


@sync
async def test_history_waits_for_status_settlement_before_first_point_and_gap(tmp_path):
    store = PerformanceHistory(tmp_path / "status-history-order.sqlite3")
    status_started = asyncio.Event()
    release_status = asyncio.Event()
    history_started = threading.Event()

    class SettlingReaders(FakeReaders):
        async def bots_status(self, server):
            status_started.set()
            await release_status.wait()
            with store._connect() as conn:
                conn.executemany(
                    "INSERT INTO points VALUES (?,?,?,?,?,?,?,?,?)",
                    [
                        (SERVER, "ok_rsi", NOW_S - 600, "boot", "before-gap", "USDC", "1", "0", "1"),
                        (SERVER, "ok_rsi", NOW_S - 30, "boot", "after-gap", "USDC", "2", "0", "2"),
                    ],
                )
            return bots_status()

        def performance(self, server, bot, range_, now_s):
            history_started.set()
            return super().performance(server, bot, range_, now_s)

    readers = SettlingReaders(store, registry=["ok_rsi"])
    task = asyncio.create_task(
        fs.build_fleet_summary(SERVER, "full", readers, NOW_MS, is_admin=True, user_id=7)
    )
    try:
        await asyncio.wait_for(status_started.wait(), 2)
        assert not await asyncio.to_thread(history_started.wait, 0.2), (
            "history cannot read before native status and its durable history settle"
        )
    finally:
        release_status.set()
    body = await asyncio.wait_for(task, 2)
    assert history_started.is_set()
    assert body["pnl"]["day"]["counted"] == 1
    assert body["pnl"]["day"]["gaps"], "the persisted segment gap must reach the same response"


@sync
async def test_native_status_history_reaches_summary_while_wallet_observation_is_held(
    tmp_path, monkeypatch
):
    from unittest.mock import AsyncMock

    from condor import performance_history, wallet_observation
    from condor.server_data_service import ServerDataService, ServerDataType
    from test_performance_history import packet

    store = PerformanceHistory(tmp_path / "native-to-summary.sqlite3")
    now = int(time.time())
    old = packet(now - 600)
    old["bot_name"] = "ok_rsi"
    store.record(SERVER, [old], now=now - 600)
    store.record(SERVER, [], now=now - 590)
    current = packet(now - 1)
    current["bot_name"] = "ok_rsi"
    monkeypatch.setattr(performance_history, "history", store)

    wallet_started = asyncio.Event()
    release_wallet = asyncio.Event()

    async def held_wallet(_server):
        wallet_started.set()
        await release_wallet.wait()
        return {}

    monkeypatch.setattr(wallet_observation, "observe_runtime", held_wallet)
    service = ServerDataService()
    monkeypatch.setattr(service, "_get_client", AsyncMock(return_value=object()))
    native_fetch = AsyncMock(return_value=[current])
    service.register_fetch(ServerDataType.BOTS_STATUS, native_fetch)

    class NativeReaders(FakeReaders):
        async def bots_status(self, server):
            return await service.get_or_fetch(server, ServerDataType.BOTS_STATUS)

    readers = NativeReaders(store, registry=["ok_rsi"])
    try:
        summary = asyncio.create_task(
            fs.build_fleet_summary(
                SERVER, "full", readers, now * 1000, is_admin=True, user_id=7
            )
        )
        await asyncio.wait_for(wallet_started.wait(), 3)
        body = await asyncio.wait_for(summary, 3)
        native_fetch.assert_awaited_once()
        assert service.get(SERVER, ServerDataType.BOTS_STATUS) == [current]
        assert not release_wallet.is_set(), "the reporting writer is still blocked"
        points = store.read(SERVER, "ok_rsi", "1D", now)["points"]
        assert len(points) == 2 and points[0]["segment"] != points[1]["segment"]
        assert body["pnl"]["day"]["counted"] == 1
        assert body["pnl"]["day"]["gaps"], (
            "the same response must see the native first point and committed gap"
        )
    finally:
        release_wallet.set()
        service.stop()
        await asyncio.wait_for(service.wait_closed(), 3)


@sync
async def test_cold_glance_does_not_wait_behind_full_summary_build(monkeypatch, store):
    client_for(monkeypatch, store)
    monkeypatch.setattr(routes, 'TOTAL_TIMEOUT', 0.1)
    full_started = asyncio.Event()
    release_full = asyncio.Event()
    calls = []
    original_build = fs.gather_fleet_inputs  # the route's read step

    async def controlled_build(server, view, *args, **kwargs):
        calls.append(view)
        if view == 'full':
            full_started.set()
            await release_full.wait()
        return await original_build(server, view, *args, **kwargs)

    monkeypatch.setattr(fs, 'gather_fleet_inputs', controlled_build)
    full = asyncio.create_task(routes.cached_summary(SERVER, admin=True, user_id=7, view='full'))
    try:
        await full_started.wait()
        glance = await routes.cached_summary(SERVER, admin=True, user_id=7, view='glance')
        assert glance['view'] == 'glance'
        assert not full.done()
        assert calls == ['full', 'glance']
    finally:
        release_full.set()
        await asyncio.gather(full, return_exceptions=True)


@sync
async def test_concurrent_same_view_misses_coalesce_after_partition(monkeypatch, store):
    client_for(monkeypatch, store)
    monkeypatch.setattr(routes, 'CACHE_TTL_SECONDS', 60)
    entered, release = asyncio.Event(), asyncio.Event()
    builds = []
    original_build = fs.gather_fleet_inputs  # the route's read step

    async def controlled_build(server, view, *args, **kwargs):
        builds.append(view)
        entered.set()
        await release.wait()
        return await original_build(server, view, *args, **kwargs)

    monkeypatch.setattr(fs, 'gather_fleet_inputs', controlled_build)
    first = asyncio.create_task(routes.cached_summary(SERVER, admin=True, user_id=7, view='glance'))
    await entered.wait()
    second = asyncio.create_task(routes.cached_summary(SERVER, admin=True, user_id=7, view='glance'))
    release.set()
    a, b = await asyncio.gather(first, second)
    assert a == b
    assert builds == ['glance']


@pytest.mark.parametrize("names", [None, ["meridian_v3"],
    ["ok_rsi", "rsi_modular_v2", "ok_rsi_sui_sell_only", "meridian_v3"]])
@sync
async def test_r1_invalid_hold_evidence_is_visible_and_never_hides_v3(store, tmp_path, monkeypatch, names):
    path = tmp_path / "holds.json"
    if names is not None:
        path.write_text(json.dumps({"bots": names, "observed_at_ms": NOW_MS}))
    monkeypatch.setenv("CONDOR_HELD_BOTS_FILE", str(path))
    monkeypatch.setenv("CONDOR_HELD_BOTS_SERVER", SERVER)
    readers = FakeReaders(store, registry=["rsi_modular_v2", "meridian_v3"])
    body = await fs.build_fleet_summary(SERVER, "full", readers, NOW_MS, is_admin=True)
    assert card(body, "meridian_v3")["status"] != "held"
    assert body["pnl"]["day"]["expected"] == 2
    assert body["sections"]["bots"]["reason"] == "HOLD_EVIDENCE_UNAVAILABLE"
    assert any(item["reason"] == "HOLD_EVIDENCE_UNAVAILABLE" for item in fs.glance(body)["missing"])


@sync
async def test_r2_running_owner_remains_active_despite_operator_hold(store, tmp_path, monkeypatch):
    held = tmp_path / "holds.json"
    held.write_text(json.dumps({"bots": ["rsi_modular_v2"], "observed_at_ms": NOW_MS}))
    monkeypatch.setenv("CONDOR_HELD_BOTS_FILE", str(held))
    monkeypatch.setenv("CONDOR_HELD_BOTS_SERVER", SERVER)
    readers = FakeReaders(store, registry=["rsi_modular_v2", "meridian_v3"])
    body = await fs.build_fleet_summary(SERVER, "full", readers, NOW_MS, is_admin=True)
    assert card(body, "rsi_modular_v2")["status"] == "running"
    assert body["pnl"]["day"]["expected"] == 2
    assert any(bot == "rsi_modular_v2" for bot, _ in readers.performance_calls)
    assert body["sections"]["bots"]["reason"] == "HOLD_EVIDENCE_CONTRADICTED"


def test_r2_fleet_incidents_honor_watch_cycle_age_separately_from_publication():
    from datetime import datetime, timezone

    def iso(ms):
        return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat()

    store = {"state": "available", "generated_at": iso(NOW_MS), "incidents": [],
             "monitor": {"state": "degraded", "last_cycle_at": iso(NOW_MS - 120_000),
                         "max_cycle_age_seconds": 390}}
    payload = {"incident_store": store}
    assert fs.project_incidents(payload, NOW_MS)["state"] == "degraded"
    assert fs.project_incidents(payload, NOW_MS + 91_000)["state"] == "unknown"
