"""Read-only projection of the Helm paper runtime status for the V5 dashboard Helm page.

Helm writes its own runtime schema (``helm_v5_paper_runtime_v1`` with a ``helm`` block), so the V5 paper
validator does not apply. This module reads the file through the same pinned, size-bounded reader as the V5
paper status, checks identity and schema, and projects only the fields the page shows. Every field has a
converter by meaning (code, sentence, amount, epoch time, flag); a value that does not fit is dropped and counted
in ``withheld``, so nothing path-like, oversized or out of range reaches the browser and a dropped value is never
shown as absent. It never writes, never sends a control command and never fills a missing value.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Callable

from .candles import MAX_TIMESTAMP
from .evidence import DEFAULT_PAGE, MAX_PAGE, fill_tier, order_key, page as page_rows
from .paper import FUTURE_SKEW_SECONDS, STATUS_NAME, PaperStatusError, _parse, _read_regular

HELM_RUNTIME_SCHEMA = "helm_v5_paper_runtime_v1"
HELM_BLOCK_SCHEMA = "rsibot.helm-v5-paper.status.helm.v2"
STALE_AFTER_SECONDS = 30

CODE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}")  # states, reason codes, ids, image tag
PLAIN = re.compile(r"[A-Za-z0-9 _.,:;()'%+=-]{1,256}")  # sentences: no / \ @ ~ $ or quotes
# Helm publishes exact Decimal text with up to 28 fraction digits (e.g. native_risk.daily_loss_use
# "13.71580913935440000000000000"); 18 made the page withhold it as "did not match its expected form".
DECIMAL = re.compile(r"-?\d{1,18}(?:\.\d{1,30})?")
DECIMAL_EXPONENT = re.compile(DECIMAL.pattern + r"[eE]([+-]?\d{1,2})", re.ASCII)
MAX_DECIMAL_EXPONENT = 30
PAIR = re.compile(r"[A-Z0-9]{1,16}-[A-Z0-9]{1,16}")
MAX_SAFE = 2**53 - 1
# hummingbot strategy_v2 enums, as published by position executors: CloseType and RunnableStatus. A number outside
# these tables is shown as its own digits, never guessed.
CLOSE_TYPES = {1: "TIME_LIMIT", 2: "STOP_LOSS", 3: "TAKE_PROFIT", 4: "EXPIRED", 5: "EARLY_STOP", 6: "TRAILING_STOP",
               7: "INSUFFICIENT_BALANCE", 8: "FAILED", 9: "COMPLETED", 10: "POSITION_HOLD"}
RUN_STATES = {1: "NOT_STARTED", 2: "RUNNING", 3: "SHUTTING_DOWN", 4: "TERMINATED"}
MAX_EXECUTORS = 40  # newest first; the page says how many more exist
MAX_ROWS = 5000  # executor rows read from the owner's reports; more are said to be unread
MAX_REPORTS = 64  # native reports read; more are said to be unread
MAX_TEXT_LIST = 8


@dataclass(frozen=True, slots=True)
class _JsonFloat:
    """Keep JSON number text distinct from published strings until projection."""

    text: str


def _code(value: Any) -> str | None:
    return value if isinstance(value, str) and CODE.fullmatch(value) else None


def _plain(value: Any) -> str | None:
    return value if isinstance(value, str) and PLAIN.fullmatch(value) else None


def _note(value: Any) -> str | None:
    """A sentence, or the empty note a controller publishes when nothing is held."""
    return "" if value == "" else _plain(value)


def _flag(value: Any) -> bool | None:
    return value if isinstance(value, bool) else None


def _fixed_amount(value: str) -> str | None:
    if DECIMAL.fullmatch(value):
        return value
    exponent = DECIMAL_EXPONENT.fullmatch(value)
    if exponent is None or abs(int(exponent[1])) > MAX_DECIMAL_EXPONENT:
        return None
    fixed = format(Decimal(value), "f")
    return fixed if DECIMAL.fullmatch(fixed) else None


def _amount(value: Any) -> int | str | None:
    """A safe integer or exact fixed-point text within the display limits."""
    if type(value) is int and abs(value) <= MAX_SAFE:
        return value
    if isinstance(value, _JsonFloat):
        fixed = _fixed_amount(value.text)
        return fixed if fixed is not None and Decimal(fixed).copy_abs() <= MAX_SAFE else None
    return _fixed_amount(value) if isinstance(value, str) else None


def _revision(value: Any) -> int | None:
    return value if type(value) is int and 0 < value <= MAX_SAFE else None


def _epoch_ms(value: Any) -> int | None:
    return value if type(value) is int and 0 < value <= MAX_TIMESTAMP * 1000 else None


def _epoch_s(value: Any) -> int | float | None:
    seconds = float(value.text) if isinstance(value, _JsonFloat) else value
    return seconds if type(seconds) in (int, float) and 0 < seconds <= MAX_TIMESTAMP else None


def _pair(value: Any) -> str | None:
    return value if isinstance(value, str) and PAIR.fullmatch(value) else None


def _enum(names: dict[int, str]) -> Callable[[Any], str | None]:
    """A published enum number as its name; an unknown number as its own digits; anything else is unusable."""
    def convert(value: Any) -> str | None:
        if type(value) is not int or not 0 <= value <= MAX_SAFE:
            return None
        return names.get(value, str(value))
    return convert


def _limit_fraction(value: Any) -> str | None:
    """A loss-limit fraction: a non-negative decimal text, a safe integer, or a finite JSON number's exact text."""
    if type(value) is int:
        return str(value) if 0 <= value <= MAX_SAFE else None
    if isinstance(value, _JsonFloat):
        fixed = _fixed_amount(value.text)
        return fixed if fixed is not None and Decimal(fixed) >= 0 else None
    return _signal_decimal(value)


