import json
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from condor.v5.app import create_app
from condor.v5.helm import _money
from condor.v5.money import DAY_MS
from condor.v5.money import MAX_ROWS, MoneyLedger, daily, helm_row, seconds_to_next_slot, v5_row
from test_v5_dashboard_bridge import ORIGIN, TOKEN, make_settings
from test_v5_paper_binding import NOW, status, write_status
from test_v5_paper_read_contract import envelope
from test_v5_helm_status import helm_status, write as write_helm

NOW_MS = int(NOW * 1000)
WALLET = {"equity_quote": "199318.98", "initial_funding_quote": "200000", "external_cash_flows_quote": "0", "unit": "USDC", "quote_asset": "USDC", "valuation_policy": "midpoint_fresh_book_only", "assets": []}
PROGRAM = {**envelope("accounting")["data"]["program"], "realized_pnl_quote": "114.13", "unrealized_pnl_quote": "-795.15", "fees_paid_quote": "23.11"}
ACCOUNTING = {**envelope("accounting")["data"], "program": PROGRAM, "controllers": {"modular_spot_meridian_v5_paper_bnb": {**PROGRAM, "realized_pnl_quote": "14.80", "unrealized_pnl_quote": "-77.86"}}}


def test_daily_equity_coverage_excludes_realized_only_slots():
    day = 1_792_800_000_000 // 86_400_000 * 86_400_000
    rows = [
        {"bot": "v5", "at_ms": day, "equity": "100", "realized": "1"},
        {"bot": "v5", "at_ms": day + 300_000, "realized": "2"},
        {"bot": "v5", "at_ms": day + 600_000, "equity": "103", "realized": "3"},
        {"bot": "v5", "at_ms": day + 900_000, "realized": "4"},
    ]
    [entry] = daily(rows)
    assert entry["valid"] == 4
    assert entry["equity_valid"] == 2
    assert (entry["equity_first_at_ms"], entry["equity_last_at_ms"]) == (day, day + 600_000)
    assert (entry["equity_start"], entry["equity_end"], entry["equity_change"]) == ("100", "103", "3")
    assert entry["realized_change"] == "3"


def test_daily_equity_endpoints_do_not_use_realized_only_boundary_rows():
    day = 1_792_800_000_000 // 86_400_000 * 86_400_000
    rows = [
        {"bot": "v5", "at_ms": day, "realized": "1"},
        {"bot": "v5", "at_ms": day + 300_000, "equity": "100", "realized": "2"},
        {"bot": "v5", "at_ms": day + 600_000, "equity": "103", "realized": "3"},
    ]
    [entry] = daily(rows)
    assert entry["first_at_ms"] == day
    assert entry["equity_first_at_ms"] == day + 300_000
    assert entry["equity_valid"] == 2
    assert entry["equity_change"] == "3"


def read(section, data, **changes):
    return {**envelope(section), "data": data, **changes}


@pytest.mark.parametrize('changed', [
    {'bot_id': 'other'}, {'snapshot_id': 'boot-a:8'}, {'generated_at_ms': NOW_MS + 1},
    {'snapshot_id': None}, {'bot_id': ''}, {'generated_at_ms': True},
])
def test_v5_row_rejects_mixed_owner_snapshots(changed):
    row = v5_row(read('wallet', WALLET), read('accounting', ACCOUNTING, **changed), NOW_MS - 50)
    assert row == {'bot': 'v5', 'at_ms': NOW_MS - 50, 'gap': 'wallet/accounting snapshot mismatch'}


