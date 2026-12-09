"""Fleet Live Activity: token registry, content state (contract v1) and the ActivityKit sender.

The content is a projection of the fleet-summary glance; the shared fixture
``tests/fixtures/live_activity_content_v1.json`` is this builder's exact output for the
builder-generated glance example, and the iOS tests decode the same file.
"""

import asyncio
import copy
import json
import sqlite3
from pathlib import Path

import pytest

from condor.push import live_activity as la
from condor.push import market_index as mi
from condor.push.config import PushConfigError, parse_push_config
from condor.push.store import MAX_LIVE_ACTIVITIES_PER_DEVICE, Registry, RegistryError
from tests.push_support import BUNDLE, TOKEN_A, TOKEN_W, WATCH_BUNDLE
from tests.test_push_config import BASE
from tests.test_push_worker import Rig

FIXTURES = Path(__file__).parent / "fixtures"
GLANCE = json.loads(
    (FIXTURES / "fleet_summary" / "summary_glance.example.json").read_text()
)
SHARED_CONTENT = FIXTURES / "live_activity_content_v1.json"
PARTIAL_CONTENT = FIXTURES / "live_activity_content_v1_partial.json"
ACTIVITY = "8a1d3c55-7c2e-4f0b-9a57-2f3e0c7b1d42"
UPDATE_TOKEN = "d4" * 40
UPDATE_TOKEN_2 = "e5" * 40
START_TOKEN = "f6" * 40
LIVE_TOPIC = BUNDLE + ".push-type.liveactivity"
ENABLED = {"live_activity": {"enabled": True}}
SERVER = "rsibot-stack-v2"


def run(coro):
    return asyncio.run(coro)


@pytest.fixture(autouse=True)
def _no_published_market_index():
    """The publisher's last good index per server is process state; tests start clean."""
    from condor.web import live_activity_market

    live_activity_market._published.clear()
    yield
    live_activity_market._published.clear()


# --------------------------------------------------------------------------- config


def test_live_activity_is_off_by_default_with_the_contract_defaults():
    config = parse_push_config(BASE).live_activity
    assert (
        config.enabled,
        config.interval_seconds,
        config.stale_after_seconds,
        config.restart_after_seconds,
    ) == (False, 60, 600, 27900)
    on = parse_push_config(
        {
            **BASE,
            "live_activity": {
                "enabled": True,
                "interval_seconds": 30,
                "stale_after_seconds": 900,
                "restart_after_seconds": 25200,
            },
        }
    ).live_activity
    assert (on.enabled, on.interval_seconds, on.stale_after_seconds) == (True, 30, 900)
    assert on.restart_after_seconds == 25200


@pytest.mark.parametrize(
    "section",
    [
        {"enabled": "yes"},
        {"enabled": True, "interval_seconds": 10},
        {"enabled": True, "interval_seconds": 600},
        {"enabled": True, "stale_after_seconds": 30},
        {"enabled": True, "restart_after_seconds": 30000},
        {"enabled": True, "every": 60},
        "on",
    ],
)
def test_invalid_live_activity_sections_are_rejected(section):
    with pytest.raises(PushConfigError):
        parse_push_config({**BASE, "live_activity": section})


# --------------------------------------------------------------------------- content


def test_content_state_of_the_builder_glance_is_the_shared_fixture():
    state = la.content_state(GLANCE)
    assert state == json.loads(SHARED_CONTENT.read_text())
    assert state == {
        "v": 1,
        "generated_at_ms": 1800000030000,
        "stale_after_ms": 600000,
        "day_stale": False,
        "day_partial": True,
        "equity": "1000.00",
        "equity_unit": "USDT",
        "equity_valuation_complete": True,
        "equity_source": "native_account_portfolio",
        "market_label": "Mixed",
        "market_state": "mixed",
        "market_valid_until_ms": 1800000090000,
        "bot_quality": {
            "ok_rsi": {
                "report_stale": False,
                "pnl_day_stale": False,
                "pnl_day_partial": True,
            },
            "rsi_modular_v2": {
                "report_stale": True,
                "pnl_day_stale": False,
                "pnl_day_partial": True,
            },
            "ok_rsi_paper": {
                "report_stale": False,
                "pnl_day_stale": False,
                "pnl_day_partial": True,
            },
        },
        "bots_running": 2,  # the paper bot is not a live bot, as on the app's Home tile
        "bots_total": 2,
        "incidents_state": "critical",
        "incidents_open": 2,
        "last_fill": {
            "bot": "rsi_modular_v2",
            "pair": "ETH-USDC",
            "side": "buy",
            "time_ms": 1799999910000,
        },
        "stale": False,
    }


def test_account_subtotal_and_legacy_activity_keep_distinct_provenance():
    glance = copy.deepcopy(GLANCE)
    glance["wallet"]["equity"] = "900"
    glance["wallet"]["valuation_complete"] = False
    glance["wallet"]["unpriced_assets"] = ["PLN"]
    glance["wallet"]["unpriced_count"] = 1
    glance["sections"]["wallet"]["status"] = "partial"
    state = la.content_state(glance)
    assert state == json.loads(PARTIAL_CONTENT.read_text())
    assert state["account_value"] == "900.00"
    assert "equity" not in state
    assert state["equity_unit"] == "USDT"
    assert state["equity_valuation_complete"] is False
    assert state["equity_source"] == "native_account_portfolio"
    legacy = copy.deepcopy(glance)
    for key in ("source", "account_scope", "valuation_complete"):
        legacy["wallet"].pop(key, None)
    older = la.content_state(legacy)
    assert older["equity"] == "900.00"
    assert "account_value" not in older
    assert "equity_valuation_complete" not in older
    assert "equity_source" not in older
    malformed = copy.deepcopy(glance)
    malformed["wallet"]["account_scope"]["identity"] = ""
    assert "equity_source" not in la.content_state(malformed)
    assert "equity" not in la.content_state(malformed)
    assert "account_value" not in la.content_state(malformed)
    malformed["wallet"]["account_scope"]["identity"] = "   "
    assert "equity_source" not in la.content_state(malformed)
    inconsistent = copy.deepcopy(glance)
    inconsistent["sections"]["wallet"]["status"] = "ok"
    assert "equity_valuation_complete" not in la.content_state(inconsistent)
    assert "equity" not in la.content_state(inconsistent)


def test_usdc_activity_requires_materiality_basis_and_forwards_its_policy():
    glance = copy.deepcopy(GLANCE)
    wallet = glance["wallet"]
    wallet.update(
        equity="250",
        unit="USDC",
        valuation_basis="native_account_usdc_material_v1",
        dust_threshold_usd="1",
        excluded_dust_assets=["PLN"],
        excluded_dust_count=1,
        valuation_complete=True,
        unpriced_assets=[],
        unpriced_count=0,
    )
    glance["sections"]["wallet"]["status"] = "ok"
    state = la.content_state(glance)
    assert state["equity"] == "250.00"
    assert "account_value" not in state
    assert state["equity_unit"] == "USDC"
    assert state["equity_valuation_complete"] is True
    assert state["equity_valuation_basis"] == "native_account_usdc_material_v1"
    assert state["equity_dust_threshold_usd"] == "1"

    for key, value in (
        ("valuation_basis", None),
        ("dust_threshold_usd", "0.99"),
    ):
        malformed = copy.deepcopy(glance)
        malformed["wallet"][key] = value
        assert "equity" not in la.content_state(malformed)
        assert "account_value" not in la.content_state(malformed)


def test_aged_account_subtotal_keeps_value_but_marks_activity_stale():
    glance = copy.deepcopy(GLANCE)
    glance["wallet"]["valuation_complete"] = False
    glance["wallet"]["unpriced_assets"] = ["PLN"]
    glance["wallet"]["unpriced_count"] = 1
    glance["wallet"]["stale"] = True
    glance["sections"]["wallet"]["status"] = "partial"
    state = la.content_state(glance)
    assert state["account_value"] == "1000.00"
    assert "equity" not in state
    assert state["equity_valuation_complete"] is False
    assert state["stale"] is True


def test_valid_full_scale_money_does_not_abort_activity_projection():
    value = "9" * 38
    assert la.money(value) == value + ".00"
    assert (
        la.money("1e127") == "1" + "0" * 127
    )  # Exact integer fits the mobile 128-character wire bound.
    assert la.money("-1e126") == "-1" + "0" * 126
    assert la.money("-1e127") is None
    assert la.money("1e1000000") is None
    glance = copy.deepcopy(GLANCE)
    glance["wallet"]["equity"] = "1e127"
    state = la.content_state(glance)
    assert state["equity"] == "1" + "0" * 127
    assert state["equity_source"] == "native_account_portfolio"