def _signal_decimal(value: Any, *, maximum: int | None = None) -> str | None:
    if not isinstance(value, str) or not DECIMAL.fullmatch(f"0{value}" if value.startswith(".") else value):
        return None
    number = Decimal(value)
    return value if number >= 0 and (maximum is None or number <= maximum) else None




def _money(payload: dict) -> dict[str, str | None] | None:
    """Realized and unrealized P&L summed exactly over every controller; a partial set or any unreadable part is unknown."""
    reports = payload.get("native_reports")
    if not isinstance(reports, dict) or not reports or payload.get("unavailable_controller_ids") or len(reports) > 16:
        return None
    totals: dict[str, str | None] = {}
    for key, field in (("realized", "realized_pnl_quote"), ("unrealized", "unrealized_pnl_quote")):
        total = Decimal(0)
        for report in reports.values():
            performance = report.get("performance") if isinstance(report, dict) else None
            value = performance.get(field) if isinstance(performance, dict) and performance.get("pnl_available") is True else None
            if not isinstance(value, str) or not DECIMAL.fullmatch(value):
                total = None
                break
            try:
                total += Decimal(value)
            except InvalidOperation:
                total = None
                break
        totals[key] = None if total is None else format(total.quantize(Decimal("0.00000001")), "f")
    return totals


def _submission(info: dict, lifecycle: dict) -> tuple[bool | None, dict[str, Any]]:
    """Whether the executor evidences an entry order, and the evidence a reader can check.

    True only when the executor evidences an entry order: a valid order id or a submission time.
    ``order_ids`` counts only when it holds a valid, non-empty id (a null, an empty text or a non-text entry is no
    evidence). The owner publishes no "not submitted" state today, so nothing else is ever False: the absence of an
    order is not evidence that none was placed. An explicit ``entry_lifecycle.submitted`` flag is honoured both ways.

    The second value is the ``submitted_basis``. Each published fact keeps its own source and is never joined to
    another: ``basis`` names the first rule that decided the answer (``order_id``, ``submission_time``, ``order_ids``
    or ``flag``; null when unknown); ``order_id`` is the entry lifecycle's own order id; ``listed_order_id`` is the
    first valid id of the executor's order list, which mixes entry and exit orders and is tied to no time;
    ``submitted_at`` is the lifecycle's submission time. ``order_id_unusable`` and ``submitted_at_unusable`` say the
    owner published a value that is not usable, which is not the same as publishing none. Nothing is filled in.
    """
    flag = lifecycle.get("submitted")
    if flag is False:
        return False, {"basis": "flag", "order_id": None, "order_id_unusable": False, "listed_order_id": None,
                       "submitted_at": None, "submitted_at_unusable": False}
    raw_id, raw_at = lifecycle.get("order_id"), lifecycle.get("submission_timestamp")
    order_id = _code(raw_id)
    at = _epoch_s(raw_at)
    ids = info.get("order_ids")
    listed = next((found for found in map(_code, ids[:MAX_TEXT_LIST * 8]) if found is not None), None) if isinstance(ids, list) else None
    if order_id is not None:
        basis = "order_id"
    elif at is not None:
        basis = "submission_time"
    elif listed is not None:
        basis = "order_ids"
    elif flag is True:
        basis = "flag"
    else:
        basis = None
    evidence = {"basis": basis, "order_id": order_id, "order_id_unusable": raw_id is not None and order_id is None,
                "listed_order_id": listed, "submitted_at": at, "submitted_at_unusable": raw_at is not None and at is None}
    return (None if basis is None else True), evidence