def test_v5_row_keeps_owner_decimals_and_records_gaps():
    row = v5_row(read("wallet", WALLET), read("accounting", ACCOUNTING), NOW_MS)
    assert row["equity"] == "199318.98" and row["initial_funding"] == "200000"
    assert (row["realized"], row["unrealized"], row["fees"]) == ("114.13", "-795.15", "23.11")
    assert row["coins"] == {"BNB": {"realized": "14.80", "unrealized": "-77.86"}}
    gap = v5_row(read("wallet", WALLET, state="stale"), read("accounting", ACCOUNTING), NOW_MS)
    assert gap == {"bot": "v5", "at_ms": NOW_MS, "gap": "wallet: stale"}
    # The owner's own reason code stays with the state, so a degraded sample says why (live 2026-12-11: thin BNB book).
    why = v5_row(read("wallet", WALLET, state="degraded", reason="missing_fresh_marks:BNB"),
                 read("accounting", ACCOUNTING, state="degraded", reason="native_accounting_partial"), NOW_MS)
    assert why["gap"] == "wallet: degraded (missing_fresh_marks:BNB); accounting: degraded (native_accounting_partial)"
    # A reason that is not a plain code is dropped, never recorded as free text.
    odd = v5_row(read("wallet", WALLET, state="degraded", reason="<b>x</b> y"), read("accounting", ACCOUNTING), NOW_MS)
    assert odd["gap"] == "wallet: degraded"
    assert "equity" not in v5_row(None, None, NOW_MS)
    # A non-decimal owner value is unknown, never coerced.
    assert v5_row(read("wallet", {**WALLET, "equity_quote": "1e9"}), read("accounting", ACCOUNTING), NOW_MS)["equity"] is None


def test_helm_rows_say_why_there_is_no_money():
    assert helm_row({"state": "UNAVAILABLE", "reason": "HELM_STATUS_MISSING", "status": None}, NOW_MS)["gap"] == "HELM_STATUS_MISSING"
    assert helm_row({"state": "FRESH", "status": {"money": None}}, NOW_MS)["gap"] == "HELM_MONEY_NOT_PUBLISHED"
    row = helm_row({"state": "FRESH", "status": {"money": {"realized": "1.5", "unrealized": "-2"}}}, NOW_MS)
    assert (row["realized"], row["unrealized"], "gap" in row) == ("1.5", "-2", False)


def test_helm_money_sums_every_controller_or_is_unknown():
    ok = lambda realized, unrealized: {"performance": {"pnl_available": True, "realized_pnl_quote": realized, "unrealized_pnl_quote": unrealized}}  # noqa: E731
    reports = {"a": ok("0.1", "-1.25"), "b": ok("0.2", "0")}
    assert _money({"native_reports": reports}) == {"realized": "0.30000000", "unrealized": "-1.25000000"}
    reports["b"]["performance"]["unrealized_pnl_quote"] = "nan"
    assert _money({"native_reports": reports}) == {"realized": "0.30000000", "unrealized": None}
    # A partial set of controllers is never Helm's total.
    assert _money({"native_reports": {"a": ok("0.1", "-1")}, "unavailable_controller_ids": ["b"]}) is None
    unavailable = {"a": {"performance": {"pnl_available": False, "realized_pnl_quote": "0.1", "unrealized_pnl_quote": "-1"}}}
    assert _money({"native_reports": unavailable}) == {"realized": None, "unrealized": None}
    assert _money({"native_reports": {str(i): ok("1", "1") for i in range(17)}}) is None
    assert _money({"native_reports": {}}) is None and _money({}) is None


def test_ledger_appends_skips_torn_lines_and_trims(tmp_path):
    ledger = MoneyLedger(tmp_path)
    ledger.append([{"bot": "v5", "at_ms": 1}, {"bot": "helm", "at_ms": 2}])
    with open(ledger.path, "a") as handle:
        handle.write('{"bot": "v5", "at_')  # torn tail from a crash
    assert [row["at_ms"] for row in ledger.read(0)] == [1, 2]
    ledger.append([{"bot": "v5", "at_ms": 3}])  # the next row starts on its own line, not inside the torn one
    assert [row["at_ms"] for row in ledger.read(0)] == [1, 2, 3]
    assert [row["at_ms"] for row in ledger.read(2)] == [2, 3]
    ledger.path.write_text("".join(json.dumps({"bot": "v5", "at_ms": i, "pad": "x" * 600}) + "\n" for i in range(MAX_ROWS + 5)))
    ledger.append([{"bot": "v5", "at_ms": MAX_ROWS + 5}])
    rows = ledger.read(0)
    assert len(rows) == MAX_ROWS and rows[-1]["at_ms"] == MAX_ROWS + 5


