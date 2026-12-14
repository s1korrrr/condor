import logging
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient
from test_v5_dashboard_bridge import ORIGIN, TOKEN, NoNetworkUpstream, make_settings
from test_v5_helm_status import NOW, helm_status, write

from condor.v5 import evidence
from condor.v5.app import create_app
from condor.v5.helm import read_helm_executors, read_helm_status


def executor(index, timestamp, **extra):
    row = {
        "id": f"ex{index:03d}", "status": 4, "close_type": 4, "timestamp": timestamp, "close_timestamp": timestamp + 10,
        "is_active": False, "config": {"trading_pair": "BNB-USDC", "entry_price": "600", "amount": "0.1"},
        "filled_amount_quote": "0", "cum_fees_quote": "0", "net_pnl_quote": "0",
        "custom_info": {"entry_lifecycle": {"state": "expired", "policy": "single_attempt", "stop_reason": "deadline", "deadline_timestamp": timestamp + 300, "submission_timestamp": timestamp + 1}},
    }
    row.update(extra)
    return row


def status_with(tmp_path, rows, **overrides):
    value = helm_status(native_reports={"helm": {"executors": rows}}, **overrides)
    return write(tmp_path, value)


# --- gap registry -----------------------------------------------------------------------------------------------------

def test_every_gap_has_owner_text_and_a_label_that_names_all_three():
    assert len(evidence.GAPS) == 25 and "U1" in evidence.GAPS
    for item in evidence.registry():
        assert item["owner"] and item["text"] and item["detail"]
        assert item["label"] == f"{item['text']} ({item['owner']}, {item['id']})"
    assert evidence.gap_label("U18") == "decision time not published (hummingbot, U18)"
    with pytest.raises(KeyError):
        evidence.gap_label("U999")


# --- fill tier --------------------------------------------------------------------------------------------------------

def test_fill_tier_comes_from_the_source_and_is_never_venue_confirmed():
    native = evidence.fill_tier("paper", "native_paper_simulation_event")
    assert native["tier"] == "native_paper_receipt" and native["gap"] is None and native["venue_confirmed"] is False
    assert evidence.fill_tier("paper")["tier"] == "native_paper_receipt"
    for mode, semantics in (("live", None), (None, None), ("paper", "exchange_event"), ("PAPER", None)):
        unknown = evidence.fill_tier(mode, semantics)
        assert unknown["tier"] is None and unknown["gap"] == "U19" and "U19" in unknown["label"]


def test_every_projected_executor_carries_the_derived_tier(tmp_path):
    rows = read_helm_status(status_with(tmp_path, [executor(1, NOW - 100)]), now=NOW)["status"]["executors"]["rows"]
    assert rows[0]["fill_tier"] == "native_paper_receipt" and rows[0]["fill_tier_label"] == "native paper-engine receipt"


# --- paging: stable under equal event times ---------------------------------------------------------------------------

def collect(path, limit, **window):
    seen, cursor, pages = [], None, 0
    while True:
        result = read_helm_executors(path, now=NOW, cursor=cursor, limit=limit, **window)["executors"]
        seen += [row["id"] for row in result["rows"]]
        pages += 1
        cursor = result["next_cursor"]
        if cursor is None:
            return seen, pages
        assert pages < 50


