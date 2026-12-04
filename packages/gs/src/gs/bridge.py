"""MAVLink + JSON -> WebSocket telemetry bridge (Phase 0).

Faithful Python/pymavlink port of the TypeScript bridge that previously ran
inside the Next server (console/src/lib/bridge/bridge.ts). Browsers can't open
raw UDP, so this attaches to PX4's GCS MAVLink stream (via mavlink-router) and
re-serves a decoded JSON telemetry frame over a WebSocket the Cesium UI reads.
It is blind to whether PX4 is driven by the sim or a real airframe -- that is
what makes "sim == real aircraft" hold.

    PX4 ──MAVLink/UDP──► [gs] ──JSON/WS:8790──► console (Cesium)
         flightlink JSON/UDP:14555 ─┘  (the sim's power model and scene: FEED_KEYS)

The emitted frame shape is identical to the old bridge so the console needs no
change beyond no longer starting its own in-process bridge.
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
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import websockets

# PX4 speaks MAVLink 2; ACTUATOR_OUTPUT_STATUS (375), WIND_COV (231) and other
# v2-only messages are absent from pymavlink's default v1.0 dialect.
#
# Setting MAVLINK20 only works if nothing has imported mavutil yet, because
# mavutil binds `mavutil.mavlink` to a dialect module at ITS import time. Any
# consumer that imports pymavlink before gs -- the rehearsal gateway pulling in
# AircraftSim, a test module, an interactive session -- silently leaves us on
# the v1 dialect, and then every v2-only message vanishes: the actuator PWMs,
# the EKF wind estimate. Nothing errors; the fields are simply never populated,
# which is the hardest kind of failure to attribute. So: set the flag, then
# rebind the dialect explicitly, which is order-independent.
os.environ.setdefault("MAVLINK20", "1")
from pymavlink import mavutil  # noqa: E402

from . import __version__  # noqa: E402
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

BROADCAST_HZ = 25
STALE_MS = 2000          # no traffic for this long => link no longer "alive" (-> stale)
LOST_MS = 5000           # no traffic for this long => link "lost"
REBOOT_GAP_MS = 5000     # a backward time_boot_ms jump bigger than this = PX4 reboot
# time_boot_ms is uint32 MILLISECONDS, so the vehicle's uptime counter wraps at
# 49.7 days. For a solar aircraft meant to stay up for days to weeks that is a
# flight event, not a theoretical one -- and at the wrap the counter jumps from
# ~2^32 to near zero, which is indistinguishable from a reboot unless the
# previous value is taken into account. Calling it a reboot would abandon every
# in-flight handshake and tell the console to throw away its param cache, with a
# warning saying the aircraft restarted, 49.7 days into a healthy flight.
BOOT_MS_WRAP = 2 ** 32
BOOT_WRAP_MARGIN_MS = 60_000   # "near" either end of the counter
# A backward uptime jump is either a REORDERED frame or a REBOOT, and the old
# rule -- "a gap of at least REBOOT_GAP_MS is a reboot, anything smaller is a
# reorder" -- gets it wrong whenever the vehicle reboots within 5 s of its last
# report. MEASURED: up 1.6 s and restarting at 0.2 s gives a 1.4 s gap, so every
# post-reboot frame is dropped as reordered, `_last_pos_boot_ms` never advances,
# and the position freezes PERMANENTLY while heartbeats keep linkState green --
# the stale-aircraft-shown-as-live failure again. It takes a bench power-cycle or
# a HITL restart to hit, which is to say it happens constantly.
#
# Below REBOOT_GAP_MS the two are told apart by two further signals, because one
# frame is not enough to decide:
#   * a reorder moves the clock back by a fraction of the uptime (frames in
#     flight), while a reboot takes it back to near zero -- so a candidate must
#     have lost more than half of it;
#   * a reorder is a blip in an otherwise ascending stream, while after a reboot
#     the stream ASCENDS FROM THE NEW LOW VALUE. So a candidate is dropped and
#     remembered, and confirmed only when the next frame continues from it.
BOOT_REBOOT_RATIO = 2          # candidate must be < last/2 to be a reboot at all
# ...and the vehicle must have been up at least this long for a backward jump to
# be a reboot candidate at all.
#
# Without this the discriminator is far too permissive in the first seconds of a
# vehicle's life, because every test it applies is trivially satisfied there:
# 200 ms against 600 ms "loses more than half the uptime", and any later frame
# "ascends from the suspect". So ordinary jitter -- two interleaved clocks, or
# UDP frames arriving out of order on loopback -- reads as a reboot. MEASURED in
# the browser end-to-end test: reboots declared at uptimes 200, 400 and 600 ms,
# immediately after the vehicle locked, which then tripped the shared-sysid storm
# warning and left the console believing it did not know the vehicle's mission.
#
# Below the floor the frame is simply dropped as a reorder, which costs nothing:
# a vehicle that really did restart two seconds in has nothing worth
# invalidating yet, and `_last_pos_boot_ms` catches up on the next frame either
# way.
BOOT_REBOOT_MIN_UPTIME_MS = 5_000
# A vehicle cannot reboot repeatedly in a few seconds, so a RUN of reboot
# conclusions is not a vehicle rebooting -- it is TWO SOURCES sharing a sysid,
# each with its own uptime clock, and gs reading the alternation as a clock that
# keeps restarting. MEASURED: two stand-ins at sysid 1 with both clocks
# ascending produced 40 `vehicle_reboot` events from 80 frames and zero genuine
# reboots. Each one aborts every in-flight command, param set and mission
# handshake and tells the console to discard its parameter table, so at that rate
# nothing completes and the console is unusable.
#
# This happens for real: two flight controllers at the factory MAV_SYS_ID on one
# bench, or mavlink-router merging two streams. It is a misconfiguration gs
# cannot fix, and therefore one it has to NAME -- an operator can act on "two
# vehicles are claiming sysid 1", and cannot act on a console that keeps
# clearing itself.
POS_PEERS_MAX = 16       # distinct senders remembered for the storm report
REBOOT_STORM_WINDOW_MS = 10_000
REBOOT_STORM_MAX = 3
# What a refusal in the event log is matched against: the last requests' ids.
ASKED_MAX = 256
ASKED_TEXT_MAX = 80

# The commanded-path overlay (targetLat/Lon/Alt) is PX4's POSITION_TARGET_GLOBAL_INT
# and nothing else (see FEED_KEYS). The sim's feed carried a target too, and the
# two took turns on a 2 s timer: the feed projects the setpoint about ITS OWN
# home (AircraftSim systems/flightlink.py) while the position on screen is PX4's
# about PX4's origin, which put the orange path a constant 2310 m from the
# aircraft whenever the feed had the turn.
TARGET_STALE_MS = 3000        # re-request msg 87 once the setpoint stream goes quiet

# `dataAgeMs` says how old the newest VEHICLE data is, which is the right answer
# for "is the aircraft still talking". It is not the right answer for "is this
# number still true", because the fields in a frame come from different messages
# arriving at different rates -- and three of them are messages gs had to ASK
# for, which a rebooted or reconfigured autopilot simply stops sending.
#
# When a stream stops, its last value stays in `latest` and is re-broadcast in
# every frame from then on, indistinguishable from a live reading. So an airspeed
# sensor failure takes EKF2's wind estimate with it and the operator keeps being
# shown the last wind the aircraft ever saw, as the current wind, indefinitely.
# For an aircraft whose whole job is staying up on wind and sun, that is the
# worst reading on the panel to be quietly wrong.
#
# So each message group carries its own age. The groups are by MESSAGE, because
# that is what actually stops: fields that arrive together go stale together.
_AGE_GROUPS = {
    "GLOBAL_POSITION_INT": "position",
    "ATTITUDE": "attitude",
    "HIGHRES_IMU": "imu",
    "VFR_HUD": "airdata",
    "WIND_COV": "wind",
    "GPS_RAW_INT": "gps",
    "BATTERY_STATUS": "battery",
    "ACTUATOR_OUTPUT_STATUS": "actuators",
    "HIL_ACTUATOR_CONTROLS": "actuators",   # HITL: the simulated outputs
    "SYS_STATUS": "health",
    "EKF_STATUS_REPORT": "ekf",
    "ESTIMATOR_STATUS": "ekf",      # PX4's name for the same report
    "EXTENDED_SYS_STATE": "landed",
    "HOME_POSITION": "home",
}

# EXTENDED_SYS_STATE.landed_state, named. 0 (undefined) is absent, not a guess.
# gs ignored this message although PX4 streams it on the GCS link, so neither gs
# nor the console could say whether the aircraft was in the air: a rehearsal
# that guessed from relative altitude read EKF drift on the runway as flight.
GPS_SATS_UNKNOWN = 255      # GPS_RAW_INT.satellites_visible: UINT8_MAX = not known
_LANDED_STATES = {1: "on_ground", 2: "in_air", 3: "takeoff", 4: "landing"}

# Command TX: who we address, and the retry policy for COMMAND_ACK tracking.
# 1/1 is the PX4 default; gs locks onto the real ids from the first autopilot
# heartbeat it sees (see Bridge._vehicle) so a vehicle with MAV_SYS_ID != 1 works.
TARGET_SYSTEM = 1        # PX4 autopilot
TARGET_COMPONENT = 1
GCS_SYSTEM = 255         # our own MAVLink identity on the wire (QGC convention)
GCS_COMPONENT = 190      # MAV_COMP_ID_MISSIONPLANNER
CMD_MAX_TRIES = 3        # total COMMAND_LONG sends before giving up
CMD_RETRY_MS = 1000      # re-send cadence while awaiting COMMAND_ACK
CMD_IN_PROGRESS_MS = 15000  # after a MAV_RESULT_IN_PROGRESS, wait this long for the final ack
# After a command times out its ACKs can still arrive (a saturated radio). For
# this long they are owed echoes: never a verdict on the next command of that
# number, and the first is told to the operator, whose console said "timeout"
# about a vehicle that may well have acted.
LATE_ACK_WINDOW_MS = 10000
# A mode command's ACK is not its verdict. MEASURED against PX4 1.16 SITL:
# DO_SET_MODE to AUTO.MISSION with an unflyable plan ACKs MAV_RESULT_ACCEPTED,
# then commander says "Switching to Mission is currently not available" and the
# vehicle stays in AUTO.LOITER -- while gs told the console "accepted". The
# verdict is the mode the vehicle then reports. HEARTBEAT is 1 Hz on a fat pipe
# and slower on a rate-capped radio, hence the margin.
MODE_VERIFY_MS = 5000
# How often the hub samples its own health (host.py): a few sysfs reads.
HOST_SAMPLE_MS = 5000

# Transport resilience: reopen the link after an open failure or a run of recv
# errors (serial unplugged, TCP peer gone) instead of letting the mav thread die.
LINK_REOPEN_MIN_S = 1.0
LINK_REOPEN_MAX_S = 10.0
LINK_RECV_ERRORS_BEFORE_REOPEN = 5
# A serial write with no timeout blocks until the peer reads. MEASURED on a pty
# nobody reads: pymavlink's write (pyserial, write_timeout=None) stopped for
# good after 15 heartbeats, freezing the mav thread -- no GCS heartbeat to PX4,
# no telemetry, no reopen. 2 s is ~3x the time a 57600 radio takes to drain a
# full 4 KiB tty buffer, so a write that waits that long is a stuck peer, not a
# slow one. pymavlink turns the timeout into a -1 return; after a few in a row
# the link is reopened like any other dead one.
SERIAL_WRITE_TIMEOUT_S = 2.0
LINK_WRITE_FAILURES_BEFORE_REOPEN = 3

# Param sync (Phase 2). The PARAM protocol is hand-rolled on the mav thread.
PARAM_PROGRESS_EVERY = 25    # emit a param_progress at most this often (by count)
PARAM_GAP_QUIET_MS = 1500    # after the list stream goes quiet, re-request missing idx
PARAM_SET_TIMEOUT_MS = 2000  # await the echoed PARAM_VALUE after a PARAM_SET
PARAM_SET_MAX_TRIES = 3
PARAM_GAP_MAX_SWEEPS = 10    # give up a refresh after this many fruitless gap sweeps
# Gap reads per quiet sweep on a fat pipe (a radio takes the paced path). It was
# 20, and each sweep waits PARAM_GAP_QUIET_MS after its own replies, so the
# refill ran at a fixed 13 params/s whatever the link. MEASURED against PX4
# SITL with gs up before PX4 booted -- the field order, hub first -- PX4
# answered the list with a fragment and the rest took 72 s instead of 0.8 s.
PARAM_GAP_READS = 200
PARAM_BATCH_MS = 50          # coalesce streamed PARAM_VALUEs into one WS `params` message
PARAM_BATCH_MAX = 64

# A full PX4 param set is ~1000 values. PARAM_REQUEST_LIST makes the autopilot
# send all of them as fast as the link will carry, which on localhost is free
# and on a radio is the whole link for ten seconds. MEASURED on a 3.4 kB/s /
# 120 ms SiK link with a 400-param set: an `arm` issued one second into a
# refresh took 3.02 s and came back ok=False -- it exhausted
# CMD_MAX_TRIES x CMD_RETRY_MS and reported `timeout` while the link was
# perfectly healthy. On localhost UDP the same sequence acks in 0.09 s, which is
# why this never showed: the contention is invisible at 1 MB/s.
#
# So on a narrow link gs does not ask for the flood. It walks the indices with
# PARAM_REQUEST_READ at a rate it chooses, leaving the rest of the link for
# flight. For 1000 params on that radio the trade is 10.7 s using 100 % of the
# link (and commands failing) against 35.7 s using 30 % (and commands working),
# which for a ground station is not a close call.
PARAM_PACED_BELOW_BPS = 20_000   # narrower than this => pace, don't flood
# How long a client that is NOT the commander must wait between full parameter
# walks. A walk costs ~10 s of 30% of a 57600 link, which is fine occasionally
# and is a standing tax if anyone may re-trigger it on completion. The commander
# is exempt: after a vehicle reboot every parameter is stale and re-reading at
# once is the right thing to do.
PARAM_REFRESH_COOLDOWN_MS = 60_000
# The same tax, on the mission/fence/rally planes. All three share gs's single
# `_mission` slot, and a pull holds it for up to MISSION_OP_TIMEOUT_MS *
# MISSION_MAX_TRIES (~4.5 s) against a vehicle that does not answer -- so a
# client looping pulls holds it permanently and the operator's geofence upload
# is refused "busy" for as long as that lasts. Pulls were open to any client
# with no commander gate and no cooldown, which is the same hole the parameter
# walk above was given a cooldown for. The commander is exempt for the same
# reason: re-reading the plan it just changed is the correct response.
PLAN_PULL_COOLDOWN_MS = 10_000
# A console whose unsent backlog passes this is closed. See _drop_slow_clients:
# `websockets.broadcast` has no backpressure, so the backlog is the daemon's
# own memory. Well past the ~10 s of 25 Hz telemetry the 5 s ping cycle already
# allows, because dropping a console costs the operator command authority.
CLIENT_BACKLOG_MAX_BYTES = 512 * 1024
# STATUSTEXT carries 50 characters; longer messages arrive as several chunks
# sharing an `id` and numbered by `chunk_seq`. See _on_statustext.
STATUSTEXT_CHUNK = 50
# A run is flushed once it goes quiet, so a lost final chunk delays a message
# instead of losing it. PX4 emits a run back-to-back, so this is generous.
STATUSTEXT_RUN_TIMEOUT_MS = 2_000
# A sender that never terminates a run must not grow memory. 20 chunks is 1000
# characters, far past anything PX4 sends.
STATUSTEXT_MAX_CHUNKS = 20
# Re-asking for a stream that never comes: start at a second, double, stop at a
# minute. See _request_message for what this costs on a radio when it does not
# back off at all.
STREAM_REQ_MIN_MS = 1_000
STREAM_REQ_MAX_MS = 60_000
# A requested stream that has not arrived for this long is asked for again
# (subject to the backoff above). Long enough that a 1 Hz stream is not nagged,
# short enough that a rebooted vehicle is back within a few heartbeats.
STREAM_STALE_MS = 5_000
# Parameter TYPES remembered from PARAM_VALUE, so a write cannot be dropped for
# a type mismatch. PX4 has ~720; the cap is for a vehicle that invents names.
PARAM_TYPES_MAX = 4_000
PARAM_LINK_SHARE = 0.30          # of the link a paced refresh may use
PARAM_READ_BURST = 8             # max reads issued in one service tick
PARAM_READ_RETRY_MS = 3000       # re-request an index that never answered
PARAM_PACED_STALL_MS = 15000     # no new value for this long => give up

DEFAULT_SERIAL_BAUD = 57600  # typical SiK/telemetry-radio rate on the real hub

# --- GCS heartbeat (H1) -----------------------------------------------------
# PX4 decides whether a ground station is connected by RECEIVING heartbeats from
# one: MavlinkReceiver::handle_message_heartbeat sets telemetry_status
# .heartbeat_type_gcs, and commander's data_link_check() watches it. A GCS that
# only listens is, to PX4, a GCS that was never there.
#
# What follows from that, checked against the PX4 parameter metadata this repo
# already bundles (console/public/px4-params.json) rather than assumed:
#   COM_DL_LOSS_T  default 10   -- the threshold exists precisely for this
#   NAV_DLL_ACT    default 0    -- "Disabled"
# So on a STOCK airframe the consequence is the commander reporting the data
# link lost while the operator sits there watching telemetry flow: wrong, and
# visible, but not an automatic failsafe. Set NAV_DLL_ACT to any of its other
# values (Hold / Return / Land / Terminate) -- which is a configuration a BVLOS
# operator may well choose -- and the failsafe does run, on a healthy link.
#
# Either way a GCS that never heartbeats is lying to the autopilot about its own
# presence, and every real one (QGC, MAVProxy, MP) emits 1 Hz. So do we.
GCS_HEARTBEAT_MS = 1000

# --- Link budget (H2) -------------------------------------------------------
# On top of PX4's own GCS stream, gs asks for three messages PX4 does not send
# by default. The rate used to be a hardcoded 25 Hz, which is free on localhost
# UDP and ruinous on a radio: MEASURED, those three requests alone come to
# 6675 B/s, i.e. 133 % of a 57600 SiK link's usable goodput, before PX4's own
# ~1.2 kB/s stream. The link saturates and the radio drops frames -- and what
# gets dropped is COMMAND_LONG and STATUSTEXT, the two things a GCS exists for.
# So the rate is derived from what the transport can actually carry.
SERIAL_GOODPUT_FRACTION = 0.6   # of baud/10: SiK's share after framing/ECC/duty
NET_BUDGET_BPS = 1_000_000.0    # UDP/TCP (SITL, HITL, hub WiFi): effectively free
EXTRA_STREAM_SHARE = 0.25       # of the link gs may spend on its own extra streams
MAVLINK2_OVERHEAD = 12          # bytes of framing per message
REQUEST_HZ_MAX = 25.0
REQUEST_HZ_MIN = 1.0

_NAN = float("nan")


def open_connection(endpoint: str, baud: int = DEFAULT_SERIAL_BAUD) -> Any:
    """Open a MAVLink link across any transport. udpin/udpout/udp/tcp pass
    straight to pymavlink; a `serial:<device>[:<baud>]` endpoint (or a bare device
    path) opens a serial port — this is the plane↔hub radio leg. One seam so the rest of the daemon is transport-agnostic."""
    if endpoint.startswith("serial:"):
        parts = endpoint.split(":")
        device = parts[1]
        rate = int(parts[2]) if len(parts) > 2 and parts[2] else baud
        return _bounded_writes(mavutil.mavlink_connection(device, baud=rate, **_GCS_ID))
    # Bare device path (no udp/tcp scheme) -> serial too, at the fallback baud.
    if "://" not in endpoint and ":" not in endpoint.split("/")[-1] and (
            endpoint.startswith("/dev/") or endpoint.upper().startswith("COM")):
        return _bounded_writes(mavutil.mavlink_connection(endpoint, baud=baud, **_GCS_ID))
    return mavutil.mavlink_connection(endpoint, **_GCS_ID)


def _bounded_writes(conn: Any) -> Any:
    """A serial link whose writes give up (SERIAL_WRITE_TIMEOUT_S), and that no
    other process can open the same way: pyserial's `exclusive` takes a lock on
    the port, and raises here when another process already has it. The holder
    check (endpoint.py) cannot see every process; this is the second fence."""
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


_GCS_ID = {"source_system": GCS_SYSTEM, "source_component": GCS_COMPONENT}


# A USB CDC-ACM device -- which is what a flight controller plugged into a
# laptop is, on the bench and in HITL -- ignores the baud rate entirely. Line
# coding is a no-op over USB: both ends accept whatever number is set and move
# data at bus speed, megabytes per second.
#
# Treating the number as real is not a small error. MEASURED on the pre-fix
# code: `/dev/tty.usbmodem14201` (the macOS name) fell
# through to the 57600 default and came out at 3456 B/s -- the same budget as a
# SiK radio -- so gs asked for 1.9 Hz actuator output and switched the param
# fetch to the paced walk. On the link where everything should be at full rate,
# the bench and HITL sessions got radio behaviour.
#
# The distinction is the device class, not the name's prefix: ttyACM/usbmodem
# are CDC-ACM, while ttyUSB/usbserial are real UARTs behind an FTDI or CP210x
# bridge, and ttyAMA/ttyS are the SoC's own UART -- which on a Pi hub is exactly
# where the telemetry radio lives, so those must stay rate-limited.
_CDC_ACM_HINTS = ("ttyacm", "usbmodem")


def _is_usb_cdc(device: str) -> bool:
    # By the node a link resolves to, too: a by-id name says
    # "usb-Holybro_Pixhawk6X_...-if00", which hints at nothing, and a Pixhawk
    # pinned that way got a 57600 radio's budget.
    for name in (device, os.path.realpath(device)):
        low = name.lower()
        if any(h in low for h in _CDC_ACM_HINTS):
            return True
    return False


def link_budget_bps(endpoint: str, baud: int = DEFAULT_SERIAL_BAUD) -> float:
    """Usable goodput of a MAVLink endpoint, bytes/sec. A real UART is the
    constraint (a telemetry radio); IP and USB CDC-ACM are treated as free."""
    if endpoint.startswith("serial:"):
        parts = endpoint.split(":")
        device = parts[1] if len(parts) > 1 else ""
        rate = int(parts[2]) if len(parts) > 2 and parts[2] else baud
    elif "://" not in endpoint and (endpoint.startswith("/dev/")
                                    or endpoint.upper().startswith("COM")):
        device, rate = endpoint, baud
    else:
        return NET_BUDGET_BPS
    if _is_usb_cdc(device):
        return NET_BUDGET_BPS        # the baud is a fiction; see _CDC_ACM_HINTS
    return (rate / 10.0) * SERIAL_GOODPUT_FRACTION   # 8N1 => 10 bits per byte


def message_bytes(msg_id: int) -> int:
    """On-the-wire size of a message id, from pymavlink's own definitions."""
    cls = mavutil.mavlink.mavlink_map.get(msg_id)
    size = getattr(getattr(cls, "unpacker", None), "size", 0) or 64
    return size + MAVLINK2_OVERHEAD


def param_read_hz(budget_bps: float) -> float:
    """Params per second a paced refresh may request, from the link budget."""
    pv = message_bytes(mavutil.mavlink.MAVLINK_MSG_ID_PARAM_VALUE)
    # Each param costs a request out and a value back; the value dominates and
    # the request shares the much quieter uplink, so budget on the value.
    return max(1.0, (budget_bps * PARAM_LINK_SHARE) / pv)


def budgeted_hz(budget_bps: float, msg_id: int, shares: int = 1) -> float:
    """Highest rate we may ask for a message, given the link and how many extra
    streams share gs's slice of it. Clamped to a sane [1, 25] Hz."""
    allowance = (budget_bps * EXTRA_STREAM_SHARE) / max(1, shares)
    hz = allowance / message_bytes(msg_id)
    return max(REQUEST_HZ_MIN, min(REQUEST_HZ_MAX, hz))

# POSITION_TARGET_GLOBAL_INT is only interpretable as lat/lon in these frames.
_GLOBAL_FRAMES = frozenset({
    mavutil.mavlink.MAV_FRAME_GLOBAL,                      # 0
    mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT,         # 3
    mavutil.mavlink.MAV_FRAME_GLOBAL_INT,                  # 5
    mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,     # 6
    mavutil.mavlink.MAV_FRAME_GLOBAL_TERRAIN_ALT,          # 10
    mavutil.mavlink.MAV_FRAME_GLOBAL_TERRAIN_ALT_INT,      # 11
})
# What `targetAlt` is measured from, by the setpoint's frame (`targetAltFrame`).
# The number was passed through alone: 120 could be 120 m above sea level or
# 120 m above home, and nothing in the frame said which.
_ALT_FRAME = {0: "amsl", 5: "amsl", 3: "home", 6: "home", 10: "terrain", 11: "terrain"}
# type_mask bits 0/1 = X/Y position IGNORE. Either set means there is no position
# setpoint in this message, whatever lat_int/lon_int happen to contain.
_POS_IGNORE_BITS = 0b11

# PX4 message ids not in the default GCS stream; we request them QGC-style.
MSG_ACTUATOR_OUTPUT_STATUS = mavutil.mavlink.MAVLINK_MSG_ID_ACTUATOR_OUTPUT_STATUS  # 375
MSG_POSITION_TARGET_GLOBAL_INT = mavutil.mavlink.MAVLINK_MSG_ID_POSITION_TARGET_GLOBAL_INT  # 87
MSG_WIND_COV = mavutil.mavlink.MAVLINK_MSG_ID_WIND_COV  # 231 — EKF wind estimate
# The IMU, for the load factor (its body-z specific force): the one structural
# number a ground station can watch live, on SITL, HITL and the aircraft alike.
# PX4's GCS stream does not carry it, and gs had switched it off where it did.
MSG_HIGHRES_IMU = mavutil.mavlink.MAVLINK_MSG_ID_HIGHRES_IMU  # 105
LOAD_FACTOR_HZ = 10.0   # plenty for a human; a fifth of PX4's rate on a fast link
# The extras gs asks for, by the type name a decoded message reports. Keyed by
# name rather than by msg.get_msgId() so that anything shaped like a message
# works here -- the id is a pymavlink implementation detail and the name is the
# thing the rest of this file already dispatches on.
# Messages real PX4 streams to a GCS by default that gs never reads, and that
# nothing else is known to want. MEASURED against the firmware over a fat pipe,
# quiet machine, a fresh PX4 for each run:
#   off: 286 msg/s, 3.41% of a core here (an estimated 17.1% of a Pi 4's)
#   on:  168 msg/s, 1.14%                                          (5.7%)
# 41% fewer messages, 67% less CPU, and ~10.9 kB/s of link.
#
# NOTE the trim is STICKY: PX4 holds a channel's stream settings until the
# vehicle reboots, so turning it back off with --keep-all-streams does not
# restore the streams on an already-running autopilot. Measuring one setting
# after the other without restarting PX4 in between reads as "no effect",
# which cost a confused measurement before this was understood.
# ATTITUDE_QUATERNION duplicates ATTITUDE, which gs does use; the other three
# are estimator and IMU detail for a simulator or a companion computer, not for
# a ground station.
#
# Trimming them is per-CHANNEL in PX4, so it changes what OUR link carries and
# nothing else: a companion on another channel keeps its streams. On a radio
# PX4 is already pacing itself and these mostly will not appear; the case this
# is for is USB and HITL, where bandwidth is free and the hub's CPU is not.
_TRIMMABLE = {
    "ATTITUDE_QUATERNION": mavutil.mavlink.MAVLINK_MSG_ID_ATTITUDE_QUATERNION,
    "ODOMETRY": mavutil.mavlink.MAVLINK_MSG_ID_ODOMETRY,
    # LOCAL_POSITION_NED is NOT here, though gs reads it no more than the
    # others. This airframe's own px4-rc.mavlink carries a deliberate
    #   mavlink stream -r 50 -s LOCAL_POSITION_NED -u $udp_gcs_port_local
    # and nobody now remembers what consumes it. SET_MESSAGE_INTERVAL is scoped
    # to the CHANNEL, not to the client that asked, so switching it off would
    # switch it off for every other tool on that link as well -- silently, and
    # from inside a ground station that has no business deciding what else on
    # the network needs. The CPU this costs is a known quantity; what the trim
    # would break is not, and that asymmetry decides it.
}

