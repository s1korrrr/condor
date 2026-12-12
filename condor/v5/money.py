"""Money samples for the V5 dashboard Money page (read-only, paper).

No owner publishes equity or P&L over time, so the dashboard keeps its own small record: every few minutes it
reads the same validated owner sections the pages already read (V5 wallet and lifetime accounting, the Helm
runtime status) and appends one row per bot to a JSON-lines file in its own runtime state. A failed or stale read
is recorded as a gap row with its reason, never as a number. There is no backfill: the record starts when the
sampler first runs. Nothing here writes anywhere but the dashboard's own state directory.
"""

from __future__ import annotations

import json
import os
import re
import threading
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

SAMPLE_INTERVAL_S = 300
SLOT_MS = SAMPLE_INTERVAL_S * 1000
DAY_MS = 86_400_000


def seconds_to_next_slot(now_ms: int) -> float:
    """Sleep to the next 5-minute UTC slot boundary, so samples sit on one grid instead of drifting."""
    return SAMPLE_INTERVAL_S - (now_ms / 1000) % SAMPLE_INTERVAL_S
MAX_ROWS = 2 * 24 * 12 * 31  # two bots, five-minute samples, about a month
# The owner's accounting publishes exact Decimal text with 25-28 fraction digits
# (realized_pnl_quote "114.1396691483993272381433853"); 24 recorded them as unknown.
DECIMAL = re.compile(r"-?\d{1,18}(?:\.\d{1,30})?")


_SESSION_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}")


def _session_id(value: Any) -> str | None:
    """The owner's own run id (its boot id), or None. Never made up: a missing id stays missing."""
    return value if isinstance(value, str) and _SESSION_ID.fullmatch(value) else None


def _decimal(value: Any) -> str | None:
    """Owner decimal text passes as text; anything else is unknown (never converted to float here)."""
    return value if isinstance(value, str) and DECIMAL.fullmatch(value) else None


_OWNER_REASON = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_:,.\-]{0,79}")


def _reason_suffix(read: Any) -> str:
    """The owner's own reason code for an unusable read, kept beside its state: " (missing_fresh_marks:BNB)"."""
    reason = read.get("reason") if isinstance(read, dict) else None
    return f" ({reason})" if isinstance(reason, str) and _OWNER_REASON.fullmatch(reason) else ""


GAP_LIMIT = 200


def _bounded_gap(reasons: list[str]) -> str:
    """Join gap reasons within GAP_LIMIT characters, cutting between reasons, never inside one; "+N more" says how many."""
    kept: list[str] = []
    for index, reason in enumerate(reasons):
        text = "; ".join([*kept, reason])
        left = len(reasons) - index - 1
        if len(text) + (len(f"; +{left} more") if left else 0) > GAP_LIMIT:
            break
        kept.append(reason)
    dropped = len(reasons) - len(kept)
    if not kept:
        return f"+{dropped} more" if dropped > 1 else reasons[0][:GAP_LIMIT]
    return "; ".join(kept) + (f"; +{dropped} more" if dropped else "")


def v5_row(wallet: dict | None, accounting: dict | None, now_ms: int) -> dict[str, Any]:
    """One V5 row from validated wallet and accounting reads (as returned by the paper read bridge)."""
    row: dict[str, Any] = {"bot": "v5", "at_ms": now_ms}
    usable = lambda read: isinstance(read, dict) and read.get("state") == "available" and isinstance(read.get("data"), dict)  # noqa: E731
    if not usable(wallet) or not usable(accounting):
        reasons = [
            f"{name}: {read.get('state') if isinstance(read, dict) else 'unavailable'}{_reason_suffix(read)}"
            for name, read in (("wallet", wallet), ("accounting", accounting))
            if not usable(read)
        ]
        return {**row, "gap": _bounded_gap(reasons)}
    if (
        any(not isinstance(wallet.get(key), str) or not wallet[key].strip() or wallet[key] != accounting.get(key)
            for key in ("bot_id", "snapshot_id"))
        or type(wallet.get("generated_at_ms")) is not int
        or type(accounting.get("generated_at_ms")) is not int
        or wallet["generated_at_ms"] != accounting["generated_at_ms"]
    ):
        return {**row, "gap": "wallet/accounting snapshot mismatch"}
    data, totals = wallet["data"], accounting["data"]
    program = totals.get("program") if isinstance(totals.get("program"), dict) else {}
    coins = {}
    controllers = totals.get("controllers") if isinstance(totals.get("controllers"), dict) else {}
    for controller, values in list(controllers.items())[:16]:
        coin = controller.rsplit("_", 1)[-1].upper()
        if isinstance(values, dict) and re.fullmatch(r"[A-Z0-9]{2,10}", coin):
            coins[coin] = {"realized": _decimal(values.get("realized_pnl_quote")), "unrealized": _decimal(values.get("unrealized_pnl_quote"))}
    source = wallet.get("source") if isinstance(wallet.get("source"), dict) else {}
    return {
        **row,
        "session_id": _session_id(source.get("boot_id")),
        "snapshot_at_ms": wallet["generated_at_ms"],
        "unit": data.get("unit") if isinstance(data.get("unit"), str) and len(data["unit"]) <= 12 else None,
        "equity": _decimal(data.get("equity_quote")),
        "initial_funding": _decimal(data.get("initial_funding_quote")),
        "external_flows": _decimal(data.get("external_cash_flows_quote")),
        "realized": _decimal(program.get("realized_pnl_quote")),
        "unrealized": _decimal(program.get("unrealized_pnl_quote")),
        "fees": _decimal(program.get("fees_paid_quote")),
        "coins": coins,
    }