def test_two_rows_with_the_same_event_time_are_neither_repeated_nor_skipped_across_a_page_boundary(tmp_path):
    rows = [executor(i, NOW - 1000 + (i // 2) * 10) for i in range(10)]  # five pairs that share an event time
    path = status_with(tmp_path, list(reversed(rows)))
    expected = [r["id"] for r in sorted(rows, key=lambda r: (r["timestamp"], r["id"]), reverse=True)]
    for size in (1, 2, 3, 7):
        seen, _ = collect(path, size)
        assert seen == expected
    # a reload with the same cursor returns the same rows, whatever order the owner keeps them in
    shuffled = status_with(tmp_path, rows[5:] + rows[:5])
    first = read_helm_executors(path, now=NOW, limit=3)["executors"]
    again = read_helm_executors(shuffled, now=NOW, limit=3)["executors"]
    assert [r["id"] for r in first["rows"]] == [r["id"] for r in again["rows"]] and first["next_cursor"] == again["next_cursor"]
    second = read_helm_executors(path, now=NOW, cursor=first["next_cursor"], limit=3)["executors"]
    assert [r["id"] for r in second["rows"]] == expected[3:6]


def test_published_and_returned_counts_are_both_reported(tmp_path):
    path = status_with(tmp_path, [executor(i, NOW - 5000 + i) for i in range(83)])
    summary = read_helm_status(path, now=NOW)["status"]["executors"]
    assert (summary["published"], summary["returned"], summary["total"]) == (83, 40, 83) and len(summary["rows"]) == 40
    page = read_helm_executors(path, now=NOW, limit=50)["executors"]
    assert (page["published"], page["returned"]) == (83, 50) and page["next_cursor"]


def test_window_filters_on_event_time_and_counts_untimed_rows(tmp_path):
    rows = [executor(i, NOW - 1000 + i * 10) for i in range(6)] + [{**executor(9, 0), "timestamp": None}]
    result = read_helm_executors(status_with(tmp_path, rows), now=NOW, since=NOW - 1000 + 10, until=NOW - 1000 + 40, limit=50)["executors"]
    assert [r["id"] for r in result["rows"]] == ["ex003", "ex002", "ex001"]
    assert result["untimed"] == 1 and result["windowed"] is True and result["published"] == 7


def test_a_foreign_cursor_is_rejected(tmp_path):
    with pytest.raises(evidence.CursorError):
        read_helm_executors(status_with(tmp_path, [executor(1, NOW - 5)]), now=NOW, cursor="not-a-cursor")


def test_no_executor_list_is_not_a_zero_page(tmp_path):
    result = read_helm_executors(write(tmp_path, helm_status()), now=NOW)
    assert result["executors"] is None and result["reason"] == "HELM_NO_EXECUTOR_LIST"


# --- routes: paging and bounded export -------------------------------------------------------------------------------

def client_for(tmp_path, rows):
    settings = replace(make_settings(tmp_path), helm_status_file=status_with(tmp_path, rows))
    app = create_app(settings=settings, upstream=NoNetworkUpstream(), static_dir=tmp_path / "dist", clock=lambda: int(NOW * 1000))
    return TestClient(app)


def test_routes_require_sign_in_and_export_a_bounded_window(tmp_path):
    rows = [executor(i, NOW - 1000 + i * 10) for i in range(30)]
    with client_for(tmp_path, rows) as client:
        for path in ("/api/v5/helm/executors", "/api/v5/evidence/gaps"):
            assert client.get(path).status_code == 401
        assert client.post("/api/v5/auth/login", json={"token": TOKEN}, headers={"Origin": ORIGIN}).status_code == 200
        gaps = client.get("/api/v5/evidence/gaps").json()
        assert gaps["effect"] == "NONE" and len(gaps["gaps"]) == 25
        body = client.get("/api/v5/helm/executors", params={"limit": 10}).json()["executors"]
        assert body["published"] == 30 and body["returned"] == 10 and body["next_cursor"]
        assert client.get("/api/v5/helm/executors", params={"cursor": "zzz"}).status_code == 422
        assert client.get("/api/v5/helm/executors", params={"format": "csv"}).status_code == 422  # no window, no export
        window = {"since": NOW - 1000, "until": NOW - 1000 + 100, "format": "csv"}
        csv_response = client.get("/api/v5/helm/executors", params=window)
        lines = csv_response.text.strip().split("\n")
        assert csv_response.headers["content-type"].startswith("text/csv") and len(lines) == 11
        assert lines[0].startswith("id,pair,state") and lines[0].endswith("fill_tier")
        assert csv_response.headers["x-export-truncated"] == "false" and csv_response.headers["x-export-published"] == "30"
        as_json = client.get("/api/v5/helm/executors", params={**window, "format": "json"}).json()
        assert len(as_json["rows"]) == 10 and as_json["columns"][0] == "id"


def test_csv_does_not_hand_a_spreadsheet_a_formula():
    media, body = evidence.export_rows([{"a": "=SUM(1)", "b": None, "c": "-1.5"}], ("a", "b", "c"), "csv")
    assert body.split("\n")[1] == "'=SUM(1),,-1.5" and media.startswith("text/csv")


# --- extra Helm fields: no false value --------------------------------------------------------------------------------

def test_a_negative_book_age_and_a_contradicted_mark_are_flagged_not_shown(tmp_path):
    value = helm_status(
        public_liquidity={"messages": 5, "failures": 2, "pairs": {"BNB-USDC": {"book_age_seconds": -0.04, "subscribed": True}, "ETH-USDC": {"book_age_seconds": 0.3}}},
        native_reports={"helm": {"executors": [], "performance": {"positions_summary": [
            {"trading_pair": "ETH-USDC", "mark_availability": "unavailable", "mark_price_quote": "1444.395", "mark_observed_at": None}]}}},
    )
    shown = read_helm_status(write(tmp_path, value), now=NOW)["status"]["evidence"]
    pairs = {row["pair"]: row for row in shown["liquidity"]["pairs"]}
    assert pairs["BNB-USDC"]["book_age_seconds"] is None and pairs["BNB-USDC"]["age_malformed"] is True
    assert pairs["ETH-USDC"]["book_age_seconds"] == 0.3 and pairs["ETH-USDC"]["age_malformed"] is False
    assert shown["marks"][0]["contradiction"] is True and shown["marks"][0]["observed_at"] is None
    assert shown["paper_label"] == "paper"


def test_unpublished_extras_stay_none_not_zero(tmp_path):
    shown = read_helm_status(write(tmp_path, helm_status()), now=NOW)["status"]["evidence"]
    assert shown["liquidity"] is None and shown["image_sha256"] is None and shown["assumptions"] is None
    assert shown["risk_detail"]["acknowledgements"] is None and shown["risk_detail"]["peak_pnl"] is None


# --- build id and log redaction ---------------------------------------------------------------------------------------

def test_build_id_is_the_served_entry_script(tmp_path):
    page = tmp_path / "v5.html"
    assert evidence.build_id(page) is None
    page.write_text('<script type="module" crossorigin src="/assets/v5-Dv6fOZyq.js"></script>')
    assert evidence.build_id(page) == "v5-Dv6fOZyq.js"
    page.write_text("<html>no entry</html>")
    assert evidence.build_id(page) is None


def test_build_route_is_public_and_reports_none_when_unbuilt(tmp_path):
    with client_for(tmp_path, []) as client:
        assert client.get("/api/v5/build").json() == {"build_id": None}


@pytest.mark.parametrize("text,expected", [
    ("GET /api/v5/x?token=abc123&a=1", "GET /api/v5/x?token=[redacted]&a=1"),
    ("GET /dashboard?access_token=s3cret HTTP/1.1", "GET /dashboard?access_token=[redacted] HTTP/1.1"),
    ("call failed api_key=sk-1 and password=hunter2", "call failed api_key=[redacted] and password=[redacted]"),
    ("GET /api/v5/helm?limit=5", "GET /api/v5/helm?limit=5"),
])
def test_redaction(text, expected):
    assert evidence.redact(text) == expected


def test_logger_filter_redacts_message_and_arguments():
    records = []

    class Capture(logging.Handler):
        def emit(self, record):
            records.append(record.getMessage())

    logger = logging.getLogger("test.evidence.redaction")
    logger.setLevel(logging.INFO)
    logger.addHandler(Capture())
    evidence.install_log_redaction("test.evidence.redaction")
    evidence.install_log_redaction("test.evidence.redaction")  # idempotent
    assert len(logger.filters) == 1
    logger.info("GET %s", "/x?token=abc")
    assert records == ["GET /x?token=[redacted]"]


# --- reviewer cases 04, 10 and 12 as backend negative fixtures --------------------------------------------------------

def expired(index, **lifecycle):
    row = executor(index, NOW - 500 + index)
    row["custom_info"] = {"entry_lifecycle": {"state": "ended_no_fill", **lifecycle}}
    return row


def test_reviewer_case_04_three_expired_records_keep_three_different_submission_states(tmp_path):
    rows = [
        expired(1, order_id="paper-abc", submission_timestamp=NOW - 400),  # evidenced true
        expired(2, submitted=False),  # explicit false
        expired(3),  # nothing published: unknown, never false
    ]
    projected = {row["id"]: row for row in read_helm_status(status_with(tmp_path, rows), now=NOW)["status"]["executors"]["rows"]}
    assert (projected["ex001"]["submitted"], projected["ex002"]["submitted"], projected["ex003"]["submitted"]) == (True, False, None)
    assert all(row["close_type"] == "EXPIRED" and row["pnl"] == "0" for row in projected.values())


def test_reviewer_case_10_an_absent_executor_does_not_prove_no_action(tmp_path):
    path = status_with(tmp_path, [executor(i, NOW - 5000 + i) for i in range(83)])
    summary = read_helm_status(path, now=NOW)["status"]["executors"]
    assert (summary["returned"], summary["published"]) == (40, 83)
    ids = {row["id"] for row in summary["rows"]}
    assert "ex000" not in ids and len(ids) == 40  # published, outside the returned read


def test_reviewer_case_12_a_contradicted_mark_and_a_negative_age_are_never_quantified(tmp_path):
    test_a_negative_book_age_and_a_contradicted_mark_are_flagged_not_shown(tmp_path)
