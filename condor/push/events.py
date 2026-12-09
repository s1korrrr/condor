"""Pure alert-event detectors for native push.

Everything here is deterministic: no I/O, no clock (callers pass ``now``), no
SQLite. A detector receives a snapshot read from the native API plus a ``seen``
predicate and returns the events to send and the dedup keys to record. The
worker commits both in one transaction, so an event is announced at most once
per key and a failed read never advances a checkpoint.

Activation semantics follow the Telegram fleet worker: a source's history older
than its activation time is recorded as seen and never announced; rows that can
alert must carry exact economics or the whole batch is rejected (fail closed).
"""

from __future__ import annotations

import hashlib
import math
import re
from collections import defaultdict
from dataclasses import dataclass
from functools import lru_cache
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, Callable, Collection, Iterable, Mapping, Sequence

from condor import fleet_telegram_views as views
from condor import trading_words
from condor.fleet_identity import PAPER_TOKEN, is_paper
from condor.fleet_trade_alerts import economics, fill_key, identity

# --------------------------------------------------------------------------- contract

SEVERITIES = ("info", "notice", "warning", "critical")
_SEVERITY_RANK = {name: rank for rank, name in enumerate(SEVERITIES)}
BOT_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,99}")
DEFAULT_LABELS = {"ok_rsi": "V1", "rsi_modular_v2": "V2", "meridian_v3": "V3"}
FILL_HISTORY_LIMIT = 1000


@dataclass(frozen=True)
class AlertClass:
    id: str
    label: str
    description: str
    default_enabled: bool
    category: str  # UNNotificationCategory identifier; none declares an action


ALERT_CLASSES: dict[str, AlertClass] = {
    c.id: c
    for c in (
        AlertClass(
            "fill_entry",
            "Buy fills",
            "A buy filled on the exchange.",
            True,
            "RSIBOT_FILL",
        ),
        AlertClass(
            "fill_exit",
            "Sell fills",
            "A sell filled on the exchange.",
            True,
            "RSIBOT_FILL",
        ),
        AlertClass(
            "bag",
            "Holdings and trailing stops",
            "A new held bag, or a trailing stop that armed.",
            True,
            "RSIBOT_BAG",
        ),
        AlertClass(
            "risk",
            "Daily-loss pause",
            "The daily-loss limit paused new buys.",
            True,
            "RSIBOT_RISK",
        ),
        AlertClass(
            "health",
            "Bot health",
            "A bot is offline, stopped, its status went stale, or it cannot buy or sell a pair.",
            True,
            "RSIBOT_HEALTH",
        ),
        AlertClass(
            "incident",
            "Service incidents",
            "A service incident opened or recovered.",
            True,
            "RSIBOT_INCIDENT",
        ),
        AlertClass(
            "summary",
            "Daily summary",
            "One fleet summary per UTC day.",
            False,
            "RSIBOT_SUMMARY",
        ),
        AlertClass(
            "market",
            "Market outlook",
            "The market outlook flipped between Risk-on and Risk-off.",
            False,
            "RSIBOT_MARKET",
        ),
        AlertClass(
            "test",
            "Test",
            "A test alert you requested.",
            True,
            "RSIBOT_TEST",
        ),
    )
}
# Always delivered when requested; a device cannot switch its own test alert off.
ALWAYS_ON_CLASSES = frozenset({"test"})


def default_classes() -> dict[str, bool]:
    return {cid: c.default_enabled for cid, c in ALERT_CLASSES.items()}


def severity_rank(severity: str) -> int:
    return _SEVERITY_RANK[severity]


def interruption_level(severity: str) -> str:
    """Apple interruption level. Critical alerts (an entitlement) are never used."""
    return {
        "info": "passive",
        "notice": "active",
        "warning": "time-sensitive",
        "critical": "time-sensitive",
    }[severity]


def digest(*parts: Any, size: int = 24) -> str:
    raw = "\x1f".join(str(part) for part in parts).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:size]


def clean_text(value: Any, limit: int, *, multiline: bool = False) -> str:
    """Control-free, bounded text for a notification (single line unless ``multiline``)."""
    if value is None or isinstance(value, bool):
        return ""
    if multiline:
        text = "\n".join(clean_text(line, limit) for line in str(value).splitlines())
        text = text.strip("\n")
    else:
        text = " ".join(
            "".join(c if c.isprintable() else " " for c in str(value)).split()
        )
    return text if len(text) <= limit else text[: max(limit - 1, 0)].rstrip() + "…"


@dataclass(frozen=True)
class AlertEvent:
    id: str
    cls: str
    severity: str
    title: str
    body: str
    deep_link: str
    collapse_key: (
        str  # apns-collapse-id: a later event with this key replaces the earlier one
    )
    thread_id: str  # aps.thread-id: notifications group per bot
    occurred_at: float
    bot: str | None = None
    bot_tag: str | None = None
    kind: str = ""

    def __post_init__(self) -> None:
        if self.cls not in ALERT_CLASSES:
            raise ValueError("unknown alert class")
        if self.severity not in _SEVERITY_RANK:
            raise ValueError("unknown alert severity")
        if not self.id or len(self.id) > 120:
            raise ValueError("alert id must be 1-120 characters")
        if not self.collapse_key or len(self.collapse_key.encode("utf-8")) > 64:
            raise ValueError("collapse key must be 1-64 bytes")
        if not self.deep_link.startswith("rsibot://"):
            raise ValueError("deep link must use the rsibot scheme")
        if not self.title or not self.body:
            raise ValueError("alert needs a title and a body")
        if not math.isfinite(self.occurred_at):
            raise ValueError("alert time must be finite")

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "cls": self.cls,
            "severity": self.severity,
            "title": self.title,
            "body": self.body,
            "deep_link": self.deep_link,
            "collapse_key": self.collapse_key,
            "thread_id": self.thread_id,
            "occurred_at": self.occurred_at,
            "bot": self.bot,
            "bot_tag": self.bot_tag,
            "kind": self.kind,
        }

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> "AlertEvent":
        return cls(**{key: raw[key] for key in cls.__dataclass_fields__ if key in raw})


@dataclass(frozen=True)
class SourceInfo:
    """What the detectors need to know about one registered bot."""

    key: str  # fleet_trade_alerts.source_key: stable dedup identity of the source
    bot_id: str  # native bot name, e.g. rsi_modular_v2
    tag: str  # "V1" / "V2" / "V3" or a display name; a paper bot's tag ends in "PAPER"
    quote: str = "quote"
    paper: bool = False  # a paper bot: never part of a live fleet total


@dataclass(frozen=True)
class Detection:
    events: tuple[AlertEvent, ...] = ()
    seen: tuple[str, ...] = ()  # dedup keys to record with the events, atomically
    primed: bool = False  # a first snapshot was absorbed silently
    skipped: int = 0  # rows that could not be deduplicated safely
    carried: Mapping[str, Any] | None = None  # watch source: open episodes and episode ledger for the next scan


Seen = Callable[[str], bool]


def bot_tag(
    bot_id: str,
    display_name: str | None = None,
    labels: Mapping[str, str] | None = None,
) -> str:
    """Short bot label for a notification. A paper bot's label always ends in ``PAPER``.

    The paper mark comes from the bot id (the same rule as the dashboard), so neither a
    display name nor a configured ``push.labels`` entry can drop it.
    """
    mapping = {**DEFAULT_LABELS, **(labels or {})}
    paper = is_paper(bot_id)
    if bot_id in mapping:
        tag = clean_text(mapping[bot_id], 16)
    else:
        base = PAPER_TOKEN.sub("_", bot_id).strip("_-") if paper else bot_id
        match = re.search(r"(?:^|[_-])(v\d{1,2})$", base.lower())
        tag = (
            match.group(1).upper()
            if match
            else clean_text(display_name or base, 24) or "Bot"
        )
    if not paper:
        return tag
    core = clean_text(re.sub(r"(?i)(?:^|(?<=[\s_-]))paper(?=[\s_-]|$)", " ", tag), 24)
    return f"{core} PAPER" if core else "PAPER"


