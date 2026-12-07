"""The facts gs and the console both need, in one place.

gs enforces these; the console shows and pre-checks them. Before this module the
console carried hand-typed copies (px4Modes.ts, console/mavlink.ts, the pack
numbers in packs.ts and telemetry.ts, the practice limits in ops.ts), each a
mirror that could drift. Now the console imports `src/link/protocol.gen.ts`,
written from this module:

    cd packages/gs && uv run python -m gs.protocol      # rewrites the .ts

and a gs test fails while the written file differs from what this module would
write (tests/test_protocol.py), so a change here cannot ship without the
console's copy.

Only data lives here: the rules that USE it stay with their owners (bridge.py
builds commands, packs.py words a pack's answer, practice.py validates a plan).
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

# The same dialect bridge.py binds (MAVLink 2; see there).
os.environ.setdefault("MAVLINK20", "1")
from pymavlink import mavutil  # noqa: E402

M = mavutil.mavlink

# --- PX4 flight modes ---------------------------------------------------------
# HEARTBEAT.custom_mode = main << 16 | sub << 24; `sub` only matters for AUTO.
MAIN_MODES = {1: "MANUAL", 2: "ALTCTL", 3: "POSCTL", 4: "AUTO", 5: "ACRO",
              6: "OFFBOARD", 7: "STABILIZED", 8: "RATTITUDE"}
AUTO_MAIN = 4
AUTO_SUBMODES = {1: "READY", 2: "TAKEOFF", 3: "LOITER", 4: "MISSION", 5: "RTL",
                 6: "LAND", 7: "RTGS", 8: "FOLLOW", 9: "PRECLAND"}

#: Every word an operator types for a mode, lower-case, to (main, sub).
MODE_WORDS = {
    "manual": (1, 0), "altctl": (2, 0), "altitude": (2, 0), "posctl": (3, 0),
    "position": (3, 0),
    # this aircraft's "Assisted" switch position is Altitude (rev7 px4.toml COM_FLTMODE4 = 1)
    "assisted": (2, 0), "acro": (5, 0), "offboard": (6, 0), "stabilized": (7, 0),
    "ready": (4, 1), "takeoff": (4, 2), "hold": (4, 3), "loiter": (4, 3),
    "mission": (4, 4), "auto": (4, 4), "rtl": (4, 5), "land": (4, 6), "precland": (4, 9),
}

#: Modes where the RC sticks fly the aircraft: switching into one is confirmed
#: by typing the mode's name.
STICK_MODES = (1, 2, 3, 5, 7)


def mode_name(main: int, sub: int) -> str:
    """The name gs puts in the frame's `mode` for a (main, sub) pair."""
    if main == AUTO_MAIN:
        return f"AUTO.{AUTO_SUBMODES.get(sub, sub)}"
    return MAIN_MODES.get(main, f"MODE{main}")


# --- commands -------------------------------------------------------------------
#: ARM_DISARM param2 that makes PX4 skip its preflight checks.
FORCE_ARM_MAGIC = 21196

#: The MAV_CMD each named WS command goes out as. `hold` is a mode switch in PX4.
COMMANDS = {
    "arm": M.MAV_CMD_COMPONENT_ARM_DISARM, "disarm": M.MAV_CMD_COMPONENT_ARM_DISARM,
    "set_mode": M.MAV_CMD_DO_SET_MODE, "hold": M.MAV_CMD_DO_SET_MODE,
    "takeoff": M.MAV_CMD_NAV_TAKEOFF, "land": M.MAV_CMD_NAV_LAND,
    "rtl": M.MAV_CMD_NAV_RETURN_TO_LAUNCH, "reposition": M.MAV_CMD_DO_REPOSITION,
    "set_message_interval": M.MAV_CMD_SET_MESSAGE_INTERVAL,
    "pack": 31011, "mppt": 31010,
    "calibrate": M.MAV_CMD_PREFLIGHT_CALIBRATION, "calibrate_cancel": M.MAV_CMD_PREFLIGHT_CALIBRATION,
    "actuator_test": M.MAV_CMD_ACTUATOR_TEST,
}