@pytest.mark.parametrize(
    "raw,text",
    [
        ("-68.255", "-68.26"),
        ("19746.465", "19746.47"),
        ("1000", "1000.00"),
        ("-0.001", "0.00"),
        ("0", "0.00"),
        ("1E+3", "1000.00"),
        ("NaN", None),
        ("Infinity", None),
        ("abc", None),
        (None, None),
        (True, None),
        (1.5, None),  # money is a string on the wire; a float is not trusted
    ],
)
def test_money_is_a_two_place_string_and_never_invents_a_value(raw, text):
    assert la.money(raw) == text


def test_unknown_values_are_absent_never_zero():
    glance = copy.deepcopy(GLANCE)
    glance.update(
        {"pnl": None, "wallet": None, "market": None, "incidents": None, "fills": None}
    )
    glance["sections"]["pnl"]["status"] = "missing"
    glance["sections"]["wallet"]["status"] = "missing"
    glance["sections"]["bots"]["status"] = "missing"
    state = la.content_state(glance)
    assert state == {"v": 1, "generated_at_ms": 1800000030000, "stale_after_ms": 600000, "stale": True}


def test_a_day_without_a_total_omits_its_unit_and_partial_flag():
    glance = copy.deepcopy(GLANCE)
    glance["pnl"]["day"]["total"] = None
    state = la.content_state(glance)
    assert not {"day_pnl", "pnl_unit", "day_partial"} & set(state)
    assert state["equity"] == "1000.00"


@pytest.mark.parametrize(
    "section,status,stale",
    [
        ("pnl", "stale", True),
        ("pnl", "missing", True),
        ("wallet", "stale", True),
        ("wallet", "missing", True),
        ("pnl", "partial", False),
        ("market", "stale", False),  # only the PnL and wallet sections decide `stale`
        ("bots", "stale", False),
    ],
)
def test_stale_follows_the_pnl_and_wallet_sections(section, status, stale):
    glance = copy.deepcopy(GLANCE)
    glance["sections"][section]["status"] = status
    assert la.content_state(glance)["stale"] is stale


@pytest.mark.parametrize(
    "status,reason,freshness",
    [
        ("stale", "FRAME_FUTURE", "future"),
        ("stale", "FRAME_STALE", "stale"),
        ("partial", "FRAME_LAGGING", "lagging"),
        ("missing", "NO_COMPONENTS", "fresh"),
    ],
)
def test_stale_market_verdict_is_not_published_as_current(status, reason, freshness):
    glance = copy.deepcopy(GLANCE)
    glance["sections"]["market"].update(status=status, reason=reason)
    glance["market"]["freshness"] = freshness
    state = la.content_state(glance)
    assert state["stale"] is False  # PnL and wallet are independently current.
    assert "market_label" not in state and "market_state" not in state
    wire = json.loads(
        la.encode(
            la.build_update_payload(state, now=1_800_000_040, stale_after_seconds=600)
        )
    )
    assert "market_label" not in wire["aps"]["content-state"]
    assert la.content_state(GLANCE)["market_label"] == "Mixed"


def test_market_verdict_carries_exact_expiry_and_wakes_the_activity_before_global_stale():
    glance = copy.deepcopy(GLANCE)
    # The frame can expire before the section's cutoff + 90 s; use the earlier real bound.
    glance["market"]["expires_at_ms"] = 1_800_000_070_000
    state = la.content_state(glance, stale_after_seconds=600)
    assert state["market_label"] == "Mixed"
    assert state["market_valid_until_ms"] == 1_800_000_070_000
    assert state["stale_after_ms"] == 600_000
    payload = la.build_update_payload(state, now=1_800_000_040, stale_after_seconds=600)
    assert payload["aps"]["stale-date"] == 1_800_000_070
    assert payload["aps"]["content-state"]["stale"] is False

    glance["market"]["expires_at_ms"] = 1_800_000_070_500
    fractional = la.content_state(glance)
    assert fractional["market_valid_until_ms"] == 1_800_000_070_500
    # APNs carries integer seconds. The client suppresses the verdict on the native stale signal.
    assert la.build_update_payload(fractional, now=1_800_000_040, stale_after_seconds=600)["aps"]["stale-date"] == 1_800_000_070

    glance["market"]["expires_at_ms"] = 1_800_000_120_000
    assert la.content_state(glance)["market_valid_until_ms"] == 1_800_000_090_000
    del glance["market"]["expires_at_ms"]
    legacy = la.content_state(glance)
    assert "market_label" not in legacy and "market_valid_until_ms" not in legacy
    assert legacy["stale"] is False


def test_a_glance_without_sections_is_stale():
    glance = copy.deepcopy(GLANCE)
    del glance["sections"]
    state = la.content_state(glance)
    assert state["stale"] is True and "bots_running" not in state


def test_bots_count_running_live_bots_against_the_live_total():
    glance = copy.deepcopy(GLANCE)
    glance.pop("bot_counts", None)  # Backwards-compatible uncapped payload.
    glance["bots"][1]["status"] = "stopped"
    state = la.content_state(glance)
    assert (state["bots_running"], state["bots_total"]) == (1, 2)


def test_capped_glance_uses_whole_fleet_counts_and_legacy_unknown_stays_unknown():
    glance = copy.deepcopy(GLANCE)
    glance["bots_total"] = 25
    glance["bot_counts"] = {
        "live_running": 20,
        "live_total": 20,
        "paper_total": 5,
        "live_stale_reports": 2,
    }
    state = la.content_state(glance)
    assert (state["bots_running"], state["bots_total"]) == (20, 20)
    del glance["bot_counts"]
    legacy = la.content_state(glance)
    assert "bots_running" not in legacy and "bots_total" not in legacy


@pytest.mark.parametrize(
    "change",
    [
        {"live_running": True},
        {"live_running": -1},
        {"live_running": 21},
        {"live_total": 19},
        {"paper_total": None},
        {"live_stale_reports": 21},
    ],
)
def test_invalid_aggregate_counts_never_fall_back_to_a_truncated_slice(change):
    glance = copy.deepcopy(GLANCE)
    glance["bots_total"] = 25
    glance["bot_counts"] = {
        "live_running": 20,
        "live_total": 20,
        "paper_total": 5,
        "live_stale_reports": 2,
        **change,
    }
    state = la.content_state(glance)
    assert "bots_running" not in state and "bots_total" not in state


@pytest.mark.parametrize("change", [{"live_running": 0}, {"live_stale_reports": 0}])
def test_aggregate_counts_cannot_contradict_the_visible_cards(change):
    glance = copy.deepcopy(GLANCE)
    glance["bots_total"] = 25
    glance["bot_counts"] = {
        "live_running": 20,
        "live_total": 20,
        "paper_total": 5,
        "live_stale_reports": 2,
        **change,
    }
    assert all("bots_" not in key for key in la.content_state(glance))


@pytest.mark.parametrize("total", [None, True, -1, "25"])
def test_legacy_glance_without_a_valid_registered_total_cannot_claim_counts(total):
    glance = copy.deepcopy(GLANCE)
    glance.pop("bot_counts", None)
    glance["bots_total"] = total
    assert all("bots_" not in key for key in la.content_state(glance))
    del glance["bots_total"]
    assert all("bots_" not in key for key in la.content_state(glance))


def test_an_incomplete_last_fill_is_omitted_rather_than_half_filled():
    glance = copy.deepcopy(GLANCE)
    glance["fills"][0]["time_ms"] = None
    assert "last_fill" not in la.content_state(glance)


def test_a_glance_without_a_generation_time_is_refused():
    glance = copy.deepcopy(GLANCE)
    glance["generated_at_ms"] = None
    with pytest.raises(ValueError):
        la.content_state(glance)


def test_payloads_stay_far_under_the_activitykit_limit():
    state = la.content_state(GLANCE)
    update = la.encode(
        la.build_update_payload(state, now=1_800_000_040, stale_after_seconds=600)
    )
    start = la.encode(
        la.build_start_payload(
            state, server="rsibot-stack-v2", now=1_800_000_040, stale_after_seconds=600
        )
    )
    assert len(update) < 1280 and len(start) < 1280
    oversized = {**state, "market_label": "x" * 5000}
    with pytest.raises(ValueError):
        la.encode(la.build_update_payload(oversized, now=1, stale_after_seconds=600))