HOUR = 3_600_000


def test_daily_counts_distinct_slots_from_every_sample():
    day = NOW_MS // 86_400_000 * 86_400_000
    rows = [
        {"bot": "v5", "at_ms": day + 8 * HOUR, "equity": "100", "realized": "1"},
        {"bot": "v5", "at_ms": day + 8 * HOUR + 300_000, "gap": "wallet: stale"},
        {"bot": "v5", "at_ms": day + 8 * HOUR + 55 * 60_000, "equity": "110", "realized": "3"},
        {"bot": "helm", "at_ms": day + 8 * HOUR, "gap": "HELM_STATUS_MISSING"},
    ]
    [entry] = daily(rows)
    assert (entry["equity_change"], entry["realized_change"], entry["samples"], entry["gaps"], entry["valid"]) == ("10", "2", 3, 1, 2)
    assert daily([{"bot": "v5", "at_ms": day, "gap": "x"}])[0]["equity_change"] is None
    # 288 slots, slot 7 missing, a restart sampling slot 3 twice: 288 samples but 287 slots with values.
    full = [{"bot": "v5", "at_ms": day + s * 300_000 + 1_000, "equity": "1"} for s in range(288) if s != 7]
    full.append({"bot": "v5", "at_ms": day + 3 * 300_000 + 60_000, "equity": "1"})
    [entry] = daily(full)
    assert (entry["samples"], entry["valid"]) == (288, 287)


def test_sampler_sleeps_to_the_next_slot_boundary():
    day = NOW_MS // 86_400_000 * 86_400_000
    assert seconds_to_next_slot(day + 2_000) == 298
    assert seconds_to_next_slot(day) == 300


class PaperUpstream:
    def __init__(self):
        self.paths = []

    async def observation(self, path):
        self.paths.append(path)
        section = path.split("?")[0].rsplit("/", 1)[-1]
        return read(section, WALLET if section == "wallet" else ACCOUNTING)


def signed_in(client):
    assert client.post("/api/v5/auth/login", json={"token": TOKEN}, headers={"Origin": ORIGIN}).status_code == 200


def test_sampler_records_on_start_and_route_serves_rows(tmp_path):
    settings = replace(make_settings(tmp_path), paper_status_file=write_status(tmp_path, status()), helm_status_file=tmp_path / "helm" / "helm_v5_paper.status.json", money_sampler=True)
    upstream = PaperUpstream()
    app = create_app(settings=settings, upstream=upstream, static_dir=tmp_path / "dist", clock=lambda: NOW_MS)
    with TestClient(app) as client:
        assert client.get("/api/v5/money").status_code == 401
        signed_in(client)
        body = None
        for _ in range(50):
            body = client.get("/api/v5/money", params={"range": "24h"}).json()
            if len(body["rows"]) >= 2:
                break
        assert body["sampler"] is True and body["started_at_ms"] == NOW_MS and "step_ms" not in body
        v5 = next(row for row in body["rows"] if row["bot"] == "v5")
        helm = next(row for row in body["rows"] if row["bot"] == "helm")
        assert v5["equity"] == "199318.98" and helm["gap"] == "HELM_STATUS_MISSING"
        assert upstream.paths == ['/v1/paper/wallet', '/v1/paper/accounting?snapshot_id=boot-a%3A7']
        assert client.get("/api/v5/money", params={"range": "1y"}).status_code == 422
        assert client.get("/api/v5/money", params={"range": "30d"}).status_code == 422
        assert client.post("/api/v5/money", headers={"Origin": ORIGIN}).status_code == 405