def _submitted(info: dict, lifecycle: dict) -> bool | None:
    """True only when the executor evidences an entry order (see ``_submission``); None when it does not say."""
    return _submission(info, lifecycle)[0]


def _filled(value: Any) -> bool:
    """True only for a published, strictly positive filled quote amount; zero, absent or unreadable is no fill."""
    amount = _amount(value)
    return amount is not None and Decimal(amount) > 0


def _executor_rows(payload: dict, shown: _Projection) -> tuple[list[dict[str, Any]], list[str]] | None:
    """Every published Helm executor row, projected, in published order; None when Helm published no executor list.

    ``incomplete`` names why the rows may not be every published row: a report without a list, a row that is not an
    object, more reports than MAX_REPORTS, or more rows than MAX_ROWS.
    """
    reports = payload.get("native_reports")
    if not isinstance(reports, dict):
        return None
    incomplete: list[str] = []
    rows: list[dict] = []
    lists = 0
    values = list(reports.values())
    if len(values) > MAX_REPORTS:
        incomplete.append("reports_over_cap")
    for report in values[:MAX_REPORTS]:
        executors = report.get("executors") if isinstance(report, dict) else None
        if not isinstance(executors, list):
            if "report_without_list" not in incomplete:
                incomplete.append("report_without_list")
            continue
        lists += 1
        for row in executors:
            if isinstance(row, dict):
                rows.append(row)
            elif "row_not_an_object" not in incomplete:
                incomplete.append("row_not_an_object")
    if not lists:
        return None
    if len(rows) > MAX_ROWS:
        incomplete.append("rows_over_cap")
        rows = rows[:MAX_ROWS]
    tier = fill_tier(payload.get("execution_mode"))
    out = []
    for row in rows:
        config = row.get("config") if isinstance(row.get("config"), dict) else {}
        info = row.get("custom_info") if isinstance(row.get("custom_info"), dict) else {}
        lifecycle = info.get("entry_lifecycle") if isinstance(info.get("entry_lifecycle"), dict) else {}
        submitted, submitted_basis = _submission(info, lifecycle)
        shown.one(lifecycle.get("order_id"), _code)  # a published but unusable entry order id counts as withheld
        # An execution receipt exists only for an executor that filled: an executor that placed no order, or filled
        # nothing, has no receipt tier and no label, whatever the runtime's mode.
        receipt = tier if submitted is not False and _filled(row.get("filled_amount_quote")) else {"tier": None, "label": None}
        out.append({
            "id": shown.one(row.get("id"), _code),
            "pair": shown.one(config.get("trading_pair"), _pair),
            "state": shown.one(row.get("status"), _enum(RUN_STATES)),
            "lifecycle": shown.one(lifecycle.get("state"), _code),
            "policy": shown.one(lifecycle.get("policy"), _code),
            "stop_reason": shown.one(lifecycle.get("stop_reason"), _code),
            "submission_at": shown.one(lifecycle.get("submission_timestamp"), _epoch_s),
            "deadline_at": shown.one(lifecycle.get("deadline_timestamp"), _epoch_s),
            "terminal_observed_at": shown.one(lifecycle.get("terminal_observed_timestamp"), _epoch_s),
            "submitted": submitted,
            "submitted_basis": submitted_basis,
            "close_type": shown.one(row.get("close_type"), _enum(CLOSE_TYPES)),
            "opened_at": shown.one(row.get("timestamp"), _epoch_s),
            "closed_at": shown.one(row.get("close_timestamp"), _epoch_s),
            "entry_price": shown.one(config.get("entry_price"), _amount),
            "amount": shown.one(config.get("amount"), _amount),
            "filled_quote": shown.one(row.get("filled_amount_quote"), _amount),
            "fees": shown.one(row.get("cum_fees_quote"), _amount),
            "pnl": shown.one(row.get("net_pnl_quote"), _amount),
            "active": shown.one(row.get("is_active"), _flag),
            "fill_tier": receipt["tier"],
            "fill_tier_label": receipt["label"],
        })
    return out, incomplete


def _executors(payload: dict, shown: _Projection) -> dict[str, Any] | None:
    """The newest MAX_EXECUTORS Helm executors by (event time, stable id), with returned N / published M.

    None means Helm published no executor list at all: that is not a published zero. ``published`` is the number of
    rows the owner's reports carried; ``total`` is kept as its alias. ``complete`` is False, with reasons in
    ``incomplete``, when the published count could not be confirmed. The paged route
    (``read_helm_executors``) reaches every published row; this summary is only the newest page.
    """
    result = _executor_rows(payload, shown)
    if result is None:
        return None
    rows, incomplete = result
    ordered = sorted(rows, key=lambda row: order_key(row, "opened_at"), reverse=True)
    return {"total": len(rows), "published": len(rows), "returned": min(len(rows), MAX_EXECUTORS), "rows": ordered[:MAX_EXECUTORS],
            "complete": not incomplete, "incomplete": incomplete}