def test_oversized_start_fits_utf8_bot_detail_at_the_wire_boundary():
    glance = copy.deepcopy(GLANCE)
    glance["bots"] = [
        {
            "bot": f"bot-{n}-" + "长" * 90,
            "report_stale": True,
            "pnl_day_stale": True,
        }
        for n in range(16)
    ]
    glance["bots_total"] = len(glance["bots"])
    glance["bot_day_partial"] = [True] * len(glance["bots"])
    state = la.with_market_index(
        la.content_state(glance),
        {**INDEX, "spark": [round(98.5 + n * 0.0731, 2) for n in range(48)]},
    )
    assert "bot_quality_partial" not in state
    assert len(state["bot_quality"]) == len(glance["bots"])
    assert state["bot_quality"][glance["bots"][0]["bot"]] == {
        "report_stale": True,
        "pnl_day_stale": True,
        "pnl_day_partial": True,
    }
    start = la.build_start_payload(
        state, server=SERVER, now=1_800_000_040, stale_after_seconds=600
    )
    raw = la.encode(start)
    assert len(raw) <= 4096
    wire = json.loads(raw)["aps"]["content-state"]
    assert wire["bot_quality_partial"] is True
    retained = list(wire["bot_quality"])
    assert 0 < len(retained) < len(glance["bots"])
    assert retained == sorted(state["bot_quality"])[: len(retained)]
    assert "spark" not in wire["market_index"]


@pytest.mark.parametrize("limit", [4096, 3000])
def test_wide_activity_start_trims_spark_before_bot_detail(monkeypatch, limit):
    glance = copy.deepcopy(GLANCE)
    glance["bots"] = [
        {
            "bot": f"{n:02}" + "b" * (98 if n < 11 else 8),
            "report_stale": False,
            "pnl_day": "1.23",
        }
        for n in range(16)
    ]
    glance["bots_total"] = 16
    glance["bot_day_partial"] = [False] * 16
    glance["bot_counts"] = {
        "live_running": 0,
        "live_total": 16,
        "paper_total": 0,
        "live_stale_reports": 0,
    }
    glance["pnl"]["day"].update(total="9" + "0" * 124, partial=False, uncovered_ms=0)
    glance["wallet"]["equity"] = "8" + "0" * 124
    glance["fills"][0].update(bot="b" * 100, pair="A" * 16 + "-" + "B" * 15)
    now = 1_800_000_040
    mean = [
        (mi.date(now - 60 - (47 - n) * 1800), 1e16 * (1 + n * 0.000731))
        for n in range(48)
    ]
    state = la.with_market_index(
        la.content_state(glance),
        {
            **INDEX,
            "spark": mi.spark(mean),
            "value": mi.text(mean[-1][1]),
            "change_pct": mi.text(mean[-1][1] - 100),
            "pairs": 128,
            "expected": 128,
            "source_age_ms": 60_000,
        },
    )
    assert state["day_partial"] is False and "day_pnl" in state
    payload = la.build_start_payload(
        state, server="s" * 100, now=1_800_000_040, stale_after_seconds=600
    )
    assert len(json.dumps(payload, separators=(",", ":")).encode()) > limit
    monkeypatch.setattr(la, "MAX_PAYLOAD_BYTES", limit)

    request = la.build_request(
        payload,
        token=START_TOKEN,
        bundle_id=BUNDLE,
        environment="sandbox",
        key="test-start",
        now=1_800_000_040,
        stale_after_seconds=600,
    )
    assert len(request.body) <= limit
    wire = json.loads(request.body)["aps"]["content-state"]
    assert "spark" not in wire["market_index"]
    assert wire["market_index"]["value"] == state["market_index"]["value"]
    assert wire["day_partial"] is False and wire["day_stale"] is False
    assert wire["day_pnl"] == state["day_pnl"]
    if limit == 4096:
        assert wire["bot_quality"] == state["bot_quality"]
    else:
        assert 0 < len(wire["bot_quality"]) < len(state["bot_quality"])
        assert wire["bot_quality_partial"] is True
    assert len(payload["aps"]["content-state"]["market_index"]["spark"]) == 48


def test_digest_ignores_the_generation_clock_only():
    state = la.content_state(GLANCE)
    later = {**state, "generated_at_ms": state["generated_at_ms"] + 60_000}
    assert la.content_digest(state) == la.content_digest(later)
    assert la.content_digest(state) != la.content_digest({**state, "day_pnl": "4.51"})


# --------------------------------------------------------------------------- store


def _registry(tmp_path):
    registry = Registry(tmp_path / "registry.sqlite")
    iphone = registry.upsert_device(
        user_id=1,
        token=TOKEN_A,
        platform="iphone",
        bundle_id=BUNDLE,
        environment="sandbox",
        app_version="1",
        now=100.0,
    )
    watch = registry.upsert_device(
        user_id=1,
        token=TOKEN_W,
        platform="watch",
        bundle_id=WATCH_BUNDLE,
        environment="sandbox",
        app_version="1",
        now=100.0,
    )
    return registry, iphone, watch


def _register(registry, device_id, *, token=UPDATE_TOKEN, kind="update", **kw):
    fields = {
        "user_id": 1,
        "device_id": device_id,
        "server": SERVER,
        "kind": kind,
        "token": token,
        "environment": "sandbox",
        "bundle_id": BUNDLE,
        "activity_id": ACTIVITY if kind == "update" else None,
        "now": 200.0,
        **kw,
    }
    return registry.upsert_live_activity(**fields)


def test_registering_the_same_token_again_keeps_its_id_and_age(tmp_path):
    registry, iphone, _ = _registry(tmp_path)
    first = _register(registry, iphone.device_id)
    assert len(first.id) == 32 and first.active and first.activity_id == ACTIVITY
    again = _register(registry, iphone.device_id, now=500.0)
    assert again.id == first.id and again.server == SERVER
    assert again.created_at == 200.0 and again.registered_at == 500.0
    assert again.registration_nonce != first.registration_nonce
    assert [t.id for t in registry.active_live_activities()] == [first.id]


@pytest.mark.parametrize(
    "change,message",
    [
        ({"token": "zz" * 40}, "hexadecimal"),
        ({"token": "ab" * 8}, "hexadecimal"),
        ({"token": "ab" * 101}, "hexadecimal"),
        ({"kind": "end"}, "update or start"),
        ({"activity_id": None}, "activity id"),
        ({"activity_id": "not-a-uuid"}, "activity id"),
        ({"kind": "start", "activity_id": ACTIVITY}, "no activity id"),
        ({"bundle_id": BUNDLE + ".watch"}, "bundle"),
        ({"environment": "production"}, "environment"),
        ({"server": ""}, "server"),
        ({"server": "a/b"}, "server"),
        ({"server": None}, "server"),
    ],
)
def test_invalid_live_activity_registrations_are_refused(tmp_path, change, message):
    registry, iphone, _ = _registry(tmp_path)
    with pytest.raises(RegistryError, match=message):
        _register(registry, iphone.device_id, **change)
    assert registry.active_live_activities() == []


def test_only_the_owners_active_iphone_takes_live_activity_tokens(tmp_path):
    registry, iphone, watch = _registry(tmp_path)
    with pytest.raises(LookupError):
        _register(registry, iphone.device_id, user_id=2)
    with pytest.raises(RegistryError, match="iPhone"):
        _register(registry, watch.device_id, bundle_id=WATCH_BUNDLE)
    registry.deactivate(iphone.device_id, "Unregistered")
    with pytest.raises(RegistryError, match="not active"):
        _register(registry, iphone.device_id)


def test_removing_or_handing_over_the_device_removes_its_tokens(tmp_path):
    registry, iphone, _ = _registry(tmp_path)
    token = _register(registry, iphone.device_id)
    assert not registry.delete_live_activity(2, token.id)  # not the owner
    assert registry.delete_device(1, iphone.device_id)
    assert registry.get_live_activity(token.id) is None
    # Same APNs device token registered by another user: the old owner's activities go.
    iphone = registry.upsert_device(
        user_id=1,
        token=TOKEN_A,
        platform="iphone",
        bundle_id=BUNDLE,
        environment="sandbox",
        app_version="1",
    )
    token = _register(registry, iphone.device_id)
    registry.upsert_device(
        user_id=2,
        token=TOKEN_A,
        platform="iphone",
        bundle_id=BUNDLE,
        environment="sandbox",
        app_version="1",
    )
    assert registry.get_live_activity(token.id) is None


