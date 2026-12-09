"""Shared display identity for the fleet API, web, and push."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

SOURCE_TABLE = Path(__file__).resolve().parents[1] / "frontend/src/features/trading-visuals/bot-identities.json"
IDENTITIES = json.loads(
    Path(os.environ.get("RSIBOT_FLEET_IDENTITY_FILE", SOURCE_TABLE)).read_text(encoding="utf-8")
)
PAPER_TOKEN = re.compile(r"(?:^|[_-])paper(?:[_-]|$)", re.IGNORECASE)
GENERATION_TOKENS = {
    name: re.compile(rf"(?:^|[_-]){name}(?:[_-]|$)", re.IGNORECASE)
    for name in ("V2", "V3", "V4")
}


def display_name(bot: str) -> str:
    return IDENTITIES.get(bot, {}).get("label", bot)


def generation(bot: str) -> str | None:
    if bot in IDENTITIES:
        return IDENTITIES[bot]["generation"]
    return next((name for name, token in GENERATION_TOKENS.items() if token.search(bot)), None)


def is_paper(bot: str) -> bool:
    if bot in IDENTITIES:
        return IDENTITIES[bot]["mode"] == "paper"
    return bool(PAPER_TOKEN.search(bot))


def is_retired(bot: str) -> bool:
    return IDENTITIES.get(bot, {}).get("retired") is True
