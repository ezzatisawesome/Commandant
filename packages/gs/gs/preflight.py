"""Preflight go / no-go: each check one line, and the one gate the Preflight panel's Arm button goes through.

gs owns this so the gate it enforces is the list the operator sees: the console draws the lines and gs refuses an
`arm` sent from the page (`args.preflight`) unless every required check is go, or the operator confirmed arming
anyway past exactly the checks that are not (`args.override`). PX4 still runs its own checks on every arm.

Every input is something gs already holds (the frame, the board's params as read, the packs, the plan read back,
AUTOPILOT_VERSION) or is declared (the packs' node ids, the aircraft's px4.toml). Pure: `checks(Inputs)`.

A check is `{key, label, state, text, fix?, do?, required}`; `do` is a command the page offers as one click
(a pack that is off: its "on"). `state`: "go" ✓, "nogo" ✗, "wait" … (not known yet: it
blocks like a no-go, since unknown is not go), "off" – (does not apply here, e.g. px4.toml not configured).
"""

from __future__ import annotations

from dataclasses import dataclass, field
import re
from typing import Any

from . import protocol as P
from .aircraft import AircraftParams
from .explain import explain
from .params import param_echo_matches

#: The most the packs' voltages may differ before they are connected to one bus: the BMS's equalisation limit.
#: SoC is not used: the packs' own estimate is not reliable enough to decide on.
PACK_SPREAD_MAX_V = 0.3

#: Calibrations PX4 needs, in the Setup page's order.
SENSORS = ("gyro", "accel", "mag", "level", "airspeed")
SENSOR_WORDS = {"gyro": "gyro", "accel": "accelerometer", "mag": "compass", "level": "level horizon",
                "airspeed": "airspeed"}

#: What can never be armed past: without the link nothing reaches the aircraft, and without command gs refuses.
NOT_OVERRIDABLE = P.PREFLIGHT_NOT_OVERRIDABLE



# --- the inputs -----------------------------------------------------------------------------------------------
@dataclass
class Inputs:
    link: str = "connecting"
    frame: dict[str, Any] = field(default_factory=dict)        # gs's latest frame values
    ages: dict[str, int] = field(default_factory=dict)         # ms since each message group was last heard
    stale_ms: int = 5000
    #: The packs' CAN node ids, as declared (--packs); None when not declared.
    packs_declared: tuple[int, ...] | None = None
    #: Each pack's voltage from PX4's BATTERY_STATUS, by unit number (None: nothing measured).
    pack_volts: dict[int, float | None] = field(default_factory=dict)
    board: dict[str, float] = field(default_factory=dict)      # the board's params as read
    params_complete: bool = False                             # a whole table read since the last reboot
    cal_saved: dict[str, float] | None = None                 # the calibration copy gs keeps for this board
    toml: AircraftParams | None = None                        # what `board upload` sends (aircraft.py)
    commit: str | None = None                                 # AUTOPILOT_VERSION's firmware commit
    mission_count: int | None = None                          # the mission read back from the vehicle
    mission_current: bool = False                             # ...and PX4 says it still holds that one
    fence_count: int | None = None
    prearm_ok: bool | None = None                             # SYS_STATUS's pre-arm check bit
    failing: tuple[str, ...] = ()                             # what PX4 last listed as failing


def _check(key: str, label: str, state: str, text: str, fix: str | None = None,
           required: bool = True) -> dict[str, Any]:
    c = {"key": key, "label": label, "state": state, "text": text, "required": required}
    if fix:
        c["fix"] = fix
    return c


def _fresh(i: Inputs, group: str) -> bool:
    age = i.ages.get(group)
    return age is not None and age <= i.stale_ms


def link_check(i: Inputs) -> dict[str, Any]:
    if i.link == "alive":
        return _check("link", "Link", "go", "telemetry is live")
    return _check("link", "Link", "nogo", f"link {i.link}: nothing below is current",
                  "Check the radio or the router; the board may be rebooting.")


def command_check(held: bool, holder: str | None) -> dict[str, Any]:
    if held:
        return _check("command", "Command", "go", "you hold command")
    return _check("command", "Command", "nogo", f"held by {holder}" if holder else "nobody holds command",
                  "Take command (top bar).")