def test_a_deactivated_device_hides_its_tokens_from_the_sender(tmp_path):
    registry, iphone, _ = _registry(tmp_path)
    _register(registry, iphone.device_id)
    registry.deactivate(iphone.device_id, "Unregistered")
    assert registry.active_live_activities() == []


def test_tokens_per_device_are_bounded_and_dead_ones_make_room(tmp_path):
    registry, iphone, _ = _registry(tmp_path)
    tokens = [
        _register(registry, iphone.device_id, token=f"{i:02x}" * 40)
        for i in range(MAX_LIVE_ACTIVITIES_PER_DEVICE)
    ]
    with pytest.raises(RegistryError, match="too many"):
        _register(registry, iphone.device_id, token="ee" * 40)
    assert registry.deactivate_live_activity(tokens[0], "Unregistered")
    assert _register(registry, iphone.device_id, token="ee" * 40).active


def test_a_dead_answer_never_deactivates_a_token_registered_again(tmp_path):
    registry, iphone, _ = _registry(tmp_path)
    old = _register(registry, iphone.device_id)
    _register(registry, iphone.device_id, now=300.0)
    assert not registry.deactivate_live_activity(old, "BadDeviceToken")
    current = registry.get_live_activity(old.id)
    assert not registry.deactivate_live_activity(
        current, "Unregistered", apns_timestamp=250.0
    )
    assert registry.deactivate_live_activity(
        current, "Unregistered", apns_timestamp=301.0
    )
    assert registry.get_live_activity(old.id).deactivated_reason == "Unregistered"


def test_an_existing_registry_gains_the_table_without_losing_devices(tmp_path):
    path = tmp_path / "registry.sqlite"
    registry, iphone, _ = _registry(tmp_path)
    db = sqlite3.connect(path)
    db.execute("DROP TABLE live_activities")
    db.commit()
    db.close()
    reopened = Registry(path)
    assert reopened.get_device(iphone.device_id) is not None
    assert _register(reopened, iphone.device_id).active


def test_owners_are_the_distinct_active_owner_and_server_pairs(tmp_path):
    registry, iphone, _ = _registry(tmp_path)
    _register(registry, iphone.device_id)
    _register(registry, iphone.device_id, token=START_TOKEN, kind="start")
    _register(registry, iphone.device_id, token=UPDATE_TOKEN_2, server="other")
    assert registry.live_activity_owners() == [(1, "other"), (1, SERVER)]
    registry.deactivate(iphone.device_id, "Unregistered")
    assert registry.live_activity_owners() == []


def test_an_activitys_age_survives_token_rotation_and_deletion(tmp_path):
    registry, iphone, _ = _registry(tmp_path)
    first = _register(registry, iphone.device_id, now=200.0)
    assert first.activity_started_at == 200.0
    # iOS rotates the activity's push token: the app deletes the old row, then registers the
    # new token for the same activity. The activity is still the one started at 200.
    assert registry.delete_live_activity(1, first.id)
    rotated = _register(registry, iphone.device_id, token=UPDATE_TOKEN_2, now=5000.0)
    assert rotated.created_at == 5000.0 and rotated.activity_started_at == 200.0
    [active] = registry.active_live_activities()
    assert active.activity_started_at == 200.0
    other = _register(
        registry,
        iphone.device_id,
        token="c7" * 40,
        activity_id="0b0f7a30-2a4e-4c8e-8f43-0d8a6c3e9b11",
        now=6000.0,
    )
    assert other.activity_started_at == 6000.0  # a different activity has its own start
    start = _register(registry, iphone.device_id, token=START_TOKEN, kind="start")
    assert start.activity_started_at is None
    # The activity's start is per device: another device cannot borrow or reset it.
    assert registry.delete_device(1, iphone.device_id)
    iphone = registry.upsert_device(
        user_id=1,
        token=TOKEN_A,
        platform="iphone",
        bundle_id=BUNDLE,
        environment="sandbox",
        app_version="1",
    )
    again = _register(registry, iphone.device_id, now=9000.0)
    assert again.activity_started_at == 9000.0  # the device's history went with it


# --------------------------------------------------------------------------- published content


def test_published_content_withholds_partial_amount_from_an_older_publisher(tmp_path):
    registry, _, _ = _registry(tmp_path)
    old = {
        **la.content_state(GLANCE),
        "day_pnl": "-0.0049",
        "pnl_unit": "USDC",
        "day_partial": True,
    }
    la.publish_content(registry, 1, SERVER, old, built_at=1000)
    state = la.read_published(registry, 1, SERVER, now=1010, max_age_seconds=120)
    assert state["day_partial"] is True
    assert "day_pnl" not in state and "pnl_unit" not in state


def test_published_content_is_scoped_by_owner_and_server_and_ages_out(tmp_path):
    registry, _, _ = _registry(tmp_path)
    state = la.content_state(GLANCE)
    la.publish_content(registry, 1, SERVER, state, built_at=1000.0)
    read = lambda user, server, now: la.read_published(  # noqa: E731
        registry, user, server, now=now, max_age_seconds=120
    )
    assert read(1, SERVER, 1100.0) == state
    assert read(2, SERVER, 1100.0) is None and read(1, "other", 1100.0) is None
    assert read(1, SERVER, 1121.0) is None  # older than twice the interval
    assert read(1, SERVER, 900.0) is None  # built far in the future
    registry.set_meta(la.content_key(1, SERVER), {"built_at": 1000.0, "content": {}})
    assert read(1, SERVER, 1001.0) is None  # not v1 content


class Glances:
    """``glance_for`` as Condor web serves it: per (server, user), adjustable per test."""

    def __init__(self):
        self.calls = []
        self.fail = {}

    async def __call__(self, server, user_id):
        self.calls.append((server, user_id))
        if (server, user_id) in self.fail:
            raise self.fail[(server, user_id)]
        return {**copy.deepcopy(GLANCE), "server": server}


INDEX = {
    "value": "101.23",
    "change_pct": "1.23",
    "stale": False,
    "spark": [100.0, 100.5, 101.23],
    "pairs": 15,
    "expected": 15,
    "as_of_ms": 1800000000000,
}


class Indexes:
    """``build_market_index`` per server, adjustable per test."""

    def __init__(self):
        self.calls = []
        self.fail = {}

    async def __call__(self, server):
        from condor.web.live_activity_market import MarketIndexUnavailable

        self.calls.append(server)
        if server in self.fail:
            raise MarketIndexUnavailable(self.fail[server])
        return dict(INDEX)


def test_publisher_writes_scoped_content_for_every_owner_and_server(tmp_path):
    from condor.web import live_activity_publisher as publisher

    registry, iphone, _ = _registry(tmp_path)
    _register(registry, iphone.device_id)
    _register(registry, iphone.device_id, token=UPDATE_TOKEN_2, server="other")
    glances, indexes = Glances(), Indexes()
    assert (
        run(
            publisher.publish_once(
                registry, glances, market_index=indexes, clock=lambda: 5000.0
            )
        )
        == 2
    )
    assert sorted(glances.calls) == [("other", 1), (SERVER, 1)]
    stored = registry.get_meta(la.content_key(1, SERVER))
    assert stored == {
        "built_at": 5000.0,
        "content": {**la.content_state(GLANCE), "market_index": INDEX},
    }
    assert registry.get_meta(la.content_key(1, "other"))["built_at"] == 5000.0


def test_publisher_builds_nothing_without_active_tokens(tmp_path):
    from condor.web import live_activity_publisher as publisher

    registry, iphone, _ = _registry(tmp_path)
    glances = Glances()
    assert run(publisher.publish_once(registry, glances, market_index=Indexes())) == 0
    token = _register(registry, iphone.device_id)
    registry.deactivate_live_activity(token, "Unregistered")
    assert run(publisher.publish_once(registry, glances, market_index=Indexes())) == 0
    assert glances.calls == []
    assert registry.get_meta(la.content_key(1, SERVER)) is None