def helm_row(helm: dict | None, now_ms: int) -> dict[str, Any]:
    """One Helm row from the Helm status projection; no published money is a gap, not zero."""
    row: dict[str, Any] = {"bot": "helm", "at_ms": now_ms}
    if not isinstance(helm, dict) or helm.get("state") != "FRESH" or not isinstance(helm.get("status"), dict):
        state = helm.get("reason") if isinstance(helm, dict) else "unavailable"
        return {**row, "gap": str(state)[:200]}
    money = helm["status"].get("money")
    if not isinstance(money, dict) or money.get("realized") is None and money.get("unrealized") is None:
        return {**row, "gap": "HELM_MONEY_NOT_PUBLISHED"}
    status = helm["status"]
    generated = status.get("generated_at")
    # The owner's run id and image tell two Helm runs apart (r5 and r6 were one "helm" series); the valuation time is
    # the owner's own status time, not the time this dashboard read it.
    return {**row, "realized": money.get("realized"), "unrealized": money.get("unrealized"),
            "session_id": _session_id(status.get("boot_id")), "image_tag": _session_id(status.get("image_tag")),
            "valued_at_ms": int(generated * 1000) if type(generated) in (int, float) and generated > 0 else None}


class MoneyLedger:
    """Append-only JSON-lines record in the dashboard's runtime state, trimmed to MAX_ROWS."""

    def __init__(self, root: Path):
        self.dir = root / "money"
        self.dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.dir.is_symlink():
            raise ValueError("money state directory may not be a symlink")
        self.path = self.dir / "samples.jsonl"
        self._lock = threading.Lock()

    def append(self, rows: list[dict[str, Any]]) -> None:
        with self._lock:
            with open(self.path, "ab+") as handle:
                # A crash can leave an unterminated last line; start on a fresh line so the next row stays whole.
                end = handle.seek(0, os.SEEK_END)
                if end:
                    handle.seek(end - 1)
                    if handle.read(1) != b"\n":
                        handle.write(b"\n")
                for row in rows:
                    handle.write((json.dumps(row, separators=(",", ":"), allow_nan=False) + "\n").encode())
            if self.path.stat().st_size > MAX_ROWS * 600:
                kept = self._lines()[-MAX_ROWS:]
                temporary = self.path.with_suffix(".tmp")
                temporary.write_text("".join(line + "\n" for line in kept), encoding="utf-8")
                os.replace(temporary, self.path)

    def _lines(self) -> list[str]:
        try:
            return [line for line in self.path.read_text(encoding="utf-8").splitlines() if line.strip()]
        except FileNotFoundError:
            return []

    def read(self, since_ms: int) -> list[dict[str, Any]]:
        rows = []
        with self._lock:
            lines = self._lines()
        for line in lines:
            try:
                row = json.loads(line)
            except ValueError:
                continue  # a torn last line from a crash is skipped, never repaired into a value
            if isinstance(row, dict) and type(row.get("at_ms")) is int and row["at_ms"] >= since_ms:
                rows.append(row)
        return rows


def _value(row: dict[str, Any], field: str) -> Decimal | None:
    value = row.get(field)
    if row.get("gap") or not isinstance(value, str) or not DECIMAL.fullmatch(value):
        return None
    try:
        return Decimal(value)
    except InvalidOperation:
        return None


def daily(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """V5 per UTC day from the whole record: first and last values, changes, samples, gaps and slots with values."""
    days: dict[int, dict[str, Any]] = {}
    for row in sorted((row for row in rows if row.get("bot") == "v5"), key=lambda row: row["at_ms"]):
        day = row["at_ms"] // DAY_MS * DAY_MS
        entry = days.setdefault(day, {"day": day, "samples": 0, "gaps": 0, "slots": set(), "equity_slots": set(), "first": None, "last": None, "equity_first": None, "equity_last": None})
        entry["samples"] += 1
        if row.get("gap"):
            entry["gaps"] += 1
        elif _value(row, "equity") is not None or _value(row, "realized") is not None:
            entry["slots"].add(row["at_ms"] // SLOT_MS)  # a restart can sample one slot twice
            entry["first"] = entry["first"] or row
            entry["last"] = row
            if _value(row, "equity") is not None:
                entry["equity_slots"].add(row["at_ms"] // SLOT_MS)
                entry["equity_first"] = entry["equity_first"] or row
                entry["equity_last"] = row
    out = []
    for entry in sorted(days.values(), key=lambda entry: entry["day"], reverse=True):
        first, last = entry.pop("first"), entry.pop("last")
        equity_first, equity_last = entry.pop("equity_first"), entry.pop("equity_last")
        entry["valid"] = len(entry.pop("slots"))
        entry["equity_valid"] = len(entry.pop("equity_slots"))

        def pair(field: str, first_row: dict | None, last_row: dict | None) -> tuple[str | None, str | None, str | None]:
            start = _value(first_row, field) if first_row else None
            end = _value(last_row, field) if last_row else None
            change = None if start is None or end is None else format(end - start, "f")
            return (None if start is None else format(start, "f"), None if end is None else format(end, "f"), change)

        equity_start, equity_end, equity_change = pair("equity", equity_first, equity_last)
        _, _, realized_change = pair("realized", first, last)
        out.append({**entry, "equity_start": equity_start, "equity_end": equity_end, "equity_change": equity_change, "realized_change": realized_change,
                    "first_at_ms": first["at_ms"] if first else None, "last_at_ms": last["at_ms"] if last else None,
                    "equity_first_at_ms": equity_first["at_ms"] if equity_first else None, "equity_last_at_ms": equity_last["at_ms"] if equity_last else None})
    return out
