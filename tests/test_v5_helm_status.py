import json
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from condor.v5.app import create_app
from condor.v5.config import ConfigurationError, Settings
from condor.v5.helm import read_helm_status
from test_v5_dashboard_bridge import NoNetworkUpstream, ORIGIN, TOKEN, make_settings

NOW = 1_793_929_900.0


def helm_status(**overrides):
    """A trimmed copy of the real helm_v5_paper runtime status (2026-11-06 shutdown)."""
    value = {
        "schema_version": 1,
        "paper_runtime_schema": "helm_v5_paper_runtime_v1",
        "bot_name": "helm_v5_paper",
        "execution_mode": "paper",
        "controller_kind": "helm_v5",
        "generated_at": NOW - 10,
        "ready": False,
        "failure": None,
        "reasons": ["runtime_stopped"],
        "steps": 5086,
        "actions": 0,
        "helm": {
            "schema": "rsibot.helm-v5-paper.status.helm.v2",
            "phase": "P1",
            "entries_held": "operator_entry_pause",
            "operator_entry_paused": True,
            "kill_switch": False,
            "shutdown": {"checkpoint": True, "clean": True, "closed": True},
            "mandate": {"mandate_id": "helm-v5-paper-20261105", "revision": 1, "revocation_id": "helm-v5-paper-revocation-6811db1570c14ee99e0d9ad7d0812c49", "state": "active", "days_to_expiry": 29.708, "valid_until_ms": 1796496650500},
            "native_risk": {"reason": "risk_clear", "latched": False, "daily_loss_use": 0, "risk_reference_quote": 200000, "unit": "USDC"},
            "control_rejections": {"count": 1, "recent": [{"action": "resume_entries", "at_ms": 1793926101828, "reason": "stop_persistence_failed: explicit emergency reset required", "command_id": "x"}]},
            "controls": {"path": "/home/hummingbot/data/runtime_status/helm_v5_paper.controls.json"},
        },
        "controllers": [{
            "id": "modular_spot_helm_v5_paper",
            "gate": "ready",
            "note": "",
            "custom_info": {
                "recipe_version": "helm_v5_dca_trailing_bag_v1",
                "portfolio": {"candidate_holds": {"BNB-USDC": "low_volatility"}},
                "symbols": {"BNB-USDC": {"status": "operator_entry_pause", "bag": {"held_amount": "0", "breakeven_price": "0", "trail_armed": False, "reason": "no_bag"}, "last_decision": {"at": NOW - 20, "reason": "operator_entry_pause"}}},
            },
        }],
    }
    value.update(overrides)
    return value


def write(tmp_path, value, name="helm_v5_paper.status.json"):
    path = tmp_path / name
    path.write_text(json.dumps(value))
    return path


def test_fresh_status_projects_only_shown_fields(tmp_path):
    result = read_helm_status(write(tmp_path, helm_status()), now=NOW)
    assert (result["state"], result["reason"], result["bot"]) == ("FRESH", "HELM_STATUS_FRESH", "helm_v5_paper")
    status = result["status"]
    assert status["reasons"] == ["runtime_stopped"] and status["ready"] is False
    assert status["mandate"]["state"] == "active" and status["risk"]["latched"] is False
    assert (status["mandate"]["mandate_id"], status["mandate"]["revision"]) == ("helm-v5-paper-20261105", 1)
    assert status["recipe_version"] == "helm_v5_dca_trailing_bag_v1"
    assert status["gates"] == [{"gate": "ready", "note": ""}]
    assert status["mandate"]["revocation_id"] == "helm-v5-paper-revocation-6811db1570c14ee99e0d9ad7d0812c49"
    assert status["control_rejections"]["recent"] == [{"action": "resume_entries", "at_ms": 1793926101828, "reason": "stop_persistence_failed: explicit emergency reset required"}]
    assert status["withheld"] == 0 and status["failure_reported"] is False
    symbol = status["symbols"][0]
    assert symbol["pair"] == "BNB-USDC" and symbol["candidate_hold"] == "low_volatility"
    # Decimal text stays text, flags stay flags; container paths and command ids are not projected.
    assert symbol["bag"] == {"held_amount": "0", "breakeven_price": "0"}
    assert symbol["last_decision"] == {"at": NOW - 20, "reason": "operator_entry_pause"}
    assert "/home/hummingbot" not in json.dumps(result) and "command_id" not in json.dumps(result)


def test_stopped_runtime_is_stale_not_hidden(tmp_path):
    result = read_helm_status(write(tmp_path, helm_status(generated_at=NOW - 7 * 86400)), now=NOW)
    assert result["state"] == "STALE" and result["status"]["age_s"] == pytest.approx(7 * 86400)


@pytest.mark.parametrize("change", [
    {"paper_runtime_schema": "native_component_paper_runtime_v1"},
    {"execution_mode": "live"},
    {"bot_name": "meridian_v5_paper"},
    {"helm": {"schema": "other"}},
    {"generated_at": True},
])
def test_wrong_identity_or_schema_is_refused(tmp_path, change):
    result = read_helm_status(write(tmp_path, helm_status(**change)), now=NOW)
    assert (result["state"], result["reason"], result["status"]) == ("UNAVAILABLE", "HELM_STATUS_SCHEMA", None)


def test_missing_future_and_symlinked_files_are_unavailable(tmp_path):
    assert read_helm_status(tmp_path / "helm_v5_paper.status.json", now=NOW)["reason"] == "HELM_STATUS_MISSING"
    assert read_helm_status(write(tmp_path, helm_status(generated_at=NOW + 60)), now=NOW)["reason"] == "HELM_STATUS_CLOCK_SKEW"
    other = tmp_path / "other"
    other.mkdir()
    source = write(other, helm_status())
    link = tmp_path / "linked" / "helm_v5_paper.status.json"
    link.parent.mkdir()
    link.symlink_to(source)
    assert read_helm_status(link, now=NOW)["state"] == "UNAVAILABLE"