@pytest.mark.parametrize(("stale_sections", "gap"), [
    ({"wallet"}, "wallet: stale"),
    ({"accounting"}, "accounting: stale"),
    ({"wallet", "accounting"}, "wallet: stale; accounting: stale"),
])
def test_sampler_records_gap_when_owner_read_is_stale_at_receipt(tmp_path, stale_sections, gap):
    now_ms = NOW_MS

    class DelayedUpstream(PaperUpstream):
        async def observation(self, path):
            nonlocal now_ms
            payload = await super().observation(path)
            # A selected snapshot is exactly 30 seconds old before the response arrives.
            generated = now_ms - 30_000 if payload["section"] in stale_sections else now_ms
            now_ms += 1
            return dict(payload, generated_at_ms=generated, source_at_ms=generated,
                        observed_at_ms=generated, read_at_ms=now_ms)

    settings = replace(make_settings(tmp_path), paper_status_file=write_status(tmp_path, status()), money_sampler=True)
    app = create_app(settings=settings, upstream=DelayedUpstream(), static_dir=tmp_path / "dist", clock=lambda: now_ms)
    with TestClient(app) as client:
        signed_in(client)
        for _ in range(50):
            rows = client.get("/api/v5/money").json()["rows"]
            if rows:
                break
        assert rows == [{"bot": "v5", "at_ms": NOW_MS, "gap": gap}]


def test_sampler_is_off_by_default_and_daily_does_not_depend_on_range(tmp_path):
    settings = make_settings(tmp_path)
    ledger = MoneyLedger(settings.runtime_root)
    yesterday = NOW_MS // 86_400_000 * 86_400_000 - 86_400_000
    ledger.append([{"bot": "v5", "at_ms": at, "equity": "100"} for at in range(yesterday, NOW_MS + 1, 300_000)])
    app = create_app(settings=settings, static_dir=tmp_path / "dist", clock=lambda: NOW_MS)
    with TestClient(app) as client:
        signed_in(client)
        short, week = (client.get("/api/v5/money", params={"range": span}).json() for span in ("24h", "7d"))
        assert short["sampler"] is False
        assert short["daily"] == week["daily"]
        assert week["daily"][-1]["valid"] == 288  # yesterday, in full, whatever the range
        assert len(week["rows"]) > len(short["rows"]) and all(row["at_ms"] >= NOW_MS - 86_400_000 for row in short["rows"])


def test_recorder_failure_is_counted_and_never_stops_the_app(tmp_path, monkeypatch):
    settings = replace(make_settings(tmp_path), paper_status_file=write_status(tmp_path, status()), money_sampler=True)
    app = create_app(settings=settings, upstream=PaperUpstream(), static_dir=tmp_path / "dist", clock=lambda: NOW_MS)

    def full_disk(self, rows):
        raise OSError("no space left")

    monkeypatch.setattr(MoneyLedger, "append", full_disk)
    with TestClient(app) as client:
        signed_in(client)
        body = None
        for _ in range(50):
            body = client.get("/api/v5/money").json()
            if body["recorder_errors"]["count"]:
                break
        assert body["recorder_errors"]["last"] == "OSError" and body["rows"] == []
    # Leaving the client ran the shutdown; reaching here means cleanup did not raise.