# HIGHRES_IMU fields_updated bit for zacc.
_IMU_ZACC = 1 << 2
# Load-factor smoothing per 10 Hz sample: ~0.3 s, enough to quiet the IMU's
# vibration while keeping a gust's or a pull-up's load.
LOAD_FACTOR_ALPHA = 0.3

_REQUESTED_IDS = {
    "HIGHRES_IMU": MSG_HIGHRES_IMU,
    "ACTUATOR_OUTPUT_STATUS": MSG_ACTUATOR_OUTPUT_STATUS,
    "POSITION_TARGET_GLOBAL_INT": MSG_POSITION_TARGET_GLOBAL_INT,
    "WIND_COV": MSG_WIND_COV,
}


def build_command(name: str, args: dict[str, Any]) -> tuple[int, list[float]]:
    """Map a WS command (see docs/ws-contract.md) to a (MAV_CMD, 7 params) pair.
    Shapes mirror AircraftSim/src/px4/mavlink_io.py exactly."""
    m = mavutil.mavlink
    if name in ("arm", "disarm"):
        force = bool(args.get("force", False))
        p1 = 1.0 if name == "arm" else 0.0
        return m.MAV_CMD_COMPONENT_ARM_DISARM, [p1, 21196.0 if force else 0.0, 0, 0, 0, 0, 0]
    if name == "set_mode":
        main = int(args.get("main", 0))
        sub = int(args.get("sub", 0))
        return m.MAV_CMD_DO_SET_MODE, [float(m.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED), main, sub, 0, 0, 0, 0]
    if name == "takeoff":
        alt = float(args.get("alt", 30.0))
        # A takeoff to zero or below is a takeoff into the ground. gs is the last
        # thing between a malformed request and an aircraft, so it refuses what
        # it can prove wrong rather than forwarding it and hoping PX4 objects.
        if not math.isfinite(alt) or alt <= 0:
            raise ValueError(f"takeoff needs a positive altitude, got {alt}")
        # Mirrors mavlink_io.takeoff: p1..p6 = 0/NaN, p7 = target alt.
        return m.MAV_CMD_NAV_TAKEOFF, [0, 0, 0, _NAN, _NAN, _NAN, alt]
    if name == "land":
        return m.MAV_CMD_NAV_LAND, [0, 0, 0, _NAN, _NAN, _NAN, 0]
    if name == "rtl":
        return m.MAV_CMD_NAV_RETURN_TO_LAUNCH, [0, 0, 0, 0, 0, 0, 0]
    if name == "hold":
        # PX4 enters loiter via a mode switch, not NAV_LOITER_UNLIM as a verb.
        return m.MAV_CMD_DO_SET_MODE, [float(m.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED), 4, 3, 0, 0, 0, 0]
    if name == "reposition":
        # "Fly to here". On fixed-wing PX4 this is loiter-at-point, not a goto.
        # p1 ground speed (-1 = default), p2 flags (1 = switch to guided),
        # p5/6/7 = lat/lon (deg)/alt. COMMAND_LONG carries lat/lon as float deg.
        lat = float(args.get("lat", _NAN))
        lon = float(args.get("lon", _NAN))
        alt = float(args.get("alt", _NAN))
        # "Fly to here" with no here. An omitted or non-finite coordinate used to
        # go out as a NaN position: a fly-to command with no destination, sent to
        # an aircraft, for PX4 to interpret however it does. A missing altitude
        # is fine and means "keep the current one"; a missing POSITION is not.
        if not (math.isfinite(lat) and math.isfinite(lon)):
            raise ValueError("reposition needs a finite lat and lon")
        if not -90.0 <= lat <= 90.0 or not -180.0 <= lon <= 180.0:
            raise ValueError(f"reposition lat/lon out of range: {lat}, {lon}")
        return m.MAV_CMD_DO_REPOSITION, [-1, 1, 0, _NAN, lat, lon, alt]
    if name == "set_message_interval":
        # Stream control. The console speaks Hz, because that is the number an
        # operator picks; PX4 wants a period in microseconds, and -1 is how
        # "stop sending this" is spelled -- which is what a rate of 0 means.
        #
        # This is a COMMAND, not a display preference, and that is the whole
        # point of it living here: routed through the normal command path it
        # gets retries, COMMAND_ACK matching and a timeout, so a rate PX4
        # refuses or does not support says so instead of vanishing.
        raw_id = args.get("msgId")
        if isinstance(raw_id, bool) or raw_id is None:
            raise ValueError("set_message_interval needs an integer msgId")
        try:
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
        interval_us = -1.0 if hz <= 0 else 1e6 / hz
        return m.MAV_CMD_SET_MESSAGE_INTERVAL, [float(msg_id), interval_us, 0, 0, 0, 0, 0]
    raise ValueError(f"unknown command '{name}'")