def test_config_requires_a_status_file_name(tmp_path):
    base = {key: value for key, value in env_for(tmp_path).items()}
    assert Settings.from_env({**base, "V5_HELM_STATUS_FILE": str(tmp_path / "helm_v5_paper.status.json")}).helm_status_file is not None
    with pytest.raises(ConfigurationError):
        Settings.from_env({**base, "V5_HELM_STATUS_FILE": "relative/helm_v5_paper.status.json"})
    with pytest.raises(ConfigurationError):
        Settings.from_env({**base, "V5_HELM_STATUS_FILE": str(tmp_path / "helm.json")})


def env_for(tmp_path):
    settings = make_settings(tmp_path)
    return {
        "V5_RUNTIME_ROOT": str(settings.runtime_root),
        "V5_DASHBOARD_TOKEN_FILE": str(settings.dashboard_token_file),
        "V5_DASHBOARD_ORIGIN": settings.dashboard_origin,
        "V5_OBSERVATION_BASE_URL": settings.observation_base_url,
        "V5_OBSERVATION_TOKEN_FILE": str(settings.observation_read_token_file),
        "V5_ADVISOR_CONTROL_BASE_URL": settings.advisor_control_base_url,
        "V5_ADVISORY_REQUEST_TOKEN_FILE": str(settings.advisor_request_token_file),
    }


@pytest.mark.parametrize("bound", [False, True])
def test_route_requires_sign_in_and_reports_unbound(tmp_path, bound):
    settings = make_settings(tmp_path)
    if bound:
        settings = replace(settings, helm_status_file=write(tmp_path, helm_status()))
    app = create_app(settings=settings, upstream=NoNetworkUpstream(), static_dir=tmp_path / "dist", clock=lambda: int(NOW * 1000))
    with TestClient(app) as client:
        assert client.get("/api/v5/helm").status_code == 401
        assert client.post("/api/v5/auth/login", json={"token": TOKEN}, headers={"Origin": ORIGIN}).status_code == 200
        response = client.get("/api/v5/helm")
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
        assert response.json()["state"] == ("FRESH" if bound else "UNBOUND")
        assert client.post("/api/v5/helm", headers={"Origin": ORIGIN}).status_code == 405


def test_path_like_and_out_of_range_values_are_withheld_and_counted(tmp_path):
    value = helm_status(failure="/home/hummingbot/data/private failed")
    info = value["controllers"][0]["custom_info"]["symbols"]["BNB-USDC"]
    info["last_decision"] = {"command_id": "x", "token": "secret", "path": "/home/hummingbot/data/private", "reason": "/home/hummingbot/data/private", "at": NOW}
    info["bag"]["held_amount"] = True
    info["bag"]["breakeven_price"] = "1e999"
    value["helm"]["mandate"]["valid_until_ms"] = 999999999999999999
    result = read_helm_status(write(tmp_path, value), now=NOW)
    status = result["status"]
    symbol = status["symbols"][0]
    assert symbol["last_decision"] == {"at": NOW, "reason": None}
    assert symbol["bag"] == {"held_amount": None, "breakeven_price": None}
    assert status["mandate"]["valid_until_ms"] is None
    assert status["failure"] is None and status["failure_reported"] is True
    assert status["withheld"] == 5
    text = json.dumps(result)
    assert "secret" not in text and "/home/hummingbot" not in text and "command_id" not in text


def test_native_owner_detail_reasons_are_shown_not_withheld(tmp_path):
    # The native runtime builds "<owner>: <detail>" (component_paper_runtime); a no-space code check dropped every one.
    reasons = ["modular_spot_helm_v5_paper: native_candles_unavailable", "fresh_books_required:BNB-USDC"]
    status = read_helm_status(write(tmp_path, helm_status(ready=False, reasons=reasons)), now=NOW)["status"]
    assert status["reasons"] == reasons and status["withheld"] == 0


def test_invalid_reasons_are_still_withheld_and_counted(tmp_path):
    reasons = ["runtime_stopped", "/home/hummingbot/data/private: failed", "x" * 257, 7]
    status = read_helm_status(write(tmp_path, helm_status(reasons=reasons)), now=NOW)["status"]
    assert status["reasons"] == ["runtime_stopped"] and status["withheld"] == 3


def test_mandate_publishes_the_effective_end_when_the_runtime_does(tmp_path):
    # effective_until_ms is the earliest of mandate, authorization and eligibility ends (native_helm_observation).
    value = helm_status()
    value["helm"]["mandate"].update(effective_until_ms=1796000000000, authorization_valid_until_ms=1796000000000)
    status = read_helm_status(write(tmp_path, value), now=NOW)["status"]
    assert status["mandate"]["effective_until_ms"] == 1796000000000
    assert status["mandate"]["valid_until_ms"] == 1796496650500 and status["withheld"] == 0


def test_mandate_effective_end_is_unknown_when_not_published_and_withheld_when_invalid(tmp_path):
    status = read_helm_status(write(tmp_path, helm_status()), now=NOW)["status"]
    assert status["mandate"]["effective_until_ms"] is None and status["withheld"] == 0
    value = helm_status()
    value["helm"]["mandate"]["effective_until_ms"] = 999999999999999999
    status = read_helm_status(write(tmp_path, value), now=NOW)["status"]
    assert status["mandate"]["effective_until_ms"] is None and status["withheld"] == 1


@pytest.mark.parametrize("generated", [-1e300, 1e300, 0, "1793929890"])
def test_generated_time_must_be_a_real_epoch(tmp_path, generated):
    result = read_helm_status(write(tmp_path, helm_status(generated_at=generated)), now=NOW)
    assert (result["state"], result["status"]) == ("UNAVAILABLE", None)


def test_unpublished_blocks_stay_unknown_and_rejections_sort_newest_first(tmp_path):
    value = helm_status()
    for name in ("control_rejections", "operator_entry_paused", "entries_held"):
        value["helm"].pop(name)
    status = read_helm_status(write(tmp_path, value), now=NOW)["status"]
    assert status["control_rejections"] is None
    assert status["operator_entry_paused"] is None and status["entries_held"] is None
    value = helm_status()
    value["helm"]["control_rejections"]["recent"] = [{"action": "a", "at_ms": 1000}, {"action": "b", "at_ms": 3000}, {"action": "c", "at_ms": 2000}]
    recent = read_helm_status(write(tmp_path, value), now=NOW)["status"]["control_rejections"]["recent"]
    assert [row["action"] for row in recent] == ["b", "c", "a"]