class _Projection:
    """Applies converters and counts published values that could not be shown."""

    def __init__(self) -> None:
        self.withheld = 0

    def one(self, value: Any, convert: Callable[[Any], Any]) -> Any:
        result = convert(value)
        if result is None and value is not None:
            self.withheld += 1
        return result

    def pick(self, source: Any, fields: dict[str, Callable[[Any], Any]]) -> dict[str, Any] | None:
        if not isinstance(source, dict):
            return None
        return {name: self.one(source.get(name), convert) for name, convert in fields.items()}

    def bag(self, source: Any) -> dict[str, Any] | list[Any] | None:
        if source is None or source == []:
            return source
        fields = ("held_amount", "breakeven_price")
        if not isinstance(source, dict):
            self.withheld += 1
            return dict.fromkeys(fields)
        raw_held, raw_breakeven = (source.get(field) for field in fields)
        held, breakeven = _amount(raw_held), _amount(raw_breakeven)
        if held is not None and breakeven is not None:
            amount, price = Decimal(held), Decimal(breakeven)
            if (amount > 0 and price > 0) or (amount.is_zero() and price.is_zero()):
                return {"held_amount": held, "breakeven_price": breakeven}
        # A bag is one observation. Count its published members once if either
        # value is unusable, and expose neither member of the rejected pair.
        self.withheld += sum(value is not None for value in (raw_held, raw_breakeven))
        return dict.fromkeys(fields)


def _texts(shown: _Projection, value: Any) -> list[str] | None:
    """A short list of published sentences or codes (never more than MAX_TEXT_LIST), or None when not a list."""
    if not isinstance(value, list):
        return None
    return [text for text in (shown.one(item, _plain) for item in value[:MAX_TEXT_LIST]) if text is not None]


FAULT_UNSAFE = re.compile(r"[^A-Za-z0-9 _.,:;()'%+=\[\]/-]")
MAX_FAULT = 300  # the owner cuts its fault text at 300 characters


def _fault(value: Any) -> str | None:
    """An owner fault text (``code:ExceptionType:exception text``), bounded, with every unsafe character replaced by ?."""
    if not isinstance(value, str) or not value.strip():
        return None
    return FAULT_UNSAFE.sub("?", value)[:MAX_FAULT]


def _count(value: Any) -> int | None:
    return len(value) if isinstance(value, list) else None


def _inputs(info: dict, shown: _Projection) -> dict[str, Any]:
    """What the controller published about its grants, admission and faults, as short codes.

    ``missing`` names the fields the controller did not publish at all, so "published as none" (a null or an empty
    list) stays different from "not published".
    """
    names = ("admission", "target", "grants", "portfolio", "identity_hold", "helm_fault", "fault", "recovery")
    admission = info.get("admission") if isinstance(info.get("admission"), dict) else None
    portfolio = info.get("portfolio") if isinstance(info.get("portfolio"), dict) else None
    recovery = info.get("recovery") if isinstance(info.get("recovery"), dict) else None
    return {
        # A recovery block without a "fault" key is "fault not published"; only an explicit null is "no fault".
        "missing": [name for name in names if name not in info] + (["recovery.fault"] if recovery is not None and "fault" not in recovery else []),
        "admission": None if admission is None else {
            "execution_capable": shown.one(admission.get("execution_capable"), _flag),
            "admitted": _count(admission.get("admitted")),
            "denied": _count(admission.get("denied")),
            "reasons": _texts(shown, admission.get("reasons")),
            "target_sha256": shown.one(admission.get("target_sha256"), _code),
        },
        "target": shown.pick(info.get("target"), {"status": _code, "sha256": _code, "requested_quote": _amount}),
        "grants": shown.pick(info.get("grants"), {"baseline": _amount, "helm": _amount, "unavailable": _plain}),
        "portfolio": None if portfolio is None else {
            "reason": shown.one(portfolio.get("reason"), _code),
            "hold": shown.one(portfolio.get("hold"), _plain),
            "denied_reasons": _texts(shown, portfolio.get("denied_reasons")),
        },
        "identity_hold": shown.one(info.get("identity_hold"), _fault),
        "helm_fault": shown.one(info.get("helm_fault"), _fault),
        "fault": shown.one(info.get("fault"), _fault),
        "recovery": None if recovery is None else {
            "fault": shown.one(recovery.get("fault"), _fault),
            "row_holds": shown.one(recovery.get("row_holds"), _amount),
            "quarantined_orders": shown.one(recovery.get("quarantined_orders"), _amount),
        },
        # a fault the owner published but this page could not read is never shown as "no fault"
        "unreadable": [name for name, raw in (
            ("identity_hold", info.get("identity_hold")), ("helm_fault", info.get("helm_fault")), ("fault", info.get("fault")),
            ("recovery.fault", recovery.get("fault") if recovery is not None else None),
        ) if raw not in (None, "") and _fault(raw) is None] + [
            # a block that is present but not an object (a text, a number, a list) cannot be read at all
            name for name in ("admission", "target", "grants", "portfolio", "recovery") if info.get(name) is not None and not isinstance(info.get(name), dict)
        ],
    }