#: After MAV_RESULT_IN_PROGRESS, how long gs waits for the final ack.
CMD_IN_PROGRESS_MS = 15000

# --- battery packs (mojave-px4 bms_control.hpp) ------------------------------------
MAV_CMD_PACK = 31011                         # MAV_CMD_USER_2
PACK_ACTIONS = {"off": 0, "on": 1, "clear": 2}   # OutputCmd COMMAND_DISABLE / ENABLE / CLEAR_FAULTS
# The pack answers within its 4 s watchdog and PX4 waits 4.5 s for it, so a pack
# command is sent once and its ack waited for this long.
PACK_ACK_WAIT_MS = 6000
# No status for this long, while the vehicle link is up, is a silent pack.
PACK_SILENT_MS = 5000

#: Commands gs sends with checks of their own, so `command_raw` refuses them.
RAW_NOT_ALLOWED = {MAV_CMD_PACK: "pack", 31010: "mppt", int(M.MAV_CMD_SET_MESSAGE_INTERVAL): "stream",
                   int(M.MAV_CMD_PREFLIGHT_CALIBRATION): "calibrate", int(M.MAV_CMD_ACTUATOR_TEST): "actuator test"}

# --- solar MPPTs (mojave-px4 uavcan/mppt_control; mojave-fsw docs/mppt-px4-integration.md sections 2-3) ----
MAV_CMD_MPPT = 31010                         # MAV_CMD_USER_1: param1 node id, param2 field, param3 value
#: field -> param2. output: OutputEnable 1 on / 0 off; dcdc_en: 1 always charge, 0 only while armed;
#: algorithm: applies at the next output-on.
MPPT_FIELDS = {"output": 1, "vout_set": 2, "dcdc_en": 3, "algorithm": 4, "cvt_set": 5}
MPPT_UNITS = {"output": "", "vout_set": "V", "dcdc_en": "", "algorithm": "", "cvt_set": "V"}
MPPT_ALGORITHMS = {0: "perturb and observe", 2: "constant-voltage test (holds cvt_set)", 3: "adaptive"}
#: PX4 acks ACCEPTED with result_param2 = the MPPT's value x this.
MPPT_VALUE_SCALE = 1000
#: PX4's cap on vout_set and cvt_set (default 25.2 V, the packs' full charge). PX4 is the authority; the
#: console reads it to say why before PX4 does.
MPPT_VMAX_PARAM = "UAVCAN_MPPT_VMAX"
# PX4 waits for the MPPT's answer, then acks; gs sends once and waits this long.
MPPT_ACK_WAIT_MS = 6000

# --- setup: calibrations, the actuator test, the radio, flight modes ------------------------
MAV_CMD_PREFLIGHT_CALIBRATION = int(M.MAV_CMD_PREFLIGHT_CALIBRATION)
#: what -> the 7 params PX4's commander starts that calibration on (param1 gyro, param2 mag, param5 1 accel /
#: 2 level, param6 2 airspeed). All zeros cancels the one running.
CALIBRATIONS = {"gyro": [1, 0, 0, 0, 0, 0, 0], "mag": [0, 1, 0, 0, 0, 0, 0], "accel": [0, 0, 0, 0, 1, 0, 0],
                "level": [0, 0, 0, 0, 2, 0, 0], "airspeed": [0, 0, 0, 0, 0, 2, 0]}