def test_one_failing_pair_never_stops_the_others(tmp_path, caplog):
    from condor.web import live_activity_publisher as publisher

    registry, iphone, _ = _registry(tmp_path)
    _register(registry, iphone.device_id)
    _register(registry, iphone.device_id, token=UPDATE_TOKEN_2, server="other")
    _register(registry, iphone.device_id, token="c7" * 40, server="third")
    glances = Glances()
    glances.fail = {("other", 1): LookupError(), ("third", 1): TimeoutError()}
    with caplog.at_level("WARNING", logger="condor.web.live_activity"):
        assert (
            run(publisher.publish_once(registry, glances, market_index=Indexes())) == 1
        )
    assert "no access" in caplog.text and "TimeoutError" in caplog.text
    assert registry.get_meta(la.content_key(1, "other")) is None
    assert registry.get_meta(la.content_key(1, SERVER)) is not None


def test_publisher_pairs_are_bounded(tmp_path, caplog):
    from condor.web import live_activity_publisher as publisher

    registry, iphone, _ = _registry(tmp_path)
    second = registry.upsert_device(
        user_id=1,
        token="9a" * 32,
        platform="iphone",
        bundle_id=BUNDLE,
        environment="sandbox",
        app_version="1",
    )
    for n in range(la.MAX_PUBLISHED_PAIRS + 2):
        device = iphone if n < 6 else second
        _register(
            registry, device.device_id, token=f"{n + 16:02x}" * 40, server=f"s{n}"
        )
    glances = Glances()
    with caplog.at_level("WARNING", logger="condor.web.live_activity"):
        published = run(
            publisher.publish_once(
                registry, glances, market_index=Indexes(), clock=lambda: 77.0
            )
        )
    assert published == la.MAX_PUBLISHED_PAIRS
    assert caplog.text.count("dropped 2") == 1
    assert registry.get_meta(la.PUBLISHER_META_KEY) == {
        "built_at": 77.0,
        "pairs": la.MAX_PUBLISHED_PAIRS + 2,
        "published": la.MAX_PUBLISHED_PAIRS,
        "failed": 0,
        "dropped_pairs": 2,
        "index_failed": 0,
        "index_unpaired": 0,
    }


@pytest.mark.parametrize(
    "env,on",
    [
        ({}, False),
        ({"CONDOR_PUSH_LIVE_ACTIVITY": '{"enabled": true}'}, False),  # no registry
        ({"CONDOR_PUSH_REGISTRY": "R"}, False),  # no section
        ({"CONDOR_PUSH_REGISTRY": "R", "CONDOR_PUSH_LIVE_ACTIVITY": "{}"}, False),
        (
            {
                "CONDOR_PUSH_REGISTRY": "R",
                "CONDOR_PUSH_LIVE_ACTIVITY": '{"enabled": 1}',
            },
            False,
        ),
        ({"CONDOR_PUSH_REGISTRY": "R", "CONDOR_PUSH_LIVE_ACTIVITY": "not json"}, False),
        (
            {
                "CONDOR_PUSH_REGISTRY": "R",
                "CONDOR_PUSH_LIVE_ACTIVITY": '{"enabled": true, "interval_seconds": 90}',
            },
            True,
        ),
    ],
)
def test_publisher_runs_only_when_the_deployment_enables_it(
    tmp_path, monkeypatch, env, on
):
    from condor.web import live_activity_publisher as publisher

    for name in ("CONDOR_PUSH_REGISTRY", "CONDOR_PUSH_LIVE_ACTIVITY"):
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(
            name, str(tmp_path / "registry.sqlite") if value == "R" else value
        )
    settings = publisher.publisher_settings()
    assert (settings is not None) is on
    if on:
        assert settings[1].interval_seconds == 90

    async def lifecycle():
        task = publisher.start_publisher(Glances(), Indexes())
        assert (task is not None) is on
        await publisher.stop_publisher(task)
        assert task is None or task.cancelled()

    run(lifecycle())


def test_publisher_loop_survives_a_failed_pass_and_stops_when_cancelled(tmp_path):
    from condor.push.config import LiveActivityConfig
    from condor.web import live_activity_publisher as publisher

    class Broken:
        def live_activity_owners(self, limit):
            raise sqlite3.OperationalError("database is locked")

    sleeps = []

    async def sleep(seconds):
        sleeps.append(seconds)
        if len(sleeps) == 3:
            raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        run(
            publisher.run_publisher(
                Broken(),
                LiveActivityConfig(enabled=True, interval_seconds=45),
                Glances(),
                market_index=Indexes(),
                sleep=sleep,
            )
        )
    assert sleeps == [45.0, 45.0, 45.0]


def test_the_web_lifespan_starts_and_stops_the_publisher(monkeypatch):
    from types import SimpleNamespace

    import config_manager
    from condor import server_data_service
    from condor.web import app as web_app
    from condor.web import live_activity_market as market
    from condor.web import live_activity_publisher as publisher
    from condor.web.routes import fleet_summary as summary_routes

    class Service:
        is_running, has_subscriptions = False, False

        def start(self):
            pass

        def stop(self):
            events.append(("service-stop", None))

        async def wait_closed(self):
            events.append(("service-drained", None))

        async def subscribe(self, *args):
            pass

        def unsubscribe_all(self, subscriber):
            pass

    events = []

    def start(glance_for, market_index):
        events.append(("start", glance_for, market_index))
        return "task"

    async def stop(task):
        events.append(("stop", task))

    monkeypatch.setattr(server_data_service, "get_server_data_service", Service)
    monkeypatch.setattr(
        config_manager,
        "get_config_manager",
        lambda: SimpleNamespace(list_servers=lambda: {}),
    )
    monkeypatch.setattr(publisher, "start_publisher", start)
    monkeypatch.setattr(publisher, "stop_publisher", stop)
    app = web_app.create_app()

    async def lifespan():
        async with app.router.lifespan_context(app):
            assert events == [
                ("start", summary_routes.glance_for, market.build_market_index)
            ]

    run(lifespan())
    assert events[-3:] == [("stop", "task"), ("service-stop", None), ("service-drained", None)]


# --------------------------------------------------------------------------- sender


def live_rig(tmp_path, extra=ENABLED):
    """The worker with Live Activity on. ``r.cycle`` first lets Condor web publish the content
    (unless ``r.publishing`` is off), the way the web publisher runs beside the worker.
    """
    r = Rig(tmp_path, extra=extra)
    r.glance = copy.deepcopy(GLANCE)
    r.publishing = True
    for token in (UPDATE_TOKEN, UPDATE_TOKEN_2, START_TOKEN):
        r.apple.add_device(token, LIVE_TOPIC)
    r.devices()
    r.iphone = next(d for d in r.registry.active_devices() if d.platform == "iphone")

    def cycle(advance=5):
        r.clock.advance(advance)
        if r.publishing:
            glance = {**r.glance, "generated_at_ms": int(r.clock() * 1000)}
            la.publish_content(
                r.registry, 1, SERVER, la.content_state(glance), built_at=r.clock()
            )
        run(r.worker.cycle())

    r.cycle = cycle
    return r


def live(r):
    return [
        q
        for q in r.apple.requests
        if q["headers"].get("apns-push-type") == "liveactivity"
    ]


def stats(r):
    return r.worker.heartbeat_payload(r.clock())["live_activity"]["last_stats"]


def register(r, token=UPDATE_TOKEN, kind="update", activity_id=ACTIVITY, server=SERVER):
    return r.registry.upsert_live_activity(
        user_id=1,
        device_id=r.iphone.device_id,
        server=server,
        kind=kind,
        token=token,
        environment="sandbox",
        bundle_id=BUNDLE,
        activity_id=activity_id if kind == "update" else None,
        now=r.clock(),
    )


def test_an_update_push_carries_the_contract_headers_and_body(tmp_path):
    r = live_rig(tmp_path)
    try:
        token = register(r)
        r.cycle()
        [request] = live(r)
        now = int(r.clock())
        assert request["path"] == f"/3/device/{UPDATE_TOKEN}"
        assert request["environment"] == "sandbox"
        headers = request["headers"]
        assert headers["apns-push-type"] == "liveactivity"
        assert headers["apns-topic"] == "com.rsibot.mobile.push-type.liveactivity"
        assert headers["apns-priority"] == "5"
        assert headers["apns-expiration"] == str(now + 600)
        body = json.loads(request["body"])
        current_glance = copy.deepcopy(GLANCE)
        current_glance["generated_at_ms"] = now * 1000
        expected = la.content_state(current_glance)
        assert body == {
            "aps": {
                "timestamp": now,
                "event": "update",
                "content-state": expected,
                # This legacy worker fixture's transport clock precedes the future synthetic
                # glance, so its own bounded deadline is earlier than either source deadline.
                "stale-date": now + 600,
            }
        }
        assert len(request["body"]) < 1024
        assert r.registry.get_live_activity(token.id).last_sent_at == r.clock()
    finally:
        r.close()