def test_v5_row_keeps_the_owners_long_exact_decimals():
    # Live 15:20Z: realized/unrealized carry 25 fraction digits; a 24-digit limit recorded them as unknown.
    long = {**PROGRAM, "realized_pnl_quote": "114.1396691483993272381433853", "unrealized_pnl_quote": "-924.5333730858411272381433853"}
    controllers = {"modular_spot_meridian_v5_paper_btc": {**long, "realized_pnl_quote": "19.44857363037838614196480000", "unrealized_pnl_quote": "-139.1412407036821861419648000"}}
    row = v5_row(read("wallet", WALLET), read("accounting", {**ACCOUNTING, "program": long, "controllers": controllers}), NOW_MS)
    assert (row["realized"], row["unrealized"]) == ("114.1396691483993272381433853", "-924.5333730858411272381433853")
    assert row["coins"] == {"BTC": {"realized": "19.44857363037838614196480000", "unrealized": "-139.1412407036821861419648000"}}


def test_sampler_judges_helm_against_the_time_it_reads_the_file(tmp_path):
    # Live 15:20Z the Helm row read HELM_STATUS_CLOCK_SKEW: the slot time was taken before the paper reads, which
    # take seconds, while Helm rewrites its status every second. Here each paper read takes 10 s of clock time.
    clock = {"ms": NOW_MS}

    class SlowUpstream(PaperUpstream):
        async def observation(self, path):
            clock["ms"] += 10_000
            payload = await super().observation(path)
            return dict(payload, read_at_ms=clock["ms"])

    helm_dir = tmp_path / "helm"
    helm_dir.mkdir()
    value = helm_status()
    value["generated_at"] = NOW + 8  # written while the paper reads ran
    helm_file = write_helm(helm_dir, value)
    settings = replace(make_settings(tmp_path), paper_status_file=write_status(tmp_path, status()), helm_status_file=helm_file, money_sampler=True)
    app = create_app(settings=settings, upstream=SlowUpstream(), static_dir=tmp_path / "dist", clock=lambda: clock["ms"])
    with TestClient(app) as client:
        signed_in(client)
        body = None
        for _ in range(50):
            body = client.get("/api/v5/money").json()
            if any(row["bot"] == "helm" for row in body["rows"]):
                break
        v5 = next(row for row in body["rows"] if row["bot"] == "v5")
        assert v5.get("equity") == "199318.98", v5
        helm = next(row for row in body["rows"] if row["bot"] == "helm")
        assert helm.get("gap") != "HELM_STATUS_CLOCK_SKEW", helm


def test_daily_report_withholds_restore_deltas_and_preserves_legacy_route_values(tmp_path):
    day = NOW_MS // DAY_MS * DAY_MS - DAY_MS
    before = {**PROGRAM, "accounting_since_ms": day - DAY_MS,
              "realized_pnl_quote": "100", "fees_paid_quote": "1.0"}
    # A restore keeps the oldest fill, drops later profit, and replacement trades
    # bring lifetime fees back to the original total.
    restored = {**before, "realized_pnl_quote": "20"}
    start = v5_row(read("wallet", {**WALLET, "equity_quote": "100"}),
                   read("accounting", {**ACCOUNTING, "program": before}), day)
    end = v5_row(read("wallet", {**WALLET, "equity_quote": "110"}),
                 read("accounting", {**ACCOUNTING, "program": restored}), day + DAY_MS - 300_000)
    gap = v5_row({"state": "stale"}, read("accounting", ACCOUNTING), day + 900_000)
    assert gap == {"bot": "v5", "at_ms": day + 900_000, "gap": "wallet: stale"}
    assert [start["fees"], end["fees"]] == ["1.0", "1.0"]

    settings = make_settings(tmp_path)
    ledger = MoneyLedger(settings.runtime_root)
    ledger.append([start, gap, end])
    app = create_app(settings=settings, static_dir=tmp_path / "dist", clock=lambda: NOW_MS)
    with TestClient(app) as client:
        signed_in(client)
        short, week = (client.get("/api/v5/money", params={"range": span}).json() for span in ("24h", "7d"))

    assert short["daily_report"] == week["daily_report"]
    report = next(row for row in week["daily_report"] if row["day"] == day and row["bot"] == "v5")
    assert (report["unit"], report["equity_change"], report["present_slots"], report["gaps"]) == ("USDC", "10", 3, 1)
    assert (report["realized_pnl"], report["fees"]) == ("UNAVAILABLE", "UNAVAILABLE")
    assert "restore-aware accounting lineage" in report["data_quality"]
    assert "wallet: stale" in report["data_quality"]
    [legacy] = week["daily"]
    assert (legacy["equity_change"], legacy["realized_change"]) == ("10", "-80")