#: PX4 prefixes every calibration message with this; "calibration done" / "failed" / "cancelled" end one.
CAL_PREFIX = "[cal] "
#: A calibration PX4 has said nothing about for this long has failed, as far as the operator can tell.
CAL_SILENCE_MS = 30000
MAV_CMD_ACTUATOR_TEST = int(M.MAV_CMD_ACTUATOR_TEST)
#: PX4 holds a test value at most this long (param2), then lets the output go.
ACTUATOR_TEST_MAX_S = 3.0
#: PX4 output functions (PWM_*_FUNCn) -> MAVLink ACTUATOR_OUTPUT_FUNCTION (the test's param5).
OUTPUT_FUNC_MOTOR1, OUTPUT_FUNC_SERVO1 = 101, 201
ACTUATOR_FUNC_MOTOR1 = int(M.ACTUATOR_OUTPUT_FUNCTION_MOTOR1)
ACTUATOR_FUNC_SERVO1 = int(M.ACTUATOR_OUTPUT_FUNCTION_SERVO1)
ACTUATOR_TEST_SLOTS = 8                       # Motor1..8, Servo1..8
#: Preflight checks an Arm anyway can never go past (gs preflight.py gate): without the link nothing reaches the
#: aircraft, and without command gs refuses.
PREFLIGHT_NOT_OVERRIDABLE = ("link", "command")
#: A motor test spins the propeller: gs sends one only with args.confirm equal to this word, which the console
#: asks the operator to type ("is the propeller OFF?").
MOTOR_TEST_CONFIRM = "PROPOFF"
#: Commands gs refuses while the vehicle is armed: they move or disturb what flies it.
DISARMED_ONLY = ("calibrate", "calibrate_cancel", "actuator_test")
#: CA_SV_CS<k>_TYPE -> the surface it is (PX4's control-allocation types the airframe uses).
SURFACE_TYPES = {1: "left_aileron", 2: "right_aileron", 3: "elevator", 4: "rudder"}

RC_CHANNELS_MAX = 18
#: Stick and switch functions -> the param that says which channel carries each.
RC_MAP = {"roll": "RC_MAP_ROLL", "pitch": "RC_MAP_PITCH", "yaw": "RC_MAP_YAW", "throttle": "RC_MAP_THROTTLE",
          "mode": "RC_MAP_FLTMODE", "return": "RC_MAP_RETURN_SW", "kill": "RC_MAP_KILL_SW", "arm": "RC_MAP_ARM_SW"}
FLTMODE_SLOTS = 6                             # COM_FLTMODE1..6
FLTMODE_PARAM = "COM_FLTMODE"
#: The modes a slot may hold (COM_FLTMODE values), grouped as the operator thinks of them. -1 is unassigned.
FLIGHT_MODE_GROUPS = {
    "Manual": {0: "Manual", 8: "Stabilized", 6: "Acro"},
    "Assisted": {1: "Altitude", 2: "Position"},
    "Auto": {3: "Mission", 4: "Hold", 5: "Return", 10: "Takeoff", 11: "Land"},
}
#: The mode PX4 reports (HEARTBEAT, the frame's `mode`: mode_name) once a COM_FLTMODE value is selected: PX4's
#: commander_state numbering. The console says so when the mode switch's mode is not the one PX4 flies.
FLTMODE_REPORTS = {v: mode_name(main, sub) for v, (main, sub) in {
    0: (1, 0), 1: (2, 0), 2: (3, 0), 3: (4, 4), 4: (4, 3), 5: (4, 5), 6: (5, 0), 8: (7, 0), 10: (4, 2), 11: (4, 6),
}.items()}
RC_IN_MODE_PARAM = "COM_RC_IN_MODE"
#: The COM_RC_IN_MODE values where PX4 reads the RC transmitter (commander rcCalibrationCheck: 0, 2, 3).
RC_IN_USES_RC = (0, 2, 3)
#: How many channels PX4 reads. While it is 0 PX4 ignores the radio entirely (rc_update: `_rc_calibrated =
#: RC_CHAN_CNT > 0`, manual_control_input.valid follows it): a calibration writes it.
RC_CHAN_CNT_PARAM = "RC_CHAN_CNT"
#: PX4's bounds on RC<n>_MIN and RC<n>_MAX (rc_update params.c).
RC_MIN_RANGE = (800, 1500)
RC_MAX_RANGE = (1500, 2200)
#: What a radio is calibrated for: the sticks and the mode switch.
RC_CALIBRATED_MAPS = ("RC_MAP_THROTTLE", "RC_MAP_ROLL", "RC_MAP_PITCH", "RC_MAP_YAW", "RC_MAP_FLTMODE")
#: The receiver, one word each (the frame's `rcState`, rc_state): PX4 says it is OK or failing; PX4 does not report
#: an RC sensor but RC_CHANNELS arrive with channels in them (PX4 marks the sensor present only once RC is valid,
#: i.e. after calibration: the receiver is heard and not used); or nothing arrives.
RC_STATES = ("ok", "fail", "heard", "none")