def link(section: str, bot_id: str | None = None) -> str:
    if bot_id is not None:
        if not BOT_ID.fullmatch(bot_id):
            raise ValueError("invalid bot id for a deep link")
        if section not in {"overview", "fills", "bag", "risk", "health"}:
            raise ValueError("invalid bot section")
        return f"rsibot://bot/{bot_id}/{section}"
    if section not in {"operations", "market", "overview", "summary", "settings/push"}:
        raise ValueError("invalid section")
    return f"rsibot://{section}"


def _thread(bot_id: str | None, fallback: str) -> str:
    return f"bot:{bot_id}" if bot_id else fallback


def _epoch(value: Any) -> float | None:
    try:
        return views.stamp(value)
    except ValueError:
        return None


def _utc_day(now: float) -> str:
    return datetime.fromtimestamp(now, timezone.utc).strftime("%Y-%m-%d")


_EPOCH_DAY = date(1970, 1, 1)


def day_number(value: Any) -> int | None:
    """Days since the Unix epoch from what an owner publishes as its UTC day.

    The engine's ``daily_entry_risk.utc_day`` is an integer day number (the
    reporting tests carry ``20720``); an ISO ``YYYY-MM-DD`` string is accepted too.
    Anything else is unknown, never guessed.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and math.isfinite(value) and value == int(value):
        return int(value)
    if isinstance(value, str):
        try:
            return (date.fromisoformat(value) - _EPOCH_DAY).days
        except ValueError:
            return int(value) if value.isdecimal() and len(value) <= 7 else None
    return None


def _day_label(number: int) -> str:
    return (_EPOCH_DAY + timedelta(days=number)).isoformat()


def _today_number(now: float) -> int:
    return int(now // 86400)


# --------------------------------------------------------------------------- fills


def _fill_seen_key(row: Mapping[str, Any]) -> str:
    return "fill:" + hashlib.sha256(fill_key(row).encode("utf-8")).hexdigest()


def detect_fills(
    src: SourceInfo,
    rows: Sequence[Mapping[str, Any]],
    *,
    started: float,
    seen: Seen,
    limit: int = FILL_HISTORY_LIMIT,
) -> Detection:
    """Fill events for a bot's recent history, honoring activation time.

    The whole batch is validated before anything is returned: a row with an
    incomplete identity, or a post-activation row without exact economics,
    raises ValueError and nothing advances. A full-limit history that never
    reaches back to activation or to a known fill is a coverage gap, not a quiet
    window, and is rejected too.
    """
    parsed = []
    for row in rows:
        occurred = identity(row)
        if occurred >= started:
            economics(row)
        parsed.append((row, _fill_seen_key(row), occurred))
    if len(rows) >= limit:
        known = any(seen(key) for _, key, _ in parsed)
        if min(occurred for _, _, occurred in parsed) > started and not known:
            raise ValueError("fill history reached its coverage limit")

    new: dict[str, tuple[Mapping[str, Any], float]] = {}
    for row, key, occurred in parsed:
        if key not in new and not seen(key):
            new[key] = (row, occurred)
    groups: dict[
        tuple[str, str, str, str], list[tuple[str, Mapping[str, Any], float]]
    ] = defaultdict(list)
    for key, (row, occurred) in new.items():
        if occurred >= started:
            groups[
                (row["source_db_id"], row["order_id"], row["side"], row["pair"])
            ].append((key, row, occurred))
    events = []
    for (source_db_id, order_id, side, pair), members in sorted(groups.items()):
        members.sort(key=lambda m: (m[2], m[0]))
        values = [economics(m[1]) for m in members]
        amount = sum((v[0] for v in values), Decimal(0))
        gross = sum((v[0] * v[1] for v in values), Decimal(0))
        fee = (
            sum((v[2] for v in values), Decimal(0))
            if all(v[2] is not None for v in values)
            else None
        )
        base, quote = pair.split("-")
        buy = side == "buy"
        body = (
            f"{'Entry' if buy else 'Exit'} filled {views.number(amount)} {base} "
            f"@ {views.number(gross / amount)} · {views.number(gross, money=True)} {quote}"
        )
        if fee is not None:
            body += f" · fee {views.number(fee)} {quote}"
        events.append(
            AlertEvent(
                id="fill:" + digest(src.key, *sorted(m[0] for m in members)),
                cls="fill_entry" if buy else "fill_exit",
                severity="notice",
                title=clean_text(f"{src.tag} · {'BUY' if buy else 'SELL'} {pair}", 100),
                body=clean_text(body, 300),
                deep_link=link("fills", src.bot_id),
                collapse_key="fill:" + digest(src.key, source_db_id, order_id),
                thread_id=_thread(src.bot_id, "fleet"),
                occurred_at=max(m[2] for m in members),
                bot=src.bot_id,
                bot_tag=src.tag,
                kind="entry" if buy else "exit",
            )
        )
    return Detection(tuple(events), tuple(new))


# --------------------------------------------------------------------------- bags


CLOSE_TYPES = {
    "1": "TIME_LIMIT",
    "2": "STOP_LOSS",
    "3": "TAKE_PROFIT",
    "4": "EXPIRED",
    "5": "EARLY_STOP",
    "6": "TRAILING_STOP",
    "7": "INSUFFICIENT_BALANCE",
    "8": "FAILED",
    "9": "COMPLETED",
    "10": "POSITION_HOLD",
}
_CLOSED = frozenset({"closed", "completed", "terminated"})
_LIVE = frozenset({"active", "running", "open", "partially_filled"})


def close_type_name(value: Any) -> str | None:
    if value is None or isinstance(value, bool):
        return None
    text = str(value).strip().upper().removeprefix("CLOSETYPE.")
    return CLOSE_TYPES.get(text, text) or None


def detect_executors(
    src: SourceInfo,
    rows: Sequence[Mapping[str, Any]],
    *,
    started: float,
    seen: Seen,
    primed: bool,
) -> Detection:
    """New held bags and trailing stops that armed.

    A held bag is a position executor that closed with ``POSITION_HOLD`` at or
    after activation. ``trailing_state == "armed"`` is the engine's own word for
    an armed trailing stop; the executor rows carry no arming time, so the first
    snapshot (``primed`` False) is absorbed silently and only later transitions
    announce. Rows without an executor id cannot be deduplicated and are skipped.
    """
    events: list[AlertEvent] = []
    keys: list[str] = []
    skipped = 0
    for row in rows:
        executor_id = row.get("executor_id")
        if (
            not isinstance(executor_id, str)
            or not executor_id
            or len(executor_id) > 200
        ):
            skipped += 1
            continue
        pair = row.get("pair") or row.get("trading_pair")
        if not isinstance(pair, str) or len(pair.split("-")) != 2:
            skipped += 1
            continue
        base, quote = pair.split("-")
        status = str(row.get("normalized_status") or "").lower()
        collapse = "bag:" + digest(src.key, executor_id)
        if (
            status in _CLOSED
            and close_type_name(row.get("close_type")) == "POSITION_HOLD"
        ):
            closed_at = _epoch(row.get("closed_at") or row.get("timestamp"))
            key = "bag:" + executor_id
            if closed_at is None or seen(key):
                continue
            keys.append(key)
            if closed_at < started:
                continue
            amount = views.decimal(row.get("amount_base"))
            price = views.decimal(row.get("price_quote"))
            detail = f"{pair} was retained as a held bag, not sold."
            if amount is not None and amount > 0:
                detail += f" {views.number(amount)} {base}"
                if price is not None and price > 0:
                    detail += f" @ {views.number(price)} {quote}"
                detail += "."
            events.append(
                AlertEvent(
                    id="bag:" + digest(src.key, executor_id, "hold"),
                    cls="bag",
                    severity="notice",
                    title=clean_text(f"{src.tag} · Held bag {pair}", 100),
                    body=clean_text(detail, 300),
                    deep_link=link("bag", src.bot_id),
                    collapse_key=collapse,
                    thread_id=_thread(src.bot_id, "fleet"),
                    occurred_at=closed_at,
                    bot=src.bot_id,
                    bot_tag=src.tag,
                    kind="held",
                )
            )
        elif (
            status in _LIVE and str(row.get("trailing_state") or "").lower() == "armed"
        ):
            key = "trail:" + executor_id
            if seen(key):
                continue
            keys.append(key)
            if not primed:
                continue
            trigger = views.decimal(row.get("trailing_trigger_price"))
            detail = f"Trailing stop armed on {pair}."
            if trigger is not None and trigger > 0:
                detail += f" Trigger {views.number(trigger)} {quote}."
            events.append(
                AlertEvent(
                    id="bag:" + digest(src.key, executor_id, "trail"),
                    cls="bag",
                    severity="notice",
                    title=clean_text(f"{src.tag} · Trailing armed {pair}", 100),
                    body=clean_text(detail, 300),
                    deep_link=link("bag", src.bot_id),
                    collapse_key=collapse,
                    thread_id=_thread(src.bot_id, "fleet"),
                    occurred_at=_epoch(row.get("timestamp")) or started,
                    bot=src.bot_id,
                    bot_tag=src.tag,
                    kind="trailing_armed",
                )
            )
    return Detection(tuple(events), tuple(keys), primed=True, skipped=skipped)


# --------------------------------------------------------------------------- risk rails


def _runtime(payload: Any) -> Mapping[str, Any] | None:
    runtime = payload.get("runtime_status") if isinstance(payload, Mapping) else None
    return runtime if isinstance(runtime, Mapping) else None


def detect_risk(
    src: SourceInfo,
    payload: Any,
    *,
    now: float,
    seen: Seen,
    stale_seconds: float,
) -> Detection:
    """The owner's daily-loss rail paused entries today.

    A rail state is current evidence, not history: it announces once per UTC day
    while the owner's own status is fresh. Missing or malformed rail data is
    silence, never a guess.
    """
    runtime = _runtime(payload)
    daily = runtime.get("daily_entry_risk") if runtime else None
    if not isinstance(daily, Mapping):
        return Detection()
    updated = _epoch(runtime.get("updated_at"))
    if updated is None or not 0 <= now - updated <= stale_seconds:
        return Detection()
    breach = daily.get("breach_day")
    day = day_number(breach if breach is not None else daily.get("utc_day"))
    paused = daily.get("paused") is True
    if not (paused or breach is not None) or day is None or day != _today_number(now):
        return Detection()
    key = f"risk:{day}"
    if seen(key):
        return Detection()
    limit = views.decimal(daily.get("limit_quote"))
    baseline = views.decimal(daily.get("baseline_quote"))
    last = views.decimal(daily.get("last_pnl_quote"))
    body = f"Daily-loss rail reached (UTC {_day_label(day)})"
    body += "; new entries are paused." if paused else "."
    if limit is not None and baseline is not None and last is not None:
        used = max(Decimal(0), baseline - last)
        body += f" Used {views.number(used, money=True)} of {views.number(limit, money=True)} {src.quote}."
    event = AlertEvent(
        id="risk:" + digest(src.key, day),
        cls="risk",
        severity="warning",
        title=clean_text(f"{src.tag} · Daily-loss rail", 100),
        body=clean_text(body, 300),
        deep_link=link("risk", src.bot_id),
        collapse_key="risk:" + digest(src.key, day),
        thread_id=_thread(src.bot_id, "fleet"),
        occurred_at=updated,
        bot=src.bot_id,
        bot_tag=src.tag,
        kind="daily_loss",
    )
    return Detection((event,), (key,))


# --------------------------------------------------------------------------- health


@dataclass(frozen=True)
class Condition:
    """One watched fault with confirmation and recovery delays (no flapping)."""

    key: str
    since: float  # first observation of the current run of bad (or good) readings
    open: bool = False
    clear_since: float | None = None  # first good reading while open

    def to_dict(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "since": self.since,
            "open": self.open,
            "clear_since": self.clear_since,
        }

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> "Condition":
        return cls(
            str(raw["key"]),
            float(raw["since"]),
            bool(raw.get("open", False)),
            None if raw.get("clear_since") is None else float(raw["clear_since"]),
        )


def step_condition(
    previous: Condition | None,
    key: str,
    bad: bool,
    now: float,
    *,
    confirm_seconds: float,
    recover_seconds: float,
) -> tuple[Condition | None, str | None]:
    """Advance a condition by one observation. Returns (state, "opened"|"resolved"|None).

    A fault opens only after ``confirm_seconds`` of continuous bad readings; it
    resolves only after ``recover_seconds`` of continuous good readings. Callers
    skip the step when a reading is unavailable: a gap is not evidence either way.
    """
    if bad:
        if previous is None:
            previous = Condition(key, now)
        if previous.open:
            return Condition(key, previous.since, True, None), None
        if now - previous.since >= confirm_seconds:
            return Condition(key, previous.since, True, None), "opened"
        return previous, None
    if previous is None:
        return None, None
    if not previous.open:
        return None, None
    clear = previous.clear_since if previous.clear_since is not None else now
    if now - clear >= recover_seconds:
        return None, "resolved"
    return Condition(key, previous.since, True, clear), None


OFFLINE_STATES = frozenset(
    {"disconnected", "missing", "retained_only", "stale", "clock_skew"}
)
LIFECYCLE_STATES = frozenset(
    {
        "lifecycle_unavailable",
        "identity_mismatch",
        "identity_unverified",
        "identity_unavailable",
        "stopped",
        "starting",
        "stopping",
        "unknown",
    }
)


def native_status(payload: Any) -> Mapping[str, Any] | None:
    """The orchestration status object, tolerating a ``data`` envelope."""
    if not isinstance(payload, Mapping):
        return None
    inner = payload.get("data")
    if isinstance(inner, Mapping) and isinstance(inner.get("status"), str):
        return inner
    return payload if isinstance(payload.get("status"), str) else None


@dataclass(frozen=True)
class HealthThresholds:
    stale_seconds: float = 300.0  # owner runtime status older than this is stale
    confirm_seconds: float = 180.0  # a fault must persist this long before it alerts
    unreadable_seconds: float = 300.0
    recover_seconds: float = 120.0


_HEALTH_COPY = {
    "offline": ("Owner offline", "critical"),
    "lifecycle": ("Lifecycle invalid", "warning"),
    "stale": ("Status stale", "warning"),
    "unreadable": ("Data unavailable", "warning"),
}


def evaluate_health(
    src: SourceInfo,
    *,
    now: float,
    thresholds: HealthThresholds,
    runtime_payload: Any,
    runtime_ok: bool,
    status_payload: Any,
    conditions: Mapping[str, Condition],
) -> tuple[tuple[AlertEvent, ...], dict[str, Condition | None]]:
    """Health events and the new condition states (None means the condition cleared)."""
    changes: dict[str, Condition | None] = {}
    events: list[AlertEvent] = []

    def advance(code: str, bad: bool, confirm: float, detail: str) -> None:
        key = f"{src.key[:16]}:{code}"
        state, transition = step_condition(
            conditions.get(key),
            key,
            bad,
            now,
            confirm_seconds=confirm,
            recover_seconds=thresholds.recover_seconds,
        )
        if state != conditions.get(key):
            changes[key] = state
        if transition is None:
            return
        title, severity = _HEALTH_COPY[code]
        since = (state or conditions[key]).since
        collapse = "health:" + digest(src.key, code)
        opened = transition == "opened"
        events.append(
            AlertEvent(
                id=("health:" if opened else "health-ok:")
                + digest(src.key, code, since),
                cls="health",
                severity=severity if opened else "info",
                title=clean_text(
                    (
                        f"{src.tag} · {title}"
                        if opened
                        else f"{src.tag} · Recovered: {title}"
                    ),
                    100,
                ),
                body=clean_text(detail if opened else f"{title} cleared.", 300),
                deep_link=link("health", src.bot_id),
                collapse_key=collapse,
                thread_id=_thread(src.bot_id, "fleet"),
                occurred_at=now,
                bot=src.bot_id,
                bot_tag=src.tag,
                kind=code if opened else code + "_resolved",
            )
        )

    runtime = _runtime(runtime_payload) if runtime_ok else None
    if runtime is not None:
        updated = _epoch(runtime.get("updated_at"))
        # A future-dated source clock is not evidence of staleness.
        if updated is not None and now - updated >= -5:
            age = now - updated
            advance(
                "stale",
                age > thresholds.stale_seconds,
                thresholds.confirm_seconds,
                f"Owner status last updated {views.age(age)} ago.",
            )
    # A failed read is evidence of an unreadable source; an unreadable source must not
    # also be read as healthy or stale, so the other conditions are left untouched.
    advance(
        "unreadable",
        not runtime_ok,
        thresholds.unreadable_seconds,
        "Condor cannot read this bot's native status.",
    )
    status = native_status(status_payload)
    if status is not None:
        state = status["status"]
        reason = None
        lifecycle = status.get("lifecycle")
        if isinstance(lifecycle, Mapping) and isinstance(
            lifecycle.get("blocked_reason"), str
        ):
            reason = lifecycle["blocked_reason"]
        known = (
            state == "running" or state in OFFLINE_STATES or state in LIFECYCLE_STATES
        )
        if known:
            advance(
                "offline",
                state in OFFLINE_STATES,
                thresholds.confirm_seconds,
                f"Native status {state}: no fresh owner telemetry.",
            )
            advance(
                "lifecycle",
                state in LIFECYCLE_STATES,
                thresholds.confirm_seconds,
                f"Native status {state}" + (f" ({reason})." if reason else "."),
            )
    return tuple(events), changes


# --------------------------------------------------------------------------- trading capability


@dataclass(frozen=True)
class TradingThresholds:
    # Two fresh owner reports (about 30 s apart) confirm a hard fault; balance limits must
    # outlast normal order churn before they page. Recovery needs two minutes of clear reports.
    confirm_seconds: float = 60.0
    funds_confirm_seconds: float = 900.0
    recover_seconds: float = 120.0
    # A report older than this is a gap: it neither opens nor clears anything.
    max_age_seconds: float = 300.0


FUNDS_REASONS = frozenset({"balance_low", "base_balance_low"})
TRADING_KEY = ":trade:"
def _trading_key(src: SourceInfo, item: Mapping[str, Any]) -> str:
    return f"{src.key[:16]}{TRADING_KEY}{item['side']}:{item['pair'] or '*'}:{item['reason_code']}"


def _trading_scope(key: str) -> tuple[str, str | None, str] | None:
    """(side, pair, reason) back out of a condition key, for the recovery notice."""
    try:
        side, pair, reason = key.split(TRADING_KEY, 1)[1].split(":", 2)
    except (IndexError, ValueError):
        return None
    return side, None if pair == "*" else pair, reason


def evaluate_trading(
    src: SourceInfo,
    *,
    now: float,
    thresholds: TradingThresholds,
    runtime_payload: Any,
    runtime_ok: bool,
    conditions: Mapping[str, Condition],
) -> tuple[tuple[AlertEvent, ...], dict[str, Condition | None]]:
    """A bot that cannot buy or sell a pair: one alert when confirmed, one when it clears.

    Reads the reporting owner's ``trading_capability``. Only restrictions the owner marks as
    alerting count; deliberate strategy waits never do. A missing, unreadable or stale report is
    a gap, not evidence: no condition opens or clears on it (health alerts cover a stale owner).
    """
    if not capability_reported(runtime_payload if runtime_ok else None, now=now,
                               max_age_seconds=thresholds.max_age_seconds):
        return (), {}
    capability = _runtime(runtime_payload)["trading_capability"]
    current = {
        _trading_key(src, item): item for item in capability["restrictions"] if item["alert"]
    }
    prefix = f"{src.key[:16]}{TRADING_KEY}"
    keys = set(current) | {key for key in conditions if key.startswith(prefix)}
    events: list[AlertEvent] = []
    changes: dict[str, Condition | None] = {}
    opened_rows: list[tuple[str, str | None, str]] = []
    resolved_rows: list[tuple[str, str | None, str]] = []
    for key in sorted(keys):
        item = current.get(key)
        scope = _trading_scope(key)
        if scope is None:
            continue
        side, pair, reason = scope
        confirm = thresholds.funds_confirm_seconds if reason in FUNDS_REASONS else thresholds.confirm_seconds
        state, transition = step_condition(
            conditions.get(key), key, item is not None, now,
            confirm_seconds=confirm, recover_seconds=thresholds.recover_seconds,
        )
        if state != conditions.get(key):
            changes[key] = state
        if transition is None:
            continue
        if transition == "opened":
            opened_rows.append((side, pair, reason))
        else:
            resolved_rows.append((side, pair, reason))
    if not opened_rows and not resolved_rows:
        return tuple(events), changes
    # One notification per bot per cycle, describing the bot's state after this cycle: while any
    # restriction stays open the alert lists all of them (a partial recovery never reads as
    # "available again"); "available again" is sent only when nothing remains. One collapse key
    # per bot, so the latest state replaces the previous one on the device.
    merged = {**conditions, **changes}
    remaining = sorted(
        key for key, value in merged.items()
        if key.startswith(prefix) and value is not None and value.open
    )
    collapse = "trading:" + digest(src.key)
    if remaining:
        rows = []
        for key in remaining:
            scope = _trading_scope(key)
            if scope is not None:
                rows.append((*scope, current.get(key)))
        groups: dict[tuple[str, str], list[str]] = {}
        for side, pair, reason, item in rows:
            why = trading_words.describe(side, pair, reason)[1]
            if not trading_words.known(reason) and item is not None and item.get("detail"):
                why += f" ({clean_text(item.get('detail'), 80)})"
            whys = groups.setdefault((pair or "", side), [])
            if why not in whys:
                whys.append(why)
        lines = [
            f"{trading_words.describe(side, pair or None, '')[0]}: {'; '.join(whys)}."
            for (pair, side), whys in sorted(groups.items())
        ]
        blocked = any(item is not None and item.get("state") == "blocked" for *_, item in rows)
        word = "blocked" if blocked else "restricted"
        pairs = sorted(groups)
        if len(pairs) == 1:
            title = f"{trading_words.describe(pairs[0][1], pairs[0][0] or None, '')[0]} {word}"
        else:
            names = sorted({trading_words.short_pair(pair) for pair, _ in pairs})
            title = f"{trading_words.side_title(pairs)} {word}: " + ", ".join(names)
        events.append(
            AlertEvent(
                id="trading:" + digest(src.key, remaining, now),
                # The health class: workers that predate this detector can still deliver it.
                cls="health",
                severity="critical" if any(side in ("sell", "both") for side, *_ in rows) else "warning",
                title=clean_text(f"{src.tag} · {title}", 100),
                body=clean_text(" ".join(lines), 300),
                deep_link=link("health", src.bot_id),
                collapse_key=collapse,
                thread_id=_thread(src.bot_id, "fleet"),
                occurred_at=now,
                bot=src.bot_id,
                bot_tag=src.tag,
                kind="trading_blocked",
            )
        )
    else:
        pairs = sorted({(pair or "", side) for side, pair, _ in resolved_rows})
        if len(pairs) == 1:
            subject = trading_words.describe(pairs[0][1], pairs[0][0] or None, "")[0]
        else:
            names = sorted({trading_words.short_pair(pair) for pair, _ in pairs})
            subject = trading_words.side_title(pairs) + " " + ", ".join(names)
        events.append(
            AlertEvent(
                id="trading-ok:" + digest(src.key, sorted(map(str, resolved_rows)), now),
                cls="health",
                severity="info",
                title=clean_text(f"{src.tag} · {subject} available again", 100),
                body=clean_text(f"{subject} is available again.", 300),
                deep_link=link("health", src.bot_id),
                collapse_key=collapse,
                thread_id=_thread(src.bot_id, "fleet"),
                occurred_at=now,
                bot=src.bot_id,
                bot_tag=src.tag,
                kind="trading_resolved",
            )
        )
    return tuple(events), changes


def _valid_restriction(item: Any) -> bool:
    """Type-strict: an unhashable or mistyped field is malformed, never an exception."""
    if not isinstance(item, Mapping):
        return False
    side, state, code, pair = item.get("side"), item.get("state"), item.get("reason_code"), item.get("pair")
    return (
        isinstance(side, str)
        and side in trading_words.SIDES
        and isinstance(state, str)
        and state in ("restricted", "blocked")
        and isinstance(code, str)
        and re.fullmatch(r"[a-z0-9_]{1,64}", code) is not None
        and (pair is None or (isinstance(pair, str) and re.fullmatch(r"[A-Z0-9]+-[A-Z0-9]+", pair) is not None))
        and type(item.get("alert")) is bool
    )


def capability_reported(runtime_payload: Any, *, now: float, max_age_seconds: float) -> bool:
    """True when the owner's status carries a fresh, well-formed trading capability.

    One unreadable row makes the whole report unusable: dropping it would read as recovery, and
    claiming incident ownership on it would silence the fallback alert.

    The owner's own ``evidence`` word is not enough: the report must also be young by this
    worker's clock, so a frozen status can neither open nor clear a condition.
    """
    runtime = _runtime(runtime_payload)
    capability = runtime.get("trading_capability") if runtime is not None else None
    if (
        not isinstance(capability, Mapping)
        or capability.get("schema_version") != 1
        or capability.get("evidence") != "fresh"
        or not isinstance(capability.get("restrictions"), list)
        or len(capability["restrictions"]) > 500
        or not all(_valid_restriction(item) for item in capability["restrictions"])
    ):
        return False
    updated = _epoch(runtime.get("updated_at"))
    observed = _epoch(capability.get("observed_at"))
    return (
        updated is not None
        and observed is not None
        and -5 <= now - updated <= max_age_seconds
        and -5 <= now - observed <= max_age_seconds
    )


# Host incident codes the trading-capability detector can own, so the same cause is not announced
# twice. They stay visible in Operations and the Alerts tab. Matched on the incident's ``code`` (the
# owner id is ``service:code:observed_at[:sha24(episode)]`` and carries a hash) and only together with
# a current matching restriction (``trading_owned_links``).
TRADING_OWNED_INCIDENT_CODES = frozenset({"buy_admission_issue"})

# (bot, controller_id, pair, reason_code): an incident's structured link to one restriction.
TradingLink = tuple[str, str, str, str]


def trading_owned_links(
    src: "SourceInfo", runtime_payload: Any, *, now: float, max_age_seconds: float
) -> frozenset[TradingLink]:
    """The admission faults this live bot's trading alert already announces.

    The same rule as the fleet summary contract ("One fault, shown once") and the app's
    ``TradingIncidentLink``: a fresh, well-formed capability with an alerting BUY restriction from
    ``native_buy_admission`` that names its controller and pair. Anything less owns nothing, so the
    host incident stays the alert for that cause.
    """
    if src.paper or not capability_reported(runtime_payload, now=now, max_age_seconds=max_age_seconds):
        return frozenset()
    links: set[TradingLink] = set()
    for item in _runtime(runtime_payload)["trading_capability"]["restrictions"]:
        controller, pair = item.get("controller_id"), item.get("pair")
        if (
            item["alert"]
            and item["side"] == "buy"
            and item.get("source") == "native_buy_admission"
            and isinstance(controller, str)
            and controller
            and isinstance(pair, str)
        ):
            links.add((src.bot_id, controller, pair, item["reason_code"]))
    return frozenset(links)


def _incident_trading_link(incident: Mapping[str, Any]) -> TradingLink | None:
    bot, subject = incident.get("bot"), incident.get("subject")
    if not isinstance(bot, str) or not isinstance(subject, Mapping):
        return None
    parts = (subject.get("controller_id"), subject.get("pair"), subject.get("reason_code"))
    if not all(isinstance(part, str) and part for part in parts):
        return None
    return (bot, *parts)  # type: ignore[return-value]


# --------------------------------------------------------------------------- incidents


def detect_incidents(
    store: Any,
    *,
    started: float,
    seen: Seen,
    min_severity: str = "critical",
    labels: Mapping[str, str] | None = None,
    owned_links: Collection[TradingLink] = (),
) -> Detection:
    """Open (and later recovered) host-monitor incidents.

    ``store`` is the ``incident_store`` object of the Operations workspace read.
    Only an available (fresh) store is acted on; a stale one is historical.
    Incidents first seen before activation, or below ``min_severity``, are
    recorded as seen and never announced. A recovery notification is sent only
    for an incident this worker announced, and replaces it (same collapse key).
    """
    if not isinstance(store, Mapping) or store.get("state") != "available":
        return Detection()
    incidents = store.get("incidents")
    if not isinstance(incidents, list):
        return Detection()
    monitor = store.get("monitor")
    anomalies = monitor.get("journal_anomalies", 0) if isinstance(monitor, Mapping) else 0
    journal_incomplete = type(anomalies) is not int or anomalies != 0
    floor = severity_rank(min_severity)
    events: list[AlertEvent] = []
    keys: list[str] = []
    for incident in incidents:
        if not isinstance(incident, Mapping):
            continue
        incident_id = incident.get("id")
        severity = incident.get("severity")
        first = _epoch(incident.get("first_seen_at"))
        if (
            not isinstance(incident_id, str)
            or not incident_id
            or severity not in {"critical", "warning"}
            or first is None
        ):
            continue
        service = clean_text(incident.get("service"), 40) or "stack"
        title = clean_text(incident.get("title"), 90)
        collapse = "incident:" + digest(incident_id)
        opened_key, skip_key, done_key = (
            "inc-open:" + incident_id,
            "inc-skip:" + incident_id,
            "inc-done:" + incident_id,
        )
        if incident.get("state") == "open":
            if seen(opened_key) or seen(skip_key):
                continue
            if first < started or severity_rank(severity) < floor:
                keys.append(skip_key)
                continue
            if severity == "warning" and journal_incomplete and incident.get("current_watch_confirmed") is not True:
                # A deferred incident stays eligible once the current watch corroborates it.
                continue
            if (
                incident.get("code") in TRADING_OWNED_INCIDENT_CODES
                and _incident_trading_link(incident) in owned_links
            ):
                # Owned for now, not forever: no key, so it is reconsidered if ownership lapses.
                continue
            keys.append(opened_key)
            detail = clean_text(incident.get("detail"), 200)
            events.append(
                AlertEvent(
                    id="incident:" + digest(incident_id, "open"),
                    cls="incident",
                    severity="critical" if severity == "critical" else "warning",
                    title=clean_text(f"{service} · {title}" if title else service, 100),
                    body=clean_text(detail or "Host monitor opened an incident.", 300),
                    deep_link=link("operations"),
                    collapse_key=collapse,
                    thread_id="stack",
                    occurred_at=first,
                    kind="incident_open",
                )
            )
        elif (
            incident.get("state") == "resolved"
            and seen(opened_key)
            and not seen(done_key)
        ):
            keys.append(done_key)
            resolved = _epoch(incident.get("resolved_at")) or first
            events.append(
                AlertEvent(
                    id="incident:" + digest(incident_id, "resolved"),
                    cls="incident",
                    severity="info",
                    title=clean_text(f"{service} · Recovered", 100),
                    body=clean_text(f"{title or 'Incident'} resolved.", 300),
                    deep_link=link("operations"),
                    collapse_key=collapse,
                    thread_id="stack",
                    occurred_at=resolved,
                    kind="incident_resolved",
                )
            )
    return Detection(tuple(events), tuple(keys))


# --------------------------------------------------------------------------- razer watch findings

WATCH_SOURCE = "watch"  # the outbox source for the razer watch's incident log
_WATCH_KIND = re.compile(r"[a-z][a-z0-9_]{0,19}")
# rule, then the bot / service / item the watch names, then an optional field: always_on.py ``finding_key``.
_WATCH_KEY = re.compile(
    r"[A-Z][A-Z0-9_]{1,63}:[A-Za-z0-9_.@/-]{0,80}(?::[A-Za-z0-9_.-]{1,40})?"
)
# Findings about the watch itself and its read path. They are loud in the journal and on hc-ping,
# but they do not say that a bot, a container, the loss rail or the disk is in trouble: "warning".
# Everything else, and every rule this table has never heard of, is "critical": a new check of the
# watch must not arrive quieter than the faults it exists to catch.
WATCH_WARNING_RULES = frozenset(
    {
        "CHECK_ERROR", "CHECKS_WRITE_FAILED", "CONFIG_INVALID", "CONFIG_OR_IO_ERROR", "CONFIG_UNREADABLE",
        "CONFIG_WINDOW_START_INVALID", "INCIDENT_WRITE_FAILED", "LOGS_UNAVAILABLE", "MAC_DISK_LOW",
        "MAC_DISK_UNKNOWN", "MAC_READ_FAILED", "MAC_READ_TIMEOUT", "MAC_RECEIPT_STALE",
        "MAC_RECEIPT_TIME_INVALID", "MAC_RECEIPT_WRITE_FAILED", "NO_LOG_SOURCE", "STATE_DIR_MISMATCH",
        "STATE_INVALID", "STATE_WRITE_FAILED", "UNEXPECTED_ERROR", "WATCHDOG_CONFIG_WRITE_FAILED",
        "WATCHDOG_OUTPUT_INVALID", "WATCHDOG_STATUS_FAIL", "WATCHDOG_TIMEOUT",
    }
)
WATCH_RULE_WORDS = {
    "NOT_RUNNING": "container is not running",
    "NOT_HEALTHY": "container is not healthy",
    "CONTAINER_MISSING": "container is missing",
    "CONTAINER_UNREADABLE": "container cannot be read",
    "DUPLICATE_CONTAINER": "two containers for one service",
    "UNEXPECTED_RUNNING_SERVICE": "an unexpected service is running",
    "LIVE_RESTART_POLICY_NOT_NO": "restart policy is not 'no'",
    "RESTARTED": "container restarted",
    "RESTARTED_SINCE_BASELINE": "restarted since the baseline",
    "DOCKER_UNAVAILABLE": "Docker cannot be read",
    "STATUS_STALE": "status file is stale",
    "STATUS_UNREADABLE": "status file cannot be read",
    "STATUS_INVALID": "status file has an invalid field",
    "STATUS_TIME_INVALID": "status file has an invalid time",
    "NOT_READY_TO_TRADE": "bot is not ready to trade",
    "ORDER_COUNT_UNKNOWN": "open order count is unknown",
    "PERSISTENCE_FAILURES": "state persistence is failing",
    "PERSISTENCE_UNKNOWN": "state persistence is unknown",
    "RECONCILIATION_NEEDED": "reconciliation is needed",
    "EVENT_LOOP_STALL": "event loop stalled",
    "LOGS_UNAVAILABLE": "logs cannot be read",
    "NO_LOG_SOURCE": "no log source",
    "LOSS_RAIL_PAUSED": "daily-loss rail paused new entries",
    "LOSS_RAIL_UNKNOWN": "daily-loss rail cannot be read",
    "DISK_BELOW_FLOOR": "free disk space is below the floor",
    "DISK_UNKNOWN": "free disk space cannot be read",
    "WATCH_SILENT": "the watch has gone silent",
    "WATCH_NEVER_RAN": "the watch has never run",
    "WATCH_TIME_INVALID": "the watch time is invalid",
    "STATE_DIR_MISMATCH": "watch state folder differs from the unit's",
    "MAC_TWIN_RUNNING": "a Mac twin is running",
    "MAC_TWIN_RESTART_POLICY": "a Mac twin can restart",
    "MAC_TWIN_NOT_FENCED": "a Mac twin is not fenced",
    "MAC_TWIN_UNKNOWN": "a Mac twin cannot be read",
    "MAC_TWINS_UNKNOWN": "the Mac twins cannot be read",
}
_BOT_WORDS = {"v1": "V1", "v2": "V2", "v3": "V3", "sell-ada": "sell-ADA", "api": "API"}


def watch_finding_key(finding: Mapping[str, Any]) -> str | None:
    """The same key as ``always_on.finding_key`` (rule, bot/service/item, optional field), or None if unusable."""
    rule = finding.get("rule")
    subject = finding.get("bot") or finding.get("service") or finding.get("item") or ""
    field = finding.get("field")
    if not isinstance(rule, str) or not isinstance(subject, str) or not (
        field is None or isinstance(field, str)
    ):
        return None
    key = f"{rule}:{subject}" + (f":{field}" if field else "")
    return key if _WATCH_KEY.fullmatch(key) else None


def watch_finding_severity(rule: str) -> str:
    return "warning" if rule in WATCH_WARNING_RULES else "critical"


def _watch_record_keys(record: Mapping[str, Any], fallback_start: str) -> dict[str, str] | None:
    """{finding key: episode start} for one incident record, or None if the record is unusable.

    The watch writes ``finding_since`` (the exact start of each key's episode). A record from before
    that field existed has only ``verdict.findings``; its keys then start at the record's own time.
    """
    since = record.get("finding_since")
    if since is not None:
        if not isinstance(since, Mapping) or len(since) > 200:
            return None
        found: dict[str, str] = {}
        for key, start in since.items():
            if (
                not isinstance(key, str)
                or not _WATCH_KEY.fullmatch(key)
                or (_stamp(start) if isinstance(start, str) else _epoch(start)) is None
            ):
                return None
            found[key] = str(start)
        return found
    verdict = record.get("verdict")
    findings = verdict.get("findings") if isinstance(verdict, Mapping) else None
    if not isinstance(findings, list) or len(findings) > 200:
        return None
    found = {}
    for finding in findings:
        key = watch_finding_key(finding) if isinstance(finding, Mapping) else None
        if key is None:
            return None
        found[key] = fallback_start
    return found


def _watch_finding_event(kind: str, key: str, start: str, occurred: float) -> AlertEvent:
    rule, _, rest = key.partition(":")
    subject = rest.split(":", 1)[0]
    headline = WATCH_RULE_WORDS.get(rule) or rule.lower().replace("_", " ")
    label = _BOT_WORDS.get(subject.lower(), subject) if subject else "razer watch"
    detail = f"{label}: {headline}." if subject else f"{headline[:1].upper()}{headline[1:]}."
    return AlertEvent(
        id="watchfind:" + digest(kind, key, start),
        cls="incident",
        severity=watch_finding_severity(rule),
        title=clean_text(f"{label} · {headline}", 100),
        body=clean_text(f"{detail} Raised by the razer watch ({rule}); open Operations.", 300),
        deep_link=link("operations"),
        collapse_key="watch:" + digest(kind, key),
        thread_id="stack",
        occurred_at=occurred,
        kind="watch_finding",
    )


LEDGER_PER_KEY = 20  # episode intervals kept per (kind, key); older ones can no longer be replayed from a rotated file


@lru_cache(maxsize=8192)
def _stamp(text: str) -> float | None:
    """Epoch of an ISO time, parsed once: a scan reads the same few thousand stamps again and again."""
    return _epoch(text)


def _ledger_add(ledger: dict[str, dict[str, list[list[str]]]], kind: str, key: str, start: str, last: str) -> None:
    """Record that ``key`` was open from ``start`` to (at least) ``last``; extend the interval of the same start."""
    intervals = ledger.setdefault(kind, {}).setdefault(key, [])
    for interval in intervals:
        if interval[0] == start:
            if (_stamp(last) or 0.0) > (_stamp(interval[1]) or 0.0):
                interval[1] = last
            return
    intervals.append([start, last])
    intervals.sort(key=lambda item: _stamp(item[0]) or 0.0)
    del intervals[:-LEDGER_PER_KEY]


def _parse_carried(carried: Any) -> tuple[dict[str, dict[str, str]], dict[str, dict[str, list[list[str]]]]]:
    """(open episodes, ledger) from what a previous scan returned; anything unusable is dropped, never trusted."""
    if not isinstance(carried, Mapping):
        return {}, {}
    flat = "open" not in carried and "ledger" not in carried  # the first form: {kind: {key: start}}
    raw_open = carried if flat else carried.get("open")
    open_episodes: dict[str, dict[str, str]] = {}
    if isinstance(raw_open, Mapping):
        for kind, episodes in raw_open.items():
            if isinstance(kind, str) and isinstance(episodes, Mapping):
                open_episodes[kind] = {
                    key: start
                    for key, start in episodes.items()
                    if isinstance(key, str) and isinstance(start, str)
                }
    ledger: dict[str, dict[str, list[list[str]]]] = {}
    raw_ledger = {} if flat else carried.get("ledger")
    if isinstance(raw_ledger, Mapping):
        for kind, keyed in raw_ledger.items():
            if not (isinstance(kind, str) and isinstance(keyed, Mapping)):
                continue
            for key, intervals in keyed.items():
                if isinstance(key, str) and isinstance(intervals, list):
                    for item in intervals:
                        if (
                            isinstance(item, list)
                            and len(item) == 2
                            and all(isinstance(part, str) and _stamp(part) is not None for part in item)
                        ):
                            _ledger_add(ledger, kind, key, item[0], item[1])
    return open_episodes, ledger


def detect_watch_findings(
    records: Sequence[Mapping[str, Any]],
    *,
    started: float,
    seen: Seen,
    carried: Mapping[str, Any] | None = None,
) -> Detection:
    """One notification per new razer-watch finding key and episode, from the watch's incident log.

    ``records`` are the parsed lines of the watch's ``incidents.jsonl`` in file order. An incident
    record names the finding keys of one watch run with the start of each key's episode
    (``finding_since``); the dedup key is kind + key + episode start, so a key that stays open alerts
    once, and a key that went away (even while another kept the watch failing) and came back alerts
    again.

    Activation: an episode that began before ``started`` is history, judged by the episode's own start
    (``finding_since``), not by the time of the line that names it: a key first seen at 12:00 whose
    threshold was crossed at 12:05, after activation at 12:02, is the same old episode. History is
    recorded as seen and never announced, and the same episode stays silent when the watch repeats it
    (it repeats an open incident every hour) and when it recovers. Only an episode that begins at or
    after activation announces.

    Recovery: a RESOLVED record closes every episode of its kind and is announced only when the incident
    it closes was announced. The watch repeats an open incident under a new file name, and RESOLVED names
    the newest file, so a repeat of an announced episode inherits the announced-open marker.

    Identity of old records: a record without ``finding_since`` (written before it existed) takes the start
    of the same key in the record before it. ``carried`` is the state the previous scan ended with and
    ``Detection.carried`` returns the new one (the worker keeps it in the outbox): the episodes open at the
    end, and a ledger of every episode interval seen per key. A line replayed from a rotated file finds its
    episode in the ledger, closed ones included, so rotation never gives an old line a new identity.

    Operator notes (REBASELINED) are not findings. A record that cannot be read is counted in ``skipped``
    (the worker reports it); the readable ones still alert.
    """
    events: list[AlertEvent] = []
    keys: list[str] = []
    batch: set[str] = set()
    skipped = 0
    open_episodes, ledger = _parse_carried(carried)

    def known(key: str) -> bool:
        return key in batch or seen(key)

    def remember(key: str) -> bool:
        if known(key):
            return False
        batch.add(key)
        keys.append(key)
        return True

    def old_identity(kind: str, key: str, occurred: float, chain: Mapping[str, str]) -> str | None:
        """The start of the episode a line without finding_since belongs to, or None when it begins a new one."""
        earlier = chain.get(key)
        if earlier is not None and (_stamp(earlier) or occurred + 1) <= occurred:
            return earlier  # the key was in the line before it
        for start, last in ledger.get(kind, {}).get(key, []):
            if (_stamp(start) or occurred + 1) <= occurred <= (_stamp(last) or occurred - 1):
                return start  # a line of a closed (or rotated-out) episode, replayed
        return None

    for record in records:
        if not isinstance(record, Mapping):
            skipped += 1
            continue
        kind, verdict = record.get("kind"), record.get("verdict")
        stamp_value = record.get("utc")
        occurred = _stamp(stamp_value) if isinstance(stamp_value, str) else _epoch(stamp_value)
        if not isinstance(kind, str) or not _WATCH_KIND.fullmatch(kind) or occurred is None:
            skipped += 1
            continue
        if kind == "rebaseline" or verdict == "REBASELINED":
            continue
        incident_file = digest(record.get("file") if isinstance(record.get("file"), str) else "")
        if verdict == "RESOLVED":
            open_episodes[kind] = {}  # the ledger keeps the closed episodes
            opened, done = f"watch-open:{kind}:{incident_file}", f"watch-done:{kind}:{incident_file}"
            if known(opened) and not known(done):
                remember(done)
                events.append(
                    AlertEvent(
                        id="watchok:" + digest(kind, incident_file),
                        cls="incident",
                        severity="info",
                        title=clean_text("razer watch · Recovered", 100),
                        body=clean_text("The razer watch passed; its findings are cleared.", 300),
                        deep_link=link("operations"),
                        collapse_key="watch-ok:" + digest(kind),
                        thread_id="stack",
                        occurred_at=occurred,
                        kind="watch_resolved",
                    )
                )
            continue
        if not isinstance(verdict, Mapping):
            skipped += 1
            continue
        stamp_text = str(record.get("utc"))
        found = _watch_record_keys(record, stamp_text)
        if found is None:
            skipped += 1
            continue
        exact = record.get("finding_since") is not None
        chain = open_episodes.get(kind, {})
        announced_open = False
        current: dict[str, str] = {}
        for key, start in sorted(found.items()):
            if not exact:
                start = old_identity(kind, key, occurred, chain) or start
            current[key] = start
            _ledger_add(ledger, kind, key, start, stamp_text)
            episode, announced = f"watch:{kind}:{key}@{start}", f"watch-ann:{kind}:{key}@{start}"
            if (_stamp(start) if _stamp(start) is not None else occurred) < started:
                remember(episode)  # history: seen, never announced, and silent when the watch repeats it
            elif remember(episode):
                events.append(_watch_finding_event(kind, key, start, occurred))
                remember(announced)
                announced_open = True
            elif known(announced):
                announced_open = True  # a repeat of an episode the phone heard about
        open_episodes[kind] = current
        if announced_open:
            remember(f"watch-open:{kind}:{incident_file}")
    return Detection(
        tuple(events),
        tuple(keys),
        skipped=skipped,
        carried={"open": open_episodes, "ledger": ledger},
    )


# --------------------------------------------------------------------------- summary


@dataclass(frozen=True)
class BotDay:
    tag: str
    quote: str
    fresh: bool
    pnl_day: Decimal | None
    held: int | None
    active: int | None
    wallet: Decimal | None = (
        None  # the owner's account wallet value, in ``wallet_currency``
    )
    wallet_currency: str | None = None
    paper: bool = False


def summarize_bot(
    src: SourceInfo, payload: Any, *, now: float, stale_seconds: float
) -> BotDay:
    runtime = _runtime(payload)
    if runtime is None:
        return BotDay(src.tag, src.quote, False, None, None, None, paper=src.paper)
    updated = _epoch(runtime.get("updated_at"))
    fresh = updated is not None and 0 <= now - updated <= stale_seconds
    summary = (
        runtime.get("summary") if isinstance(runtime.get("summary"), Mapping) else {}
    )

    def count(name: str) -> int | None:
        value = views.decimal(summary.get(name))
        return (
            int(value)
            if value is not None and value >= 0 and value == int(value)
            else None
        )

    day = None
    daily = runtime.get("daily_entry_risk")
    if (
        fresh
        and isinstance(daily, Mapping)
        and day_number(daily.get("utc_day")) == _today_number(now)
    ):
        baseline = views.decimal(daily.get("baseline_quote"))
        last = views.decimal(daily.get("last_pnl_quote"))
        if baseline is not None and last is not None:
            day = last - baseline
    wallet = views.decimal(summary.get("balance_value_quote"))
    currency = summary.get("balance_value_currency")
    if (
        summary.get("balance_value_status") == "UNAVAILABLE"
        or wallet is None
        or wallet < 0
        or not isinstance(currency, str)
        or not currency.strip()
    ):
        wallet, currency = None, None
    return BotDay(
        src.tag,
        src.quote,
        fresh,
        day,
        count("positions_held_count"),
        count("active_executor_count"),
        wallet if fresh else None,
        clean_text(currency, 8) if wallet is not None and fresh else None,
        paper=src.paper,
    )


def fleet_summary(days: Sequence[BotDay], *, now: float) -> AlertEvent:
    """One daily event. Quote currencies are never mixed: a mixed total is UNAVAILABLE.

    The fleet total sums live bots only; a paper bot keeps its own line and is never added.

    The wallet value is the owner's account-wide balance, so bots that share an
    account report the same wallet. It is shown per bot and never summed.
    """
    if not days:
        raise ValueError("a summary needs at least one bot")
    date = _utc_day(now)
    lines = []
    for day in days:
        if not day.fresh:
            lines.append(f"{day.tag}: status unavailable")
            continue
        pnl = (
            f"{views.number(day.pnl_day, signed=True, money=True)} {day.quote} today"
            if day.pnl_day is not None
            else "day PnL unavailable"
        )
        held = "—" if day.held is None else str(day.held)
        active = "—" if day.active is None else str(day.active)
        line = f"{day.tag}: {pnl} · {held} held · {active} active"
        if day.wallet is not None:
            line += f" · wallet {views.number(day.wallet, money=True)} {day.wallet_currency}"
        lines.append(line)
    # The fleet total is live capital only: paper bots are listed above and never summed.
    live = [d for d in days if not d.paper]
    excluded = " (paper excluded)" if len(live) < len(days) else ""
    quotes = {d.quote for d in live}
    if not live:
        lines.append("Fleet today: UNAVAILABLE (no live bots)")
    elif all(d.fresh and d.pnl_day is not None for d in live) and len(quotes) == 1:
        total = sum((d.pnl_day for d in live), Decimal(0))
        lines.append(
            f"Fleet today: {views.number(total, signed=True, money=True)} {next(iter(quotes))}{excluded}"
        )
    else:
        lines.append(
            "Fleet today: UNAVAILABLE (missing data or mixed quote currencies)"
        )
    return AlertEvent(
        id="summary:" + date,
        cls="summary",
        severity="info",
        title=f"Daily summary · {date}",
        body=clean_text("\n".join(lines), 600, multiline=True),
        deep_link=link("summary"),
        collapse_key="summary:daily",
        thread_id="summary",
        occurred_at=now,
        kind="summary",
    )


def summary_due(
    now: float,
    *,
    hour_utc: int,
    minute: int,
    last_date: str | None,
    grace_seconds: float = 6 * 3600,
) -> str | None:
    """The UTC date to summarize now, or None. Never emits a day twice or very late."""
    today = datetime.fromtimestamp(now, timezone.utc)
    scheduled = today.replace(
        hour=hour_utc, minute=minute, second=0, microsecond=0
    ).timestamp()
    date = _utc_day(now)
    if last_date == date or not 0 <= now - scheduled <= grace_seconds:
        return None
    return date


# --------------------------------------------------------------------------- market verdict

VERDICT_THRESHOLD = (
    0.25  # mirrors condor/frontend/src/features/market-picture/pulse.mjs
)
VERDICT_HOLD = 0.10
SMOOTHING_MINUTES = 15
VERDICT_LABELS = {"risk-on": "Risk-on", "risk-off": "Risk-off", "mixed": "Mixed"}


def next_verdict_state(previous: str | None, score: float) -> str:
    if score >= VERDICT_THRESHOLD:
        return "risk-on"
    if score <= -VERDICT_THRESHOLD:
        return "risk-off"
    if previous == "risk-on" and score > VERDICT_HOLD:
        return "risk-on"
    if previous == "risk-off" and score < -VERDICT_HOLD:
        return "risk-off"
    return "mixed"


def smoothed_score(
    samples: Iterable[tuple[float, float]],
    now: float,
    minutes: float = SMOOTHING_MINUTES,
) -> float | None:
    """Trailing mean of (epoch, score) samples inside the window; None when empty."""
    window = [
        s for t, s in samples if now - minutes * 60 < t <= now and math.isfinite(s)
    ]
    return sum(window) / len(window) if window else None


@dataclass(frozen=True)
class VerdictState:
    state: str | None = None
    last_extreme: str | None = None  # last Risk-on / Risk-off seen; the flip baseline


def step_verdict(
    previous: VerdictState, score: float | None, now: float
) -> tuple[VerdictState, AlertEvent | None]:
    """Advance the verdict; announce only a flip between the two extremes.

    The hold band keeps a state until the score crosses back through it, so the
    notification does not flap around the threshold. The first extreme observed
    is a baseline and is never announced.
    """
    if score is None or not math.isfinite(score):
        return previous, None
    state = next_verdict_state(previous.state, score)
    extreme = state if state in ("risk-on", "risk-off") else previous.last_extreme
    event = None
    if state in ("risk-on", "risk-off") and previous.last_extreme not in (None, state):
        event = AlertEvent(
            id="market:" + digest(state, int(now)),
            cls="market",
            severity="notice",
            title=f"Market verdict: {VERDICT_LABELS[state]}",
            body=clean_text(
                f"Flipped from {VERDICT_LABELS[previous.last_extreme]} to {VERDICT_LABELS[state]} "
                f"(score {score:+.2f}; enter ±{VERDICT_THRESHOLD:.2f}, hold ±{VERDICT_HOLD:.2f}).",
                300,
            ),
            deep_link=link("market"),
            collapse_key="market:verdict",
            thread_id="market",
            occurred_at=now,
            kind=state,
        )
    return VerdictState(state, extreme), event


# --------------------------------------------------------------------------- test alert


def make_test_event(request_id: str, *, now: float) -> AlertEvent:
    return AlertEvent(
        id="test:" + request_id,
        cls="test",
        severity="notice",
        title="RSIBOT test alert",
        body="Push delivery works. This was a test you requested; no action is needed.",
        deep_link=link("settings/push"),
        collapse_key="test:" + digest(request_id),
        thread_id="test",
        occurred_at=now,
        kind="test",
    )