def test_helm_long_exact_decimals_are_shown_not_withheld(tmp_path):
    value = helm_status()
    value["helm"]["native_risk"]["daily_loss_use"] = "13.71580913935440000000000000"
    status = read_helm_status(write(tmp_path, value), now=NOW)["status"]
    assert status["risk"]["daily_loss_use"] == "13.71580913935440000000000000"
    assert status["withheld"] == 0
    value["helm"]["native_risk"]["daily_loss_use"] = "1." + "0" * 31
    assert read_helm_status(write(tmp_path, value), now=NOW)["status"]["withheld"] == 1


def test_helm_exponent_dust_keeps_both_amounts_and_breakevens(tmp_path):
    value = helm_status()
    value["controllers"][0]["custom_info"]["symbols"] = {
        "BTC-USDC": {"bag": {"held_amount": "9E-9", "breakeven_price": "98765.4321"}},
        "ETH-USDC": {"bag": {"held_amount": "3E-7", "breakeven_price": "3210.98"}},
    }

    status = read_helm_status(write(tmp_path, value), now=NOW)["status"]

    assert {row["pair"]: row["bag"] for row in status["symbols"]} == {
        "BTC-USDC": {"held_amount": "0.000000009", "breakeven_price": "98765.4321"},
        "ETH-USDC": {"held_amount": "0.0000003", "breakeven_price": "3210.98"},
    }
    assert status["withheld"] == 0


@pytest.mark.parametrize(("held", "breakeven", "expected"), [
    ("1E+3", "4E-5", {"held_amount": "1000", "breakeven_price": "0.00004"}),
    ("1.5E-8", "100", {"held_amount": "0.000000015", "breakeven_price": "100"}),
    ("0E-10", "0E-10", {"held_amount": "0.0000000000", "breakeven_price": "0.0000000000"}),
])
def test_helm_bag_projects_exact_valid_pairs(tmp_path, held, breakeven, expected):
    value = helm_status()
    value["controllers"][0]["custom_info"]["symbols"]["BNB-USDC"]["bag"] = {
        "held_amount": held, "breakeven_price": breakeven,
    }

    status = read_helm_status(write(tmp_path, value), now=NOW)["status"]

    assert status["symbols"][0]["bag"] == expected
    assert status["withheld"] == 0


@pytest.mark.parametrize(("held", "breakeven", "withheld"), [
    ("1E+3", "-1E+3", 2),
    ("1E+3", "-1E-31", 2),
    ("1E+3", "0E-10", 2),
    ("-9E-9", "100", 2),
    ("0E-10", "4E-5", 2),
    ("-9E-9", None, 1),
    (None, "-1E+3", 1),
    ("-9E-9", "NaN", 2),
])
def test_helm_withholds_inconsistent_bag_values(tmp_path, held, breakeven, withheld):
    value = helm_status()
    value["controllers"][0]["custom_info"]["symbols"]["BNB-USDC"]["bag"] = {
        "held_amount": held, "breakeven_price": breakeven,
    }

    status = read_helm_status(write(tmp_path, value), now=NOW)["status"]

    assert status["symbols"][0]["bag"] == {"held_amount": None, "breakeven_price": None}
    assert status["withheld"] == withheld


@pytest.mark.parametrize(("published", "expected"), [
    ("1.25e+3", "1250"),
    ("3E-7", "0.0000003"),
    ("-1E-30", "-0." + "0" * 29 + "1"),
])
def test_helm_normalizes_bounded_exponents_exactly(tmp_path, published, expected):
    value = helm_status()
    value["helm"]["native_risk"]["daily_loss_use"] = published
    status = read_helm_status(write(tmp_path, value), now=NOW)["status"]
    assert status["risk"]["daily_loss_use"] == expected
    assert status["withheld"] == 0


@pytest.mark.parametrize("bad", [
    "NaN", "Infinity", "-Infinity", "1E", "1E--9", "1_2E-9", " 1E-9",
    "1E999999", "1E-999999", "0E+31", "1E18", "1.2E-30",
    "9" * 19 + "E-9", "1." + "9" * 31 + "E+1",
])
def test_helm_withholds_malformed_or_oversized_exponent_amounts(tmp_path, bad):
    value = helm_status()
    bag = value["controllers"][0]["custom_info"]["symbols"]["BNB-USDC"]["bag"]
    bag["held_amount"] = bad
    status = read_helm_status(write(tmp_path, value), now=NOW)["status"]
    assert status["symbols"][0]["bag"] == {"held_amount": None, "breakeven_price": None}
    assert status["withheld"] == 2


@pytest.mark.parametrize(("held", "breakeven", "projected", "withheld"), [
    ("1e-400", "1e-400", (None, None), 2),
    ("1e400", "1e400", (None, None), 2),
    ("0.10000000000000001", "4e-5", ("0.10000000000000001", "0.00004"), 0),
])
def test_helm_bag_projects_raw_json_decimals_before_any_float_conversion(tmp_path, held, breakeven, projected, withheld):
    value = helm_status()
    value["controllers"][0]["custom_info"]["symbols"]["BNB-USDC"]["bag"] = {
        "held_amount": "RAW_HELD", "breakeven_price": "RAW_BREAKEVEN",
    }
    path = tmp_path / "helm_v5_paper.status.json"
    path.write_text(json.dumps(value).replace('"RAW_HELD"', held).replace('"RAW_BREAKEVEN"', breakeven))

    read = read_helm_status(path, now=NOW)

    assert read["state"] == "FRESH"
    assert read["status"]["symbols"][0]["bag"] == dict(zip(("held_amount", "breakeven_price"), projected))
    assert read["status"]["withheld"] == withheld


