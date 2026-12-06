"""The board's calibration, kept: a copy of its CAL_* (and level and airspeed offsets) per board uid.

A calibration is the board's own, and a param reset or a firmware flash wipes it. gs keeps the last good set
for each board (read back from the board after PX4 says a calibration is done, or the first full table from a
board that arrives already calibrated), one small JSON per board uid under the log dir's `calibration/`. The
console compares the board's values with it and, on a difference, offers one click to write the copy back
(through the same diff-write-readback path as every Setup write). gs never writes it to the board itself.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any

from gs import protocol as P

CAL_SET = re.compile(P.CALIBRATION_SET_PATTERN)


def calibrated_any(values: dict[str, float]) -> bool:
    """Does this set hold any sensor calibration at all (a device id in a slot)?"""
    return any(re.fullmatch(r"CAL_(ACC|GYRO|MAG)\d_ID", k) and v for k, v in values.items())


def _safe(uid: str) -> str:
    return re.sub(r"[^0-9A-Za-z_-]", "_", uid)[:64] or "unknown"


class CalStore:
    def __init__(self, root: str | os.PathLike[str]) -> None:
        self.root = Path(root)

    def path(self, uid: str) -> Path:
        return self.root / f"{_safe(uid)}.json"

    def load(self, uid: str) -> dict[str, Any] | None:
        """The copy kept for this board, or None. An unreadable file is None, and said by the caller."""
        try:
            doc = json.loads(self.path(uid).read_text())
        except (OSError, ValueError):
            return None
        if not isinstance(doc, dict) or doc.get("uid") != uid or not isinstance(doc.get("params"), dict):
            return None
        params = {k: v for k, v in doc["params"].items()
                  if isinstance(k, str) and CAL_SET.match(k) and isinstance(v, (int, float)) and not isinstance(v, bool)}
        return {"uid": uid, "at": doc.get("at"), "how": doc.get("how"), "params": params}

    def save(self, uid: str, params: dict[str, float], at_ms: int, how: str) -> dict[str, Any]:
        """Keep this set for the board, atomically (a crash leaves the old copy or the new, never half)."""
        doc = {"uid": uid, "at": at_ms, "how": how,
               "params": {k: params[k] for k in sorted(params) if CAL_SET.match(k)}}
        self.root.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.root, prefix=".cal-", suffix=".json")
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(doc, f, indent=1)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path(uid))
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        return doc


def board_uid(msg: Any) -> str | None:
    """The board's uid from AUTOPILOT_VERSION: uid2 (18 bytes) where PX4 fills it, else the 64-bit uid, as hex."""
    uid2 = getattr(msg, "uid2", None)
    if uid2 is not None:
        raw = bytes(uid2) if not isinstance(uid2, (bytes, bytearray)) else bytes(uid2)
        if any(raw):
            return raw.hex()
    uid = getattr(msg, "uid", 0) or 0
    return f"{int(uid):016x}" if uid else None


def board_commit(msg: Any) -> str | None:
    """The firmware commit from AUTOPILOT_VERSION: PX4 puts its git hash's first 16 hex digits in
    flight_custom_version, little-endian; the first 10 are what router/flash.sh and AircraftSim's
    px4/firmware.py read and compare."""
    raw = getattr(msg, "flight_custom_version", None)
    if raw is None:
        return None
    b = bytes(raw) if not isinstance(raw, (bytes, bytearray)) else bytes(raw)
    if len(b) < 8 or not any(b):
        return None
    return b[:8][::-1].hex()[:10]
