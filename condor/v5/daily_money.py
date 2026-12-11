"""Pure, spot-only daily projection of the existing five-minute money record.

Money stays Decimal/text. Endpoints are the first and last *recorded* sample
inside the UTC day, including gap rows. We never substitute an earlier value.
Separately, the first and last samples that actually carry equity are reported
as observed values with their own times; they never replace the endpoints.
"""

from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_EVEN, localcontext
from typing import Any

from .money import DAY_MS, DECIMAL, MAX_ROWS, SLOT_MS

UNAVAILABLE = "UNAVAILABLE"
BOTS = ("v5", "helm")
# Match the nominal retention of the two-bot, five-minute record.
MAX_REPORT_DAYS = MAX_ROWS // (len(BOTS) * (DAY_MS // SLOT_MS))
COUNTER_UNAVAILABLE_REASON = (
    "realized PnL and fees unavailable: owner provides neither restore-aware "
    "accounting lineage nor authoritative interval totals"
)


def _value(row: dict, field: str) -> Decimal | None:
    value = row.get(field)
    if row.get("gap") or not isinstance(value, str) or not DECIMAL.fullmatch(value):
        return None
    return Decimal(value)


def daily_report(rows: list[dict], start_ms: int, end_ms: int, as_of_ms: int | None = None) -> list[dict[str, Any]]:
    """One row per UTC day per bot in [start_ms, end_ms), newest day first.

    Bounds must be UTC midnights. A missing day/bot still gets an explicit
    unavailable row. Duplicate samples count once for coverage; all samples
    still participate in endpoint selection. No process state or wall clock.
    """
    if any(type(bound) is not int or bound % DAY_MS for bound in (start_ms, end_ms)) or end_ms <= start_ms:
        raise ValueError("report bounds must be increasing UTC midnights in milliseconds")
    if as_of_ms is None:
        as_of_ms = end_ms
    if type(as_of_ms) is not int:
        raise ValueError("as_of_ms must be integer milliseconds")
    grouped: dict[tuple[int, str], list[dict]] = {}
    for row in rows:
        if (isinstance(row, dict) and row.get("bot") in BOTS
                and type(row.get("at_ms")) is int and start_ms <= row["at_ms"] < end_ms
                and row["at_ms"] <= as_of_ms):
            grouped.setdefault((row["at_ms"] // DAY_MS * DAY_MS, row["bot"]), []).append(row)
    out = []
    # Accepted source amounts have at most 18 integer and 30 fractional digits.
    # 120 digits covers subtraction and the percentage's 12-place rounding.
    with localcontext() as context:
        context.prec = 120
        for day in range(end_ms - DAY_MS, start_ms - 1, -DAY_MS):
            for bot in BOTS:
                samples = sorted(grouped.get((day, bot), []), key=lambda row: row["at_ms"])
                first, last = (samples[0], samples[-1]) if samples else ({}, {})
                slots = {(row["at_ms"] - day) // SLOT_MS for row in samples}
                gaps = sum(bool(row.get("gap")) for row in samples)
                values = {slot for row in samples if not row.get("gap")
                          and any(_value(row, field) is not None for field in ("equity", "realized", "unrealized", "fees"))
                          for slot in [(row["at_ms"] - day) // SLOT_MS]}
                in_progress = day <= as_of_ms < day + DAY_MS
                partial = 0 not in slots or 287 not in slots or as_of_ms < day + DAY_MS
                # A day that is not over has only produced the slots whose start is at or before as_of_ms. Coverage and
                # "missing" count against those, never against the 288 slots of a whole day that has not happened yet.
                elapsed = min(DAY_MS // SLOT_MS, (as_of_ms - day) // SLOT_MS + 1) if in_progress else DAY_MS // SLOT_MS
                # accounting_since_ms is the minimum retained fill timestamp
                # (engine ee8ca6ad), not restore-aware accounting lineage. A
                # restore can preserve it while replacement fees catch up.
                # Neither bot's record carries a sufficient owner contract for
                # daily counter deltas, so do not infer them from any counters.
                units = set()
                for row in samples:
                    if not row.get("gap"):
                        quote = row.get("unit")
                        units.add(quote if isinstance(quote, str) and quote.strip() else None)
                known_units = units - {None}
                unit = next(iter(units)) if len(units) == 1 else None

                def endpoint(row: dict, field: str) -> str:
                    value = _value(row, field)
                    return format(value, "f") if value is not None and unit is not None else UNAVAILABLE

                # Observed equity: the first and last samples that carry an equity value, with their times. These are
                # owner facts the boundary endpoints hide when a boundary sample is a gap; they are not a change basis.
                carrying = [row for row in samples if _value(row, "equity") is not None] if unit is not None else []
                observed_first, observed_last = (carrying[0], carrying[-1]) if carrying else ({}, {})

                change = UNAVAILABLE
                start, end = _value(first, "equity"), _value(last, "equity")
                if (unit is not None and len(samples) > 1 and first["at_ms"] != last["at_ms"]
                        and start is not None and end is not None):
                    change = format(end - start, "f")
                change_pct = UNAVAILABLE
                if change != UNAVAILABLE and start is not None and start > 0:
                    change_pct = format((Decimal(change) * 100 / start).quantize(
                        Decimal("0.000000000001"), rounding=ROUND_HALF_EVEN), "f")
                reasons = sorted({str(row["gap"]) for row in samples if row.get("gap")})
                so_far = " so far" if in_progress else ""
                note = (f"{len(slots)}/{elapsed} slots present{so_far}; {len(values)}/{elapsed} with values{so_far}; "
                        f"{max(0, elapsed - len(slots))} missing slots{so_far}; {gaps} gap samples; "
                        f"{len(samples) - len(slots)} duplicate-slot samples; "
                        f"{'partial day' if partial else 'day boundary slots present'}")
                if in_progress:
                    note += f"; day not finished: {elapsed} of 288 slots have started"

                if reasons:
                    note += "; " + "; ".join(reasons)
                if len(known_units) > 1:
                    note += "; unit changed: amounts unavailable"
                if None in units:
                    note += "; unit missing or blank in non-gap sample: amounts unavailable"
                if not units:
                    note += "; no non-gap samples: amounts unavailable"
                note += "; " + COUNTER_UNAVAILABLE_REASON
                # The record has no cash, held value, or execution counts. Never
                # derive these from equity/PnL or confuse samples with fills.
                out.append({
                    "day": day, "date": datetime.fromtimestamp(day // 1000, timezone.utc).date().isoformat(),
                    "bot": bot, "unit": unit if unit is not None else UNAVAILABLE,
                    "first_at_ms": first.get("at_ms"), "last_at_ms": last.get("at_ms"),
                    "equity_start": endpoint(first, "equity"), "equity_end": endpoint(last, "equity"),
                    "equity_change": change, "equity_change_pct": change_pct,
                    "equity_first_observed": endpoint(observed_first, "equity"),
                    "equity_first_observed_at_ms": observed_first.get("at_ms"),
                    "equity_last_observed": endpoint(observed_last, "equity"),
                    "equity_last_observed_at_ms": observed_last.get("at_ms"),
                    "realized_pnl": UNAVAILABLE, "fees": UNAVAILABLE,
                    "unrealized_pnl_end": endpoint(last, "unrealized"),
                    "buys": UNAVAILABLE, "sells": UNAVAILABLE, "fills": UNAVAILABLE,
                    "cash_end": UNAVAILABLE, "held_value_end": UNAVAILABLE,
                    "samples": len(samples), "expected_samples": 288, "present_slots": len(slots),
                    "elapsed_slots": elapsed, "in_progress": in_progress,
                    "value_slots": len(values), "missing_slots": max(0, elapsed - len(slots)), "gaps": gaps,
                    "partial": partial, "data_quality": note,
                })
    return out