def test_helm_preserves_explicitly_empty_bag_list_and_missing_bag(tmp_path):
    value = helm_status()
    value["controllers"][0]["custom_info"]["symbols"] = {
        "BNB-USDC": {"bag": []},
        "ETH-USDC": {},
        "SOL-USDC": {"bag": ["unexpected"]},
    }

    status = read_helm_status(write(tmp_path, value), now=NOW)["status"]

    assert [row["bag"] for row in status["symbols"]] == [
        [], None, {"held_amount": None, "breakeven_price": None},
    ]
    assert status["withheld"] == 1


def signal():
    return {
        "at": NOW - 11.25,
        "candle_open": int(NOW - 60),
        "close": "643.123456789012345678901234567890",
        "rsi": "41.200000000000000000000000000001",
        "previous_rsi": "28.999999999999999999999999999999",
        "rsi_length": 17,
        "oversold": "29",
        "atr_fraction": "0.001234567890123456789012345678",
        "atr_length": 14,
        "min_atr_fraction": ".0002",
        "max_atr_fraction": ".01",
        "decision": {"enter": True, "reason": "rsi_rebound"},
    }


def with_signal(value):
    payload = helm_status()
    payload["controllers"][0]["custom_info"]["symbols"]["BNB-USDC"]["signal"] = value
    return payload


def test_unpublished_signal_is_null(tmp_path):
    status = read_helm_status(write(tmp_path, helm_status()), now=NOW)["status"]
    assert status["symbols"][0]["signal"] is None
    assert status["withheld"] == 0


def test_signal_projects_exact_owner_fields_and_omits_unknown_fields(tmp_path):
    published = signal()
    published["private_path"] = "/private/engine"
    published["decision"]["command_id"] = "not-for-the-browser"
    status = read_helm_status(write(tmp_path, with_signal(published)), now=NOW)["status"]
    assert status["symbols"][0]["signal"] == signal()
    assert status["withheld"] == 0


@pytest.mark.parametrize("field,bad", [
    ("at", True), ("at", "1793929889"), ("at", -1), ("at", 1e300),
    ("candle_open", True), ("candle_open", NOW - 60.5), ("candle_open", 1e300),
    ("close", True), ("close", 643.1), ("close", "1e3"), ("close", "-1"),
    ("close", "1." + "0" * 31), ("close", "1" * 19),
    ("rsi", True), ("rsi", "-0.1"), ("rsi", "100.000000000000000000000000000001"),
    ("previous_rsi", {}), ("previous_rsi", "-1"), ("previous_rsi", "101"),
    ("rsi_length", True), ("rsi_length", "17"), ("rsi_length", 17.5), ("rsi_length", 0), ("rsi_length", 2**53),
    ("oversold", "101"), ("oversold", "-1"), ("oversold", "/private/engine"),
    ("atr_fraction", False), ("atr_fraction", "-0.1"), ("atr_fraction", "0." + "1" * 31),
    ("atr_length", True), ("atr_length", "14"), ("atr_length", -1), ("atr_length", 2**53),
    ("min_atr_fraction", []), ("min_atr_fraction", "-0.1"), ("min_atr_fraction", "." + "1" * 31),
    ("max_atr_fraction", {}), ("max_atr_fraction", "-1"), ("max_atr_fraction", "1e999"),
    ("decision", []), ("decision", "rsi_rebound"),
])
def test_malformed_signal_fields_are_withheld_and_counted(tmp_path, field, bad):
    published = signal()
    published[field] = bad
    status = read_helm_status(write(tmp_path, with_signal(published)), now=NOW)["status"]
    expected = signal()
    expected[field] = None
    assert status["symbols"][0]["signal"] == expected
    assert status["withheld"] == 1


@pytest.mark.parametrize("field,bad", [("enter", "true"), ("enter", 1), ("reason", "/private/engine"), ("reason", "x" * 97)])
def test_malformed_signal_decision_fields_are_withheld_and_counted(tmp_path, field, bad):
    published = signal()
    published["decision"][field] = bad
    status = read_helm_status(write(tmp_path, with_signal(published)), now=NOW)["status"]
    expected = signal()
    expected["decision"][field] = None
    assert status["symbols"][0]["signal"] == expected
    assert status["withheld"] == 1


@pytest.mark.parametrize("bad", [[], False, "private", 1])
def test_malformed_signal_object_is_withheld_and_counted(tmp_path, bad):
    status = read_helm_status(write(tmp_path, with_signal(bad)), now=NOW)["status"]
    assert status["symbols"][0]["signal"] is None
    assert status["withheld"] == 1


def test_nullable_and_missing_signal_fields_stay_unknown_without_counting(tmp_path):
    published = signal()
    for field in ("atr_fraction", "min_atr_fraction", "max_atr_fraction"):
        published[field] = None
    status = read_helm_status(write(tmp_path, with_signal(published)), now=NOW)["status"]
    assert status["symbols"][0]["signal"] == published
    assert status["withheld"] == 0
    status = read_helm_status(write(tmp_path, with_signal({})), now=NOW)["status"]
    assert status["symbols"][0]["signal"] == dict.fromkeys(signal())
    assert status["withheld"] == 0


def _executor(identifier, pair, status, close_type, opened, **extra):
    """A trimmed position executor as the native report publishes it (2026-12-11 r6): strings for money, floats for time."""
    return {
        "id": identifier, "status": status, "close_type": close_type, "timestamp": opened, "close_timestamp": extra.pop("closed", None),
        "is_active": status == 2, "filled_amount_quote": extra.pop("filled", "0"), "cum_fees_quote": extra.pop("fees", "0"),
        "net_pnl_quote": extra.pop("pnl", "0"),
        "config": {"trading_pair": pair, "amount": "0.226809", "entry_price": "439.58"},
        "custom_info": {"entry_lifecycle": {"state": extra.pop("lifecycle", "managing_fill"), **extra.pop("entry", {})}},
    }