def pack_check(i: Inputs) -> dict[str, Any]:
    from .packs import unit_of
    if i.packs_declared is None:
        return _check("packs", "Packs", "nogo", "the packs are not declared",
                      "Start gs with --packs and the packs' CAN node ids, e.g. --packs 40,41.")
    bad, waiting, volts = [], [], []
    fix: list[str] = []
    do: list[dict[str, Any]] = []       # one click each, on the page: the pack's own "on"
    for node in i.packs_declared:
        u = unit_of(node)
        state = i.frame.get(f"pack{u}State")
        age = i.ages.get(f"pack{u}")
        faults = i.frame.get(f"pack{u}Faults") or []
        if age is None:
            bad.append(f"Pack {u} not heard")
            fix.append(f"Power Pack {u} and check its CAN cable.")
        elif age > i.stale_ms:
            bad.append(f"Pack {u} silent {age / 1000:.0f} s")
            fix.append(f"Check Pack {u}'s CAN cable and power.")
        elif state == "lockout":
            bad.append(f"Pack {u} locked out")
            fix.append(f"Find why Pack {u} locked out (its tile), clear it, then switch it On.")
        elif state != "active":
            bad.append(f"Pack {u} is off")
            fix.append(f"Switch Pack {u} On (its tile → On).")
            do.append({"label": f"Pack {u} On", "command": "pack", "args": {"node": node, "action": "on"}})
        elif faults:
            bad.append(f"Pack {u}: {', '.join(map(str, faults))}")
            fix.append(f"Clear Pack {u}'s faults from its tile, or find their cause.")
        else:
            v = i.pack_volts.get(u)
            if v is None:
                waiting.append(f"Pack {u} has not measured its voltage yet")
            else:
                volts.append((u, v))
    if bad:
        c = _check("packs", "Packs", "nogo", "; ".join(bad), " ".join(fix))
        if do:
            c["do"] = do
        return c
    if waiting:
        return _check("packs", "Packs", "wait", "; ".join(waiting))
    spread = max(v for _, v in volts) - min(v for _, v in volts) if volts else 0.0
    each = ", ".join(f"{v:.2f} V" for _, v in volts)
    if spread > PACK_SPREAD_MAX_V:
        low = min(volts, key=lambda uv: uv[1])[0]
        return _check("packs", "Packs", "nogo", f"{each}: {spread:.2f} V apart",
                      f"Charge Pack {low} until the packs are within {PACK_SPREAD_MAX_V} V "
                      "(the BMS's equalisation limit).")
    n = len(volts)
    return _check("packs", "Packs", "go", f"{'both' if n == 2 else n} on · {each}"
                  + (f" · {spread:.2f} V apart" if n > 1 else ""))


def sensor_status(what: str, board: dict[str, float]) -> str:
    """Is this sensor calibrated, by the params PX4 sets: "calibrated", "not", "absent" (not fitted) or "unknown".
    PX4's own check (a CAL_<T>n_ID holding the live sensor's device id) needs the device id, which MAVLink does
    not carry; a slot holding any device id is the param side of it. A compass also needs its slot enabled
    (PRIO > 0), and none fitted (SYS_HAS_MAG 0) is absent. Level is SENS_BOARD_X/Y_OFF away from 0, airspeed
    SENS_DPRES_OFF. The Setup page shows these (the `preflight` message's `calibration`)."""
    if not board:
        return "unknown"
    if what in ("gyro", "accel"):
        t = "GYRO" if what == "gyro" else "ACC"
        slots = [v for k, v in board.items() if re.fullmatch(rf"CAL_{t}\d_ID", k)]
        if not slots:
            return "unknown"
        return "calibrated" if any(v != 0 for v in slots) else "not"
    if what == "mag":
        if board.get("SYS_HAS_MAG") == 0:
            return "absent"
        slots = [k for k in board if re.fullmatch(r"CAL_MAG\d_ID", k)]
        if not slots:
            return "unknown"
        return ("calibrated" if any(board[k] != 0 and board.get(k[:-3] + "_PRIO", 1) > 0 for k in slots)
                else "not")
    if what == "level":
        if "SENS_BOARD_X_OFF" not in board:
            return "unknown"
        return "calibrated" if board["SENS_BOARD_X_OFF"] != 0 or board.get("SENS_BOARD_Y_OFF", 0) != 0 else "not"
    if what == "airspeed":
        if "SENS_DPRES_OFF" not in board:
            return "absent"
        return "calibrated" if board["SENS_DPRES_OFF"] != 0 else "not"
    return "unknown"