def _remaining_base(value: Any) -> str | None:
    amount = _amount(value)
    return str(amount) if amount is not None and Decimal(amount) >= 0 else None


def _active_amounts(payload: dict, controller_id: Any, shown: _Projection) -> dict[str, list[str | None]] | None:
    reports = payload.get("native_reports")
    if not isinstance(reports, dict) or not _code(controller_id) or payload.get("unavailable_controller_ids"):
        return None
    report = reports.get(controller_id)
    executors = report.get("executors") if isinstance(report, dict) else None
    if not isinstance(executors, list):
        return None
    amounts: dict[str, list[str | None]] = {}
    for row in executors:
        if not isinstance(row, dict) or type(row.get("is_active")) is not bool:
            return None
        if not row["is_active"]:
            continue
        config = row.get("config")
        pair = _pair(config.get("trading_pair")) if isinstance(config, dict) else None
        if not pair:
            return None
        info = row.get("custom_info")
        raw = info.get("remaining_position_amount_base") if isinstance(info, dict) else None
        value = shown.one(raw, _remaining_base)
        tranches = amounts.setdefault(pair, [])
        if len(tranches) >= MAX_EXECUTORS:
            shown.withheld += 1
            return None
        tranches.append(value)
    return amounts


def _signal_fields(signal: Any) -> dict[str, Callable[[Any], Any]]:
    if not isinstance(signal, dict) or "policy" not in signal:
        return {}
    policy = signal["policy"]
    fields = {"policy": lambda value: value if value in ("rsi_rebound", "rsi_turn", "breakout") else None}
    if policy == "breakout":
        fields.update(breakout=_flag, trend_up=_flag, require_uptrend=_flag)
    elif policy == "rsi_turn":
        def score(value: Any) -> int | None:
            return value if type(value) is int and 0 <= value <= MAX_SAFE else None

        fields.update(turn=_flag, score=score, minimum_score=score)
    return fields


def _load_status(path: Path, now: float) -> tuple[dict[str, Any], dict | None, float | None]:
    """(base, payload, generated): payload is None, with the reason in ``base``, unless the file is a readable Helm status."""
    match = STATUS_NAME.fullmatch(path.name)
    bot = match.group(1) if match else None
    base = {"bot": bot, "observed_at": now, "status": None}
    try:
        if bot is None or not path.is_absolute():
            raise PaperStatusError("HELM_STATUS_PATH")
        payload = _parse(_read_regular(path), parse_float=_JsonFloat)
    except PaperStatusError as exc:
        return {**base, "state": "UNAVAILABLE", "reason": exc.code.replace("PAPER_", "HELM_")}, None, None
    helm = payload.get("helm") if isinstance(payload, dict) else None
    generated = _epoch_s(payload.get("generated_at")) if isinstance(payload, dict) else None
    if (
        not isinstance(payload, dict)
        or payload.get("schema_version") != 1
        or payload.get("paper_runtime_schema") != HELM_RUNTIME_SCHEMA
        or payload.get("bot_name") != bot
        or payload.get("execution_mode") != "paper"
        or not isinstance(helm, dict)
        or helm.get("schema") != HELM_BLOCK_SCHEMA
        or generated is None
    ):
        return {**base, "state": "UNAVAILABLE", "reason": "HELM_STATUS_SCHEMA"}, None, None
    if generated > now + FUTURE_SKEW_SECONDS:
        return {**base, "state": "UNAVAILABLE", "reason": "HELM_STATUS_CLOCK_SKEW"}, None, None
    return base, payload, generated


def _signed(value: Any) -> str | None:
    """A signed decimal text (P&L may be negative)."""
    return _fixed_amount(value) if isinstance(value, str) else None


def _non_negative_age(value: Any) -> int | float | None:
    seconds = float(value.text) if isinstance(value, _JsonFloat) else value
    return seconds if type(seconds) in (int, float) and 0 <= seconds <= 10**7 else None


def _seconds(value: Any) -> int | float | None:
    return _non_negative_age(value)