def test_unknown_signal_policy_and_malformed_inputs_are_not_rules(tmp_path):
    payload = with_signal({**signal(), 'policy': ['breakout'], 'turn': True})
    status = read_helm_status(write(tmp_path, payload), now=NOW)['status']
    assert status['symbols'][0]['signal'].get('policy') is None
    assert 'turn' not in status['symbols'][0]['signal']
    assert status['withheld'] == 1
    payload = with_signal({**signal(), 'policy': 'rsi_turn', 'turn': 1, 'score': True, 'minimum_score': -1})
    status = read_helm_status(write(tmp_path, payload), now=NOW)['status']
    assert status['withheld'] == 3
    assert all(status['symbols'][0]['signal'][field] is None for field in ('turn', 'score', 'minimum_score'))


def test_missing_or_unreadable_executor_evidence_is_not_an_empty_position(tmp_path):
    controller = 'modular_spot_helm_v5_paper'
    for reports in ({}, {controller: {'executors': [None]}}, {controller: {'executors': [{'is_active': 1}]}}):
        result = read_helm_status(write(tmp_path, helm_status(native_reports=reports)), now=NOW)
        assert result['status']['symbols'][0]['active_amounts'] is None
    result = read_helm_status(write(tmp_path, helm_status(native_reports={controller: {'executors': []}})), now=NOW)
    assert result['status']['symbols'][0]['active_amounts'] == []


def test_active_tranches_are_not_the_recovery_bag_or_recent_history(tmp_path):
    def tranche(identifier, state, remaining):
        row = _executor(identifier, 'BNB-USDC', state, None, NOW - 100)
        row['custom_info']['remaining_position_amount_base'] = remaining
        return row

    rows = [tranche('first', 2, '0.002155030'), tranche('second', 2, '0.000702488'),
            tranche('missing', 2, None), tranche('bad', 2, '-1')]
    rows.extend(_executor(str(index), 'BNB-USDC', 4, 10, NOW - index) for index in range(41))
    reports = {'modular_spot_helm_v5_paper': {'executors': rows}, 'other': {'executors': [tranche('other', 2, '3')]}}
    projected = read_helm_status(write(tmp_path, helm_status(native_reports=reports)), now=NOW)['status']
    assert projected['symbols'][0]['active_amounts'] == ['0.002155030', '0.000702488', None, None]
    assert projected['symbols'][0]['bag']['held_amount'] == '0'
    assert len(projected['executors']['rows']) == 40


@pytest.mark.parametrize('fields', [
    {'policy': 'breakout', 'breakout': True, 'trend_up': False, 'require_uptrend': True},
    {'policy': 'rsi_turn', 'turn': False, 'score': 0, 'minimum_score': 3},
    {'policy': 'rsi_rebound'},
])
def test_policy_specific_signal_evidence(tmp_path, fields):
    payload = with_signal({**signal(), **fields})
    result = read_helm_status(write(tmp_path, payload), now=NOW)['status']['symbols'][0]['signal']
    assert result == {**signal(), **fields}


def test_executors_project_entries_exits_and_the_three_unfilled_bids(tmp_path):
    reports = {"modular_spot_helm_v5_paper": {"executors": [
        _executor("a" * 64, "BNB-USDC", 4, 4, 1796994361.0012329, closed=1796994662.615883, lifecycle="ended_no_fill"),
        _executor("b" * 64, "SOL-USDC", 2, None, 1796992682.0564346, filled="41.40374739", fees="0.033122997912", pnl="-0.7054730079120000000000000001"),
        _executor("c" * 64, "ETH-USDC", 4, 10, 1796975702.079954, closed=1796976005.1455355, lifecycle="held_residual", fees="0.0008001847632", pnl="-0.0008001847632"),
        _executor("d" * 64, "XRP-USDC", 4, 99, 1796975581.4277203, closed=1796975883.1294084),
    ]}}
    result = read_helm_status(write(tmp_path, helm_status(native_reports=reports)), now=NOW)
    executors = result["status"]["executors"]
    assert executors["total"] == 4
    newest, active, residual, unknown = executors["rows"]
    # Newest first by the runtime's own open time.
    assert [row["pair"] for row in executors["rows"]] == ["BNB-USDC", "SOL-USDC", "ETH-USDC", "XRP-USDC"]
    assert (newest["state"], newest["close_type"], newest["lifecycle"]) == ("TERMINATED", "EXPIRED", "ended_no_fill")
    assert newest["opened_at"] == pytest.approx(1796994361.0012329) and newest["closed_at"] == pytest.approx(1796994662.615883)
    assert (newest["entry_price"], newest["amount"], newest["filled_quote"]) == ("439.58", "0.226809", "0")
    assert (active["state"], active["close_type"], active["active"], active["pnl"]) == ("RUNNING", None, True, "-0.7054730079120000000000000001")
    assert active["fees"] == "0.033122997912" and active["filled_quote"] == "41.40374739"
    assert residual["close_type"] == "POSITION_HOLD"
    # An enum number this table does not know is shown as its own digits, not guessed.
    assert unknown["close_type"] == "99"
    assert result["status"]["withheld"] == 0


def test_executor_list_is_bounded_and_hostile_values_are_withheld(tmp_path):
    many = [_executor(f"{index:064x}", "BNB-USDC", 4, 4, 1796900000.0 + index) for index in range(60)]
    many[0]["config"]["entry_price"] = "../../etc/passwd"
    many[1]["close_type"] = True
    result = read_helm_status(write(tmp_path, helm_status(native_reports={"c": {"executors": many}})), now=NOW)
    executors = result["status"]["executors"]
    assert executors["total"] == 60 and len(executors["rows"]) == 40
    assert executors["rows"][0]["opened_at"] > executors["rows"][-1]["opened_at"]
    shown = read_helm_status(write(tmp_path, helm_status(native_reports={"c": {"executors": many[:2]}})), now=NOW)["status"]
    assert shown["withheld"] == 2
    rows = {row["id"]: row for row in shown["executors"]["rows"]}
    assert rows[f"{0:064x}"]["entry_price"] is None and rows[f"{1:064x}"]["close_type"] is None
    assert "passwd" not in json.dumps(shown)
    assert read_helm_status(write(tmp_path, helm_status()), now=NOW)["status"]["executors"] is None


