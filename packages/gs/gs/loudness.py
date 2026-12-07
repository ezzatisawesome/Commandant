"""How loud each message is: the one table that decides what reaches the operator as red, amber or quiet.

The operator's rule: red only for something that needs action NOW, amber for something worth knowing, the rest in
the log (still there, findable). PX4 and gs speak in MAV_SEVERITY, which says how bad a thing is in general, not
what it means here. MEASURED on 2026-12-06 (HITL bench, packages/gs/logs/commandant-20261206-*.events.jsonl): of
~1,600 status texts, ~1,150 reached the consoles at severity 3 or worse (red), and nearly all needed nothing: PX4's
preflight checks repeated every arm attempt on a disarmed board ("Preflight Fail: Airspeed invalid" x64, "Arming
denied: Resolve system health failures first" x64), the sensors timing out each time a HITL run ended and the
simulator stopped feeding the board ("MAG #0 failed: TIMEOUT!" at EMERGENCY), and one pack whose reports came and
went every 9 s ("went silent" x194, "no battery report" x193, "no real pack is reporting" x169).

So every status text gs sends carries, beside PX4's own `severity` (kept as said, and in the event log):
  `level`   error | warning | info | quiet -- what the consoles show (red / amber / plain / log only);
  `levelWhy` present only when `level` is not what the severity alone would say: the reason, in words;
  `repeat`  1 for the first of its kind, n for the n-th within REPEAT_MS of the last (the consoles collapse it);
  `same`    the key the repeats share.
Nothing is dropped: a repeat is still sent and still saved, only shown as a count.

`Situation` is what gs knows at the moment: armed, whether an operator asked to arm just now, whether the vehicle
has been up long enough for its estimator to settle, and whether gs saw it being told to reboot.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

LEVELS = ("error", "warning", "info", "quiet")

#: An operator's ARM through gs this recent makes PX4's refusal the answer to it.
ARM_ATTEMPT_MS = 10_000
#: PX4's estimator settles in 30-60 s after boot (explain.py's own advice). Before that, a refused arm is the
#: estimator settling, not a fault: amber. After it, red.
ESTIMATOR_SETTLE_MS = 60_000
#: A board told to reboot (HITL setup, a flash, the operator) is expected to restart, and its packs with it.
REBOOT_EXPECT_MS = 45_000
#: The same message within this long of its last time is a repeat: shown as a count, not a new line or alert.
#: Ten minutes: a HITL session re-says the same preflight checks after every run (a few minutes apart).
REPEAT_MS = 600_000


@dataclass(frozen=True)
class Situation:
    #: HEARTBEAT's armed bit; None before one is heard.
    armed: bool | None = None
    #: An operator asked to arm through gs within ARM_ATTEMPT_MS.
    arming: bool = False
    #: The vehicle has been up at least ESTIMATOR_SETTLE_MS (its own uptime); None when unknown.
    settled: bool | None = None
    #: gs saw the vehicle told to reboot, or restart, within REBOOT_EXPECT_MS.
    rebooting: bool = False


def by_severity(severity: int) -> str:
    """What MAV_SEVERITY alone says: 0-3 error, 4 warning, 5-6 info, 7 quiet."""
    return "error" if severity <= 3 else "warning" if severity == 4 else "info" if severity <= 6 else "quiet"


_GS_PACK_DROPPED = re.compile(r"^gs: PX4 has sent no battery report for ")
_GS_NO_PACK = re.compile(r"^gs: no (real pack|battery) is reporting a measurement")


def classify(msg: dict[str, Any], s: Situation) -> tuple[str, str | None]:
    """(level, why) for one status text as gs sends it. `why` is None when the severity says it all."""
    sev = int(msg.get("severity", 6))
    text = str(msg.get("text", ""))
    plain = by_severity(sev)
    armed = s.armed is True

    def say(level: str, why: str) -> tuple[str, str | None]:
        return (level, None) if level == plain else (level, why)

    if msg.get("source") == "pack":
        event = msg.get("event")
        if event == "silent" and not armed:
            return say("warning", "disarmed: a silent pack is not powering a flight. Armed, it is red.")
        if event == "restart" and s.rebooting:
            return say("info", "the board was just told to reboot, and the pack restarted with it.")
        return plain, None
    if text.startswith("gs:"):
        if _GS_PACK_DROPPED.match(text) and not armed:
            return say("info", "the pack's own 'went silent' says this; disarmed, nothing is flying on it.")
        if _GS_NO_PACK.match(text) and not armed:
            return say("warning", "disarmed: nothing is flying on the packs. Armed, it is red.")
        return plain, None
    if text.startswith("practice:"):
        return plain, None
    # PX4's own words. In the air, PX4's severity stands.
    if sev > 3 or s.armed is not False:
        return plain, None
    if s.arming and s.settled is not False:
        return plain, None          # the operator asked to arm and PX4 said no: the answer, red
    if s.arming:
        return say("warning", "the arm was asked for in PX4's first minute, while its estimator settles; "
                              "ask again once it has.")
    return say("warning", "disarmed and nobody is arming: this blocks the next arm, nothing is flying. "
                          "It turns red if an arm you ask for is refused, or in flight.")


def same_key(msg: dict[str, Any], level: str) -> str:
    """What makes two messages the same for collapsing: who said it, the words (durations and uptimes, which
    change every time, left out) and the level, so a message that turns red is never folded into an amber one."""
    text = re.sub(r"\d+(\.\d+)?(?= ?(s|ms)\b)", "#", str(msg.get("text", "")))
    who = f"pack{msg.get('pack')}:{msg.get('event')}" if msg.get("source") == "pack" else "text"
    return f"{level}|{who}|{text}"


class Repeats:
    """Counts each message's repeats: n-th within REPEAT_MS of the last of its kind."""

    def __init__(self, window_ms: int = REPEAT_MS) -> None:
        self.window_ms = window_ms
        self._last: dict[str, tuple[int, int]] = {}     # key -> (count, mono ms of the last)

    def count(self, key: str, now_ms: int) -> int:
        n, at = self._last.get(key, (0, None))      # type: ignore[assignment]
        n = n + 1 if at is not None and now_ms - at <= self.window_ms else 1
        self._last[key] = (n, now_ms)
        if len(self._last) > 512:
            del self._last[next(iter(self._last))]
        return n

    def clear(self) -> None:
        self._last.clear()


def tag(msg: dict[str, Any], s: Situation, repeats: Repeats, now_ms: int) -> dict[str, Any]:
    """The status text with its `level`, `why` (when reclassified), `repeat` and `same`."""
    level, why = classify(msg, s)
    key = same_key(msg, level)
    out = {**msg, "level": level, "repeat": repeats.count(key, now_ms), "same": key}
    if why is not None:
        # `why` is explain.py's name for PX4's plain reason; the reclassification goes beside it, not over it
        out["levelWhy"] = why
    return out