def _evidence(payload: dict, helm: dict, shown: _Projection) -> dict[str, Any]:
    """Fields Helm publishes in its status file that the first views dropped, for the evidence view.

    Nothing is derived. A published value that does not fit its converter is withheld and counted; a negative book age is
    reported as ``age_malformed`` (gap U16) rather than shown. Marks that Helm itself flags unavailable keep the flag.
    """
    risk = helm.get("native_risk") if isinstance(helm.get("native_risk"), dict) else {}
    acks = risk.get("acknowledgements") if isinstance(risk.get("acknowledgements"), list) else None
    liquidity = payload.get("public_liquidity") if isinstance(payload.get("public_liquidity"), dict) else None
    pairs = []
    if liquidity is not None and isinstance(liquidity.get("pairs"), dict):
        for pair, row in list(liquidity["pairs"].items())[:16]:
            if not isinstance(pair, str) or not PAIR.fullmatch(pair) or not isinstance(row, dict):
                shown.withheld += 1
                continue
            raw = row.get("book_age_seconds")
            age = _non_negative_age(raw)
            pairs.append({
                "pair": pair, "book_age_seconds": age, "age_malformed": raw is not None and age is None,
                "book_received_at": shown.one(row.get("book_received_at"), _epoch_s),
                "trade_received_at": shown.one(row.get("trade_received_at"), _epoch_s),
                "subscribed": shown.one(row.get("subscribed"), _flag),
            })
    latency = liquidity.get("accepted_latency") if liquidity is not None and isinstance(liquidity.get("accepted_latency"), dict) else {}

    def stream(name: str) -> dict[str, Any] | None:
        return shown.pick(latency.get(name), {"count": _amount, "mean_seconds": _seconds, "rolling_p95_seconds": _seconds, "max_seconds": _seconds})

    marks = []
    reports = payload.get("native_reports")
    for report in list(reports.values())[:MAX_REPORTS] if isinstance(reports, dict) else []:
        performance = report.get("performance") if isinstance(report, dict) else None
        summary = performance.get("positions_summary") if isinstance(performance, dict) else None
        for row in summary[:16] if isinstance(summary, list) else []:
            if not isinstance(row, dict):
                continue
            availability = shown.one(row.get("mark_availability"), _code)
            price = shown.one(row.get("mark_price_quote"), _amount)
            marks.append({
                "pair": shown.one(row.get("trading_pair"), _pair), "availability": availability, "price": price,
                "observed_at": shown.one(row.get("mark_observed_at"), _epoch_s),
                # Helm publishes a price and calls it unavailable: never show it as a mark.
                "contradiction": availability not in (None, "available") and price is not None,
            })
    assumptions = payload.get("simulation_assumptions")
    controls = helm.get("controls") if isinstance(helm.get("controls"), dict) else None
    transport = payload.get("candle_transport")
    twin = payload.get("twin_divergence")
    return {
        "paper_label": shown.one(payload.get("execution_mode"), _code),
        "image_sha256": shown.one((helm.get("image") or {}).get("sha256") if isinstance(helm.get("image"), dict) else None, _code),
        "session_checkpoint_close": shown.one((helm.get("session") or {}).get("checkpoint_close") if isinstance(helm.get("session"), dict) else None, _code),
        "restored": shown.one(payload.get("restored"), _flag),
        "risk_detail": {
            "observed_at_ms": shown.one(risk.get("observed_at_ms"), _epoch_ms),
            "day": shown.one(risk.get("day"), _revision),
            "day_baseline_pnl": shown.one(risk.get("day_baseline_pnl"), _signed),
            "peak_pnl": shown.one(risk.get("peak_pnl"), _signed),
            "native_marked_pnl": shown.one(risk.get("native_marked_pnl"), _signed),
            "protected_exits": shown.one(risk.get("protected_exits"), _code),
            "scope_of_latch": shown.one(risk.get("scope_of_latch"), _plain),
            "complete": shown.one(risk.get("complete"), _flag),
            "acknowledgements": None if acks is None else {
                "count": len(acks),
                "recent": [shown.pick(row, {"action": _code, "status": _code, "effective_at_ms": _epoch_ms}) for row in acks[-5:] if isinstance(row, dict)],
            },
        },
        "liquidity": None if liquidity is None else {
            "pairs": pairs,
            "messages": shown.one(liquidity.get("messages"), _amount),
            "failures": shown.one(liquidity.get("failures"), _amount),
            "failures_by_stage": shown.pick(liquidity.get("failures_by_stage"), {"connect": _amount, "receive": _amount}),
            "fresh_book_pairs": shown.one(liquidity.get("fresh_book_pairs"), _amount),
            "acknowledged_pairs": shown.one(liquidity.get("acknowledged_pairs"), _amount),
            "stale_inputs": shown.one(liquidity.get("stale_inputs"), _amount),
            "books5": stream("books5"), "trades": stream("trades"),
        },
        "candle_transport": shown.pick(transport, {"sessions": _amount, "failures": _amount}),
        "assumptions": shown.pick(assumptions, {"book_depth": _amount, "queue_priority_verified": _flag, "quote": _amount, "trade_participation": _amount}),
        "controls": shown.pick(controls, {"bound": _flag, "last_sequence": _amount}),
        "marks": marks,
        "twin_divergence_keys": len(twin) if isinstance(twin, dict) else None,
    }