def test_decision_inputs_pass_through_as_short_codes(tmp_path):
    info = {
        "recipe_version": "helm_v5_dca_trailing_bag_v1",
        "symbols": {},
        "admission": {"admitted": ["h" * 64], "denied": [], "execution_capable": True, "reasons": [], "target_sha256": "t" * 64},
        "target": {"requested_quote": "99.99991788632", "sha256": "t" * 64, "status": "PROPOSAL_ONLY"},
        "grants": {"baseline": 11, "helm": 0},
        "portfolio": {"candidate_holds": {}, "denied": [], "denied_reasons": ["pair_cap", "no cash"], "hold": None, "reason": "admitted"},
        "identity_hold": None, "helm_fault": None, "fault": None,
        "recovery": {"fault": None, "quarantined_orders": 0, "row_holds": 0},
    }
    value = helm_status()
    value["controllers"][0]["custom_info"] = info
    inputs = read_helm_status(write(tmp_path, value), now=NOW)["status"]["inputs"]
    assert inputs["missing"] == []
    assert inputs["admission"] == {"execution_capable": True, "admitted": 1, "denied": 0, "reasons": [], "target_sha256": "t" * 64}
    assert inputs["target"] == {"status": "PROPOSAL_ONLY", "sha256": "t" * 64, "requested_quote": "99.99991788632"}
    assert inputs["grants"] == {"baseline": 11, "helm": 0, "unavailable": None}
    assert inputs["portfolio"] == {"reason": "admitted", "hold": None, "denied_reasons": ["pair_cap", "no cash"]}
    assert (inputs["identity_hold"], inputs["helm_fault"], inputs["fault"]) == (None, None, None)
    assert inputs["recovery"] == {"fault": None, "row_holds": 0, "quarantined_orders": 0}
    # A field the controller never published is named, so "none" and "not published" stay different.
    del info["helm_fault"], info["recovery"]
    info["identity_hold"] = "wrong_wallet"
    again = read_helm_status(write(tmp_path, value), now=NOW)["status"]["inputs"]
    assert again["missing"] == ["helm_fault", "recovery"] and again["identity_hold"] == "wrong_wallet" and again["recovery"] is None


def test_boot_id_is_projected_for_the_money_ledger(tmp_path):
    status = read_helm_status(write(tmp_path, helm_status(process_boot_id="495dcb3c25a31d10e8ddd80de1f1e1d8")), now=NOW)["status"]
    assert status["boot_id"] == "495dcb3c25a31d10e8ddd80de1f1e1d8"
    assert read_helm_status(write(tmp_path, helm_status()), now=NOW)["status"]["boot_id"] is None


def test_risk_projects_drawdown_use_and_limit_fractions_when_published(tmp_path):
    base = helm_status()
    risk = {"reason": "risk_clear", "latched": False, "daily_loss_use": "1.742926266853600000000000000", "drawdown_use": "6.182715393560000000000000000", "risk_reference_quote": "200000", "unit": "USDC"}
    base["helm"]["native_risk"] = risk
    shown = read_helm_status(write(tmp_path, base), now=NOW)["status"]["risk"]
    assert shown["drawdown_use"] == "6.182715393560000000000000000" and shown["daily_loss_use"] == "1.742926266853600000000000000"
    # Not published today: nothing is made up.
    assert shown["max_daily_loss_fraction"] is None and shown["max_drawdown_fraction"] is None and shown["configured_limits"] is None
    base["helm"]["native_risk"] = {**risk, "configured_limits": {"max_daily_loss_fraction": "0.99", "max_drawdown_fraction": "0.99"}}
    shown = read_helm_status(write(tmp_path, base), now=NOW)["status"]["risk"]
    assert shown["configured_limits"] == {"max_daily_loss_fraction": "0.99", "max_drawdown_fraction": "0.99"}


def _projected(tmp_path, **fields):
    return read_helm_status(write(tmp_path, helm_status(**fields)), now=NOW)["status"]


def test_no_published_executor_list_is_not_a_published_zero(tmp_path):
    # Helm r6 publishes an empty native_reports map on shutdown: that is "no list", not "zero executors".
    assert _projected(tmp_path, native_reports={})["executors"] is None
    assert _projected(tmp_path, native_reports={"helm": {}})["executors"] is None
    assert _projected(tmp_path, native_reports={"helm": {"executors": "not a list"}})["executors"] is None
    # A list the owner did publish, even an empty one, is a published count.
    assert _projected(tmp_path, native_reports={"helm": {"executors": []}})["executors"] == {"total": 0, "published": 0, "returned": 0, "rows": [], "complete": True, "incomplete": []}


def test_the_newest_rows_are_kept_when_the_list_is_longer_than_any_cap_and_oldest_first(tmp_path):
    rows = [_executor(f"{index:064x}", "BNB-USDC", 4, 4, 1796000000.0 + index) for index in range(501)]
    executors = _projected(tmp_path, native_reports={"helm": {"executors": rows}})["executors"]
    assert executors["total"] == 501 and len(executors["rows"]) == 40
    assert executors["rows"][0]["opened_at"] == 1796000500.0 and executors["rows"][-1]["opened_at"] == 1796000461.0


def test_an_order_is_evidenced_only_by_an_order_id_a_submission_time_or_order_ids(tmp_path):
    expired = lambda ident, opened, **extra: _executor(ident, "BNB-USDC", 4, 4, opened, lifecycle="ended_no_fill", **extra)
    reports = {"helm": {"executors": [
        expired("a" * 64, 1796000004.0, entry={"order_id": "paper-1", "submission_timestamp": 1796000004.0}),
        expired("b" * 64, 1796000003.0),                                  # stopped before any order: no id, no submission
        expired("c" * 64, 1796000002.0, entry={"submission_timestamp": 1796000002.5}),
        {**expired("d" * 64, 1796000001.0), "custom_info": {}},         # the row says nothing about its entry
        {**expired("e" * 64, 1796000000.0), "custom_info": {"order_ids": ["paper-9"]}},
    ]}}
    rows = _projected(tmp_path, native_reports=reports)["executors"]["rows"]
    # No order field is no evidence either way: the owner publishes no "not submitted" state, so it is never False.
    assert [row["submitted"] for row in rows] == [True, None, True, None, True]