def rc_state(receiver: str | None, count: int | None, rc_age_ms: int | None, stale_ms: int) -> str:
    """The receiver as RC_STATES says it, from SYS_STATUS's RC sensor (`rcReceiver`), RC_CHANNELS.chancount and
    how long ago RC_CHANNELS last came."""
    if receiver in ("ok", "fail"):
        return receiver
    if count and rc_age_ms is not None and rc_age_ms <= stale_ms:
        return "heard"
    return "none"
RC_IN_MODES = {0: "RC transmitter only", 1: "joystick (MAVLink) only", 2: "RC and joystick, with fallback",
               3: "RC or joystick, whichever came first", 4: "stick input disabled"}
#: The calibration gs keeps a copy of per board (calstore.py): each sensor slot's values, the level offsets and
#: the airspeed offset. CAL_MAG_SIDES and the like are settings, not a calibration, and stay out.
CALIBRATION_SET_PATTERN = r"^(CAL_(ACC|GYRO|MAG|BARO)\d_\w+|SENS_BOARD_[XY]_OFF|SENS_DPRES_OFF)$"
# --- ports: each spelled here once (tests/test_ports.py holds the other files that must name them to it) ------
#: gs's WebSocket, which the console opens (ws://<the page's host>:WS_PORT).
WS_PORT = 8790
#: Where PX4 SITL, a HITL bridge and the hub's MAVLink router send a ground station's copy.
MAVLINK_GCS_PORT = 14550
#: The hub's router (router/router.sh) sends gs's copy to this machine only: gs listens on loopback for it, never
#: the LAN.
ROUTER_GS_ENDPOINT = f"udpin:127.0.0.1:{MAVLINK_GCS_PORT}"
#: SITL or a HITL bridge on another machine sends over the network.
NETWORK_GS_ENDPOINT = f"udpin:0.0.0.0:{MAVLINK_GCS_PORT}"

# --- who may open gs's socket -------------------------------------------------------------
#: The console's dev server port (packages/console package.json `next dev -p`).
CONSOLE_DEV_PORT = 4300
#: The page origins a browser may open gs's socket from when none are declared (--console-origin,
#: GS_CONSOLE_ORIGINS): the console's dev server on this machine. A browser always sends Origin; a page on any
#: other site is refused, so a web page in the operator's browser cannot claim command. A client that is not a
#: browser sends none and is let in: it cannot be driven by a web page.
DEFAULT_CONSOLE_ORIGINS = (f"http://localhost:{CONSOLE_DEV_PORT}", f"http://127.0.0.1:{CONSOLE_DEV_PORT}")
#: Bind addresses that reach only this machine: the only ones gs serves without a command token.
LOOPBACK_HOSTS = ("127.0.0.1", "::1", "localhost")

#: The params gs writes only while the vehicle is known disarmed, decided from the NAME alone (never a client
#: flag): the calibration (each sensor's, the level and airspeed offsets), the radio (each channel's calibration,
#: the RC_* maps and settings), the flight-mode table, and the outputs (each bank's function, limits and disarmed
#: value, and the control allocation that maps the controls onto them). Each changes what flies the aircraft.
DISARMED_PARAMS_PATTERN = (r"^(CAL_\w+|SENS_BOARD_[XYZ]_OFF|SENS_DPRES_OFF"
                           r"|RC\d+_\w+|RC_\w+"
                           r"|COM_FLTMODE\d+|COM_FLTMODE_\w+"
                           r"|PWM_(MAIN|AUX)_\w+|HIL_ACT_\w+|CA_\w+)$")
#: param_set carrying this field is a calibration restore: the board uid the copy was kept for. gs refuses it
#: unless that is the uid the board confirmed (AUTOPILOT_VERSION) since its latest reboot.
CAL_RESTORE_FIELD = "calUid"