def calibration(board: dict[str, float]) -> dict[str, str]:
    return {w: sensor_status(w, board) for w in SENSORS}


def cal_lost(saved: dict[str, float] | None, board: dict[str, float]) -> tuple[list[str], bool] | None:
    """The board against the calibration gs kept for it: (the names that differ, wiped) or None when there is
    nothing to say (no copy, a value not read yet, or it matches). `wiped`: a value the copy holds is 0 on the
    board (a reset), not merely different (a calibration made elsewhere)."""
    if not saved or any(k not in board for k in saved):
        return None
    differ = [k for k, v in saved.items() if not param_echo_matches(board[k], v)]
    if not differ:
        return None
    return differ, any(board[k] == 0 and saved[k] != 0 for k in differ)


def calibration_check(i: Inputs) -> dict[str, Any]:
    if not i.params_complete:
        return _check("calibration", "Calibration", "wait", "the board's parameters are not read yet")
    st = calibration(i.board)
    nots = [w for w in SENSORS if st[w] == "not"]
    unknown = [w for w in SENSORS if st[w] == "unknown"]
    if nots:
        names = ", ".join(SENSOR_WORDS[w] for w in nots)
        return _check("calibration", "Calibration", "nogo", f"not calibrated: {names}",
                      "Calibrate them in Setup → Sensors.")
    lost = cal_lost(i.cal_saved, i.board)
    if lost is not None:
        names, wiped = lost
        return _check("calibration", "Calibration", "nogo",
                      ("reset since it was kept" if wiped else "differs from the copy kept")
                      + f" ({len(names)} values)",
                      "Restore it in Setup → Sensors, or Keep the board's if it was calibrated on purpose.")
    if unknown:
        return _check("calibration", "Calibration", "wait",
                      "not read: " + ", ".join(SENSOR_WORDS[w] for w in unknown))
    done = [SENSOR_WORDS[w] for w in SENSORS if st[w] == "calibrated"]
    return _check("calibration", "Calibration", "go", ", ".join(done))


def params_check(i: Inputs) -> dict[str, Any]:
    t = i.toml
    if t is None or not t.configured:
        return _check("params", "Parameters", "off", f"px4.toml {t.reason if t else 'not configured'}",
                      required=False)
    try:
        want = t.params()
    except LookupError:
        return _check("params", "Parameters", "wait", f"{t.name}'s px4.toml: asking AircraftSim")
    except ValueError as exc:
        return _check("params", "Parameters", "nogo", f"{t.name}'s px4.toml could not be read: {exc}",
                      f"Fix {t.watch}, or run `python -m aircraftsim board params --aircraft {t.name}` there.")
    if not i.params_complete:
        return _check("params", "Parameters", "wait", "the board's parameters are not read yet")
    differ = sorted(k for k, v in want.items() if k not in i.board or not param_echo_matches(i.board[k], v))
    if differ:
        shown = ", ".join(differ[:4]) + (f" and {len(differ) - 4} more" if len(differ) > 4 else "")
        return _check("params", "Parameters", "nogo", f"{len(differ)} differ from {t.name}'s px4.toml: {shown}",
                      "Write px4.toml's values to the board (Setup), or commit the board's values to px4.toml.")
    return _check("params", "Parameters", "go", f"match {t.name}'s px4.toml ({len(want)})")


def firmware_check(i: Inputs) -> dict[str, Any]:
    if i.commit:
        return _check("firmware", "Firmware", "go", i.commit)
    return _check("firmware", "Firmware", "wait", "the board has not said which firmware it runs")


def gps_check(i: Inputs) -> dict[str, Any]:
    fix, sats = i.frame.get("gpsFix"), i.frame.get("gpsSats")
    n = f"{sats} satellites" if isinstance(sats, int) else "satellites not reported"
    if fix is None:
        return _check("gps", "GPS", "wait", "no GPS report yet")
    if not _fresh(i, "gps"):
        return _check("gps", "GPS", "nogo", "the GPS stopped reporting", "Check the GPS cable; reboot the board.")
    if fix < 3:
        return _check("gps", "GPS", "nogo", f"no 3D fix · {n}", "Wait for a fix with a clear view of the sky.")
    return _check("gps", "GPS", "go", f"3D fix · {n}")