def test_legacy_daily_keeps_realized_change_for_healthy_same_unit_rows():
    day = NOW_MS // DAY_MS * DAY_MS
    rows = [
        {"bot": "v5", "at_ms": day, "equity": "100", "realized": "1", "unit": "USDC"},
        {"bot": "v5", "at_ms": day + 300_000, "equity": "110", "realized": "3", "unit": "USDC"},
    ]
    [legacy] = daily(rows)
    assert (legacy["equity_change"], legacy["realized_change"]) == ("10", "2")


def test_daily_report_withholds_helm_mixed_quote_total_from_real_projection(tmp_path):
    day = NOW_MS // DAY_MS * DAY_MS
    # The legacy Helm projection supplies summed amounts but no quote currency.
    helm_payload = helm_status(generated_at=NOW - 10)
    helm_payload["native_reports"] = {
        "helm_btc": {"performance": {"pnl_available": True, "quote_asset": "USDC",
                                     "realized_pnl_quote": "0", "unrealized_pnl_quote": "7"}},
        "helm_eth": {"performance": {"pnl_available": True, "quote_asset": "USDT",
                                     "realized_pnl_quote": "0", "unrealized_pnl_quote": "2"}},
    }
    status_file = write_helm(tmp_path, helm_payload)
    settings = replace(make_settings(tmp_path), money_sampler=True, helm_status_file=status_file)
    app = create_app(settings=settings, upstream=PaperUpstream(), static_dir=tmp_path / "dist", clock=lambda: NOW_MS)
    with TestClient(app) as client:
        signed_in(client)
        for _ in range(50):
            body = client.get("/api/v5/money").json()
            if any(row["bot"] == "helm" for row in body["rows"]):
                break
    helm = next(row for row in body["rows"] if row["bot"] == "helm")
    assert "unit" not in helm
    assert helm["unrealized"] == "9.00000000"
    projected = next(row for row in body["daily_report"] if row["bot"] == "helm" and row["day"] == day)
    assert (projected["unit"], projected["unrealized_pnl_end"]) == ("UNAVAILABLE", "UNAVAILABLE")
    assert "unit missing or blank" in projected["data_quality"]


def test_daily_report_route_caps_calendar_span_at_31_days(tmp_path):
    now = 90 * DAY_MS + 300_000
    today = now // DAY_MS * DAY_MS
    settings = make_settings(tmp_path)
    ledger = MoneyLedger(settings.runtime_root)
    ledger.append([
        {"bot": "v5", "at_ms": 1, "unit": "USDC", "equity": "100"},
        {"bot": "v5", "at_ms": now, "unit": "USDC", "equity": "110"},
    ])
    app = create_app(settings=settings, static_dir=tmp_path / "dist", clock=lambda: now)
    with TestClient(app) as client:
        signed_in(client)
        body = client.get("/api/v5/money").json()
    report = body["daily_report"]
    assert len(report) == 62
    assert (report[0]["day"], report[-1]["day"]) == (today, today - 30 * DAY_MS)
    assert report[0]["equity_end"] == "110"
    assert body["started_at_ms"] == 1
    assert body["daily"][-1]["day"] == 0


