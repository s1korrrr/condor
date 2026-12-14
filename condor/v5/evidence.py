"""Evidence-view support for the V5/Helm dashboard: the gap registry, fill-tier derivation, stable paging,
bounded exports, the served build id and log redaction.

Everything here is a read-only projection helper. Fields an owner does not publish are named by a gap in
``schemas/evidence/gaps.json`` (id, owner, text); the dashboard never fills such a field with a zero, a blank or a
green state. The same file generates ``frontend/src/v5/evidence-gaps.generated.ts``.
"""

from __future__ import annotations

import base64
import binascii
import csv
import hashlib
import io
import json
import logging
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

GAPS_PATH = Path(__file__).parent / "schemas" / "evidence" / "gaps.json"
GAP_ID = re.compile(r"U[0-9]{1,3}")


@dataclass(frozen=True, slots=True)
class Gap:
    id: str
    owner: str
    text: str
    detail: str

    @property
    def label(self) -> str:
        """The visible label: what is missing, its owner and the gap id."""
        return f"{self.text} ({self.owner}, {self.id})"


def _load_gaps() -> dict[str, Gap]:
    document = json.loads(GAPS_PATH.read_text(encoding="utf-8"))
    gaps: dict[str, Gap] = {}
    for item in document["gaps"]:
        gap = Gap(item["id"], item["owner"], item["text"], item["detail"])
        if not GAP_ID.fullmatch(gap.id) or gap.id in gaps:
            raise ValueError(f"invalid or duplicate gap id {gap.id!r}")
        gaps[gap.id] = gap
    return gaps


GAPS: dict[str, Gap] = _load_gaps()


def gap(gap_id: str) -> Gap:
    """The registered gap; an unknown id is a programming error, never a silent blank."""
    return GAPS[gap_id]


def gap_label(gap_id: str) -> str:
    return gap(gap_id).label


def registry() -> list[dict[str, str]]:
    return [{"id": g.id, "owner": g.owner, "text": g.text, "detail": g.detail, "label": g.label} for g in GAPS.values()]


# ---------------------------------------------------------------------------------------------------------------------
# Fill-evidence tier

TIERS = {
    "candle_only": "candle-only",
    "quote_depth_replay": "quote/depth replay",
    "native_paper_receipt": "native paper-engine receipt",
    "venue_confirmed": "venue-confirmed fill",
}
NATIVE_PAPER_SEMANTICS = "native_paper_simulation_event"


def fill_tier(execution_mode: Any, timestamp_semantics: Any = None) -> dict[str, Any]:
    """The evidence tier of a fill, derived from the source that published it.

    A paper runtime's fills are receipts of the native paper engine (hummingbot ``paper_session.py``: its events carry
    ``timestamp_semantics: native_paper_simulation_event``). The tier is never read from a page and never assumed:
    a source that is not a paper runtime, or whose timestamp semantics name something else, has no derivable tier and
    gets gap U19. No venue-confirmed fill exists in either lane, so that tier is only ever named, never produced.
    """
    if execution_mode == "paper" and timestamp_semantics in (None, NATIVE_PAPER_SEMANTICS):
        return {"tier": "native_paper_receipt", "label": TIERS["native_paper_receipt"], "venue_confirmed": False, "gap": None}
    return {"tier": None, "label": gap_label("U19"), "venue_confirmed": False, "gap": "U19"}


# ---------------------------------------------------------------------------------------------------------------------
# Stable cursor paging and bounded export

MAX_PAGE = 200
DEFAULT_PAGE = 50
MAX_EXPORT = 1000


class CursorError(ValueError):
    """The cursor is not one this view issued."""


class SnapshotChangedError(CursorError):
    """The cursor was issued for a different set of rows than the one now being paged: continuing would mix snapshots."""


