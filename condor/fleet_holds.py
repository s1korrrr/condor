"""Read the Home watch's time-bounded projection of the boot recovery hold file."""

from dataclasses import dataclass
import json
import logging
import os
from pathlib import Path
import re
import stat

from condor.fleet_identity import IDENTITIES

logger = logging.getLogger(__name__)
HOLD_EVIDENCE_UNAVAILABLE = "HOLD_EVIDENCE_UNAVAILABLE"
HOLD_EVIDENCE_CONTRADICTED = "HOLD_EVIDENCE_CONTRADICTED"
ACTIVE_LIFECYCLES = frozenset({"running", "starting", "stopping", "restarting", "paused"})
MAX_AGE_MS = 90_000
MAX_BYTES = 16_384
MAX_EPOCH_MS = 253_402_300_799_999  # End of year 9999.
BOT_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,99}")


@dataclass(frozen=True)
class HoldEvidence:
    bots: frozenset[str] = frozenset()
    valid_until_ms: int | None = None
    unavailable: bool = False


def held_bots(server: str, now_ms: float) -> HoldEvidence:
    path = os.environ.get("CONDOR_HELD_BOTS_FILE")
    if not path or server != os.environ.get("CONDOR_HELD_BOTS_SERVER"):
        return HoldEvidence()
    try:
        fd = os.open(Path(path), os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError("hold evidence is not a regular file")
            raw = stream.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError("hold evidence exceeds the read limit")
        data = json.loads(raw)
        bots, stamp = data["bots"], data["observed_at_ms"]
        if (data.get("state", "available") != "available"
                or type(stamp) is not int or not 0 < stamp <= MAX_EPOCH_MS
                or not 0 <= now_ms - stamp <= MAX_AGE_MS
                or not isinstance(bots, list) or len(bots) > 128
                or any(not isinstance(bot, str) or not BOT_ID.fullmatch(bot)
                       or IDENTITIES.get(bot, {}).get("home_holdable") is not True for bot in bots)
                or len(bots) != len(set(bots))):
            raise ValueError("invalid or expired hold evidence")
        return HoldEvidence(frozenset(bots), stamp + MAX_AGE_MS)
    except (OSError, ValueError, TypeError, KeyError, RecursionError) as error:
        # Keep normal observation and coverage checks when a hold cannot be proved.
        logger.warning("Fleet hold evidence unavailable (%s)", type(error).__name__)
        return HoldEvidence(unavailable=True)