# --- geofence -----------------------------------------------------------------------
FENCE_POLYGON_MIN_VERTICES = 3   # two points bound no area; a circle needs a radius > 0

# --- practice (gs practice.py enforces) -----------------------------------------------
#: (default, lo, hi)
VLOS_M = (1000.0, 50.0, 10000.0)
EYE_M = (1.7, 0.0, 30.0)
EXPECT_WITHIN_S = (30.0, 1.0, 600.0)
#: kind -> (route, {param: (default, lo, hi)}). A duration of 0 is "until cleared".
FAULT_KINDS: dict[str, tuple[str, dict[str, tuple[float, float, float]]]] = {
    "gust": ("sim", {"speedMps": (6.0, 0.1, 30.0), "fromDeg": (270.0, 0.0, 360.0),
                     "rampS": (8.0, 0.0, 120.0), "holdS": (30.0, 1.0, 3600.0)}),
    "cloud": ("sim", {"irradianceWm2": (150.0, 0.0, 1400.0), "durationS": (120.0, 0.0, 7200.0)}),
    "cell_sag": ("sim", {"cell": (0.0, 0.0, 31.0), "dropV": (0.4, 0.01, 2.0),
                         "durationS": (60.0, 0.0, 7200.0)}),
    "rail_fault": ("sim", {"durationS": (0.0, 0.0, 7200.0)}),
    "gps_loss": ("mav", {"durationS": (30.0, 0.0, 3600.0)}),
    "airspeed_fail": ("mav", {"durationS": (60.0, 0.0, 3600.0)}),
    # Never latched: a blackout nobody remembers to clear is the aircraft's problem.
    "link_loss": ("gs", {"durationS": (20.0, 1.0, 600.0)}),
}

# --- names, for showing numbers to people ---------------------------------------------
#: The messages the console names (its `stream` verb, the rate panel).
MESSAGE_NAMES = (
    "HEARTBEAT", "SYS_STATUS", "SYSTEM_TIME", "GPS_RAW_INT", "GPS_STATUS", "SCALED_IMU", "RAW_IMU",
    "SCALED_PRESSURE", "ATTITUDE", "ATTITUDE_QUATERNION", "LOCAL_POSITION_NED", "GLOBAL_POSITION_INT",
    "SERVO_OUTPUT_RAW", "MISSION_CURRENT", "NAV_CONTROLLER_OUTPUT", "RC_CHANNELS", "VFR_HUD",
    "ATTITUDE_TARGET", "POSITION_TARGET_LOCAL_NED", "POSITION_TARGET_GLOBAL_INT", "HIL_ACTUATOR_CONTROLS",
    "HIGHRES_IMU", "TIMESYNC", "ALTITUDE", "BATTERY_STATUS", "ESTIMATOR_STATUS", "WIND_COV",
    "VIBRATION", "HOME_POSITION", "EXTENDED_SYS_STATE", "STATUSTEXT", "ESC_INFO", "ESC_STATUS",
    "ODOMETRY", "DEBUG_FLOAT_ARRAY", "ACTUATOR_OUTPUT_STATUS",
)
#: Messages the bound dialect lacks (MAVLink's development.xml), by number.
_UNBOUND_MSG_IDS = {"ESC_INFO": 290, "ESC_STATUS": 291}
#: The rates the Commands panel offers to change, in its order.
STREAM_CHOICES = ("ATTITUDE", "GLOBAL_POSITION_INT", "VFR_HUD", "POSITION_TARGET_GLOBAL_INT",
                  "BATTERY_STATUS", "ACTUATOR_OUTPUT_STATUS")