def encode_cursor(digest: str, position: int) -> str:
    """A cursor names the snapshot it pages (``digest``) and the last row returned (``position`` in its canonical order)."""
    raw = json.dumps([digest, position], separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(cursor: str) -> tuple[str, int]:
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
        digest, position = json.loads(raw)
    except (binascii.Error, ValueError, TypeError):
        raise CursorError("cursor is not valid") from None
    if not isinstance(digest, str) or type(position) is not int or position < 0:
        raise CursorError("cursor is not valid")
    return digest, position


def order_key(row: dict[str, Any], time_field: str, id_field: str = "id") -> tuple[float, str]:
    """(event time, stable id): rows without a published time sort as 0, rows without an id as ''."""
    event_time = row.get(time_field)
    row_id = row.get(id_field)
    return (float(event_time) if type(event_time) in (int, float) else 0.0, row_id if isinstance(row_id, str) else "")


def _canonical(rows: Sequence[dict[str, Any]], time_field: str) -> tuple[list[dict[str, Any]], str]:
    """The rows in one total, stable order (newest first) and a digest of exactly that order and content.

    The order is (event time, id, row content), so two rows at one time are never tied arbitrarily. The digest covers
    every row's (time, id) and the hash of its full canonical content, identified or not: a row whose fill, fee or
    state changed between two pages is a different snapshot, and the pages of two snapshots are never combined. The
    digest is a fixed-size hash; the cursor carries it and a position, never row content.
    """
    keyed = []
    for row in rows:
        event_time, row_id = order_key(row, time_field)
        content = hashlib.sha256(json.dumps(row, sort_keys=True, separators=(",", ":"), default=str).encode()).hexdigest()
        keyed.append((event_time, row_id, content, row))
    keyed.sort(key=lambda item: item[:3], reverse=True)
    digest = hashlib.sha256()
    for event_time, row_id, content, _ in keyed:
        digest.update(json.dumps([event_time, row_id, content], separators=(",", ":")).encode())
    return [item[3] for item in keyed], digest.hexdigest()[:24]


def page(
    rows: Sequence[dict[str, Any]],
    *,
    time_field: str,
    cursor: str | None = None,
    limit: int = DEFAULT_PAGE,
    since: float | None = None,
    until: float | None = None,
    maximum: int = MAX_PAGE,
) -> dict[str, Any]:
    """One page of rows newest first in a total stable order (event time, id, row content) descending.

    The cursor names the snapshot it pages and the last row returned, so rows that share an event time (or have no id)
    are neither repeated nor skipped when the page boundary falls between them, a reload with the same cursor returns
    the same rows, and a cursor issued for a different set of rows is refused (SnapshotChangedError) instead of
    continuing across two snapshots. ``since`` is inclusive and ``until`` exclusive, both on the event time. Rows with
    no published event time are outside any time window and are counted in ``untimed`` rather than silently dropped.
    """
    limit = max(1, min(int(limit), maximum))
    ordered, digest = _canonical(rows, time_field)
    untimed = sum(1 for row in rows if type(row.get(time_field)) not in (int, float))
    windowed = since is not None or until is not None
    ahead = list(enumerate(ordered))
    if cursor:
        cursor_digest, position = decode_cursor(cursor)
        if cursor_digest != digest:
            raise SnapshotChangedError("the rows changed since this cursor was issued")
        ahead = ahead[position + 1:]
    if windowed:
        ahead = [
            (index, row) for index, row in ahead
            if type(row.get(time_field)) in (int, float)
            and (since is None or row[time_field] >= since)
            and (until is None or row[time_field] < until)
        ]
    chunk = ahead[:limit]
    next_cursor = encode_cursor(digest, chunk[-1][0]) if len(ahead) > limit and chunk else None
    return {"rows": [row for _, row in chunk], "next_cursor": next_cursor, "in_window": len(ahead), "untimed": untimed, "windowed": windowed}


def export_rows(rows: Iterable[dict[str, Any]], columns: Sequence[str], fmt: str, meta: dict[str, Any] | None = None) -> tuple[str, str]:
    """(media type, body) for JSON or CSV with the given columns; a missing value is empty text in CSV, null in JSON.

    ``meta`` (completeness, reasons and counts of the read) is carried in the JSON body next to the rows; CSV has no
    place for it, so the route repeats it in headers.
    """
    selected = [{name: row.get(name) for name in columns} for row in rows]
    if fmt == "json":
        return "application/json", json.dumps({"columns": list(columns), "rows": selected, **(meta or {})}, separators=(",", ":"))
    if fmt != "csv":
        raise ValueError("format must be json or csv")
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(columns)
    for row in selected:
        writer.writerow(["" if row[name] is None else _csv_safe(row[name]) for name in columns])
    return "text/csv; charset=utf-8", buffer.getvalue()


def _csv_safe(value: Any) -> Any:
    """Keep a spreadsheet from reading text as a formula; numbers and decimal text are left exact."""
    if isinstance(value, str) and value[:1] in ("=", "+", "@", "\t", "\r"):
        return "'" + value
    return value


# ---------------------------------------------------------------------------------------------------------------------
# Served build id

ENTRY = re.compile(r'src="(?:/assets/)?(?:[^"]*/)?(v5-[A-Za-z0-9_-]+\.js)"')


def build_id(html_path: Path) -> str | None:
    """The built entry script name (``v5-<hash>.js``) the served page loads; None when the page is not built."""
    try:
        if not html_path.is_file() or html_path.is_symlink():
            return None
        match = ENTRY.search(html_path.read_text(encoding="utf-8")[:65536])
    except (OSError, UnicodeDecodeError):
        return None
    return match.group(1) if match else None


# ---------------------------------------------------------------------------------------------------------------------
# Log redaction

SECRET_QUERY = re.compile(
    r"(?i)((?:[?&\s]|^)[A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|apikey|authorization|session|signature|auth)[A-Za-z0-9_.-]*=)[^&\s\"']*"
)
REDACTED = "[redacted]"


def redact(text: str) -> str:
    """Replace the value of any token-like query parameter or key=value pair; the name is kept so the log stays useful."""
    return SECRET_QUERY.sub(lambda match: match.group(1) + REDACTED, text)


def _redact_args(args: Any) -> Any:
    """The record's arguments with every text redacted in place: the type, shape and count a structured formatter unpacks stay."""
    if isinstance(args, tuple):
        return tuple(redact(item) if isinstance(item, str) else item for item in args)
    if isinstance(args, Mapping):
        return {key: redact(item) if isinstance(item, str) else item for key, item in args.items()}
    return args


def _redact_named_args(args: Any, secrets: list[str]) -> Any:
    """Replace each argument whose printed form is (part of) a secret the formatted message showed next to a secret name.

    Not only text: a number, bytes or any other scalar printed after ``token=`` is a secret too. Containers are left to the
    redacted message; a replaced argument that no longer fits its conversion (``%d``) makes the record unformattable, which
    the filter then collapses to redacted text.
    """
    def hide(item: Any) -> Any:
        if isinstance(item, (str, bytes)):
            text = item.decode("utf-8", "replace") if isinstance(item, bytes) else item
            return REDACTED if text and any(text in secret for secret in secrets) else item
        if isinstance(item, (int, float)) and not isinstance(item, bool):
            # A number is hidden only when it is the whole secret: a part match would hide ordinary counts (3 in 123456).
            return REDACTED if str(item) in secrets else item
        return item
    if isinstance(args, tuple):
        return tuple(hide(item) for item in args)
    if isinstance(args, Mapping):
        return {key: hide(item) for key, item in args.items()}
    return args


def _safe_text(value: Any) -> str:
    try:
        return str(value)
    except Exception:  # noqa: BLE001 - an object whose own __str__ fails must not stop the record being logged
        return "[unprintable]"


class RedactingFilter(logging.Filter):
    """Redacts secret-looking values from the message and its arguments before any handler formats the record.

    The arguments keep their type, structure and count (uvicorn's access formatter unpacks five of them), so a record
    is not collapsed to a message string while it can still be formatted. A secret that sits in an argument next to a
    ``name=%s`` or ``name=%(key)s`` format is redacted by replacing that argument. The filter never raises: a record
    whose message cannot be formatted is logged as redacted text of its format and arguments.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            self._redact(record)
        except Exception:  # noqa: BLE001 - a logging filter must never raise, whatever the format string or arguments do
            self._collapse(record)
        return True

    @staticmethod
    def _redact(record: logging.LogRecord) -> None:
        if isinstance(record.msg, str) and not record.args:
            record.msg = redact(record.msg)
            return
        record.args = _redact_args(record.args)
        message = record.getMessage()
        if redact(message) != message:
            secrets = [match.group(0)[len(match.group(1)):] for match in SECRET_QUERY.finditer(message)]
            record.args = _redact_named_args(record.args, secrets)

    @staticmethod
    def _collapse(record: logging.LogRecord) -> None:
        """The message cannot be formatted: log its redacted text and a redacted repr of the arguments, and nothing else."""
        text = _safe_text(record.msg)
        named = redact(text) != text  # a secret name in the format: whatever its arguments are, they are not shown
        try:
            shown = REDACTED if named else redact(repr(_redact_args(record.args)))
        except Exception:  # noqa: BLE001 - same rule: never raise from the filter
            shown = REDACTED
        record.msg = f"{redact(text)} [unformattable log record; args={shown}]"
        record.args = None


def install_log_redaction(*names: str) -> None:
    """Attach the filter once to each named logger (handlers on child loggers are covered by their own records)."""
    for name in names:
        target = logging.getLogger(name)
        if not any(isinstance(item, RedactingFilter) for item in target.filters):
            target.addFilter(RedactingFilter())