def rc_check(i: Inputs) -> dict[str, Any]:
    mode = i.board.get("COM_RC_IN_MODE")
    if mode is None:
        return _check("rc", "RC", "wait", "COM_RC_IN_MODE not read yet")
    if mode != 0:
        return _check("rc", "RC", "off", f"not required (COM_RC_IN_MODE {mode:g})", required=False)
    state = P.rc_state(i.frame.get("rcReceiver"), i.frame.get("rcCount"), i.ages.get("rc"), i.stale_ms)
    count = i.frame.get("rcCount")
    if state == "ok" and _fresh(i, "health"):
        return _check("rc", "RC", "go", "receiver OK" + (f" · {count} channels" if count else ""))
    if state == "heard":
        if i.board.get(P.RC_CHAN_CNT_PARAM) == 0:
            return _check("rc", "RC", "nogo", f"receiver heard ({count} channels), not used: the radio is not calibrated",
                          "Setup → Radio → Calibrate.")
        return _check("rc", "RC", "nogo", f"receiver heard ({count} channels), but PX4 does not report it in use",
                      "Check Setup → Radio: the calibration and the stick channels.")
    return _check("rc", "RC", "nogo", "the RC link is down" if state == "fail" else "no RC receiver",
                  "Switch the transmitter on and check the receiver is bound (Setup → Radio).")


def _radio_problems(board: dict[str, float]) -> tuple[list[str], list[str]]:
    """(what is wrong, what is not read) with the calibration of each channel the sticks and mode switch use.
    PX4's own order is MIN <= TRIM <= MAX (a throttle's trim sits at its MIN); the range is PX4's bounds."""
    bad: list[str] = []
    unread: list[str] = []
    for m in P.RC_CALIBRATED_MAPS:
        ch = board.get(m)
        if ch is None:
            unread.append(m)
            continue
        if not ch:
            continue        # not mapped: nothing to calibrate
        ch = int(ch)
        v = {k: board.get(f"RC{ch}_{k}") for k in ("MIN", "TRIM", "MAX")}
        if any(x is None for x in v.values()):
            unread.append(f"RC{ch}_*")
            continue
        lo, trim, hi = v["MIN"], v["TRIM"], v["MAX"]
        fn = m.removeprefix("RC_MAP_").lower()
        if not P.RC_MIN_RANGE[0] <= lo <= P.RC_MIN_RANGE[1]:
            bad.append(f"ch {ch} ({fn}) MIN {lo:g} outside {P.RC_MIN_RANGE[0]}..{P.RC_MIN_RANGE[1]}")
        elif not P.RC_MAX_RANGE[0] <= hi <= P.RC_MAX_RANGE[1]:
            bad.append(f"ch {ch} ({fn}) MAX {hi:g} outside {P.RC_MAX_RANGE[0]}..{P.RC_MAX_RANGE[1]}")
        elif not (lo < hi and lo <= trim <= hi):
            bad.append(f"ch {ch} ({fn}) MIN {lo:g} TRIM {trim:g} MAX {hi:g} out of order")
    return bad, unread


def radio_check(i: Inputs) -> dict[str, Any]:
    """Radio calibrated: RC_CHAN_CNT > 0 (without it PX4 ignores the sticks and mode switch) and each mapped stick
    and mode-switch channel's RC<n>_MIN/TRIM/MAX in order and in PX4's bounds. Required wherever PX4 reads the RC
    transmitter (COM_RC_IN_MODE in RC_IN_USES_RC)."""
    mode = i.board.get(P.RC_IN_MODE_PARAM)
    if mode is None:
        return _check("radio", "Radio calibrated", "wait", "COM_RC_IN_MODE not read yet")
    if int(mode) not in P.RC_IN_USES_RC:
        return _check("radio", "Radio calibrated", "off", f"PX4 does not read the radio (COM_RC_IN_MODE {mode:g})",
                      required=False)
    if not i.params_complete:
        return _check("radio", "Radio calibrated", "wait", "the board's parameters are not read yet")
    count = i.board.get(P.RC_CHAN_CNT_PARAM)
    if count is None:
        return _check("radio", "Radio calibrated", "wait", "RC_CHAN_CNT not read")
    if count <= 0:
        return _check("radio", "Radio calibrated", "nogo",
                      "not calibrated: PX4 ignores the sticks and mode switch (RC_CHAN_CNT 0)", "Setup → Radio → Calibrate.")
    bad, unread = _radio_problems(i.board)
    if bad:
        return _check("radio", "Radio calibrated", "nogo", "; ".join(bad), "Setup → Radio → Calibrate.")
    if unread:
        return _check("radio", "Radio calibrated", "wait", "not read: " + ", ".join(unread))
    return _check("radio", "Radio calibrated", "go", f"{count:g} channels")