_NAMED_CMDS = (
    "MAV_CMD_NAV_WAYPOINT", "MAV_CMD_NAV_LOITER_UNLIM", "MAV_CMD_NAV_RETURN_TO_LAUNCH",
    "MAV_CMD_NAV_LAND", "MAV_CMD_NAV_TAKEOFF", "MAV_CMD_DO_SET_MODE", "MAV_CMD_DO_CHANGE_SPEED",
    "MAV_CMD_DO_REPOSITION", "MAV_CMD_COMPONENT_ARM_DISARM", "MAV_CMD_INJECT_FAILURE",
    "MAV_CMD_SET_MESSAGE_INTERVAL", "MAV_CMD_REQUEST_MESSAGE", "MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES",
    "MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN", "MAV_CMD_PREFLIGHT_CALIBRATION", "MAV_CMD_ACTUATOR_TEST",
)
#: MAV_CMD number -> the name shown beside it.
MAV_CMD_NAMES: dict[int, str] = {
    **{int(getattr(M, n)): n for n in _NAMED_CMDS},
    MAV_CMD_PACK: "MAV_CMD_USER_2 (pack relay)",
    31010: "MAV_CMD_USER_1 (MPPT relay)",
}
#: MAV_RESULT number -> name, without the prefix.
MAV_RESULT_NAMES: dict[int, str] = {
    v: e.name.removeprefix("MAV_RESULT_") for v, e in M.enums["MAV_RESULT"].items()
    if not e.name.endswith("_ENUM_END")
}
MAV_RESULT_NAMES.setdefault(6, "CANCELLED")    # in MAVLink's common.xml, missing from this pymavlink


# --- the simulator's feed (AircraftSim flightlink, JSON/UDP) ----------------------------
#: The keys the feed owns: what MAVLink has no carrier for (bridge.py says why each).
FEED_KEYS = frozenset({
    "genW", "loadW", "propW", "motorCurrent", "motorRpm", "irradiance", "sunEpochMs",
    "trackDeg", "windN", "windE", "windD",
    "truthLat", "truthLon", "truthAlt", "daylight", "cloudCover",
})
#: With `--vehicle feed` (no autopilot) the feed is the vehicle, and owns these too.
FEED_VEHICLE_KEYS = frozenset({
    "voltage", "current", "batteryRemaining",
    "lat", "lon", "alt", "roll", "pitch", "yaw", "airspeed", "groundspeed",
    "heading", "throttle", "elevator", "aileron", "rudder", "armed", "mode",
})
#: A feed datagram with this `type` is the run's manifest, not a frame: which
#: fields this run produces and, for each, the slot and variant that makes it:
#: {"type": "manifest", "run", "rig", "aircraft", "fields": {key: {"slot", "variant"}}}.
#: gs believes a feed value only when the manifest it holds names its key.
FEED_MANIFEST_TYPE = "manifest"
#: A field's variant: made by a model ("sim") or read off real hardware ("hw").
FEED_VARIANTS = ("sim", "hw")
#: The feed silent this long: gs forgets the manifest and every value it named.
#: The sender repeats the manifest every second, so this is three of them lost.
FEED_QUIET_MS = 3000
#: The frame key that carries the manifest gs holds to the consoles (absent: none).
FEED_FRAME_KEY = "feed"
#: The manifest's word that the battery PX4 reports is the run's own model, given to PX4 (AircraftSim flightlink
#: px4_battery: a flight on no real packs, i.e. SITL): {"slot", "variant"}. Absent: PX4 reports its own battery.
#: The console marks PX4's battery SIM from this alone, while it is not the real packs.
FEED_PX4_BATTERY_KEY = "px4Battery"
#: The frame key listing the MPPT node per declared slot (--mppts): a slot not listed has no MPPT.
MPPT_NODES_FRAME_KEY = "mpptNodes"
#: The frame key listing the pack CAN node ids gs was told the aircraft flies on (--packs), in that order; null when
#: none were declared. The console names packs by unit (node - 39) and `packs` means these.
PACK_NODES_FRAME_KEY = "packNodes"


# --- the console's copy ---------------------------------------------------------------
TS_PATH = Path(__file__).resolve().parents[2] / "console" / "src" / "link" / "protocol.gen.ts"


def _js(v: object) -> str:
    return json.dumps(v, ensure_ascii=False)


def _limits(t: tuple[float, float, float]) -> dict[str, float]:
    return {"default": t[0], "min": t[1], "max": t[2]}


