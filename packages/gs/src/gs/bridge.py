"""MAVLink + the simulator's JSON feed -> the WebSocket the console reads.

    PX4 ──MAVLink──► [gs] ──JSON/WS:8790──► console
         flightlink JSON/UDP:14555 ─┘  (the sim's power model and scene: FEED_KEYS)

gs cannot tell a simulated PX4 from the aircraft, which is what makes "sim ==
real aircraft" hold. Why each constant and rule below is what it is, with the
failure that taught it, is in docs/gs-notes.md under the same name.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import queue
import secrets
import socket
import struct
import threading
import time
import traceback
from collections import deque
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import websockets

# MAVLink 2, and rebound explicitly: the flag alone does nothing once anything
# has imported mavutil, and the v2-only messages then vanish without an error.
os.environ.setdefault("MAVLINK20", "1")
from pymavlink import mavutil  # noqa: E402

from . import __version__  # noqa: E402
from . import console as _console
from . import endpoint as _endpoint
from . import host as _host
from . import packs as _bms
from .endpoint import stable_device_path  # noqa: F401  (its tests reach it here)
from .events import EventDecoder, find_metadata
from .flightlog import FlightLog
from .ftp import FtpRead
from .practice import KIND_NAMES, OpsPlanError, Practice, inject_command, post_json, sim_records, duration_ms
from .track import RunTrack
from .watchdog import Watchdog

if not hasattr(mavutil.mavlink, "MAVLINK_MSG_ID_ACTUATOR_OUTPUT_STATUS"):
    mavutil.set_dialect(os.environ.get("MAVLINK_DIALECT", "all"))
M = mavutil.mavlink

BROADCAST_HZ = 25
STALE_MS = 2000          # no vehicle traffic for this long: the link is "stale"
LOST_MS = 5000           # ...and for this long: "lost"
# The vehicle's uptime clock going backward is a reorder, a 49.7-day wrap or a reboot.
REBOOT_GAP_MS = 5000             # a backward jump this big is a reboot (or the wrap)
BOOT_MS_WRAP = 2 ** 32           # time_boot_ms is uint32 ms
BOOT_WRAP_MARGIN_MS = 60_000     # "near" either end of the counter
BOOT_REBOOT_RATIO = 2            # a smaller jump is a candidate only if it lost half the uptime
BOOT_REBOOT_MIN_UPTIME_MS = 5_000    # ...and the vehicle had been up this long
# A run of reboots is two sources sharing a sysid, which gs names instead of obeying.
POS_PEERS_MAX = 16
REBOOT_STORM_WINDOW_MS = 10_000
REBOOT_STORM_MAX = 3
ASKED_MAX = 256                  # request ids remembered, to name a refusal in the event log
ASKED_TEXT_MAX = 80
CMD_HISTORY_MAX = 200             # cmd_log messages a console is sent on connect
CONSOLE_WRITES = ("command", "command_raw", "param_set")
NOT_RELAYED = frozenset({"scripts"})      # broadcasts the public viewer is never sent
TARGET_STALE_MS = 3000           # re-request POSITION_TARGET once the setpoint stream goes quiet
# The age group of each message: fields that arrive together go stale together.
_AGE_GROUPS = {
    "GLOBAL_POSITION_INT": "position", "ATTITUDE": "attitude", "HIGHRES_IMU": "imu",
    "VFR_HUD": "airdata", "WIND_COV": "wind", "GPS_RAW_INT": "gps", "BATTERY_STATUS": "battery",
    "ACTUATOR_OUTPUT_STATUS": "actuators", "HIL_ACTUATOR_CONTROLS": "actuators",
    "SYS_STATUS": "health", "EKF_STATUS_REPORT": "ekf", "ESTIMATOR_STATUS": "ekf",
    "EXTENDED_SYS_STATE": "landed", "HOME_POSITION": "home",
}
GPS_SATS_UNKNOWN = 255           # GPS_RAW_INT.satellites_visible: UINT8_MAX = not known
_LANDED_STATES = {1: "on_ground", 2: "in_air", 3: "takeoff", 4: "landing"}   # 0: absent, not a guess

TARGET_SYSTEM = 1                # until a vehicle is locked (Bridge._vehicle)
TARGET_COMPONENT = 1
GCS_SYSTEM = 255                 # our own identity on the wire (QGC convention)
GCS_COMPONENT = 190              # MAV_COMP_ID_MISSIONPLANNER
CMD_MAX_TRIES = 3                # COMMAND_LONG sends before "timeout"
CMD_RETRY_MS = 1000
CMD_IN_PROGRESS_MS = 15000       # after MAV_RESULT_IN_PROGRESS, the wait for the final ack
LATE_ACK_WINDOW_MS = 10000       # an ACK this long after a timeout is that command's echo
MODE_VERIFY_MS = 5000            # a mode command's verdict is the mode PX4 then reports
HOST_SAMPLE_MS = 5000

LINK_REOPEN_MIN_S = 1.0
LINK_REOPEN_MAX_S = 10.0
LINK_RECV_ERRORS_BEFORE_REOPEN = 5
SERIAL_WRITE_TIMEOUT_S = 2.0     # a serial write that waits this long is a stuck peer
LINK_WRITE_FAILURES_BEFORE_REOPEN = 3

PARAM_PROGRESS_EVERY = 25
PARAM_GAP_QUIET_MS = 1500        # the list went quiet: re-request what is missing
PARAM_SET_TIMEOUT_MS = 2000
PARAM_SET_MAX_TRIES = 3
PARAM_GAP_MAX_SWEEPS = 10
PARAM_GAP_READS = 200            # gap reads per quiet sweep on a fat pipe
PARAM_BATCH_MS = 50              # PARAM_VALUEs are coalesced into one `params` message
PARAM_BATCH_MAX = 64
PARAM_PACED_BELOW_BPS = 20_000   # a narrower link gets paced reads, not the list flood
PARAM_REFRESH_COOLDOWN_MS = 60_000   # between a non-commander's parameter walks
PLAN_PULL_COOLDOWN_MS = 10_000       # ...and plan reads
CLIENT_BACKLOG_MAX_BYTES = 512 * 1024    # a console this far behind is closed
STATUSTEXT_CHUNK = 50
STATUSTEXT_RUN_TIMEOUT_MS = 2_000    # a chunked run this quiet is flushed as it stands
STATUSTEXT_MAX_CHUNKS = 20
STREAM_REQ_MIN_MS = 1_000        # re-asking for a stream backs off from this...
STREAM_REQ_MAX_MS = 60_000       # ...to this
STREAM_STALE_MS = 5_000          # a requested stream this old is asked for again
PARAM_TYPES_MAX = 4_000
PARAM_LINK_SHARE = 0.30          # of the link a paced refresh may use
PARAM_READ_BURST = 8
PARAM_READ_RETRY_MS = 3000
PARAM_PACED_STALL_MS = 15000

DEFAULT_SERIAL_BAUD = 57600
GCS_HEARTBEAT_MS = 1000          # PX4 believes in a ground station only while it hears one
SERIAL_GOODPUT_FRACTION = 0.6    # of baud/10: a SiK radio's share after framing/ECC/duty
NET_BUDGET_BPS = 1_000_000.0     # UDP/TCP/USB: effectively free
EXTRA_STREAM_SHARE = 0.25        # of the link gs may spend on the streams it asks for
MAVLINK2_OVERHEAD = 12
REQUEST_HZ_MAX = 25.0
REQUEST_HZ_MIN = 1.0

_NAN = float("nan")
_GCS_ID = {"source_system": GCS_SYSTEM, "source_component": GCS_COMPONENT}
_CDC_ACM_HINTS = ("ttyacm", "usbmodem")     # USB CDC-ACM ignores the baud rate: a fat pipe


def _serial_of(endpoint: str, baud: int) -> tuple[str, int] | None:
    """(device, baud) of a `serial:<device>[:<baud>]` endpoint, None for any other."""
    if not endpoint.startswith("serial:"):
        return None
    parts = endpoint.split(":")
    return (parts[1] if len(parts) > 1 else ""), (int(parts[2]) if len(parts) > 2 and parts[2] else baud)


def _is_device(endpoint: str) -> bool:
    return "://" not in endpoint and (endpoint.startswith("/dev/") or endpoint.upper().startswith("COM"))


def open_connection(endpoint: str, baud: int = DEFAULT_SERIAL_BAUD) -> Any:
    """Open a MAVLink link on any transport: udpin/udpout/tcp go straight to
    pymavlink, `serial:<device>[:<baud>]` or a bare device path is a serial port."""
    serial = _serial_of(endpoint, baud)
    if serial is None and _is_device(endpoint) and ":" not in endpoint.split("/")[-1]:
        serial = (endpoint, baud)
    if serial is None:
        return mavutil.mavlink_connection(endpoint, **_GCS_ID)
    return _bounded_writes(mavutil.mavlink_connection(serial[0], baud=serial[1], **_GCS_ID))


def _bounded_writes(conn: Any) -> Any:
    """A serial link whose writes give up (SERIAL_WRITE_TIMEOUT_S) and that no
    other process can open: the second fence behind endpoint.py's holder check."""
    port = getattr(conn, "port", None)
    if port is not None and hasattr(port, "write_timeout"):
        port.write_timeout = SERIAL_WRITE_TIMEOUT_S
    if port is not None and hasattr(port, "exclusive"):
        try:
            port.exclusive = True
        except Exception:
            conn.close()
            raise
    return conn


def _is_usb_cdc(device: str) -> bool:
    # By the node a link resolves to as well: a by-id name hints at nothing.
    return any(h in name.lower() for name in (device, os.path.realpath(device)) for h in _CDC_ACM_HINTS)


def link_budget_bps(endpoint: str, baud: int = DEFAULT_SERIAL_BAUD) -> float:
    """Usable goodput of an endpoint, bytes/sec: a real UART is the constraint
    (a telemetry radio); IP and USB CDC-ACM are free."""
    serial = _serial_of(endpoint, baud) or ((endpoint, baud) if _is_device(endpoint) else None)
    if serial is None or _is_usb_cdc(serial[0]):
        return NET_BUDGET_BPS
    return (serial[1] / 10.0) * SERIAL_GOODPUT_FRACTION     # 8N1: 10 bits per byte


def message_bytes(msg_id: int) -> int:
    """On-the-wire size of a message id, from pymavlink's own definitions."""
    cls = M.mavlink_map.get(msg_id)
    return (getattr(getattr(cls, "unpacker", None), "size", 0) or 64) + MAVLINK2_OVERHEAD


def param_read_hz(budget_bps: float) -> float:
    """Params per second a paced refresh may request: budgeted on the value coming back."""
    return max(1.0, (budget_bps * PARAM_LINK_SHARE) / message_bytes(M.MAVLINK_MSG_ID_PARAM_VALUE))


def budgeted_hz(budget_bps: float, msg_id: int, shares: int = 1) -> float:
    """Highest rate gs may ask for a message, given the link and how many extra
    streams share its slice. Clamped to [REQUEST_HZ_MIN, REQUEST_HZ_MAX]."""
    hz = (budget_bps * EXTRA_STREAM_SHARE) / max(1, shares) / message_bytes(msg_id)
    return max(REQUEST_HZ_MIN, min(REQUEST_HZ_MAX, hz))


# POSITION_TARGET_GLOBAL_INT is lat/lon only in these frames, and `targetAlt` is
# measured from what the frame says (`targetAltFrame`).
_ALT_FRAME = {0: "amsl", 5: "amsl", 3: "home", 6: "home", 10: "terrain", 11: "terrain"}
_GLOBAL_FRAMES = frozenset(_ALT_FRAME)
_POS_IGNORE_BITS = 0b11          # type_mask: no position setpoint in this message

MSG_ACTUATOR_OUTPUT_STATUS = M.MAVLINK_MSG_ID_ACTUATOR_OUTPUT_STATUS
MSG_POSITION_TARGET_GLOBAL_INT = M.MAVLINK_MSG_ID_POSITION_TARGET_GLOBAL_INT
MSG_WIND_COV = M.MAVLINK_MSG_ID_WIND_COV
MSG_HIGHRES_IMU = M.MAVLINK_MSG_ID_HIGHRES_IMU       # for the load factor
LOAD_FACTOR_HZ = 10.0
LOAD_FACTOR_ALPHA = 0.3          # smoothing per sample: ~0.3 s
_IMU_ZACC = 1 << 2               # HIGHRES_IMU.fields_updated
# Streams PX4 sends a GCS that gs never reads: asked to stop, on this channel only.
# LOCAL_POSITION_NED is deliberately not here (docs/gs-notes.md, _TRIMMABLE).
_TRIMMABLE = {
    "ATTITUDE_QUATERNION": M.MAVLINK_MSG_ID_ATTITUDE_QUATERNION,
    "ODOMETRY": M.MAVLINK_MSG_ID_ODOMETRY,
}
# The streams gs asks for, and each one's request: (id, age group whose silence
# re-asks, the most to ask for). The target has no age group: _last_target_at.
_REQUESTED = (
    (MSG_ACTUATOR_OUTPUT_STATUS, "actuators", REQUEST_HZ_MAX),
    (MSG_WIND_COV, "wind", REQUEST_HZ_MAX),
    (MSG_POSITION_TARGET_GLOBAL_INT, None, REQUEST_HZ_MAX),
    (MSG_HIGHRES_IMU, "imu", LOAD_FACTOR_HZ),
)
_REQUESTED_IDS = {
    "HIGHRES_IMU": MSG_HIGHRES_IMU, "ACTUATOR_OUTPUT_STATUS": MSG_ACTUATOR_OUTPUT_STATUS,
    "POSITION_TARGET_GLOBAL_INT": MSG_POSITION_TARGET_GLOBAL_INT, "WIND_COV": MSG_WIND_COV,
}


def build_command(name: str, args: dict[str, Any]) -> tuple[int, list[float]]:
    """Map a WS command (docs/ws-contract.md) to (MAV_CMD, 7 params). gs refuses
    what it can prove wrong rather than forwarding it for PX4 to interpret."""
    mode_flag = float(M.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED)
    if name in ("arm", "disarm"):
        force = 21196.0 if bool(args.get("force", False)) else 0.0
        return M.MAV_CMD_COMPONENT_ARM_DISARM, [1.0 if name == "arm" else 0.0, force, 0, 0, 0, 0, 0]
    if name == "set_mode":
        return M.MAV_CMD_DO_SET_MODE, [mode_flag, int(args.get("main", 0)), int(args.get("sub", 0)), 0, 0, 0, 0]
    if name == "takeoff":
        alt = float(args.get("alt", 30.0))
        if not math.isfinite(alt) or alt <= 0:
            raise ValueError(f"takeoff needs a positive altitude, got {alt}")
        return M.MAV_CMD_NAV_TAKEOFF, [0, 0, 0, _NAN, _NAN, _NAN, alt]
    if name == "land":
        return M.MAV_CMD_NAV_LAND, [0, 0, 0, _NAN, _NAN, _NAN, 0]
    if name == "rtl":
        return M.MAV_CMD_NAV_RETURN_TO_LAUNCH, [0, 0, 0, 0, 0, 0, 0]
    if name == "hold":           # PX4 loiters by a mode switch, not a NAV_LOITER verb
        return M.MAV_CMD_DO_SET_MODE, [mode_flag, 4, 3, 0, 0, 0, 0]
    if name == "reposition":     # fixed-wing: loiter at the point. A missing alt keeps the current one
        lat, lon, alt = (float(args.get(k, _NAN)) for k in ("lat", "lon", "alt"))
        if not (math.isfinite(lat) and math.isfinite(lon)):
            raise ValueError("reposition needs a finite lat and lon")
        if not -90.0 <= lat <= 90.0 or not -180.0 <= lon <= 180.0:
            raise ValueError(f"reposition lat/lon out of range: {lat}, {lon}")
        return M.MAV_CMD_DO_REPOSITION, [-1, 1, 0, _NAN, lat, lon, alt]
    if name == "set_message_interval":   # the console speaks Hz; PX4 a period in us, -1 = stop
        raw_id = args.get("msgId")
        try:
            if isinstance(raw_id, bool) or raw_id is None:
                raise ValueError
            msg_id = int(raw_id)
        except (TypeError, ValueError):
            raise ValueError("set_message_interval needs an integer msgId") from None
        if msg_id < 0:
            raise ValueError("msgId must not be negative")
        try:
            hz = float(args.get("hz") or 0)
        except (TypeError, ValueError):
            raise ValueError("set_message_interval needs a numeric hz") from None
        if not math.isfinite(hz):
            raise ValueError("hz must be finite")
        return M.MAV_CMD_SET_MESSAGE_INTERVAL, [float(msg_id), -1.0 if hz <= 0 else 1e6 / hz, 0, 0, 0, 0, 0]
    if name == "pack":           # one battery pack on, off or clear faults, through PX4's relay
        return _bms.command(args)
    raise ValueError(f"unknown command '{name}'")


# PX4 memcpy's an integer param into the float field: decode and encode by bit pattern.
_INT_PTYPES = {
    M.MAV_PARAM_TYPE_UINT8, M.MAV_PARAM_TYPE_INT8, M.MAV_PARAM_TYPE_UINT16,
    M.MAV_PARAM_TYPE_INT16, M.MAV_PARAM_TYPE_UINT32, M.MAV_PARAM_TYPE_INT32,
}


def param_decode(wire: float, ptype: int) -> float:
    """Wire float -> logical value. Integer types come back as an int."""
    if ptype in _INT_PTYPES:
        try:
            return struct.unpack("<i", struct.pack("<f", wire))[0]
        except (struct.error, OverflowError):
            return wire
    return wire


def param_encode(value: float, ptype: int) -> float:
    """Logical value -> wire float for PARAM_SET."""
    if ptype in _INT_PTYPES:
        return struct.unpack("<f", struct.pack("<i", int(round(value))))[0]
    return float(value)


_RESULT_TEXT = {0: "accepted", 1: "temporarily rejected", 2: "denied", 3: "unsupported",
                4: "failed", 5: "in progress", 6: "cancelled"}
_MISSION_RESULT_TEXT = {0: "accepted", 1: "error", 2: "unsupported frame", 3: "unsupported", 4: "no space",
                        5: "invalid", 13: "invalid param", 14: "invalid sequence", 15: "denied", 16: "cancelled"}


def result_text(result: int) -> str:
    return _RESULT_TEXT.get(result, f"result {result}")


def mission_result_text(result: int) -> str:
    return _MISSION_RESULT_TEXT.get(result, f"result {result}")


# --- the mission, fence and rally planes ---------------------------------------
MAV_MISSION_TYPE_MISSION = M.MAV_MISSION_TYPE_MISSION
MAV_MISSION_TYPE_FENCE = M.MAV_MISSION_TYPE_FENCE
MAV_MISSION_TYPE_RALLY = M.MAV_MISSION_TYPE_RALLY
MISSION_OP_TIMEOUT_MS = 1500     # no handshake progress: retry
MISSION_MAX_TRIES = 3

_KIND_TO_CMD = {
    "takeoff": M.MAV_CMD_NAV_TAKEOFF, "waypoint": M.MAV_CMD_NAV_WAYPOINT,
    "loiter_unlim": M.MAV_CMD_NAV_LOITER_UNLIM, "loiter_time": M.MAV_CMD_NAV_LOITER_TIME,
    "loiter_turns": M.MAV_CMD_NAV_LOITER_TURNS, "loiter_to_alt": M.MAV_CMD_NAV_LOITER_TO_ALT,
    "change_speed": M.MAV_CMD_DO_CHANGE_SPEED, "rtl": M.MAV_CMD_NAV_RETURN_TO_LAUNCH,
    "land": M.MAV_CMD_NAV_LAND,
    "fence_inclusion": M.MAV_CMD_NAV_FENCE_POLYGON_VERTEX_INCLUSION,
    "fence_exclusion": M.MAV_CMD_NAV_FENCE_POLYGON_VERTEX_EXCLUSION,
    "fence_circle_inclusion": M.MAV_CMD_NAV_FENCE_CIRCLE_INCLUSION,
    "fence_circle_exclusion": M.MAV_CMD_NAV_FENCE_CIRCLE_EXCLUSION,
    "rally": M.MAV_CMD_NAV_RALLY_POINT,
}
_CMD_TO_KIND = {v: k for k, v in _KIND_TO_CMD.items()}
_FENCE_POLY_KINDS = ("fence_inclusion", "fence_exclusion")
_FENCE_CIRCLE_KINDS = ("fence_circle_inclusion", "fence_circle_exclusion")
_COMMAND_ONLY_KINDS = ("rtl", "change_speed")    # a command, not a place: MAV_FRAME_MISSION
_NO_POSITION_KINDS = _COMMAND_ONLY_KINDS + ("takeoff", "land")   # lat/lon 0 means "here" to PX4
_ALT_KINDS = ("takeoff", "waypoint", "loiter_unlim", "loiter_time", "loiter_turns", "loiter_to_alt")
SPEED_TYPE_AIRSPEED = M.SPEED_TYPE_AIRSPEED
SPEED_TYPE_GROUNDSPEED = M.SPEED_TYPE_GROUNDSPEED
# kind -> ((console param, MISSION_ITEM param number), ...) for the kinds whose
# params are plain numbers, in the order a readback lists them. change_speed and
# loiter_to_alt (whose radius is param2, not param3) are spelled out below.
_ITEM_PARAMS = {
    "waypoint": (("acceptRadius", 2),), "takeoff": (("pitch", 1),),
    "loiter_unlim": (("radius", 3),),
    "loiter_time": (("radius", 3), ("seconds", 1)), "loiter_turns": (("radius", 3), ("turns", 1)),
    **{k: (("vertexCount", 1),) for k in _FENCE_POLY_KINDS},
    **{k: (("radius", 1),) for k in _FENCE_CIRCLE_KINDS},
}
# A push/pull message type -> its plane: mission_type on the wire, the download
# reply's type and the ack's. One handshake serves all three.
_PLAN_PLANES = {
    f"{name}_{verb}": {"mtype": mtype, "rtype": name, "ack_type": f"{name}_ack"}
    for name, mtype in (("mission", MAV_MISSION_TYPE_MISSION), ("fence", MAV_MISSION_TYPE_FENCE),
                        ("rally", MAV_MISSION_TYPE_RALLY))
    for verb in ("push", "pull")
}