def test_daily_report_adds_observed_equity_when_both_boundaries_are_gaps():
    # #159 R1 B1: gaps at 00:00 and 23:55 make the boundary endpoints UNAVAILABLE; the samples inside that carry
    # equity stay visible as observed first/last values with their own times. Boundary semantics are unchanged.
    from condor.v5.daily_money import daily_report

    day = NOW_MS // DAY_MS * DAY_MS - DAY_MS
    value = lambda minute, equity, **extra: {"bot": "v5", "at_ms": day + minute * 60_000, "unit": "USDC", "equity": equity, **extra}
    rows = [
        {"bot": "v5", "at_ms": day, "gap": "wallet: stale"},
        value(5, "", realized="1"),  # a sample without equity is not an observed equity
        value(10, "100.5"),
        value(720, "104"),
        value(1430, "99.25"),
        {"bot": "v5", "at_ms": day + 1435 * 60_000, "gap": "accounting: stale"},
    ]
    v5, helm = daily_report(rows, day, day + DAY_MS)
    assert (v5["equity_start"], v5["equity_end"], v5["equity_change"]) == ("UNAVAILABLE",) * 3
    assert (v5["first_at_ms"], v5["last_at_ms"]) == (day, day + 1435 * 60_000)
    assert (v5["equity_first_observed"], v5["equity_first_observed_at_ms"]) == ("100.5", day + 10 * 60_000)
    assert (v5["equity_last_observed"], v5["equity_last_observed_at_ms"]) == ("99.25", day + 1430 * 60_000)
    # No sample with equity (Helm), or an unverified unit: UNAVAILABLE and no time.
    assert (helm["equity_first_observed"], helm["equity_first_observed_at_ms"]) == ("UNAVAILABLE", None)
    assert (helm["equity_last_observed"], helm["equity_last_observed_at_ms"]) == ("UNAVAILABLE", None)
    [mixed, _] = daily_report([value(10, "1"), value(20, "2", unit="USDT")], day, day + DAY_MS)
    assert (mixed["equity_first_observed"], mixed["equity_last_observed_at_ms"]) == ("UNAVAILABLE", None)


def test_daily_report_observed_equity_matches_endpoints_without_boundary_gaps():
    from condor.v5.daily_money import daily_report

    day = NOW_MS // DAY_MS * DAY_MS - DAY_MS
    rows = [{"bot": "v5", "at_ms": day + minute * 60_000, "unit": "USDC", "equity": equity}
            for minute, equity in ((0, "100"), (600, "120"), (1435, "110"))]
    [v5, _] = daily_report(rows, day, day + DAY_MS)
    assert (v5["equity_start"], v5["equity_end"], v5["equity_change"]) == ("100", "110", "10")
    assert (v5["equity_first_observed"], v5["equity_last_observed"]) == (v5["equity_start"], v5["equity_end"])
    assert (v5["equity_first_observed_at_ms"], v5["equity_last_observed_at_ms"]) == (v5["first_at_ms"], v5["last_at_ms"])


def test_daily_report_current_day_measures_coverage_against_started_slots():
    # 2026-12-11 live: at 13:30 UTC the day had 164 started slots; 135 had values. Coverage must not use 288.
    from condor.v5.daily_money import daily_report

    day = NOW_MS // DAY_MS * DAY_MS
    as_of = day + 163 * 300_000 + 1_000  # inside slot 163, the 164th slot of the day
    rows = [{"bot": "v5", "at_ms": day + slot * 300_000, "unit": "USDC", "equity": "100"} for slot in range(135)]
    rows += [{"bot": "v5", "at_ms": day + slot * 300_000, "gap": "wallet: degraded (missing_fresh_marks:BNB)"} for slot in range(135, 164)]
    [v5, _] = daily_report(rows, day, day + DAY_MS, as_of)
    assert (v5["elapsed_slots"], v5["in_progress"], v5["expected_samples"]) == (164, True, 288)
    assert (v5["value_slots"], v5["present_slots"], v5["missing_slots"]) == (135, 164, 0)
    assert "135/164 with values so far" in v5["data_quality"]
    # A finished day, and the same day read after midnight, keep the whole-day measure.
    [done, _] = daily_report(rows, day, day + DAY_MS, day + DAY_MS)
    assert (done["elapsed_slots"], done["in_progress"], done["missing_slots"]) == (288, False, 124)