def test_the_owner_recovery_fault_text_is_accepted_bounded_and_made_safe(tmp_path):
    info = {"fault": None, "helm_fault": None, "identity_hold": None, "admission": None, "target": None, "grants": None,
            "portfolio": None, "recovery": {"fault": "recovery_persist_deferred:PermissionError:[Errno 13] denied: '/data/row.db'", "row_holds": 0, "quarantined_orders": 0}}
    value = helm_status()
    value["controllers"][0]["custom_info"] = info
    inputs = read_helm_status(write(tmp_path, value), now=NOW)["status"]["inputs"]
    assert inputs["recovery"]["fault"] == "recovery_persist_deferred:PermissionError:[Errno 13] denied: '/data/row.db'"
    assert inputs["unreadable"] == []
    info["recovery"]["fault"] = "x:Err:<script>alert(1)</script>\u0000 " + "y" * 400
    shown = read_helm_status(write(tmp_path, value), now=NOW)["status"]["inputs"]["recovery"]["fault"]
    assert len(shown) == 300 and "<" not in shown and "\x00" not in shown and shown.startswith("x:Err:?script?alert(1)?")


def test_a_fault_that_cannot_be_read_is_named_never_dropped(tmp_path):
    info = {"fault": {"nested": "object"}, "helm_fault": "", "identity_hold": None, "recovery": {"fault": 7, "row_holds": 0, "quarantined_orders": 0}}
    value = helm_status()
    value["controllers"][0]["custom_info"] = info
    inputs = read_helm_status(write(tmp_path, value), now=NOW)["status"]["inputs"]
    assert inputs["fault"] is None and inputs["recovery"]["fault"] is None
    assert inputs["unreadable"] == ["fault", "recovery.fault"]  # an empty text is no fault; an object or number is an unreadable one


# ---------------------------------------------------------------- round 2 (condor #168 at c5b4238d)


def test_round2_item3_an_omitted_recovery_fault_is_not_published_and_a_malformed_block_is_unreadable(tmp_path):
    def inputs(recovery):
        value = helm_status()
        value["controllers"][0]["custom_info"] = {"fault": None, "helm_fault": None, "identity_hold": None, "recovery": recovery}
        return read_helm_status(write(tmp_path, value), now=NOW)["status"]["inputs"]

    omitted = inputs({"row_holds": 0, "quarantined_orders": 0})
    assert "recovery.fault" in omitted["missing"] and omitted["recovery"]["fault"] is None
    explicit = inputs({"fault": None, "row_holds": 0, "quarantined_orders": 0})
    assert "recovery.fault" not in explicit["missing"] and "recovery" not in explicit["unreadable"]
    malformed = inputs("unreadable")
    assert malformed["recovery"] is None and "recovery" in malformed["unreadable"] and "recovery" not in malformed["missing"]
    for name in ("admission", "target", "grants", "portfolio"):
        value = helm_status()
        value["controllers"][0]["custom_info"] = {name: ["not", "an", "object"]}
        assert name in read_helm_status(write(tmp_path, value), now=NOW)["status"]["inputs"]["unreadable"]


def test_round2_item4_a_null_row_or_a_report_without_a_list_is_never_a_confirmed_zero(tmp_path):
    null_row = _projected(tmp_path, native_reports={"a": {"executors": [None]}})["executors"]
    assert null_row["total"] == 0 and null_row["complete"] is False and "row_not_an_object" in null_row["incomplete"]
    no_list = _projected(tmp_path, native_reports={"a": {"executors": []}, "b": {}})["executors"]
    assert no_list["total"] == 0 and no_list["complete"] is False and "report_without_list" in no_list["incomplete"]
    clean = _projected(tmp_path, native_reports={"a": {"executors": []}})["executors"]
    assert clean == {"total": 0, "published": 0, "returned": 0, "rows": [], "complete": True, "incomplete": []}


def test_round2_item4_the_newest_executor_of_a_fifth_report_is_kept(tmp_path):
    reports = {f"r{index}": {"executors": [_executor(f"{index:064x}", "BNB-USDC", 4, 4, 1796000000.0 + index)]} for index in range(5)}
    rows = _projected(tmp_path, native_reports=reports)["executors"]["rows"]
    assert rows[0]["id"] == f"{4:064x}" and rows[0]["opened_at"] == 1796000004.0 and len(rows) == 5


def test_round2_item5_only_a_valid_order_id_or_a_submission_time_counts_as_submitted(tmp_path):
    def row(ident, opened, info, **entry):
        base = _executor(ident, "BNB-USDC", 4, 4, opened, lifecycle="ended_no_fill", entry=entry)
        base["custom_info"] = {**base["custom_info"], **info}
        return base
    rows = [
        row("a" * 64, 1796000005.0, {}),                             # no order fields at all
        row("b" * 64, 1796000004.0, {"order_ids": [None]}),          # a null id is not evidence
        row("c" * 64, 1796000003.0, {"order_ids": [""]}),
        row("d" * 64, 1796000002.0, {"order_ids": [{"id": 1}]}),
        row("e" * 64, 1796000001.0, {"order_ids": ["paper-1"]}),     # a valid id is
        row("f" * 64, 1796000000.0, {}, submitted=False),            # an explicit owner "not submitted" state is
    ]
    shown = _projected(tmp_path, native_reports={"a": {"executors": rows}})["executors"]["rows"]
    assert [item["submitted"] for item in shown] == [None, None, None, None, True, False]


