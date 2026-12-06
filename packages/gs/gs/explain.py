"""PX4's refusals, failsafes and preflight failures, in plain words, with the fix for this aircraft.

PX4 says why it will not do something in its own vocabulary ("Arming denied: Resolve system health failures
first", "BARO #0 failed: TIMEOUT!"), and the fix is often somewhere else entirely (a pack switched off, the HITL
bridge not running). This is the one table that turns those words into a sentence and a fix. gs adds both to the
`statustext` it sends (`why`, `fix`; `checks` for a health refusal), so every console shows the same words and
none keeps a copy. A message not in the table passes through unchanged: nothing is guessed.

`Context` is what gs knows about this aircraft at the moment the message arrives, so a fix can name the pack that
is off or the HITL bridge, rather than say "check your batteries".
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Callable

#: How far back the checks PX4 listed count as the reasons for one "Resolve system health failures" refusal. PX4
#: reports every failing check just before it says that (Commander::arm: update(force_reporting=True)).
FAILING_WINDOW_MS = 5000


@dataclass(frozen=True)
class Context:
    #: Each pack heard, by unit number: its state ("active", "disabled", "lockout", or None when unknown).
    packs: dict[int, str | None] = field(default_factory=dict)
    #: SYS_HITL as read from the board: True on a HITL board, None before the params are read.
    hitl: bool | None = None
    #: PX4's own words for each check it reported failing just before this message, oldest first.
    failing: tuple[str, ...] = ()


Text = str | Callable[[re.Match[str], Context], str]


@dataclass(frozen=True)
class Rule:
    pattern: re.Pattern[str]
    why: Text
    fix: Text
    #: A preflight/health check PX4 lists before refusing to arm: kept as one of the "failing" reasons.
    check: bool = False


def _rx(p: str) -> re.Pattern[str]:
    return re.compile(p, re.IGNORECASE)


def _sensor(word: str) -> str:
    w = word.lower()
    return ("accelerometer" if w.startswith("acc") else "gyro" if w.startswith("gyro")
            else "barometer" if w.startswith("baro") else "compass" if w.startswith(("mag", "compass"))
            else "airspeed sensor" if w.startswith("airspeed") else w)


def _data_fix(_m: re.Match[str], c: Context) -> str:
    hitl = ("In HITL the simulator sends this sensor: check that the AircraftSim run (its bridge) and the "
            "MAVLink router are both running.")
    real = "Check the sensor's cable and reboot the board."
    return hitl if c.hitl else real if c.hitl is False else f"{hitl} On the aircraft: {real[0].lower()}{real[1:]}"


def _pack_fix(m: re.Match[str], c: Context) -> str:
    off = sorted(u for u, s in c.packs.items() if s != "active")
    if off:
        names = " and ".join(f"Pack {u}" for u in off)
        return f"Switch {names} On (its tile in Commandant → On)."
    if c.packs:
        return ("Every pack reports On: PX4 has not heard one of them lately, or fewer are On than UAVCAN_BMS_MIN. "
                "Wait a few seconds; if it stays, power-cycle the pack that is quiet.")
    return "Switch each pack On from its tile in Commandant. No pack has reported yet: check they are powered."


def _health_fix(_m: re.Match[str], c: Context) -> str:
    if not c.failing:
        return "PX4 named no failing check that gs heard: open Preflight, which lists each one."
    parts = []
    for text in c.failing:
        e = explain(text, Context(packs=c.packs, hitl=c.hitl))
        parts.append(e["fix"] if e else text)
    return " ".join(dict.fromkeys(parts))      # each fix once, in PX4's order


def _health_why(_m: re.Match[str], c: Context) -> str:
    if not c.failing:
        return "PX4 will not arm: a health check is failing."
    whys = []
    for text in c.failing:
        e = explain(text, Context(packs=c.packs, hitl=c.hitl))
        w = e["why"].rstrip(".") if e else text
        whys.append(w[:1].lower() + w[1:])
    return "PX4 will not arm: " + "; ".join(dict.fromkeys(whys)) + "."


#: The table. First match wins, so the specific rule sits above the general one.
RULES: tuple[Rule, ...] = (
    # --- arming --------------------------------------------------------------------------------------------
    Rule(_rx(r"^Arming denied: Resolve system health failures"), _health_why, _health_fix),
    Rule(_rx(r"^Battery (\d+): failed to arm"),
         lambda m, c: f"Battery {m[1]} is not ready to fly (a pack is off, quiet, or too few packs are On).",
         _pack_fix, check=True),
    Rule(_rx(r"^Battery (\d+) missing"),
         lambda m, c: f"PX4 has lost battery {m[1]}: no report from it.",
         lambda m, c: "Check the pack is powered and on the CAN bus; its tile shows when it last reported.",
         check=True),
    Rule(_rx(r"^Battery (\d+): ([^.]+)"),
         lambda m, c: f"Battery {m[1]} reports a fault: {m[2].strip()}.",
         lambda m, c: "Open the pack's tile for its faults. Clear them if the pack allows; otherwise do not fly on it.",
         check=True),
    Rule(_rx(r"^Arming denied: switch to manual mode"),
         "PX4 only arms from a manual mode with this setup.",
         "Switch the RC mode switch (or the console) to Manual, then arm."),
    Rule(_rx(r"^Arming denied: (high throttle|throttle above center)"),
         "The throttle stick is not at the bottom.",
         "Pull the throttle stick all the way down, then arm."),
    Rule(_rx(r"^Arming denied: calibrating"),
         "A calibration is still running.", "Finish or cancel it in Setup → Sensors, then arm."),
    Rule(_rx(r"^Disarming denied: not landed"),
         "PX4 thinks the aircraft is still flying.", "Land first, or disarm with force only if it is on the ground."),
    # --- the estimator -------------------------------------------------------------------------------------
    Rule(_rx(r"(horizontal|vertical) (velocity|position) unstable"),
         "The position estimate has not settled yet.",
         "Wait 30–60 s with the aircraft still. It clears by itself; if not, check the GPS fix and the barometer.",
         check=True),
    Rule(_rx(r"No valid (global position|attitude|altitude|position) estimate"),
         lambda m, c: f"PX4 has no {m[1].lower()} estimate yet.",
         "Wait for the GPS fix and the estimator to settle; Preflight shows both.", check=True),
    # --- sensors -------------------------------------------------------------------------------------------
    Rule(_rx(r"No valid data from (Accel\w*|Gyro|baro\w*|Compass|Mag\w*)"),
         lambda m, c: f"PX4 gets no data from the {_sensor(m[1])}.", _data_fix, check=True),
    Rule(_rx(r"\b(ACCEL|GYRO|MAG|BARO)\s*#\s*\d+\s+failed:.*\b(TIMEOUT|OFF|STALE)"),
         lambda m, c: f"The {_sensor(m[1])}'s data stopped.", _data_fix, check=True),
    Rule(_rx(r"^(Accel\w*|Gyro|Baro|Magnetometer|Mag) sensor #\d+ failure"),
         lambda m, c: f"The {_sensor(m[1])}'s data stopped.", _data_fix, check=True),
    Rule(_rx(r"(Airspeed invalid|No airspeed data|Airspeed sensor failure|Airspeed estimation invalid)"),
         "The airspeed reading is missing or does not agree with the GPS and wind.",
         lambda m, c: ("Check the pitot is uncovered and its tubes are on; recalibrate airspeed in Setup → Sensors."
                       + (" In HITL the simulator sends airspeed: check the bridge is running." if c.hitl else "")),
         check=True),
    Rule(_rx(r"Airspeed too high"),
         "PX4 reads airspeed on the ground: the sensor's zero is off.",
         "Cover the pitot and recalibrate airspeed in Setup → Sensors.", check=True),
    Rule(_rx(r"(Accel\w*|Gyro|Compass) \d+ uncalibrated"),
         lambda m, c: f"The {_sensor(m[1])} is not calibrated.",
         lambda m, c: f"Calibrate the {_sensor(m[1])} in Setup → Sensors (or Restore the kept calibration there).",
         check=True),
    Rule(_rx(r"^\[cal\] calibration failed:?\s*(.*)"),
         lambda m, c: "The calibration failed" + (f": {m[1].strip()}." if m[1].strip() else "."),
         "Keep the aircraft still (or on each side as asked) and run it again in Setup → Sensors.", check=False),
    Rule(_rx(r"RC calibration for channel (\d+) invalid"),
         lambda m, c: f"RC channel {m[1]}'s calibration is out of range.",
         "Calibrate the radio again in Setup → Radio.", check=True),
    # --- links -----------------------------------------------------------------------------------------------
    Rule(_rx(r"(Manual control lost|No manual control|RC lost|RC signal lost|No RC)"),
         "PX4 hears no RC transmitter.",
         "Switch the transmitter on and check the receiver is bound; Setup → Radio shows its channels.", check=True),
    Rule(_rx(r"(Connection to ground control station lost|Data ?link lost|No connection to the ground control station)"),
         "PX4 has stopped hearing this ground station.",
         "Check the telemetry radio and the router. PX4 runs its datalink-loss action (NAV_DLL_ACT) meanwhile.",
         check=True),
    # --- geofence, battery, termination ---------------------------------------------------------------------
    Rule(_rx(r"Geofence RTL requires valid home|Geofence requires a valid home"),
         "The geofence needs a home position and PX4 has none yet.", "Wait for the GPS fix; home is set with it.",
         check=True),
    Rule(_rx(r"Geofence(:| invalid| violation| breach)(?! import)|outside geofence|exceeding maximum (distance|altitude)"),
         "The aircraft is at or past the geofence.",
         "On the ground: move inside the fence or fix the fence and upload it. In the air: PX4 is acting on it; "
         "bring it back inside.", check=True),
    Rule(_rx(r"(Emergency battery|Dangerously low battery)"),
         "The battery is at its emergency level.", "Land now.", check=True),
    Rule(_rx(r"Critical battery"),
         "The battery is critically low.", "Land as soon as possible.", check=True),
    Rule(_rx(r"Low battery"),
         "The battery is low.", "Plan to land; PX4 may return on its own (its low-battery action).", check=True),
    Rule(_rx(r"Flight termination active"),
         "Flight termination is latched: PX4 will not arm or fly.",
         "Reboot the board. If it comes back, find what triggered it in the log before flying.", check=True),
    # --- missions and modes ----------------------------------------------------------------------------------
    Rule(_rx(r"Mission rejected: (Takeoff or Landing item missing|Landing waypoint/pattern required"
             r"|Add Landing item or remove Takeoff|Add Takeoff item or remove Landing)"),
         "PX4 rejected the mission: it must have a takeoff and a landing (MIS_TKO_LAND_REQ).",
         "Add the missing takeoff or landing to the plan and upload it again."),
    Rule(_rx(r"Mission rejected: (.+)"),
         lambda m, c: f"PX4 rejected the mission: {m[1].strip().rstrip('.')}.",
         "Fix that item in the plan and upload it again."),
    Rule(_rx(r"(No valid mission available|Mission start denied! No valid mission|Mission cannot be completed)"),
         "PX4 holds no mission it will fly.",
         "Upload the plan and check it reads back (Preflight shows it).", check=True),
    Rule(_rx(r"Switching to (.+?) is currently not available"),
         lambda m, c: f"PX4 will not switch to {m[1].strip()} right now.",
         "PX4 says why in the line just before this one; often it is no valid mission or no position fix."),
)


def explain(text: str, ctx: Context | None = None) -> dict[str, Any] | None:
    """`{"why", "fix"}` for one of PX4's messages, or None to pass it through unchanged."""
    if not isinstance(text, str) or text.startswith(("gs:", "practice:")):
        return None
    ctx = ctx or Context()
    body = text.strip().rstrip("!").strip()
    for rule in RULES:
        m = rule.pattern.search(body)
        if m is None:
            continue
        say = lambda t: t(m, ctx) if callable(t) else t    # noqa: E731
        return {"why": say(rule.why), "fix": say(rule.fix)}
    return None