def mission_item_fields(seq: int, item: dict[str, Any]) -> dict[str, Any]:
    """Map a console mission item (docs/ws-contract.md) to MISSION_ITEM_INT
    fields. A missing or impossible coordinate is refused, never sent as 0/0."""
    if not isinstance(item, dict):
        raise ValueError("mission item must be an object")
    kind = item.get("kind", "waypoint")
    cmd = _KIND_TO_CMD.get(kind)
    if cmd is None:
        raise ValueError(f"unknown mission kind '{kind}'")
    p = item.get("params") or {}
    if not isinstance(p, dict):
        raise ValueError("params must be an object")
    where = f"item {seq} ({kind})"

    def coord(name: str, limit: float, required: bool) -> float:
        v = item.get(name)
        if v is None:
            if required:
                raise ValueError(f"{where}: {name} is required")
            return 0.0
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise ValueError(f"{where}: {name} must be a number")
        f = float(v)
        if not math.isfinite(f):
            raise ValueError(f"{where}: {name} must be a finite number")
        if abs(f) > limit:
            raise ValueError(f"{where}: {name} {f:g} is outside +/-{limit:g}")
        return f

    def num(name: str, default: float) -> float:
        """A number that decides how the aircraft flies: refused, never coerced."""
        v = p.get(name)
        if v is None:
            return default
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
            raise ValueError(f"{where}: {name} must be a finite number")
        return float(v)

    lat = coord("lat", 90.0, kind not in _NO_POSITION_KINDS)
    lon = coord("lon", 180.0, kind not in _NO_POSITION_KINDS)
    alt = coord("alt", 100_000.0, kind in _ALT_KINDS)    # relative metres; the bound stops int32 nonsense
    if kind == "takeoff" and alt <= 0:
        raise ValueError(f"item {seq} (takeoff): alt must be above 0, got {alt:g}")
    n = [0.0] * 5                # param1..param4 at their own index
    if kind == "change_speed":   # p1 speed type, p2 speed m/s, p3 throttle %; -1 = leave it
        n[1] = num("speedType", float(SPEED_TYPE_AIRSPEED))
        if n[1] not in (SPEED_TYPE_AIRSPEED, SPEED_TYPE_GROUNDSPEED):
            raise ValueError(f"{where}: speedType must be 0 (airspeed) or 1 (groundspeed), got {n[1]:g}")
        n[3] = num("throttle", -1.0)
        if n[3] != -1.0 and not 0.0 <= n[3] <= 100.0:
            raise ValueError(f"{where}: throttle must be 0..100 % or -1 (no change), got {n[3]:g}")
        if p.get("speed") is None:
            raise ValueError(f"{where}: speed is required")
        n[2] = num("speed", -1.0)
        if not (n[2] > 0.0 or (n[2] == -1.0 and n[3] != -1.0)):    # "no change" only beside a throttle
            raise ValueError(f"{where}: speed must be above 0 m/s, got {n[2]:g}")
    elif kind == "loiter_to_alt":    # p1 leave on the heading to the next item, p4 exit from the tangent
        n[1] = 1.0 if num("headingRequired", 0.0) else 0.0
        n[2] = num("radius", 0.0)
        n[4] = 1.0 if num("exitXtrack", 0.0) else 0.0
    for name, at in _ITEM_PARAMS.get(kind, ()):
        v = p.get(name, p.get("radius", 0)) if kind == "waypoint" else p.get(name, 0)
        n[at] = float(v or 0)
    # PX4 NAKs a whole mission whose command-only item is not MAV_FRAME_MISSION;
    # fence items carry no altitude.
    if kind in _COMMAND_ONLY_KINDS:
        frame, lat, lon, alt = M.MAV_FRAME_MISSION, 0.0, 0.0, 0.0
    elif kind in _FENCE_POLY_KINDS or kind in _FENCE_CIRCLE_KINDS:
        frame = M.MAV_FRAME_GLOBAL
    else:
        frame = M.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT
    return {"frame": frame, "command": cmd, "current": 1 if seq == 0 else 0, "autocontinue": 1,
            "param1": n[1], "param2": n[2], "param3": n[3], "param4": n[4],
            "x": int(round(lat * 1e7)), "y": int(round(lon * 1e7)), "z": alt}


FENCE_POLYGON_MIN_VERTICES = 3   # two points bound no area