def read_helm_executors(
    path: Path, *, now: float, cursor: str | None = None, limit: int = DEFAULT_PAGE,
    since: float | None = None, until: float | None = None, maximum: int = MAX_PAGE,
) -> dict[str, Any]:
    """One page of every Helm executor the owner published, newest first by (opened_at, id), with a stable cursor.

    Only the status file Condor already reads is used; no owner endpoint is crawled. ``published`` is the owner's row
    count, ``returned`` the rows on this page and ``in_window`` the rows still ahead of the cursor inside the window.
    """
    base, payload, generated = _load_status(path, now)
    if payload is None:
        return {**base, "executors": None}
    shown = _Projection()
    result = _executor_rows(payload, shown)
    if result is None:
        return {**base, "state": "STALE" if now - generated > STALE_AFTER_SECONDS else "FRESH", "reason": "HELM_NO_EXECUTOR_LIST", "executors": None}
    rows, incomplete = result
    chunk = page_rows(rows, time_field="opened_at", cursor=cursor, limit=limit, since=since, until=until, maximum=maximum)
    stale = now - generated > STALE_AFTER_SECONDS
    return {
        **base, "state": "STALE" if stale else "FRESH", "reason": "HELM_STATUS_STALE" if stale else "HELM_STATUS_FRESH",
        "generated_at": generated,
        "executors": {
            "published": len(rows), "returned": len(chunk["rows"]), "rows": chunk["rows"], "next_cursor": chunk["next_cursor"],
            "in_window": chunk["in_window"], "untimed": chunk["untimed"], "windowed": chunk["windowed"],
            "complete": not incomplete, "incomplete": incomplete, "withheld": shown.withheld,
            "ordering": "opened_at descending, then id descending",
        },
    }


EXECUTOR_COLUMNS = (
    "id", "pair", "state", "lifecycle", "policy", "stop_reason", "submission_at", "deadline_at", "terminal_observed_at",
    "close_type", "opened_at", "closed_at", "entry_price", "amount", "filled_quote", "fees", "pnl", "fill_tier",
)