def mission_check(i: Inputs) -> dict[str, Any]:
    if i.mission_count is None:
        return _check("mission", "Mission", "wait", "not read from the vehicle yet")
    if i.mission_count == 0:
        return _check("mission", "Mission", "nogo", "no mission on the vehicle", "Upload the plan (Flight → Mission).")
    if not i.mission_current:
        return _check("mission", "Mission", "wait", "the vehicle's mission changed: reading it back")
    return _check("mission", "Mission", "go", f"{i.mission_count} items, read back from the vehicle")


def fence_check(i: Inputs) -> dict[str, Any]:
    if i.fence_count is None:
        return _check("fence", "Geofence", "wait", "not read from the vehicle yet")
    if i.fence_count == 0:
        return _check("fence", "Geofence", "nogo", "no geofence on the vehicle",
                      "Draw the fence and upload it (Flight → Geofence).")
    return _check("fence", "Geofence", "go", f"{i.fence_count} items, read back from the vehicle")


def px4_check(i: Inputs) -> dict[str, Any]:
    if i.prearm_ok is None:
        return _check("px4", "PX4 checks", "wait", "PX4 has not reported its pre-arm check")
    if i.prearm_ok:
        return _check("px4", "PX4 checks", "go", "PX4's own pre-arm checks pass")
    if not i.failing:
        return _check("px4", "PX4 checks", "nogo", "PX4 says it is not ready to arm",
                      "PX4 names the reason when asked to arm; the alert will say what to do.")
    whys, fixes = [], []
    for text in i.failing:
        e = explain(text)
        whys.append(e["why"].rstrip(".") if e else text)
        fixes.append(e["fix"] if e else "")
    return _check("px4", "PX4 checks", "nogo", "; ".join(dict.fromkeys(whys)),
                  " ".join(dict.fromkeys(f for f in fixes if f)) or None)


def wind_check(i: Inputs) -> dict[str, Any]:
    speed, frm = i.frame.get("windSpeed"), i.frame.get("windFromDeg")
    if speed is None or not _fresh(i, "wind"):
        return _check("wind", "Wind", "off", "no wind estimate (PX4 estimates it once flying)", required=False)
    return _check("wind", "Wind", "go", f"{speed:.1f} m/s from {frm:03.0f}°" if frm is not None
                  else f"{speed:.1f} m/s", required=False)


def checks(i: Inputs) -> list[dict[str, Any]]:
    """Every check but `command`, which is each console's own (command_check). With the link down nothing else is
    current, so only the link is said."""
    if i.link != "alive":
        return [link_check(i)]
    return [link_check(i), pack_check(i), calibration_check(i), params_check(i), firmware_check(i), gps_check(i),
            rc_check(i), radio_check(i), mission_check(i), fence_check(i), px4_check(i), wind_check(i)]


def blocking(cs: list[dict[str, Any]]) -> list[str]:
    """The required checks that are not go: what stands between the page and Arm."""
    return [c["key"] for c in cs if c["required"] and c["state"] != "go"]


def gate(cs: list[dict[str, Any]], override: Any) -> str | None:
    """Why an arm from the Preflight panel is refused, or None to send it. `override` is the list of check keys the
    operator confirmed arming past: it must cover every blocking check, and may not include the link or command."""
    block = blocking(cs)
    if not block:
        return None
    hard = [k for k in block if k in NOT_OVERRIDABLE]
    named = set(override) if isinstance(override, list) and all(isinstance(k, str) for k in override) else set()
    if not hard and named and set(block) <= named:
        return None
    by_key = {c["key"]: c for c in cs}
    said = "; ".join(f"{by_key[k]['label']}: {by_key[k]['text']}" for k in block)
    if hard:
        return f"refused: not ready to arm ({said})"
    if named:
        return f"refused: the checks changed since you confirmed ({said})"
    return f"refused: not ready to arm ({said})"