def test_updates_go_on_change_or_every_five_minutes_and_survive_a_restart(tmp_path):
    r = live_rig(tmp_path)
    try:
        r.glance["pnl"]["day"].update(partial=False, uncovered_ms=0)
        register(r)
        r.cycle()
        assert len(live(r)) == 1
        r.cycle(30)
        r.cycle(40)
        assert len(live(r)) == 1  # unchanged: nothing to send
        r.glance["pnl"]["day"]["total"] = "5.25"
        r.cycle(10)
        assert len(live(r)) == 2  # changed, and a minute since the last send
        content = json.loads(live(r)[-1]["body"])["aps"]["content-state"]
        assert content["day_pnl"] == "5.25"
        r.glance["pnl"]["day"]["total"] = "5.5"
        r.cycle(30)
        assert len(live(r)) == 2  # changed again, but paced by the interval
        r.cycle(30)
        assert len(live(r)) == 3
        r.restart()
        r.cycle(10)
        assert len(live(r)) == 3  # a restart does not burst
        for _ in range(4):
            r.cycle(60)
        assert len(live(r)) == 3
        r.cycle(60)
        assert len(live(r)) == 4  # unchanged for 5 minutes: resent
    finally:
        r.close()


def test_missing_or_old_content_is_never_sent_and_counts_as_stale_source(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        r.publishing = False
        r.cycle()
        assert live(r) == [] and stats(r) == {"stale_source": 1}
        assert r.worker.last_cycle_error is None
        r.publishing = True
        r.cycle(5)
        assert len(live(r)) == 1
        r.publishing = False
        r.cycle(120)  # exactly twice the interval: still fresh enough; unchanged anyway
        assert len(live(r)) == 1
        r.cycle(181)  # 301 s old: past twice the interval
        assert len(live(r)) == 1 and stats(r) == {"stale_source": 1}
        r.publishing = True
        r.cycle(5)
        assert len(live(r)) == 2  # the 5-minute resend goes out once content is fresh
    finally:
        r.close()


def test_each_token_gets_the_content_of_its_own_server(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        register(
            r,
            UPDATE_TOKEN_2,
            activity_id="0b0f7a30-2a4e-4c8e-8f43-0d8a6c3e9b11",
            server="other",
        )
        r.cycle()
        # Only SERVER has published content; the other server's activity waits for its own.
        assert [q["path"] for q in live(r)] == [f"/3/device/{UPDATE_TOKEN}"]
        assert stats(r) == {"sent": 1, "stale_source": 1}
        other = {**la.content_state(GLANCE), "market_label": "Risk-on"}
        la.publish_content(r.registry, 1, "other", other, built_at=r.clock())
        r.cycle(60)
        sent = live(r)[-1]
        assert sent["path"] == f"/3/device/{UPDATE_TOKEN_2}"
        assert json.loads(sent["body"])["aps"]["content-state"]["market_label"] == (
            "Risk-on"
        )
    finally:
        r.close()


def starts_sent(r):
    return [q for q in live(r) if q["path"] == f"/3/device/{START_TOKEN}"]


def test_a_device_with_only_a_start_token_is_never_restarted(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r, START_TOKEN, kind="start")
        for _ in range(4):
            r.cycle(27900)
        assert starts_sent(r) == []
    finally:
        r.close()


def test_a_dismissed_activity_is_not_brought_back(tmp_path):
    # Regression (review 2026-10-13): the app started the activity itself, the user swiped
    # it away and the app deleted its update token; the start token stays registered. The
    # server used to answer with a push-to-start within a minute and every window after.
    r = live_rig(tmp_path)
    try:
        update = register(r)
        register(r, START_TOKEN, kind="start")
        r.cycle()
        assert [q["path"] for q in live(r)] == [f"/3/device/{UPDATE_TOKEN}"]
        r.cycle(1800)
        assert r.registry.delete_live_activity(1, update.id)
        r.cycle(60)
        for _ in range(3):
            r.cycle(27900)
        assert starts_sent(r) == []
    finally:
        r.close()


def test_an_aged_out_activity_is_restarted_once_per_window(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        register(r, START_TOKEN, kind="start")
        r.cycle()
        assert [q["path"] for q in live(r)] == [f"/3/device/{UPDATE_TOKEN}"]
        r.cycle(27900 - 10)
        assert starts_sent(r) == []
        r.cycle(10)
        [start] = starts_sent(r)
        assert start["headers"]["apns-topic"] == LIVE_TOPIC
        assert start["headers"]["apns-push-type"] == "liveactivity"
        aps = json.loads(start["body"])["aps"]
        assert aps["event"] == "start"
        assert aps["attributes-type"] == "FleetActivityAttributes"
        assert aps["attributes"] == {"server": SERVER}  # the token's server
        assert aps["alert"] == {"title": "RSIBOT", "body": "Fleet live view"}
        assert (
            aps["input-push-token"] == 1
        )  # iOS 18: the new activity gets an update token
        assert "sound" not in aps
        assert aps["content-state"]["v"] == 1
        r.restart()
        for _ in range(10):
            r.cycle(600)
        assert len(starts_sent(r)) == 1  # once per window, restarts included
    finally:
        r.close()


def test_the_restarted_activity_is_not_restarted_again_early(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        register(r, START_TOKEN, kind="start")
        r.cycle()
        r.cycle(27900)
        assert len(starts_sent(r)) == 1
        # The new activity registers its update token; the old one stays until it dies.
        register(r, UPDATE_TOKEN_2, activity_id="0b0f7a30-2a4e-4c8e-8f43-0d8a6c3e9b11")
        r.cycle(27900 - 600)
        assert len(starts_sent(r)) == 1
        r.cycle(600)
        assert len(starts_sent(r)) == 2  # the new activity aged out in turn
    finally:
        r.close()


def test_restart_age_follows_the_activity_not_its_rotated_token(tmp_path):
    r = live_rig(tmp_path)
    try:
        first = register(r)
        register(r, START_TOKEN, kind="start")
        r.cycle()
        r.cycle(20000)
        assert r.registry.delete_live_activity(1, first.id)
        register(r, UPDATE_TOKEN_2)  # same activity, rotated token
        r.cycle(7900)
        assert len(starts_sent(r)) == 1  # 27,905 s after the activity began
    finally:
        r.close()


def test_a_suspended_app_dismissal_is_restarted_once_when_aged_out(tmp_path):
    # The app is suspended when the user dismisses: nothing deletes the update token, so the
    # server cannot tell; it restarts once when the activity would have aged out anyway.
    r = live_rig(tmp_path)
    try:
        register(r)
        register(r, START_TOKEN, kind="start")
        r.cycle()
        r.cycle(600)
        r.cycle(27900)
        assert len(starts_sent(r)) == 1
    finally:
        r.close()


def test_no_push_to_start_without_fresh_content(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        register(r, START_TOKEN, kind="start")
        r.cycle()
        r.publishing = False
        r.cycle(27900)
        assert starts_sent(r) == []
        assert stats(r) == {"stale_source": 2}  # the update and the restart both waited
    finally:
        r.close()


def test_update_tokens_past_any_activity_lifetime_are_retired(tmp_path):
    r = live_rig(tmp_path)
    try:
        token = register(r)
        r.cycle()
        r.cycle(12 * 3600)
        assert r.registry.get_live_activity(token.id).active is False
        assert (
            r.registry.get_live_activity(token.id).deactivated_reason == "ActivityEnded"
        )
    finally:
        r.close()


@pytest.mark.parametrize(
    "dead",
    ["unregistered", "bad_token"],
    ids=["410-Unregistered", "400-BadDeviceToken"],
)
def test_a_dead_live_activity_token_is_deactivated(tmp_path, dead):
    r = live_rig(tmp_path)
    try:
        token = register(r)
        if dead == "unregistered":
            r.apple.unregistered[UPDATE_TOKEN] = r.clock() * 1000 + 1
        else:
            r.apple.valid_tokens.pop(UPDATE_TOKEN)
        r.cycle()
        assert r.registry.get_live_activity(token.id).active is False
        assert r.worker.last_cycle_error is None
        r.cycle(600)
        assert len(live(r)) == 1
        assert any(d.token == TOKEN_A for d in r.registry.active_devices())
    finally:
        r.close()


def test_disabled_live_activity_sends_nothing(tmp_path):
    r = live_rig(tmp_path, extra=None)
    try:
        register(r)
        register(r, START_TOKEN, kind="start")
        for _ in range(5):
            r.cycle(28000)
        assert live(r) == []
        assert "live_activity" not in r.worker.heartbeat_payload(r.clock())
    finally:
        r.close()


def test_enabled_without_a_publisher_never_blocks_alert_delivery(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        r.publishing = False
        r.cycle()
        r.cycle(60)
        assert live(r) == [] and r.worker.last_cycle_error is None
        assert r.worker.heartbeat_payload(r.clock())["status"] in (
            "running",
            "degraded",
        )
        assert "cycle_error" not in r.worker.degraded_reasons(r.clock())
    finally:
        r.close()


def test_the_shared_credential_pause_holds_live_activity(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        r.deliverer.pause_for_auth(r.clock() + 5)
        r.cycle()
        assert live(r) == []
        r.cycle(120)
        assert len(live(r)) == 1
    finally:
        r.close()


def test_rejected_credentials_pause_every_sender(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        r.apple.script = [(403, {"reason": "InvalidProviderToken"}, None)]
        r.cycle()
        assert r.deliverer.auth_paused(r.clock())
        assert r.worker.last_cycle_error is None
        r.cycle(30)
        assert len(live(r)) == 1
        r.cycle(60)
        assert len(live(r)) == 2
    finally:
        r.close()


def test_outcomes_stay_out_of_alert_health_and_show_in_the_heartbeat(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        r.cycle()
        assert r.deliverer.apns.last_success_at is None
        beat = r.worker.heartbeat_payload(r.clock())["live_activity"]
        assert beat["enabled"] is True and beat["last_stats"] == {"sent": 1}
        assert beat["last_sent_at"] == r.clock()
    finally:
        r.close()


def test_server_error_live_activity_retry_waits_fifteen_minutes(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        r.apple.script = [(503, {"reason": "ServiceUnavailable"}, None)]
        r.cycle()
        r.cycle(899)
        assert len(live(r)) == 1
        r.cycle(1)
        assert len(live(r)) == 2
    finally:
        r.close()


def test_retry_after_is_not_shortened_by_live_activity_pacing(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        r.apple.script = [(429, {"reason": "TooManyRequests"}, {"retry-after": "3600"})]
        r.cycle()
        assert len(live(r)) == 1
        r.cycle(300)
        assert len(live(r)) == 1
        r.cycle(3299)
        assert len(live(r)) == 1
        r.cycle(1)
        assert len(live(r)) == 2
    finally:
        r.close()


def test_live_activity_retry_after_wait_starts_when_slow_response_arrives(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        r.apple.script = [(429, {"reason": "TooManyRequests"}, {"retry-after": "3600"})]
        original_post = r.apple.post

        async def delayed_post(**kwargs):
            response = await original_post(**kwargs)
            r.clock.advance(20)
            return response

        r.apple.post = delayed_post
        r.cycle()
        assert len(live(r)) == 1
        r.cycle(3599)
        assert len(live(r)) == 1
        r.cycle(1)
        assert len(live(r)) == 2
    finally:
        r.close()


def test_a_failing_live_activity_pass_never_disturbs_the_alert_cycle(tmp_path, caplog):
    r = live_rig(tmp_path)
    try:
        register(r)

        async def broken():
            raise RuntimeError("boom")

        r.worker.live_activity.send_due = broken
        request_id = r.registry.add_test_request(1, [], now=r.clock())
        with caplog.at_level("WARNING", logger="condor.push"):
            r.cycle()
        assert r.worker.last_cycle_error is None
        assert "cycle_error" not in r.worker.degraded_reasons(r.clock())
        assert r.registry.get_request(1, request_id)["state"] == "done"
        beat = r.worker.heartbeat_payload(r.clock())["live_activity"]
        assert beat["last_stats"] == {"error": 1}
        assert beat["last_error"] == "RuntimeError"
        assert "live activity pass failed" in caplog.text
    finally:
        r.close()


def test_the_heartbeat_shows_the_web_publishers_last_pass(tmp_path):
    r = live_rig(tmp_path)
    try:
        pass_meta = {
            "built_at": r.clock(),
            "pairs": 9,
            "published": 8,
            "failed": 0,
            "dropped_pairs": 1,
        }
        r.registry.set_meta(la.PUBLISHER_META_KEY, pass_meta)
        beat = r.worker.heartbeat_payload(r.clock())["live_activity"]
        assert beat["publisher"] == pass_meta
    finally:
        r.close()


# --------------------------------------------------------------------------- market index


def test_the_market_index_is_built_once_per_server_and_shared_by_its_owners(tmp_path):
    from condor.web import live_activity_publisher as publisher

    registry, iphone, _ = _registry(tmp_path)
    other_user = registry.upsert_device(
        user_id=2,
        token="9b" * 32,
        platform="iphone",
        bundle_id=BUNDLE,
        environment="sandbox",
        app_version="1",
    )
    _register(registry, iphone.device_id)
    registry.upsert_live_activity(
        user_id=2,
        device_id=other_user.device_id,
        server=SERVER,
        kind="update",
        token="c8" * 40,
        environment="sandbox",
        bundle_id=BUNDLE,
        activity_id=ACTIVITY,
        now=200.0,
    )
    indexes = Indexes()
    assert run(publisher.publish_once(registry, Glances(), market_index=indexes)) == 2
    assert indexes.calls == [SERVER]
    for user in (1, 2):
        content = registry.get_meta(la.content_key(user, SERVER))["content"]
        assert content["market_index"] == INDEX


def test_a_failed_market_index_is_omitted_counted_and_logged_once(tmp_path, caplog):
    from condor.web import live_activity_publisher as publisher

    registry, iphone, _ = _registry(tmp_path)
    _register(registry, iphone.device_id)
    _register(registry, iphone.device_id, token=UPDATE_TOKEN_2, server="other")
    indexes = Indexes()
    indexes.fail = {SERVER: "no recorded pair data was available"}
    with caplog.at_level("WARNING", logger="condor.web.live_activity"):
        assert (
            run(publisher.publish_once(registry, Glances(), market_index=indexes)) == 2
        )
    failed = registry.get_meta(la.content_key(1, SERVER))["content"]
    assert "market_index" not in failed
    assert failed == la.content_state(GLANCE)  # the summary content still goes out
    assert registry.get_meta(la.content_key(1, "other"))["content"]["market_index"] == (
        INDEX
    )
    assert registry.get_meta(la.PUBLISHER_META_KEY)["index_failed"] == 1
    warnings = [
        r for r in caplog.records if "market index not refreshed" in r.getMessage()
    ]
    assert len(warnings) == 1 and "no recorded pair data" in warnings[0].getMessage()


def test_content_with_a_full_48_point_spark_stays_under_the_limit():
    spark = [round(98.5 + n * 0.0731, 2) for n in range(48)]
    index = {
        **INDEX,
        "spark": spark,
        "value": "101.99",
        "change_pct": "1.99",
        "source_age_ms": 70_000,
        "source_age_at_ms": 1_800_000_040_000,
    }
    state = {**la.content_state(GLANCE), "market_index": index}
    update = la.encode(
        la.build_update_payload(state, now=1_800_000_040, stale_after_seconds=600)
    )
    start = la.encode(
        la.build_start_payload(
            state, server=SERVER, now=1_800_000_040, stale_after_seconds=600
        )
    )
    assert (
        len(update) < 1536 and len(start) < 1536
    )  # far under the 4 KB ActivityKit limit
    assert (
        len(json.loads(update)["aps"]["content-state"]["market_index"]["spark"]) == 48
    )
    assert (
        json.loads(start)["aps"]["content-state"]["market_index"]["source_age_at_ms"]
        == 1_800_000_040_000
    )


def test_the_worker_sends_the_market_index_it_reads(tmp_path):
    r = live_rig(tmp_path)
    try:
        register(r)
        r.glance = copy.deepcopy(GLANCE)
        r.publishing = False
        anchored = {
            **INDEX,
            "source_age_ms": 70_000,
            "source_age_at_ms": 1_800_000_040_000,
        }
        state = {**la.content_state(GLANCE), "market_index": anchored}
        la.publish_content(r.registry, 1, SERVER, state, built_at=r.clock() + 5)
        r.cycle()
        body = json.loads(live(r)[0]["body"])
        assert body["aps"]["content-state"]["market_index"] == anchored
    finally:
        r.close()


def test_a_hanging_index_never_delays_the_summary_content(tmp_path):
    import time as wall

    from condor.web import live_activity_publisher as publisher

    registry, iphone, _ = _registry(tmp_path)
    _register(registry, iphone.device_id)
    hanging = asyncio.Event()

    async def hang(server):
        await hanging.wait()  # never set: the reporting source does not answer

    async def scenario():
        task = asyncio.create_task(
            publisher.publish_once(
                registry, Glances(), market_index=hang, index_budget_seconds=0.5
            )
        )
        started = wall.monotonic()
        while registry.get_meta(la.content_key(1, SERVER)) is None:
            assert wall.monotonic() - started < 0.4, "the glance content waited"
            await asyncio.sleep(0.005)
        published_after = wall.monotonic() - started
        assert not task.done()  # the index is still being waited for
        written = await task
        return published_after, written, wall.monotonic() - started

    published_after, written, total = run(scenario())
    assert published_after < 0.4 and written == 1 and total >= 0.5
    content = registry.get_meta(la.content_key(1, SERVER))["content"]
    assert content == la.content_state(GLANCE)  # summary out, no index invented
    assert registry.get_meta(la.PUBLISHER_META_KEY)["index_failed"] == 1


def test_index_builds_for_all_servers_run_in_parallel(tmp_path):
    import time as wall

    from condor.web import live_activity_publisher as publisher

    registry, iphone, _ = _registry(tmp_path)
    for n, server in enumerate(("s1", "s2", "s3")):
        _register(registry, iphone.device_id, token=f"{n + 32:02x}" * 40, server=server)

    async def slow(server):
        await asyncio.sleep(0.3)
        return {**INDEX, "value": server}

    started = wall.monotonic()
    assert (
        run(
            publisher.publish_once(
                registry, Glances(), market_index=slow, index_budget_seconds=2
            )
        )
        == 3
    )
    assert wall.monotonic() - started < 0.8  # three 0.3 s builds, not 0.9 s in a row
    for server in ("s1", "s2", "s3"):
        content = registry.get_meta(la.content_key(1, server))["content"]
        assert content["market_index"]["value"] == server  # republished with its index


def test_the_index_budget_is_half_the_interval_at_most_35_s():
    from condor.push.config import LiveActivityConfig
    from condor.web import live_activity_publisher as publisher

    assert publisher.index_budget(LiveActivityConfig(interval_seconds=60)) == 30.0
    assert publisher.index_budget(LiveActivityConfig(interval_seconds=300)) == 35.0


def test_a_failed_pass_keeps_the_last_good_index_for_180_s_then_omits_it(tmp_path):
    from condor.web import live_activity_publisher as publisher

    registry, iphone, _ = _registry(tmp_path)
    _register(registry, iphone.device_id)
    t0 = 1_800_000_000.0
    clock = [t0]
    indexes = Indexes()

    async def as_of_a_minute_ago(server):
        # Built with a 200 s source age (e.g. a slow reporting source).
        return {
            **INDEX,
            "as_of_ms": int((t0 - 60) * 1000),
            "source_age_ms": 200_000,
            "source_age_at_ms": int(t0 * 1000),
        }

    def publish(market_index):
        run(
            publisher.publish_once(
                registry, Glances(), market_index=market_index, clock=lambda: clock[0]
            )
        )
        return registry.get_meta(la.content_key(1, SERVER))["content"]

    assert publish(as_of_a_minute_ago)["market_index"]["stale"] is False
    indexes.fail = {SERVER: "reporting source timed out"}
    clock[0] = t0 + 60  # 200 s at build + 60 s since: within the 300 s headline rule
    reused = publish(indexes)["market_index"]
    assert reused == {
        **INDEX,
        "as_of_ms": int((t0 - 60) * 1000),
        "source_age_ms": 200_000,
        "source_age_at_ms": int(t0 * 1000),
        "stale": False,
    }
    clock[0] = t0 + 110  # 310 s: above the headline rule
    assert publish(indexes)["market_index"]["stale"] is True
    clock[0] = t0 + 120  # as-of 180 s old: no longer reused
    assert "market_index" not in publish(indexes)
    assert registry.get_meta(la.PUBLISHER_META_KEY)["index_failed"] == 1


def test_index_stale_recheck_uses_measurement_clock_not_registry_write_clock():
    from condor.web import live_activity_market as market

    t0 = 1_800_000_000.0
    index = {
        **INDEX,
        "source_age_ms": 280_000,
        "source_age_at_ms": int((t0 - 5) * 1000),
        "as_of_ms": int((t0 - 60) * 1000),
    }
    market.remember_index(SERVER, index, now=t0)
    try:
        assert (
            market.published_index(SERVER, now=t0 + 15, max_age_seconds=60)["stale"]
            is False
        )
        assert (
            market.published_index(SERVER, now=t0 + 16, max_age_seconds=60)["stale"]
            is True
        )
    finally:
        market._published.pop(SERVER, None)


# --------------------------------------------------------------------------- index/read pairing


def _glance_read_at(read_at_ms, served_at_ms):
    glance = copy.deepcopy(GLANCE)
    glance["generated_at_ms"] = served_at_ms
    glance["sources_read_at_ms"] = read_at_ms
    return glance


def test_a_delayed_index_never_erases_the_published_index(tmp_path):
    """Reads finish at 12:00:50 and are served cached at 12:01:49; the index lands 21 s later, dated
    by the 12:01:00 candle: 10 s after the reads, beyond the app's 5 s tolerance for them.
    """
    from condor.web import live_activity_publisher as publisher

    registry, iphone, _ = _registry(tmp_path)
    _register(registry, iphone.device_id)
    read_ms = 1_800_000_050_000  # 12:00:50
    previous = (
        {  # the last pass's index: 11:59:00 candle, its source 60 s old when measured
            **INDEX,
            "as_of_ms": read_ms - 50_000,
            "source_age_ms": 60_000,
            "source_age_at_ms": read_ms,
        }
    )
    current = {
        **INDEX,
        "as_of_ms": read_ms + 10_000,
    }  # this pass's index: 12:01:00 candle
    clock = [read_ms / 1000]

    async def glances(server, user_id):
        return _glance_read_at(read_ms, int(clock[0] * 1000))

    def index_returning(index, delay_s=0.0):
        async def build(server):
            clock[0] += delay_s
            return dict(index)

        return build

    def publish(index_builder):
        run(
            publisher.publish_once(
                registry, glances, market_index=index_builder, clock=lambda: clock[0]
            )
        )
        return registry.get_meta(la.content_key(1, SERVER))["content"]

    first = publish(index_returning(previous))
    assert first["market_index"]["as_of_ms"] == previous["as_of_ms"]

    clock[0] = read_ms / 1000 + 59  # 12:01:49: the same cached reads are served
    final = publish(index_returning(current, delay_s=21))
    assert final["generated_at_ms"] == read_ms, "the data clock is not advanced"
    assert (
        final["market_index"]["as_of_ms"] == previous["as_of_ms"]
    ), "the index is kept"
    assert final["market_index"]["stale"] is False
    assert registry.get_meta(la.PUBLISHER_META_KEY)["index_unpaired"] == 1


def test_a_delayed_index_goes_with_newer_completed_reads(tmp_path):
    from condor.web import live_activity_publisher as publisher

    registry, iphone, _ = _registry(tmp_path)
    _register(registry, iphone.device_id)
    read_ms = 1_800_000_050_000
    index = {**INDEX, "as_of_ms": read_ms + 10_000}
    reads = [read_ms]

    async def glances(server, user_id):
        return _glance_read_at(reads[0], reads[0] + 59_000)

    async def build(server):
        reads[0] = read_ms + 20_000  # a rebuild completes while the index is built
        return dict(index)

    run(
        publisher.publish_once(
            registry,
            glances,
            market_index=build,
            clock=lambda: (read_ms + 80_000) / 1000,
        )
    )
    content = registry.get_meta(la.content_key(1, SERVER))["content"]
    assert content["generated_at_ms"] == read_ms + 20_000
    assert content["market_index"] == index, "the index, unchanged, with reads it fits"
    assert registry.get_meta(la.PUBLISHER_META_KEY)["index_unpaired"] == 0