def read_helm_status(path: Path, *, now: float) -> dict[str, Any]:
    """Return ``{"state", "reason", "bot", "observed_at", "status"}``; ``status`` is None unless readable."""
    base, payload, generated = _load_status(path, now)
    if payload is None:
        return base
    helm = payload["helm"]
    shown = _Projection()
    symbols: list[dict[str, Any]] = []
    recipes: list[str] = []
    gates: list[dict[str, Any]] = []
    inputs: dict[str, Any] | None = None
    controllers = payload.get("controllers") if isinstance(payload.get("controllers"), list) else []
    for controller in controllers[:4]:
        if isinstance(controller, dict):
            # The controller's own acquisition gate (helm_v5.get_status_summary): 'ready' only when nothing holds new
            # buys, else e.g. symbol_fault with the faulted pairs in the note.
            gates.append(shown.pick(controller, {"gate": _code, "note": _note}))
        info = controller.get("custom_info") if isinstance(controller, dict) else None
        if isinstance(info, dict) and inputs is None:
            inputs = _inputs(info, shown)  # Helm runs one controller; the first one that publishes is shown
        if not isinstance(info, dict) or not isinstance(info.get("symbols"), dict):
            continue
        recipe = shown.one(info.get("recipe_version"), _code)
        if recipe is not None and recipe not in recipes:
            recipes.append(recipe)
        portfolio = info.get("portfolio") if isinstance(info.get("portfolio"), dict) else {}
        holds = portfolio.get("candidate_holds") if isinstance(portfolio.get("candidate_holds"), dict) else {}
        active = _active_amounts(payload, controller.get("id"), shown)
        for pair, row in list(info["symbols"].items())[:16]:
            if not isinstance(pair, str) or not PAIR.fullmatch(pair) or not isinstance(row, dict):
                shown.withheld += 1
                continue
            symbols.append({
                "pair": pair,
                "status": shown.one(row.get("status"), _code),
                "candidate_hold": shown.one(holds.get(pair), _code),
                "bag": shown.bag(row.get("bag")),
                "active_amounts": active.get(pair, []) if active is not None else None,
                "last_decision": shown.pick(row.get("last_decision"), {"at": _epoch_s, "reason": _code}),
                "signal": shown.one(row.get("signal"), lambda signal: shown.pick(signal, {
                    **_signal_fields(signal),
                    "at": _epoch_s,
                    "candle_open": lambda value: _epoch_s(value) if type(value) is int else None,
                    "close": _signal_decimal,
                    "rsi": lambda value: _signal_decimal(value, maximum=100),
                    "previous_rsi": lambda value: _signal_decimal(value, maximum=100),
                    "rsi_length": _revision,
                    "oversold": lambda value: _signal_decimal(value, maximum=100),
                    "atr_fraction": _signal_decimal,
                    "atr_length": _revision,
                    "min_atr_fraction": _signal_decimal,
                    "max_atr_fraction": _signal_decimal,
                    "decision": lambda value: shown.pick(value, {"enter": _flag, "reason": _code}),
                })),
            })
    rejections = helm.get("control_rejections") if isinstance(helm.get("control_rejections"), dict) else None
    recent = rejections.get("recent") if rejections and isinstance(rejections.get("recent"), list) else []
    # Newest first by the runtime's own time, whatever order the file keeps.
    recent = sorted((row for row in recent if isinstance(row, dict)), key=lambda row: _epoch_ms(row.get("at_ms")) or 0, reverse=True)
    reasons = payload.get("reasons") if isinstance(payload.get("reasons"), list) else None
    image = helm.get("image") if isinstance(helm.get("image"), dict) else {}
    status = {
        "generated_at": generated,
        "age_s": max(0.0, now - generated),
        "ready": shown.one(payload.get("ready"), _flag),
        "failure": shown.one(payload.get("failure"), _plain),
        "failure_reported": payload.get("failure") is not None,
        # Native reasons are "<owner>: <detail>" sentences (component_paper_runtime), so they are plain text, not codes.
        "reasons": None if reasons is None else [value for value in (shown.one(reason, _plain) for reason in reasons[:16]) if value is not None],
        "steps": shown.one(payload.get("steps"), _amount),
        "actions": shown.one(payload.get("actions"), _amount),
        "phase": shown.one(helm.get("phase"), _code),
        "profile_id": shown.one(helm.get("profile_id"), _code),
        "entries_held": shown.one(helm.get("entries_held"), _code),
        "operator_entry_paused": shown.one(helm.get("operator_entry_paused"), _flag),
        "kill_switch": shown.one(helm.get("kill_switch"), _flag),
        "adaptive_actions": shown.one(helm.get("adaptive_actions"), _code),
        "funding": shown.one(helm.get("funding"), _code),
        "image_tag": shown.one(image.get("tag"), _code),
        "shutdown": shown.pick(helm.get("shutdown"), {"checkpoint": _flag, "clean": _flag}),
        "mandate": shown.pick(helm.get("mandate"), {"mandate_id": _code, "revision": _revision, "revocation_id": _code, "state": _code, "valid_until_ms": _epoch_ms, "effective_until_ms": _epoch_ms}),
        "risk": shown.pick(helm.get("native_risk"), {
            "reason": _code, "latched": _flag, "daily_loss_use": _amount, "drawdown_use": _amount, "risk_reference_quote": _amount, "unit": _code,
            # Helm's status does not publish its limit fractions today; they pass through when it starts to (null until then).
            "max_daily_loss_fraction": _limit_fraction, "max_drawdown_fraction": _limit_fraction,
            "configured_limits": lambda limits: shown.pick(limits, {"max_daily_loss_fraction": _limit_fraction, "max_drawdown_fraction": _limit_fraction}),
        }),
        "control_rejections": None if rejections is None else {
            "count": shown.one(rejections.get("count"), _amount),
            "recent": [shown.pick(row, {"action": _code, "at_ms": _epoch_ms, "reason": _plain}) for row in recent[:5]],
        },
        "symbols": symbols,
        "gates": gates,
        # One recipe across controllers, or None when none or several are published (never a guess).
        "recipe_version": recipes[0] if len(recipes) == 1 else None,
        "money": _money(payload),
        "boot_id": shown.one(payload.get("process_boot_id"), _code),
        "executors": _executors(payload, shown),
        "inputs": inputs,
        "evidence": _evidence(payload, helm, shown),
    }
    status["withheld"] = shown.withheld
    stale = now - generated > STALE_AFTER_SECONDS
    return {**base, "state": "STALE" if stale else "FRESH", "reason": "HELM_STATUS_STALE" if stale else "HELM_STATUS_FRESH", "status": status}