def is_check(text: str) -> bool:
    """Is this one of the checks PX4 lists as failing before it refuses to arm?"""
    if not isinstance(text, str):
        return False
    body = text.strip()
    if body.lower().startswith("preflight fail"):
        return True
    for rule in RULES:
        if rule.pattern.search(body):
            return rule.check
    return False


class FailingChecks:
    """The checks PX4 reported failing, each with when: the reasons behind its next health refusal, and what
    Preflight shows under PX4's own check."""

    def __init__(self) -> None:
        self._at: dict[str, tuple[str, int]] = {}      # normalised text -> (PX4's text, mono ms)

    @staticmethod
    def _key(text: str) -> str:
        return re.sub(r"^preflight fail:\s*", "", text.strip().rstrip("!\t ").lower())

    def heard(self, text: str, now_ms: int) -> None:
        key = self._key(text)
        self._at.pop(key, None)                # re-heard: it moves to the end
        self._at[key] = (text.strip(), now_ms)
        if len(self._at) > 64:
            del self._at[next(iter(self._at))]

    def recent(self, now_ms: int, window_ms: int = FAILING_WINDOW_MS) -> tuple[str, ...]:
        return tuple(t for t, at in self._at.values() if now_ms - at <= window_ms)

    def clear(self) -> None:
        self._at.clear()