# PX4 encodes integer params BYTE-WISE into PARAM_VALUE.param_value (the
# MAV_PROTOCOL_CAPABILITY_PARAM_ENCODE_BYTEWISE convention): the int32's bytes are
# memcpy'd into the float field. pymavlink hands us that float, so an INT32 of 1
# arrives as 1.4e-45. Decode/encode through the bit pattern for integer types.
_INT_PTYPES = {
    mavutil.mavlink.MAV_PARAM_TYPE_UINT8, mavutil.mavlink.MAV_PARAM_TYPE_INT8,
    mavutil.mavlink.MAV_PARAM_TYPE_UINT16, mavutil.mavlink.MAV_PARAM_TYPE_INT16,
    mavutil.mavlink.MAV_PARAM_TYPE_UINT32, mavutil.mavlink.MAV_PARAM_TYPE_INT32,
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


_RESULT_TEXT = {
    0: "accepted", 1: "temporarily rejected", 2: "denied",
    3: "unsupported", 4: "failed", 5: "in progress", 6: "cancelled",
}


def result_text(result: int) -> str:
    return _RESULT_TEXT.get(result, f"result {result}")


# --- Mission protocol (Phase 4) ----------------------------------------------
MAV_MISSION_TYPE_MISSION = mavutil.mavlink.MAV_MISSION_TYPE_MISSION
MAV_MISSION_TYPE_FENCE = mavutil.mavlink.MAV_MISSION_TYPE_FENCE
MAV_MISSION_TYPE_RALLY = mavutil.mavlink.MAV_MISSION_TYPE_RALLY
MISSION_OP_TIMEOUT_MS = 1500   # no handshake progress -> retry the kickoff
MISSION_MAX_TRIES = 3

_KIND_TO_CMD = {
    "takeoff": mavutil.mavlink.MAV_CMD_NAV_TAKEOFF,
    "waypoint": mavutil.mavlink.MAV_CMD_NAV_WAYPOINT,
    "loiter_unlim": mavutil.mavlink.MAV_CMD_NAV_LOITER_UNLIM,
    "loiter_time": mavutil.mavlink.MAV_CMD_NAV_LOITER_TIME,
    "loiter_turns": mavutil.mavlink.MAV_CMD_NAV_LOITER_TURNS,
    "loiter_to_alt": mavutil.mavlink.MAV_CMD_NAV_LOITER_TO_ALT,
    "change_speed": mavutil.mavlink.MAV_CMD_DO_CHANGE_SPEED,
    "rtl": mavutil.mavlink.MAV_CMD_NAV_RETURN_TO_LAUNCH,
    "land": mavutil.mavlink.MAV_CMD_NAV_LAND,
    # Geofence + rally (uploaded on the FENCE / RALLY mission_type planes).
    "fence_inclusion": mavutil.mavlink.MAV_CMD_NAV_FENCE_POLYGON_VERTEX_INCLUSION,
    "fence_exclusion": mavutil.mavlink.MAV_CMD_NAV_FENCE_POLYGON_VERTEX_EXCLUSION,
    "fence_circle_inclusion": mavutil.mavlink.MAV_CMD_NAV_FENCE_CIRCLE_INCLUSION,
    "fence_circle_exclusion": mavutil.mavlink.MAV_CMD_NAV_FENCE_CIRCLE_EXCLUSION,
    "rally": mavutil.mavlink.MAV_CMD_NAV_RALLY_POINT,
}
_CMD_TO_KIND = {v: k for k, v in _KIND_TO_CMD.items()}

_FENCE_POLY_KINDS = ("fence_inclusion", "fence_exclusion")
_FENCE_CIRCLE_KINDS = ("fence_circle_inclusion", "fence_circle_exclusion")
# Kinds that are a command, not a place: no lat/lon/alt, MAV_FRAME_MISSION.
_COMMAND_ONLY_KINDS = ("rtl", "change_speed")
# DO_CHANGE_SPEED param1 (MAVLink SPEED_TYPE): the two PX4 acts on.
SPEED_TYPE_AIRSPEED = mavutil.mavlink.SPEED_TYPE_AIRSPEED          # 0
SPEED_TYPE_GROUNDSPEED = mavutil.mavlink.SPEED_TYPE_GROUNDSPEED    # 1

# Maps a push/pull WS message type to its MAVLink mission plane: the mission_type
# on the wire, the download response message type, and the ack message type. One
# handshake serves all three planes (mission / fence / rally).
_PLAN_PLANES = {
    "mission_push": {"mtype": MAV_MISSION_TYPE_MISSION, "rtype": "mission", "ack_type": "mission_ack"},
    "mission_pull": {"mtype": MAV_MISSION_TYPE_MISSION, "rtype": "mission", "ack_type": "mission_ack"},
    "fence_push": {"mtype": MAV_MISSION_TYPE_FENCE, "rtype": "fence", "ack_type": "fence_ack"},
    "fence_pull": {"mtype": MAV_MISSION_TYPE_FENCE, "rtype": "fence", "ack_type": "fence_ack"},
    "rally_push": {"mtype": MAV_MISSION_TYPE_RALLY, "rtype": "rally", "ack_type": "rally_ack"},
    "rally_pull": {"mtype": MAV_MISSION_TYPE_RALLY, "rtype": "rally", "ack_type": "rally_ack"},
}

_MISSION_RESULT_TEXT = {
    0: "accepted", 1: "error", 2: "unsupported frame", 3: "unsupported",
    4: "no space", 5: "invalid", 13: "invalid param", 14: "invalid sequence",
    15: "denied", 16: "cancelled",
}


def mission_result_text(result: int) -> str:
    return _MISSION_RESULT_TEXT.get(result, f"result {result}")


def mission_item_fields(seq: int, item: dict[str, Any]) -> dict[str, Any]:
    """Map a console mission item (see docs/ws-contract.md) to MISSION_ITEM_INT
    fields: lat/lon -> int*1e7, relative-alt frame (PX4 mission convention)."""
    m = mavutil.mavlink
    if not isinstance(item, dict):
        raise ValueError("mission item must be an object")
    kind = item.get("kind", "waypoint")
    cmd = _KIND_TO_CMD.get(kind)
    if cmd is None:
        raise ValueError(f"unknown mission kind '{kind}'")
    p = item.get("params") or {}
    if not isinstance(p, dict):
        raise ValueError("params must be an object")
    # `float(item.get("lat") or 0.0)` was the whole of the coordinate handling,
    # so a missing, null or non-numeric lat/lon became 0/0 SILENTLY. build_command
    # refuses a reposition with no destination and a takeoff to alt <= 0 -- "the
    # last thing between a malformed request and an aircraft" -- but the mission
    # plane, which uploads many items at once, had neither check. A three-vertex
    # inclusion fence with no coordinates at all passed validate_fence_plan and
    # was uploaded as a fence at the null island; a rally point the same way, and
    # that is the position the aircraft diverts to. Beyond about +/-214 degrees
    # the int32 scaling overflows and the upload is reported as a radio
    # "timeout", blaming the link for a client-side fault, after MISSION_COUNT
    # has already gone out and left PX4 mid-transfer.
    # Which items MUST carry a position is a PX4 convention, not a blanket rule:
    # takeoff and land with lat/lon 0 mean "here", which is how a plan that
    # starts from wherever the aircraft happens to be is expressed, and RTL is
    # MAV_FRAME_MISSION and carries nothing. A waypoint, a loiter, a fence
    # vertex or a rally point at 0/0 is meaningless in every case, so those are
    # where a missing coordinate is a client bug rather than a convention.
    needs_position = kind not in ("rtl", "change_speed", "takeoff", "land")
    # Altitude likewise: a land item's altitude is the ground, and fence
    # vertices and rally points are lat/lon-only (see the frame choice below).
    needs_alt = kind in ("takeoff", "waypoint", "loiter_unlim",
                         "loiter_time", "loiter_turns", "loiter_to_alt")

    def _coord(name: str, limit: float, required: bool) -> float:
        v = item.get(name)
        if v is None:
            if required:
                raise ValueError(f"item {seq} ({kind}): {name} is required")
            return 0.0
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise ValueError(f"item {seq} ({kind}): {name} must be a number")
        f = float(v)
        if not math.isfinite(f):
            raise ValueError(f"item {seq} ({kind}): {name} must be a finite number")
        if abs(f) > limit:
            raise ValueError(
                f"item {seq} ({kind}): {name} {f:g} is outside +/-{limit:g}")
        return f

    lat = _coord("lat", 90.0, needs_position)
    lon = _coord("lon", 180.0, needs_position)
    # Altitude is relative-alt metres here, not a coordinate; the bound only
    # has to stop the int32/float nonsense, not model an airframe's ceiling.
    alt = _coord("alt", 100_000.0, needs_alt)
    if kind == "takeoff" and alt <= 0:
        # The verb form of this is already refused in build_command; a mission
        # item said the same thing and was sent.
        raise ValueError(f"item {seq} (takeoff): alt must be above 0, got {alt:g}")
    p1 = p2 = p3 = p4 = 0.0

    def _num(name: str, default: float) -> float:
        """A kind-specific number that decides how the aircraft flies: refused
        when it is not one, never coerced (the `or 0` idiom below would turn a
        mistyped speed into "no change")."""
        v = p.get(name)
        if v is None:
            return default
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
            raise ValueError(f"item {seq} ({kind}): {name} must be a finite number")
        return float(v)

    if kind == "change_speed":
        # MAV_CMD_DO_CHANGE_SPEED: p1 speed type, p2 speed (m/s; -1 = leave it),
        # p3 throttle (%; -1 = leave it). PX4 applies it from this item on.
        p1 = _num("speedType", float(SPEED_TYPE_AIRSPEED))
        if p1 not in (SPEED_TYPE_AIRSPEED, SPEED_TYPE_GROUNDSPEED):
            raise ValueError(f"item {seq} (change_speed): speedType must be 0 (airspeed) "
                             f"or 1 (groundspeed), got {p1:g}")
        p3 = _num("throttle", -1.0)
        if p3 != -1.0 and not 0.0 <= p3 <= 100.0:
            raise ValueError(f"item {seq} (change_speed): throttle must be 0..100 % "
                             f"or -1 (no change), got {p3:g}")
        if p.get("speed") is None:
            raise ValueError(f"item {seq} (change_speed): speed is required")
        p2 = _num("speed", -1.0)
        # -1 is MAVLink's "no change", meaningful only beside a throttle; any
        # other speed must be a speed. 0 would upload and change nothing.
        if not (p2 > 0.0 or (p2 == -1.0 and p3 != -1.0)):
            raise ValueError(f"item {seq} (change_speed): speed must be above 0 m/s, got {p2:g}")
    elif kind == "loiter_to_alt":
        # MAV_CMD_NAV_LOITER_TO_ALT: the radius is param2 here, NOT param3 as
        # on the other loiters. p1 = leave on the heading to the next item,
        # p4 = exit from the tangent point rather than the centre.
        p1 = 1.0 if _num("headingRequired", 0.0) else 0.0
        p2 = _num("radius", 0.0)
        p4 = 1.0 if _num("exitXtrack", 0.0) else 0.0
    elif kind == "waypoint":
        p2 = float(p.get("acceptRadius", p.get("radius", 0)) or 0)
    elif kind == "loiter_unlim":
        p3 = float(p.get("radius", 0) or 0)
    elif kind == "loiter_time":
        p1 = float(p.get("seconds", 0) or 0)
        p3 = float(p.get("radius", 0) or 0)
    elif kind == "loiter_turns":
        p1 = float(p.get("turns", 0) or 0)
        p3 = float(p.get("radius", 0) or 0)
    elif kind == "takeoff":
        p1 = float(p.get("pitch", 0) or 0)
    elif kind in _FENCE_POLY_KINDS:
        p1 = float(p.get("vertexCount", 0) or 0)  # vertices in this inclusion/exclusion set
    elif kind in _FENCE_CIRCLE_KINDS:
        p1 = float(p.get("radius", 0) or 0)
    # Frame by item class: command-only items (RTL) carry no position and MUST use
    # MAV_FRAME_MISSION or PX4 NAKs the whole mission as UNSUPPORTED (live-SITL
    # finding); fence vertices/circles are lat/lon-only (no alt) -> MAV_FRAME_GLOBAL;
    # everything else positional -> global relative-alt.
    if kind in _COMMAND_ONLY_KINDS:
        frame = m.MAV_FRAME_MISSION
        lat = lon = alt = 0.0     # a command carries no place, whatever was sent
    elif kind in _FENCE_POLY_KINDS or kind in _FENCE_CIRCLE_KINDS:
        frame = m.MAV_FRAME_GLOBAL
    else:
        frame = m.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT
    return {
        "frame": frame, "command": cmd,
        "current": 1 if seq == 0 else 0, "autocontinue": 1,
        "param1": p1, "param2": p2, "param3": p3, "param4": p4,
        "x": int(round(lat * 1e7)), "y": int(round(lon * 1e7)), "z": alt,
    }


FENCE_POLYGON_MIN_VERTICES = 3   # two points bound no area


def validate_fence_plan(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Check a FENCE plan and return it with `vertexCount` derived by gs.

    `param1` on a fence vertex is, per MAVLink, how many vertices PX4 should
    read as belonging to *this* polygon; consecutive same-kind vertices are one
    shape, so a flat list can carry several. That makes the count structural,
    not decorative: get it wrong and PX4 mis-slices the whole fence.

    gs used to take it from the client and forward whatever arrived. Measured on
    the pre-fix code, every one of these was accepted and acked `accepted`:
    a 2-vertex "polygon" (param1=[2,2]), a 1-vertex one, a client claiming 7 for
    3 vertices, a client omitting the count entirely (param1=[0,0,0], i.e. "this
    polygon has no vertices"), and a circle of radius 0. In each case the
    operator is told they have a geofence when they do not -- and the whole
    point of a fence is that it is there when something else has already gone
    wrong, so `accepted` has to mean it.

    gs is the authority on the wire: it serves the console and anything else
    that ever speaks this protocol, so it cannot depend on a client computing
    this correctly. The count is therefore DERIVED here. A client that supplied
    a different number is refused rather than silently corrected -- if the two
    ends disagree about what the fence is, uploading either answer without
    saying so is its own failure."""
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
                raise ValueError(
                    f"item {i}: a polygon fence needs at least "
                    f"{FENCE_POLYGON_MIN_VERTICES} vertices, got {count}")
            for k in range(i, j):
                claimed = out[k]["params"].get("vertexCount")
                if claimed is not None and int(claimed) != count:
                    raise ValueError(
                        f"item {k}: client says vertexCount {int(claimed)} but this "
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
    """A float32 off the wire as the decimal it was sent as: 9.7 arrives as
    9.699999809265137, which is noise in a table and in a comparison."""
    return float(f"{float(v):.7g}")


# --- The vehicle's plan, read without anyone asking ---------------------------
# gs reads the mission when the vehicle arms, when PX4 says the mission changed
# (MISSION_CURRENT's mission_id / total) and when another station finishes an
# upload on a shared link, and hands it to every console as `vehicle_mission`.
#
# PX4 serves ONE mission transfer at a time, and on a shared link (HITL: the
# AircraftSim host uploads its plan and reads it back at start) gs sees PX4's
# half of the other station's transfer. gs waits for that traffic to go quiet
# before asking, so it never interleaves with a transfer that is not its own.
PLAN_AUTO_QUIET_MS = 3_000    # no other station's mission traffic for this long
PLAN_AUTO_RETRY_MS = 5_000    # an automatic read that failed is retried after this
PLAN_AUTO_TRIES = 3           # ...this many times, then left until the next trigger
MISSION_TOTAL_UNKNOWN = 65535  # MISSION_CURRENT.total when PX4 does not say
_MISSION_PROTOCOL = frozenset({
    "MISSION_REQUEST_INT", "MISSION_REQUEST", "MISSION_COUNT",
    "MISSION_ITEM_INT", "MISSION_ACK",
})
_MAVLINK2_HEADER = 10
_MISSION_CURRENT_ID_AT = 6    # seq u16, total u16, state u8, mode u8, mission_id u32


def mission_current_id(msg: Any) -> int:
    """MISSION_CURRENT.mission_id (PX4 1.15+: a checksum of the stored mission),
    or 0 when the vehicle does not send one. pymavlink 2.4.50 does not decode
    the extension fields, so it is read from the frame itself; MAVLink 2
    truncates trailing zero bytes, so a short payload is an id of 0."""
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
    """The console item a readback of exactly these wire fields would produce:
    what gs expects the vehicle to hold after an upload."""
    return mission_item_to_console(SimpleNamespace(
        seq=seq, command=f["command"], frame=f["frame"],
        param1=_wire_f32(f["param1"]), param2=_wire_f32(f["param2"]),
        param3=_wire_f32(f["param3"]), param4=_wire_f32(f["param4"]),
        x=f["x"], y=f["y"], z=_wire_f32(f["z"])))


def _wire_f32(v: float) -> float:
    """A float as MISSION_ITEM_INT carries it (float32)."""
    return struct.unpack("<f", struct.pack("<f", float(v)))[0]


def plan_difference(sent: list[dict[str, Any]], got: list[dict[str, Any]]) -> str | None:
    """Why the plan read back is not the plan that was sent, or None when it is.

    Compared as console items (kind, position, altitude, every kind-specific
    param), at the wire's precision: lat/lon are 1e-7 deg integers, the rest
    float32. An accepted upload says PX4 took the transfer; only this says the
    aircraft holds what the operator sent."""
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
        for key, tol, rel in (("lat", 2e-7, 0.0), ("lon", 2e-7, 0.0), ("alt", 1e-3, 1e-6)):
            if differs(s.get(key), g.get(key), tol, rel):
                return (f"item {i} ({s['kind']}): {key} sent {s.get(key)}, "
                        f"read back {g.get(key)}")
        sp, gp = s.get("params") or {}, g.get("params") or {}
        for key in sorted(set(sp) | set(gp)):
            if differs(sp.get(key), gp.get(key), 1e-4):
                return (f"item {i} ({s['kind']}): {key} sent {sp.get(key)}, "
                        f"read back {gp.get(key)}")
    return None


def mission_item_to_console(msg: Any) -> dict[str, Any]:
    """Reverse-map a downloaded MISSION_ITEM_INT to the console item shape."""
    kind = _CMD_TO_KIND.get(msg.command, f"cmd_{msg.command}")
    if kind == "change_speed":
        # No position: lat/lon/alt are left out rather than sent as 0/0/0, which
        # a client would have to know not to plot. Every param PX4 keeps is
        # reported, so a readback says exactly what was stored.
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
    if kind == "waypoint" and msg.param2:
        params["acceptRadius"] = _f32(msg.param2)
    if kind in ("loiter_unlim", "loiter_time", "loiter_turns") and msg.param3:
        params["radius"] = _f32(msg.param3)
    if kind == "loiter_time" and msg.param1:
        params["seconds"] = _f32(msg.param1)
    if kind == "loiter_turns" and msg.param1:
        params["turns"] = _f32(msg.param1)
    if kind == "takeoff" and msg.param1:
        params["pitch"] = _f32(msg.param1)
    if kind in _FENCE_POLY_KINDS and msg.param1:
        params["vertexCount"] = int(msg.param1)
    if kind in _FENCE_CIRCLE_KINDS and msg.param1:
        params["radius"] = _f32(msg.param1)
    if params:
        item["params"] = params
    return item

# --- PX4 flight-mode decode (custom_mode main/sub) ---------------------------
_MAIN = ["", "MANUAL", "ALTCTL", "POSCTL", "AUTO", "ACRO", "OFFBOARD", "STABILIZED", "RATTITUDE"]
_AUTO_SUB = ["", "READY", "TAKEOFF", "LOITER", "MISSION", "RTL", "LAND", "RTGS", "FOLLOW", "PRECLAND"]


def decode_mode(custom_mode: int) -> str:
    main = (custom_mode >> 16) & 0xFF
    sub = (custom_mode >> 24) & 0xFF
    main_name = _MAIN[main] if main < len(_MAIN) else f"MODE{main}"
    if main == 4:
        return f"AUTO.{_AUTO_SUB[sub] if sub < len(_AUTO_SUB) else sub}"
    return main_name


def pwm_pct(us: float) -> float:
    """Servo PWM pulse width (µs) -> deflection percent about 1500 µs neutral,
    ±500 µs full scale, clamped to ±100 %. Mirrors the sim's mavlink_io._norm."""
    return max(-100.0, min(100.0, ((us - 1500.0) / 500.0) * 100.0))


# The vehicle's own output map, read from its params rather than assumed: which
# output channel carries which servo function (201 + k = Servo k+1), and which
# surface each servo is (PX4 control_allocator CA_SV_CS<k>_TYPE). Fixed channel
# positions read one airframe's wiring on every aircraft; on a HITL board they
# decoded unmapped outputs (aileron pinned near -50 %). HIL_ACT_* is HITL's
# simulated bank, PWM_MAIN_* the bank ACTUATOR_OUTPUT_STATUS reports otherwise.
OUTPUT_MAP_CHANNELS = 16
OUTPUT_MAP_SERVOS = 8
SERVO_FUNC_FIRST = 201
SURFACE_TYPES = {1: "left_aileron", 2: "right_aileron", 3: "elevator", 4: "rudder"}
# PX4's own statement of which outputs fly the aircraft: set, the simulated
# bank does (HIL_ACTUATOR_CONTROLS); clear, the PWM bank does. See MAVLINK_OWNER.
HITL_PARAM = "SYS_HITL"
OUTPUT_MAP_PARAMS = tuple(
    [f"HIL_ACT_FUNC{n}" for n in range(1, OUTPUT_MAP_CHANNELS + 1)]
    + [f"PWM_MAIN_FUNC{n}" for n in range(1, OUTPUT_MAP_CHANNELS + 1)]
    + [f"CA_SV_CS{k}_TYPE" for k in range(OUTPUT_MAP_SERVOS)]
    + [HITL_PARAM])
OUTPUT_MAP_RETRY_MS = 2000   # re-ask for map params still missing this often
OUTPUT_MAP_TRIES = 10        # ...this many times per vehicle boot

# The Packet Digital solar MPPTs. PX4 reads each one's mppt::Stream off DroneCAN
# and sends it as the standard DEBUG_FLOAT_ARRAY, name "MPPT", array_id = the
# MPPT's DroneCAN node id, at the 1 Hz the MPPT speaks (mojave-px4
# src/modules/mavlink/streams/MPPT_STATUS.hpp, whose data[] layout this is).
# data[0] is the layout version; the layout is append-only, so a newer one still
# reads here and an older one (or another sender's "MPPT") is refused.
MPPT_ARRAY_NAME = "MPPT"
MPPT_LAYOUT_VERSION = 1
MPPT_SLOTS = 4               # PX4's mppt_status MAX_INSTANCES
# frame key suffix -> index in data[]: `mppt<slot><suffix>`, slot 1..MPPT_SLOTS
MPPT_FIELDS = {
    "Faults": 1,             # bitmask: 1 over-voltage, 2 under-voltage, 4 over-current, 8 over-temperature
    "TempC": 2,
    "InV": 3, "InA": 4, "InW": 5,       # array side
    "OutV": 6, "OutA": 7, "OutW": 8,    # bus side
}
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
    """One MPPT as flat frame keys, `mppt<slot><suffix>`.

    A slot is the MPPT's position in the DECLARED list (`--mppts`), so the same
    MPPT is the same slot on every run, whichever speaks first, is missing or
    is added later. Slots used to be positions among the nodes heard so far, in
    ascending id: a lower id speaking late moved every other MPPT's readings to
    another slot mid-flight. Each slot is its own age group (`mppt<slot>`): one
    MPPT going quiet must not be hidden by the other still talking."""
    return {f"mppt{slot}Node": node, **{f"mppt{slot}{k}": v for k, v in values.items()}}


def surface_channels(omap: dict, prefix: str) -> dict:
    """{surface: [1-based output channel, ...]} for one output bank, from the
    vehicle's params (OUTPUT_MAP_PARAMS). A bank or servo the vehicle did not
    report maps nothing: an unknown surface stays unknown."""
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
    (`value(channel)` -> percent or None). Aileron is (right - left) / 2, as
    before; a surface the vehicle lacks is None, not 0."""
    def mean(kind):
        v = [value(c) for c in channels.get(kind, ())]
        v = [x for x in v if x is not None]
        return sum(v) / len(v) if v else None
    left, right = mean("left_aileron"), mean("right_aileron")
    aileron = (0.5 * (right - left) if left is not None and right is not None
               else right if right is not None else (-left if left is not None else None))
    return {"aileron": aileron, "elevator": mean("elevator"), "rudder": mean("rudder")}


# ONE OWNER PER FRAME KEY. A value an operator reads comes from one declared
# source, always: either the vehicle's MAVLink, or the simulator's flightlink
# JSON feed. This set is the whole table: the keys below are the feed's, and
# every other key in the frame is MAVLink's (docs/ws-contract.md, "One owner per
# key"). Nothing is arbitrated at run time. gs used to hand the battery and the
# target from one source to the other on freshness timers, and all of flight
# state to the feed until a vehicle was seen, so a number changed source with
# nothing on screen saying so.
#
# The feed owns exactly what MAVLink has no carrier for.
FEED_KEYS = frozenset({
    # The simulator's solar and power model, and its propeller.
    "genW", "loadW", "propW", "motorCurrent", "motorRpm", "irradiance", "sunEpochMs",
    # Course over ground, straight from the FDM's inertial velocity.
    "trackDeg",
    # The sim's MODELLED wind (NED m/s, direction the air moves toward).
    #
    # DO NOT DISPLAY THIS AS THE WIND. It is the environment model's intent, not
    # what the airframe experienced. MEASURED on a live flight: this feed said
    # 6.21 m/s while PX4's EKF2, which only knows what the airframe actually
    # flew in, said 0.14 m/s. The wind the operator is shown comes from WIND_COV
    # and nowhere else; these are kept so the two can be COMPARED.
    "windN", "windE", "windD",
    # What someone standing outside would SEE (SCENE_KEYS): the aircraft where
    # it really is, the daylight, the cloud.
    "truthLat", "truthLon", "truthAlt", "daylight", "cloudCover",
})
# Keys a feed has sent that are MAVLink's. They are ignored, and gs says so once
# per key per session (_apply_json), because a sender still writing them
# believes it is driving a readout that it is not.
#   battery: BATTERY_STATUS is what the vehicle itself believes and what flight
#     uses. In simulation the simulator gives PX4 its modelled pack and PX4
#     reports it like any battery (id 255, PX4_INSTANCE0_BATTERY_ID).
#   target: POSITION_TARGET_GLOBAL_INT, the point PX4 is actually tracking.
#   flight state: PX4's own estimate and mode. AircraftSim's feed never sent it.
#
# WHO the vehicle is, is declared too: `--vehicle mavlink` or `--vehicle feed`
# (VEHICLE_SOURCES), no default. With `feed` there is no autopilot at all (a
# flight-dynamics-only rig): no MAVLink link is opened, and the flight state and
# the battery (FEED_VEHICLE_KEYS, the second table) are the feed's. The frame
# says which in `vehicleSource`, and the session line of the event log records
# it. The target stays MAVLink's in both: only an autopilot tracks one.
VEHICLE_SOURCES = ("mavlink", "feed")
FEED_VEHICLE_KEYS = frozenset({
    "voltage", "current", "batteryRemaining",
    "lat", "lon", "alt", "roll", "pitch", "yaw", "airspeed", "groundspeed",
    "heading", "throttle", "elevator", "aileron", "rudder", "armed", "mode",
})
FEED_REFUSED_KEYS = FEED_VEHICLE_KEYS | {"targetLat", "targetLon", "targetAlt"}
# The MAVLink keys that two messages could carry, and the ONE that does. gs
# used to switch between the two on freshness timers.
#   heading, climb: VFR_HUD. PX4 fills them from attitude and the local
#     vertical velocity, so they keep arriving with no global position (a
#     bench, a GPS loss), where GLOBAL_POSITION_INT stops and its copies froze:
#     a compass stuck at its first reading, the climb rate of the last fix.
#     The cost is heading in whole degrees. Age group `airdata`.
#   groundspeed: GLOBAL_POSITION_INT, with the velocity it is made from (vn,
#     ve) and the track. Without a global position there is none, and it goes
#     stale with the `position` age group. VFR_HUD's copy is not read.
#   aileron, elevator, rudder: the outputs that fly the aircraft, by the
#     vehicle's own SYS_HITL param (HITL_PARAM): set, HIL_ACTUATOR_CONTROLS (the
#     commands the simulator flies; the board's PWM is then its real, idle
#     outputs); clear, ACTUATOR_OUTPUT_STATUS. Until the param is read, neither.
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


# BATTERY_STATUS.id of the battery that is not a pack on the CAN bus: PX4 sends
# its instance - 1 (uint8), so 255 is PX4's battery instance 0, whatever feeds
# it: a simulator's modelled pack, or a power module. gs cannot tell which, so
# it is named for what it is (batterySource "px4_instance0"). Real packs are
# their CAN node id - 1.
PX4_INSTANCE0_BATTERY_ID = 255
# A battery PX4 has not reported for this long, with the link up, leaves the bus.
BATTERY_QUIET_MS = 5000
BATTERY_KEYS = ("voltage", "current", "batteryRemaining")   # V, A, %: _packs' order

# The JSON feed is an UNAUTHENTICATED UDP socket. The command websocket has a
# token because, as _serve says, the hub runs an open WiFi on a flight line and
# anyone in range can reach it; this feed had no equivalent gate AND no type
# check, so one packet could put `{"nested": [1,2,3]}` in the altitude field or
# a 200 kB string in `mode` -- which then rode every 25 Hz telemetry frame to
# every console (measured: a single packet took the frame from ~1 kB to 200 kB,
# i.e. 5 MB/s per client). Values are now checked before they are believed.
#
# What the feed owns includes the scene every console draws and the solar
# figures, so these checks stand between a stray packet and the display.
# Physically meaningful bounds. Anything outside is a bad sender, not a reading:
# a mission upload of lat=500 already overflows int32 on the MAVLink side.
_JSON_RANGES: dict[str, tuple[float, float]] = {
    "trackDeg": (-720.0, 720.0),
    # An epoch in ms is ~1.8e12, past the 1e12 default bound, so the sim's sun
    # clock was refused on every frame of every HITL run on thror ("unusable
    # values for sunEpochMs ... Said once") and the console's globe fell back
    # to the hub's own clock: a run set at noon on the solstice drew whatever
    # time it was on the bench. 1970 to 2100.
    "sunEpochMs": (0.0, 4.1e12),
    "truthLat": (-90.0, 90.0),
    "truthLon": (-180.0, 180.0),
    "lat": (-90.0, 90.0),
    "lon": (-180.0, 180.0),
    "daylight": (0.0, 1.0),
    "cloudCover": (0.0, 1.0),
}


def expected_mode(mav_cmd: int, params: list[float]) -> str | None:
    """The mode a command is asking for, as decode_mode names it, or None if
    it does not ask for one (see MODE_VERIFY_MS)."""
    m = mavutil.mavlink
    if mav_cmd == m.MAV_CMD_DO_SET_MODE and len(params) >= 3:
        try:
            return decode_mode((int(params[1]) << 16) | (int(params[2]) << 24))
        except (TypeError, ValueError):
            return None
    if mav_cmd == m.MAV_CMD_NAV_RETURN_TO_LAUNCH:
        return "AUTO.RTL"
    return None


def mav_cmd_name(cmd: int) -> str:
    entry = mavutil.mavlink.enums.get("MAV_CMD", {}).get(cmd)
    return entry.name if entry is not None else f"MAV_CMD {cmd}"


# Messages PX4 addresses to one sender. PX4 replies on the instance a request
# came in on, so a link gs shares with another sender carries PX4's half of
# that sender's conversation too. HITL is such a link: the JSBSim bridge
# forwards the board's ONE USB instance to both the AircraftSim host (sysid
# 100) and gs; a radio fanned out by mavlink-router to gs and QGC is another.
# (On SITL each has its own instance, and gs's tlog shows only its own
# replies.) MEASURED on thror's HITL tlogs: 44
# COMMAND_ACKs (21 "arm denied", 14 set-mode) and 11 complete mission uploads
# with readback, all addressed to the host. gs matched them on command number
# and mission type alone, so the host's verdict answered an operator's arm, and
# gs answered the host's MISSION_REQUESTs during its own upload, interleaving
# two plans into one transfer. Target 0 is a broadcast and stays ours.
_ADDRESSED = frozenset({
    "COMMAND_ACK", "MISSION_REQUEST_INT", "MISSION_REQUEST", "MISSION_COUNT",
    "MISSION_ITEM_INT", "MISSION_ACK", "FILE_TRANSFER_PROTOCOL",
})

# Where PX4 keeps its events metadata on the vehicle (component_general.json's
# type-4 uri, mftp://etc/extras/all_events.json.xz). The FTP root is "" on
# NuttX and the rootfs dir on SITL, so the absolute path serves both.
EVENTS_META_FTP_PATH = "/etc/extras/all_events.json.xz"
META_RETRY_MIN_MS = 30_000
META_RETRY_MAX_MS = 600_000


def addressed_to_gs(msg: Any) -> bool:
    sys_ = getattr(msg, "target_system", 0) or 0
    comp = getattr(msg, "target_component", 0) or 0
    return sys_ in (0, GCS_SYSTEM) and comp in (0, GCS_COMPONENT)


def param_echo_matches(echoed: float, sent: float) -> bool:
    """Is a PARAM_VALUE echo the value we set?

    PX4 stores a float param as float32, so compare there and not at a fixed
    1e-4: 25000.1 comes back as 25000.0996 (a false "rejected"), and a gain of
    1e-4 "matched" a stale echo of 5e-5 (a false "set"). Equal as float32, or
    within a few float32 ulps of each other, is the vehicle's own value."""
    try:
        a = struct.unpack("<f", struct.pack("<f", float(echoed)))[0]
        b = struct.unpack("<f", struct.pack("<f", float(sent)))[0]
    except (OverflowError, struct.error, TypeError, ValueError):
        return False
    if a == b:
        return True
    return abs(a - b) <= 4 * 1.2e-7 * max(abs(a), abs(b))


MODE_TEXT_MAX = 32


def json_value_ok(key: str, v: Any) -> bool:
    """Is `v` a believable value for feed key `key`? Every value is a number
    but `armed` (a bool) and `mode` (a short string), which only a feed that is
    the vehicle sends (FEED_VEHICLE_KEYS).

    Deliberately strict about type: `bool` is a subclass of `int` in Python, so
    a numeric key must reject `True` explicitly or `{"alt": true}` becomes an
    altitude of 1 m."""
    if key == "armed":
        return isinstance(v, bool)
    if key == "mode":
        return isinstance(v, str) and len(v) <= MODE_TEXT_MAX
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return False
    try:
        finite = math.isfinite(v)
    except OverflowError:
        # A JSON integer has no size limit and isfinite() converts to float
        # first: `{"alt": 1e400}` parses as inf, but `{"alt": 1000...0}` with
        # 400 digits parses as an int and RAISED here, out of _apply_json and
        # out of the JSON thread, which then never read another packet.
        return False
    if not finite:
        # A NaN is a believable TYPE carrying no reading, which is a different
        # thing from a wrong type. Let it through and let dumps() render it as
        # null, which is the contract the console already reads (see
        # test_nan_from_json_feed_does_not_poison_frames). Rejecting it here
        # would drop the key entirely and turn "no reading" into "never seen".
        return True
    lo, hi = _JSON_RANGES.get(key, (-1e12, 1e12))
    return lo <= float(v) <= hi

# A crew drilling against a sim is told what it would know in the air, and no
# more. That comes by two channels:
#
#   instruments -- what the aircraft's sensors measure and send. In the air
#     there is no truth about the weather beyond them: a gust has to be found
#     in PX4's wind estimate and the airspeed, a cloud in the solar power, a
#     jammed surface in an output that runs to its stop while the attitude does
#     not follow. So the sim's own values that no sensor on board measures
#     (SIM_TRUTH_KEYS) are left out of a crew console's frames.
#   eyes -- what someone standing outside sees: where the aircraft really is,
#     whether it is day, whether cloud has come over (SCENE_KEYS). Every console
#     gets these, and the console draws them in its 3D scene only, never as a
#     reading: the ground view shows the aircraft flying on through a GPS loss
#     that freezes the instruments.
#
# The commander, who plants the faults, gets everything. Take a key out of
# SIM_TRUTH_KEYS once the aircraft carries a sensor that sends it; both sets
# are the sim's side channel (FEED_KEYS), never anything PX4 reports.
SIM_TRUTH_KEYS = frozenset({
    "windN", "windE", "windD",            # the sim's modelled wind
    "irradiance",                         # no irradiance sensor on board
})
SCENE_KEYS = frozenset({"truthLat", "truthLon", "truthAlt", "sunEpochMs", "daylight", "cloudCover"})


_MONO_EPOCH = time.monotonic()   # daemon start, for _mono_ms

# _mono_ms counts from this value rather than from 0, and the reason is a real
# bug the monotonic switch introduced: `0` is the "never happened" sentinel for
# every watermark in this file (_hb_at, a command's last_send_ms, _last_req_at,
# _param_batch_at, a mission op's last). Under the old WALL clock `now - 0` was
# ~1.7e12 ms, so "never" always read as "long ago" and every
# `now - last >= TIMEOUT` test fired. Measured from daemon start, `now - 0` is
# just the uptime -- so for the first second of the daemon's life "never" reads
# as "just now" and everything is SUPPRESSED: the first GCS heartbeat delayed,
# a command queued at startup not transmitted, the stream requests skipped. An
# origin longer than any timeout here restores the old meaning without
# reintroducing the wall clock.
_MONO_ORIGIN_MS = 3_600_000   # an hour: longer than every timeout in this file


def _now_ms() -> int:
    """WALL-CLOCK ms since the epoch. For TIMESTAMPS a human or a log reads.
    Never for a duration -- see _mono_ms."""
    return int(time.time() * 1000)


def _mono_ms() -> int:
    """MONOTONIC ms. For every duration: link health, retries, timeouts, TTLs.

    The field hub is a Raspberry Pi with no RTC. It boots with a stale or zero
    clock and then steps -- by hours, or by decades -- the moment it gets NTP, a
    GPS fix, or the operator sets the date. That is not an edge case on a hub;
    it is what every cold boot without a network does.

    Computing a duration from the wall clock then goes wrong in both directions,
    and the backward one is unsafe. MEASURED on the pre-fix code, with a frame
    that had just arrived: a 1 h backward step produced
    `linkState="alive", dataAgeMs=-3600000` -- gs telling the console the
    aircraft is live, and continuing to say so for an hour, which is precisely
    the "stale aircraft shown as live" failure this daemon is built to prevent.
    A forward step is merely loud: the link goes `lost` and every in-flight
    command, param set and mission handshake expires in the same tick.

    time.monotonic() cannot step and cannot go backward, so every comparison
    below is against elapsed real time regardless of what the clock does.

    Measured from daemon start rather than raw, for two reasons. It makes the
    value a readable uptime (the `upMs` a client sees). And `0` is the "never
    saw any traffic" sentinel for last_mav_at / last_json_at, while a raw
    time.monotonic() is since-BOOT on Linux -- on a hub whose systemd unit
    starts gs at boot that is a single-digit number of seconds, uncomfortably
    close to the sentinel. The origin offset guarantees the two can never
    collide, and that a `0` watermark still reads as "long ago" -- see
    _MONO_ORIGIN_MS, which is a bug this function caused before it had one."""
    return int((time.monotonic() - _MONO_EPOCH) * 1000) + _MONO_ORIGIN_MS


def _peer(ws: Any) -> str:
    """A console's address, for the event log."""
    addr = getattr(ws, "remote_address", None)
    return f"{addr[0]}:{addr[1]}" if isinstance(addr, tuple) and len(addr) >= 2 else "unknown"


def _json_safe(obj: Any) -> Any:
    """Replace non-finite floats (NaN/inf) with None, recursively. Python's
    json.dumps happily emits `NaN`, which the browser's JSON.parse rejects --
    so a single NaN field (PX4 sends them, e.g. an unset setpoint altitude)
    would otherwise poison every telemetry frame from then on."""
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: _json_safe(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_json_safe(v) for v in obj]
    return obj


def _drain(q: "queue.Queue[Any]") -> Iterator[Any]:
    """Everything waiting in `q` now, without blocking.

    The mav loop drains four of these once per received message, and they are
    almost always empty. `get_nowait` on an empty queue takes the mutex and
    raises; peeking at the underlying deque first does neither. MEASURED on a
    recorded HITL flight (450 msg/s): 1250 -> 150 ns per empty drain, and the
    loop's own cost per message 6.1 -> 3.8 us of thread CPU. The peek is
    unlocked, which is safe here: an item put a moment later is picked up on
    the next pass, one message or at most 0.5 s away."""
    while q.queue:
        try:
            yield q.get_nowait()
        except queue.Empty:
            return


def dumps(obj: Any) -> str:
    """json.dumps that never emits NaN/Infinity. Fast path first; only the rare
    frame that actually carries a non-finite value pays for the sanitizing walk."""
    try:
        return json.dumps(obj, allow_nan=False)
    except ValueError:
        return json.dumps(_json_safe(obj), allow_nan=False)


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
    ) -> None:
        # What the vehicle is (VEHICLE_SOURCES). The command line has no
        # default for it; this one is for code that builds a Bridge directly.
        if vehicle not in VEHICLE_SOURCES:
            raise ValueError(f"vehicle must be one of {', '.join(VEHICLE_SOURCES)}, not {vehicle!r}")
        self.vehicle_source = vehicle
        # The declared MPPT node per slot (parse_mppts), and the nodes heard
        # that are not in it, each said once.
        self.mppts = tuple(mppts)
        self._mppt_strangers: set[int] = set()
        # The one link this daemon talks to the vehicle on, as its operator
        # declared it. Opened as given and reopened as given; never searched
        # for (endpoint.py). None serves a replay, which has no link.
        if mavlink_endpoint == _endpoint.AUTO:
            raise ValueError(_endpoint.usage(mavlink_endpoint))
        self.mavlink_endpoint = mavlink_endpoint
        self.json_port = json_port
        # The JSON feed takes no token, so WHERE it listens is the only
        # access control it has. `--ws-host` existed for the command socket
        # and this had no equivalent, so it was pinned to every interface
        # with no way to narrow it; on a field hub's open WiFi that is the
        # whole flight line. Still 0.0.0.0 by default (the sim may be on
        # another machine), but 127.0.0.1 is now expressible.
        self.json_host = json_host
        # Values the feed offered that were not believable. Surfaced by
        # status(); the log line is said once so a chatty bad sender cannot
        # drown the console.
        self.json_rejected = 0
        self._json_reject_reported = False
        # FEED_REFUSED_KEYS the feed has sent, each said once. See _apply_json.
        self._feed_refused: set[str] = set()
        self.ws_host = ws_host
        self.ws_port = ws_port
        self.baud = baud
        # The secret that separates watching from commanding. Empty means the
        # old behaviour -- anyone who can reach the port can fly the aircraft --
        # which is announced loudly at startup rather than left to be discovered.
        self.command_token = command_token
        # Ask PX4 to stop sending what gs never reads. See _TRIMMABLE.
        self.trim_streams = trim_streams
        # PX4's events protocol, decoded against the firmware's own metadata.
        # Without it the reason for a refusal never reaches the operator: see
        # events.py for the mission rejection that was lost this way.
        meta = find_metadata(events_meta)
        self._events = EventDecoder(meta) if meta else None
        self._events_missed = 0
        # Where the metadata came from. Only an operator's explicit choice
        # outranks the vehicle's own copy (_service_event_metadata); a file
        # found in a sibling checkout is a guess, and on a laptop with two
        # builds it guessed the SITL file for the 6X board.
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
        # True while serving a recorded flight. Carried on every frame, because
        # a console that cannot tell a replay from a live aircraft is a console
        # that will eventually be read as live while something is on fire.
        self.replaying = False
        # Everything that crosses the link, written where someone can replay it.
        # None disables it; the daemon still flies, it just forgets.
        self.flight_log = (FlightLog(log_dir, max_total_bytes=log_max_bytes,
                                     rate_caps_hz={} if log_full_rate else None)
                           if log_dir else None)
        # Optional outbound-only uplink to the public relay (see gs/relay.py).
        # It is handed every payload the local clients get; it rate-limits and
        # reconnects on its own, and nothing it does can block this daemon.
        self.relay = relay

        self._lock = threading.Lock()
        self.latest: dict[str, Any] = {"t": 0, "connected": False}
        # Link freshness is tracked PER SOURCE, deliberately.
        #
        # `last_mav_at` is the only thing that says the *vehicle* is alive, because
        # MAVLink is the flight link. `last_json_at` is the sim's supplementary
        # flightlink feed (power model, no PX4). Collapsing them into one timestamp
        # is how a live JSON feed reported `linkState:"alive"` for an hour while
        # PX4's MAVLink was dead and the console re-drew the same frozen position —
        # a GCS showing a stale aircraft as live, which is the worst failure it has.
        self.last_mav_at = 0
        self.last_json_at = 0

        # Stream-health bookkeeping.
        self._last_pos_boot_ms = -1
        # Each battery PX4 reports, by BATTERY_STATUS.id: (V, A charge-positive,
        # %, when last heard). One unheard for BATTERY_QUIET_MS is dropped.
        self._packs: dict[int, tuple] = {}
        self._real_packs = False        # a real pack has been reported by this vehicle
        self._bus_blank_said = False    # "no real pack has a measurement", said once per time
        # Things to tell the operator that were found under the lock: said
        # after it, with the pack events (_say_pack_events).
        self._notes: list[tuple[int, str]] = []
        self._said_once: set[Any] = set()       # see _once
        self._prev_sysid: int | None = None     # the vehicle before a reopen; see _on_reopen
        self._events_error_told = False
        # Each pack's own BMS status, and the events its changes make (packs.py).
        # Events are made under the lock and said after it; see _on_mav_protocol.
        self._pack_watch = _bms.PackWatch()
        self._pack_events: list[dict[str, Any]] = []
        # Request id -> what was asked, so a refusal in the event log names it.
        # Asyncio thread only; bounded (ASKED_MAX), since not every request is answered.
        self._asked: dict[Any, str] = {}
        self._last_target_at = 0
        self._last_req_at: dict[int, int] = {}
        # Attempts per message id, for the backoff in _request_message.
        self._req_tries: dict[int, int] = {}
        # name -> MAV_PARAM_TYPE, learned from the vehicle. See _start_param_set.
        self._param_types: dict[str, int] = {}
        # the vehicle's output map (OUTPUT_MAP_PARAMS), and asking for it
        self._outmap: dict[str, float] = {}
        self._outmap_asked_at = -OUTPUT_MAP_RETRY_MS
        self._outmap_tries = 0
        # Backoff state for asking PX4 to STOP sending something. Separate from
        # _req_tries, whose reset-on-arrival rule is the opposite of this one's.
        self._trim_at: dict[int, int] = {}
        self._trim_tries: dict[int, int] = {}

        self._clients: set[Any] = set()
        # The run so far, for a console that connects (or reloads) mid-run:
        # sent to it as one `history` message before live telemetry (track.py).
        self._track = RunTrack()

        # The vehicle we are talking to: (sysid, compid), locked from the first
        # autopilot heartbeat. Until then TX goes to the PX4 default 1/1. Messages
        # from any OTHER source (a second GCS, a companion) never touch `latest`.
        self._vehicle: tuple[int, int] | None = None

        # --- command path --------------------------------------------------
        # All pymavlink I/O happens on the mav thread. The WS (asyncio) thread
        # hands commands off through this thread-safe queue; the mav thread owns
        # `_pending` (the in-flight COMMAND_ACK registry) exclusively.
        self._cmd_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._pending: dict[str, dict[str, Any]] = {}      # mav-thread only
        self._pending_clients: dict[str, Any] = {}         # asyncio-only: id -> ws
        self._commander: Any = None                        # asyncio-only: single commander ws
        self._loop: asyncio.AbstractEventLoop | None = None
        self._last_link_state: str | None = None

        # --- param path (Phase 2) ------------------------------------------
        # Param requests (refresh/set) and fire-and-forget misc sends (stream
        # control) flow WS-thread -> mav-thread through these queues; all param
        # state below is mav-thread-owned.
        self._param_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._misc_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._param_count = 0               # expected total (from PARAM_VALUE.count)
        self._param_received: set[int] = set()
        self._param_refresh_active = False
        self._param_last_rx_ms = 0
        self._param_last_progress = 0
        self._param_set_pending: dict[str, dict[str, Any]] = {}  # name -> set job
        self._param_gap_sweeps = 0
        self._param_relisted = False     # one whole re-list per refresh; see PARAM_GAP_READS
        self._param_batch: list[dict[str, Any]] = []   # mav-thread only
        self._param_batch_at = 0
        # Paced-refresh state (narrow links; see PARAM_PACED_BELOW_BPS).
        self._param_paced = False
        self._param_req_at: dict[int, int] = {}   # index -> last request (mono ms)
        self._param_paced_at = 0                  # last paced request tick
        self._param_next_idx = 0                  # cursor into the paced walk
        # Set by _on_mav_state when the vehicle's uptime clock jumps backward
        # (a reboot); acted on in _on_mav_protocol, which may transmit.
        self._reboot_pending: int | None = None
        self._param_refresh_opened_at = 0   # see PARAM_REFRESH_COOLDOWN_MS
        self._plan_pull_opened_at = 0        # see PLAN_PULL_COOLDOWN_MS
        self.clients_dropped = 0            # see _drop_slow_clients
        self.json_errors = 0                # frames _apply_json raised on
        self.broadcast_errors = 0           # 25 Hz ticks that raised
        # mav_cmd -> {"n": stale ACKs still owed, "until": mono ms}; see
        # COMMAND_ACK in _on_mav_protocol.
        self._ack_echoes: dict[int, dict[str, int]] = {}
        # cid -> {"expect": mode, "until": mono ms, "reason": str | None}; see
        # MODE_VERIFY_MS. Mav thread only.
        self._mode_verify: dict[str, dict[str, Any]] = {}
        # Partially-received chunked status messages, keyed by STATUSTEXT id.
        self._text_runs: dict[int, dict[str, Any]] = {}
        # A backward uptime jump too small to be unambiguous, held for one frame
        # so the next one can say whether it was a reorder or a reboot.
        self._boot_suspect: int | None = None
        # Where position frames arrive FROM, counted per peer. On a UDP or TCP
        # link pymavlink exposes the sender's address, and when two sources
        # share a sysid that address is the only thing that tells them apart --
        # so the storm report names them instead of asking the operator to go
        # looking. Bounded: a handful of peers on any real link, and a flood of
        # spoofed sources would be the finding, not a leak.
        self._pos_peers: dict[str, int] = {}
        # The peer the frame being folded arrived from, or None on a link that
        # has no such notion (serial). Set by the receive loop, read under the
        # lock by the folder; a plain attribute is enough since only the one
        # loop writes it and it is only ever a diagnostic.
        self._mav_peer: str | None = None
        # Recent reboot conclusions, for the storm check (see REBOOT_STORM_MAX).
        self._reboot_times: list[int] = []
        self._storm_reported = False
        # Per-message-group freshness; see _AGE_GROUPS. Mav-thread writes under
        # the lock, the broadcast loop reads it there too.
        self._src_at: dict[str, int] = {}
        self._tasks: set[asyncio.Task[Any]] = set()    # keep ack-delivery tasks alive
        self.link_reopens = 0                          # diagnostics: transport reopen count
        self._hb_at = 0                                # last GCS heartbeat tx (mav thread)
        # What this transport can carry, and therefore what rate gs may ask PX4
        # for on its three extra streams. See link_budget_bps / budgeted_hz.
        # Usable goodput of the link, which sets the stream rates and the param
        # fetch strategy. Normally inferred from the endpoint -- but a UDP socket
        # says "fat pipe", and that is a lie exactly when mavlink-router (or any
        # other proxy) sits between gs and a telemetry radio: gs would then ask a
        # 57600 link for 25 Hz streams and a PARAM_REQUEST_LIST flood. A pin is
        # the operator saying what is really downstream. It also survives a
        # reopen, which a derived value must not.
        self._budget_pin = budget_bps
        self.link_budget_bps = budget_bps or link_budget_bps(mavlink_endpoint or "", baud)
        self.handler_errors = 0                        # diagnostics: swallowed handler exceptions
        self._write_failures = 0                       # consecutive; see SERIAL_WRITE_TIMEOUT_S
        self.write_failures = 0                        # diagnostics: total
        # The loops that must keep turning beat this; see watchdog.py.
        self.watchdog = Watchdog()
        self._host_watch = _host.HostWatch()
        self._host_at = 0                              # last host sample (mono ms)
        self.host: dict[str, Any] | None = None        # latest host.sample()

        # --- mission path (Phase 4) ----------------------------------------
        # Upload/download handshakes run on the mav thread; `_mission` holds the
        # single active op (one at a time) and is mav-thread-owned.
        self._mission_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._mission: dict[str, Any] | None = None
        # Whether the vehicle was armed at its last HEARTBEAT: arming is when its
        # fence is read (see the HEARTBEAT handler). None after a reboot.
        self._was_armed: bool | None = None
        # The last fence read from the vehicle, handed to every console that
        # connects later, as the track is: a page opened after the arm-time read
        # otherwise drew no boundary. Cleared on a reboot.
        self._last_fence: dict[str, Any] | None = None
        # The mission the vehicle holds, as last read (a `vehicle_mission`
        # message), handed to late consoles the same way. See PLAN_AUTO_QUIET_MS.
        self._last_mission: dict[str, Any] | None = None
        # An automatic read gs owes: {"at": mono ms to try, "tries": n}. Mav thread.
        self._plan_want: dict[str, Any] | None = None
        self._plan_gave_up = False      # the reads failed; wait for the next trigger
        # When another station's mission transfer was last heard on this link.
        self._foreign_mission_at = 0
        # MISSION_CURRENT's mission_id for the plan in `_last_mission` (None:
        # not known yet), and the newest one PX4 has sent (0: it sends none).
        self._held_mission_id: int | None = None
        self._seen_mission_id = 0
        # --- ops plan + practice (practice.py) ------------------------------
        # The plan is held for every daemon; injecting its faults needs
        # --practice, a person's statement that the vehicle is simulated.
        self.practice = Practice(practice, sim_api, execute=self._practice_execute,
                                 changed=self._practice_changed)
        # The current mission item, for waypoint-triggered faults. Mav thread
        # writes, asyncio thread reads; an int, so no lock.
        self._mission_seq: int | None = None
        # A link_loss drill: until this monotonic ms, gs neither hears nor
        # speaks on the MAVLink link (0 = off). A deadline rather than a flag,
        # so the blackout ends on time even if the tick that clears it stalls.
        self._blackout_until = 0
        # Command ids gs issued for a fault -> (fault id, "fire" | "clear").
        self._practice_cmds: dict[str, tuple[str, str]] = {}

    # --- MAVLink ingest ------------------------------------------------------
    def _on_reopen(self) -> None:
        """Reset the per-link state a reopen invalidates (H5).

        `_vehicle` locks onto the first autopilot heartbeat and is never
        released on a live link -- that is what keeps a companion computer from
        overwriting vehicle state. Across a reopen it is a trap: unplug the USB
        autopilot, attach the radio to an aircraft with a different MAV_SYS_ID,
        and the `src != self._vehicle` guard silently drops every message from
        it. The console shows `connecting` forever with a perfectly healthy
        radio, and commands keep going to a sysid that is not there. A reopened
        link is a new link, so it starts with nothing locked.

        `_last_pos_boot_ms` goes with it: the new vehicle's uptime clock is
        unrelated to the old one's, and a lower value would be rejected as a
        reordered frame."""
        if self._vehicle is not None:
            print(f"[gs] link reopened: releasing vehicle lock on sysid {self._vehicle[0]}")
        # BEFORE releasing the lock, and before the lock is dropped below: every
        # in-flight handshake belonged to the link that just went away. This
        # used to be missing entirely, and the reopen docstring's own scenario
        # is what made it dangerous -- unplug the autopilot, attach the radio to
        # a different airframe, and an arm or a PARAM_SET still in `_pending`
        # was re-sent on the new link, addressed to TARGET_SYSTEM because the
        # sysid lock had just been dropped. The client was then told
        # accepted/timeout about an aircraft it never aimed at.
        aborted = (self._abandon_in_flight("link reopened")
                   + self._refuse_queued_writes("not sent: the link was down"))
        if aborted:
            print(f"[gs] link reopen abandoned: {', '.join(aborted)}")
        self._last_pos_boot_ms = -1
        self._boot_suspect = None
        self._reboot_times.clear()
        self._storm_reported = False
        # The track, the fence and mission read from the vehicle and the table of
        # position senders all describe the aircraft that was on the old link.
        # Kept, a console opened after the radio moved to another airframe was
        # handed the first one's track and fence as this one's.
        self._forget_run()
        self._pos_peers.clear()
        self._last_req_at.clear()   # re-request the extra streams on the new link
        self._req_tries.clear()     # ...promptly, not at the backed-off rate
        self._param_types.clear()   # a different airframe may type names differently
        self._forget_output_map()   # ...and wire its outputs differently
        self._trim_at.clear()       # the new link is back on PX4's defaults
        self._trim_tries.clear()
        # `_vehicle` and `_src_at` are read by the OTHER threads (the broadcast
        # loop copies `_src_at`), and every other access to them takes this lock.
        with self._lock:
            self._vehicle = None
            # The packs are NOT forgotten here. A reopen is usually the same
            # aircraft back after a radio drop, and forgetting them re-announced
            # every pack as "heard for the first time" and lost a pack that had
            # gone silent or locked out during the outage. They go only when a
            # DIFFERENT sysid locks (_forget_packs, from _on_mav). Their ages
            # are kept with them: a pack's silence clock runs on link time.
            for group in [g for g in self._src_at if not g.startswith("pack")]:
                del self._src_at[group]     # the new link's streams have their own ages
            for slot in range(1, MPPT_SLOTS + 1):
                for k in MPPT_KEYS:
                    self.latest.pop(f"mppt{slot}{k}", None)
        # The next vehicle may run other firmware: read its metadata again. The
        # current decoder stays until that copy replaces it.
        for cid in list(self._mode_verify):
            self._report(cid, ok=False, result=-1, text="link reopened before the mode was confirmed")
        self._mode_verify.clear()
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
        """Say something once per session (and so record it once): a thing that
        is wrong on every message must not be repeated at the message rate."""
        if key not in self._said_once:
            self._said_once.add(key)
            self._say(severity, text + " Said once.")

    def _open_with_retry(self) -> Any:
        """Open the DECLARED endpoint, retrying with backoff: the same one every
        time, first open and reopen alike. A serial device that is not plugged
        in yet, or a TCP peer that is not up, must not kill the daemon; a
        serial port another process holds is not opened at all (endpoint.py),
        and consoles are told why the link is down."""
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
            print(f"[gs] listening for MAVLink on {endpoint} "
                  f"({self.link_budget_bps:.0f} B/s budget)")
            caveat = _endpoint.caveat(endpoint, unchecked)
            self._record("link", text=f"opened {endpoint}" + (f". {caveat}" if caveat else ""),
                         endpoint=endpoint, reopens=self.link_reopens,
                         holderCheck="partial" if unchecked else "complete",
                         uncheckedPids=unchecked)
            if caveat:
                self._once(("unchecked", caveat), 4, caveat)
            return conn

    def _record_sends(self, conn: Any) -> None:
        """Log what gs transmits, and count the writes that failed, by wrapping
        the one place it leaves. pymavlink's serial write returns -1 rather
        than raising (see SERIAL_WRITE_TIMEOUT_S); the mav loop reads the count.

        Every send helper in pymavlink -- command_long_send, param_set_send,
        mission_item_int_send -- ends at `conn.write`, so wrapping that covers
        all of them and cannot be forgotten when a new one is added. Wrapping
        each call site instead would have been a list to keep in step with the
        code, and that list is wrong the first time somebody adds a message.

        Commands are the half of a debrief that says what the OPERATOR did; a
        log of only what arrived answers "what did the aircraft do" and leaves
        "what were we asking it to do" to memory."""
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
        conn = self._open_with_retry()
        errors = 0
        while True:
            self.watchdog.beat("mav")
            if self._write_failures >= LINK_WRITE_FAILURES_BEFORE_REOPEN:
                # The peer stopped taking bytes (a wedged USB device, a radio
                # holding flow control). Reopening is the only cure gs has.
                print(f"[gs] {self._write_failures} writes in a row timed out; reopening the link")
                try:
                    conn.close()
                except Exception:
                    pass
                self.link_reopens += 1
                conn = self._open_with_retry()
                errors = 0
                continue
            try:
                msg = conn.recv_match(blocking=True, timeout=0.5)
                if msg is not None and self._blacked_out():
                    msg = None      # a link_loss drill: nothing arrives
                if self.flight_log is not None and msg is not None:
                    # The raw frame, not a re-encode: a log is evidence, and a
                    # re-encode records what gs believes rather than what the
                    # aircraft said. The two differing is the kind of thing a
                    # log exists to settle.
                    self.flight_log.write(msg.get_msgbuf(), msg.get_msgId())
                # UDP/TCP connections expose the sender; serial has no peer.
                addr = getattr(conn, "last_address", None)
                self._mav_peer = (f"{addr[0]}:{addr[1]}"
                                  if isinstance(addr, tuple) and len(addr) >= 2
                                  else None)
                errors = 0
            except Exception as exc:  # malformed packet / transient socket error
                errors += 1
                print(f"[gs] mavlink recv error: {exc}")
                msg = None
                if errors >= LINK_RECV_ERRORS_BEFORE_REOPEN:
                    # The link itself is broken (unplugged radio, dead TCP peer):
                    # reopen rather than spin on a dead descriptor.
                    try:
                        conn.close()
                    except Exception:
                        pass
                    self.link_reopens += 1
                    time.sleep(LINK_REOPEN_MIN_S)
                    conn = self._open_with_retry()
                    errors = 0
                    continue
                time.sleep(0.05)  # bound the error rate; never busy-loop
            # A bug in any handler must never take the link down with it: log the
            # traceback and keep serving. (A dead mav thread looks exactly like a
            # dead radio from the console, which is the worst failure to debug.)
            try:
                # First, unconditionally: PX4 must keep hearing from us even if
                # nothing else is going well on this link.
                self._service_heartbeat(conn)
                if msg is not None:
                    self._on_mav(conn, msg)
                # Drain queued commands and drive retries/timeouts on THIS thread, so
                # all pymavlink sends share the one connection. recv's 0.5 s timeout
                # bounds the retry/timeout resolution even when there's no traffic.
                self._service_commands(conn)
                self._service_params(conn)
                self._service_misc(conn)
                self._service_missions(conn)
                self._service_event_metadata(conn)
                self._service_packs()
                # A chunked status message whose last chunk was lost would
                # otherwise sit in the buffer forever; the operator gets what
                # arrived, marked as partial. See _on_statustext.
                self._expire_text_runs()
            except Exception:
                self.handler_errors += 1
                print(f"[gs] handler error (link kept alive):\n{traceback.format_exc()}")

    @property
    def tsys(self) -> int:
        return self._vehicle[0] if self._vehicle else TARGET_SYSTEM

    @property
    def tcomp(self) -> int:
        return self._vehicle[1] if self._vehicle else TARGET_COMPONENT

    def _send_command_long(self, conn: Any, mav_cmd: int, params: list[float], confirmation: int) -> None:
        conn.mav.command_long_send(
            self.tsys, self.tcomp, mav_cmd, confirmation, *params)

    def _service_heartbeat(self, conn: Any) -> None:
        """Mav-thread: announce ourselves to PX4 as a ground station, 1 Hz.

        This is not cosmetic. Without it PX4's commander never sees a data link
        at all (see GCS_HEARTBEAT_MS) and will run the datalink-loss failsafe
        mid-flight with a perfectly healthy radio. We declare MAV_TYPE_GCS with
        MAV_AUTOPILOT_INVALID -- the same identity QGC uses, and the identity
        our own _on_mav ignores, so a second gs on the link can never be
        mistaken for the vehicle."""
        now = _mono_ms()
        if now - self._hb_at < GCS_HEARTBEAT_MS:
            return
        self._hb_at = now
        m = mavutil.mavlink
        try:
            conn.mav.heartbeat_send(m.MAV_TYPE_GCS, m.MAV_AUTOPILOT_INVALID, 0, 0,
                                    m.MAV_STATE_ACTIVE)
        except Exception as exc:
            print(f"[gs] gcs heartbeat failed: {exc}")

    def _service_commands(self, conn: Any) -> None:
        """Mav-thread: accept newly queued commands, (re)send due ones, and time
        out those that never got a COMMAND_ACK. Never fire-and-forget."""
        now = _mono_ms()
        # 1. Admit new commands from the WS thread.
        for item in _drain(self._cmd_queue):
            self._pending[item["id"]] = {**item, "tries": 0, "last_send_ms": 0,
                                         "expect_mode": expected_mode(item["mav_cmd"], item["params"])}
        # 2. Mode commands PX4 accepted but has not (yet) carried out.
        for cid, v in list(self._mode_verify.items()):
            if now > v["until"]:
                del self._mode_verify[cid]
                with self._lock:
                    current = self.latest.get("mode") or "an unknown mode"
                self._report(cid, ok=False, result=mavutil.mavlink.MAV_RESULT_ACCEPTED,
                             text=f"PX4 accepted it but stayed in {current}"
                                  + (f": {v['reason']}" if v["reason"] else ""))
        # 3. Send / retry / expire.
        for cid, e in list(self._pending.items()):
            if e.get("in_progress_ms"):
                # PX4 said IN_PROGRESS: stop resending, wait (bounded) for the final ack.
                if now - e["in_progress_ms"] > CMD_IN_PROGRESS_MS:
                    del self._pending[cid]
                    self._report(cid, ok=False, result=-1, text="timeout (in progress)")
                    self._owe_late_acks(e["mav_cmd"], now)
                continue
            if now - e["last_send_ms"] < CMD_RETRY_MS:
                continue
            if e["tries"] >= CMD_MAX_TRIES:
                del self._pending[cid]
                self._report(cid, ok=False, result=-1, text="timeout")
                self._owe_late_acks(e["mav_cmd"], now)
                continue
            try:
                self._send_command_long(conn, e["mav_cmd"], e["params"], e["tries"])
            except Exception as exc:
                del self._pending[cid]
                self._report(cid, ok=False, result=-1, text=f"send error: {exc}")
                continue
            e["tries"] += 1
            e["last_send_ms"] = now

    def _owe_late_acks(self, mav_cmd: int, now: int) -> None:
        """One ACK, not one per send: a timeout usually means the ACKs were LOST,
        and owing all of them would swallow the operator's immediate retry's
        replies until it timed out too. One swallowed reply costs that retry a
        single resend; it has CMD_MAX_TRIES."""
        self._ack_echoes[mav_cmd] = {"n": 1, "until": now + LATE_ACK_WINDOW_MS, "late": 1}

    def _report(self, cid: str, ok: bool, result: int, text: str, final: bool = True) -> None:
        """Hand a command result to the asyncio loop for WS delivery. `final=False`
        is an interim (IN_PROGRESS) notice: the client keeps waiting for the real one."""
        loop = self._loop
        if loop is not None:
            loop.call_soon_threadsafe(
                self._emit_ack, {"id": cid, "ok": ok, "result": result, "text": text, "final": final})

    # --- the session's event log (flightlog.py write_event) -------------------
    def _record(self, kind: str, **fields: Any) -> None:
        log = self.flight_log
        if log is None:
            return
        log.write_event(kind, **fields)
        if log.events_error and not self._events_error_told:
            # Told once, to every console: from here on what gs says is on
            # screen only. (The flag first: _say comes back through here.)
            self._events_error_told = True
            self._say(2, f"the event log can no longer be written ({log.events_error}). "
                         "Messages from now on are shown here but NOT saved: note by hand "
                         "anything you will need after the flight.")

    def _say(self, severity: int, text: str) -> None:
        """Something gs itself has to tell the operator: the daemon's log, every
        console, and (through _broadcast) the event log."""
        print(f"[gs] {text}")
        self._broadcast({"type": "statustext", "severity": severity,
                         "text": f"gs: {text}", "t": _now_ms()})

    # --- broadcast helper (mav thread -> all clients) ------------------------
    def _broadcast(self, obj: dict[str, Any]) -> None:
        """Fan a message to every client from the mav thread (schedules the actual
        send on the asyncio loop, which owns the websockets)."""
        if obj.get("type") == "fence":
            self._last_fence = obj
        if obj.get("type") == "statustext":
            # Every status text is saved, whoever is or is not connected.
            self._record("pack" if obj.get("source") == "pack" else "statustext",
                         **{k: v for k, v in obj.items() if k not in ("type", "t")})
        loop = self._loop
        if loop is not None:
            loop.call_soon_threadsafe(self._do_broadcast, dumps(obj), obj.get("type", "event"))

    def _drop_slow_clients(self) -> int:
        """Close any console whose unsent backlog is running away.

        `websockets.broadcast` is deliberately NOT flow-controlled -- from its
        own docs, it "pushes the message synchronously to all connections even
        if their write buffers are overflowing... messages will pile up in its
        write buffer until the connection times out". That is the right
        primitive here (one serialisation, no awaiting, so no console can delay
        another or the 25 Hz tick), but it makes the backlog OUR memory, in the
        flight-critical process, on a Pi. The relay had exactly this defect and
        was given a guard; the hub, which matters more, had none -- three
        broadcast sites and no write-buffer check anywhere in this file.

        The 5 s ping/5 s timeout usually reclaims a vanished console first, so
        this is the backstop for a socket that answers pings while its data path
        is wedged. The threshold is deliberately well past what the ping cycle
        allows (~10 s of 25 Hz telemetry) so that a console which is merely
        briefly behind is not disconnected -- dropping one costs the operator
        their command authority until they reconnect, which is its own hazard.
        """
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
                    # Say it: the operator is about to find the command bar
                    # inert and deserves to know why.
                    self._commander = None
                    print("[gs] the COMMANDER's console was dropped for a "
                          f"{buffered} B backlog; authority released")
                    self._record("commander", text="command released: the commander's console "
                                                   f"was dropped for a {buffered} B backlog",
                                 peer=None)
                # Fire-and-forget: closing must not delay the telemetry tick.
                try:
                    asyncio.get_running_loop().create_task(
                        ws.close(code=1013, reason="too slow"))
                except RuntimeError:
                    pass
        if dropped:
            print(f"[gs] dropped {dropped} console(s) over "
                  f"{CLIENT_BACKLOG_MAX_BYTES} B of unsent telemetry")
        return dropped

    def _do_broadcast(self, payload: str, kind: str = "event") -> None:
        self._drop_slow_clients()
        if self._clients:
            websockets.broadcast(self._clients, payload)
        if self.relay is not None:
            self.relay.offer(payload, kind)

    def _report_param_ack(self, job: dict[str, Any], ok: bool, text: str) -> None:
        """Route a param_set result back to the originating client."""
        if ok and job.get("retyped"):
            # Worth saying: the client's idea of this parameter's type was
            # wrong, and silently fixing it would leave that bug in place.
            text = f"{text} (sent as the vehicle's own type)"
        loop = self._loop
        if loop is not None:
            loop.call_soon_threadsafe(self._emit_param_ack, {
                "id": job["id"], "name": job["name"], "value": job["value"],
                "ok": ok, "text": text,
            })

    def clamp_stream_hz(self, msg_id: int, hz: float) -> float:
        """Cap a requested stream rate to the link's budget, visibly.

        An operator picking a rate in the UI cannot know the link's budget, so a
        50 Hz request off a phone would saturate a telemetry radio and drop the
        commands it is competing with. Capping is announced on the statustext
        channel rather than applied in silence, because a rate that was quietly
        changed is indistinguishable from one the autopilot refused.

        Both stream paths call this -- the tracked `set_message_interval`
        command and the legacy unacked `{type:"stream"}` message -- so the
        budget cannot be escaped by choosing the older spelling.
        """
        if hz <= 0 or not math.isfinite(hz):
            return hz
        cap = budgeted_hz(self.link_budget_bps, msg_id, shares=1)
        if hz <= cap:
            return hz
        self._broadcast({
            "type": "statustext", "severity": 4,
            "text": f"msg {msg_id}: {hz:g} Hz exceeds the link budget, "
                    f"capped at {cap:.1f} Hz",
            "t": _now_ms()})
        return cap

    def _service_event_metadata(self, conn: Any) -> None:
        """Read the vehicle's own event metadata over MAVLink FTP (see ftp.py),
        unless the operator named a file. One request in flight at a time, so
        on a radio this costs a trickle, not a burst."""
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
                print(f"[gs] PX4 event metadata read from the vehicle "
                      f"({len(job.data)} B over MAVLink FTP)")
                return
        self._meta_failures += 1
        backoff = min(META_RETRY_MAX_MS, META_RETRY_MIN_MS * 2 ** (self._meta_failures - 1))
        self._meta_next_try_ms = now + backoff
        if self._meta_failures == 1 or backoff == META_RETRY_MAX_MS:
            print(f"[gs] could not read event metadata from the vehicle: {job.error}; "
                  f"retrying in {backoff / 1000:.0f} s")

    # --- misc fire-and-forget sends (legacy stream control) ------------------
    # The unacked `{type:"stream"}` message, kept for clients written against
    # the Phase 5 contract. The console now sends stream changes as a tracked
    # `set_message_interval` command instead, so it learns whether PX4 took
    # the rate; anything arriving here still gets the old best-effort send.
    #
    # The Hz -> microseconds mapping is NOT repeated here: it comes from
    # build_command, so the two paths cannot drift into disagreeing about what
    # "0 Hz" means.
    def _service_misc(self, conn: Any) -> None:
        for item in _drain(self._misc_queue):
            if item.get("kind") == "stream":
                # The clamp runs on the REQUEST, in Hz, before build_command
                # turns it into a period: the budget is expressed in Hz and the
                # operator asked in Hz, so that is where capping is meaningful.
                try:
                    msg_id = int(item["msgId"])
                    hz = float(item.get("hz") or 0)
                except (TypeError, ValueError, KeyError):
                    print(f"[gs] ignoring malformed stream request: {item}")
                    continue
                hz = self.clamp_stream_hz(msg_id, hz)
                try:
                    mav_cmd, params = build_command("set_message_interval", {
                        "msgId": msg_id, "hz": hz,
                    })
                except (ValueError, TypeError) as exc:
                    print(f"[gs] ignoring malformed stream request: {item} ({exc})")
                    continue
                try:
                    self._send_command_long(conn, mav_cmd, params, 0)
                except Exception as exc:
                    print(f"[gs] stream request failed: {exc}")

    # --- the vehicle's output map ----------------------------------------------
    def _forget_output_map(self) -> None:
        with self._lock:
            self._outmap.clear()
        self._outmap_tries = 0
        self._outmap_asked_at = -OUTPUT_MAP_RETRY_MS

    def _request_output_map(self, conn: Any, now: int) -> None:
        """Read the output-map params the vehicle has not answered yet, by name.
        A param a vehicle does not have (a SITL build has no HIL_ACT_*) never
        answers, so the asking stops after OUTPUT_MAP_TRIES rounds per boot."""
        if (self._vehicle is None or self._outmap_tries >= OUTPUT_MAP_TRIES
                or now - self._outmap_asked_at < OUTPUT_MAP_RETRY_MS):
            return
        with self._lock:
            missing = [n for n in OUTPUT_MAP_PARAMS if n not in self._outmap]
        if not missing:
            return
        self._outmap_asked_at, self._outmap_tries = now, self._outmap_tries + 1
        for name in missing:
            try:
                conn.mav.param_request_read_send(self.tsys, self.tcomp,
                                                 name.encode("ascii"), -1)
            except Exception as exc:
                print(f"[gs] output-map param read failed: {exc}")
                return

    # --- param protocol (hand-rolled, mav thread) ----------------------------
    def _service_params(self, conn: Any) -> None:
        now = _mono_ms()
        # 1. Admit new param jobs from the WS thread.
        for item in _drain(self._param_queue):
            if item["kind"] == "refresh":
                if self._param_refresh_active:
                    # Two tabs clicking Refresh must not double the radio load.
                    # Say so rather than dropping it in silence: a client that
                    # hears nothing cannot tell its request from a lost one,
                    # and the console used to clear its table on the strength
                    # of a request that was never going to be acted on.
                    self._broadcast({"type": "param_progress",
                                     "received": len(self._param_received),
                                     "count": self._param_count,
                                     "note": "a refresh is already in progress"})
                    continue
                self._start_param_refresh(conn)
            elif item["kind"] == "set":
                self._start_param_set(conn, item)

        # 1b. Ask for the vehicle's output map until it is in (OUTPUT_MAP_PARAMS).
        self._request_output_map(conn, now)

        # 2. Flush the coalesced PARAM_VALUE batch (time- or size-triggered).
        if self._param_batch and (now - self._param_batch_at >= PARAM_BATCH_MS
                                  or len(self._param_batch) >= PARAM_BATCH_MAX):
            self._flush_param_batch()

        # 3. During an active refresh, re-request any gaps once the stream goes quiet.
        if self._param_refresh_active:
            got = len(self._param_received)
            if self._param_count and got >= self._param_count:
                self._param_refresh_active = False
                if self._param_batch:
                    self._flush_param_batch()  # every value precedes the done marker
                self._broadcast({"type": "param_progress", "received": got,
                                 "count": self._param_count, "done": True})
            elif self._param_paced:
                self._service_param_paced(conn, now, got)
            elif now - self._param_last_rx_ms > PARAM_GAP_QUIET_MS:
                self._param_gap_sweeps += 1
                if self._param_gap_sweeps > PARAM_GAP_MAX_SWEEPS:
                    # The vehicle stopped answering: fail loudly, don't poll forever.
                    self._param_refresh_active = False
                    if self._param_batch:
                        self._flush_param_batch()
                    self._broadcast({"type": "param_progress", "received": got,
                                     "count": self._param_count, "done": True,
                                     "error": "timeout"})
                elif self._param_count == 0:
                    # Never saw a single PARAM_VALUE: re-kick the whole list.
                    try:
                        conn.mav.param_request_list_send(self.tsys, self.tcomp)
                    except Exception:
                        pass
                    self._param_last_rx_ms = now
                elif (not self._param_relisted
                      and got < self._param_count // 2):
                    # Most of the table is missing: the list was cut short (PX4
                    # still booting). One whole list is cheaper than hundreds of
                    # single reads; once only, so a vehicle that keeps cutting
                    # it short falls through to the reads below.
                    self._param_relisted = True
                    try:
                        conn.mav.param_request_list_send(self.tsys, self.tcomp)
                    except Exception:
                        pass
                    self._param_last_rx_ms = now
                else:
                    missing = [i for i in range(self._param_count) if i not in self._param_received]
                    for idx in missing[:PARAM_GAP_READS]:  # bounded per tick
                        try:
                            conn.mav.param_request_read_send(
                                self.tsys, self.tcomp, b"", idx)
                        except Exception:
                            pass
                    self._param_last_rx_ms = now  # back off before the next sweep

        # 4. Retry / time out pending param_sets awaiting their echoed PARAM_VALUE.
        for name, job in list(self._param_set_pending.items()):
            if now - job["last_send_ms"] < PARAM_SET_TIMEOUT_MS:
                continue
            if job["tries"] >= PARAM_SET_MAX_TRIES:
                del self._param_set_pending[name]
                self._report_param_ack(job, ok=False, text="timeout")
                continue
            self._send_param_set(conn, job)

    def _abandon_in_flight(self, reason: str) -> list[str]:
        """Fail every in-flight handshake with `reason`, and say what was lost.

        Shared by the two events that invalidate everything addressed to the
        thing on the other end: a vehicle reboot, and a link reopen. It was
        written for the reboot path only, and `_on_reopen` -- which can be
        handing the link to a DIFFERENT airframe -- did not call it, so an arm
        pressed just before a radio drop was retransmitted on the new link to
        whatever answered there. See _on_reopen.

        Must not be called with `self._lock` held: reporting transmits.
        """
        aborted: list[str] = []
        if self._param_refresh_active:
            self._param_refresh_active = False
            if self._param_batch:
                self._flush_param_batch()
            self._broadcast({"type": "param_progress",
                             "received": len(self._param_received),
                             "count": self._param_count, "done": True,
                             "error": reason})
            aborted.append("param refresh")
        for name, job in list(self._param_set_pending.items()):
            del self._param_set_pending[name]
            self._report_param_ack(job, ok=False, text=reason)
            aborted.append(f"param set {name}")
        op = self._mission
        if op is not None:
            self._mission = None
            if op["op"] == "upload":
                self._report_mission_ack(op.get("id"), ok=False, result=-1,
                                         text=reason, ack_type=op["ack_type"])
            else:
                self._download_failed(op, reason, retry=False)
            aborted.append(f"{op['rtype']} {op['op']}")
        # Commands in flight are addressed to a vehicle that never saw them.
        for cid in list(self._pending):
            del self._pending[cid]
            self._report(cid, ok=False, result=-1, text=reason)
            aborted.append("command")
        return aborted

    def _refuse_queued_writes(self, reason: str) -> list[str]:
        """Answer every WRITE still waiting in a queue with `reason`, unsent.

        The queues are drained only while a link is open: with the radio
        unplugged the mav thread sits in _open_with_retry, and what a console
        sent meanwhile waited here for as long as the outage lasted and went
        out the moment a link came up -- an arm pressed at a dead link, carried
        out minutes later, on whichever aircraft answered. _abandon_in_flight
        covers what had been admitted; this is the same rule for what had not.

        Reads (a param refresh, a plan pull) stay queued: late, they are
        harmless, and a console asks for both as it connects."""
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
        """Drop what gs keeps about one vehicle's run: its track, the plans read
        from it and where it was in them. A reboot starts a new run; a reopened
        link may be a different aircraft."""
        self._track.clear()
        self._was_armed = None
        self._last_fence = None
        self._last_mission = None
        self._plan_want = None
        self._plan_gave_up = False
        self._foreign_mission_at = 0
        self._held_mission_id = None
        self._seen_mission_id = 0
        self._mission_seq = None

    def _on_vehicle_reboot(self, now: int, boot_ms: int) -> None:
        """The vehicle restarted. Abandon everything addressed to the instance
        that is gone, and say so.

        Every in-flight handshake was a conversation with a process that no
        longer exists: the autopilot will not answer a PARAM_SET it never
        received, or ask for the next item of an upload it has forgotten. Left
        alone they each sit until their own timeout and then report `timeout`,
        which tells the operator the link is bad when the truth is that the
        vehicle rebooted -- a much more useful thing to know, and a different
        action.

        Clients also hold state a reboot invalidates. Params are the dangerous
        one: PX4 reverts anything that was not saved, so a console that keeps
        showing the pre-reboot values will show an edit as applied when the
        vehicle has dropped it. gs holds no param cache of its own, so this is
        broadcast rather than handled here."""
        now_mono = _mono_ms()
        self._forget_output_map()   # a reboot (HITL setup does two) may rewire outputs
        self._reboot_times = [t for t in self._reboot_times
                              if now_mono - t < REBOOT_STORM_WINDOW_MS]
        self._reboot_times.append(now_mono)
        if len(self._reboot_times) > REBOOT_STORM_MAX:
            # Not a vehicle rebooting. See REBOOT_STORM_MAX.
            if not self._storm_reported:
                self._storm_reported = True
                sysid = self._vehicle[0] if self._vehicle else "?"
                peers = sorted(self._pos_peers.items(), key=lambda kv: -kv[1])
                where = (", ".join(f"{a} ({n} frames)" for a, n in peers)
                         if peers else "a link that does not report peer addresses")
                text = (f"two sources appear to share sysid {sysid}: the uptime "
                        f"clock keeps restarting, which one vehicle cannot do. "
                        f"Position frames came from: {where}. Two addresses means "
                        f"a second autopilot or a router merging streams; one "
                        f"address means one sender whose clock really is "
                        f"restarting, or a serial link that cannot say.")
                print(f"[gs] {text}")
                self._broadcast({"type": "statustext", "severity": 3,
                                 "text": f"gs: {text}", "t": _now_ms()})
            # Abort nothing: the aborting is what made this unusable, and there
            # is no reboot to recover from.
            return
        self._storm_reported = False
        print(f"[gs] vehicle rebooted (uptime restarted at {boot_ms} ms)")
        # A new run: its track starts here, not where the last one ended.
        self._forget_run()
        aborted = self._abandon_in_flight("vehicle rebooted")
        # The extra streams have to be re-requested: the new instance is back on
        # PX4's defaults and never saw our SET_MESSAGE_INTERVALs. The backoff
        # resets too, or a reboot after a long quiet spell would wait a minute
        # before asking -- see _request_message.
        self._last_req_at.clear()
        self._req_tries.clear()
        self._broadcast({"type": "vehicle_reboot", "bootMs": boot_ms, "t": _now_ms(),
                         "aborted": aborted})

    def _paced_read(self, conn: Any, idx: int) -> None:
        try:
            conn.mav.param_request_read_send(self.tsys, self.tcomp, b"", idx)
        except Exception as exc:
            print(f"[gs] param_request_read({idx}) failed: {exc}")
            return
        self._param_req_at[idx] = _mono_ms()

    def _service_param_paced(self, conn: Any, now: int, got: int) -> None:
        """Walk the param indices at a rate the link can spare.

        The alternative, PARAM_REQUEST_LIST, hands the pacing to the autopilot,
        which sends as fast as the link allows and starves everything else --
        including the COMMAND_ACK for an arm the operator just pressed. Here gs
        issues the reads, so the rate is ours to choose."""
        if now - self._param_last_rx_ms > PARAM_PACED_STALL_MS:
            # Asking and getting nothing: fail loudly rather than poll forever.
            self._param_refresh_active = False
            if self._param_batch:
                self._flush_param_batch()
            self._broadcast({"type": "param_progress", "received": got,
                             "count": self._param_count, "done": True,
                             "error": "timeout"})
            return
        if self._param_count == 0:
            # Still bootstrapping: re-read index 0 until it answers.
            if now - self._param_req_at.get(0, 0) >= PARAM_READ_RETRY_MS:
                self._paced_read(conn, 0)
            return
        # How many reads this tick is allowed, from the elapsed time and the rate.
        # The first tick after the count arrives gets a full burst: the budget
        # has been idle through the bootstrap, and making this tick wait out one
        # interval meant the walk did not start at all until the next one.
        interval_ms = 1000.0 / param_read_hz(self.link_budget_bps)
        allowed = (PARAM_READ_BURST if self._param_paced_at == 0
                   else int((now - self._param_paced_at) / interval_ms))
        if allowed <= 0:
            return
        # Resume the walk where it left off rather than rescanning from zero.
        # This runs once per mav-loop iteration, i.e. once per received message,
        # so a scan from 0 over ~1000 params came to tens of thousands of index
        # checks per second -- on a Raspberry Pi, to issue at most 8 reads. The
        # cursor wraps once per pass, which also interleaves retries of indices
        # that never answered with new ones instead of letting the early ones
        # consume every burst.
        budget = min(allowed, PARAM_READ_BURST)
        sent = 0
        scanned = 0
        idx = self._param_next_idx
        while sent < budget and scanned < self._param_count:
            if idx >= self._param_count:
                idx = 0
            scanned += 1
            if idx in self._param_received:
                idx += 1
                continue
            if now - self._param_req_at.get(idx, 0) < PARAM_READ_RETRY_MS:
                idx += 1          # already asked recently; wait for the answer
                continue
            self._paced_read(conn, idx)
            sent += 1
            idx += 1
        self._param_next_idx = idx
        if sent:
            self._param_paced_at = now

    def _start_param_refresh(self, conn: Any) -> None:
        self._param_received.clear()
        self._param_count = 0
        self._param_refresh_active = True
        self._param_last_progress = 0
        self._param_gap_sweeps = 0
        self._param_relisted = False
        self._param_last_rx_ms = _mono_ms()
        self._param_req_at.clear()
        self._param_paced_at = 0
        self._param_next_idx = 0
        # Strategy follows the transport, like the stream rates do. A fat pipe
        # gets the fast path it has always had; a radio gets paced reads so a
        # refresh cannot starve the commands (see PARAM_PACED_BELOW_BPS).
        self._param_paced = self.link_budget_bps < PARAM_PACED_BELOW_BPS
        if self._param_paced:
            print(f"[gs] param refresh: paced "
                  f"({param_read_hz(self.link_budget_bps):.0f}/s, "
                  f"{PARAM_LINK_SHARE:.0%} of a {self.link_budget_bps:.0f} B/s link)")
            # One read of index 0 bootstraps the total: PARAM_VALUE carries
            # param_count, so we learn the size without asking for the flood.
            self._paced_read(conn, 0)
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
            # The type the VEHICLE reported for this parameter beats the one the
            # client offered. PX4 compares the type on a PARAM_SET and silently
            # IGNORES a write whose type does not match -- no refusal, no ack,
            # nothing. gs then retried, timed out, and told the operator
            # "timeout", which points at the radio for what is actually a type
            # mismatch. MEASURED against real PX4: writing the int parameter
            # MAV_SYS_ID as REAL32 produced exactly that.
            #
            # This is not the value cache gs deliberately does not keep. A
            # value is state that a reboot invalidates; a parameter's TYPE is a
            # property of the firmware, and gs has already seen it on every
            # PARAM_VALUE it forwarded. Using it costs a dict and removes a
            # whole class of silent failure, including for clients that cannot
            # know the type -- a script, or a console that has not read the
            # table yet, where `ptype` is optional and defaults to REAL32.
            name = str(item.get("name") or "")
            known = self._param_types.get(name)
            offered = item.get("ptype")
            if known is not None:
                job["ptype"] = known
                job["retyped"] = (offered is not None and int(offered) != known)
            else:
                job["ptype"] = int(offered or mavutil.mavlink.MAV_PARAM_TYPE_REAL32)
            if not job["name"] or len(job["name"]) > 16:
                raise ValueError("param name must be 1-16 chars")
            job["name"].encode("ascii")
        except (TypeError, ValueError, KeyError, UnicodeEncodeError) as exc:
            self._report_param_ack(job, ok=False, text=f"bad request: {exc}")
            return
        prior = self._param_set_pending.get(job["name"])
        if prior is not None:
            # A second set of the same name used to overwrite the first job
            # silently: its client never got an answer, and the FIRST value's
            # echo, arriving next, "rejected" the second set. The first is
            # answered now, and its value is remembered so its echo is
            # recognised as stale rather than as the vehicle refusing.
            self._report_param_ack(prior, ok=False, text="superseded by a newer set")
            job["stale"] = prior.get("stale", []) + [prior["value"]]
        self._param_set_pending[job["name"]] = job
        self._send_param_set(conn, job)

    def _send_param_set(self, conn: Any, job: dict[str, Any]) -> None:
        try:
            conn.mav.param_set_send(
                self.tsys, self.tcomp,
                job["name"].encode("ascii"), param_encode(job["value"], job["ptype"]), job["ptype"])
        except Exception as exc:
            name = job["name"]
            self._param_set_pending.pop(name, None)
            self._report_param_ack(job, ok=False, text=f"send error: {exc}")
            return
        job["tries"] += 1
        job["last_send_ms"] = _mono_ms()

    # --- mission protocol (hand-rolled, mav thread) --------------------------
    def _service_missions(self, conn: Any) -> None:
        now = _mono_ms()
        # 1. Admit queued mission jobs (one active op at a time).
        for job in _drain(self._mission_queue):
            kind = job["kind"]
            if kind == "set_current":
                # Fire-and-forget on the wire -- PX4 answers with MISSION_CURRENT
                # rather than an ack -- but the SEND either happened or it did
                # not, and the console was told neither way.
                try:
                    conn.mav.mission_set_current_send(self.tsys, self.tcomp, int(job["seq"]))
                except Exception as exc:
                    print(f"[gs] mission_set_current failed: {exc}")
                    self._report_mission_ack(job.get("id"), ok=False, result=-1,
                                             text=f"send error: {exc}",
                                             ack_type="mission_current_ack")
                else:
                    self._report_mission_ack(job.get("id"), ok=True, result=0,
                                             text=f"asked for waypoint {job['seq']}",
                                             ack_type="mission_current_ack")
                continue
            if self._mission is not None:
                # One op at a time; reject the newcomer rather than interleave handshakes.
                ack_type = job.get("ack_type", "mission_ack")
                if kind == "push":
                    self._report_mission_ack(job.get("id"), ok=False, result=-1, text="busy", ack_type=ack_type)
                else:
                    self._broadcast({"type": ack_type, "ok": False, "result": -1, "text": "busy"})
                continue
            if kind == "push":
                self._start_mission_upload(conn, job)
            elif kind == "pull":
                self._start_mission_download(conn, job)

        # 1b. The read gs owes on its own account (see PLAN_AUTO_QUIET_MS): only
        # with the slot free, and never while another station's transfer is
        # still being heard.
        want = self._plan_want
        if (want is not None and self._mission is None and self._vehicle is not None
                and now >= want["at"]
                and now - self._foreign_mission_at >= PLAN_AUTO_QUIET_MS):
            want["tries"] += 1
            self._start_mission_download(conn, {
                "mtype": MAV_MISSION_TYPE_MISSION, "rtype": "vehicle_mission",
                "ack_type": "mission_ack", "auto": True})

        # 2. Drive the active op's timeout / bounded retry (re-send the kickoff).
        op = self._mission
        if op is not None and now - op["last"] > MISSION_OP_TIMEOUT_MS:
            if op["tries"] >= MISSION_MAX_TRIES:
                self._mission = None
                if op["op"] == "upload":
                    self._report_mission_ack(op.get("id"), ok=False, result=-1, text="timeout",
                                             ack_type=op["ack_type"])
                else:
                    self._download_failed(op, "timeout")
            elif op.get("kickoffs", 0) > MISSION_MAX_TRIES:
                # Backstop against a restart LOOP, which the ordinary `tries`
                # check cannot catch: `tries` resets to 0 on every bit of
                # progress -- right for bounding a stall, and exactly how the
                # pre-fix retry livelocked. Re-sending MISSION_COUNT made the
                # autopilot restart at seq 0, that request counted as progress,
                # the budget reset, and round it went. MEASURED at 5 % loss on a
                # 3.4 kB/s link: 39 restarts, no completion in 90 s, and no
                # timeout ever reported -- the console sits on "uploading"
                # forever, which is worse than a clean failure. Retransmitting
                # one item (below) removes the cause; this bounds the class.
                text = "timeout (restart loop)"
                if op["op"] == "upload":
                    self._report_mission_ack(op.get("id"), ok=False, result=-1,
                                             text=text, ack_type=op["ack_type"])
                else:
                    self._download_failed(op, text)
                self._mission = None
            else:
                op["tries"] += 1
                op["last"] = now
                try:
                    if op["op"] == "upload":
                        # A stall mid-transfer means ONE packet was lost: either
                        # the autopilot's MISSION_REQUEST_INT or our
                        # MISSION_ITEM_INT answering it. Re-sending MISSION_COUNT
                        # makes the autopilot discard everything and restart from
                        # seq 0, so a single lost frame costs the whole mission
                        # again -- and MISSION_MAX_TRIES gets spent retransmitting
                        # items that already arrived. MEASURED on a 3.4 kB/s /
                        # 120 ms link at 5 % loss: a 40-item upload burned all
                        # three kickoffs and took 9.4 s, with no margin left.
                        # So re-send the last item instead, and keep MISSION_COUNT
                        # for the one case it is right for -- the autopilot never
                        # answered the kickoff at all.
                        if op.get("last_seq") is None:
                            op["kickoffs"] = op.get("kickoffs", 0) + 1
                            conn.mav.mission_count_send(
                                self.tsys, self.tcomp, op["count"], op["mtype"])
                        else:
                            self._mission_send_item(conn, op["last_seq"])
                    elif op["count"] is None:
                        conn.mav.mission_request_list_send(
                            self.tsys, self.tcomp, op["mtype"])
                    else:
                        conn.mav.mission_request_int_send(
                            self.tsys, self.tcomp, op["next"], op["mtype"])
                except Exception as exc:
                    print(f"[gs] mission retry failed: {exc}")

    def _start_mission_upload(self, conn: Any, job: dict[str, Any]) -> None:
        ack_type = job["ack_type"]
        try:
            items = job.get("items") or []
            if not isinstance(items, list):
                raise ValueError("items must be a list")
            # A fence is checked before it goes anywhere, and its vertex counts
            # are derived here rather than trusted (see validate_fence_plan).
            if job["mtype"] == MAV_MISSION_TYPE_FENCE:
                items = validate_fence_plan(items)
            fields = [mission_item_fields(i, it) for i, it in enumerate(items)]
        except (ValueError, TypeError, AttributeError) as exc:
            self._report_mission_ack(job.get("id"), ok=False, result=-1, text=str(exc), ack_type=ack_type)
            return
        self._mission = {"op": "upload", "id": job.get("id"), "items": fields,
                         "count": len(fields), "last": _mono_ms(), "tries": 0,
                         "last_seq": None, "kickoffs": 1,
                         "mtype": job["mtype"], "rtype": job["rtype"], "ack_type": ack_type}
        try:
            conn.mav.mission_count_send(
                self.tsys, self.tcomp, len(fields), job["mtype"])
        except Exception as exc:
            self._mission = None
            self._report_mission_ack(job.get("id"), ok=False, result=-1, text=f"send error: {exc}", ack_type=ack_type)

    def _start_mission_download(self, conn: Any, job: dict[str, Any]) -> None:
        op = {"op": "download", "id": job.get("id"), "count": None,
              "items": {}, "next": 0, "last": _mono_ms(), "tries": 0,
              "mtype": job["mtype"], "rtype": job["rtype"], "ack_type": job["ack_type"],
              # `auto`: gs's own read, which fails quietly and is retried.
              # `verify`: the readback of an upload, which decides its ack.
              "auto": bool(job.get("auto")), "verify": job.get("verify")}
        self._mission = op
        try:
            conn.mav.mission_request_list_send(
                self.tsys, self.tcomp, job["mtype"])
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
        if op["mtype"] != MAV_MISSION_TYPE_MISSION:
            self._broadcast({"type": op["rtype"], "count": len(items), "items": items})
            return
        held = {"type": "vehicle_mission", "count": len(items), "items": items}
        self._last_mission = held
        # Bound to the next MISSION_CURRENT's id: the one this read answers.
        self._held_mission_id = None
        self._plan_want = None
        self._plan_gave_up = False
        verify = op.get("verify")
        if verify is not None:
            why = plan_difference(verify["sent"], items)
            self._broadcast(held)
            if why is None:
                self._report_mission_ack(verify["id"], ok=True, result=0, ack_type=op["ack_type"],
                                         text="accepted, and read back the same")
            else:
                self._report_mission_ack(
                    verify["id"], ok=False, result=-1, ack_type=op["ack_type"],
                    text=f"the vehicle holds a different plan than was sent: {why}")
        elif op.get("auto"):
            self._broadcast(held)
        else:
            # An operator's Download: `mission`, which a console takes as its
            # draft. `vehicle_mission` follows so that everything keeping "the
            # newest of each" (the relay, for its late joiners) holds the same plan.
            self._broadcast({"type": op["rtype"], "count": len(items), "items": items})
            self._broadcast(held)

    def _mission_send_item(self, conn: Any, seq: int) -> None:
        f = self._mission["items"][seq]
        conn.mav.mission_item_int_send(
            self.tsys, self.tcomp, seq, f["frame"], f["command"],
            f["current"], f["autocontinue"], f["param1"], f["param2"], f["param3"],
            f["param4"], f["x"], f["y"], f["z"], self._mission["mtype"])

    def _report_mission_ack(self, mid: Any, ok: bool, result: int, text: str,
                            ack_type: str = "mission_ack") -> None:
        loop = self._loop
        if loop is not None:
            loop.call_soon_threadsafe(
                self._emit_mission_ack,
                {"id": mid, "ok": ok, "result": result, "text": text, "ack_type": ack_type})

    def _spawn(self, coro: Any) -> None:
        """create_task + keep a strong ref (otherwise a pending task can be GC'd)."""
        task = asyncio.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def _emit_mission_ack(self, event: dict[str, Any]) -> None:
        self._spawn(self._deliver_mission_ack(event))

    async def _deliver_mission_ack(self, event: dict[str, Any]) -> None:
        mid = event.get("id")
        payload = {"type": event.get("ack_type", "mission_ack"), "id": mid, "ok": event["ok"],
                   "result": event["result"], "text": event["text"]}
        ws = self._pending_clients.pop(mid, None) if mid is not None else None
        if ws is not None:
            await self._send(ws, payload)
        else:
            self._do_broadcast(dumps(payload))

    def _request_message(self, conn: Any, tsys: int, tcomp: int, msg_id: int,
                         hz_max: float = REQUEST_HZ_MAX) -> None:
        """Ask the vehicle to stream a message, with a backoff that matters.

        The caller re-asks on every heartbeat for anything it has not seen, and
        this was throttled to once a second per message with no backoff and no
        end. That is fine when the stream eventually arrives, which is what the
        stand-in autopilot always did. Real PX4 ACCEPTS the request and then
        sends nothing, forever, whenever the vehicle has no such data -- no
        airspeed sensor means no WIND_COV, no configured actuators means no
        ACTUATOR_OUTPUT_STATUS, no active setpoint means no POSITION_TARGET.
        MEASURED against real PX4: 66 COMMAND_ACKs in 25 s, all ACCEPTED, for
        three streams that never came.

        On a 57600 radio that standing conversation costs 135 B/s up and 66 B/s
        down -- 5.8% of a half-duplex link's air time, permanently, to re-ask a
        question that was answered the first time. Backing off to a minute
        makes it 1/60th of that while still recovering from a genuinely lost
        request. The watermarks reset on a link reopen and on a vehicle lock,
        so a reboot or a swapped radio starts asking promptly again."""
        now = _mono_ms()
        tries = self._req_tries.get(msg_id, 0)
        wait = min(STREAM_REQ_MIN_MS * (2 ** tries), STREAM_REQ_MAX_MS)
        if now - self._last_req_at.get(msg_id, 0) < wait:
            return
        self._last_req_at[msg_id] = now
        self._req_tries[msg_id] = tries + 1
        # Rate from the link budget, not a constant: the extra streams share
        # gs's slice equally, however many there are.
        hz = min(hz_max, budgeted_hz(self.link_budget_bps, msg_id, shares=len(_REQUESTED_IDS)))
        conn.mav.command_long_send(
            tsys, tcomp,
            mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL, 0,
            msg_id, int(1e6 / hz),
            0, 0, 0, 0, 0,
        )

    def _on_mav(self, conn: Any, msg: Any) -> None:
        t = msg.get_type()
        if t == "BAD_DATA":
            return  # corrupted bytes are not "traffic" for link-health purposes
        now = _mono_ms()   # a duration clock; see _mono_ms
        src = (msg.get_srcSystem(), msg.get_srcComponent())
        if t == "HEARTBEAT":
            m = mavutil.mavlink
            if msg.type == m.MAV_TYPE_GCS or msg.autopilot == m.MAV_AUTOPILOT_INVALID:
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
                # A second aircraft on this link. It is not shown, and never
                # silently: an operator watching one airframe must know another
                # is transmitting into the same link.
                self._once(("autopilot", src[0]), 3,
                           f"an autopilot with system id {src[0]} is also on this link. gs is "
                           f"locked to system id {self._vehicle[0]} and shows only that one; "
                           f"nothing from {src[0]} is displayed or commanded. If {src[0]} is "
                           "the aircraft you mean to fly, restart gs on a link that carries it alone.")
        if self._vehicle is not None and src != self._vehicle:
            return  # a companion / second autopilot: never let it overwrite our state
        # A stream that arrives has answered the question, so its backoff starts
        # over: if it later stops and has to be asked for again, that ask should
        # be prompt rather than inheriting the patience built up last time.
        if self._req_tries:
            self._req_tries.pop(_REQUESTED_IDS.get(t, -1), None)
        # The lock guards `latest` and nothing else. It deliberately does NOT span
        # a MAVLink transmit: on the hub the link is a serial port, and a write
        # that blocks while the radio's buffer drains would hold this lock for
        # hundreds of ms. The 25 Hz WS broadcast takes the same lock, so the
        # asyncio loop -- and with it every client's ping -- stalls behind a radio
        # write. MEASURED: one 150 ms blocking write stalled the broadcast tick
        # 458 ms, and a saturated 57600 link queues far longer than that. State
        # first, under the lock; protocol state machines and all I/O after it.
        with self._lock:
            self.last_mav_at = now
            self._on_mav_state(now, t, msg)
        self._say_pack_events()
        self._on_mav_protocol(conn, now, t, msg)

    def _note_boot_ms(self, boot: int) -> bool:
        """Fold the vehicle's uptime clock forward. Returns False if this frame
        is a reordered straggler the caller should ignore.

        Lifted out of the GLOBAL_POSITION_INT handler without changing a line of
        its reasoning, because that was the ONLY message feeding it -- and real
        PX4 does not always send it. MEASURED against the firmware with no
        position estimate: 22 SYSTEM_TIME and ZERO GLOBAL_POSITION_INT in 25
        seconds. A vehicle on the bench, indoors, on a HITL rig, or simply
        before GPS lock therefore had NO reboot detection at all -- and a reboot
        is the event that invalidates every cached parameter, which is the whole
        reason gs announces it. SYSTEM_TIME carries the same clock at 1 Hz and
        PX4 sends it unconditionally, so it feeds this too."""
        last = self._last_pos_boot_ms
        # One decision about the vehicle's own uptime clock going backward:
        # a reordered frame (drop it), a counter wrap (keep it, say nothing),
        # or a reboot (keep it, and tell everyone -- see _on_vehicle_reboot).
        rebooted = False
        if last >= 0 and boot <= last:
            if last - boot >= REBOOT_GAP_MS:
                # Unambiguous -- unless the counter simply wrapped: it was
                # about to overflow and has come back around (BOOT_MS_WRAP).
                if (last >= BOOT_MS_WRAP - BOOT_WRAP_MARGIN_MS
                        and boot <= BOOT_WRAP_MARGIN_MS):
                    print(f"[gs] vehicle uptime counter wrapped at 49.7 days "
                          f"({last} -> {boot} ms); not a reboot")
                else:
                    rebooted = True
                self._boot_suspect = None
            else:
                # Ambiguous: a reordered frame, or a reboot that happened
                # within REBOOT_GAP_MS of the last report. One frame cannot
                # say which, so a candidate is held and confirmed only when
                # the next frame continues from it. See BOOT_REBOOT_RATIO.
                suspect = self._boot_suspect
                if last < BOOT_REBOOT_MIN_UPTIME_MS:
                    # Only just booted: ACCEPT the frame and resync, without
                    # declaring a reboot. Dropping it instead was the first
                    # version of this guard, and it reintroduced the H24
                    # freeze -- every post-jump frame dropped, the watermark
                    # never advancing, the position stuck forever.
                    self._boot_suspect = None
                    self._last_pos_boot_ms = boot
                    self.latest["bootMs"] = boot
                    return True
                if suspect is not None and suspect <= boot < suspect + REBOOT_GAP_MS:
                    rebooted = True            # ascending from the low value
                    self._boot_suspect = None
                else:
                    # Only a jump that loses most of the uptime is even a
                    # candidate; a true reorder is a small blip.
                    self._boot_suspect = (boot if boot * BOOT_REBOOT_RATIO < last
                                          else None)
                    return False
        else:
            self._boot_suspect = None
        if rebooted:
            # Flagged here, acted on in _on_mav_protocol, because reacting
            # means transmitting and this runs under the lock.
            self._reboot_pending = boot
        self._last_pos_boot_ms = boot
        # PX4's own uptime clock, surfaced for diagnostics: when the
        # simulator stalls this is the value PX4's clock stops at, which
        # is what distinguishes a counter overflow from a race.
        self.latest["bootMs"] = boot
        return True

    def _on_mav_state(self, now: int, t: str, msg: Any) -> None:
        """Fold a message into `latest`. Called with `self._lock` held, so this
        must stay pure bookkeeping -- no sends, no broadcasts, no blocking."""
        L = self.latest
        group = _AGE_GROUPS.get(t)
        if group is not None:
            self._src_at[group] = now
        if t == "SYSTEM_TIME":
            # Carries the same uptime clock as GLOBAL_POSITION_INT, at 1 Hz,
            # whether or not the vehicle knows where it is. See _note_boot_ms.
            self._note_boot_ms(msg.time_boot_ms)

        elif t == "GLOBAL_POSITION_INT":
            if self._mav_peer is not None and len(self._pos_peers) < POS_PEERS_MAX:
                self._pos_peers[self._mav_peer] = self._pos_peers.get(self._mav_peer, 0) + 1
            if not self._note_boot_ms(msg.time_boot_ms):
                return      # a reordered straggler; its position is stale too
            L["lat"] = msg.lat / 1e7
            L["lon"] = msg.lon / 1e7
            L["alt"] = msg.alt / 1000.0  # mm -> m (MSL)
            # Height above HOME, which is a different number from `alt` and the
            # one the mission protocol actually speaks.
            #
            # Mission items go up as MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, so a
            # waypoint's z is metres above home -- but the console only ever had
            # `alt` (MSL) to seed one from, so an altitude clicked on the globe
            # meant MSL when placed and relative-to-home when PX4 flew it.
            # Measured on this vehicle: alt 206.9 MSL against relativeAlt 97.8,
            # so home is at 109 m and every waypoint authored from `alt` was
            # 109 m TOO HIGH. It is also why a "landing" taken from the
            # aircraft's own altitude ended up in the air rather than on ground.
            #
            # Exposing it lets the console author in the frame it uploads in,
            # and lets it derive home's elevation (alt - relativeAlt) so the
            # plan can still be DRAWN at the right height on an MSL globe.
            L["relativeAlt"] = msg.relative_alt / 1000.0

            # EKF velocity in NED, cm/s on the wire. These were being thrown
            # away, and the console was reconstructing a worse version of the
            # same information by differencing consecutive positions — a 1.3 m
            # baseline at 10 Hz against 1.5 m of GPS noise. This is the
            # estimator's own output, derived from Doppler rather than position
            # differences, so track and groundspeed below are exact rather than
            # noise-limited.
            vn, ve, vd = msg.vx / 100.0, msg.vy / 100.0, msg.vz / 100.0
            L["vn"], L["ve"], L["vd"] = vn, ve, vd
            # Course over ground, degrees true. atan2(east, north) is the
            # compass convention; the position-differencing version it replaces
            # needed a 30 m baseline and smoothing to be usable at all.
            L["trackDeg"] = (math.degrees(math.atan2(ve, vn)) + 360.0) % 360.0
            # Groundspeed is this message's (MAVLINK_OWNER); heading and climb
            # are VFR_HUD's, which outlives the global position.
            L["groundspeed"] = math.hypot(vn, ve)

        elif t == "ATTITUDE":
            L["roll"] = msg.roll
            L["pitch"] = msg.pitch
            L["yaw"] = msg.yaw

        elif t == "HIGHRES_IMU":
            # Body-frame (FRD) specific force: level flight reads zacc = -g, so
            # the load factor is -zacc / g. Smoothed: see LOAD_FACTOR_ALPHA.
            if msg.fields_updated & _IMU_ZACC and math.isfinite(msg.zacc):
                n = -msg.zacc / 9.80665
                prev = L.get("loadFactor")
                L["loadFactor"] = n if prev is None else prev + LOAD_FACTOR_ALPHA * (n - prev)

        elif t == "POSITION_TARGET_GLOBAL_INT":
            # The one owner of the target keys: the point the autopilot is
            # actually tracking.
            self._last_target_at = now  # stream alive; hold off re-requesting

            # Two checks that were missing, and whose absence put the commanded
            # path (orange) far away from the actual path (cyan) on the globe.
            #
            # 1. coordinate_frame. lat_int/lon_int are only degrees*1e7 for the
            #    GLOBAL frames. In MAV_FRAME_LOCAL_NED they are local metres, so
            #    dividing by 1e7 yields a point near null island — metres of
            #    offset become tens of degrees.
            # 2. type_mask. The mask declares which components are VALID. PX4
            #    frequently publishes a velocity or acceleration setpoint with the
            #    position bits set to IGNORE, in which case lat_int/lon_int carry
            #    nothing meaningful and plotting them draws a line to noise.
            #
            # When either check fails the setpoint is dropped AND cleared, so the
            # overlay disappears instead of freezing at a wrong position — the
            # same "stale data must not look live" rule as the link state.
            if (getattr(msg, "coordinate_frame", 0) not in _GLOBAL_FRAMES
                    or (msg.type_mask & _POS_IGNORE_BITS)):
                L.pop("targetLat", None)
                L.pop("targetLon", None)
                L.pop("targetAlt", None)
                L.pop("targetAltFrame", None)
                return

            L["targetLat"] = msg.lat_int / 1e7
            L["targetLon"] = msg.lon_int / 1e7
            L["targetAlt"] = msg.alt
            L["targetAltFrame"] = _ALT_FRAME.get(getattr(msg, "coordinate_frame", 0))

        elif t == "VFR_HUD":
            # Its groundspeed is not read: GLOBAL_POSITION_INT owns that
            # (MAVLINK_OWNER). Nothing here is switched on another stream's age.
            L["airspeed"] = msg.airspeed
            L["throttle"] = msg.throttle
            L["heading"] = msg.heading
            L["climb"] = msg.climb

        elif t == "BATTERY_STATUS":
            # One message per pack (BATTERY_STATUS.id), each replacing its pack
            # whole: PX4 reports a pack that went quiet with nothing measured, and
            # it then leaves the bus's numbers. Packs in parallel are one bus: mean
            # voltage, summed current, mean remaining. Taken last-writer-wins, two
            # packs showed one pack's current and flipped between their voltages.
            mv = [v for v in (msg.voltages or []) if v != 65535]
            self._packs[getattr(msg, "id", 0)] = (
                sum(mv) / 1000.0 if mv else None,
                # `current` is charge-positive (ws-contract.md), as the sim's
                # feed and the BMS report it. MAVLink's current_battery is the
                # other way round (positive = discharging), so it is negated:
                # un-negated, "Net amps" flipped sign whenever the source changed.
                None if msg.current_battery == -1 else -msg.current_battery / 100.0,
                None if msg.battery_remaining == -1 else msg.battery_remaining,
                now)
            self._battery_bus()

        elif t == "DEBUG_FLOAT_ARRAY":
            if msg.name == _bms.ARRAY_NAME:
                # One battery pack's own BMS status. See packs.py.
                node, status = msg.array_id, _bms.decode(msg.data)
                if not _bms.NODE_FIRST <= node <= _bms.NODE_LAST:
                    self._note_once(("bms node", node), 4,
                                    f"a BMS status array came from node {node}. Packs are nodes "
                                    f"{_bms.NODE_FIRST} to {_bms.NODE_LAST}, so it is not shown "
                                    "as a pack and its faults are not announced.")
                    return
                if status is None:
                    # Not guessed at, and not dropped quietly: this pack's own
                    # status and faults are missing from the display.
                    self._note_once(("bms layout", node, _bms.unreadable(msg.data)), 3,
                                    f"pack {_bms.unit_of(node)}'s BMS status cannot be read: "
                                    f"{_bms.unreadable(msg.data)}. Its state and faults are NOT "
                                    "shown or announced. Check that the flight controller's "
                                    "firmware and this gs are the same release.")
                    return
                self._pack_events += self._pack_watch.heard(node, status, now, bool(L.get("armed")))
                L.update(_bms.frame_keys(node, status))
                self._src_at[f"pack{_bms.unit_of(node)}"] = now
                return
            # One Packet Digital MPPT, as PX4 heard it on DroneCAN. See
            # MPPT_ARRAY_NAME.
            d = msg.data
            if msg.name != MPPT_ARRAY_NAME:
                return
            node = msg.array_id
            if not (math.isfinite(d[0]) and d[0] >= MPPT_LAYOUT_VERSION):
                self._note_once(("mppt layout", node), 3,
                                f"MPPT node {node}'s status cannot be read: its layout version is "
                                f"{d[0]:g} and this gs reads {MPPT_LAYOUT_VERSION} and later. "
                                "It is not shown.")
                return
            if node not in self.mppts:
                self._note_once(("mppt node", node), 4,
                                f"MPPT node {node} is reporting but is not declared, so it is not "
                                f"shown. Declared: {', '.join(map(str, self.mppts)) or 'none'}. "
                                f"To show it, start gs with --mppts listing it (GS_MPPTS).")
                return
            slot = self.mppts.index(node) + 1
            values = {k: d[i] for k, i in MPPT_FIELDS.items()}
            # A bitmask sent as a float; int() raises on a non-finite one.
            faults = values["Faults"]
            values["Faults"] = int(faults) if math.isfinite(faults) else None
            L.update(mppt_frame(slot, node, values))
            self._src_at[f"mppt{slot}"] = now

        elif t == "HIL_ACTUATOR_CONTROLS":
            # HITL: the commands the simulator flies (-1..1), on the board's
            # HIL_ACT_FUNC map. They own the surfaces only on a vehicle whose
            # SYS_HITL says so (MAVLINK_OWNER).
            ch = surface_channels(self._outmap, "HIL_ACT_FUNC")
            c = msg.controls
            if ch and surface_owner(self._outmap) == t:
                L.update(surfaces_pct(ch, lambda n: 100.0 * max(-1.0, min(1.0, c[n - 1]))
                                      if n - 1 < len(c) else None))

        elif t == "ACTUATOR_OUTPUT_STATUS":
            # Post-mixer PWM (µs) of the PWM_MAIN bank, on the vehicle's own
            # map: the surfaces' owner unless SYS_HITL is set (MAVLINK_OWNER).
            ch = surface_channels(self._outmap, "PWM_MAIN_FUNC")
            a = msg.actuator
            if ch and a and surface_owner(self._outmap) == t:
                L.update(surfaces_pct(ch, lambda n: pwm_pct(a[n - 1])
                                      if n - 1 < len(a) and a[n - 1] > 0 else None))

        elif t == "SYS_STATUS":
            # All enabled sensors healthy? (bitwise: enabled ⊆ healthy.)
            en = msg.onboard_control_sensors_enabled
            hl = msg.onboard_control_sensors_health
            L["sysHealthy"] = (en & hl) == en
            rem = msg.battery_remaining
            L["batteryWarning"] = (
                None if rem < 0 or rem >= 20 else ("critical" if rem < 10 else "low"))

        elif t == "WIND_COV":
            # PX4's EKF2 estimates wind as part of its state, fusing airspeed
            # with GPS velocity and a sideslip model, and reports it with
            # variances. The console used to solve its own wind triangle from
            # position differences; this is the estimator's answer, which has
            # strictly more information (and an uncertainty, which a hand-rolled
            # triangle cannot produce).
            #
            # wind_x/y are NED components of the air's motion, i.e. the
            # direction it blows TOWARD. Aviation reports the direction it
            # blows FROM, so the bearing is the reciprocal.
            wx, wy = msg.wind_x, msg.wind_y
            speed = math.hypot(wx, wy)
            L["windSpeed"] = speed
            L["windFromDeg"] = (math.degrees(math.atan2(wy, wx)) + 180.0) % 360.0
            L["windDown"] = msg.wind_z
            # Horizontal variance (m/s)^2 -> a 1-sigma figure the UI can show,
            # so an unreliable estimate can say so instead of being believed.
            L["windSigma"] = math.sqrt(max(0.0, msg.var_horiz))

        elif t == "GPS_RAW_INT":
            L["gpsFix"] = msg.fix_type
            # 255 is MAVLink's "unknown", not a count: shown as 255 satellites.
            sats = msg.satellites_visible
            L["gpsSats"] = None if sats == GPS_SATS_UNKNOWN else sats

        elif t == "EXTENDED_SYS_STATE":
            L["landedState"] = _LANDED_STATES.get(msg.landed_state)

        elif t == "HOME_POSITION":
            # Where RTL goes. PX4 streams it at 0.5 Hz on the GCS link and gs
            # dropped it, so the console could not show the operator the one
            # point the aircraft returns to on a failsafe.
            L["homeLat"] = msg.latitude / 1e7
            L["homeLon"] = msg.longitude / 1e7
            L["homeAlt"] = msg.altitude / 1000.0

        elif t in ("EKF_STATUS_REPORT", "ESTIMATOR_STATUS"):
            # Healthy when attitude + horizontal velocity + absolute horizontal
            # position estimates are all valid.
            #
            # Two message names, one bitmask. EKF_STATUS_REPORT is ArduPilot's
            # message; PX4 sends ESTIMATOR_STATUS, and both carry `flags` from
            # the same ESTIMATOR_STATUS_FLAGS enum. gs listened for the ArduPilot
            # one only, so against real PX4 `ekfOk` was never set and the EKF
            # chip read as unknown for the whole flight. MEASURED on the live
            # JSBSim rig (mojave-px4 v1.16.2): ESTIMATOR_STATUS 61, EKF_STATUS_REPORT
            # 0, in a two-minute window. The stand-in sent the ArduPilot one.
            f = msg.flags
            m = mavutil.mavlink
            need = (m.ESTIMATOR_ATTITUDE | m.ESTIMATOR_VELOCITY_HORIZ
                    | m.ESTIMATOR_POS_HORIZ_ABS)
            L["ekfOk"] = (f & need) == need

        elif t == "HEARTBEAT":
            L["armed"] = bool(msg.base_mode & 128)  # MAV_MODE_FLAG_SAFETY_ARMED
            L["mode"] = decode_mode(msg.custom_mode)
            # PX4 raises system_status to CRITICAL/EMERGENCY in failsafe.
            m = mavutil.mavlink
            L["failsafe"] = msg.system_status in (m.MAV_STATE_CRITICAL, m.MAV_STATE_EMERGENCY)

    def _on_statustext(self, msg: Any) -> None:
        """Reassemble PX4's chunked status messages.

        MAVLink 2 STATUSTEXT carries 50 characters. Anything longer is split
        across several messages sharing an `id`, numbered by `chunk_seq`, and
        the receiver is expected to join them. gs ignored both fields, so the
        most important messages the autopilot sends -- the long ones, which are
        the ones that explain a refusal -- reached the operator broken mid-word
        across two log lines. MEASURED against real PX4: declining to arm sends
        id=15 chunk_seq=0 "Arming denied: Resolve system health failures firs"
        and id=15 chunk_seq=1 "t". The stand-in autopilot only ever sent short
        strings, so five passes of testing could not see this.

        id == 0 means "not chunked" and is the common case, so it costs nothing.

        On a radio, chunks get lost and reordered, which decides the rest:
        - chunks are held by seq and joined in order, so a reordered pair is
          still correct;
        - a run is flushed on its terminating chunk (a NUL, or short of the full
          50 characters), which is how the sender marks the end;
        - and a run with a hole in it is flushed anyway once it goes quiet,
          marked with an ellipsis. A dropped middle chunk must not swallow the
          whole message: a partial refusal reason beats silence, as long as the
          operator can see it is partial."""
        raw = msg.text
        text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
        sev = msg.severity
        sid = int(getattr(msg, "id", 0) or 0)
        seq = int(getattr(msg, "chunk_seq", 0) or 0)

        if sid == 0:
            self._emit_statustext(sev, text)
            return

        run = self._text_runs.get(sid)
        if run is None or run["sev"] != sev:
            # A run under this id whose SEVERITY changed is a different message
            # reusing the id, so flush rather than splice two messages together.
            # A different id is left alone: ids exist so concurrent runs can
            # interleave, and flushing one because another began would truncate
            # a message that was only interleaved. Abandoned runs are the
            # timeout's job.
            if run is not None:
                self._flush_text_run(sid)
            run = self._text_runs[sid] = {"sev": sev, "chunks": {}, "at": _mono_ms(),
                                          "last": None}
        run["chunks"][seq] = text
        run["at"] = _mono_ms()

        # PX4 fills a chunk to 50 BYTES; this measured CHARACTERS. One 2-byte
        # character makes a full chunk 49 characters long, so a full chunk read
        # as short and gs flushed the run mid-sentence -- the rest then formed a
        # fresh run starting at chunk_seq=1, which `_flush_text_run` marks
        # gapped. MEASURED: "Mission rejected: altitude >= 120 m above the fence
        # and below" came out as two console lines, the second
        # "...(incomplete)". PX4's own refusal strings carry exactly these
        # characters -- the degree sign, >=, micro, and the units
        # libevents_parse emits -- so this hit the long messages the chunking
        # code exists to reassemble. The existing tests all used ASCII.
        if isinstance(raw, bytes):
            on_wire = len(raw.rstrip(b"\x00"))
        else:
            # pymavlink hands us a str, having already decoded with replacement.
            # Re-encoding can only over-count (a character split across the
            # boundary became one U+FFFD, three bytes), and over-counting means
            # "not terminated", which waits for the next chunk instead of
            # cutting the message short. Erring that way is the safe direction.
            on_wire = len(text.rstrip("\x00").encode("utf-8", "replace"))
        if "\x00" in text or on_wire < STATUSTEXT_CHUNK:
            run["last"] = seq

        seqs = sorted(run["chunks"])
        contiguous = seqs == list(range(len(seqs)))
        # A terminating chunk no longer flushes on arrival. It used to, so the
        # measured PX4 pair arriving in the other order (seq=1 "t" first, then
        # seq=0 "Arming denied: ... failures firs") emitted "t ...(incomplete)"
        # and then the first half as a separate message. The terminator tells us
        # where the run ENDS, not that it is complete: hold until every chunk up
        # to it has arrived, and let `_expire_text_runs` cover the ones that
        # never do. The docstring promised a reordered pair was already correct;
        # it was only correct in one of the two orders.
        complete = (run["last"] is not None and contiguous
                    and seqs and seqs[-1] == run["last"])
        if complete or len(run["chunks"]) >= STATUSTEXT_MAX_CHUNKS:
            self._flush_text_run(sid)

    def _flush_text_run(self, sid: int) -> None:
        run = self._text_runs.pop(sid, None)
        if run is None:
            return
        seqs = sorted(run["chunks"])
        joined = "".join(run["chunks"][i] for i in seqs)
        # A gap means a chunk never arrived. Say so rather than silently
        # presenting a sentence that is missing its middle.
        gapped = seqs != list(range(len(seqs)))
        if gapped:
            joined += " \u2026(incomplete)"
        self._emit_statustext(run["sev"], joined)

    def _expire_text_runs(self) -> None:
        """Flush runs whose remaining chunks never came. Called from the service
        tick, so a lost final chunk delays a message rather than losing it."""
        now = _mono_ms()
        for sid in [k for k, r in self._text_runs.items()
                    if now - r["at"] >= STATUSTEXT_RUN_TIMEOUT_MS]:
            self._flush_text_run(sid)

    def _note_once(self, key: Any, severity: int, text: str) -> None:
        """`_once`, for code that holds the lock: queued, said after it."""
        if key not in self._said_once:
            self._said_once.add(key)
            self._notes.append((severity, text + " Said once."))

    def _battery_bus(self) -> None:
        """The bus's three numbers from the batteries PX4 is reporting now.
        Called with the lock held, on every BATTERY_STATUS and every drop.

        Real packs are the bus: mean voltage, summed current, mean remaining.
        Once this vehicle has reported a real pack the source is "packs" and
        does not go back, whatever goes quiet: with no real pack measuring, the
        three are blank and gs says so. PX4's battery instance 0 is shown only
        on a vehicle that has never reported a real pack."""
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
        """Send what the packs' changes made, outside the lock they were made under."""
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
        """A pack that stopped reporting says so by saying nothing, so this runs
        on the loop's own turn rather than on a message."""
        now = _mono_ms()
        with self._lock:
            fresh = bool(self.last_mav_at) and now - self.last_mav_at < STREAM_STALE_MS
            watch = self._pack_watch
            self._pack_events += watch.silent(now, fresh, bool(self.latest.get("armed")))
            self._pack_events += watch.settled(now)
            # The same clock for PX4's battery reports: only link time counts.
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

    def _emit_statustext(self, severity: int, text: str) -> None:
        # `now` in the caller is monotonic (a duration clock); a statustext
        # carries a timestamp an operator reads, so stamp it off the wall clock.
        text = text.rstrip("\x00").strip()
        self._note_refusal(severity, text)
        self._broadcast({"type": "statustext", "severity": severity, "text": text, "t": _now_ms()})

    def _note_refusal(self, severity: int, text: str) -> None:
        """An error from the vehicle while a mode change is unconfirmed is,
        overwhelmingly, the reason it is not happening; keep it for the verdict."""
        if self._mode_verify and severity <= mavutil.mavlink.MAV_SEVERITY_ERROR:
            for v in self._mode_verify.values():
                v["reason"] = text

    def _trim_stream(self, conn: Any, t: str) -> None:
        """Ask the vehicle to stop sending a message gs never reads.

        Triggered by RECEIVING one, which makes it self-limiting and
        self-healing: if PX4 honours the request the message stops arriving and
        we stop asking, and if the vehicle reboots onto its defaults the next
        one that arrives asks again. Backs off the same way _request_message
        does, so a firmware that ignores the request costs a message a minute
        rather than one per arrival.

        The flight log loses these messages, which is the real cost. PX4's own
        onboard ulog keeps far more than this ever would, and on the radio link
        this is written for they would not have been sent at all."""
        msg_id = _TRIMMABLE.get(t)
        if msg_id is None or not self.trim_streams or self._vehicle is None:
            return
        now = _mono_ms()
        tries = self._trim_tries.get(msg_id, 0)
        wait = min(STREAM_REQ_MIN_MS * (2 ** tries), STREAM_REQ_MAX_MS)
        if now - self._trim_at.get(msg_id, 0) < wait:
            return
        self._trim_at[msg_id] = now
        self._trim_tries[msg_id] = tries + 1
        try:
            conn.mav.command_long_send(
                self._vehicle[0], self._vehicle[1],
                mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL, 0,
                msg_id, -1,          # -1 = stop sending it on this channel
                0, 0, 0, 0, 0,
            )
        except Exception as exc:
            print(f"[gs] could not trim {t}: {exc}")

    def _on_mav_protocol(self, conn: Any, now: int, t: str, msg: Any) -> None:
        """The protocol state machines (statustext, param, command-ack, mission)
        and every message request. Called with the lock RELEASED, because all of
        these transmit, and a transmit can block on a real serial link."""
        if self._reboot_pending is not None:
            self._on_vehicle_reboot(now, self._reboot_pending)
            self._reboot_pending = None
        if t in _TRIMMABLE:
            self._trim_stream(conn, t)
            return      # nothing below reads these
        if t in _ADDRESSED and not addressed_to_gs(msg):
            # PX4 answering another sender on our link; see _ADDRESSED. Its
            # mission transfer is not ours to join, but it is worth knowing
            # about: PX4 serves one at a time, and an upload it accepts from
            # another station changes the plan gs told the consoles about.
            if t in _MISSION_PROTOCOL:
                self._foreign_mission_at = now      # any plane: PX4 has one transfer slot
                if (t == "MISSION_ACK" and msg.type == 0
                        and getattr(msg, "mission_type", 0) == MAV_MISSION_TYPE_MISSION):
                    self._want_plan()
            return
        if t == "FILE_TRANSFER_PROTOCOL":
            if self._meta_fetch is not None:
                self._meta_fetch.reply(msg.payload)
            return
        if t == "UNKNOWN_410":
            # An EVENT, which this dialect cannot name. Decoded against the
            # firmware's metadata it is the sentence the STATUSTEXT would have
            # carried -- and sometimes did not: PX4 dropped "Mission rejected:
            # Landing waypoint/pattern required" on the way to the link while
            # this arrived intact. See events.py.
            if self._events is None:
                self._events_missed += 1
                if self._events_missed == 1:
                    print("[gs] PX4 is sending events gs cannot read yet (metadata not "
                          "read from the vehicle); refusal reasons are missing until it is")
                return
            d = self._events.decode(bytes(msg.get_msgbuf()))
            if d is not None:
                self._note_refusal(d["severity"], d["text"])
                self._broadcast({"type": "statustext", "severity": d["severity"],
                                 "text": d["text"], "event": d["event"], "t": _now_ms()})
            return
        if t == "STATUSTEXT":
            self._on_statustext(msg)

        elif t == "PARAM_VALUE":
            pid = msg.param_id
            name = pid.decode("ascii", "replace") if isinstance(pid, bytes) else str(pid)
            name = name.rstrip("\x00")
            idx, count = msg.param_index, msg.param_count
            # Coalesce into a `params` batch: a full PX4 list is ~1000 values in
            # under a second, and one WS message per value floods the browser.
            if not self._param_batch:
                self._param_batch_at = now
            value = param_decode(msg.param_value, msg.param_type)
            if name in OUTPUT_MAP_PARAMS:
                with self._lock:
                    self._outmap[name] = value
            # Remember the TYPE the vehicle reports (not the value -- see
            # _start_param_set). Bounded by the vehicle's parameter count, ~720
            # on the PX4 this was measured against.
            if name and len(self._param_types) < PARAM_TYPES_MAX:
                self._param_types[name] = int(msg.param_type)
            self._param_batch.append({"name": name, "value": value,
                                      "ptype": msg.param_type, "index": idx, "count": count})
            if len(self._param_batch) >= PARAM_BATCH_MAX:
                self._flush_param_batch()
            # Refresh bookkeeping (index 65535 = a reply to a targeted read/set).
            if self._param_refresh_active and 0 <= idx < 65535:
                self._param_count = count
                self._param_received.add(idx)
                self._param_last_rx_ms = now
                self._param_gap_sweeps = 0
                got = len(self._param_received)
                if got - self._param_last_progress >= PARAM_PROGRESS_EVERY or got >= count:
                    self._param_last_progress = got
                    self._broadcast({"type": "param_progress", "received": got, "count": count})
            # Resolve a pending set from its echo: a match is success; a
            # targeted reply (index 65535) carrying a DIFFERENT value is PX4
            # refusing/clamping the write -> fail now, don't wait for timeout.
            job = self._param_set_pending.get(name)
            if job is not None:
                if param_echo_matches(value, job["value"]):
                    del self._param_set_pending[name]
                    self._report_param_ack(job, ok=True, text="set")
                elif any(param_echo_matches(value, v) for v in job.get("stale", ())):
                    pass        # the superseded set's echo; ours is still coming
                elif idx == 65535 and job["tries"] > 0:
                    del self._param_set_pending[name]
                    self._report_param_ack(job, ok=False, text=f"rejected (vehicle kept {value})")

        elif t == "COMMAND_ACK":
            # (Another sender's ACK never gets here: see _ADDRESSED.)
            # A command that needed a retry is owed one ACK per extra send. The
            # first ACK resolves it; the rest are echoes, and an echo of a
            # retried ARM must not resolve the DISARM sent next (both are 400).
            echo = self._ack_echoes.get(msg.command)
            if echo is not None:
                if now > echo["until"] or echo["n"] <= 0:
                    del self._ack_echoes[msg.command]
                elif msg.result != mavutil.mavlink.MAV_RESULT_IN_PROGRESS:
                    echo["n"] -= 1
                    # If the echo was never coming (the first SEND was lost,
                    # not its ACK), this was the genuine reply to a command in
                    # flight now. Count it against that command, so its retry
                    # does not file an owed echo of its own: left uncounted,
                    # every later command of this number lost its first ACK
                    # the same way, went out twice and took a retry period.
                    for e in self._pending.values():
                        if e["mav_cmd"] == msg.command and e["tries"] > 0:
                            e["swallowed"] = e.get("swallowed", 0) + 1
                            break
                    if echo.get("late"):
                        echo["late"] = 0
                        self._broadcast({
                            "type": "statustext", "severity": 4, "t": _now_ms(),
                            "text": f"late reply to {mav_cmd_name(msg.command)} after its "
                                    f"timeout: {result_text(msg.result)}"})
                    # Swallowing a genuine ACK by mistake costs one retry of
                    # the next command, which re-ACKs; mis-resolving it costs
                    # the operator a wrong answer. Hence this side.
                    return
            # Resolve the oldest pending command with this MAV command number.
            # (Commands are infrequent; typically one is in flight.)
            match_id = next(
                (cid for cid, e in self._pending.items() if e["mav_cmd"] == msg.command),
                None,
            )
            if match_id is not None:
                if msg.result == mavutil.mavlink.MAV_RESULT_IN_PROGRESS:
                    # Not final: keep the entry, stop retrying, extend the wait, and
                    # tell the console so its own timeout re-arms instead of firing.
                    self._pending[match_id]["in_progress_ms"] = now
                    self._report(match_id, ok=True, result=msg.result,
                                 text=result_text(msg.result), final=False)
                else:
                    done = self._pending.pop(match_id)
                    owed = done.get("tries", 0) - 1 - done.get("swallowed", 0)
                    if owed > 0 and not done.get("in_progress_ms"):
                        self._ack_echoes[msg.command] = {
                            "n": owed,
                            "until": now + CMD_RETRY_MS * CMD_MAX_TRIES}
                    ok = (msg.result == mavutil.mavlink.MAV_RESULT_ACCEPTED)
                    if ok and done.get("expect_mode"):
                        # Not final yet: the console's timer re-arms on this.
                        self._mode_verify[match_id] = {"expect": done["expect_mode"],
                                                       "until": now + MODE_VERIFY_MS,
                                                       "reason": None}
                        self._report(match_id, ok=True, result=msg.result, final=False,
                                     text=f"accepted; waiting for {done['expect_mode']}")
                    else:
                        self._report(match_id, ok=ok, result=msg.result, text=result_text(msg.result))

        elif t in ("MISSION_REQUEST_INT", "MISSION_REQUEST"):
            # Autopilot pulling items during our upload. Answer whatever seq it
            # asks for (handles out-of-order and re-requests transparently).
            op = self._mission
            if op is not None and op["op"] == "upload" and getattr(msg, "mission_type", 0) == op["mtype"]:
                seq = msg.seq
                if 0 <= seq < len(op["items"]):
                    try:
                        self._mission_send_item(conn, seq)
                    except Exception as exc:
                        print(f"[gs] mission item send failed: {exc}")
                    # Remember what the autopilot last asked for, so a stall
                    # retransmits that one item instead of restarting the whole
                    # upload (see _service_missions).
                    op["last_seq"] = seq
                    op["last"] = now
                    op["tries"] = 0
                    self._broadcast({"type": "mission_progress", "phase": "upload",
                                     "seq": seq, "count": op["count"]})

        elif t == "MISSION_COUNT":
            op = self._mission
            if op is not None and op["op"] == "download" and getattr(msg, "mission_type", 0) == op["mtype"]:
                op["count"] = msg.count
                op["last"] = now
                op["tries"] = 0
                if msg.count == 0:
                    conn.mav.mission_ack_send(self.tsys, self.tcomp, 0, op["mtype"])
                    self._mission = None
                    self._plan_read(op, [])
                else:
                    op["next"] = 0
                    conn.mav.mission_request_int_send(
                        self.tsys, self.tcomp, 0, op["mtype"])

        elif t == "MISSION_ITEM_INT":
            op = self._mission
            if op is not None and op["op"] == "download" and getattr(msg, "mission_type", 0) == op["mtype"]:
                if op["count"] is None or not 0 <= msg.seq < op["count"]:
                    # Before MISSION_COUNT, or past it: not an item of this
                    # transfer. Stored, it filled a slot so `len >= count`
                    # declared a readback complete with a real item missing --
                    # the console showing a plan the vehicle does not hold.
                    return
                op["items"][msg.seq] = mission_item_to_console(msg)
                op["last"] = now
                op["tries"] = 0
                self._broadcast({"type": "mission_progress", "phase": "download",
                                 "seq": msg.seq, "count": op["count"]})
                if len(op["items"]) >= op["count"]:
                    conn.mav.mission_ack_send(self.tsys, self.tcomp, 0, op["mtype"])
                    items = [op["items"][s] for s in sorted(op["items"])]
                    self._mission = None
                    self._plan_read(op, items)
                else:
                    missing = [s for s in range(op["count"]) if s not in op["items"]]
                    if missing:
                        op["next"] = missing[0]
                        conn.mav.mission_request_int_send(
                            self.tsys, self.tcomp, missing[0], op["mtype"])

        elif t == "MISSION_ACK":
            op = self._mission
            if op is not None and getattr(msg, "mission_type", 0) == op["mtype"]:
                res = msg.type
                if op["op"] == "upload":
                    self._mission = None
                    if res == 0 and op["mtype"] == MAV_MISSION_TYPE_MISSION:
                        # Accepted says PX4 took the transfer. Read the mission
                        # back and compare before telling the operator the
                        # aircraft holds their plan (see plan_difference).
                        sent = [sent_item_to_console(i, f) for i, f in enumerate(op["items"])]
                        self._start_mission_download(conn, {
                            "mtype": op["mtype"], "rtype": "vehicle_mission",
                            "ack_type": op["ack_type"],
                            "verify": {"id": op.get("id"), "sent": sent}})
                    else:
                        self._report_mission_ack(op.get("id"), ok=(res == 0), result=res,
                                                 text=mission_result_text(res), ack_type=op["ack_type"])
                elif res != 0:
                    # PX4 NAKed our download (e.g. a transfer is busy elsewhere).
                    self._mission = None
                    self._download_failed(op, mission_result_text(res), result=res)

        elif t == "MISSION_CURRENT":
            self._mission_seq = msg.seq
            self._broadcast({"type": "mission_current", "seq": msg.seq})
            # Does PX4 still hold the mission gs last read? Its id says so
            # exactly (PX4 1.15+); its item count says so roughly, and is all an
            # older PX4 gives.
            mid, total = mission_current_id(msg), msg.total
            held = self._last_mission
            if mid and mid != self._seen_mission_id:
                self._plan_gave_up = False      # a new mission: worth asking again
            self._seen_mission_id = mid
            if held is None:
                changed = 0 < total < MISSION_TOTAL_UNKNOWN
            elif self._held_mission_id is None:
                changed = total != MISSION_TOTAL_UNKNOWN and total != held["count"]
                if not changed and mid:
                    self._held_mission_id = mid
            else:
                changed = (mid != 0 and mid != self._held_mission_id) or (
                    total != MISSION_TOTAL_UNKNOWN and total != held["count"])
            if changed and not self._plan_gave_up and (
                    self._mission is None or self._mission.get("mtype") != MAV_MISSION_TYPE_MISSION):
                self._want_plan()

        elif t == "MISSION_ITEM_REACHED":
            self._broadcast({"type": "mission_reached", "seq": msg.seq})

        elif t == "HEARTBEAT":
            # A fence nobody downloaded was drawn nowhere: a console only had one
            # after pressing Download, so a fence another client uploaded (the
            # sim puts one up with its mission) never appeared, least of all on
            # the relay's read-only view, which cannot ask. Read it when the
            # vehicle arms: PX4 checks the fence before it will arm, so by then
            # it is the one being enforced. (MISSION_CURRENT's fence_id would say
            # when it changes, but pymavlink 2.4.50 does not decode it.)
            armed = bool(msg.base_mode & mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED)
            if armed and self._was_armed is False:
                self._mission_queue.put({"kind": "pull", "mtype": MAV_MISSION_TYPE_FENCE,
                                         "rtype": "fence", "ack_type": "fence_ack"})
                # And the mission it is about to fly, unless PX4's mission id
                # says it is still the one gs read.
                if not (self._last_mission is not None and self._held_mission_id
                        and self._held_mission_id == self._seen_mission_id):
                    self._want_plan()
            self._was_armed = armed
            if self._mode_verify:
                mode = decode_mode(msg.custom_mode)
                for cid, v in list(self._mode_verify.items()):
                    if mode == v["expect"]:
                        del self._mode_verify[cid]
                        self._report(cid, ok=True, result=mavutil.mavlink.MAV_RESULT_ACCEPTED,
                                     text=f"accepted (now {mode})")
            # PX4 omits ACTUATOR_OUTPUT_STATUS / WIND_COV / POSITION_TARGET on
            # the GCS link by default; ask for them, and keep asking while they
            # are not ARRIVING. This used to gate on "have we ever seen one?"
            # (`latest["aileron"] is not None`), which is satisfied forever by
            # a value from a vehicle that no longer exists. MEASURED on the
            # live JSBSim rig: actuators arrived at ~1350/min for ten minutes,
            # PX4 restarted, the stream stopped dead, and gs sent not one
            # re-request for the next seventeen minutes -- the chip read
            # "stale" with no way back short of restarting gs. A reboot resets
            # the request backoff, but the gate was never consulted again.
            # Age is the only honest gate: it is also what the console shows.
            with self._lock:
                act_at = self._src_at.get("actuators", 0)
                wind_at = self._src_at.get("wind", 0)
                imu_at = self._src_at.get("imu", 0)
            tsys, tcomp = msg.get_srcSystem(), msg.get_srcComponent()
            if now - act_at > STREAM_STALE_MS:
                self._request_message(conn, tsys, tcomp, MSG_ACTUATOR_OUTPUT_STATUS)
            if now - wind_at > STREAM_STALE_MS:
                # Not in PX4's default GCS stream; ask for it like QGC does.
                self._request_message(conn, tsys, tcomp, MSG_WIND_COV)
            if now - self._last_target_at > TARGET_STALE_MS:
                self._request_message(conn, tsys, tcomp, MSG_POSITION_TARGET_GLOBAL_INT)
            if now - imu_at > STREAM_STALE_MS:
                self._request_message(conn, tsys, tcomp, MSG_HIGHRES_IMU, hz_max=LOAD_FACTOR_HZ)


    # --- JSON ingest (the simulator's feed: FEED_KEYS) ------------------------
    def _json_loop(self) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((self.json_host, self.json_port))
        except OSError as exc:
            # The JSON feed is the simulator's optional side channel. Losing it must not
            # look like a crash, and must not stop MAVLink telemetry.
            print(f"[gs] JSON telemetry disabled: cannot bind udp:{self.json_port} ({exc}). "
                  f"Another gs instance? Use --json-port to pick another.")
            return
        print(f"[gs] listening for JSON telemetry on "
              f"udp:{self.json_host}:{self.json_port}")
        while True:
            try:
                data, _ = sock.recvfrom(65535)
            except Exception:
                continue
            # Recorded BEFORE parsing, and whatever it is: on a flightdyn-only
            # rig this feed is the entire flight, and a feed sending malformed
            # frames is a thing somebody will need to see rather than a thing to
            # discard quietly. See FlightLog.write_json.
            if self.flight_log is not None:
                self.flight_log.write_json(data)
            try:
                obj = json.loads(data.decode("utf-8"))
            except Exception:
                continue
            if not isinstance(obj, dict):
                continue
            try:
                self._apply_json(obj)
            except Exception as exc:
                # The same isolation the mav thread has: one bad frame costs
                # that frame, never the feed for the rest of the run.
                self.json_errors += 1
                if self.json_errors == 1:
                    print(f"[gs] JSON telemetry frame raised {exc!r}; "
                          "dropping it and carrying on (said once)")

    def _apply_json(self, obj: dict[str, Any]) -> None:
        """Fold one JSON feed frame into `latest`: the keys the feed owns
        (FEED_KEYS), checked, and nothing else.

        Lifted out of the socket loop so that replaying a recorded flight uses
        exactly this rule rather than a second copy that would drift from it."""
        now = _mono_ms()
        # Validate BEFORE believing any of it, and before the frame counts as
        # evidence of a live link. `last_json_at` was set unconditionally at the
        # top of this method, so a single malformed UDP packet from anyone in
        # WiFi range made `_link_state` report `alive` -- with a fabricated
        # position and armed state -- when no aircraft existed at all. A frame
        # that carries nothing believable is not a telemetry frame.
        feed_vehicle = self.vehicle_source == "feed"
        owned = FEED_KEYS | FEED_VEHICLE_KEYS if feed_vehicle else FEED_KEYS
        good = {k: v for k, v in obj.items()
                if k in owned and v is not None and json_value_ok(k, v)}
        rejected = sum(1 for k, v in obj.items()
                       if k in owned and v is not None and k not in good)
        if rejected:
            self.json_rejected += rejected
            if not self._json_reject_reported:
                self._json_reject_reported = True
                bad = sorted(k for k in obj if k in owned and k not in good
                             and obj[k] is not None)
                self._say(4, f"the simulator's JSON feed sent unusable values for "
                             f"{', '.join(bad)} (wrong type or out of range). They are "
                             "ignored, so those readings are missing or old. Said once.")
        refused = sorted(k for k in obj if k in FEED_REFUSED_KEYS - owned
                         and k not in self._feed_refused)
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
        """A snapshot of what this daemon currently believes.

        Deliberately derived, not accumulated: nothing here is a counter kept
        for the sake of this message, so asking costs nothing and the answer
        cannot drift from the behaviour it describes."""
        with self._lock:
            src_at = dict(self._src_at)
            mav_at, json_at = self.last_mav_at, self.last_json_at
        mono = _mono_ms()
        return {
            "type": "status",
            # --- what gs decided about the link ---------------------------
            # The declared endpoint: gs opens this one and no other.
            "endpoint": self.mavlink_endpoint,
            "vehicleSource": self.vehicle_source,
            "mppts": list(self.mppts),
            "linkBudgetBps": round(self.link_budget_bps),
            "linkBudgetPinned": self._budget_pin is not None,
            "paramFetch": ("paced" if self.link_budget_bps < PARAM_PACED_BELOW_BPS
                           else "flood"),
            # --- what it found on the other end ---------------------------
            "vehicle": list(self._vehicle) if self._vehicle else None,
            "batterySource": self.latest.get("batterySource"),
            "feedRefusedKeys": sorted(self._feed_refused),
            # Whether the aircraft is flying, for tools that are about to
            # disturb gs (`commandant update` restarts it). See landedState.
            "armed": self.latest.get("armed"),
            "landedState": self.latest.get("landedState"),
            "linkState": self._link_state(mono, mav_at if mav_at else json_at),
            "dataAgeMs": (mono - (mav_at if mav_at else json_at)
                          if (mav_at or json_at) else None),
            "streamAges": {g: mono - at for g, at in src_at.items()},
            "bootMs": self.latest.get("bootMs"),
            "flightLog": (self.flight_log.status() if self.flight_log
                          else {"enabled": False, "path": None}),
            # --- what it is in the middle of ------------------------------
            "commanderHeld": self._commander is not None,
            # Whether a secret is required, never the secret itself.
            "commandTokenRequired": bool(self.command_token),
            "events": ({"metadata": str(self._events.path), "source": self._events_source,
                        "decoded": self._events.decoded,
                        "unknown": self._events.unknown} if self._events
                       else {"metadata": None, "missed": self._events_missed,
                             "fetchFailures": self._meta_failures}),
            # What gs asked the vehicle to STOP sending, so a missing message
            # in a log is attributable rather than mysterious. See _TRIMMABLE.
            "trimmedStreams": (sorted(k for k, v in _TRIMMABLE.items()
                                      if v in self._trim_at)
                               if self.trim_streams else []),
            "clients": len(self._clients),
            "clientsDropped": self.clients_dropped,
            # Frames and ticks that raised and were dropped rather than allowed
            # to stop their thread. Non-zero is a bug to report, not a fault.
            "jsonErrors": self.json_errors,
            # Serial writes that timed out (a peer that stopped reading).
            "writeFailures": self.write_failures,
            # The hub itself: brown-out, throttling, temperature, disk.
            "host": self.host,
            # Seconds since each must-turn loop last turned; see watchdog.py.
            "loopAgesS": {n: round(a, 1) for n, a in self.watchdog.ages_s().items()},
            "watchdogStalls": self.watchdog.stalls,
            "broadcastErrors": self.broadcast_errors,
            "jsonHost": self.json_host,
            # Nonzero means something is sending this hub values it cannot
            # use -- a sim with a changed contract, or an unauthenticated
            # sender on the flight line. Worth seeing rather than silently
            # dropping. See json_value_ok.
            "jsonRejected": self.json_rejected,
            "pendingCommands": len(self._pending),
            "pendingParamSets": len(self._param_set_pending),
            "paramRefresh": ({"received": len(self._param_received),
                              "count": self._param_count}
                             if self._param_refresh_active else None),
            "missionOp": ({"op": self._mission["op"], "plane": self._mission["rtype"]}
                          if self._mission else None),
            # --- things that went wrong quietly ---------------------------
            # Both of these are survivable by design, which is exactly why they
            # need surfacing: a daemon that reopened the link forty times, or
            # swallowed a hundred handler exceptions, is working and is also
            # telling you something.
            "linkReopens": self.link_reopens,
            "handlerErrors": self.handler_errors,
            "upMs": mono - _MONO_ORIGIN_MS,
            "version": __version__,
            "practice": {"enabled": self.practice.enabled, "simApi": self.practice.sim_api,
                         "active": self.practice.active,
                         "plan": self.practice.plan is not None},
            "relay": (None if self.relay is None else {
                "connected": self.relay.connected,
                "sent": self.relay.sent,
                "dropped": self.relay.dropped,
            }),
        }

    # --- link state ----------------------------------------------------------
    def _link_state(self, now: int, last: int) -> str:
        """Freshness of the VEHICLE's data (see last_mav_at / last_json_at)."""
        if last == 0:
            return "connecting"
        age = now - last
        if age < STALE_MS:
            return "alive"
        if age < LOST_MS:
            return "stale"
        return "lost"

    # --- WebSocket (telemetry out, commands in) ------------------------------
    async def _send(self, ws: Any, obj: dict[str, Any]) -> None:
        if obj.get("id") is not None and obj.get("final", True):
            asked = self._asked.pop(obj["id"], None)
            if obj.get("ok") is False:
                # Every request gs or the vehicle turned down, saved with what
                # was asked: the reply itself carries only the id.
                self._record("refusal", reply=obj.get("type"), asked=asked,
                             text=obj.get("text"), result=obj.get("result"), id=obj["id"])
        try:
            await ws.send(dumps(obj))
        except Exception:
            pass  # client went away mid-send; broadcast loop / finally will clean up

    def _token_ok(self, offered: Any) -> bool:
        """Constant-time comparison, as the relay already does for its own
        token: a timing-variable compare leaks the secret to anyone who can
        reach the port, which on a field hotspot is everyone nearby."""
        if not self.command_token:
            return True                 # unsecured by configuration, not by accident
        if not isinstance(offered, str) or not offered:
            return False
        return secrets.compare_digest(offered, self.command_token)

    async def _on_ws_message(self, ws: Any, raw: Any) -> None:
        try:
            msg = json.loads(raw)
        except Exception:
            return
        if not isinstance(msg, dict):
            return
        mtype = msg.get("type")
        if isinstance(msg.get("id"), str) and isinstance(mtype, str):
            name = msg.get("name")
            self._asked[msg["id"]] = f"{mtype} {name}"[:ASKED_TEXT_MAX] if isinstance(name, str) else mtype[:ASKED_TEXT_MAX]
            if len(self._asked) > ASKED_MAX:
                del self._asked[next(iter(self._asked))]

        if mtype == "claim":
            # A plain claim takes authority only if it is free, and a client
            # re-claiming keeps it. `force` is an explicit takeover.
            #
            # The distinction is the whole point. The hub's premise is "join the
            # WiFi, open the page", so several people do -- and the first to
            # load held command until its socket dropped. A phone in someone's
            # pocket with the page open keeps answering gs's 5 s pings, so its
            # socket never drops, and the pilot at the laptop could not get
            # authority: every command, mission upload and param write refused,
            # with the only cure being to find that person. The console grew a
            # "Take command" button for exactly this and it re-sent a plain
            # claim, which was refused for the same reason -- a button that
            # could not do the thing it was named after.
            #
            # So: a page merely loading must never take command from someone who
            # is flying (that is what a plain claim is, and it still refuses),
            # while an operator who pressed a button that says "Take command"
            # has stated their intent and gets it. The displaced client is told,
            # so its UI can grey out rather than silently have everything
            # rejected.
            cid = msg.get("id")
            force = bool(msg.get("force", False))
            # Authority is gated HERE and nowhere else, because this is the only
            # door to it: every privileged path below already refuses anyone who
            # is not the commander, so a token checked once at the claim covers
            # commands, parameter writes, mission and fence uploads, and any
            # future one, without a list to keep in step.
            #
            # Telemetry is deliberately NOT gated. The hub's premise is "join the
            # WiFi, open the page", and someone watching the aircraft fly is the
            # point of it; what needs a secret is arming one.
            if not self._token_ok(msg.get("token")):
                print("[gs] refused a command claim with a bad or missing token")
                if cid is not None:
                    await self._send(ws, {
                        "type": "ack", "id": cid, "ok": False, "result": -1,
                        "text": "command authority needs the hub token"})
                return
            if self.vehicle_source == "feed":
                # Nothing to command, and said rather than left to time out.
                if cid is not None:
                    await self._send(ws, {
                        "type": "ack", "id": cid, "ok": False, "result": -1,
                        "text": "this session has no MAVLink vehicle (--vehicle feed): "
                                "there is nothing to command"})
                return
            if self._commander is None or self._commander is ws:
                if self._commander is not ws:
                    self._record("commander", text=f"command taken by {_peer(ws)}", peer=_peer(ws))
                self._commander = ws
                if cid is not None:
                    await self._send(ws, {"type": "ack", "id": cid, "ok": True, "result": 0, "text": "commander"})
                await self._send_drill_to(ws)
            elif force:
                displaced = self._commander
                self._commander = ws
                print("[gs] command authority taken over by another console")
                self._record("commander", text=f"command taken over by {_peer(ws)} from "
                                               f"{_peer(displaced)}", peer=_peer(ws))
                await self._send(displaced, {
                    "type": "commander", "held": False,
                    "text": "another console took command"})
                if cid is not None:
                    await self._send(ws, {"type": "ack", "id": cid, "ok": True,
                                          "result": 0, "text": "commander (taken over)"})
                # The drill changes hands with command: the new commander is
                # told what was planted, the old one is now crew.
                await self._send_drill_to(ws)
                await self._send_drill_to(displaced)
            elif cid is not None:
                await self._send(ws, {"type": "ack", "id": cid, "ok": False, "result": -1, "text": "not commander"})

        elif mtype == "command":
            cid = msg.get("id")
            if not isinstance(cid, str) or not cid:
                await self._send(ws, {"type": "ack", "id": cid, "ok": False, "result": -1,
                                      "text": "command needs a string id"})
                return
            if ws is not self._commander:
                await self._send(ws, {"type": "ack", "id": cid, "ok": False, "result": -1, "text": "not commander"})
                return
            try:
                raw_args = msg.get("args")
                args = raw_args if isinstance(raw_args, dict) else {}
                if msg.get("name") == "set_message_interval":
                    # A stream rate is a command now, so it arrives here rather
                    # than on the legacy `{type:"stream"}` path -- and the link
                    # budget has to apply to both spellings, or the cap is only
                    # a suggestion to whichever client asks the old way.
                    try:
                        args = {**args, "hz": self.clamp_stream_hz(
                            int(args.get("msgId")), float(args.get("hz") or 0))}
                    except (TypeError, ValueError):
                        pass  # build_command owns the complaint about bad args
                mav_cmd, params = build_command(msg.get("name"), args)
            except (ValueError, TypeError) as exc:
                await self._send(ws, {"type": "ack", "id": cid, "ok": False, "result": -1, "text": str(exc)})
                return
            # Route the eventual ack back to this client, then hand off to the mav thread.
            self._pending_clients[cid] = ws
            self._cmd_queue.put({"id": cid, "mav_cmd": mav_cmd, "params": params})

        elif mtype == "status":
            # Ask the daemon what it thinks. Read-only, open to any client, and
            # it allocates nothing: every field below is state gs already keeps.
            #
            # This exists for the field. When something is wrong during a
            # day-in-the-life run -- commands timing out, a stream missing, the
            # wrong rates on a radio -- the question is always "what did gs
            # decide?", and there was no way to ask. The answers that matter are
            # the ones gs INFERRED rather than was told: which transport it
            # found, what budget it derived from it, which vehicle it locked
            # onto, and whether it has been quietly reopening the link or
            # swallowing handler exceptions.
            await self._send(ws, self.status())

        elif mtype == "param_refresh":
            # Deliberately open to any client, and pinned as such by H22: a
            # refresh is a read, a viewer wanting to see the param table takes
            # nothing from the operator, concurrent requests dedupe, and the
            # walk is paced to a share of the link. Tightening it to the
            # commander was my first instinct and it was wrong -- that test
            # exists to catch exactly that reflex.
            #
            # What the dedupe does NOT cover is REPETITION. A walk is ~10 s on a
            # 57600 radio, and a client that asks again the moment each one
            # finishes holds 30% of the operator's link for as long as it likes,
            # with nothing the operator can do about it. So non-commanders are
            # rate-limited between walks; the commander never is, because a
            # vehicle reboot clears every parameter and re-reading immediately
            # is the correct response to it.
            cid = msg.get("id")
            if ws is not self._commander:
                since = _mono_ms() - self._param_refresh_opened_at
                if self._param_refresh_opened_at and since < PARAM_REFRESH_COOLDOWN_MS:
                    wait_s = (PARAM_REFRESH_COOLDOWN_MS - since) / 1000
                    await self._send(ws, {
                        "type": "param_progress", "id": cid, "received": 0,
                        "count": 0, "done": True,
                        "error": f"a refresh ran recently; a viewer may ask again "
                                 f"in {wait_s:.0f}s (the link is shared)"})
                    return
                self._param_refresh_opened_at = _mono_ms()
            self._param_queue.put({"kind": "refresh"})

        elif mtype == "param_set":
            # A write -> commander only, like a command.
            cid = msg.get("id")
            if ws is not self._commander:
                await self._send(ws, {"type": "param_ack", "id": cid, "name": msg.get("name"),
                                      "value": msg.get("value"), "ok": False, "text": "not commander"})
                return
            # Only route an ack back when there is an id to route it under. An
            # id-less param_set used to be filed under the key `None`, so two
            # clients sending one would cross-deliver each other's verdicts.
            # (Commander-only, so one client in practice; the mission path
            # already guards this and the two should not differ.)
            if cid is not None:
                self._pending_clients[cid] = ws
            self._param_queue.put({"kind": "set", "id": cid, "name": msg.get("name"),
                                   "value": msg.get("value"), "ptype": msg.get("ptype")})

        elif mtype == "stream":
            # Not a display preference, despite how it reads. This sends
            # SET_MESSAGE_INTERVAL, which changes what the VEHICLE transmits,
            # for every client, out of a shared and finite link budget -- and it
            # was open to any phone on the hub's WiFi. That is the H14 failure
            # with a different trigger: a careless tab asking for a fat message
            # at a high rate is the operator's commands competing for a radio
            # they were already measured to lose. The clamp above bounds the
            # damage; the authority question is separate. A write to the
            # aircraft belongs to the console that holds command, exactly like a
            # param write or a mission upload.
            cid = msg.get("id")
            if ws is not self._commander:
                if cid is not None:
                    await self._send(ws, {"type": "ack", "id": cid, "ok": False,
                                          "result": -1, "text": "not commander"})
                return
            self._misc_queue.put({"kind": "stream", "msgId": msg.get("msgId"), "hz": msg.get("hz", 0)})

        elif mtype in ("mission_push", "fence_push", "rally_push"):
            # Upload a mission/fence/rally plan -> commander only (changes the plane).
            plane = _PLAN_PLANES[mtype]
            mid = msg.get("id")
            if ws is not self._commander:
                await self._send(ws, {"type": plane["ack_type"], "id": mid, "ok": False,
                                      "result": -1, "text": "not commander"})
                return
            if mid is not None:
                self._pending_clients[mid] = ws
            self._mission_queue.put({"kind": "push", "id": mid, "items": msg.get("items") or [],
                                     "mtype": plane["mtype"], "rtype": plane["rtype"],
                                     "ack_type": plane["ack_type"]})

        elif mtype in ("mission_pull", "fence_pull", "rally_pull"):
            # Read the current plan; still open to any client, because the
            # result is broadcast to all and a viewer seeing the real plan is
            # the point. Rate-limited for non-commanders: see
            # PLAN_PULL_COOLDOWN_MS for what an unthrottled loop did to the
            # operator's own uploads.
            plane = _PLAN_PLANES[mtype]
            if ws is not self._commander:
                since = _mono_ms() - self._plan_pull_opened_at
                if self._plan_pull_opened_at and since < PLAN_PULL_COOLDOWN_MS:
                    wait_s = (PLAN_PULL_COOLDOWN_MS - since) / 1000
                    await self._send(ws, {
                        "type": plane["ack_type"], "ok": False, "result": -1,
                        "text": f"a plan read ran recently; a viewer may ask "
                                f"again in {wait_s:.0f}s (the link is shared)"})
                    return
                self._plan_pull_opened_at = _mono_ms()
            self._mission_queue.put({"kind": "pull", "mtype": plane["mtype"],
                                     "rtype": plane["rtype"], "ack_type": plane["ack_type"]})

        elif mtype == "ops_push":
            # Share the day's ops plan. Commander-only, like a fence: it is what
            # every console, and the public viewer, will be shown as THE plan.
            oid = msg.get("id")
            if ws is not self._commander:
                await self._send(ws, {"type": "ops_ack", "id": oid, "ok": False, "text": "not commander"})
                return
            try:
                self.practice.set_plan(msg.get("plan"))
            except OpsPlanError as exc:
                await self._send(ws, {"type": "ops_ack", "id": oid, "ok": False, "text": str(exc)})
                return
            await self._send(ws, {"type": "ops_ack", "id": oid, "ok": True, "text": "shared"})
            self._broadcast_drill()

        elif mtype in ("practice_start", "practice_stop", "fault_fire", "fault_clear", "fault_inject"):
            # Running a drill writes to the world the aircraft flies in, so it
            # is commander-only AND needs --practice (Practice.refusal).
            pid = msg.get("id")

            async def answer(ok: bool, text: str) -> None:
                await self._send(ws, {"type": "practice_ack", "id": pid, "ok": ok, "text": text})

            if ws is not self._commander:
                await answer(False, "not commander")
                return
            if self.replaying and mtype in ("practice_start", "fault_fire", "fault_inject"):
                await answer(False, "gs is replaying a recorded flight; there is nothing to inject into")
                return
            now = _mono_ms()
            with self._lock:
                armed = bool(self.latest.get("armed"))
            try:
                if mtype == "practice_start":
                    text = self.practice.start(now, armed)
                elif mtype == "practice_stop":
                    text = self.practice.stop(now)
                elif mtype == "fault_fire":
                    text = self.practice.fire(str(msg.get("faultId")), now)
                elif mtype == "fault_inject":
                    text = self.practice.inject(msg.get("fault"), now, armed)
                else:
                    text = self.practice.clear(str(msg.get("faultId")), now)
            except OpsPlanError as exc:
                await answer(False, str(exc))
                return
            print(f"[gs] practice: {mtype} -> {text}")
            await answer(True, text)
            if mtype == "fault_inject":
                # The plan grew by one: the commander's console lists it.
                self._broadcast_drill(ops=True, session=False)

        elif mtype == "mission_set_current":
            # "Jump to waypoint N" changes the flight path, so it answers like
            # one. A non-commander's request was dropped in SILENCE -- the only
            # privileged handler that did not refuse explicitly -- and a `seq`
            # that cannot pack as uint16 was logged on the hub with nothing sent
            # back, so the console showed no result either way.
            mid = msg.get("id")
            if ws is not self._commander:
                await self._send(ws, {"type": "mission_current_ack", "id": mid,
                                      "ok": False, "result": -1,
                                      "text": "not commander"})
                return
            seq = msg.get("seq", 0)
            if isinstance(seq, bool) or not isinstance(seq, int) or not 0 <= seq <= 0xFFFF:
                await self._send(ws, {"type": "mission_current_ack", "id": mid,
                                      "ok": False, "result": -1,
                                      "text": f"seq must be 0..65535, got {seq!r}"})
                return
            if mid is not None:
                self._pending_clients[mid] = ws
            self._mission_queue.put({"kind": "set_current", "id": mid, "seq": seq})

    def _emit_ack(self, event: dict[str, Any]) -> None:
        # Runs in the asyncio loop (scheduled via call_soon_threadsafe).
        practice = self._practice_cmds.get(event["id"])
        if practice is not None:
            if event.get("final", True):
                del self._practice_cmds[event["id"]]
                self._practice_result(practice[0], practice[1], event["ok"],
                                      f"PX4: {event['text']}")
            return
        self._spawn(self._deliver_ack(event))

    async def _deliver_ack(self, event: dict[str, Any]) -> None:
        final = event.get("final", True)
        ws = (self._pending_clients.pop(event["id"], None) if final
              else self._pending_clients.get(event["id"]))
        if ws is None:
            return
        await self._send(ws, {
            "type": "ack", "id": event["id"],
            "ok": event["ok"], "result": event["result"], "text": event["text"],
            "final": final,
        })

    def _emit_param_ack(self, event: dict[str, Any]) -> None:
        # Runs in the asyncio loop (scheduled via call_soon_threadsafe).
        self._spawn(self._deliver_param_ack(event))

    async def _deliver_param_ack(self, event: dict[str, Any]) -> None:
        ws = self._pending_clients.pop(event["id"], None)
        if ws is None:
            return
        await self._send(ws, {
            "type": "param_ack", "id": event["id"], "name": event["name"],
            "value": event["value"], "ok": event["ok"], "text": event["text"],
        })

    # --- practice (practice.py) ----------------------------------------------
    def _blacked_out(self) -> bool:
        return bool(self._blackout_until) and _mono_ms() < self._blackout_until

    def _practice_message(self) -> dict[str, Any]:
        return self.practice.message(_mono_ms(), _MONO_ORIGIN_MS)

    # The drill is blind. The commander sets the faults up and fires them; the
    # rest of the crew is told that a practice session is on and where everyone
    # stands, but not what was planted or when. They are there to find the fault
    # from the aircraft, the way they would have to in the air. The public relay
    # is crew too.
    @staticmethod
    def _crew_view(msg: dict[str, Any]) -> dict[str, Any]:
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

    def _broadcast_drill(self, ops: bool = True, session: bool = True) -> None:
        """Asyncio thread: the plan and/or session to every console, in full
        only to the commander's."""
        self._drop_slow_clients()
        boss = self._commander if self._commander in self._clients else None
        crew = [ws for ws in self._clients if ws is not boss]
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
        loop = self._loop
        if loop is not None:
            loop.call_soon_threadsafe(lambda: self._broadcast_drill(ops=False))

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
        """Record how a fire/clear went, and say it in the commander's log only:
        the crew finds a fault from the aircraft (SIM_TRUTH_KEYS)."""
        self.practice.note_result(fault_id, phase, ok, text)
        label = next((f["label"] or KIND_NAMES[f["kind"]] for f in (self.practice.plan or {}).get("faults", [])
                      if f["id"] == fault_id), fault_id)
        verb = "injected" if phase == "fire" else "cleared"
        line = {"type": "statustext", "severity": 4 if ok else 3,
                "text": f"practice: {label} {verb if ok else 'NOT ' + verb} -- {text}", "t": _now_ms()}
        loop = self._loop
        if loop is not None:
            loop.call_soon_threadsafe(self._tell_commander, line)

    def _tell_commander(self, msg: dict[str, Any]) -> None:
        boss = self._commander
        if boss is not None and boss in self._clients:
            websockets.broadcast([boss], dumps(msg))

    def _practice_execute(self, action: str, fault: dict[str, Any]) -> None:
        """Carry out one fire or clear. Must not block: it runs under the
        session's lock on the asyncio thread."""
        kind, fid = fault["kind"], fault["id"]
        if kind == "link_loss":
            if action == "fire":
                self._blackout_until = _mono_ms() + (duration_ms(fault) or 0)
                text = "gs has stopped hearing and talking to the vehicle"
            else:
                self._blackout_until = 0
                text = "gs is back on the link"
            print(f"[gs] practice: link_loss {action}")
            self._practice_result(fid, action, True, text)
            return
        if kind in ("gps_loss", "airspeed_fail"):
            mav_cmd, params = inject_command(fault, on=(action == "fire"))
            cid = f"practice:{action}:{fid}:{secrets.token_hex(4)}"
            self._practice_cmds[cid] = (fid, action)
            self._cmd_queue.put({"id": cid, "mav_cmd": mav_cmd, "params": params})
            return

        # A sim disturbance: an HTTP round trip, off this thread.
        api = self.practice.sim_api

        def run() -> None:
            ok, text = True, "sim accepted"
            for rec in sim_records(fault):
                if action == "fire":
                    ok, text = post_json(f"{api}/api/disturb", rec)
                else:
                    ok, text = post_json(f"{api}/api/disturb/clear", {"path": rec["path"]})
                if not ok:
                    break
            self._practice_result(fid, action, ok, text)

        threading.Thread(target=run, daemon=True, name=f"practice-{fid}").start()

    def _history_message(self) -> dict[str, Any]:
        """The run so far, for a console that has just connected. It is crew
        until it claims, so in a drill its frames are the crew's: the track
        keeps the commander's, which carry the sim's truth (SIM_TRUTH_KEYS)."""
        history = self._track.message()
        if self.practice.enabled:
            history["frames"] = [{k: v for k, v in f.items() if k not in SIM_TRUTH_KEYS}
                                 for f in history["frames"]]
        return history

    async def _serve(self) -> None:
        self._loop = asyncio.get_running_loop()

        async def handler(ws: Any) -> None:
            # Where the aircraft has been this run, before where it is now, so a
            # reloaded or late page draws the track instead of starting blank.
            if not self.replaying:
                await self._send(ws, self._history_message())
                if self._last_fence is not None:
                    await self._send(ws, self._last_fence)
                # The mission the vehicle holds and where it is in it, so a page
                # opened mid-flight draws the plan without anyone downloading.
                held, seq = self._last_mission, self._mission_seq
                if held is not None:
                    await self._send(ws, held)
                    if seq is not None:
                        await self._send(ws, {"type": "mission_current", "seq": seq})
            # A console that has just connected is crew until it claims.
            await self._send_drill_to(ws)
            self._clients.add(ws)
            peer = _peer(ws)
            self._record("console", text=f"console connected from {peer}", peer=peer,
                         clients=len(self._clients))
            try:
                async for raw in ws:
                    try:
                        await self._on_ws_message(ws, raw)
                    except Exception as exc:
                        # One malformed message must not close the socket (and with
                        # it, silently drop this client's command authority).
                        print(f"[gs] bad ws message ignored: {exc!r}")
                        await self._send(ws, {"type": "ack", "id": None, "ok": False,
                                              "result": -1, "text": f"bad message: {exc}"})
            except Exception:
                pass  # connection dropped; cleaned up below
            finally:
                self._clients.discard(ws)
                self._record("console", text=f"console disconnected ({peer})", peer=peer,
                             clients=len(self._clients))
                if self._commander is ws:
                    self._commander = None
                    self._record("commander", text=f"command released: the commander's console "
                                                   f"({peer}) disconnected", peer=None)

        # Short ping cycle: a commander tab that vanishes without a FIN (WiFi drop)
        # releases authority in ~10 s instead of websockets' default 40 s.
        if self.relay is not None:
            self._spawn(self.relay.run())
        try:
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
                # Said every start, not once in a README. The hub runs an open
                # WiFi on a flight line; without a token, anyone within range
                # who loads the page can arm the aircraft.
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
                    # This loop IS the daemon: an exception out of it ends
                    # asyncio.run and takes command authority and every open
                    # operation with it. Lose the tick, keep the daemon.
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
            print(f"[gs] {text}")
            self._broadcast({"type": "statustext", "severity": 4,
                             "text": f"gs: {text}", "t": _now_ms()})

    def _broadcast_tick(self) -> None:
        """One 25 Hz telemetry frame to every console and the relay."""
        # Two clocks, deliberately: `mono` for freshness (it cannot step),
        # `wall` for the timestamp the console and the logs display.
        mono, wall = _mono_ms(), _now_ms()
        with self._lock:
            mav_at, json_at = self.last_mav_at, self.last_json_at
            frame = dict(self.latest)
            src_at = dict(self._src_at)
        # A MAVLink vehicle, once seen, is the sole authority on link health:
        # the JSON feed must never keep the link green for a dead autopilot.
        # A pure flightlink run (no PX4) falls back to the JSON feed, which
        # is then genuinely the only source there is.
        last = mav_at if mav_at else json_at
        state = self._link_state(mono, last)
        frame["type"] = "telemetry"
        # Who the vehicle is this session (VEHICLE_SOURCES), on every frame.
        frame["vehicleSource"] = self.vehicle_source
        # `t` stays the wall clock: it is the timestamp a human and a log
        # read, and the contract has always said so.
        frame["t"] = wall
        # `upMs` is new, and is the clock a CLIENT should difference.
        # The console was throttling its HUD and sampling its history on
        # `t` -- i.e. on this hub's wall clock -- so a backward NTP step
        # froze the HUD for the length of the step. Monotonic ms since
        # the daemon started cannot step, cannot go backward, and
        # doubles as a daemon-uptime readout.
        frame["upMs"] = mono - _MONO_ORIGIN_MS
        frame["linkState"] = state
        frame["connected"] = (state == "alive")
        if self.replaying:
            frame["replay"] = True
        if self.practice.enabled:
            # On every frame, like `replay`: a console that joins mid-session
            # must know the faults it sees may be planted.
            frame["practice"] = True
        # How old the newest vehicle data actually is, so the UI can say
        # "frozen 42 s ago" instead of quietly showing a stale position.
        # Both sides monotonic, so a clock step cannot make it negative.
        frame["dataAgeMs"] = (mono - last) if last else None
        # Per-group ages, so a client can tell a stopped stream from a
        # live one instead of redrawing its last value forever. A group
        # that has never been seen is simply absent -- "no wind estimate
        # yet" and "a wind estimate from four minutes ago" are different
        # things and a client should be able to say which it has.
        if src_at:
            frame["ages"] = {g: mono - at for g, at in src_at.items()}
        if not self.replaying:
            self._track.add(frame)
        payload = dumps(frame)
        self._drop_slow_clients()
        if self.practice.enabled:
            # The crew's frame carries only what the aircraft could have
            # sent (SIM_TRUTH_KEYS); the commander's carries it all.
            crew_payload = dumps({k: v for k, v in frame.items() if k not in SIM_TRUTH_KEYS})
            boss = self._commander if self._commander in self._clients else None
            crew = [ws for ws in self._clients if ws is not boss]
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
            # Say it in the daemon's own log too. When the PX4 container
            # went away under a live run, every console was told and gs's
            # log recorded nothing -- so the operator reading the daemon
            # (the thing `commandant logs` shows) had no line to find.
            print(f"[gs] link {self._last_link_state} -> {state}"
                  + ("" if state == "alive" else
                     f" (no vehicle data for {(mono - last) / 1000:.0f}s)" if last else ""))
            # lastMsgMs is documented as a wall-clock figure, so convert
            # the monotonic watermark back rather than leak uptime into it.
            link = dumps({"type": "link", "state": state,
                          "lastMsgMs": (wall - (mono - last)) if last else 0})
            if self._clients:
                websockets.broadcast(self._clients, link)
            if self.relay is not None:
                self.relay.offer(link, "link")
        # Track transitions even with no clients so the next connect is correct.
        self._last_link_state = state

    def run_replay(self, path: str, speed: float = 1.0, loop: bool = False) -> None:
        """Serve a recorded flight to the console instead of a live link.

        No MAVLink or JSON socket is opened at all: there is nothing to talk to,
        and a replay that bound the live ports would collide with the daemon
        actually flying the aircraft."""
        from .replay import replay as _replay
        self.replaying = True
        if self.flight_log is not None:
            # Recording a replay would be recording our own echo.
            self.flight_log = None
        threading.Thread(target=_replay, args=(self, path, speed, loop),
                         daemon=True).start()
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
                     mppts=list(self.mppts), version=__version__,
                     practice=self.practice.enabled)
        if not feed:
            threading.Thread(target=self._mav_loop, daemon=True).start()
        threading.Thread(target=self._json_loop, daemon=True).start()
        self.watchdog.start()
        try:
            asyncio.run(self._serve())
        finally:
            # The tail of a log is usually the interesting part, so flush it on
            # the way out rather than leaving the last second in a buffer.
            if self.flight_log is not None:
                self.flight_log.stop()