def validate_fence_plan(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Check a FENCE plan and return it with each polygon's `vertexCount`
    DERIVED here (consecutive same-kind vertices are one polygon). A client's
    count that disagrees is refused, never silently corrected."""
    out: list[dict[str, Any]] = []
    for it in items:
        if not isinstance(it, dict):
            raise ValueError("fence item must be an object")
        out.append({**it, "params": dict(it.get("params") or {})})
    i = 0
    while i < len(out):
        kind = out[i].get("kind")
        if kind in _FENCE_POLY_KINDS:
            j = i
            while j < len(out) and out[j].get("kind") == kind:
                j += 1
            count = j - i
            if count < FENCE_POLYGON_MIN_VERTICES:
                raise ValueError(f"item {i}: a polygon fence needs at least "
                                 f"{FENCE_POLYGON_MIN_VERTICES} vertices, got {count}")
            for k in range(i, j):
                claimed = out[k]["params"].get("vertexCount")
                if claimed is not None and int(claimed) != count:
                    raise ValueError(f"item {k}: client says vertexCount {int(claimed)} but this "
                                     f"polygon run has {count} vertices")
                out[k]["params"]["vertexCount"] = count
            i = j
            continue
        if kind in _FENCE_CIRCLE_KINDS:
            try:
                radius = float(out[i]["params"].get("radius") or 0)
            except (TypeError, ValueError):
                raise ValueError(f"item {i}: circle radius must be a number") from None
            if radius <= 0:
                raise ValueError(f"item {i}: a circle fence needs a radius > 0, got {radius:g}")
        i += 1
    return out


def _f32(v: float) -> float:
    """A float32 off the wire as the decimal it was sent as (9.7, not 9.699999809265137)."""
    return float(f"{float(v):.7g}")


def _wire_f32(v: float) -> float:
    """A float as MISSION_ITEM_INT and PARAM_VALUE carry it (float32)."""
    return struct.unpack("<f", struct.pack("<f", float(v)))[0]


# gs reads the vehicle's mission itself (on arm, when MISSION_CURRENT says it
# changed, after another station's upload) and waits out any transfer it hears
# that is not its own: PX4 serves one at a time.
PLAN_AUTO_QUIET_MS = 3_000
PLAN_AUTO_RETRY_MS = 5_000
PLAN_AUTO_TRIES = 3
MISSION_TOTAL_UNKNOWN = 65535    # MISSION_CURRENT.total when PX4 does not say
_MISSION_PROTOCOL = frozenset({"MISSION_REQUEST_INT", "MISSION_REQUEST", "MISSION_COUNT",
                               "MISSION_ITEM_INT", "MISSION_ACK"})
_MAVLINK2_HEADER = 10
_MISSION_CURRENT_ID_AT = 6       # seq u16, total u16, state u8, mode u8, mission_id u32


def mission_current_id(msg: Any) -> int:
    """MISSION_CURRENT.mission_id (PX4 1.15+), or 0 when the vehicle sends none.
    Read from the frame: pymavlink 2.4.50 does not decode the extension, and
    MAVLink 2 truncates trailing zero bytes."""
    try:
        buf = bytes(msg.get_msgbuf())
    except Exception:
        return 0
    if len(buf) < _MAVLINK2_HEADER or buf[0] != 0xFD:
        return 0
    payload = buf[_MAVLINK2_HEADER:_MAVLINK2_HEADER + buf[1]]
    raw = payload[_MISSION_CURRENT_ID_AT:_MISSION_CURRENT_ID_AT + 4]
    return int.from_bytes(raw.ljust(4, b"\x00"), "little") if raw else 0


def sent_item_to_console(seq: int, f: dict[str, Any]) -> dict[str, Any]:
    """The console item a readback of exactly these wire fields would produce."""
    return mission_item_to_console(SimpleNamespace(
        seq=seq, command=f["command"], frame=f["frame"], x=f["x"], y=f["y"], z=_wire_f32(f["z"]),
        **{f"param{i}": _wire_f32(f[f"param{i}"]) for i in range(1, 5)}))


def plan_difference(sent: list[dict[str, Any]], got: list[dict[str, Any]]) -> str | None:
    """Why the plan read back is not the plan that was sent, or None when it
    is: compared as console items at the wire's precision."""
    if len(sent) != len(got):
        return f"sent {len(sent)} items, the vehicle holds {len(got)}"

    def differs(a: Any, b: Any, tol: float, rel: float = 1e-6) -> bool:
        if isinstance(a, (int, float)) and isinstance(b, (int, float)):
            if not (math.isfinite(a) and math.isfinite(b)):
                return not (math.isnan(a) and math.isnan(b))
            return abs(a - b) > tol + rel * abs(a)
        return a != b

    for i, (s, g) in enumerate(zip(sent, got)):
        if s.get("kind") != g.get("kind"):
            return f"item {i}: sent {s.get('kind')}, the vehicle holds {g.get('kind')}"
        sp, gp = s.get("params") or {}, g.get("params") or {}
        checks = [(s, g, k, tol, rel) for k, tol, rel in (("lat", 2e-7, 0.0), ("lon", 2e-7, 0.0), ("alt", 1e-3, 1e-6))]
        checks += [(sp, gp, k, 1e-4, 1e-6) for k in sorted(set(sp) | set(gp))]
        for a, b, key, tol, rel in checks:
            if differs(a.get(key), b.get(key), tol, rel):
                return f"item {i} ({s['kind']}): {key} sent {a.get(key)}, read back {b.get(key)}"
    return None


def mission_item_to_console(msg: Any) -> dict[str, Any]:
    """Reverse-map a downloaded MISSION_ITEM_INT to the console item shape."""
    kind = _CMD_TO_KIND.get(msg.command, f"cmd_{msg.command}")
    if kind == "change_speed":   # no position: lat/lon/alt are left out, not sent as 0/0/0
        params = {"speedType": int(msg.param1), "speed": _f32(msg.param2)}
        if msg.param3 != -1:
            params["throttle"] = _f32(msg.param3)
        return {"seq": msg.seq, "kind": kind, "params": params}
    item: dict[str, Any] = {"seq": msg.seq, "kind": kind,
                            "lat": msg.x / 1e7, "lon": msg.y / 1e7, "alt": _f32(msg.z)}
    params: dict[str, Any] = {}
    if kind == "loiter_to_alt":
        if msg.param2:
            params["radius"] = _f32(msg.param2)
        if msg.param1:
            params["headingRequired"] = 1
        if msg.param4 and math.isfinite(msg.param4):
            params["exitXtrack"] = 1
    for name, at in _ITEM_PARAMS.get(kind, ()):
        v = getattr(msg, f"param{at}")
        if v:
            params[name] = int(v) if name == "vertexCount" else _f32(v)
    if params:
        item["params"] = params
    return item


# --- PX4 flight modes (custom_mode main/sub) ------------------------------------
_MAIN = ["", "MANUAL", "ALTCTL", "POSCTL", "AUTO", "ACRO", "OFFBOARD", "STABILIZED", "RATTITUDE"]
_AUTO_SUB = ["", "READY", "TAKEOFF", "LOITER", "MISSION", "RTL", "LAND", "RTGS", "FOLLOW", "PRECLAND"]


def decode_mode(custom_mode: int) -> str:
    main = (custom_mode >> 16) & 0xFF
    sub = (custom_mode >> 24) & 0xFF
    if main == 4:
        return f"AUTO.{_AUTO_SUB[sub] if sub < len(_AUTO_SUB) else sub}"
    return _MAIN[main] if main < len(_MAIN) else f"MODE{main}"


def pwm_pct(us: float) -> float:
    """Servo pulse width (us) -> deflection percent about 1500, +/-500 full scale, clamped."""
    return max(-100.0, min(100.0, ((us - 1500.0) / 500.0) * 100.0))


# The vehicle's own output map, read from its params rather than assumed: which
# channel carries which servo (function 201 + k), and which surface each servo
# is (CA_SV_CS<k>_TYPE). HIL_ACT_* is HITL's simulated bank, PWM_MAIN_* the real one.
OUTPUT_MAP_CHANNELS = 16
OUTPUT_MAP_SERVOS = 8
SERVO_FUNC_FIRST = 201
SURFACE_TYPES = {1: "left_aileron", 2: "right_aileron", 3: "elevator", 4: "rudder"}
HITL_PARAM = "SYS_HITL"          # PX4's own statement of which bank flies the aircraft
OUTPUT_MAP_PARAMS = tuple(
    [f"{bank}{n}" for bank in ("HIL_ACT_FUNC", "PWM_MAIN_FUNC") for n in range(1, OUTPUT_MAP_CHANNELS + 1)]
    + [f"CA_SV_CS{k}_TYPE" for k in range(OUTPUT_MAP_SERVOS)] + [HITL_PARAM])
OUTPUT_MAP_RETRY_MS = 2000
OUTPUT_MAP_TRIES = 10            # per vehicle boot: a param the vehicle lacks never answers

# The solar MPPTs: PX4 re-sends each one's DroneCAN status as a DEBUG_FLOAT_ARRAY
# named "MPPT", array_id = its node id, data[0] = the (append-only) layout version.
MPPT_ARRAY_NAME = "MPPT"
MPPT_LAYOUT_VERSION = 1
MPPT_SLOTS = 4
# frame key suffix -> index in data[]: `mppt<slot><suffix>`. Faults is a bitmask:
# 1 over-voltage, 2 under-voltage, 4 over-current, 8 over-temperature.
MPPT_FIELDS = {"Faults": 1, "TempC": 2, "InV": 3, "InA": 4, "InW": 5, "OutV": 6, "OutA": 7, "OutW": 8}
MPPT_KEYS = ("Node", *MPPT_FIELDS)
DRONECAN_NODE_MAX = 127


def parse_mppts(text: str) -> tuple[int, ...]:
    """`--mppts 124,125`: the DroneCAN node id of the MPPT in each slot, in
    slot order. Raises ValueError with the reason."""
    try:
        nodes = tuple(int(x) for x in text.replace(" ", "").split(",") if x)
    except ValueError:
        raise ValueError(f"--mppts {text!r}: a comma-separated list of DroneCAN node ids, "
                         "e.g. --mppts 124,125") from None
    if (len(nodes) > MPPT_SLOTS or len(set(nodes)) != len(nodes)
            or not all(1 <= n <= DRONECAN_NODE_MAX for n in nodes)):
        raise ValueError(f"--mppts {text!r}: up to {MPPT_SLOTS} different node ids, "
                         f"each 1..{DRONECAN_NODE_MAX}")
    return nodes


def mppt_frame(slot: int, node: int, values: dict[str, float]) -> dict[str, Any]:
    """One MPPT as flat frame keys, `mppt<slot><suffix>`. The slot is its place
    in the DECLARED list, so it never moves with who speaks first."""
    return {f"mppt{slot}Node": node, **{f"mppt{slot}{k}": v for k, v in values.items()}}


def surface_channels(omap: dict, prefix: str) -> dict:
    """{surface: [1-based output channel, ...]} for one output bank, from the
    vehicle's params. What the vehicle did not report maps nothing."""
    out: dict = {}
    for n in range(1, OUTPUT_MAP_CHANNELS + 1):
        func = omap.get(f"{prefix}{n}")
        if func is None:
            continue
        k = int(func) - SERVO_FUNC_FIRST
        if not 0 <= k < OUTPUT_MAP_SERVOS:
            continue
        kind = SURFACE_TYPES.get(int(omap.get(f"CA_SV_CS{k}_TYPE", -1)))
        if kind:
            out.setdefault(kind, []).append(n)
    return out


def surfaces_pct(channels: dict, value) -> dict:
    """aileron / elevator / rudder in percent from per-channel deflections
    (`value(channel)` -> percent or None). Aileron is (right - left) / 2; a
    surface the vehicle lacks is None, not 0."""
    def mean(kind):
        v = [x for x in (value(c) for c in channels.get(kind, ())) if x is not None]
        return sum(v) / len(v) if v else None
    left, right = mean("left_aileron"), mean("right_aileron")
    aileron = (0.5 * (right - left) if left is not None and right is not None
               else right if right is not None else (-left if left is not None else None))
    return {"aileron": aileron, "elevator": mean("elevator"), "rudder": mean("rudder")}


# ONE OWNER PER FRAME KEY (docs/ws-contract.md). The feed owns exactly what
# MAVLink has no carrier for; every other key is the vehicle's. Nothing is
# arbitrated at run time. windN/E/D are the sim's MODELLED wind: never display
# them as the wind (that is WIND_COV), they are kept to be compared with it.
FEED_KEYS = frozenset({
    "genW", "loadW", "propW", "motorCurrent", "motorRpm", "irradiance", "sunEpochMs",
    "trackDeg", "windN", "windE", "windD",
    "truthLat", "truthLon", "truthAlt", "daylight", "cloudCover",
})
# Who the vehicle is, is declared (--vehicle): with `feed` there is no autopilot
# and the flight state and battery are the feed's too. The target is MAVLink's in both.
VEHICLE_SOURCES = ("mavlink", "feed")
FEED_VEHICLE_KEYS = frozenset({
    "voltage", "current", "batteryRemaining",
    "lat", "lon", "alt", "roll", "pitch", "yaw", "airspeed", "groundspeed",
    "heading", "throttle", "elevator", "aileron", "rudder", "armed", "mode",
})
# Keys a feed may send that are not its own: ignored, and said once per key.
FEED_REFUSED_KEYS = FEED_VEHICLE_KEYS | {"targetLat", "targetLon", "targetAlt"}
# The MAVLink keys two messages could carry, and the ONE that does.
MAVLINK_OWNER = {
    "heading": "VFR_HUD", "climb": "VFR_HUD", "groundspeed": "GLOBAL_POSITION_INT",
    "aileron": HITL_PARAM, "elevator": HITL_PARAM, "rudder": HITL_PARAM,
}


def surface_owner(omap: dict) -> str | None:
    """The message that owns the surfaces on this vehicle (MAVLINK_OWNER)."""
    hitl = omap.get(HITL_PARAM)
    if hitl is None:
        return None
    return "HIL_ACTUATOR_CONTROLS" if int(hitl) else "ACTUATOR_OUTPUT_STATUS"


# BATTERY_STATUS.id 255 is PX4's battery instance 0 (a simulator's pack or a
# power module: gs cannot tell); a real pack's id is its CAN node id - 1.
PX4_INSTANCE0_BATTERY_ID = 255
BATTERY_QUIET_MS = 5000          # unreported this long with the link up: off the bus
BATTERY_KEYS = ("voltage", "current", "batteryRemaining")   # V, A, %: _packs' order
# The JSON feed is an unauthenticated UDP socket: every value is checked before
# it is believed. Outside these bounds is a bad sender, not a reading.
_JSON_RANGES: dict[str, tuple[float, float]] = {
    "trackDeg": (-720.0, 720.0), "sunEpochMs": (0.0, 4.1e12),      # an epoch in ms, 1970..2100
    "truthLat": (-90.0, 90.0), "truthLon": (-180.0, 180.0), "lat": (-90.0, 90.0),
    "lon": (-180.0, 180.0), "daylight": (0.0, 1.0), "cloudCover": (0.0, 1.0),
}
MODE_TEXT_MAX = 32


def expected_mode(mav_cmd: int, params: list[float]) -> str | None:
    """The mode a command asks for, as decode_mode names it, or None."""
    if mav_cmd == M.MAV_CMD_DO_SET_MODE and len(params) >= 3:
        try:
            return decode_mode((int(params[1]) << 16) | (int(params[2]) << 24))
        except (TypeError, ValueError):
            return None
    return "AUTO.RTL" if mav_cmd == M.MAV_CMD_NAV_RETURN_TO_LAUNCH else None


def mav_cmd_name(cmd: int) -> str:
    entry = M.enums.get("MAV_CMD", {}).get(cmd)
    return entry.name if entry is not None else f"MAV_CMD {cmd}"


# Messages PX4 addresses to one sender. On a shared link (HITL, a router) gs
# hears PX4's half of another station's conversation: never answered as its own.
_ADDRESSED = frozenset({"COMMAND_ACK", "FILE_TRANSFER_PROTOCOL"}) | _MISSION_PROTOCOL
EVENTS_META_FTP_PATH = "/etc/extras/all_events.json.xz"     # absolute: NuttX and SITL alike
META_RETRY_MIN_MS = 30_000
META_RETRY_MAX_MS = 600_000


def addressed_to_gs(msg: Any) -> bool:
    """Target 0 is a broadcast and stays ours."""
    return ((getattr(msg, "target_system", 0) or 0) in (0, GCS_SYSTEM)
            and (getattr(msg, "target_component", 0) or 0) in (0, GCS_COMPONENT))


def param_echo_matches(echoed: float, sent: float) -> bool:
    """Is a PARAM_VALUE echo the value we set? Compared as float32, within a few ulps."""
    try:
        a, b = _wire_f32(echoed), _wire_f32(sent)
    except (OverflowError, struct.error, TypeError, ValueError):
        return False
    return a == b or abs(a - b) <= 4 * 1.2e-7 * max(abs(a), abs(b))


def json_value_ok(key: str, v: Any) -> bool:
    """Is `v` a believable value for feed key `key`? A number, but for `armed`
    (a bool) and `mode` (a short string). A bool is never a number here, and a
    NaN passes: it is "no reading", which dumps() sends as null."""
    if key == "armed":
        return isinstance(v, bool)
    if key == "mode":
        return isinstance(v, str) and len(v) <= MODE_TEXT_MAX
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return False
    try:
        if not math.isfinite(v):
            return True
    except OverflowError:        # a JSON integer too big for a float
        return False
    lo, hi = _JSON_RANGES.get(key, (-1e12, 1e12))
    return lo <= float(v) <= hi


# In a drill the crew is told what it would know in the air: the sim's values no
# sensor on board measures (SIM_TRUTH_KEYS) are left out of a crew console's
# frames. What someone outside would SEE (SCENE_KEYS) goes to every console.
SIM_TRUTH_KEYS = frozenset({"windN", "windE", "windD", "irradiance"})
SCENE_KEYS = frozenset({"truthLat", "truthLon", "truthAlt", "sunEpochMs", "daylight", "cloudCover"})

_MONO_EPOCH = time.monotonic()
# _mono_ms counts from here, not 0: 0 is every watermark's "never", and it must read as long ago.
_MONO_ORIGIN_MS = 3_600_000


def _now_ms() -> int:
    """WALL-CLOCK ms, for timestamps a person reads. Never for a duration."""
    return int(time.time() * 1000)


def _mono_ms() -> int:
    """MONOTONIC ms since gs started (+ _MONO_ORIGIN_MS), for every duration:
    the hub's wall clock steps, and a step must not make a dead link look alive."""
    return int((time.monotonic() - _MONO_EPOCH) * 1000) + _MONO_ORIGIN_MS


def _request_of(raw: Any) -> tuple[Any, Any]:
    """A message's (id, type) for answering it, or (None, None) when unreadable."""
    try:
        msg = json.loads(raw)
    except Exception:
        return None, None
    return (msg.get("id"), msg.get("type")) if isinstance(msg, dict) else (None, None)


def _peer(ws: Any) -> str:
    """A console's address, for the event log."""
    addr = getattr(ws, "remote_address", None)
    return f"{addr[0]}:{addr[1]}" if isinstance(addr, tuple) and len(addr) >= 2 else "unknown"


def _json_safe(obj: Any) -> Any:
    """Non-finite floats as None, recursively: the browser's JSON.parse rejects NaN."""
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: _json_safe(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_json_safe(v) for v in obj]
    return obj


def _drain(q: "queue.Queue[Any]") -> Iterator[Any]:
    """Everything waiting in `q` now, without blocking. The unlocked peek makes
    an empty drain nearly free; an item put a moment later waits one turn."""
    while q.queue:
        try:
            yield q.get_nowait()
        except queue.Empty:
            return


def dumps(obj: Any) -> str:
    """json.dumps that never emits NaN/Infinity; only a payload that carries one
    pays for the sanitising walk."""
    try:
        return json.dumps(obj, allow_nan=False)
    except ValueError:
        return json.dumps(_json_safe(obj), allow_nan=False)


# Messages whose fields are frame values as sent: (frame key, field, divisor or None).
_COPIED = {
    "ATTITUDE": (("roll", "roll", None), ("pitch", "pitch", None), ("yaw", "yaw", None)),
    "VFR_HUD": (("airspeed", "airspeed", None), ("throttle", "throttle", None),
                ("heading", "heading", None), ("climb", "climb", None)),     # MAVLINK_OWNER: not its groundspeed
    "HOME_POSITION": (("homeLat", "latitude", 1e7), ("homeLon", "longitude", 1e7),
                      ("homeAlt", "altitude", 1000.0)),                       # where RTL goes
}
# A drill request -> the Practice call it is: (practice, message, now, armed).
_PRACTICE_VERBS = {
    "practice_start": lambda p, msg, now, armed: p.start(now, armed),
    "practice_stop": lambda p, msg, now, armed: p.stop(now),
    "fault_fire": lambda p, msg, now, armed: p.fire(str(msg.get("faultId")), now),
    "fault_inject": lambda p, msg, now, armed: p.inject(msg.get("fault"), now, armed),
    "fault_clear": lambda p, msg, now, armed: p.clear(str(msg.get("faultId")), now),
}


class Bridge:
    def __init__(
        self,
        mavlink_endpoint: str | None = None,
        json_port: int = 14555,
        json_host: str = "0.0.0.0",
        ws_host: str = "0.0.0.0",
        ws_port: int = 8790,
        baud: int = DEFAULT_SERIAL_BAUD,
        relay: Any = None,
        budget_bps: float | None = None,
        trim_streams: bool = True,
        log_dir: str | None = None,
        command_token: str = "",
        events_meta: str | None = None,
        log_max_bytes: int | None = None,
        log_full_rate: bool = False,
        practice: bool = False,
        sim_api: str = "http://127.0.0.1:8765",
        vehicle: str = "mavlink",
        mppts: tuple[int, ...] = (),
        scripts_dir: str | None = None,
        raw_allow: str | None = None,
    ) -> None:
        # What the vehicle is. The command line has no default; this one is for
        # code that builds a Bridge directly.
        if vehicle not in VEHICLE_SOURCES:
            raise ValueError(f"vehicle must be one of {', '.join(VEHICLE_SOURCES)}, not {vehicle!r}")
        self.vehicle_source = vehicle
        self.mppts = tuple(mppts)            # the declared MPPT node per slot
        # The one link, as declared: opened and reopened as given, never
        # searched for. None serves a replay, which has no link.
        if mavlink_endpoint == _endpoint.AUTO:
            raise ValueError(_endpoint.usage(mavlink_endpoint))
        self.mavlink_endpoint = mavlink_endpoint
        self.json_port = json_port
        self.json_host = json_host           # the feed takes no token: where it listens is its only gate
        self.json_rejected = 0               # feed values that were not believable
        self._feed_refused: set[str] = set()     # FEED_REFUSED_KEYS seen, each said once
        self._feed_owned = FEED_KEYS | FEED_VEHICLE_KEYS if vehicle == "feed" else FEED_KEYS
        self._feed_refusable = FEED_REFUSED_KEYS - self._feed_owned
        self.ws_host = ws_host
        self.ws_port = ws_port
        self.baud = baud
        self.command_token = command_token   # empty: unsecured, announced at every start
        self.trim_streams = trim_streams
        # PX4's events, decoded against the firmware's own metadata. Only an
        # operator's explicit file outranks the vehicle's own copy; one found
        # in a checkout is a guess, replaced once the vehicle's is read.
        meta = find_metadata(events_meta)
        self._events = EventDecoder(meta) if meta else None
        self._events_missed = 0
        explicit = bool(events_meta or os.environ.get("GS_EVENTS_META"))
        self._events_source = ("explicit" if explicit else "checkout") if meta else None
        self._meta_fetch: FtpRead | None = None
        self._meta_next_try_ms = 0
        self._meta_failures = 0
        if self._events is not None:
            print(f"[gs] PX4 event metadata: {meta}"
                  + ("" if explicit else " (replaced by the vehicle's own copy once it is read)"))
        else:
            print("[gs] no PX4 event metadata on disk: it will be read from the vehicle "
                  "over MAVLink FTP once one is locked")
        self.replaying = False               # on every frame: a replay must never read as live
        self.flight_log = (FlightLog(log_dir, max_total_bytes=log_max_bytes,
                                     rate_caps_hz={} if log_full_rate else None)
                           if log_dir else None)
        self.relay = relay                   # outbound-only uplink (relay.py); it cannot block gs

        self._lock = threading.Lock()        # guards `latest`, `_src_at`, `_vehicle`; never held across a send
        self.latest: dict[str, Any] = {"t": 0, "connected": False}
        # Link health is per source: only MAVLink says the vehicle is alive.
        self.last_mav_at = 0
        self.last_json_at = 0
        self._last_pos_boot_ms = -1
        # Each battery PX4 reports, by BATTERY_STATUS.id: (V, A charge-positive, %, when heard).
        self._packs: dict[int, tuple] = {}
        self._real_packs = False             # this vehicle has reported a real pack
        self._bus_blank_said = False
        # Found under the lock, said after it (_say_pack_events).
        self._notes: list[tuple[int | None, str]] = []
        self._pack_watch = _bms.PackWatch()
        self._pack_events: list[dict[str, Any]] = []
        self._said_once: set[Any] = set()
        self._prev_sysid: int | None = None  # the vehicle before a reopen
        self._events_error_told = False
        self._asked: dict[Any, str] = {}     # asyncio only: request id -> what was asked
        # The console page (console.py): scripts and raw commands as declared,
        # and every write's journey, told to every console (cmd_log).
        self.scripts = _console.Scripts(scripts_dir) if scripts_dir else None
        self.raw_allow_path = raw_allow
        self.raw_allow = _console.load_raw_allow(raw_allow) if raw_allow else None
        self._names: dict[Any, str] = {}     # asyncio only: ws -> the name its claim gave
        self._cmd_meta: dict[str, dict[str, Any]] = {}     # asyncio only: id -> who asked, until final
        self._cmd_ring: deque[dict[str, Any]] = deque(maxlen=CMD_HISTORY_MAX)
        self._cmd_owner: dict[str, Any] = {}     # asyncio only: id -> the console that sent it, until final
        self._cmd_told: deque[str] = deque(maxlen=CMD_HISTORY_MAX)     # ids whose verdict cmd_log carried
        self._last_target_at = 0
        self._last_req_at: dict[int, int] = {}   # stream requests: when, and how often (backoff)
        self._req_tries: dict[int, int] = {}
        self._trim_at: dict[int, int] = {}       # ...and the same for asking PX4 to stop one
        self._trim_tries: dict[int, int] = {}
        self._param_types: dict[str, int] = {}   # name -> MAV_PARAM_TYPE, as the vehicle reports it
        self._outmap: dict[str, float] = {}      # the vehicle's output map (OUTPUT_MAP_PARAMS)
        self._outmap_asked_at = -OUTPUT_MAP_RETRY_MS
        self._outmap_tries = 0
        self._clients: set[Any] = set()
        self._track = RunTrack()             # the run so far, for a console that connects late
        # (sysid, compid), locked from the first autopilot heartbeat. No other
        # source ever touches `latest`.
        self._vehicle: tuple[int, int] | None = None

        # All pymavlink I/O is on the mav thread. The asyncio thread hands work
        # over through these queues; the state machines below are mav-thread-owned.
        self._cmd_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._param_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._misc_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._mission_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._pending: dict[str, dict[str, Any]] = {}      # commands awaiting COMMAND_ACK
        self._pending_clients: dict[str, Any] = {}         # asyncio only: id -> the ws to answer
        # asyncio only: the pack command awaiting its ack, and when to stop
        # believing it is. PX4 relays one at a time, and acks carry no node.
        self._pack_cmd: tuple[str, int] | None = None
        self._pack_timed_out: str | None = None   # the pack command whose ack never came
        self._commander: Any = None                        # asyncio only
        self._loop: asyncio.AbstractEventLoop | None = None
        self._last_link_state: str | None = None
        self._param_count = 0
        self._param_received: set[int] = set()
        self._param_refresh_active = False
        self._param_last_rx_ms = 0
        self._param_last_progress = 0
        self._param_set_pending: dict[str, dict[str, Any]] = {}
        self._param_gap_sweeps = 0
        self._param_relisted = False         # one whole re-list per refresh
        self._param_batch: list[dict[str, Any]] = []
        self._param_batch_at = 0
        self._param_paced = False            # narrow links: see PARAM_PACED_BELOW_BPS
        self._param_req_at: dict[int, int] = {}
        self._param_paced_at = 0
        self._param_next_idx = 0
        self._reboot_pending: int | None = None    # seen under the lock, acted on after it
        self._param_refresh_opened_at = 0
        self._plan_pull_opened_at = 0
        self.clients_dropped = 0
        self.json_errors = 0
        self.broadcast_errors = 0
        # mav_cmd -> {"n": stale ACKs still owed, "until": mono ms}
        self._ack_echoes: dict[int, dict[str, int]] = {}
        # cid -> {"expect": mode, "until": mono ms, "reason": str | None}
        self._mode_verify: dict[str, dict[str, Any]] = {}
        self._text_runs: dict[int, dict[str, Any]] = {}    # chunked STATUSTEXTs, by id
        self._boot_suspect: int | None = None    # a backward uptime jump held for one frame
        self._pos_peers: dict[str, int] = {}     # where position frames come from, for the storm report
        self._mav_peer: str | None = None
        self._reboot_times: list[int] = []
        self._storm_reported = False
        self._src_at: dict[str, int] = {}        # per-message-group freshness (_AGE_GROUPS)
        self._tasks: set[asyncio.Task[Any]] = set()
        self.link_reopens = 0
        self._hb_at = 0
        # A pin is the operator saying what is really downstream of a UDP
        # socket (a router in front of a radio); it survives a reopen.
        self._budget_pin = budget_bps
        self.link_budget_bps = budget_bps or link_budget_bps(mavlink_endpoint or "", baud)
        self.handler_errors = 0
        self._write_failures = 0             # consecutive
        self.write_failures = 0              # total
        self.watchdog = Watchdog()
        self._host_watch = _host.HostWatch()
        self._host_at = 0
        self.host: dict[str, Any] | None = None

        self._mission: dict[str, Any] | None = None    # the one active plan transfer
        self._was_armed: bool | None = None      # at the last HEARTBEAT; None after a reboot
        # The fence and mission last read from the vehicle, for late consoles.
        self._last_fence: dict[str, Any] | None = None
        self._last_mission: dict[str, Any] | None = None
        self._plan_want: dict[str, Any] | None = None  # a read gs owes: {"at": mono ms, "tries": n}
        self._plan_gave_up = False
        self._foreign_mission_at = 0             # another station's transfer, last heard
        self._held_mission_id: int | None = None     # mission_id of `_last_mission`
        self._seen_mission_id = 0                # the newest PX4 has sent
        # The ops plan is held by every daemon; injecting its faults needs --practice.
        self.practice = Practice(practice, sim_api, execute=self._practice_execute,
                                 changed=self._practice_changed)
        self._mission_seq: int | None = None
        self._blackout_until = 0             # a link_loss drill: deaf and mute until this mono ms
        self._practice_cmds: dict[str, tuple[str, str]] = {}   # command id -> (fault id, phase)

    # --- the link ---------------------------------------------------------------
    def _on_reopen(self) -> None:
        """A reopened link is a new link: nothing stays locked, in flight or
        queued to be written, and what described the old vehicle is forgotten."""
        if self._vehicle is not None:
            print(f"[gs] link reopened: releasing vehicle lock on sysid {self._vehicle[0]}")
        aborted = (self._abandon_in_flight("link reopened")
                   + self._refuse_queued_writes("not sent: the link was down"))
        if aborted:
            print(f"[gs] link reopen abandoned: {', '.join(aborted)}")
        self._last_pos_boot_ms = -1
        self._boot_suspect = None
        self._reboot_times.clear()
        self._storm_reported = False
        self._forget_run()
        self._pos_peers.clear()
        for table in (self._last_req_at, self._req_tries, self._param_types, self._trim_at, self._trim_tries):
            table.clear()
        self._forget_output_map()
        with self._lock:
            self._vehicle = None
            # The packs and their ages are kept: a reopen is usually the same
            # aircraft back. They go only when a different sysid locks.
            for group in [g for g in self._src_at if not g.startswith("pack")]:
                del self._src_at[group]
            for slot in range(1, MPPT_SLOTS + 1):
                for k in MPPT_KEYS:
                    self.latest.pop(f"mppt{slot}{k}", None)
        for cid in list(self._mode_verify):
            self._report(cid, ok=False, result=-1, text="link reopened before the mode was confirmed")
        self._mode_verify.clear()
        # The next vehicle may run other firmware: read its metadata again.
        self._meta_fetch = None
        self._meta_next_try_ms = 0
        self._meta_failures = 0
        if self._events_source == "vehicle":
            self._events_source = "previous vehicle"

    def _forget_packs(self) -> None:
        """Another vehicle is on the link: its packs are not the last one's."""
        with self._lock:
            self._packs.clear()
            self._real_packs = self._bus_blank_said = False
            self.latest.pop("batterySource", None)
            for node, p in self._pack_watch.packs.items():
                for k in _bms.frame_keys(node, p):
                    self.latest.pop(k, None)
                self._src_at.pop(f"pack{_bms.unit_of(node)}", None)
            self._pack_watch.clear()
            self._pack_events.clear()

    def _once(self, key: Any, severity: int, text: str) -> None:
        """Say something once per session: a thing wrong on every message must
        not be repeated at the message rate."""
        if key not in self._said_once:
            self._said_once.add(key)
            self._say(severity, text + " Said once.")

    def _open_with_retry(self) -> Any:
        """Open the DECLARED endpoint, first open and reopen alike, retrying
        with backoff. A serial port another process holds is not opened
        (endpoint.py), and consoles are told why the link is down."""
        delay = LINK_REOPEN_MIN_S
        endpoint = self.mavlink_endpoint
        refused = None
        while True:
            self.watchdog.beat("mav")
            try:
                why, unchecked = _endpoint.check(endpoint)
                if why is not None:
                    if why != refused:
                        refused = why
                        self._say(3, why)
                    raise OSError("refused")
                conn = open_connection(endpoint, self.baud)
            except Exception as exc:
                self.watchdog.beat("mav")   # the holder check can take seconds
                print(f"[gs] mavlink open failed ({exc}); retrying in {delay:.0f}s")
                time.sleep(delay)
                delay = min(delay * 2, LINK_REOPEN_MAX_S)
                continue
            self._write_failures = 0
            self._record_sends(conn)
            self._on_reopen()
            print(f"[gs] listening for MAVLink on {endpoint} ({self.link_budget_bps:.0f} B/s budget)")
            caveat = _endpoint.caveat(endpoint, unchecked)
            self._record("link", text=f"opened {endpoint}" + (f". {caveat}" if caveat else ""),
                         endpoint=endpoint, reopens=self.link_reopens,
                         holderCheck="partial" if unchecked else "complete", uncheckedPids=unchecked)
            if caveat:
                self._once(("unchecked", caveat), 4, caveat)
            return conn

    def _record_sends(self, conn: Any) -> None:
        """Log what gs transmits and count the writes that failed, by wrapping
        `conn.write`: every pymavlink send helper ends there, and its serial
        write returns -1 instead of raising."""
        inner = getattr(conn, "write", None)
        if inner is None or getattr(conn, "_gs_logged", False):
            return

        def logged_write(buf):
            if self._blacked_out():
                return len(buf)     # a link_loss drill: the radio is "dead"
            if self.flight_log is not None:
                try:
                    self.flight_log.write(buf)
                except Exception:
                    pass            # logging never breaks a transmit
            n = inner(buf)
            if n == -1:
                self._write_failures += 1
                self.write_failures += 1
            else:
                self._write_failures = 0
            return n

        conn.write = logged_write
        conn._gs_logged = True

    def _mav_loop(self) -> None:
        """Open the link and serve it; reopen whenever serving ends. Nothing
        ends this thread: a dead mav thread is a dead radio nobody was told of."""
        while True:
            conn, pause = None, LINK_REOPEN_MIN_S
            try:
                conn = self._open_with_retry()
                pause = self._serve_link(conn)
            except Exception:
                self.handler_errors += 1
                print(f"[gs] the MAVLink thread failed outside a handler; reopening the link:\n"
                      f"{traceback.format_exc()}")
            try:
                if conn is not None:
                    conn.close()
            except Exception:
                pass
            self.link_reopens += 1
            time.sleep(pause)

    def _serve_link(self, conn: Any) -> float:
        """Turn the mav loop on one open link until it must be reopened; returns
        how long to wait before that."""
        errors = 0
        while True:
            self.watchdog.beat("mav")
            if self._write_failures >= LINK_WRITE_FAILURES_BEFORE_REOPEN:
                # The peer stopped taking bytes: reopening is the only cure gs has.
                print(f"[gs] {self._write_failures} writes in a row timed out; reopening the link")
                return 0.0
            try:
                msg = conn.recv_match(blocking=True, timeout=0.5)
                if msg is not None and self._blacked_out():
                    msg = None      # a link_loss drill: nothing arrives
                if self.flight_log is not None and msg is not None:
                    # The raw frame, not a re-encode: a log is evidence.
                    self.flight_log.write(msg.get_msgbuf(), msg.get_msgId())
                addr = getattr(conn, "last_address", None)      # serial has no peer
                self._mav_peer = (f"{addr[0]}:{addr[1]}"
                                  if isinstance(addr, tuple) and len(addr) >= 2 else None)
                errors = 0
            except Exception as exc:  # malformed packet / transient socket error
                errors += 1
                print(f"[gs] mavlink recv error: {exc}")
                msg = None
                if errors >= LINK_RECV_ERRORS_BEFORE_REOPEN:
                    return LINK_REOPEN_MIN_S    # unplugged radio, dead TCP peer
                time.sleep(0.05)  # bound the error rate; never busy-loop
            # A bug in a handler costs that message, never the link.
            try:
                self._turn(conn, msg)
            except Exception:
                self.handler_errors += 1
                print(f"[gs] handler error (link kept alive):\n{traceback.format_exc()}")

    def _turn(self, conn: Any, msg: Any) -> None:
        """One turn of the mav loop: every pymavlink send happens here, on the
        one thread that owns the connection. recv's 0.5 s timeout bounds the
        retry and timeout resolution when there is no traffic."""
        now = _mono_ms()
        if now - self._hb_at >= GCS_HEARTBEAT_MS:
            self._service_heartbeat(conn)   # first: PX4 must keep hearing from us
        if msg is not None:
            self._on_mav(conn, msg, now)
        self._service_commands(conn)
        self._service_params(conn)
        self._service_misc(conn)
        self._service_missions(conn)
        self._service_event_metadata(conn)
        self._service_packs()
        self._expire_text_runs()

    @property
    def tsys(self) -> int:
        return self._vehicle[0] if self._vehicle else TARGET_SYSTEM

    @property
    def tcomp(self) -> int:
        return self._vehicle[1] if self._vehicle else TARGET_COMPONENT

    def _send_command_long(self, conn: Any, mav_cmd: int, params: list[float], confirmation: int) -> None:
        conn.mav.command_long_send(self.tsys, self.tcomp, mav_cmd, confirmation, *params)

    def _service_heartbeat(self, conn: Any) -> None:
        """Announce ourselves to PX4 as a ground station, 1 Hz: without it
        PX4's commander sees no data link at all (GCS_HEARTBEAT_MS)."""
        now = _mono_ms()
        if now - self._hb_at < GCS_HEARTBEAT_MS:
            return
        self._hb_at = now
        try:
            conn.mav.heartbeat_send(M.MAV_TYPE_GCS, M.MAV_AUTOPILOT_INVALID, 0, 0, M.MAV_STATE_ACTIVE)
        except Exception as exc:
            print(f"[gs] gcs heartbeat failed: {exc}")

    def _service_commands(self, conn: Any) -> None:
        """Accept queued commands, (re)send due ones, and time out those that
        never got a COMMAND_ACK. Never fire-and-forget."""
        if not (self._cmd_queue.queue or self._pending or self._mode_verify):
            return
        now = _mono_ms()
        for item in _drain(self._cmd_queue):
            self._pending[item["id"]] = {**item, "tries": 0, "last_send_ms": 0,
                                         "expect_mode": expected_mode(item["mav_cmd"], item["params"])}
        # Mode commands PX4 accepted but has not carried out.
        for cid, v in list(self._mode_verify.items()):
            if now > v["until"]:
                del self._mode_verify[cid]
                with self._lock:
                    current = self.latest.get("mode") or "an unknown mode"
                self._report(cid, ok=False, result=M.MAV_RESULT_ACCEPTED,
                             text=f"PX4 accepted it but stayed in {current}"
                                  + (f": {v['reason']}" if v["reason"] else ""))
        for cid, e in list(self._pending.items()):
            waiting = e.get("in_progress_ms")       # IN_PROGRESS: no resends, a bounded wait
            # A pack command is sent once: PX4 answers a resend "busy" while the pack is still deciding.
            pack = e["mav_cmd"] == _bms.MAV_CMD_PACK
            if waiting and now - waiting <= CMD_IN_PROGRESS_MS:
                continue
            if not waiting and now - e["last_send_ms"] < (_bms.ACK_WAIT_MS if pack else CMD_RETRY_MS):
                continue
            if waiting or e["tries"] >= (1 if pack else CMD_MAX_TRIES):
                del self._pending[cid]
                if pack:
                    # It went out and was never answered: its late ack may still
                    # come, and an ack names no pack (_emit_ack holds the next).
                    self._pack_timed_out = cid
                self._report(cid, ok=False, result=-1, text="timeout (in progress)" if waiting
                             else _bms.no_answer(e["params"]) if pack else "timeout")
                # One owed ACK, not one per send: a timeout usually means the
                # ACKs were lost, and owing them all would eat the retry's replies.
                self._ack_echoes[e["mav_cmd"]] = {"n": 1, "until": now + LATE_ACK_WINDOW_MS, "late": 1}
                continue
            try:
                self._send_command_long(conn, e["mav_cmd"], e["params"], e["tries"])
            except Exception as exc:
                del self._pending[cid]
                self._report(cid, ok=False, result=-1, text=f"send error: {exc}")
                continue
            e["tries"] += 1
            e["last_send_ms"] = now
            if e["tries"] > 1 and e.get("told"):
                self._post(self._cmd_log, cid, "resent", {"try": e["tries"]})

    # --- mav thread -> asyncio loop ---------------------------------------------
    def _post(self, fn: Any, *args: Any) -> None:
        loop = self._loop
        if loop is not None:
            loop.call_soon_threadsafe(fn, *args)

    def _report(self, cid: str, ok: bool, result: int, text: str, final: bool = True) -> None:
        """A command's result, for WS delivery. `final=False` is an interim
        notice: the client keeps waiting for the real one."""
        self._post(self._emit_ack, {"id": cid, "ok": ok, "result": result, "text": text, "final": final})

    def _report_param_ack(self, job: dict[str, Any], ok: bool, text: str) -> None:
        if ok and job.get("retyped"):
            text = f"{text} (sent as the vehicle's own type)"   # the client's idea of the type was wrong
        self._post(self._emit_param_ack, {"id": job["id"], "name": job["name"], "value": job["value"],
                                          "ok": ok, "text": text})

    def _report_mission_ack(self, mid: Any, ok: bool, result: int, text: str,
                            ack_type: str = "mission_ack") -> None:
        self._post(self._emit_mission_ack,
                   {"id": mid, "ok": ok, "result": result, "text": text, "ack_type": ack_type})

    def _record(self, kind: str, **fields: Any) -> None:
        """One line in the session's event log (flightlog.py write_event). If it
        can no longer be saved, or lines that matter were lost, every console
        is told once."""
        log = self.flight_log
        if log is None:
            return
        log.write_event(kind, **fields)
        if log.events_error and not self._events_error_told:
            self._events_error_told = True      # first: _say comes back through here
            self._say(2, f"the event log can no longer be written ({log.events_error}). "
                         "Messages from now on are shown here but NOT saved: note by hand "
                         "anything you will need after the flight.")
        if log.events_lost:
            self._once("events lost", 2, "the event log's disk is not keeping up and events that matter "
                                         "were NOT saved (the log itself says how many). Note by hand "
                                         "anything you will need after the flight.")

    def _say(self, severity: int, text: str) -> None:
        """Something gs itself tells the operator: the daemon's log, every
        console, and (through _broadcast) the event log."""
        print(f"[gs] {text}")
        self._broadcast({"type": "statustext", "severity": severity, "text": f"gs: {text}", "t": _now_ms()})

    def _broadcast(self, obj: dict[str, Any]) -> None:
        """Fan a message to every client (the asyncio loop owns the sockets)."""
        kind = obj.get("type")
        if kind == "fence":
            self._last_fence = obj
        elif kind == "statustext":      # every status text is saved, whoever is connected
            self._record("pack" if obj.get("source") == "pack" else "statustext",
                         **{k: v for k, v in obj.items() if k not in ("type", "t")})
        # The public viewer (relay) sees what a console asked and was answered,
        # never who asked or from which script, nor the operator's script list.
        payload = dumps(obj)
        relayed = (None if kind in NOT_RELAYED or (kind == "cmd_log" and obj.get("phase") == "refused")
                   else dumps({k: v for k, v in obj.items() if k not in ("by", "via")}) if kind == "cmd_log"
                   else payload)
        self._post(self._do_broadcast, payload, kind or "event", relayed)

    def _drop_slow_clients(self) -> int:
        """Close any console whose unsent backlog is running away:
        `websockets.broadcast` has no backpressure, so the backlog is this
        process's memory. Well past what the ping cycle allows, because
        dropping a console costs its operator command authority."""
        dropped = 0
        for ws in list(self._clients):
            transport = getattr(ws, "transport", None)
            if transport is None:
                continue
            try:
                buffered = transport.get_write_buffer_size()
            except Exception:
                continue
            if buffered > CLIENT_BACKLOG_MAX_BYTES:
                self._clients.discard(ws)
                self.clients_dropped += 1
                dropped += 1
                if self._commander is ws:
                    self._commander = None
                    print(f"[gs] the COMMANDER's console was dropped for a {buffered} B backlog; "
                          "authority released")
                    self._record("commander", text="command released: the commander's console "
                                                   f"was dropped for a {buffered} B backlog", peer=None)
                try:    # fire-and-forget: closing must not delay the telemetry tick
                    asyncio.get_running_loop().create_task(ws.close(code=1013, reason="too slow"))
                except RuntimeError:
                    pass
        if dropped:
            print(f"[gs] dropped {dropped} console(s) over {CLIENT_BACKLOG_MAX_BYTES} B of unsent telemetry")
        return dropped

    def _do_broadcast(self, payload: str, kind: str = "event", relay_payload: str | None = "") -> None:
        self._drop_slow_clients()
        if self._clients:
            websockets.broadcast(self._clients, payload)
        if relay_payload == "":
            relay_payload = payload
        if self.relay is not None and relay_payload is not None:
            self.relay.offer(relay_payload, kind)

    def clamp_stream_hz(self, msg_id: int, hz: float) -> float:
        """Cap a requested stream rate to the link's budget, and say so: a rate
        quietly changed looks like one the autopilot refused. Both stream
        paths (the command and the legacy `stream` message) come through here."""
        if hz <= 0 or not math.isfinite(hz):
            return hz
        cap = budgeted_hz(self.link_budget_bps, msg_id, shares=1)
        if hz <= cap:
            return hz
        self._broadcast({"type": "statustext", "severity": 4,
                         "text": f"msg {msg_id}: {hz:g} Hz exceeds the link budget, capped at {cap:.1f} Hz",
                         "t": _now_ms()})
        return cap

    def _service_event_metadata(self, conn: Any) -> None:
        """Read the vehicle's own event metadata over MAVLink FTP (ftp.py),
        unless the operator named a file. One request in flight at a time."""
        if (self._vehicle is None or self.replaying
                or self._events_source in ("explicit", "vehicle")):
            return
        now = _mono_ms()
        if self._meta_fetch is None:
            if now < self._meta_next_try_ms:
                return
            self._meta_fetch = FtpRead(EVENTS_META_FTP_PATH)
        job = self._meta_fetch
        if not job.finished:
            req = job.request(now)
            if req is not None:
                conn.mav.file_transfer_protocol_send(0, self.tsys, self.tcomp, list(req))
            if not job.finished:
                return
        self._meta_fetch = None
        if job.state == "done":
            try:
                decoder = EventDecoder(f"vehicle:{EVENTS_META_FTP_PATH}", raw=bytes(job.data))
            except Exception as exc:
                job.error = f"unreadable ({exc!r})"
            else:
                self._events, self._events_source = decoder, "vehicle"
                self._meta_failures = 0
                print(f"[gs] PX4 event metadata read from the vehicle ({len(job.data)} B over MAVLink FTP)")
                return
        self._meta_failures += 1
        backoff = min(META_RETRY_MAX_MS, META_RETRY_MIN_MS * 2 ** (self._meta_failures - 1))
        self._meta_next_try_ms = now + backoff
        if self._meta_failures == 1 or backoff == META_RETRY_MAX_MS:
            print(f"[gs] could not read event metadata from the vehicle: {job.error}; "
                  f"retrying in {backoff / 1000:.0f} s")

    def _service_misc(self, conn: Any) -> None:
        """The legacy unacked `{type:"stream"}` message. Clamped in Hz, then
        mapped by build_command, so the two stream paths cannot disagree."""
        for item in _drain(self._misc_queue):
            if item.get("kind") != "stream":
                continue
            try:
                msg_id = int(item["msgId"])
                hz = self.clamp_stream_hz(msg_id, float(item.get("hz") or 0))
                mav_cmd, params = build_command("set_message_interval", {"msgId": msg_id, "hz": hz})
            except (TypeError, ValueError, KeyError) as exc:
                print(f"[gs] ignoring malformed stream request: {item} ({exc})")
                continue
            try:
                self._send_command_long(conn, mav_cmd, params, 0)
            except Exception as exc:
                print(f"[gs] stream request failed: {exc}")

    # --- the vehicle's output map ---------------------------------------------------
    def _forget_output_map(self) -> None:
        with self._lock:
            self._outmap.clear()
        self._outmap_tries = 0
        self._outmap_asked_at = -OUTPUT_MAP_RETRY_MS

    def _request_output_map(self, conn: Any, now: int) -> None:
        """Read the output-map params the vehicle has not answered yet, by
        name, at most OUTPUT_MAP_TRIES rounds per boot."""
        if (self._vehicle is None or self._outmap_tries >= OUTPUT_MAP_TRIES
                or now - self._outmap_asked_at < OUTPUT_MAP_RETRY_MS):
            return
        with self._lock:
            missing = [n for n in OUTPUT_MAP_PARAMS if n not in self._outmap]
        self._outmap_asked_at = now     # also when nothing is missing: look again in a while, not per message
        if not missing:
            return
        self._outmap_tries += 1
        for name in missing:
            try:
                conn.mav.param_request_read_send(self.tsys, self.tcomp, name.encode("ascii"), -1)
            except Exception as exc:
                print(f"[gs] output-map param read failed: {exc}")
                return

    # --- the param protocol -----------------------------------------------------------
    def _param_done(self, error: str | None = None) -> None:
        """End the refresh. Every value precedes the done marker."""
        self._param_refresh_active = False
        if self._param_batch:
            self._flush_param_batch()
        self._broadcast({"type": "param_progress", "received": len(self._param_received),
                         "count": self._param_count, "done": True, **({"error": error} if error else {})})

    def _param_list(self, conn: Any, now: int) -> None:
        try:
            conn.mav.param_request_list_send(self.tsys, self.tcomp)
        except Exception:
            pass
        self._param_last_rx_ms = now

    def _service_params(self, conn: Any) -> None:
        now = _mono_ms()
        for item in _drain(self._param_queue):
            if item["kind"] == "set":
                self._start_param_set(conn, item)
            elif item["kind"] == "refresh" and not self._param_refresh_active:
                self._start_param_refresh(conn)
            elif item["kind"] == "refresh":
                # Two tabs clicking Refresh must not double the radio load, and
                # the one that is not acted on is told so.
                self._broadcast({"type": "param_progress", "received": len(self._param_received),
                                 "count": self._param_count, "note": "a refresh is already in progress"})
        self._request_output_map(conn, now)
        if self._param_batch and (now - self._param_batch_at >= PARAM_BATCH_MS
                                  or len(self._param_batch) >= PARAM_BATCH_MAX):
            self._flush_param_batch()
        if self._param_refresh_active:
            got = len(self._param_received)
            if self._param_count and got >= self._param_count:
                self._param_done()
            elif self._param_paced:
                self._service_param_paced(conn, now, got)
            elif now - self._param_last_rx_ms > PARAM_GAP_QUIET_MS:
                # The list went quiet with values missing.
                self._param_gap_sweeps += 1
                if self._param_gap_sweeps > PARAM_GAP_MAX_SWEEPS:
                    self._param_done("timeout")     # the vehicle stopped answering
                elif self._param_count == 0:
                    self._param_list(conn, now)     # never saw one value: ask again
                elif not self._param_relisted and got < self._param_count // 2:
                    # Cut short (PX4 still booting): one whole list is cheaper
                    # than hundreds of reads. Once only.
                    self._param_relisted = True
                    self._param_list(conn, now)
                else:
                    missing = [i for i in range(self._param_count) if i not in self._param_received]
                    for idx in missing[:PARAM_GAP_READS]:
                        try:
                            conn.mav.param_request_read_send(self.tsys, self.tcomp, b"", idx)
                        except Exception:
                            pass
                    self._param_last_rx_ms = now    # back off before the next sweep
        # Retry or time out the sets awaiting their echoed PARAM_VALUE.
        for name, job in list(self._param_set_pending.items()):
            if now - job["last_send_ms"] < PARAM_SET_TIMEOUT_MS:
                continue
            if job["tries"] >= PARAM_SET_MAX_TRIES:
                del self._param_set_pending[name]
                self._report_param_ack(job, ok=False, text="timeout")
                continue
            self._send_param_set(conn, job)

    def _abandon_in_flight(self, reason: str) -> list[str]:
        """Fail every in-flight handshake with `reason`, and say what was
        lost: a reboot and a reopen both invalidate everything addressed to
        what was on the other end. Not with the lock held: reporting transmits."""
        aborted: list[str] = []
        if self._param_refresh_active:
            self._param_done(reason)
            aborted.append("param refresh")
        for name, job in list(self._param_set_pending.items()):
            del self._param_set_pending[name]
            self._report_param_ack(job, ok=False, text=reason)
            aborted.append(f"param set {name}")
        op = self._mission
        if op is not None:
            self._mission = None
            self._op_failed(op, reason, retry=False)
            aborted.append(f"{op['rtype']} {op['op']}")
        for cid in list(self._pending):
            del self._pending[cid]
            self._report(cid, ok=False, result=-1, text=reason)
            aborted.append("command")
        return aborted

    def _refuse_queued_writes(self, reason: str) -> list[str]:
        """Answer every WRITE still waiting in a queue with `reason`, unsent:
        an arm pressed at a dead link must not go out minutes later to
        whichever aircraft answers. Reads stay queued: late, they are harmless."""
        refused: list[str] = []
        for item in _drain(self._cmd_queue):
            self._report(item["id"], ok=False, result=-1, text=reason)
            refused.append("queued command")
        for _ in _drain(self._misc_queue):
            refused.append("queued stream request")      # unacknowledged by contract
        reads = []
        for item in _drain(self._param_queue):
            if item["kind"] != "set":
                reads.append(item)
                continue
            self._report_param_ack({"id": item.get("id"), "name": item.get("name"),
                                    "value": item.get("value")}, ok=False, text=reason)
            refused.append(f"queued param set {item.get('name')}")
        for item in reads:
            self._param_queue.put(item)
        reads = []
        for job in _drain(self._mission_queue):
            if job["kind"] == "pull":
                reads.append(job)
                continue
            self._report_mission_ack(job.get("id"), ok=False, result=-1, text=reason,
                                     ack_type=job.get("ack_type", "mission_current_ack"))
            refused.append(f"queued {job.get('rtype', 'mission')} {job['kind']}")
        for job in reads:
            self._mission_queue.put(job)
        return refused

    def _forget_run(self) -> None:
        """Drop what gs keeps about one vehicle's run: a reboot starts a new
        run, and a reopened link may be a different aircraft."""
        self._track.clear()
        self._was_armed = self._last_fence = self._last_mission = None
        self._plan_want = self._held_mission_id = self._mission_seq = None
        self._plan_gave_up = False
        self._foreign_mission_at = self._seen_mission_id = 0

    def _on_vehicle_reboot(self, now: int, boot_ms: int) -> None:
        """The vehicle restarted: abandon everything addressed to the instance
        that is gone, and tell the consoles, whose params are now stale. A RUN
        of reboots is two sources sharing a sysid: named, and nothing aborted."""
        now_mono = _mono_ms()
        self._forget_output_map()   # a reboot (HITL setup does two) may rewire outputs
        self._reboot_times = [t for t in self._reboot_times if now_mono - t < REBOOT_STORM_WINDOW_MS]
        self._reboot_times.append(now_mono)
        if len(self._reboot_times) > REBOOT_STORM_MAX:
            if not self._storm_reported:
                self._storm_reported = True
                sysid = self._vehicle[0] if self._vehicle else "?"
                peers = sorted(self._pos_peers.items(), key=lambda kv: -kv[1])
                where = (", ".join(f"{a} ({n} frames)" for a, n in peers)
                         if peers else "a link that does not report peer addresses")
                self._say(3, f"two sources appear to share sysid {sysid}: the uptime "
                             f"clock keeps restarting, which one vehicle cannot do. "
                             f"Position frames came from: {where}. Two addresses means "
                             f"a second autopilot or a router merging streams; one "
                             f"address means one sender whose clock really is "
                             f"restarting, or a serial link that cannot say.")
            return
        self._storm_reported = False
        print(f"[gs] vehicle rebooted (uptime restarted at {boot_ms} ms)")
        self._forget_run()
        aborted = self._abandon_in_flight("vehicle rebooted")
        # The new instance never saw our stream requests: ask again, promptly.
        self._last_req_at.clear()
        self._req_tries.clear()
        self._broadcast({"type": "vehicle_reboot", "bootMs": boot_ms, "t": _now_ms(), "aborted": aborted})

    def _paced_read(self, conn: Any, idx: int) -> None:
        try:
            conn.mav.param_request_read_send(self.tsys, self.tcomp, b"", idx)
        except Exception as exc:
            print(f"[gs] param_request_read({idx}) failed: {exc}")
            return
        self._param_req_at[idx] = _mono_ms()

    def _service_param_paced(self, conn: Any, now: int, got: int) -> None:
        """Walk the param indices at a rate the link can spare, so a refresh
        on a radio cannot starve the commands (PARAM_PACED_BELOW_BPS)."""
        if now - self._param_last_rx_ms > PARAM_PACED_STALL_MS:
            self._param_done("timeout")
            return
        if self._param_count == 0:      # bootstrapping: re-read index 0 until it answers
            if now - self._param_req_at.get(0, 0) >= PARAM_READ_RETRY_MS:
                self._paced_read(conn, 0)
            return
        # The first tick after the count arrives gets a full burst.
        interval_ms = 1000.0 / param_read_hz(self.link_budget_bps)
        allowed = (PARAM_READ_BURST if self._param_paced_at == 0
                   else int((now - self._param_paced_at) / interval_ms))
        if allowed <= 0:
            return
        # Resume where the walk left off: a scan from 0 per message was tens of
        # thousands of index checks a second to issue at most 8 reads.
        budget = min(allowed, PARAM_READ_BURST)
        sent = scanned = 0
        idx = self._param_next_idx
        while sent < budget and scanned < self._param_count:
            if idx >= self._param_count:
                idx = 0
            scanned += 1
            if (idx not in self._param_received
                    and now - self._param_req_at.get(idx, 0) >= PARAM_READ_RETRY_MS):
                self._paced_read(conn, idx)
                sent += 1
            idx += 1
        self._param_next_idx = idx
        if sent:
            self._param_paced_at = now

    def _start_param_refresh(self, conn: Any) -> None:
        self._param_received.clear()
        self._param_req_at.clear()
        self._param_count = self._param_last_progress = self._param_gap_sweeps = 0
        self._param_paced_at = self._param_next_idx = 0
        self._param_refresh_active = True
        self._param_relisted = False
        self._param_last_rx_ms = _mono_ms()
        self._param_paced = self.link_budget_bps < PARAM_PACED_BELOW_BPS
        if self._param_paced:
            print(f"[gs] param refresh: paced ({param_read_hz(self.link_budget_bps):.0f}/s, "
                  f"{PARAM_LINK_SHARE:.0%} of a {self.link_budget_bps:.0f} B/s link)")
            self._paced_read(conn, 0)   # PARAM_VALUE carries the count: no flood needed to learn it
            return
        try:
            conn.mav.param_request_list_send(self.tsys, self.tcomp)
        except Exception as exc:
            print(f"[gs] param_request_list failed: {exc}")
            self._param_refresh_active = False

    def _flush_param_batch(self) -> None:
        batch, self._param_batch = self._param_batch, []
        self._broadcast({"type": "params", "items": batch})

    def _start_param_set(self, conn: Any, item: dict[str, Any]) -> None:
        job = {"id": item.get("id"), "name": str(item.get("name") or ""),
               "value": item.get("value"), "tries": 0, "last_send_ms": 0}
        try:
            job["value"] = float(item["value"])
            # The type the VEHICLE reported beats the client's: PX4 silently
            # ignores a PARAM_SET whose type does not match.
            known = self._param_types.get(job["name"])
            offered = item.get("ptype")
            if known is not None:
                job["ptype"] = known
                job["retyped"] = (offered is not None and int(offered) != known)
            else:
                job["ptype"] = int(offered or M.MAV_PARAM_TYPE_REAL32)
            if not job["name"] or len(job["name"]) > 16:
                raise ValueError("param name must be 1-16 chars")
            job["name"].encode("ascii")
        except (TypeError, ValueError, KeyError, UnicodeEncodeError) as exc:
            self._report_param_ack(job, ok=False, text=f"bad request: {exc}")
            return
        prior = self._param_set_pending.get(job["name"])
        if prior is not None:
            # The first set is answered, and its value remembered so its echo
            # reads as stale rather than as the vehicle refusing the second.
            self._report_param_ack(prior, ok=False, text="superseded by a newer set")
            job["stale"] = prior.get("stale", []) + [prior["value"]]
        self._param_set_pending[job["name"]] = job
        self._send_param_set(conn, job)

    def _send_param_set(self, conn: Any, job: dict[str, Any]) -> None:
        try:
            conn.mav.param_set_send(self.tsys, self.tcomp, job["name"].encode("ascii"),
                                    param_encode(job["value"], job["ptype"]), job["ptype"])
        except Exception as exc:
            self._param_set_pending.pop(job["name"], None)
            self._report_param_ack(job, ok=False, text=f"send error: {exc}")
            return
        job["tries"] += 1
        job["last_send_ms"] = _mono_ms()

    # --- the mission protocol --------------------------------------------------------
    def _op_failed(self, op: dict[str, Any], text: str, **download: Any) -> None:
        """A plan transfer failed: an upload answers its client, a read goes by who asked."""
        if op["op"] == "upload":
            self._report_mission_ack(op.get("id"), ok=False, result=-1, text=text, ack_type=op["ack_type"])
        else:
            self._download_failed(op, text, **download)

    def _service_missions(self, conn: Any) -> None:
        if not (self._mission_queue.queue or self._mission is not None or self._plan_want is not None):
            return
        now = _mono_ms()
        for job in _drain(self._mission_queue):
            kind = job["kind"]
            if kind == "set_current":
                # PX4 answers with MISSION_CURRENT, not an ack: the console is
                # told whether the send happened.
                try:
                    conn.mav.mission_set_current_send(self.tsys, self.tcomp, int(job["seq"]))
                    ok, text = True, f"asked for waypoint {job['seq']}"
                except Exception as exc:
                    print(f"[gs] mission_set_current failed: {exc}")
                    ok, text = False, f"send error: {exc}"
                self._report_mission_ack(job.get("id"), ok=ok, result=0 if ok else -1, text=text,
                                         ack_type="mission_current_ack")
            elif self._mission is not None:
                # One transfer at a time: refuse the newcomer rather than interleave.
                ack_type = job.get("ack_type", "mission_ack")
                if kind == "push":
                    self._report_mission_ack(job.get("id"), ok=False, result=-1, text="busy", ack_type=ack_type)
                else:
                    self._broadcast({"type": ack_type, "ok": False, "result": -1, "text": "busy"})
            elif kind == "push":
                self._start_mission_upload(conn, job)
            elif kind == "pull":
                self._start_mission_download(conn, job)

        # The read gs owes on its own account: only with the slot free, and
        # never while another station's transfer is still being heard.
        want = self._plan_want
        if (want is not None and self._mission is None and self._vehicle is not None
                and now >= want["at"] and now - self._foreign_mission_at >= PLAN_AUTO_QUIET_MS):
            want["tries"] += 1
            self._start_mission_download(conn, {
                "mtype": MAV_MISSION_TYPE_MISSION, "rtype": "vehicle_mission",
                "ack_type": "mission_ack", "auto": True})

        op = self._mission
        if op is None or now - op["last"] <= MISSION_OP_TIMEOUT_MS:
            return
        # `tries` resets on progress, so it bounds a stall; `kickoffs` bounds a
        # restart loop, which every restart's first request used to hide.
        looped = op["tries"] < MISSION_MAX_TRIES and op.get("kickoffs", 0) > MISSION_MAX_TRIES
        if op["tries"] >= MISSION_MAX_TRIES or looped:
            self._mission = None
            self._op_failed(op, "timeout (restart loop)" if looped else "timeout")
            return
        op["tries"] += 1
        op["last"] = now
        try:
            if op["op"] == "upload" and op.get("last_seq") is None:
                # The kickoff was never answered: the one case MISSION_COUNT is right for.
                op["kickoffs"] = op.get("kickoffs", 0) + 1
                conn.mav.mission_count_send(self.tsys, self.tcomp, op["count"], op["mtype"])
            elif op["op"] == "upload":
                # One packet was lost mid-transfer: re-send that item, not the whole plan.
                self._mission_send_item(conn, op["last_seq"])
            elif op["count"] is None:
                conn.mav.mission_request_list_send(self.tsys, self.tcomp, op["mtype"])
            else:
                conn.mav.mission_request_int_send(self.tsys, self.tcomp, op["next"], op["mtype"])
        except Exception as exc:
            print(f"[gs] mission retry failed: {exc}")

    def _start_mission_upload(self, conn: Any, job: dict[str, Any]) -> None:
        ack_type = job["ack_type"]
        try:
            items = job.get("items") or []
            if not isinstance(items, list):
                raise ValueError("items must be a list")
            if job["mtype"] == MAV_MISSION_TYPE_FENCE:
                items = validate_fence_plan(items)      # checked, and its vertex counts derived
            fields = [mission_item_fields(i, it) for i, it in enumerate(items)]
        except (ValueError, TypeError, AttributeError) as exc:
            self._report_mission_ack(job.get("id"), ok=False, result=-1, text=str(exc), ack_type=ack_type)
            return
        self._mission = {"op": "upload", "id": job.get("id"), "items": fields,
                         "count": len(fields), "last": _mono_ms(), "tries": 0,
                         "last_seq": None, "kickoffs": 1,
                         "mtype": job["mtype"], "rtype": job["rtype"], "ack_type": ack_type}
        try:
            conn.mav.mission_count_send(self.tsys, self.tcomp, len(fields), job["mtype"])
        except Exception as exc:
            self._mission = None
            self._report_mission_ack(job.get("id"), ok=False, result=-1, text=f"send error: {exc}", ack_type=ack_type)

    def _start_mission_download(self, conn: Any, job: dict[str, Any]) -> None:
        # `auto`: gs's own read, which fails quietly and is retried.
        # `verify`: the readback of an upload, which decides its ack.
        op = {"op": "download", "id": job.get("id"), "count": None,
              "items": {}, "next": 0, "last": _mono_ms(), "tries": 0,
              "mtype": job["mtype"], "rtype": job["rtype"], "ack_type": job["ack_type"],
              "auto": bool(job.get("auto")), "verify": job.get("verify")}
        self._mission = op
        try:
            conn.mav.mission_request_list_send(self.tsys, self.tcomp, job["mtype"])
        except Exception as exc:
            self._mission = None
            self._download_failed(op, f"send error: {exc}")

    def _want_plan(self, delay_ms: int = 0) -> None:
        """Owe a read of the vehicle's mission (served by _service_missions)."""
        self._plan_gave_up = False
        if self._plan_want is None:
            self._plan_want = {"at": _mono_ms() + delay_ms, "tries": 0}

    def _download_failed(self, op: dict[str, Any], text: str, retry: bool = True,
                         result: int = -1) -> None:
        """A plan read did not complete. An operator's Download says so to the
        consoles; the readback of an upload fails that upload; gs's own read is
        retried a few times and otherwise says nothing, since nobody asked."""
        verify = op.get("verify")
        if verify is not None:
            self._report_mission_ack(
                verify["id"], ok=False, result=-1, ack_type=op["ack_type"],
                text=f"the vehicle accepted the plan, but reading it back failed ({text}); "
                     "Download to see what it holds")
        elif op.get("auto"):
            want = self._plan_want
            if not retry or want is None or want["tries"] >= PLAN_AUTO_TRIES:
                self._plan_want = None
                self._plan_gave_up = retry
                if retry:
                    print(f"[gs] could not read the vehicle's mission ({text}); "
                          "waiting for it to change or the vehicle to arm")
            else:
                want["at"] = _mono_ms() + PLAN_AUTO_RETRY_MS
        else:
            self._broadcast({"type": op["ack_type"], "ok": False, "result": result, "text": text})

    def _plan_read(self, op: dict[str, Any], items: list[dict[str, Any]]) -> None:
        """A plan download completed: say what the vehicle holds."""
        asked = {"type": op["rtype"], "count": len(items), "items": items}
        if op["mtype"] != MAV_MISSION_TYPE_MISSION:
            self._broadcast(asked)
            return
        held = {"type": "vehicle_mission", "count": len(items), "items": items}
        self._last_mission = held
        self._held_mission_id = None    # bound to the next MISSION_CURRENT's id: the one this read answers
        self._plan_want = None
        self._plan_gave_up = False
        verify = op.get("verify")
        if verify is None and not op.get("auto"):
            # An operator's Download: `mission`, which a console takes as its
            # draft, then `vehicle_mission` for everything keeping the newest of each.
            self._broadcast(asked)
        self._broadcast(held)
        if verify is not None:
            why = plan_difference(verify["sent"], items)
            self._report_mission_ack(
                verify["id"], ok=why is None, result=0 if why is None else -1, ack_type=op["ack_type"],
                text=("accepted, and read back the same" if why is None
                      else f"the vehicle holds a different plan than was sent: {why}"))

    def _mission_send_item(self, conn: Any, seq: int) -> None:
        f = self._mission["items"][seq]
        conn.mav.mission_item_int_send(
            self.tsys, self.tcomp, seq, f["frame"], f["command"],
            f["current"], f["autocontinue"], f["param1"], f["param2"], f["param3"],
            f["param4"], f["x"], f["y"], f["z"], self._mission["mtype"])

    def _backoff_due(self, at: dict[int, int], tries: dict[int, int], msg_id: int) -> bool:
        """Asking PX4 to start or stop a stream backs off from a second to a
        minute: it ACCEPTS a request for data it does not have and then sends
        nothing, and re-asking every second is a standing tax on a radio."""
        now, n = _mono_ms(), tries.get(msg_id, 0)
        if now - at.get(msg_id, 0) < min(STREAM_REQ_MIN_MS * (2 ** n), STREAM_REQ_MAX_MS):
            return False
        at[msg_id], tries[msg_id] = now, n + 1
        return True

    def _request_message(self, conn: Any, tsys: int, tcomp: int, msg_id: int,
                         hz_max: float = REQUEST_HZ_MAX) -> None:
        """Ask the vehicle to stream a message, at a rate from the link budget
        that the extra streams share equally."""
        if not self._backoff_due(self._last_req_at, self._req_tries, msg_id):
            return
        hz = min(hz_max, budgeted_hz(self.link_budget_bps, msg_id, shares=len(_REQUESTED_IDS)))
        conn.mav.command_long_send(tsys, tcomp, M.MAV_CMD_SET_MESSAGE_INTERVAL, 0,
                                   msg_id, int(1e6 / hz), 0, 0, 0, 0, 0)

    def _trim_stream(self, conn: Any, t: str) -> None:
        """Ask the vehicle to stop sending a message gs never reads. Triggered
        by RECEIVING one, so it stops when honoured and resumes after a reboot."""
        msg_id = _TRIMMABLE.get(t)
        if (msg_id is None or not self.trim_streams or self._vehicle is None
                or not self._backoff_due(self._trim_at, self._trim_tries, msg_id)):
            return
        try:
            conn.mav.command_long_send(self._vehicle[0], self._vehicle[1],
                                       M.MAV_CMD_SET_MESSAGE_INTERVAL, 0, msg_id, -1, 0, 0, 0, 0, 0)
        except Exception as exc:
            print(f"[gs] could not trim {t}: {exc}")

    # --- MAVLink ingest ---------------------------------------------------------------
    def _on_mav(self, conn: Any, msg: Any, now: int | None = None) -> None:
        t = msg.get_type()
        if t == "BAD_DATA":
            return  # corrupted bytes are not traffic
        if now is None:
            now = _mono_ms()
        src = (msg.get_srcSystem(), msg.get_srcComponent())
        if t == "HEARTBEAT":
            if msg.type == M.MAV_TYPE_GCS or msg.autopilot == M.MAV_AUTOPILOT_INVALID:
                return  # another ground station / a non-autopilot: not our vehicle
            if self._vehicle is None:
                if self._prev_sysid not in (None, src[0]):
                    self._forget_packs()
                self._prev_sysid = src[0]
                self._vehicle = src
                print(f"[gs] vehicle locked: sysid {src[0]} compid {src[1]}")
                self._record("link", text=f"vehicle locked: sysid {src[0]} compid {src[1]}",
                             endpoint=self.mavlink_endpoint, sysid=src[0], compid=src[1])
            elif src[0] != self._vehicle[0]:
                # A second aircraft on this link is not shown, and never silently.
                self._once(("autopilot", src[0]), 3,
                           f"an autopilot with system id {src[0]} is also on this link. gs is "
                           f"locked to system id {self._vehicle[0]} and shows only that one; "
                           f"nothing from {src[0]} is displayed or commanded. If {src[0]} is "
                           "the aircraft you mean to fly, restart gs on a link that carries it alone.")
        if self._vehicle is not None and src != self._vehicle:
            return  # a companion / second autopilot: never let it overwrite our state
        if self._req_tries:     # a stream that arrives has answered the question: its backoff starts over
            self._req_tries.pop(_REQUESTED_IDS.get(t, -1), None)
        # State first, under the lock; the protocol state machines and every
        # send after it: a serial write can block, and the 25 Hz tick takes this lock.
        with self._lock:
            self.last_mav_at = now
            self._on_mav_state(now, t, msg)
        if self._pack_events or self._notes:
            self._say_pack_events()
        self._on_mav_protocol(conn, now, t, msg)

    def _note_boot_ms(self, boot: int) -> bool:
        """Fold the vehicle's uptime clock forward (GLOBAL_POSITION_INT and
        SYSTEM_TIME carry it). False for a reordered straggler the caller
        should ignore. A backward step is a reorder (dropped), the 49.7-day
        wrap (kept, silent) or a reboot (kept, and flagged for _on_vehicle_reboot)."""
        last = self._last_pos_boot_ms
        rebooted = False
        if last >= 0 and boot <= last:
            if last - boot >= REBOOT_GAP_MS:
                if last >= BOOT_MS_WRAP - BOOT_WRAP_MARGIN_MS and boot <= BOOT_WRAP_MARGIN_MS:
                    print(f"[gs] vehicle uptime counter wrapped at 49.7 days "
                          f"({last} -> {boot} ms); not a reboot")
                else:
                    rebooted = True
                self._boot_suspect = None
            elif last < BOOT_REBOOT_MIN_UPTIME_MS:
                self._boot_suspect = None   # only just booted: accept and resync, declare nothing
            elif self._boot_suspect is not None and self._boot_suspect <= boot < self._boot_suspect + REBOOT_GAP_MS:
                rebooted = True             # the stream ascends from the low value
                self._boot_suspect = None
            else:
                # One frame cannot say: a jump that lost most of the uptime is
                # held as a candidate, confirmed only if the next continues from it.
                self._boot_suspect = boot if boot * BOOT_REBOOT_RATIO < last else None
                return False
        else:
            self._boot_suspect = None
        if rebooted:
            self._reboot_pending = boot     # acted on after the lock: reacting transmits
        self._last_pos_boot_ms = boot
        self.latest["bootMs"] = boot
        return True

    def _on_mav_state(self, now: int, t: str, msg: Any) -> None:
        """Fold a message into `latest`. Called with the lock held: bookkeeping
        only, no sends, no broadcasts, nothing that blocks."""
        group = _AGE_GROUPS.get(t)
        if group is not None:
            self._src_at[group] = now
        copied = _COPIED.get(t)
        if copied is not None:
            L = self.latest
            for key, field, per in copied:
                L[key] = getattr(msg, field) / per if per else getattr(msg, field)
            return
        fold = self._FOLDS.get(t)
        if fold is not None:
            fold(self, now, msg)

    def _fold_position(self, now: int, msg: Any) -> None:
        L = self.latest
        if self._mav_peer is not None and len(self._pos_peers) < POS_PEERS_MAX:
            self._pos_peers[self._mav_peer] = self._pos_peers.get(self._mav_peer, 0) + 1
        if not self._note_boot_ms(msg.time_boot_ms):
            return      # a reordered straggler; its position is stale too
        L["lat"] = msg.lat / 1e7
        L["lon"] = msg.lon / 1e7
        L["alt"] = msg.alt / 1000.0             # MSL
        L["relativeAlt"] = msg.relative_alt / 1000.0    # above HOME: the frame mission items are in
        # The EKF's own NED velocity (cm/s): track and groundspeed from it are
        # exact, where differencing positions is noise-limited.
        vn, ve, vd = msg.vx / 100.0, msg.vy / 100.0, msg.vz / 100.0
        L["vn"], L["ve"], L["vd"] = vn, ve, vd
        L["trackDeg"] = (math.degrees(math.atan2(ve, vn)) + 360.0) % 360.0
        L["groundspeed"] = math.hypot(vn, ve)

    def _fold_imu(self, now: int, msg: Any) -> None:
        # Body-frame specific force: level flight reads zacc = -g.
        if msg.fields_updated & _IMU_ZACC and math.isfinite(msg.zacc):
            n = -msg.zacc / 9.80665
            prev = self.latest.get("loadFactor")
            self.latest["loadFactor"] = n if prev is None else prev + LOAD_FACTOR_ALPHA * (n - prev)

    def _fold_target(self, now: int, msg: Any) -> None:
        """The one owner of the target keys. A setpoint that is not a global
        position (another frame, or position bits set to IGNORE) is dropped AND
        cleared: the overlay disappears instead of freezing somewhere wrong."""
        L = self.latest
        self._last_target_at = now
        frame = getattr(msg, "coordinate_frame", 0)
        if frame not in _GLOBAL_FRAMES or (msg.type_mask & _POS_IGNORE_BITS):
            for k in ("targetLat", "targetLon", "targetAlt", "targetAltFrame"):
                L.pop(k, None)
            return
        L["targetLat"] = msg.lat_int / 1e7
        L["targetLon"] = msg.lon_int / 1e7
        L["targetAlt"] = msg.alt
        L["targetAltFrame"] = _ALT_FRAME.get(frame)

    def _fold_battery(self, now: int, msg: Any) -> None:
        # One message per pack, each replacing its pack whole. `current` is
        # charge-positive (ws-contract.md); MAVLink's is the other way round.
        mv = [v for v in (msg.voltages or []) if v != 65535]
        self._packs[getattr(msg, "id", 0)] = (
            sum(mv) / 1000.0 if mv else None,
            None if msg.current_battery == -1 else -msg.current_battery / 100.0,
            None if msg.battery_remaining == -1 else msg.battery_remaining,
            now)
        self._battery_bus()

    def _fold_array(self, now: int, msg: Any) -> None:
        """DEBUG_FLOAT_ARRAY: a pack's own BMS status (packs.py) or an MPPT's.
        One that cannot be read or is not declared is said once, never guessed at."""
        L, node, d = self.latest, msg.array_id, msg.data
        if msg.name == _bms.ARRAY_NAME:
            status = _bms.decode(d)
            if not _bms.NODE_FIRST <= node <= _bms.NODE_LAST:
                self._note_once(("bms node", node), 4,
                                f"a BMS status array came from node {node}. Packs are nodes "
                                f"{_bms.NODE_FIRST} to {_bms.NODE_LAST}, so it is not shown "
                                "as a pack and its faults are not announced.")
            elif status is None:
                self._note_once(("bms layout", node, _bms.unreadable(d)), 3,
                                f"pack {_bms.unit_of(node)}'s BMS status cannot be read: "
                                f"{_bms.unreadable(d)}. Its state and faults are NOT "
                                "shown or announced. Check that the flight controller's "
                                "firmware and this gs are the same release.")
            else:
                self._pack_events += self._pack_watch.heard(node, status, now, bool(L.get("armed")))
                L.update(_bms.frame_keys(node, status))
                self._src_at[f"pack{_bms.unit_of(node)}"] = now
        elif msg.name != MPPT_ARRAY_NAME:
            return
        elif not (math.isfinite(d[0]) and d[0] >= MPPT_LAYOUT_VERSION):
            self._note_once(("mppt layout", node), 3,
                            f"MPPT node {node}'s status cannot be read: its layout version is "
                            f"{d[0]:g} and this gs reads {MPPT_LAYOUT_VERSION} and later. "
                            "It is not shown.")
        elif node not in self.mppts:
            self._note_once(("mppt node", node), 4,
                            f"MPPT node {node} is reporting but is not declared, so it is not "
                            f"shown. Declared: {', '.join(map(str, self.mppts)) or 'none'}. "
                            f"To show it, start gs with --mppts listing it (GS_MPPTS).")
        else:
            slot = self.mppts.index(node) + 1
            values = {k: d[i] for k, i in MPPT_FIELDS.items()}
            faults = values["Faults"]       # a bitmask sent as a float; int() raises on a non-finite one
            values["Faults"] = int(faults) if math.isfinite(faults) else None
            L.update(mppt_frame(slot, node, values))
            self._src_at[f"mppt{slot}"] = now

    def _fold_surfaces(self, t: str, v: Any) -> None:
        """The surfaces, from the bank the vehicle's own SYS_HITL says flies it
        (MAVLINK_OWNER): HITL's simulated commands (-1..1), or post-mixer PWM."""
        hitl = t == "HIL_ACTUATOR_CONTROLS"
        ch = surface_channels(self._outmap, "HIL_ACT_FUNC" if hitl else "PWM_MAIN_FUNC")
        if not ch or not (hitl or v) or surface_owner(self._outmap) != t:
            return
        if hitl:
            pct = lambda n: 100.0 * max(-1.0, min(1.0, v[n - 1])) if n - 1 < len(v) else None  # noqa: E731
        else:
            pct = lambda n: pwm_pct(v[n - 1]) if n - 1 < len(v) and v[n - 1] > 0 else None  # noqa: E731
        self.latest.update(surfaces_pct(ch, pct))

    def _fold_sys_status(self, now: int, msg: Any) -> None:
        en = msg.onboard_control_sensors_enabled
        self.latest["sysHealthy"] = (en & msg.onboard_control_sensors_health) == en
        rem = msg.battery_remaining
        self.latest["batteryWarning"] = None if rem < 0 or rem >= 20 else ("critical" if rem < 10 else "low")

    def _fold_wind(self, now: int, msg: Any) -> None:
        # EKF2's own wind estimate. wind_x/y are where the air moves TOWARD
        # (NED); aviation reports where it blows FROM, the reciprocal.
        L = self.latest
        L["windSpeed"] = math.hypot(msg.wind_x, msg.wind_y)
        L["windFromDeg"] = (math.degrees(math.atan2(msg.wind_y, msg.wind_x)) + 180.0) % 360.0
        L["windDown"] = msg.wind_z
        L["windSigma"] = math.sqrt(max(0.0, msg.var_horiz))     # 1-sigma, so a poor estimate can say so

    def _fold_gps(self, now: int, msg: Any) -> None:
        self.latest["gpsFix"] = msg.fix_type
        sats = msg.satellites_visible
        self.latest["gpsSats"] = None if sats == GPS_SATS_UNKNOWN else sats

    def _fold_landed(self, now: int, msg: Any) -> None:
        self.latest["landedState"] = _LANDED_STATES.get(msg.landed_state)

    def _fold_ekf(self, now: int, msg: Any) -> None:
        # Healthy when attitude, horizontal velocity and absolute horizontal
        # position are all valid. PX4 sends ESTIMATOR_STATUS, ArduPilot
        # EKF_STATUS_REPORT: two names, one bitmask.
        need = M.ESTIMATOR_ATTITUDE | M.ESTIMATOR_VELOCITY_HORIZ | M.ESTIMATOR_POS_HORIZ_ABS
        self.latest["ekfOk"] = (msg.flags & need) == need

    def _fold_heartbeat(self, now: int, msg: Any) -> None:
        L = self.latest
        L["armed"] = bool(msg.base_mode & M.MAV_MODE_FLAG_SAFETY_ARMED)
        L["mode"] = decode_mode(msg.custom_mode)
        L["failsafe"] = msg.system_status in (M.MAV_STATE_CRITICAL, M.MAV_STATE_EMERGENCY)

    _FOLDS = {
        "SYSTEM_TIME": lambda self, now, msg: self._note_boot_ms(msg.time_boot_ms),
        "GLOBAL_POSITION_INT": _fold_position, "HIGHRES_IMU": _fold_imu,
        "POSITION_TARGET_GLOBAL_INT": _fold_target, "BATTERY_STATUS": _fold_battery,
        "DEBUG_FLOAT_ARRAY": _fold_array, "SYS_STATUS": _fold_sys_status,
        "HIL_ACTUATOR_CONTROLS": lambda self, now, msg: self._fold_surfaces("HIL_ACTUATOR_CONTROLS", msg.controls),
        "ACTUATOR_OUTPUT_STATUS": lambda self, now, msg: self._fold_surfaces("ACTUATOR_OUTPUT_STATUS", msg.actuator),
        "WIND_COV": _fold_wind, "GPS_RAW_INT": _fold_gps, "EXTENDED_SYS_STATE": _fold_landed,
        "EKF_STATUS_REPORT": _fold_ekf, "ESTIMATOR_STATUS": _fold_ekf, "HEARTBEAT": _fold_heartbeat,
    }

    def _on_statustext(self, msg: Any) -> None:
        """Reassemble PX4's chunked status messages: 50 bytes each, sharing an
        `id` and numbered by `chunk_seq`. Chunks are held by seq and joined in
        order; a run is flushed when every chunk up to its terminator is in,
        or with a hole, marked, once it goes quiet (_expire_text_runs)."""
        raw = msg.text
        text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
        sev = msg.severity
        sid = int(getattr(msg, "id", 0) or 0)
        seq = int(getattr(msg, "chunk_seq", 0) or 0)
        if sid == 0:            # not chunked: the common case
            self._emit_statustext(sev, text.rstrip("\x00").strip())
            return
        run = self._text_runs.get(sid)
        if run is None or run["sev"] != sev:
            # The same id at another severity is a different message: flush,
            # never splice. Another id is left alone: runs interleave.
            if run is not None:
                self._flush_text_run(sid)
            run = self._text_runs[sid] = {"sev": sev, "chunks": {}, "at": _mono_ms(), "last": None}
        run["chunks"][seq] = text
        run["at"] = _mono_ms()
        # A chunk is full at 50 BYTES, not characters. From a str, re-encoding
        # can only over-count, which waits for another chunk: the safe direction.
        on_wire = len(raw.rstrip(b"\x00") if isinstance(raw, bytes)
                      else text.rstrip("\x00").encode("utf-8", "replace"))
        if "\x00" in text or on_wire < STATUSTEXT_CHUNK:
            run["last"] = seq   # where the run ENDS, not that it is complete
        seqs = sorted(run["chunks"])
        complete = run["last"] is not None and seqs == list(range(len(seqs))) and seqs[-1] == run["last"]
        if complete or len(run["chunks"]) >= STATUSTEXT_MAX_CHUNKS:
            self._flush_text_run(sid)

    def _flush_text_run(self, sid: int) -> None:
        run = self._text_runs.pop(sid, None)
        if run is None:
            return
        seqs = sorted(run["chunks"])
        joined = "".join(run["chunks"][i] for i in seqs)
        if seqs != list(range(len(seqs))):      # a chunk never arrived: say so
            joined += " …(incomplete)"
        self._emit_statustext(run["sev"], joined.rstrip("\x00").strip())

    def _expire_text_runs(self) -> None:
        """Flush runs whose remaining chunks never came: a lost final chunk
        delays a message rather than losing it."""
        if not self._text_runs:
            return
        now = _mono_ms()
        for sid in [k for k, r in self._text_runs.items() if now - r["at"] >= STATUSTEXT_RUN_TIMEOUT_MS]:
            self._flush_text_run(sid)

    def _note_once(self, key: Any, severity: int, text: str) -> None:
        """`_once`, for code that holds the lock: queued, said after it."""
        if key not in self._said_once:
            self._said_once.add(key)
            self._notes.append((severity, text + " Said once."))

    def _battery_bus(self) -> None:
        """The bus's three numbers from the batteries PX4 is reporting now
        (lock held). Real packs are the bus: mean voltage, summed current, mean
        remaining. Once a real pack has reported, the source is "packs" and
        does not go back; PX4's instance 0 is shown only until then."""
        L = self.latest
        real = [p for i, p in self._packs.items() if i != PX4_INSTANCE0_BATTERY_ID]
        was = L.get("batterySource")
        if real and not self._real_packs:
            self._real_packs = True
            if was == "px4_instance0":
                self._notes.append((4, "the battery shown is now the real packs. Until now it "
                                       "was PX4's battery instance 0, which is not a pack. "
                                       "Voltage, current and remaining may step."))
        if was is None and not self._packs:
            return
        source = "packs" if self._real_packs else "px4_instance0"
        if source != was:
            L["batterySource"] = source
            self._notes.append((None, f"batterySource {was} -> {source}"))
        shown = real if self._real_packs else list(self._packs.values())
        for i, key in enumerate(BATTERY_KEYS):
            vals = [p[i] for p in shown if p[i] is not None]
            L[key] = (None if not vals else round(sum(vals), 2) if key == "current"
                      else round(sum(vals) / len(vals), 3) if key == "voltage"
                      else round(sum(vals) / len(vals)))
        blank = all(L[k] is None for k in BATTERY_KEYS)
        if blank and not self._bus_blank_said:
            what = "real pack" if self._real_packs else "battery"
            self._notes.append((2, f"no {what} is reporting a measurement. Voltage, current "
                                   "and battery remaining are blank until one does; no other "
                                   "battery is shown in their place."))
        self._bus_blank_said = blank

    def _say_pack_events(self) -> None:
        """Send what was found under the lock, outside it."""
        events, self._pack_events = self._pack_events, []
        notes, self._notes = self._notes, []
        for ev in events:
            print(f"[gs] {ev['what']} Now: {ev['now']} Do: {ev['do']}")
            self._broadcast(_bms.statustext(ev, _now_ms()))
        for severity, text in notes:
            if severity is None:
                self._record("source", text=text)      # a fact for the record, not an alert
            else:
                self._say(severity, text)

    def _service_packs(self) -> None:
        """A pack that stopped reporting says so by saying nothing, so this
        runs on the loop's own turn. Only link time counts toward silence."""
        now = _mono_ms()
        with self._lock:
            fresh = bool(self.last_mav_at) and now - self.last_mav_at < STREAM_STALE_MS
            watch = self._pack_watch
            self._pack_events += watch.silent(now, fresh, bool(self.latest.get("armed")))
            self._pack_events += watch.settled(now)
            since = watch.link_since
            quiet = [] if since is None else sorted(
                i for i, p in self._packs.items() if now - max(p[3], since) > BATTERY_QUIET_MS)
            for i in quiet:
                del self._packs[i]
                name = ("PX4's battery instance 0" if i == PX4_INSTANCE0_BATTERY_ID
                        else f"pack {_bms.unit_of(i + 1)} (battery id {i})")
                self._notes.append((3, f"PX4 has sent no battery report for {name} for "
                                       f"{BATTERY_QUIET_MS / 1000:.0f} s. It is dropped from the "
                                       "voltage, current and remaining shown, which now cover "
                                       "only the batteries still reporting."))
            if quiet:
                self._battery_bus()
        self._say_pack_events()

    def _emit_statustext(self, severity: int, text: str, **more: Any) -> None:
        """A status text from the vehicle. An error while a mode change is
        unconfirmed is, overwhelmingly, why it is not happening: kept for the verdict."""
        if self._mode_verify and severity <= M.MAV_SEVERITY_ERROR:
            for v in self._mode_verify.values():
                v["reason"] = text
        self._broadcast({"type": "statustext", "severity": severity, "text": text, **more, "t": _now_ms()})

    # --- the protocol state machines: lock released, because these transmit -------------
    def _on_mav_protocol(self, conn: Any, now: int, t: str, msg: Any) -> None:
        if self._reboot_pending is not None:
            self._on_vehicle_reboot(now, self._reboot_pending)
            self._reboot_pending = None
        if t in _TRIMMABLE:
            self._trim_stream(conn, t)
            return
        if t in _ADDRESSED and not addressed_to_gs(msg):
            # PX4 answering another sender on our link. Its mission transfer is
            # not ours to join, but PX4 has one transfer slot, and an upload it
            # accepts changes the plan gs told the consoles about.
            if t in _MISSION_PROTOCOL:
                self._foreign_mission_at = now
                if (t == "MISSION_ACK" and msg.type == 0
                        and getattr(msg, "mission_type", 0) == MAV_MISSION_TYPE_MISSION):
                    self._want_plan()
            return
        handler = self._PROTOCOL.get(t)
        if handler is not None:
            handler(self, conn, now, msg)

    def _on_ftp(self, conn: Any, now: int, msg: Any) -> None:
        if self._meta_fetch is not None:
            self._meta_fetch.reply(msg.payload)

    def _on_event(self, conn: Any, now: int, msg: Any) -> None:
        """An EVENT (410, which this dialect cannot name): decoded against the
        firmware's metadata it is the reason a STATUSTEXT may never have carried."""
        if self._events is None:
            self._events_missed += 1
            if self._events_missed == 1:
                print("[gs] PX4 is sending events gs cannot read yet (metadata not "
                      "read from the vehicle); refusal reasons are missing until it is")
            return
        d = self._events.decode(bytes(msg.get_msgbuf()))
        if d is not None:
            self._emit_statustext(d["severity"], d["text"], event=d["event"])

    def _on_param_value(self, conn: Any, now: int, msg: Any) -> None:
        pid = msg.param_id
        name = (pid.decode("ascii", "replace") if isinstance(pid, bytes) else str(pid)).rstrip("\x00")
        idx, count = msg.param_index, msg.param_count
        if not self._param_batch:
            self._param_batch_at = now
        value = param_decode(msg.param_value, msg.param_type)
        if name in OUTPUT_MAP_PARAMS:
            with self._lock:
                self._outmap[name] = value
        # The TYPE is remembered (never the value: a reboot invalidates that).
        if name and len(self._param_types) < PARAM_TYPES_MAX:
            self._param_types[name] = int(msg.param_type)
        self._param_batch.append({"name": name, "value": value,
                                  "ptype": msg.param_type, "index": idx, "count": count})
        if len(self._param_batch) >= PARAM_BATCH_MAX:
            self._flush_param_batch()
        if self._param_refresh_active and 0 <= idx < 65535:     # 65535: a reply to a targeted read/set
            self._param_count = count
            self._param_received.add(idx)
            self._param_last_rx_ms = now
            self._param_gap_sweeps = 0
            got = len(self._param_received)
            if got - self._param_last_progress >= PARAM_PROGRESS_EVERY or got >= count:
                self._param_last_progress = got
                self._broadcast({"type": "param_progress", "received": got, "count": count})
        # A pending set resolves from its echo: a match is success, and a
        # targeted reply carrying another value is PX4 refusing or clamping.
        job = self._param_set_pending.get(name)
        if job is None:
            return
        if param_echo_matches(value, job["value"]):
            del self._param_set_pending[name]
            self._report_param_ack(job, ok=True, text="set")
        elif any(param_echo_matches(value, v) for v in job.get("stale", ())):
            pass        # the superseded set's echo; ours is still coming
        elif idx == 65535 and job["tries"] > 0:
            del self._param_set_pending[name]
            self._report_param_ack(job, ok=False, text=f"rejected (vehicle kept {value})")

    def _on_command_ack(self, conn: Any, now: int, msg: Any) -> None:
        # A command that needed a retry is owed one ACK per extra send. The
        # first resolves it; the rest are echoes, and an echo of a retried ARM
        # must not resolve the DISARM sent next (both are 400).
        echo = self._ack_echoes.get(msg.command)
        if echo is not None:
            if now > echo["until"] or echo["n"] <= 0:
                del self._ack_echoes[msg.command]
            elif msg.result != M.MAV_RESULT_IN_PROGRESS:
                echo["n"] -= 1
                # If the echo was never coming, this was the reply to a command
                # in flight now: counted against it, so its retry owes none.
                for e in self._pending.values():
                    if e["mav_cmd"] == msg.command and e["tries"] > 0:
                        e["swallowed"] = e.get("swallowed", 0) + 1
                        break
                if msg.command == _bms.MAV_CMD_PACK:
                    self._pack_cmd = None    # the late ack came: nothing more is owed
                if echo.get("late"):
                    echo["late"] = 0
                    self._broadcast({
                        "type": "statustext", "severity": 4, "t": _now_ms(),
                        "text": f"late reply to {mav_cmd_name(msg.command)} after its "
                                f"timeout: {result_text(msg.result)}"})
                # Swallowing a genuine ACK costs one retry; mis-resolving costs
                # the operator a wrong answer.
                return
        # The oldest pending command with this MAV command number.
        cid = next((c for c, e in self._pending.items() if e["mav_cmd"] == msg.command), None)
        if cid is None:
            return
        if msg.result == M.MAV_RESULT_IN_PROGRESS:
            # Not final: stop retrying, and tell the console so its own timeout re-arms.
            self._pending[cid]["in_progress_ms"] = now
            self._report(cid, ok=True, result=msg.result, text=result_text(msg.result), final=False)
            return
        done = self._pending.pop(cid)
        owed = done.get("tries", 0) - 1 - done.get("swallowed", 0)
        if owed > 0 and not done.get("in_progress_ms"):
            self._ack_echoes[msg.command] = {"n": owed, "until": now + CMD_RETRY_MS * CMD_MAX_TRIES}
        ok = msg.result == M.MAV_RESULT_ACCEPTED
        if ok and done.get("expect_mode"):
            # A mode command's ACK is not its verdict: the mode PX4 then reports is.
            self._mode_verify[cid] = {"expect": done["expect_mode"], "until": now + MODE_VERIFY_MS,
                                      "reason": None}
            self._report(cid, ok=True, result=msg.result, final=False,
                         text=f"accepted; waiting for {done['expect_mode']}")
        elif msg.command == _bms.MAV_CMD_PACK:
            # The relay's ack also carries the pack's own answer and state.
            ok, text = _bms.ack_text(done["params"], msg.result, getattr(msg, "progress", 0) or 0,
                                     getattr(msg, "result_param2", 0) or 0)
            self._report(cid, ok=ok, result=msg.result, text=text)
        else:
            self._report(cid, ok=ok, result=msg.result, text=result_text(msg.result))

    def _op(self, msg: Any, kind: str | None = None) -> dict[str, Any] | None:
        """The active plan transfer, if this message is part of it."""
        op = self._mission
        if (op is not None and kind in (None, op["op"])
                and getattr(msg, "mission_type", 0) == op["mtype"]):
            return op
        return None

    def _on_mission_request(self, conn: Any, now: int, msg: Any) -> None:
        """The autopilot pulling items during our upload: answer whatever seq it asks for."""
        op = self._op(msg, "upload")
        if op is None or not 0 <= msg.seq < len(op["items"]):
            return
        try:
            self._mission_send_item(conn, msg.seq)
        except Exception as exc:
            print(f"[gs] mission item send failed: {exc}")
        op["last_seq"] = msg.seq    # what a stall retransmits (_service_missions)
        op["last"] = now
        op["tries"] = 0
        self._broadcast({"type": "mission_progress", "phase": "upload", "seq": msg.seq, "count": op["count"]})

    def _on_mission_count(self, conn: Any, now: int, msg: Any) -> None:
        op = self._op(msg, "download")
        if op is None:
            return
        op["count"] = msg.count
        op["last"] = now
        op["tries"] = 0
        if msg.count == 0:
            conn.mav.mission_ack_send(self.tsys, self.tcomp, 0, op["mtype"])
            self._mission = None
            self._plan_read(op, [])
        else:
            op["next"] = 0
            conn.mav.mission_request_int_send(self.tsys, self.tcomp, 0, op["mtype"])

    def _on_mission_item(self, conn: Any, now: int, msg: Any) -> None:
        op = self._op(msg, "download")
        # Before MISSION_COUNT, or past it: not an item of this transfer.
        if op is None or op["count"] is None or not 0 <= msg.seq < op["count"]:
            return
        op["items"][msg.seq] = mission_item_to_console(msg)
        op["last"] = now
        op["tries"] = 0
        self._broadcast({"type": "mission_progress", "phase": "download", "seq": msg.seq, "count": op["count"]})
        if len(op["items"]) >= op["count"]:
            conn.mav.mission_ack_send(self.tsys, self.tcomp, 0, op["mtype"])
            self._mission = None
            self._plan_read(op, [op["items"][s] for s in sorted(op["items"])])
            return
        op["next"] = next(s for s in range(op["count"]) if s not in op["items"])
        conn.mav.mission_request_int_send(self.tsys, self.tcomp, op["next"], op["mtype"])

    def _on_mission_ack(self, conn: Any, now: int, msg: Any) -> None:
        op = self._op(msg)
        if op is None:
            return
        res = msg.type
        if op["op"] != "upload":
            if res != 0:        # PX4 NAKed our download (a transfer is busy elsewhere)
                self._mission = None
                self._download_failed(op, mission_result_text(res), result=res)
            return
        self._mission = None
        if res == 0 and op["mtype"] == MAV_MISSION_TYPE_MISSION:
            # Accepted says PX4 took the transfer. Read it back and compare
            # before telling the operator the aircraft holds their plan.
            sent = [sent_item_to_console(i, f) for i, f in enumerate(op["items"])]
            self._start_mission_download(conn, {
                "mtype": op["mtype"], "rtype": "vehicle_mission", "ack_type": op["ack_type"],
                "verify": {"id": op.get("id"), "sent": sent}})
        else:
            self._report_mission_ack(op.get("id"), ok=(res == 0), result=res,
                                     text=mission_result_text(res), ack_type=op["ack_type"])

    def _on_mission_current(self, conn: Any, now: int, msg: Any) -> None:
        self._mission_seq = msg.seq
        self._broadcast({"type": "mission_current", "seq": msg.seq})
        # Does PX4 still hold the mission gs last read? Its id says so exactly
        # (PX4 1.15+); its item count roughly, and is all an older PX4 gives.
        mid, total = mission_current_id(msg), msg.total
        held = self._last_mission
        if mid and mid != self._seen_mission_id:
            self._plan_gave_up = False      # a new mission: worth asking again
        self._seen_mission_id = mid
        count_differs = held is not None and total != MISSION_TOTAL_UNKNOWN and total != held["count"]
        if held is None:
            changed = 0 < total < MISSION_TOTAL_UNKNOWN
        elif self._held_mission_id is None:
            changed = count_differs
            if not changed and mid:
                self._held_mission_id = mid
        else:
            changed = (mid != 0 and mid != self._held_mission_id) or count_differs
        if changed and not self._plan_gave_up and (
                self._mission is None or self._mission.get("mtype") != MAV_MISSION_TYPE_MISSION):
            self._want_plan()

    def _on_heartbeat(self, conn: Any, now: int, msg: Any) -> None:
        # The fence and the mission are read when the vehicle arms: PX4 checks
        # the fence before it will arm, so by then it is the one enforced. The
        # mission is skipped when PX4's mission id says gs already holds it.
        armed = bool(msg.base_mode & M.MAV_MODE_FLAG_SAFETY_ARMED)
        if armed and self._was_armed is False:
            self._mission_queue.put({"kind": "pull", "mtype": MAV_MISSION_TYPE_FENCE,
                                     "rtype": "fence", "ack_type": "fence_ack"})
            if not (self._last_mission is not None and self._held_mission_id
                    and self._held_mission_id == self._seen_mission_id):
                self._want_plan()
        self._was_armed = armed
        if self._mode_verify:
            mode = decode_mode(msg.custom_mode)
            for cid, v in list(self._mode_verify.items()):
                if mode == v["expect"]:
                    del self._mode_verify[cid]
                    self._report(cid, ok=True, result=M.MAV_RESULT_ACCEPTED, text=f"accepted (now {mode})")
        # Ask for the streams PX4 does not send a GCS by default, and keep
        # asking while they are not ARRIVING: age is the only honest gate.
        with self._lock:
            ages = dict(self._src_at)
        tsys, tcomp = msg.get_srcSystem(), msg.get_srcComponent()
        for msg_id, group, hz_max in _REQUESTED:
            last, stale = ((self._last_target_at, TARGET_STALE_MS) if group is None
                           else (ages.get(group, 0), STREAM_STALE_MS))
            if now - last > stale:
                self._request_message(conn, tsys, tcomp, msg_id, hz_max)

    _PROTOCOL = {
        "FILE_TRANSFER_PROTOCOL": _on_ftp, "UNKNOWN_410": _on_event,
        "STATUSTEXT": lambda self, conn, now, msg: self._on_statustext(msg),
        "PARAM_VALUE": _on_param_value, "COMMAND_ACK": _on_command_ack,
        "MISSION_REQUEST_INT": _on_mission_request, "MISSION_REQUEST": _on_mission_request,
        "MISSION_COUNT": _on_mission_count, "MISSION_ITEM_INT": _on_mission_item,
        "MISSION_ACK": _on_mission_ack, "MISSION_CURRENT": _on_mission_current,
        "MISSION_ITEM_REACHED": lambda self, conn, now, msg:
            self._broadcast({"type": "mission_reached", "seq": msg.seq}),
        "HEARTBEAT": _on_heartbeat,
    }

    # --- JSON ingest (the simulator's feed: FEED_KEYS) ----------------------------------
    def _json_loop(self) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((self.json_host, self.json_port))
        except OSError as exc:
            # The feed is optional: losing it must not stop MAVLink telemetry.
            print(f"[gs] JSON telemetry disabled: cannot bind udp:{self.json_port} ({exc}). "
                  f"Another gs instance? Use --json-port to pick another.")
            return
        print(f"[gs] listening for JSON telemetry on udp:{self.json_host}:{self.json_port}")
        while True:
            try:
                data, _ = sock.recvfrom(65535)
            except Exception as exc:
                self._json_error(f"JSON telemetry socket raised {exc!r}")
                time.sleep(0.05)        # a broken socket must not spin a core
                continue
            try:
                # Recorded before parsing, whatever it is: on a feed-only rig
                # this is the whole flight, malformed frames included.
                if self.flight_log is not None:
                    self.flight_log.write_json(data)
                obj = json.loads(data.decode("utf-8"))
            except Exception:
                continue
            if not isinstance(obj, dict):
                continue
            try:
                self._apply_json(obj)
            except Exception as exc:    # one bad frame costs that frame, never the feed
                self._json_error(f"JSON telemetry frame raised {exc!r}")

    def _json_error(self, what: str) -> None:
        self.json_errors += 1
        if self.json_errors == 1:
            print(f"[gs] {what}; dropping it and carrying on (said once)")

    def _apply_json(self, obj: dict[str, Any]) -> None:
        """Fold one feed frame into `latest`: the keys the feed owns, checked,
        and nothing else. A frame with nothing believable in it is not
        evidence of a live link. (A replay uses this same rule.)"""
        now = _mono_ms()
        owned, feed_vehicle = self._feed_owned, self.vehicle_source == "feed"
        offered = {k: v for k, v in obj.items() if k in owned and v is not None}
        good = {k: v for k, v in offered.items() if json_value_ok(k, v)}
        if len(good) != len(offered):
            self.json_rejected += len(offered) - len(good)
            if "feed rejected" not in self._said_once:
                self._said_once.add("feed rejected")
                self._say(4, f"the simulator's JSON feed sent unusable values for "
                             f"{', '.join(sorted(k for k in offered if k not in good))} (wrong type "
                             "or out of range). They are ignored, so those readings are missing or "
                             "old. Said once.")
        refused = sorted(k for k in obj if k in self._feed_refusable and k not in self._feed_refused)
        if refused:
            self._feed_refused.update(refused)
            whose = ("Only an autopilot has those, and this session has none (--vehicle feed)"
                     if feed_vehicle else
                     "Those are read from the vehicle's MAVLink and nowhere else "
                     "(one owner per value)")
            self._say(4, f"the simulator's JSON feed sent {', '.join(refused)}. {whose}, "
                         "so the feed's copy is ignored. Said once per key.")
        if not good:
            return
        with self._lock:
            self.last_json_at = now
            self.latest.update(good)
            named = feed_vehicle and self.latest.get("batterySource") != "feed" and any(
                k in good for k in BATTERY_KEYS)
            if named:
                self.latest["batterySource"] = "feed"
        if named:
            self._record("source", text="batterySource None -> feed")

    def status(self) -> dict[str, Any]:
        """What this daemon currently believes. Derived, not accumulated: the
        answer cannot drift from the behaviour it describes."""
        with self._lock:
            src_at = dict(self._src_at)
            mav_at, json_at = self.last_mav_at, self.last_json_at
        mono = _mono_ms()
        last = mav_at if mav_at else json_at
        return {
            "type": "status",
            # What was declared, and what follows from it.
            "endpoint": self.mavlink_endpoint,
            "vehicleSource": self.vehicle_source,
            "mppts": list(self.mppts),
            "linkBudgetBps": round(self.link_budget_bps),
            "linkBudgetPinned": self._budget_pin is not None,
            "paramFetch": "paced" if self.link_budget_bps < PARAM_PACED_BELOW_BPS else "flood",
            # What is on the other end.
            "vehicle": list(self._vehicle) if self._vehicle else None,
            "batterySource": self.latest.get("batterySource"),
            "feedRefusedKeys": sorted(self._feed_refused),
            "armed": self.latest.get("armed"),      # for tools about to disturb gs (`commandant update`)
            "landedState": self.latest.get("landedState"),
            "linkState": self._link_state(mono, last),
            "dataAgeMs": mono - last if last else None,
            "streamAges": {g: mono - at for g, at in src_at.items()},
            "bootMs": self.latest.get("bootMs"),
            "flightLog": self.flight_log.status() if self.flight_log else {"enabled": False, "path": None},
            # What gs is in the middle of.
            "commanderHeld": self._commander is not None,
            "commandTokenRequired": bool(self.command_token),       # never the secret itself
            "events": ({"metadata": str(self._events.path), "source": self._events_source,
                        "decoded": self._events.decoded, "unknown": self._events.unknown}
                       if self._events else
                       {"metadata": None, "missed": self._events_missed, "fetchFailures": self._meta_failures}),
            "trimmedStreams": (sorted(k for k, v in _TRIMMABLE.items() if v in self._trim_at)
                               if self.trim_streams else []),
            "clients": len(self._clients),
            "clientsDropped": self.clients_dropped,
            "jsonErrors": self.json_errors,
            "writeFailures": self.write_failures,
            "host": self.host,
            "loopAgesS": {n: round(a, 1) for n, a in self.watchdog.ages_s().items()},
            "watchdogStalls": self.watchdog.stalls,
            "broadcastErrors": self.broadcast_errors,
            "jsonHost": self.json_host,
            "jsonRejected": self.json_rejected,
            "pendingCommands": len(self._pending),
            "pendingParamSets": len(self._param_set_pending),
            "paramRefresh": ({"received": len(self._param_received), "count": self._param_count}
                             if self._param_refresh_active else None),
            "missionOp": ({"op": self._mission["op"], "plane": self._mission["rtype"]}
                          if self._mission else None),
            # What gs survived quietly: working, and telling you something.
            "linkReopens": self.link_reopens,
            "handlerErrors": self.handler_errors,
            "upMs": mono - _MONO_ORIGIN_MS,
            "version": __version__,
            "practice": {"enabled": self.practice.enabled, "simApi": self.practice.sim_api,
                         "active": self.practice.active, "plan": self.practice.plan is not None},
            "relay": (None if self.relay is None else {
                "connected": self.relay.connected, "sent": self.relay.sent, "dropped": self.relay.dropped}),
        }

    def _link_state(self, now: int, last: int) -> str:
        """Freshness of the VEHICLE's data."""
        if last == 0:
            return "connecting"
        age = now - last
        return "alive" if age < STALE_MS else "stale" if age < LOST_MS else "lost"

    # --- WebSocket: telemetry out, requests in ---------------------------------------
    async def _send(self, ws: Any, obj: dict[str, Any]) -> None:
        if obj.get("id") is not None and obj.get("final", True):
            asked = self._asked.pop(obj["id"], None)
            if obj.get("ok") is False and obj["id"] not in self._cmd_told:
                # Every request turned down is saved with what was asked: the
                # reply itself carries only the id. A write's verdict is
                # already saved as its cmd_log line.
                self._record("refusal", reply=obj.get("type"), asked=asked,
                             text=obj.get("text"), result=obj.get("result"), id=obj["id"])
        try:
            await ws.send(dumps(obj))
        except Exception:
            pass  # the client went away mid-send; its handler cleans up

    async def _refuse(self, ws: Any, reply: str, rid: Any, text: str, result: int | None = -1,
                      **more: Any) -> None:
        """Turn a request down, in the shape of the reply it would have had."""
        if isinstance(rid, str) and self._cmd_owner.get(rid) is ws and rid not in self._pending_clients:
            self._cmd_log(rid, "refused", {"ok": False, "text": text})
        await self._send(ws, {"type": reply, "id": rid, **more, "ok": False,
                              **({} if result is None else {"result": result}), "text": text})

    def _token_ok(self, offered: Any) -> bool:
        """Constant-time: a timing-variable compare leaks the secret to anyone
        who can reach the port."""
        if not self.command_token:
            return True                 # unsecured by configuration, not by accident
        if not isinstance(offered, str) or not offered:
            return False
        return secrets.compare_digest(offered, self.command_token)

    def _viewer_wait(self, ws: Any, last: int, cooldown_ms: int) -> tuple[float | None, int]:
        """Reads are open to any client, but a non-commander repeating one is
        a standing tax on the operator's link: (seconds it must wait or None,
        when the last one was let through)."""
        now = _mono_ms()
        if ws is self._commander:
            return None, last
        if last and now - last < cooldown_ms:
            return (cooldown_ms - (now - last)) / 1000, last
        return None, now

    async def _on_ws_message(self, ws: Any, raw: Any) -> None:
        try:
            msg = json.loads(raw)
        except Exception:
            return
        if not isinstance(msg, dict):
            return
        mtype, rid = msg.get("type"), msg.get("id")
        if not isinstance(mtype, str):
            return
        if isinstance(rid, str):
            name = msg.get("name")
            self._asked[rid] = (f"{mtype} {name}" if isinstance(name, str) else mtype)[:ASKED_TEXT_MAX]
            if len(self._asked) > ASKED_MAX:
                del self._asked[next(iter(self._asked))]
        commander = ws is self._commander
        # Only the commander's writes enter the shared command log: anyone else's
        # is refused to the asker and the event log alone, so a console without
        # command (or the hub token) cannot fill every console's log, or the
        # public viewer's, with lines of its own.
        if mtype in CONSOLE_WRITES and isinstance(rid, str) and rid and commander:
            if rid in self._cmd_meta or rid in self._pending_clients:
                # An id names one write: a second use (or another console
                # quoting one it saw in cmd_log) must not touch the first's log.
                await self._send(ws, {"type": "param_ack" if mtype == "param_set" else "ack", "id": rid,
                                      "ok": False, "result": -1, "text": "request id already in use"})
                return
            self._cmd_meta[rid] = {"by": self._by(ws), "via": _console.label(msg.get("via"), "via"),
                                   "asked": self._asked.get(rid)}
            self._cmd_owner[rid] = ws
            if len(self._cmd_meta) > ASKED_MAX:     # a write that never resolved must not pile up
                stale = next(iter(self._cmd_meta))
                del self._cmd_meta[stale]
                self._cmd_owner.pop(stale, None)

        if mtype == "claim":
            # A plain claim takes authority only if it is free (a page merely
            # loading must never take command from someone flying); `force` is
            # an operator pressing "Take command", and the displaced console is
            # told. The token is checked HERE and nowhere else: this is the only
            # door to authority, and every privileged path below refuses anyone
            # who is not the commander. Telemetry is deliberately not gated.
            why = ("command authority needs the hub token" if not self._token_ok(msg.get("token"))
                   else "this session has no MAVLink vehicle (--vehicle feed): there is nothing to command"
                   if self.vehicle_source == "feed"
                   else "not commander" if self._commander not in (None, ws) and not msg.get("force", False)
                   else None)
            if why is not None:
                if why.startswith("command authority"):
                    print("[gs] refused a command claim with a bad or missing token")
                if rid is not None:
                    await self._refuse(ws, "ack", rid, why)
                return
            displaced = self._commander if self._commander not in (None, ws) else None
            name = _console.label(msg.get("name"), "name")      # a name is kept only by a granted claim
            if name is not None:
                self._names[ws] = name
            if self._commander is not ws:
                self._record("commander", text=f"command taken over by {_peer(ws)} from {_peer(displaced)}"
                             if displaced is not None else f"command taken by {_peer(ws)}", peer=_peer(ws))
            self._commander = ws
            if displaced is not None:
                print("[gs] command authority taken over by another console")
                await self._send(displaced, {"type": "commander", "held": False,
                                             "text": "another console took command"})
            if rid is not None:
                await self._send(ws, {"type": "ack", "id": rid, "ok": True, "result": 0,
                                      "text": "commander (taken over)" if displaced is not None else "commander"})
            # The drill changes hands with command: the new commander is told
            # what was planted, the old one is now crew.
            await self._send_drill_to(ws)
            if displaced is not None:
                await self._send_drill_to(displaced)

        elif mtype == "command":
            if not isinstance(rid, str) or not rid:
                await self._refuse(ws, "ack", rid, "command needs a string id")
                return
            if not commander:
                await self._refuse(ws, "ack", rid, "not commander")
                return
            try:
                args = msg.get("args") if isinstance(msg.get("args"), dict) else {}
                if msg.get("name") == "set_message_interval":
                    try:    # the link budget applies to this spelling of a stream rate too
                        args = {**args, "hz": self.clamp_stream_hz(
                            int(args.get("msgId")), float(args.get("hz") or 0))}
                    except (TypeError, ValueError, OverflowError):
                        pass  # build_command owns the complaint about bad args
                mav_cmd, params = build_command(msg.get("name"), args)
            except (ValueError, TypeError) as exc:
                await self._refuse(ws, "ack", rid, str(exc))
                return
            if mav_cmd == _bms.MAV_CMD_PACK:
                # A second one would meet PX4 busy, and its "busy" ack would be
                # matched to the first (an ack names the command, not the pack).
                if self._pack_cmd is not None and _mono_ms() < self._pack_cmd[1]:
                    await self._refuse(ws, "ack", rid, "the previous pack command is still waiting "
                                       "for its answer, or for a late answer after it timed out; "
                                       "send this one after it")
                    return
                self._pack_cmd = (rid, _mono_ms() + 2 * _bms.ACK_WAIT_MS)
            self._pending_clients[rid] = ws     # where the eventual ack goes
            self._cmd_log(rid, "sent", {"mavCmd": mav_cmd, "params": params})
            self._cmd_queue.put({"id": rid, "mav_cmd": mav_cmd, "params": params, "told": True})

        elif mtype == "command_raw":
            if not isinstance(rid, str) or not rid:
                await self._refuse(ws, "ack", rid, "command_raw needs a string id")
                return
            if not commander:
                await self._refuse(ws, "ack", rid, "not commander")
                return
            if self.raw_allow is None:
                await self._refuse(ws, "ack", rid, "raw commands are off: gs was not started with --raw-allow")
                return
            mav_cmd = msg.get("command")
            if isinstance(mav_cmd, bool) or not isinstance(mav_cmd, int) or mav_cmd not in self.raw_allow:
                await self._refuse(ws, "ack", rid, f"command {mav_cmd!r} is not in {os.path.basename(self.raw_allow_path or '')}")
                return
            try:
                params = _console.raw_params(msg.get("params"))
            except _console.ConsoleError as exc:
                await self._refuse(ws, "ack", rid, str(exc))
                return
            self._pending_clients[rid] = ws
            self._cmd_log(rid, "sent", {"mavCmd": mav_cmd, "params": params})
            self._cmd_queue.put({"id": rid, "mav_cmd": mav_cmd, "params": params, "told": True})

        elif mtype in ("scripts_list", "script_get", "script_save"):
            await self._on_script_message(ws, mtype, rid, msg, commander)

        elif mtype == "status":         # read-only, open to any client: what did gs decide?
            await self._send(ws, self.status())

        elif mtype == "param_refresh":
            wait_s, self._param_refresh_opened_at = self._viewer_wait(
                ws, self._param_refresh_opened_at, PARAM_REFRESH_COOLDOWN_MS)
            if wait_s is not None:
                await self._send(ws, {
                    "type": "param_progress", "id": rid, "received": 0, "count": 0, "done": True,
                    "error": f"a refresh ran recently; a viewer may ask again "
                             f"in {wait_s:.0f}s (the link is shared)"})
                return
            self._param_queue.put({"kind": "refresh"})

        elif mtype in _PLAN_PLANES and mtype.endswith("_pull"):
            plane = _PLAN_PLANES[mtype]
            wait_s, self._plan_pull_opened_at = self._viewer_wait(
                ws, self._plan_pull_opened_at, PLAN_PULL_COOLDOWN_MS)
            if wait_s is not None:
                await self._send(ws, {
                    "type": plane["ack_type"], "ok": False, "result": -1,
                    "text": f"a plan read ran recently; a viewer may ask "
                            f"again in {wait_s:.0f}s (the link is shared)"})
                return
            self._mission_queue.put({"kind": "pull", **plane})

        # Everything below writes to the aircraft, or to the world it flies in:
        # the commander's alone, and anyone else is told so.
        elif mtype == "param_set":
            if not commander:
                await self._refuse(ws, "param_ack", rid, "not commander", result=None,
                                   name=msg.get("name"), value=msg.get("value"))
                return
            if rid is not None:     # never filed under None: two id-less sets would cross-deliver
                self._pending_clients[rid] = ws
                if isinstance(rid, str):
                    self._cmd_log(rid, "sent", {"name": msg.get("name"), "value": msg.get("value")})
            self._param_queue.put({"kind": "set", "id": rid, "name": msg.get("name"),
                                   "value": msg.get("value"), "ptype": msg.get("ptype")})

        elif mtype == "stream":     # SET_MESSAGE_INTERVAL changes what the VEHICLE sends, for everyone
            if commander:
                self._misc_queue.put({"kind": "stream", "msgId": msg.get("msgId"), "hz": msg.get("hz", 0)})
            elif rid is not None:
                await self._refuse(ws, "ack", rid, "not commander")

        elif mtype in _PLAN_PLANES:         # mission_push, fence_push, rally_push
            plane = _PLAN_PLANES[mtype]
            if not commander:
                await self._refuse(ws, plane["ack_type"], rid, "not commander")
                return
            if rid is not None:
                self._pending_clients[rid] = ws
            self._mission_queue.put({"kind": "push", "id": rid, "items": msg.get("items") or [], **plane})

        elif mtype == "ops_push":   # what every console, and the public viewer, is shown as THE plan
            if not commander:
                await self._refuse(ws, "ops_ack", rid, "not commander", result=None)
                return
            try:
                self.practice.set_plan(msg.get("plan"))
            except OpsPlanError as exc:
                await self._refuse(ws, "ops_ack", rid, str(exc), result=None)
                return
            await self._send(ws, {"type": "ops_ack", "id": rid, "ok": True, "text": "shared"})
            self._broadcast_drill()

        elif mtype in _PRACTICE_VERBS:      # also needs --practice (Practice.refusal)
            if not commander:
                await self._refuse(ws, "practice_ack", rid, "not commander", result=None)
                return
            if self.replaying and mtype in ("practice_start", "fault_fire", "fault_inject"):
                await self._refuse(ws, "practice_ack", rid, result=None,
                                   text="gs is replaying a recorded flight; there is nothing to inject into")
                return
            now = _mono_ms()
            with self._lock:
                armed = bool(self.latest.get("armed"))
            try:
                text = _PRACTICE_VERBS[mtype](self.practice, msg, now, armed)
            except OpsPlanError as exc:
                await self._refuse(ws, "practice_ack", rid, str(exc), result=None)
                return
            print(f"[gs] practice: {mtype} -> {text}")
            await self._send(ws, {"type": "practice_ack", "id": rid, "ok": True, "text": text})
            if mtype == "fault_inject":     # the plan grew by one: the commander's console lists it
                self._broadcast_drill(ops=True, session=False)

        elif mtype == "mission_set_current":    # "jump to waypoint N" changes the flight path
            seq = msg.get("seq", 0)
            if not commander:
                await self._refuse(ws, "mission_current_ack", rid, "not commander")
            elif isinstance(seq, bool) or not isinstance(seq, int) or not 0 <= seq <= 0xFFFF:
                await self._refuse(ws, "mission_current_ack", rid, f"seq must be 0..65535, got {seq!r}")
            else:
                if rid is not None:
                    self._pending_clients[rid] = ws
                self._mission_queue.put({"kind": "set_current", "id": rid, "seq": seq})

    # --- acks, delivered on the asyncio loop to the console that asked ------------------
    def _spawn(self, coro: Any) -> None:
        """create_task, with a strong ref: a pending task can otherwise be collected."""
        task = asyncio.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def _emit_ack(self, event: dict[str, Any]) -> None:
        final = event.get("final", True)
        self._cmd_log(event["id"], "final" if final else "interim",
                      {k: event[k] for k in ("ok", "result", "text")})
        if self._pack_cmd is not None and self._pack_cmd[0] == event["id"] and event.get("final", True):
            # A real timeout (sent, never answered) holds the next pack command
            # until its late ack arrives or LATE_ACK_WINDOW_MS passes; any other
            # end (answered, never sent, refused) releases it now.
            late = self._pack_timed_out == event["id"]
            self._pack_cmd = (event["id"], _mono_ms() + LATE_ACK_WINDOW_MS) if late else None
            self._pack_timed_out = None
        practice = self._practice_cmds.get(event["id"])
        if practice is None:
            self._spawn(self._deliver_ack(event))
        elif event.get("final", True):
            del self._practice_cmds[event["id"]]
            self._practice_result(practice[0], practice[1], event["ok"], f"PX4: {event['text']}")

    async def _deliver_ack(self, event: dict[str, Any]) -> None:
        final = event.get("final", True)
        ws = (self._pending_clients.pop(event["id"], None) if final
              else self._pending_clients.get(event["id"]))
        if ws is not None:
            await self._send(ws, {"type": "ack", "id": event["id"], "ok": event["ok"],
                                  "result": event["result"], "text": event["text"], "final": final})

    def _emit_param_ack(self, event: dict[str, Any]) -> None:
        if event.get("id") is not None:
            self._cmd_log(event["id"], "final", {"ok": event["ok"], "text": event["text"]})
        self._spawn(self._deliver_routed({"type": "param_ack", **event}, broadcast=False))

    def _emit_mission_ack(self, event: dict[str, Any]) -> None:
        self._spawn(self._deliver_routed({
            "type": event.get("ack_type", "mission_ack"), "id": event.get("id"), "ok": event["ok"],
            "result": event["result"], "text": event["text"]}, broadcast=True))

    async def _deliver_routed(self, payload: dict[str, Any], broadcast: bool) -> None:
        """To the console that asked; a plan ack nobody is waiting for goes to all."""
        rid = payload.get("id")
        ws = self._pending_clients.pop(rid, None) if rid is not None or not broadcast else None
        if ws is not None:
            await self._send(ws, payload)
        elif broadcast:
            self._do_broadcast(dumps(payload))

    # --- practice (practice.py) --------------------------------------------------------
    def _blacked_out(self) -> bool:
        return bool(self._blackout_until) and _mono_ms() < self._blackout_until

    def _practice_message(self) -> dict[str, Any]:
        return self.practice.message(_mono_ms(), _MONO_ORIGIN_MS)

    @staticmethod
    def _crew_view(msg: dict[str, Any]) -> dict[str, Any]:
        """The drill is blind: the crew is told a session is on and where
        everyone stands, not what was planted or when. The relay is crew too."""
        if msg.get("type") == "ops":
            return {**msg, "plan": {**msg["plan"], "faults": []}}
        if msg.get("type") == "practice":
            return {**msg, "events": []}
        return msg

    def _drill_messages(self, ops: bool = True, session: bool = True) -> list[dict[str, Any]]:
        out = []
        if ops and (o := self.practice.ops_message()) is not None:
            out.append(o)
        if session:
            out.append(self._practice_message())
        return out

    def _crew_and_boss(self) -> tuple[list[Any], Any]:
        boss = self._commander if self._commander in self._clients else None
        return [ws for ws in self._clients if ws is not boss], boss

    def _broadcast_drill(self, ops: bool = True, session: bool = True) -> None:
        """Asyncio thread: the plan and/or session to every console, in full
        only to the commander's."""
        self._drop_slow_clients()
        crew, boss = self._crew_and_boss()
        for msg in self._drill_messages(ops, session):
            blind = dumps(self._crew_view(msg))
            if crew:
                websockets.broadcast(crew, blind)
            if boss is not None:
                websockets.broadcast([boss], dumps(msg))
            if self.relay is not None:
                self.relay.offer(blind, msg["type"])

    async def _send_drill_to(self, ws: Any) -> None:
        """One console's copy of the drill, as it stands; nothing before a plan."""
        if self.practice.ops_message() is None:
            return
        for msg in self._drill_messages():
            await self._send(ws, msg if ws is self._commander else self._crew_view(msg))

    def _practice_changed(self) -> None:
        """Any thread: tell every console the session moved."""
        self._post(lambda: self._broadcast_drill(ops=False))

    def _service_practice(self) -> None:
        """Asyncio thread, every tick: fire what is due, judge what was fired."""
        if not self.practice.active:
            return
        with self._lock:
            armed = bool(self.latest.get("armed"))
            mode = self.latest.get("mode")
        # A blacked-out gs hears no mode: grade against what it last heard.
        self.practice.tick(_mono_ms(), armed, mode, self._mission_seq)

    def _practice_result(self, fault_id: str, phase: str, ok: bool, text: str) -> None:
        """Record how a fire/clear went, and say it in the commander's log
        only: the crew finds a fault from the aircraft."""
        self.practice.note_result(fault_id, phase, ok, text)
        label = next((f["label"] or KIND_NAMES[f["kind"]] for f in (self.practice.plan or {}).get("faults", [])
                      if f["id"] == fault_id), fault_id)
        verb = "injected" if phase == "fire" else "cleared"
        self._post(self._tell_commander, {
            "type": "statustext", "severity": 4 if ok else 3,
            "text": f"practice: {label} {verb if ok else 'NOT ' + verb} -- {text}", "t": _now_ms()})

    def _tell_commander(self, msg: dict[str, Any]) -> None:
        boss = self._commander
        if boss is not None and boss in self._clients:
            websockets.broadcast([boss], dumps(msg))

    def _practice_execute(self, action: str, fault: dict[str, Any]) -> None:
        """Carry out one fire or clear. Must not block: it runs under the
        session's lock on the asyncio thread."""
        kind, fid = fault["kind"], fault["id"]
        if kind == "link_loss":     # gs goes deaf and mute on MAVLink
            fire = action == "fire"
            self._blackout_until = _mono_ms() + (duration_ms(fault) or 0) if fire else 0
            print(f"[gs] practice: link_loss {action}")
            self._practice_result(fid, action, True, "gs has stopped hearing and talking to the vehicle"
                                  if fire else "gs is back on the link")
        elif kind in ("gps_loss", "airspeed_fail"):     # PX4's own failure injection
            mav_cmd, params = inject_command(fault, on=(action == "fire"))
            cid = f"practice:{action}:{fid}:{secrets.token_hex(4)}"
            self._practice_cmds[cid] = (fid, action)
            self._cmd_queue.put({"id": cid, "mav_cmd": mav_cmd, "params": params})
        else:                       # a sim disturbance: an HTTP round trip, off this thread
            api = self.practice.sim_api

            def run() -> None:
                ok, text = True, "sim accepted"
                try:
                    for rec in sim_records(fault):
                        if action == "fire":
                            ok, text = post_json(f"{api}/api/disturb", rec)
                        else:
                            ok, text = post_json(f"{api}/api/disturb/clear", {"path": rec["path"]})
                        if not ok:
                            break
                except Exception as exc:    # the session must hear how it went, whatever went wrong
                    ok, text = False, f"gs could not reach the sim: {exc!r}"
                self._practice_result(fid, action, ok, text)

            threading.Thread(target=run, daemon=True, name=f"practice-{fid}").start()

    def _by(self, ws: Any) -> str:
        """Who a console is, in the command log: its claim's name, else its address."""
        return self._names.get(ws) or _peer(ws)

    def _cmd_log(self, rid: Any, phase: str, fields: dict[str, Any]) -> None:
        """One step of a console write, told to every console and kept for late
        ones; sent, refused and final are event-log lines too. Asyncio only.
        Writes gs makes itself (a practice drill's) have no entry and are not told."""
        meta = self._cmd_meta.get(rid) if isinstance(rid, str) else None
        if meta is None:
            return
        entry = {"type": "cmd_log", "cmd": rid, "phase": phase,
                 **(meta if phase in ("sent", "refused") else {}), **fields, "t": _now_ms()}
        entry = _json_safe(entry)
        self._cmd_ring.append(entry)
        if phase in ("sent", "refused", "final"):
            self._record("command", **{k: v for k, v in entry.items() if k not in ("type", "t")})
        if phase in ("refused", "final"):
            del self._cmd_meta[rid]
            self._cmd_owner.pop(rid, None)
            self._cmd_told.append(rid)
        self._broadcast(entry)

    async def _on_script_message(self, ws: Any, mtype: str, rid: Any, msg: dict[str, Any],
                                 commander: bool) -> None:
        """The scripts folder (--scripts): listing and reading are open to any
        console; saving is the commander's, and every console hears the new list."""
        reply = {"scripts_list": "scripts", "script_get": "script", "script_save": "script_ack"}[mtype]
        if self.scripts is None:
            await self._refuse(ws, reply, rid, "no scripts folder: gs was not started with --scripts",
                               result=None)
            return
        try:
            if mtype == "scripts_list":
                await self._send(ws, {"type": "scripts", "id": rid, "items": self.scripts.list()})
            elif mtype == "script_get":
                name = msg.get("name")
                await self._send(ws, {"type": "script", "id": rid, "name": name,
                                      "text": self.scripts.read(name)})
            else:
                if not commander:
                    raise _console.ConsoleError("not commander")
                name = msg.get("name")
                self.scripts.save(name, msg.get("text"))
                self._record("script", text=f"saved {name}", name=name, by=self._by(ws))
                await self._send(ws, {"type": "script_ack", "id": rid, "ok": True, "text": f"saved {name}"})
                self._broadcast({"type": "scripts", "items": self.scripts.list()})
        except _console.ConsoleError as exc:
            await self._refuse(ws, reply, rid, str(exc), result=None)

    def _history_message(self) -> dict[str, Any]:
        """The run so far, for a console that has just connected. It is crew
        until it claims, so in a drill its frames are the crew's."""
        history = self._track.message()
        if self.practice.enabled:
            history["frames"] = [{k: v for k, v in f.items() if k not in SIM_TRUTH_KEYS}
                                 for f in history["frames"]]
        return history

    async def _serve(self) -> None:
        self._loop = asyncio.get_running_loop()

        async def handler(ws: Any) -> None:
            # Where the aircraft has been, the fence and mission it holds and
            # where it is in it, before where it is now: a late page draws them all.
            if not self.replaying:
                held, seq = self._last_mission, self._mission_seq
                first = [self._history_message(), self._last_fence, held,
                         {"type": "mission_current", "seq": seq} if held is not None and seq is not None else None]
                for msg in first:
                    if msg is not None:
                        await self._send(ws, msg)
            await self._send_drill_to(ws)       # a console that has just connected is crew until it claims
            # The command log so far and every line after it: copied and
            # registered with no await between, so no cmd_log falls in a gap.
            cmd_history = {"type": "cmd_history", "items": list(self._cmd_ring)}
            self._clients.add(ws)
            await self._send(ws, cmd_history)
            peer = _peer(ws)
            self._record("console", text=f"console connected from {peer}", peer=peer,
                         clients=len(self._clients))
            try:
                async for raw in ws:
                    try:
                        await self._on_ws_message(ws, raw)
                    except Exception as exc:
                        # One malformed message must not close the socket, and
                        # with it silently drop this client's command authority.
                        print(f"[gs] bad ws message ignored: {exc!r}")
                        # Answered under its own id, so the asker hears it and a
                        # write's log line closes instead of holding the id.
                        rid, mtype = _request_of(raw)
                        await self._refuse(ws, "param_ack" if mtype == "param_set" else "ack", rid,
                                           f"bad message: {exc}")
                        if isinstance(rid, str) and self._cmd_owner.get(rid) is ws:
                            self._cmd_meta.pop(rid, None)
                            self._cmd_owner.pop(rid, None)
            except Exception:
                pass  # connection dropped; cleaned up below
            finally:
                self._clients.discard(ws)
                self._names.pop(ws, None)
                self._record("console", text=f"console disconnected ({peer})", peer=peer,
                             clients=len(self._clients))
                if self._commander is ws:
                    self._commander = None
                    self._record("commander", text=f"command released: the commander's console "
                                                   f"({peer}) disconnected", peer=None)

        if self.relay is not None:
            self._spawn(self.relay.run())
        try:
            # A short ping cycle: a commander tab that vanishes without a FIN
            # releases authority in ~10 s, not websockets' default 40 s.
            server_cm = websockets.serve(handler, self.ws_host, self.ws_port,
                                         ping_interval=5, ping_timeout=5)
            await server_cm.__aenter__()
        except OSError as exc:
            raise SystemExit(
                f"[gs] cannot serve on {self.ws_host}:{self.ws_port} ({exc}).\n"
                f"      Another gs is probably already running — stop it, or pass "
                f"--ws-port to run a second one."
            ) from None
        try:
            print(f"[gs] websocket serving on ws://{self.ws_host}:{self.ws_port}")
            if not self.command_token:
                print("[gs] NO COMMAND TOKEN SET — anyone who can reach this "
                      "port can take command and arm the vehicle. Set "
                      "GS_COMMAND_TOKEN (or --command-token) to require one.")
            interval = 1.0 / BROADCAST_HZ
            while True:
                await asyncio.sleep(interval)
                self.watchdog.beat("ws")
                try:
                    self._service_host()
                    self._broadcast_tick()
                    self._service_practice()
                except Exception as exc:
                    # This loop IS the daemon: lose the tick, keep the daemon.
                    self.broadcast_errors += 1
                    if self.broadcast_errors == 1 or self.broadcast_errors % 1000 == 0:
                        print(f"[gs] telemetry tick raised {exc!r} "
                              f"({self.broadcast_errors} so far); continuing")
        finally:
            await server_cm.__aexit__(None, None, None)

    def _service_host(self) -> None:
        """Every HOST_SAMPLE_MS: sample the hub, and tell operators what began."""
        mono = _mono_ms()
        if mono - self._host_at < HOST_SAMPLE_MS:
            return
        self._host_at = mono
        self.host = _host.sample(str(self.flight_log.dir) if self.flight_log else None)
        for text in self._host_watch.alerts(self.host):
            self._say(4, text)

    def _frame(self, mono: int | None = None, wall: int | None = None) -> dict[str, Any]:
        """One telemetry frame. Two clocks: `mono` for freshness (it cannot
        step), `wall` for the timestamp a person and a log read."""
        mono, wall = mono or _mono_ms(), wall or _now_ms()
        with self._lock:
            mav_at, json_at = self.last_mav_at, self.last_json_at
            frame = dict(self.latest)
            src_at = dict(self._src_at)
        # A NaN reading is sent as null. Clearing the top level here spares
        # nearly every frame the failed encode and the walk that dumps() falls back to.
        for k in [k for k, v in frame.items() if v != v]:
            frame[k] = None
        # A MAVLink vehicle, once seen, is the sole authority on link health;
        # only a feed-only run falls back to the feed.
        last = mav_at if mav_at else json_at
        state = self._link_state(mono, last)
        frame["type"] = "telemetry"
        frame["vehicleSource"] = self.vehicle_source
        frame["t"] = wall
        frame["upMs"] = mono - _MONO_ORIGIN_MS      # the clock a CLIENT should difference
        frame["linkState"] = state
        frame["connected"] = (state == "alive")
        if self.replaying:
            frame["replay"] = True
        if self.practice.enabled:   # on every frame: the faults a late console sees may be planted
            frame["practice"] = True
        frame["dataAgeMs"] = (mono - last) if last else None
        if src_at:      # a group never seen is absent: "no estimate yet" is not "an old estimate"
            frame["ages"] = {g: mono - at for g, at in src_at.items()}
        return frame

    def _broadcast_tick(self) -> None:
        """One 25 Hz telemetry frame to every console and the relay."""
        mono, wall = _mono_ms(), _now_ms()
        frame = self._frame(mono, wall)
        state, age = frame["linkState"], frame["dataAgeMs"]
        if not self.replaying:
            self._track.add(frame)
        payload = dumps(frame)
        self._drop_slow_clients()
        if self.practice.enabled:
            # The crew's frame carries only what the aircraft could have sent.
            crew_payload = dumps({k: v for k, v in frame.items() if k not in SIM_TRUTH_KEYS})
            crew, boss = self._crew_and_boss()
            if crew:
                websockets.broadcast(crew, crew_payload)
            if boss is not None:
                websockets.broadcast([boss], payload)
        else:
            crew_payload = payload
            if self._clients:
                websockets.broadcast(self._clients, payload)
        if self.relay is not None:
            self.relay.offer(crew_payload, "telemetry")
        if state != self._last_link_state:
            # In the daemon's own log too: it is what `commandant logs` shows.
            print(f"[gs] link {self._last_link_state} -> {state}"
                  + ("" if state == "alive" or age is None else f" (no vehicle data for {age / 1000:.0f}s)"))
            # lastMsgMs is a wall-clock figure: convert the monotonic watermark back.
            link = dumps({"type": "link", "state": state, "lastMsgMs": wall - age if age is not None else 0})
            if self._clients:
                websockets.broadcast(self._clients, link)
            if self.relay is not None:
                self.relay.offer(link, "link")
        self._last_link_state = state   # tracked with no clients too, so the next connect is correct

    def run_replay(self, path: str, speed: float = 1.0, loop: bool = False) -> None:
        """Serve a recorded flight instead of a live link. No MAVLink or JSON
        socket is opened, and nothing is recorded: that would be our own echo."""
        from .replay import replay as _replay
        self.replaying = True
        self.flight_log = None
        threading.Thread(target=_replay, args=(self, path, speed, loop), daemon=True).start()
        asyncio.run(self._serve())

    def run(self) -> None:
        feed = self.vehicle_source == "feed"
        if feed and self.mavlink_endpoint:
            raise ValueError("--vehicle feed opens no MAVLink link, and --mavlink "
                             f"{self.mavlink_endpoint} was given too: remove one")
        if not feed and not self.mavlink_endpoint:
            raise ValueError(_endpoint.usage(self.mavlink_endpoint))
        if self.flight_log is not None:
            self.flight_log.start()
        on = (f"the simulator's JSON feed (udp:{self.json_port}), with no MAVLink vehicle"
              if feed else self.mavlink_endpoint)
        self._record("session", text=f"gs {__version__} started on {on}",
                     vehicle=self.vehicle_source, endpoint=self.mavlink_endpoint,
                     mppts=list(self.mppts), version=__version__, practice=self.practice.enabled)
        if not feed:
            threading.Thread(target=self._mav_loop, daemon=True).start()
        threading.Thread(target=self._json_loop, daemon=True).start()
        self.watchdog.start()
        try:
            asyncio.run(self._serve())
        finally:
            if self.flight_log is not None:
                self.flight_log.stop()      # the tail of a log is usually the interesting part