def typescript() -> str:
    """protocol.gen.ts, exactly as this module states it."""
    words = {w: {"main": m, "sub": s, "full": mode_name(m, s)} for w, (m, s) in MODE_WORDS.items()}
    msg_ids = {n: _UNBOUND_MSG_IDS.get(n) or int(getattr(M, f"MAVLINK_MSG_ID_{n}")) for n in MESSAGE_NAMES}
    faults = {k: {"route": r, "params": {p: _limits(t) for p, t in ps.items()}}
              for k, (r, ps) in FAULT_KINDS.items()}
    lines = [
        "// GENERATED by packages/gs/gs/protocol.py (cd packages/gs && uv run python -m gs.protocol).",
        "// Do not edit: gs enforces these, and a gs test fails while this file is stale.",
        "",
        f"export const WS_PORT = {WS_PORT};",
        "",
        "export interface Px4Mode { main: number; sub: number; full: string }",
        "export interface Limits { default: number; min: number; max: number }",
        "",
        f"export const MAIN_MODES: Record<number, string> = {_js(MAIN_MODES)};",
        f"export const AUTO_SUBMODES: Record<number, string> = {_js(AUTO_SUBMODES)};",
        "/** Every word an operator types for a mode, lower-case. */",
        f"export const MODE_WORDS: Record<string, Px4Mode> = {_js(words)};",
        "/** custom_mode main -> name, for the modes where the RC sticks fly the aircraft. */",
        f"export const STICK_MODES: Record<number, string> = {_js({m: MAIN_MODES[m] for m in STICK_MODES})};",
        "",
        f"export const FORCE_ARM_MAGIC = {FORCE_ARM_MAGIC};",
        "/** The MAV_CMD each named gs command goes out as. */",
        f"export const COMMANDS = {_js(COMMANDS)} as const;",
        "export type CommandName = keyof typeof COMMANDS;",
        f"export const CMD_IN_PROGRESS_MS = {CMD_IN_PROGRESS_MS};",
        "",
        f"export const MAV_CMD_PACK = {MAV_CMD_PACK};",
        f"export const PACK_ACTIONS = {_js(PACK_ACTIONS)} as const;",
        f"export const PACK_ACK_WAIT_MS = {PACK_ACK_WAIT_MS};",
        f"export const PACK_SILENT_MS = {PACK_SILENT_MS};",
        f"export const RAW_NOT_ALLOWED: Record<number, string> = {_js(RAW_NOT_ALLOWED)};",
        "",
        f"export const MAV_CMD_MPPT = {MAV_CMD_MPPT};",
        f"export const MPPT_FIELDS = {_js(MPPT_FIELDS)} as const;",
        f"export const MPPT_UNITS: Record<string, string> = {_js(MPPT_UNITS)};",
        f"export const MPPT_ALGORITHMS: Record<number, string> = {_js(MPPT_ALGORITHMS)};",
        f"export const MPPT_VALUE_SCALE = {MPPT_VALUE_SCALE};",
        f"export const MPPT_VMAX_PARAM = {_js(MPPT_VMAX_PARAM)};",
        f"export const MPPT_ACK_WAIT_MS = {MPPT_ACK_WAIT_MS};",
        "",
        f"export const CALIBRATIONS = {_js(CALIBRATIONS)} as const;",
        f"export const CAL_PREFIX = {_js(CAL_PREFIX)};",
        f"export const CAL_SILENCE_MS = {CAL_SILENCE_MS};",
        f"export const ACTUATOR_TEST_MAX_S = {ACTUATOR_TEST_MAX_S};",
        f"export const OUTPUT_FUNC_MOTOR1 = {OUTPUT_FUNC_MOTOR1};",
        f"export const OUTPUT_FUNC_SERVO1 = {OUTPUT_FUNC_SERVO1};",
        f"export const ACTUATOR_TEST_SLOTS = {ACTUATOR_TEST_SLOTS};",
        f"export const ACTUATOR_FUNC_MOTOR1 = {ACTUATOR_FUNC_MOTOR1};",
        f"export const ACTUATOR_FUNC_SERVO1 = {ACTUATOR_FUNC_SERVO1};",
        f"export const MOTOR_TEST_CONFIRM = {_js(MOTOR_TEST_CONFIRM)};",
        f"export const PREFLIGHT_NOT_OVERRIDABLE = {_js(list(PREFLIGHT_NOT_OVERRIDABLE))} as const;",
        f"export const DISARMED_ONLY = {_js(list(DISARMED_ONLY))} as const;",
        f"export const SURFACE_TYPES: Record<number, string> = {_js(SURFACE_TYPES)};",
        f"export const RC_CHANNELS_MAX = {RC_CHANNELS_MAX};",
        f"export const RC_MAP = {_js(RC_MAP)} as const;",
        f"export const FLTMODE_SLOTS = {FLTMODE_SLOTS};",
        f"export const FLTMODE_PARAM = {_js(FLTMODE_PARAM)};",
        f"export const FLIGHT_MODE_GROUPS: Record<string, Record<number, string>> = {_js(FLIGHT_MODE_GROUPS)};",
        f"export const FLTMODE_REPORTS: Record<number, string> = {_js(FLTMODE_REPORTS)};",
        f"export const RC_IN_MODE_PARAM = {_js(RC_IN_MODE_PARAM)};",
        f"export const RC_IN_USES_RC = {_js(list(RC_IN_USES_RC))} as const;",
        f"export const RC_CHAN_CNT_PARAM = {_js(RC_CHAN_CNT_PARAM)};",
        f"export const RC_MIN_RANGE: [number, number] = {_js(list(RC_MIN_RANGE))};",
        f"export const RC_MAX_RANGE: [number, number] = {_js(list(RC_MAX_RANGE))};",
        f"export const RC_STATES = {_js(list(RC_STATES))} as const;",
        f"export const RC_IN_MODES: Record<number, string> = {_js(RC_IN_MODES)};",
        f"export const DISARMED_PARAMS_PATTERN = new RegExp({_js(DISARMED_PARAMS_PATTERN)});",
        f"export const CAL_RESTORE_FIELD = {_js(CAL_RESTORE_FIELD)};",
        f"export const CALIBRATION_SET_PATTERN = new RegExp({_js(CALIBRATION_SET_PATTERN)});",
        "",
        f"export const FENCE_POLYGON_MIN_VERTICES = {FENCE_POLYGON_MIN_VERTICES};",
        "",
        f"export const VLOS_M: Limits = {_js(_limits(VLOS_M))};",
        f"export const EYE_M: Limits = {_js(_limits(EYE_M))};",
        f"export const EXPECT_WITHIN_S: Limits = {_js(_limits(EXPECT_WITHIN_S))};",
        f"export const FAULT_KINDS = {_js(faults)} as const;",
        "",
        f"export const FEED_KEYS = {_js(sorted(FEED_KEYS))} as const;",
        f"export const FEED_VEHICLE_KEYS = {_js(sorted(FEED_VEHICLE_KEYS))} as const;",
        f"export const FEED_VARIANTS = {_js(list(FEED_VARIANTS))} as const;",
        f"export const FEED_QUIET_MS = {FEED_QUIET_MS};",
        f"export const FEED_FRAME_KEY = {_js(FEED_FRAME_KEY)};",
        f"export const FEED_PX4_BATTERY_KEY = {_js(FEED_PX4_BATTERY_KEY)};",
        f"export const MPPT_NODES_FRAME_KEY = {_js(MPPT_NODES_FRAME_KEY)};",
        f"export const PACK_NODES_FRAME_KEY = {_js(PACK_NODES_FRAME_KEY)};",
        "",
        f"export const MESSAGE_IDS: Record<string, number> = {_js(msg_ids)};",
        f"export const STREAM_CHOICES = {_js(list(STREAM_CHOICES))} as const;",
        f"export const MAV_CMD_NAMES: Record<number, string> = {_js(MAV_CMD_NAMES)};",
        f"export const MAV_RESULT_NAMES: Record<number, string> = {_js(MAV_RESULT_NAMES)};",
        "",
    ]
    return "\n".join(lines)


def main() -> int:
    TS_PATH.write_text(typescript())
    print(f"wrote {TS_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