def test_gap_reasons_are_cut_between_codes_and_say_how_many_were_dropped():
    # Sol R1: two valid 80-character codes used to be cut mid-token at the 200-character bound.
    from condor.v5.money import _OWNER_REASON

    gap = v5_row(dict(state="degraded", reason="A" * 80), dict(state="degraded", reason="B" * 80), NOW_MS)["gap"]
    assert gap == f"wallet: degraded ({'A' * 80}); +1 more"
    assert len(gap) <= 200 and "B" not in gap, "the second reason is dropped whole, not cut mid-code"
    assert _OWNER_REASON.fullmatch("A" * 80)
    # A short pair is kept whole with no marker.
    short = v5_row(dict(state="degraded", reason="missing_fresh_marks:BNB"), dict(state="degraded", reason="native_accounting_partial"), NOW_MS)["gap"]
    assert short == "wallet: degraded (missing_fresh_marks:BNB); accounting: degraded (native_accounting_partial)"


def test_bounded_gap_never_cuts_inside_a_reason():
    from condor.v5.money import _bounded_gap

    parts = [f"reason{index}: " + "x" * 60 for index in range(6)]
    gap = _bounded_gap(parts)
    assert len(gap) <= 200
    kept = gap.split("; ")
    assert kept[-1] == "+4 more" and kept[:-1] == parts[:2]
    assert _bounded_gap(parts[:2]) == "; ".join(parts[:2])


def test_helm_rows_carry_the_owner_run_id_image_and_valuation_time():
    helm = {"state": "FRESH", "status": {"generated_at": 1_793_929_890.5, "boot_id": "495dcb3c25a31d10e8ddd80de1f1e1d8",
                                          "image_tag": "rsibot-helm-paper:0d1468f9121225c40e45d7c04b47b44d640a68b7",
                                          "money": {"realized": "1.5", "unrealized": "-2"}}}
    row = helm_row(helm, NOW_MS)
    assert row["session_id"] == "495dcb3c25a31d10e8ddd80de1f1e1d8"
    assert row["image_tag"] == "rsibot-helm-paper:0d1468f9121225c40e45d7c04b47b44d640a68b7"
    assert row["valued_at_ms"] == 1_793_929_890_500
    # Nothing is made up when the owner publishes none; an old row without these fields stays readable.
    bare = helm_row({"state": "FRESH", "status": {"money": {"realized": "1", "unrealized": "2"}}}, NOW_MS)
    assert (bare["session_id"], bare["image_tag"], bare["valued_at_ms"]) == (None, None, None)
    # A non-code is not stored.
    odd = helm_row({"state": "FRESH", "status": {"boot_id": "../x", "money": {"realized": "1", "unrealized": "2"}}}, NOW_MS)
    assert odd["session_id"] is None


def test_v5_row_carries_the_owner_boot_id_from_the_wallet_source():
    wallet = {**read("wallet", WALLET), "source": {"boot_id": "1e8fdabd5bada6fe517a4ff26b42d98e"}}
    assert v5_row(wallet, read("accounting", ACCOUNTING), NOW_MS)["session_id"] == "1e8fdabd5bada6fe517a4ff26b42d98e"
    assert v5_row(read("wallet", WALLET), read("accounting", ACCOUNTING), NOW_MS)["session_id"] is None


def test_old_ledger_rows_without_session_fields_stay_readable(tmp_path):
    ledger = MoneyLedger(tmp_path)
    ledger.append([{"bot": "helm", "at_ms": 5, "realized": "1", "unrealized": "2"}, {"bot": "helm", "at_ms": 6, "realized": "1", "unrealized": "2", "session_id": "abc"}])
    assert [row.get("session_id") for row in ledger.read(0)] == [None, "abc"]