def test_round2_item9_numeric_loss_limit_fractions_are_projected(tmp_path):
    risk = {"daily_loss_use": 0, "drawdown_use": "1.5", "risk_reference_quote": 200000, "reason": "ok", "latched": False, "unit": "USDC",
            "max_daily_loss_fraction": 0.5, "max_drawdown_fraction": 0, "configured_limits": {"max_daily_loss_fraction": 1, "max_drawdown_fraction": "0.99"}}
    base = helm_status()
    base["helm"]["native_risk"] = risk
    shown = read_helm_status(write(tmp_path, base), now=NOW)["status"]["risk"]
    assert shown["max_daily_loss_fraction"] == "0.5" and shown["max_drawdown_fraction"] == "0"
    assert shown["configured_limits"] == {"max_daily_loss_fraction": "1", "max_drawdown_fraction": "0.99"}
    base["helm"]["native_risk"] = {**risk, "max_daily_loss_fraction": -0.5, "max_drawdown_fraction": True}
    hostile = read_helm_status(write(tmp_path, base), now=NOW)["status"]["risk"]
    assert hostile["max_daily_loss_fraction"] is None and hostile["max_drawdown_fraction"] is None


# ---------------------------------------------------------------- bid evidence: the basis behind `submitted`


def test_submitted_basis_names_the_rule_and_shows_only_published_values(tmp_path):
    def row(ident, opened, info, **entry):
        base = _executor(ident, "BNB-USDC", 4, 4, opened, lifecycle="ended_no_fill", entry=entry)
        base["custom_info"] = {**base["custom_info"], **info}
        return base
    rows = [
        row("a" * 64, 1796000010.0, {}, order_id="paper-7", submission_timestamp=1796000001.5),  # the order id wins; the time is kept too
        row("b" * 64, 1796000009.0, {"order_ids": ["listed-1"]}, submission_timestamp=1796000002.0),  # time decides; the listed id is shown
        row("c" * 64, 1796000008.0, {"order_ids": ["listed-2", "listed-3"]}),  # the first valid id of the list
        row("d" * 64, 1796000007.0, {"order_ids": [None, "", {"id": 1}, "second-ok"]}),  # invalid entries are skipped
        row("e" * 64, 1796000006.0, {}, submitted=True),  # only the owner's flag
        row("f" * 64, 1796000005.0, {}, submitted=False),  # the flag says no bid
        row("0" * 64, 1796000004.0, {"order_ids": []}),  # an empty list is no evidence
        row("1" * 64, 1796000003.0, {"order_ids": [None, "", {"id": 1}]}),  # an invalid id is no evidence
        row("2" * 64, 1796000002.0, {}, order_id="bad id/with slash"),  # an invalid order id is no evidence
        row("3" * 64, 1796000001.0, {}, submitted=False, order_id="paper-9"),  # the flag overrides: nothing is shown
    ]
    shown = _projected(tmp_path, native_reports={"a": {"executors": rows}})["executors"]["rows"]
    def b(basis, order_id=None, listed=None, at=None, id_bad=False, at_bad=False):
        return {"basis": basis, "order_id": order_id, "order_id_unusable": id_bad, "listed_order_id": listed,
                "submitted_at": at, "submitted_at_unusable": at_bad}
    assert [item["submitted_basis"] for item in shown] == [
        b("order_id", "paper-7", at=1796000001.5),
        b("submission_time", listed="listed-1", at=1796000002.0),  # the listed id stays the list's own, not the lifecycle's
        b("order_ids", listed="listed-2"),
        b("order_ids", listed="second-ok"),
        b("flag"),
        b("flag"),
        b(None),
        b(None),
        b(None, id_bad=True),  # published but unusable is not "not published"
        b("flag"),
    ]
    assert [item["submitted"] for item in shown] == [True, True, True, True, True, False, None, None, None, False]


def test_submitted_basis_is_additive_and_agrees_with_submitted():
    from condor.v5.helm import _submission, _submitted

    for info, lifecycle in (({}, {}), ({"order_ids": ["x"]}, {}), ({}, {"submitted": False}), ({}, {"submission_timestamp": 1796000000})):
        assert _submission(info, lifecycle)[0] == _submitted(info, lifecycle)


def test_review_179_a_listed_id_is_never_joined_to_the_lifecycle_time(tmp_path):
    """Astra #179 finding 1: order_ids mixes entry and exit orders, so its id is not the bid placed at that time."""
    rows = [_executor("a" * 64, "BNB-USDC", 4, 4, 1796000010.0, lifecycle="ended_no_fill", entry={"submission_timestamp": 1796000002})]
    rows[0]["custom_info"] = {**rows[0]["custom_info"], "order_ids": ["listed-1", "listed-2"]}
    basis = _projected(tmp_path, native_reports={"a": {"executors": rows}})["executors"]["rows"][0]["submitted_basis"]
    assert basis["order_id"] is None and basis["listed_order_id"] == "listed-1" and basis["submitted_at"] == 1796000002


def test_review_179_unusable_evidence_is_counted_and_named_not_called_unpublished(tmp_path):
    """Astra #179 finding 2: a rejected order id or time is unusable, counted as withheld, and is not 'not published'."""
    bad_id = _executor("a" * 64, "BNB-USDC", 4, 4, 1796000010.0, lifecycle="ended_no_fill",
                       entry={"order_id": "bad id/with slash", "submission_timestamp": 1796000002})
    bad_at = _executor("b" * 64, "BNB-USDC", 4, 4, 1796000009.0, lifecycle="ended_no_fill",
                       entry={"order_id": "paper-1", "submission_timestamp": "not a time"})
    good = _executor("c" * 64, "BNB-USDC", 4, 4, 1796000008.0, lifecycle="ended_no_fill",
                     entry={"order_id": "paper-2", "submission_timestamp": 1796000003})
    status = _projected(tmp_path, native_reports={"a": {"executors": [good]}})
    base_withheld = status["withheld"]
    status = _projected(tmp_path, native_reports={"a": {"executors": [bad_id, bad_at, good]}})
    first, second, _ = (row["submitted_basis"] for row in status["executors"]["rows"])
    assert first["order_id"] is None and first["order_id_unusable"] is True and first["submitted_at"] == 1796000002
    assert second["order_id"] == "paper-1" and second["submitted_at"] is None and second["submitted_at_unusable"] is True
    assert status["withheld"] == base_withheld + 2  # the rejected id and the rejected time, once each
