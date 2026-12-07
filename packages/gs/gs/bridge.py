"""MAVLink + the simulator's JSON feed -> the WebSocket the console reads.

    PX4 ──MAVLink──► [gs] ──JSON/WS (WS_PORT)──► console
         flightlink JSON/UDP:14555 ─┘  (the sim's power model and scene: FEED_KEYS)

gs cannot tell a simulated PX4 from the aircraft, which is what makes "sim ==
real aircraft" hold. Why each constant and rule below is what it is, with the
failure that taught it, is in the comment above it (folded in from the old docs/gs-notes.md).
"""

# --- notes kept from docs/gs-notes.md: the module as first written, and lines since rewritten (each under
# the line it was filed on) ---
# [module]
# MAVLink + JSON -> WebSocket telemetry bridge (Phase 0).
#
# Faithful Python/pymavlink port of the TypeScript bridge that previously ran
# inside the Next server (console/src/lib/bridge/bridge.ts). Browsers can't open
# raw UDP, so this attaches to PX4's GCS MAVLink stream (via mavlink-router) and
# re-serves a decoded JSON telemetry frame over a WebSocket the Cesium UI reads.
# It is blind to whether PX4 is driven by the sim or a real airframe -- that is
# what makes "sim == real aircraft" hold.
#
#     PX4 ──MAVLink/UDP──► [gs] ──JSON/WS:8790──► console (Cesium)
#          flightlink JSON/UDP:14555 ─┘  (the sim's power model and scene: FEED_KEYS)
#
# The emitted frame shape is identical to the old bridge so the console needs no
# change beyond no longer starting its own in-process bridge.
# [Bridge._start_param_set: `name = str(item.get("name") or "")`]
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
# [Bridge._service_missions: `text = "timeout (restart loop)"`]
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
# [Bridge._service_missions: `if op.get("last_seq") is None:`]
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
# [Bridge._note_boot_ms: `suspect = self._boot_suspect`]
# Ambiguous: a reordered frame, or a reboot that happened
# within REBOOT_GAP_MS of the last report. One frame cannot
# say which, so a candidate is held and confirmed only when
# the next frame continues from it. See BOOT_REBOOT_RATIO.
# [Bridge._on_mav_state: `if (getattr(msg, "coordinate_frame", 0) not in _GLOBAL_FRAMES`]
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
# [Bridge._on_mav_state: `wx, wy = msg.wind_x, msg.wind_y`]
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
# [Bridge._on_mav_state: `f = msg.flags`]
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
# [Bridge._on_statustext: `if isinstance(raw, bytes):`]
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
# [Bridge._on_statustext: `on_wire = len(text.rstrip("\x00").encode("utf-8", "replace"))`]
# pymavlink hands us a str, having already decoded with replacement.
# Re-encoding can only over-count (a character split across the
# boundary became one U+FFFD, three bytes), and over-counting means
# "not terminated", which waits for the next chunk instead of
# cutting the message short. Erring that way is the safe direction.
# [Bridge._on_statustext: `complete = (run["last"] is not None and contiguous`]
# A terminating chunk no longer flushes on arrival. It used to, so the
# measured PX4 pair arriving in the other order (seq=1 "t" first, then
# seq=0 "Arming denied: ... failures firs") emitted "t ...(incomplete)"
# and then the first half as a separate message. The terminator tells us
# where the run ENDS, not that it is complete: hold until every chunk up
# to it has arrived, and let `_expire_text_runs` cover the ones that
# never do. The docstring promised a reordered pair was already correct;
# it was only correct in one of the two orders.
# [Bridge._on_mav_protocol: `armed = bool(msg.base_mode & mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARME`]
# A fence nobody downloaded was drawn nowhere: a console only had one
# after pressing Download, so a fence another client uploaded (the
# sim puts one up with its mission) never appeared, least of all on
# the relay's read-only view, which cannot ask. Read it when the
# vehicle arms: PX4 checks the fence before it will arm, so by then
# it is the one being enforced. (MISSION_CURRENT's fence_id would say
# when it changes, but pymavlink 2.4.50 does not decode it.)
# [Bridge._apply_json: `feed_vehicle = self.vehicle_source == "feed"`]
# Validate BEFORE believing any of it, and before the frame counts as
# evidence of a live link. `last_json_at` was set unconditionally at the
# top of this method, so a single malformed UDP packet from anyone in
# WiFi range made `_link_state` report `alive` -- with a fabricated
# position and armed state -- when no aircraft existed at all. A frame
# that carries nothing believable is not a telemetry frame.
# [Bridge._on_ws_message: `cid = msg.get("id")`]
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
# [Bridge._on_ws_message: `if not self._token_ok(msg.get("token")):`]
# Authority is gated HERE and nowhere else, because this is the only
# door to it: every privileged path below already refuses anyone who
# is not the commander, so a token checked once at the claim covers
# commands, parameter writes, mission and fence uploads, and any
# future one, without a list to keep in step.
#
# Telemetry is deliberately NOT gated. The hub's premise is "join the
# WiFi, open the page", and someone watching the aircraft fly is the
# point of it; what needs a secret is arming one.
# [Bridge._on_ws_message: `cid = msg.get("id")`]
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
# [Bridge._on_ws_message: `if cid is not None:`]
# Only route an ack back when there is an id to route it under. An
# id-less param_set used to be filed under the key `None`, so two
# clients sending one would cross-deliver each other's verdicts.
# (Commander-only, so one client in practice; the mission path
# already guards this and the two should not differ.)
# [Bridge._on_ws_message: `cid = msg.get("id")`]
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
# [Bridge._on_ws_message: `mid = msg.get("id")`]
# "Jump to waypoint N" changes the flight path, so it answers like
# one. A non-commander's request was dropped in SILENCE -- the only
# privileged handler that did not refuse explicitly -- and a `seq`
# that cannot pack as uint16 was logged on the hub with nothing sent
# back, so the console showed no result either way.
# [Bridge._broadcast_tick: `last = mav_at if mav_at else json_at`]
# A MAVLink vehicle, once seen, is the sole authority on link health:
# the JSON feed must never keep the link green for a dead autopilot.
# A pure flightlink run (no PX4) falls back to the JSON feed, which
# is then genuinely the only source there is.
# [Bridge._broadcast_tick: `frame["upMs"] = mono - _MONO_ORIGIN_MS`]
# `upMs` is new, and is the clock a CLIENT should difference.
# The console was throttling its HUD and sampling its history on
# `t` -- i.e. on this hub's wall clock -- so a backward NTP step
# froze the HUD for the length of the step. Monotonic ms since
# the daemon started cannot step, cannot go backward, and
# doubles as a daemon-uptime readout.
# [Bridge._broadcast_tick: `if src_at:`]
# Per-group ages, so a client can tell a stopped stream from a
# live one instead of redrawing its last value forever. A group
# that has never been seen is simply absent -- "no wind estimate
# yet" and "a wind estimate from four minutes ago" are different
# things and a client should be able to say which it has.

from __future__ import annotations

import asyncio
import json
import math
import os
import queue
import re
import secrets
import socket
import threading
import time
import traceback
from collections import deque
from collections.abc import Iterator
from typing import Any

import websockets

from gs.calstore import CAL_SET, CalStore, board_commit, board_uid, calibrated_any
from gs import aircraft as _aircraft
from gs.presence import Presence

# MAVLink 2, and rebound explicitly: the flag alone does nothing once anything
# has imported mavutil, and the v2-only messages then vanish without an error.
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
from . import console as _console
from . import endpoint as _endpoint
from . import host as _host
from . import mppt as _mppt
from . import packs as _bms
from . import protocol as P
from .endpoint import stable_device_path  # noqa: F401  (its tests reach it here)
from .events import EventDecoder, find_metadata
from .explain import Context as ExplainContext, FailingChecks, explain, is_check
from . import loudness as _loud
from . import preflight as _preflight
from . import flash as _flash
from .flightlog import FlightLog
from .ftp import FtpRead
from .mission import (  # noqa: F401  (tests and frame_diff reach these here)
    _CMD_TO_KIND, _FENCE_CIRCLE_KINDS, _FENCE_POLY_KINDS, _ITEM_PARAMS, _KIND_TO_CMD, _MISSION_PROTOCOL, _PLAN_PLANES,
    FENCE_POLYGON_MIN_VERTICES, MAV_MISSION_TYPE_FENCE, MAV_MISSION_TYPE_MISSION, MAV_MISSION_TYPE_RALLY,
    MISSION_TOTAL_UNKNOWN, mission_current_id, mission_item_fields, mission_item_to_console, mission_result_text,
    plan_difference, sent_item_to_console, validate_fence_plan,
)
from .params import _INT_PTYPES, param_decode, param_echo_matches, param_encode, wire_f32 as _wire_f32  # noqa: F401
from .practice import KIND_NAMES, OpsPlanError, Practice, inject_command, post_json, sim_records, duration_ms
from .track import RunTrack
from .watchdog import Watchdog

if not hasattr(mavutil.mavlink, "MAVLINK_MSG_ID_ACTUATOR_OUTPUT_STATUS"):
    mavutil.set_dialect(os.environ.get("MAVLINK_DIALECT", "all"))
M = mavutil.mavlink

BROADCAST_HZ = 25
# The websocket ping cycle: a console whose socket stops answering (a closed laptop, a dropped WiFi, a frozen
# tab) is closed after WS_PING_S + WS_PING_S and leaves the presence record, releasing command if it held it.
WS_PING_S = 5.0
# The board's uid (AUTOPILOT_VERSION) is asked for this often after a vehicle locks, at most UID_ASK_MAX times.
UID_ASK_MS = 2000
UID_ASK_MAX = 10
STALE_MS = 2000          # no vehicle traffic for this long: the link is "stale"
LOST_MS = 5000           # ...and for this long: "lost"
# The vehicle's uptime clock going backward is a reorder, a 49.7-day wrap or a reboot.
REBOOT_GAP_MS = 5000             # a backward jump this big is a reboot (or the wrap)
# time_boot_ms is uint32 MILLISECONDS, so the vehicle's uptime counter wraps at
# 49.7 days. For a solar aircraft meant to stay up for days to weeks that is a
# flight event, not a theoretical one -- and at the wrap the counter jumps from
# ~2^32 to near zero, which is indistinguishable from a reboot unless the
# previous value is taken into account. Calling it a reboot would abandon every
# in-flight handshake and tell the console to throw away its param cache, with a
# warning saying the aircraft restarted, 49.7 days into a healthy flight.
BOOT_MS_WRAP = 2 ** 32           # time_boot_ms is uint32 ms
BOOT_WRAP_MARGIN_MS = 60_000     # "near" either end of the counter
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
BOOT_REBOOT_RATIO = 2            # a smaller jump is a candidate only if it lost half the uptime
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
BOOT_REBOOT_MIN_UPTIME_MS = 5_000    # ...and the vehicle had been up this long
# A run of reboots is two sources sharing a sysid, which gs names instead of obeying.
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
POS_PEERS_MAX = 16
REBOOT_STORM_WINDOW_MS = 10_000
REBOOT_STORM_MAX = 3
ASKED_MAX = 256                  # request ids remembered, to name a refusal in the event log
ASKED_TEXT_MAX = 80
CMD_HISTORY_MAX = 200             # cmd_log messages a console is sent on connect
CONSOLE_WRITES = ("command", "command_raw", "param_set")
NOT_RELAYED = frozenset({"scripts", "calibration", "firmware", "flash_start", "flash_log", "flash_done"})      # broadcasts the public viewer is never sent
# The commanded-path overlay (targetLat/Lon/Alt) is PX4's POSITION_TARGET_GLOBAL_INT
# and nothing else (see FEED_KEYS). The sim's feed carried a target too, and the
# two took turns on a 2 s timer: the feed projects the setpoint about ITS OWN
# home (AircraftSim systems/flightlink.py) while the position on screen is PX4's
# about PX4's origin, which put the orange path a constant 2310 m from the
# aircraft whenever the feed had the turn.
TARGET_STALE_MS = 3000           # re-request POSITION_TARGET once the setpoint stream goes quiet
# The age group of each message: fields that arrive together go stale together.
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
    "GLOBAL_POSITION_INT": "position", "ATTITUDE": "attitude", "HIGHRES_IMU": "imu",
    "VFR_HUD": "airdata", "WIND_COV": "wind", "GPS_RAW_INT": "gps", "BATTERY_STATUS": "battery",
    "ACTUATOR_OUTPUT_STATUS": "actuators", "HIL_ACTUATOR_CONTROLS": "actuators",
    "SYS_STATUS": "health", "EKF_STATUS_REPORT": "ekf", "ESTIMATOR_STATUS": "ekf",
    "EXTENDED_SYS_STATE": "landed", "HOME_POSITION": "home",
    "RC_CHANNELS": "rc", "SERVO_OUTPUT_RAW": "servo",
}
# EXTENDED_SYS_STATE.landed_state, named. 0 (undefined) is absent, not a guess.
# gs ignored this message although PX4 streams it on the GCS link, so neither gs
# nor the console could say whether the aircraft was in the air: a rehearsal
# that guessed from relative altitude read EKF drift on the runway as flight.
RC_RSSI_UNKNOWN = 255            # RC_CHANNELS.rssi: UINT8_MAX = not known
RC_NO_VALUE = 65535              # RC_CHANNELS.chanN_raw: UINT16_MAX = unused
SERVO_OUTPUTS = 16               # SERVO_OUTPUT_RAW servo1..16 (9..16 are MAVLink 2 extensions)
GPS_SATS_UNKNOWN = 255           # GPS_RAW_INT.satellites_visible: UINT8_MAX = not known
_LANDED_STATES = {1: "on_ground", 2: "in_air", 3: "takeoff", 4: "landing"}   # 0: absent, not a guess

TARGET_SYSTEM = 1                # until a vehicle is locked (Bridge._vehicle)
TARGET_COMPONENT = 1
GCS_SYSTEM = 255                 # our own identity on the wire (QGC convention)
GCS_COMPONENT = 190              # MAV_COMP_ID_MISSIONPLANNER
# gs's own sends of one command number remembered at most (their acks are told apart from an operator's).
INTERNAL_SENT_MAX = 64
# A resend of an actuator test with less than this left of its hold is not sent.
ACTUATOR_TEST_RESEND_MIN_S = 0.2
CMD_MAX_TRIES = 3                # COMMAND_LONG sends before "timeout"
CMD_RETRY_MS = 1000
CMD_IN_PROGRESS_MS = P.CMD_IN_PROGRESS_MS   # after MAV_RESULT_IN_PROGRESS, the wait for the final ack
# After a command times out its ACKs can still arrive (a saturated radio). For
# this long they are owed echoes: never a verdict on the next command of that
# number, and the first is told to the operator, whose console said "timeout"
# about a vehicle that may well have acted.
MPPT_SAID_MS = 2000              # a STATUSTEXT about an MPPT this recent is put beside its command's answer
LATE_ACK_WINDOW_MS = 10000       # an ACK this long after a timeout is that command's echo
# A mode command's ACK is not its verdict. MEASURED against PX4 1.16 SITL:
# DO_SET_MODE to AUTO.MISSION with an unflyable plan ACKs MAV_RESULT_ACCEPTED,
# then commander says "Switching to Mission is currently not available" and the
# vehicle stays in AUTO.LOITER -- while gs told the console "accepted". The
# verdict is the mode the vehicle then reports. HEARTBEAT is 1 Hz on a fat pipe
# and slower on a rate-capped radio, hence the margin.
MODE_VERIFY_MS = 5000            # a mode command's verdict is the mode PX4 then reports
HOST_SAMPLE_MS = 5000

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
SERIAL_WRITE_TIMEOUT_S = 2.0     # a serial write that waits this long is a stuck peer
LINK_WRITE_FAILURES_BEFORE_REOPEN = 3

PARAM_PROGRESS_EVERY = 25
PARAM_GAP_QUIET_MS = 1500        # the list went quiet: re-request what is missing
PARAM_SET_TIMEOUT_MS = 2000
PARAM_SET_MAX_TRIES = 3
PARAM_GAP_MAX_SWEEPS = 10
# Gap reads per quiet sweep on a fat pipe (a radio takes the paced path). It was
# 20, and each sweep waits PARAM_GAP_QUIET_MS after its own replies, so the
# refill ran at a fixed 13 params/s whatever the link. MEASURED against PX4
# SITL with gs up before PX4 booted -- the field order, hub first -- PX4
# answered the list with a fragment and the rest took 72 s instead of 0.8 s.
PARAM_GAP_READS = 200            # gap reads per quiet sweep on a fat pipe
PARAM_BATCH_MS = 50              # PARAM_VALUEs are coalesced into one `params` message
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
PARAM_PACED_BELOW_BPS = 20_000   # a narrower link gets paced reads, not the list flood
# How long a client that is NOT the commander must wait between full parameter
# walks. A walk costs ~10 s of 30% of a 57600 link, which is fine occasionally
# and is a standing tax if anyone may re-trigger it on completion. The commander
# is exempt: after a vehicle reboot every parameter is stale and re-reading at
# once is the right thing to do.
PARAM_REFRESH_COOLDOWN_MS = 60_000   # between a non-commander's parameter walks
# The same tax, on the mission/fence/rally planes. All three share gs's single
# `_mission` slot, and a pull holds it for up to MISSION_OP_TIMEOUT_MS *
# MISSION_MAX_TRIES (~4.5 s) against a vehicle that does not answer -- so a
# client looping pulls holds it permanently and the operator's geofence upload
# is refused "busy" for as long as that lasts. Pulls were open to any client
# with no commander gate and no cooldown, which is the same hole the parameter
# walk above was given a cooldown for. The commander is exempt for the same
# reason: re-reading the plan it just changed is the correct response.
PLAN_PULL_COOLDOWN_MS = 10_000       # ...and plan reads
# A console whose unsent backlog passes this is closed. See _drop_slow_clients:
# `websockets.broadcast` has no backpressure, so the backlog is the daemon's
# own memory. Well past the ~10 s of 25 Hz telemetry the 5 s ping cycle already
# allows, because dropping a console costs the operator command authority.
CLIENT_BACKLOG_MAX_BYTES = 512 * 1024    # a console this far behind is closed
STATUSTEXT_CHUNK = 50
STATUSTEXT_RUN_TIMEOUT_MS = 2_000    # a chunked run this quiet is flushed as it stands
STATUSTEXT_MAX_CHUNKS = 20
STREAM_REQ_MIN_MS = 1_000        # re-asking for a stream backs off from this...
STREAM_REQ_MAX_MS = 60_000       # ...to this
PREFLIGHT_MS = 500                  # how often the preflight list is worked out (sent only when it changed)
PREFLIGHT_FAILING_MS = 60_000       # what PX4 listed failing this recently is shown under its own check
STREAM_STALE_MS = 5_000          # a requested stream this old is asked for again
PARAM_TYPES_MAX = 4_000
PARAM_LINK_SHARE = 0.30          # of the link a paced refresh may use
PARAM_READ_BURST = 8
PARAM_READ_RETRY_MS = 3000
PARAM_PACED_STALL_MS = 15000

DEFAULT_SERIAL_BAUD = 57600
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
GCS_HEARTBEAT_MS = 1000          # PX4 believes in a ground station only while it hears one
# --- Link budget (H2) -------------------------------------------------------
# On top of PX4's own GCS stream, gs asks for three messages PX4 does not send
# by default. The rate used to be a hardcoded 25 Hz, which is free on localhost
# UDP and ruinous on a radio: MEASURED, those three requests alone come to
# 6675 B/s, i.e. 133 % of a 57600 SiK link's usable goodput, before PX4's own
# ~1.2 kB/s stream. The link saturates and the radio drops frames -- and what
# gets dropped is COMMAND_LONG and STATUSTEXT, the two things a GCS exists for.
# So the rate is derived from what the transport can actually carry.
SERIAL_GOODPUT_FRACTION = 0.6    # of baud/10: a SiK radio's share after framing/ECC/duty
NET_BUDGET_BPS = 1_000_000.0     # UDP/TCP/USB: effectively free
EXTRA_STREAM_SHARE = 0.25        # of the link gs may spend on the streams it asks for
MAVLINK2_OVERHEAD = 12
REQUEST_HZ_MAX = 25.0
REQUEST_HZ_MIN = 1.0

_NAN = float("nan")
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
# The pilot's sticks and switches (RC_CHANNELS) as the console draws them: PX4 sends a GCS 5 Hz at most by
# default; 10 Hz matches the console's HUD rate (aircraft.store HUD_INTERVAL_MS), more is never drawn.
MSG_RC_CHANNELS = M.MAVLINK_MSG_ID_RC_CHANNELS
RC_HZ = 10.0
LOAD_FACTOR_ALPHA = 0.3          # smoothing per sample: ~0.3 s
_IMU_ZACC = 1 << 2               # HIGHRES_IMU.fields_updated
# Streams PX4 sends a GCS that gs never reads: asked to stop, on this channel only.
# LOCAL_POSITION_NED is deliberately not here (the note above).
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
# LOCAL_POSITION_NED is NOT here, though gs reads it no more than the
# others. This airframe's own px4-rc.mavlink carries a deliberate
#   mavlink stream -r 50 -s LOCAL_POSITION_NED -u $udp_gcs_port_local
# and nobody now remembers what consumes it. SET_MESSAGE_INTERVAL is scoped
# to the CHANNEL, not to the client that asked, so switching it off would
# switch it off for every other tool on that link as well -- silently, and
# from inside a ground station that has no business deciding what else on
# the network needs. The CPU this costs is a known quantity; what the trim
# would break is not, and that asymmetry decides it.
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
    (MSG_RC_CHANNELS, "rc", RC_HZ),
)
_REQUESTED_IDS = {
    "HIGHRES_IMU": MSG_HIGHRES_IMU, "ACTUATOR_OUTPUT_STATUS": MSG_ACTUATOR_OUTPUT_STATUS,
    "POSITION_TARGET_GLOBAL_INT": MSG_POSITION_TARGET_GLOBAL_INT, "WIND_COV": MSG_WIND_COV,
    "RC_CHANNELS": MSG_RC_CHANNELS,
}


# Commands PX4 relays to a device on the CAN bus (a pack, an MPPT): sent once (a resend only meets PX4 still busy
# with the first), one in flight per relay (an ack names the command, not the device), each with its own wait
# and its own words for the answer.
# Each relay's module (packs.py, mppt.py) owns its ACK_WAIT_MS and its no_answer words; read at the time of use.
_RELAYS = {P.MAV_CMD_PACK: (_bms, "pack"), P.MAV_CMD_MPPT: (_mppt, "MPPT")}


def build_command(name: str, args: dict[str, Any]) -> tuple[int, list[float]]:
    """Map a WS command (docs/ws-contract.md) to (MAV_CMD, 7 params). gs refuses
    what it can prove wrong rather than forwarding it for PX4 to interpret."""
    mode_flag = float(M.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED)
    if name in ("arm", "disarm"):
        force = float(P.FORCE_ARM_MAGIC) if bool(args.get("force", False)) else 0.0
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
        # "Fly to here" with no here. An omitted or non-finite coordinate used to
        # go out as a NaN position: a fly-to command with no destination, sent to
        # an aircraft, for PX4 to interpret however it does. A missing altitude
        # is fine and means "keep the current one"; a missing POSITION is not.
        if not (math.isfinite(lat) and math.isfinite(lon)):
            raise ValueError("reposition needs a finite lat and lon")
        if not -90.0 <= lat <= 90.0 or not -180.0 <= lon <= 180.0:
            raise ValueError(f"reposition lat/lon out of range: {lat}, {lon}")
        return M.MAV_CMD_DO_REPOSITION, [-1, 1, 0, _NAN, lat, lon, alt]
    if name == "set_message_interval":   # the console speaks Hz; PX4 a period in us, -1 = stop
        # Stream control. The console speaks Hz, because that is the number an
        # operator picks; PX4 wants a period in microseconds, and -1 is how
        # "stop sending this" is spelled -- which is what a rate of 0 means.
        #
        # This is a COMMAND, not a display preference, and that is the whole
        # point of it living here: routed through the normal command path it
        # gets retries, COMMAND_ACK matching and a timeout, so a rate PX4
        # refuses or does not support says so instead of vanishing.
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
    if name == "mppt":           # one MPPT setting, through PX4's relay
        return _mppt.command(args)
    if name == "calibrate":      # PX4's own calibration; its progress arrives as "[cal] ..." STATUSTEXT
        what = args.get("what")
        if what not in P.CALIBRATIONS:
            raise ValueError(f"calibrate what? one of {', '.join(P.CALIBRATIONS)}, got {what!r}")
        return M.MAV_CMD_PREFLIGHT_CALIBRATION, [float(v) for v in P.CALIBRATIONS[what]]
    if name == "calibrate_cancel":
        return M.MAV_CMD_PREFLIGHT_CALIBRATION, [0.0] * 7
    if name == "actuator_test":  # one output, held at a value for a few seconds, then let go
        kind, n, value = args.get("kind"), args.get("n"), args.get("value")
        seconds = args.get("seconds", P.ACTUATOR_TEST_MAX_S)
        if kind not in ("motor", "servo"):
            raise ValueError(f"actuator_test kind must be motor or servo, got {kind!r}")
        if isinstance(n, bool) or not isinstance(n, int) or not 1 <= n <= P.ACTUATOR_TEST_SLOTS:
            raise ValueError(f"actuator_test needs {kind} 1..{P.ACTUATOR_TEST_SLOTS}, got {n!r}")
        lo = 0.0 if kind == "motor" else -1.0
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not lo <= value <= 1.0:
            raise ValueError(f"actuator_test {kind} value must be {lo:g}..1, got {value!r}")
        if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or not 0 < seconds <= P.ACTUATOR_TEST_MAX_S:
            raise ValueError(f"actuator_test seconds must be above 0 and at most {P.ACTUATOR_TEST_MAX_S:g}")
        if kind == "motor" and args.get("confirm") != P.MOTOR_TEST_CONFIRM:
            raise ValueError(f"a motor test spins the propeller: it needs confirm {P.MOTOR_TEST_CONFIRM!r} "
                             "(the propeller is off)")
        func = (P.ACTUATOR_FUNC_MOTOR1 if kind == "motor" else P.ACTUATOR_FUNC_SERVO1) + n - 1
        return M.MAV_CMD_ACTUATOR_TEST, [float(value), float(seconds), 0, 0, float(func), 0, 0]
    raise ValueError(f"unknown command '{name}'")


def armed_refusal(name: str, args: dict[str, Any], armed: bool | None) -> str | None:
    """Why gs will not send this command now that the vehicle is armed (or might be), or None: the one statement
    of what waits for the ground. A calibration or an actuator test moves or disturbs what flies the aircraft; a
    pack switched off takes its energy off the bus; an MPPT change that can cut or cap the charge (mppt.cuts_power)
    takes the array's. Not known to be disarmed counts as armed."""
    if armed is False:
        return None
    state = "armed" if armed else "not known to be disarmed"
    if name in P.DISARMED_ONLY:
        return f"refused: the vehicle is {state}; {name.replace('_', ' ')} only while disarmed"
    if name == "pack" and args.get("action") == "off":
        return f"refused: the vehicle is {state}; a pack goes off only while disarmed"
    if name == "mppt" and _mppt.cuts_power(args):
        return (f"refused: the vehicle is {state}; an MPPT change that can cut its charge (anything but switching "
                "it on) only while disarmed")
    return None


_DISARMED_PARAMS = re.compile(P.DISARMED_PARAMS_PATTERN)


def param_armed_refusal(name: Any, armed: Any) -> str | None:
    """Why gs will not write this param now, or None. A calibration, radio, flight-mode or output param
    (P.DISARMED_PARAMS_PATTERN) changes what flies the aircraft from under the pilot: only while known disarmed,
    whichever page or command line sent it."""
    if armed is False or not isinstance(name, str) or not _DISARMED_PARAMS.match(name):
        return None
    state = "armed" if armed is True else "not known to be disarmed"
    return f"refused: the vehicle is {state}; {name} is written only while disarmed"


_RESULT_TEXT = {0: "accepted", 1: "temporarily rejected", 2: "denied", 3: "unsupported",
                4: "failed", 5: "in progress", 6: "cancelled"}


def result_text(result: int) -> str:
    return _RESULT_TEXT.get(result, f"result {result}")


# gs reads the vehicle's mission itself (on arm, when MISSION_CURRENT says it
# changed, after another station's upload) and waits out any transfer it hears
# that is not its own: PX4 serves one at a time.
# --- The vehicle's plan, read without anyone asking ---------------------------
# gs reads the mission when the vehicle arms, when PX4 says the mission changed
# (MISSION_CURRENT's mission_id / total) and when another station finishes an
# upload on a shared link, and hands it to every console as `vehicle_mission`.
#
# PX4 serves ONE mission transfer at a time, and on a shared link (HITL: the
# AircraftSim host uploads its plan and reads it back at start) gs sees PX4's
# half of the other station's transfer. gs waits for that traffic to go quiet
# before asking, so it never interleaves with a transfer that is not its own.
PLAN_AUTO_QUIET_MS = 3_000
PLAN_AUTO_RETRY_MS = 5_000
PLAN_AUTO_TRIES = 3
# The transfer itself (mission.py has the plans it carries).
MISSION_OP_TIMEOUT_MS = 1500     # no handshake progress: retry
MISSION_MAX_TRIES = 3


# --- PX4 flight modes (custom_mode main/sub) ------------------------------------
def decode_mode(custom_mode: int) -> str:
    return P.mode_name((custom_mode >> 16) & 0xFF, (custom_mode >> 24) & 0xFF)


def pwm_pct(us: float) -> float:
    """Servo pulse width (us) -> deflection percent about 1500, +/-500 full scale, clamped."""
    return max(-100.0, min(100.0, ((us - 1500.0) / 500.0) * 100.0))


# The vehicle's own output map, read from its params rather than assumed: which
# channel carries which servo (function 201 + k), and which surface each servo
# is (CA_SV_CS<k>_TYPE). HIL_ACT_* is HITL's simulated bank, PWM_MAIN_* the real one.
# The vehicle's own output map, read from its params rather than assumed: which
# output channel carries which servo function (201 + k = Servo k+1), and which
# surface each servo is (PX4 control_allocator CA_SV_CS<k>_TYPE). Fixed channel
# positions read one airframe's wiring on every aircraft; on a HITL board they
# decoded unmapped outputs (aileron pinned near -50 %). HIL_ACT_* is HITL's
# simulated bank, PWM_MAIN_* the bank ACTUATOR_OUTPUT_STATUS reports otherwise.
OUTPUT_MAP_CHANNELS = 16
OUTPUT_MAP_SERVOS = 8
SERVO_FUNC_FIRST = 201
SURFACE_TYPES = P.SURFACE_TYPES
HITL_PARAM = "SYS_HITL"          # PX4's own statement of which bank flies the aircraft
OUTPUT_MAP_PARAMS = tuple(
    [f"{bank}{n}" for bank in ("HIL_ACT_FUNC", "PWM_MAIN_FUNC") for n in range(1, OUTPUT_MAP_CHANNELS + 1)]
    + [f"CA_SV_CS{k}_TYPE" for k in range(OUTPUT_MAP_SERVOS)] + [HITL_PARAM])
OUTPUT_MAP_RETRY_MS = 2000
OUTPUT_MAP_TRIES = 10            # per vehicle boot: a param the vehicle lacks never answers

from .mppt import (  # noqa: E402,F401  (the MPPTs' status and commands: mppt.py)
    DRONECAN_NODE_MAX, MPPT_ARRAY_NAME, MPPT_FIELDS, MPPT_KEYS, MPPT_LAYOUT_VERSION, MPPT_SLOTS, mppt_frame,
    parse_mppts,
)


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
# ONE OWNER PER FRAME KEY. A value an operator reads comes from one declared
# source, always: either the vehicle's MAVLink, or the simulator's flightlink
# JSON feed. This set is the whole table: the keys below are the feed's, and
# every other key in the frame is MAVLink's (docs/ws-contract.md, "One owner per
# key"). Nothing is arbitrated at run time. gs used to hand the battery and the
# target from one source to the other on freshness timers, and all of flight
# state to the feed until a vehicle was seen, so a number changed source with
# nothing on screen saying so.
#
# The feed owns exactly what MAVLink has no carrier for (the table is protocol.py's,
# so the console reads the same one). Of those, it sends only what its run
# produces, and says which slot and variant makes each in its manifest
# (P.FEED_MANIFEST_TYPE): a value is believed only while the manifest gs holds
# names it, and all of it is forgotten when the feed goes quiet (P.FEED_QUIET_MS).
# A run without solar sends no solar field, and the console shows no solar item.
#
# windN/E/D are the sim's MODELLED wind (NED m/s, direction the air moves toward).
# DO NOT DISPLAY THIS AS THE WIND. It is the environment model's intent, not
# what the airframe experienced. MEASURED on a live flight: this feed said
# 6.21 m/s while PX4's EKF2, which only knows what the airframe actually
# flew in, said 0.14 m/s. The wind the operator is shown comes from WIND_COV
# and nowhere else; these are kept so the two can be COMPARED.
FEED_KEYS = P.FEED_KEYS
# Who the vehicle is, is declared (--vehicle): with `feed` there is no autopilot
# and the flight state and battery are the feed's too. The target is MAVLink's in both.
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
FEED_VEHICLE_KEYS = P.FEED_VEHICLE_KEYS
# Keys a feed may send that are not its own: ignored, and said once per key.
FEED_REFUSED_KEYS = FEED_VEHICLE_KEYS | {"targetLat", "targetLon", "targetAlt"}
# The MAVLink keys two messages could carry, and the ONE that does.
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


# BATTERY_STATUS.id 255 is PX4's battery instance 0 (a simulator's pack or a
# power module: gs cannot tell); a real pack's id is its CAN node id - 1.
# BATTERY_STATUS.id of the battery that is not a pack on the CAN bus: PX4 sends
# its instance - 1 (uint8), so 255 is PX4's battery instance 0, whatever feeds
# it: a simulator's modelled pack, or a power module. gs cannot tell which, so
# it is named for what it is (batterySource "px4_instance0"). Real packs are
# their CAN node id - 1.
PX4_INSTANCE0_BATTERY_ID = 255
BATTERY_QUIET_MS = 5000          # unreported this long with the link up: off the bus
BATTERY_KEYS = ("voltage", "current", "batteryRemaining")   # V, A, %: _packs' order
# The JSON feed is an unauthenticated UDP socket: every value is checked before
# it is believed. Outside these bounds is a bad sender, not a reading.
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
    # An epoch in ms is ~1.8e12, past the 1e12 default bound, so the sim's sun
    # clock was refused on every frame of every HITL run on thror ("unusable
    # values for sunEpochMs ... Said once") and the console's globe fell back
    # to the hub's own clock: a run set at noon on the solstice drew whatever
    # time it was on the bench. 1970 to 2100.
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
_ADDRESSED = frozenset({"COMMAND_ACK", "FILE_TRANSFER_PROTOCOL"}) | _MISSION_PROTOCOL
EVENTS_META_FTP_PATH = "/etc/extras/all_events.json.xz"     # absolute: NuttX and SITL alike
META_RETRY_MIN_MS = 30_000
META_RETRY_MAX_MS = 600_000


def addressed_to_gs(msg: Any) -> bool:
    """Target 0 is a broadcast and stays ours."""
    return ((getattr(msg, "target_system", 0) or 0) in (0, GCS_SYSTEM)
            and (getattr(msg, "target_component", 0) or 0) in (0, GCS_COMPONENT))


# Is `v` a believable value for feed key `key`? Every value is a number
# but `armed` (a bool) and `mode` (a short string), which only a feed that is
# the vehicle sends (FEED_VEHICLE_KEYS).
#
# Deliberately strict about type: `bool` is a subclass of `int` in Python, so
# a numeric key must reject `True` explicitly or `{"alt": true}` becomes an
# altitude of 1 m.
def json_value_ok(key: str, v: Any) -> bool:
    """Is `v` a believable value for feed key `key`? A number, but for `armed`
    (a bool) and `mode` (a short string). A bool is never a number here, and a
    NaN passes: it is "no reading", which dumps() sends as null."""
    if key == "armed":
        return isinstance(v, bool)
    if key == "mode":
        return isinstance(v, str) and len(v) <= MODE_TEXT_MAX
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        # A JSON integer has no size limit and isfinite() converts to float
        # first: `{"alt": 1e400}` parses as inf, but `{"alt": 1000...0}` with
        # 400 digits parses as an int and RAISED here, out of _apply_json and
        # out of the JSON thread, which then never read another packet.
        return False
    try:
        if not math.isfinite(v):
            # A NaN is a believable TYPE carrying no reading, which is a different
            # thing from a wrong type. Let it through and let dumps() render it as
            # null, which is the contract the console already reads (see
            # test_nan_from_json_feed_does_not_poison_frames). Rejecting it here
            # would drop the key entirely and turn "no reading" into "never seen".
            return True
    except OverflowError:        # a JSON integer too big for a float
        return False
    lo, hi = _JSON_RANGES.get(key, (-1e12, 1e12))
    return lo <= float(v) <= hi


# In a drill the crew is told what it would know in the air: the sim's values no
# sensor on board measures (SIM_TRUTH_KEYS) are left out of a crew console's
# frames. What someone outside would SEE (SCENE_KEYS) goes to every console.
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
SIM_TRUTH_KEYS = frozenset({"windN", "windE", "windD", "irradiance"})
SCENE_KEYS = frozenset({"truthLat", "truthLon", "truthAlt", "sunEpochMs", "daylight", "cloudCover"})


def crew_frame(frame: dict[str, Any]) -> dict[str, Any]:
    """`frame` as a crew console in a drill gets it: no SIM_TRUTH_KEYS, and a
    feed manifest that names none of them either."""
    out = {k: v for k, v in frame.items() if k not in SIM_TRUTH_KEYS}
    feed = out.get(P.FEED_FRAME_KEY)
    if isinstance(feed, dict) and isinstance(feed.get("fields"), dict):
        out[P.FEED_FRAME_KEY] = {**feed, "fields": {k: v for k, v in feed["fields"].items()
                                                    if k not in SIM_TRUTH_KEYS}}
    return out


_MANIFEST_TEXT_MAX = 64


def feed_manifest(obj: Any, owned: frozenset[str]) -> dict[str, Any] | None:
    """The manifest in feed datagram `obj`, checked, or None if it is not a
    believable one: each field's slot a short name, its variant one of
    P.FEED_VARIANTS; run, rig and aircraft short strings or null. A field the
    feed does not own in this session (`owned`) is left out."""
    if not isinstance(obj, dict) or obj.get("type") != P.FEED_MANIFEST_TYPE:
        return None
    fields = obj.get("fields")
    if not isinstance(fields, dict):
        return None
    out: dict[str, dict[str, str]] = {}
    for key, src in fields.items():
        if not isinstance(src, dict):
            return None
        if key not in owned:
            continue        # not the feed's here: its values are refused, and said so
        slot, variant = src.get("slot"), src.get("variant")
        if not (isinstance(slot, str) and 0 < len(slot) <= _MANIFEST_TEXT_MAX
                and variant in P.FEED_VARIANTS):
            return None
        out[key] = {"slot": slot, "variant": variant}
    head = {k: obj.get(k) for k in ("run", "rig", "aircraft")}
    if not all(v is None or (isinstance(v, str) and len(v) <= _MANIFEST_TEXT_MAX)
               for v in head.values()):
        return None
    px4_battery = obj.get(P.FEED_PX4_BATTERY_KEY)
    if px4_battery is not None:
        if not (isinstance(px4_battery, dict) and isinstance(px4_battery.get("slot"), str)
                and 0 < len(px4_battery["slot"]) <= _MANIFEST_TEXT_MAX and px4_battery.get("variant") in P.FEED_VARIANTS):
            return None
        head[P.FEED_PX4_BATTERY_KEY] = {"slot": px4_battery["slot"], "variant": px4_battery["variant"]}
    return {**head, "fields": out}

_MONO_EPOCH = time.monotonic()
# _mono_ms counts from here, not 0: 0 is every watermark's "never", and it must read as long ago.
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
_MONO_ORIGIN_MS = 3_600_000


def _now_ms() -> int:
    """WALL-CLOCK ms, for timestamps a person reads. Never for a duration."""
    return int(time.time() * 1000)


# MONOTONIC ms. For every duration: link health, retries, timeouts, TTLs.
#
# The field hub is a Raspberry Pi with no RTC. It boots with a stale or zero
# clock and then steps -- by hours, or by decades -- the moment it gets NTP, a
# GPS fix, or the operator sets the date. That is not an edge case on a hub;
# it is what every cold boot without a network does.
#
# Computing a duration from the wall clock then goes wrong in both directions,
# and the backward one is unsafe. MEASURED on the pre-fix code, with a frame
# that had just arrived: a 1 h backward step produced
# `linkState="alive", dataAgeMs=-3600000` -- gs telling the console the
# aircraft is live, and continuing to say so for an hour, which is precisely
# the "stale aircraft shown as live" failure this daemon is built to prevent.
# A forward step is merely loud: the link goes `lost` and every in-flight
# command, param set and mission handshake expires in the same tick.
#
# time.monotonic() cannot step and cannot go backward, so every comparison
# below is against elapsed real time regardless of what the clock does.
#
# Measured from daemon start rather than raw, for two reasons. It makes the
# value a readable uptime (the `upMs` a client sees). And `0` is the "never
# saw any traffic" sentinel for last_mav_at / last_json_at, while a raw
# time.monotonic() is since-BOOT on Linux -- on a hub whose systemd unit
# starts gs at boot that is a single-digit number of seconds, uncomfortably
# close to the sentinel. The origin offset guarantees the two can never
# collide, and that a `0` watermark still reads as "long ago" -- see
# _MONO_ORIGIN_MS, which is a bug this function caused before it had one.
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


# Everything waiting in `q` now, without blocking.
#
# The mav loop drains four of these once per received message, and they are
# almost always empty. `get_nowait` on an empty queue takes the mutex and
# raises; peeking at the underlying deque first does neither. MEASURED on a
# recorded HITL flight (450 msg/s): 1250 -> 150 ns per empty drain, and the
# loop's own cost per message 6.1 -> 3.8 us of thread CPU. The peek is
# unlocked, which is safe here: an item put a moment later is picked up on
# the next pass, one message or at most 0.5 s away.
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


def exposure_refusal(ws_host: str, command_token: str) -> str | None:
    """Why gs will not serve its command socket like this, or None: beyond this machine, anyone who can reach the
    port could take command and arm the vehicle unless a token is required."""
    if ws_host in P.LOOPBACK_HOSTS or command_token:
        return None
    return (f"refusing to serve on {ws_host} with no command token: anyone who can reach it could arm the "
            f"vehicle. Set GS_COMMAND_TOKEN (or --command-token), or bind --ws-host 127.0.0.1.")


def origin_allowed(origin: str | None, allowed: tuple[str, ...]) -> bool:
    """May a socket opened from this page origin talk to gs? No Origin is not a browser (a browser always sends
    one), so no web page drives it; otherwise only a declared console origin."""
    return origin is None or origin.rstrip("/") in allowed


class Bridge:
    def __init__(
        self,
        mavlink_endpoint: str | None = None,
        json_port: int = 14555,
        json_host: str = "0.0.0.0",
        ws_host: str = "127.0.0.1",
        ws_port: int = P.WS_PORT,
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
        console_origins: tuple[str, ...] = P.DEFAULT_CONSOLE_ORIGINS,
        packs: tuple[int, ...] | None = None,
        aircraftsim_dir: str | None = None,
        aircraft: str | None = None,
        firmware_dir: str | None = None,
        flash_script: str | None = None,
    ) -> None:
        # What the vehicle is. The command line has no default; this one is for
        # code that builds a Bridge directly.
        if vehicle not in VEHICLE_SOURCES:
            raise ValueError(f"vehicle must be one of {', '.join(VEHICLE_SOURCES)}, not {vehicle!r}")
        self.vehicle_source = vehicle
        self.mppts = tuple(mppts)            # the declared MPPT node per slot
        # The packs' CAN node ids and the aircraft's px4.toml, as declared: what preflight.py checks against.
        self.packs_declared = tuple(packs) if packs is not None else None
        self._toml = _aircraft.AircraftParams(aircraftsim_dir, aircraft)     # AircraftSim's upload set (aircraft.py)
        self._toml_told = -1
        # Flashing from the Setup page (flash.py): the image folder and the flash script, as declared.
        self.firmware = _flash.Firmware(firmware_dir, flash_script)
        # The one link, as declared: opened and reopened as given, never
        # searched for. None serves a replay, which has no link.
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
        self.json_host = json_host           # the feed takes no token: where it listens is its only gate
        self.json_rejected = 0               # feed values that were not believable
        self._feed_refused: set[str] = set()     # FEED_REFUSED_KEYS seen, each said once
        self._feed_owned = FEED_KEYS | FEED_VEHICLE_KEYS if vehicle == "feed" else FEED_KEYS
        self._feed_refusable = FEED_REFUSED_KEYS - self._feed_owned
        # The feed's manifest (feed_manifest), None until one arrives and again
        # once the feed is quiet for P.FEED_QUIET_MS. Under self._lock.
        self._feed_manifest: dict[str, Any] | None = None
        self._manifest_at = 0       # when it last came (not link evidence: no values in it)
        why = exposure_refusal(ws_host, command_token)
        if why:
            raise ValueError(why)
        self.ws_host = ws_host
        self.ws_port = ws_port
        self.baud = baud
        self.command_token = command_token   # empty: allowed only on loopback (exposure_refusal)
        self.console_origins = tuple(o.rstrip("/") for o in console_origins)
        self.origin_refused = 0
        self.trim_streams = trim_streams
        # PX4's events, decoded against the firmware's own metadata. Only an
        # operator's explicit file outranks the vehicle's own copy; one found
        # in a checkout is a guess, replaced once the vehicle's is read.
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
        self.replaying = False               # on every frame: a replay must never read as live
        self.flight_log = (FlightLog(log_dir, max_total_bytes=log_max_bytes,
                                     rate_caps_hz={} if log_full_rate else None)
                           if log_dir else None)
        self.relay = relay                   # outbound-only uplink (relay.py); it cannot block gs

        self._lock = threading.Lock()        # guards `latest`, `_src_at`, `_vehicle`; never held across a send
        self.latest: dict[str, Any] = {"t": 0, "connected": False}
        # Link health is per source: only MAVLink says the vehicle is alive.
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
        self._presence = Presence()          # asyncio only: who is connected, who holds command (presence.py)
        # The board's calibration, kept per board uid (calstore.py): read from AUTOPILOT_VERSION, compared by
        # the console, written back only on the operator's click.
        self._cal_store = CalStore(os.path.join(log_dir, "calibration")) if log_dir else None
        self._board_uid: str | None = None
        self._uid_asked_at = -UID_ASK_MS
        self._uid_tries = 0
        self._cal_values: dict[str, float] = {}     # the board's CALIBRATION_SET values, as last read
        self._cal_saved: dict[str, Any] | None = None
        self._cal_snapshot_due = False
        # The checks PX4 last reported failing (explain.py): the reasons behind its next health refusal.
        self._failing = FailingChecks()
        # How loud each status text is (loudness.py): repeats counted, and what the situation needs to know.
        self._repeats = _loud.Repeats()
        self._arm_asked_at: int | None = None       # mono ms an operator's ARM last went through gs
        self._reboot_told_at: int | None = None     # mono ms gs last saw the vehicle told to reboot, or restart
        # The board's params as last read (PARAM_VALUE): what the explanations and the preflight checks compare.
        self._board: dict[str, float] = {}
        self._board_commit: str | None = None       # AUTOPILOT_VERSION's firmware commit, asked after each boot
        # Preflight (preflight.py): what each console was last sent, and when the list was last worked out.
        self._preflight_sent: dict[Any, str] = {}
        self._preflight_at = 0
        self._fence_want = True                     # gs reads the vehicle's fence itself, once per run
        self._fence_at = 0
        self._fence_tries = 0
        self.ws_ping_s = WS_PING_S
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
        # --- command path --------------------------------------------------
        # All pymavlink I/O happens on the mav thread. The WS (asyncio) thread
        # hands commands off through this thread-safe queue; the mav thread owns
        # `_pending` (the in-flight COMMAND_ACK registry) exclusively.
        self._cmd_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        # --- param path (Phase 2) ------------------------------------------
        # Param requests (refresh/set) and fire-and-forget misc sends (stream
        # control) flow WS-thread -> mav-thread through these queues; all param
        # state below is mav-thread-owned.
        self._param_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._misc_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._mission_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self._pending: dict[str, dict[str, Any]] = {}      # commands awaiting COMMAND_ACK
        self._pending_clients: dict[str, Any] = {}         # asyncio only: id -> the ws to answer
        # asyncio only: the pack command awaiting its ack, and when to stop
        # believing it is. PX4 relays one at a time, and acks carry no node.
        # Per relay (_RELAYS): the command in flight and until when the next one is held; and the one whose
        # ack never came (its late ack may still arrive, and would be taken for the next one's).
        self._relay_cmd: dict[int, tuple[str, int]] = {}
        self._relay_timed_out: dict[int, str] = {}
        # PX4's last word about an MPPT (a DENIED reason), and when: put beside the command's answer.
        self._mppt_said: tuple[str, int] | None = None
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
        # gs's own COMMAND_LONGs (stream rates, AUTOPILOT_VERSION), by command: when each went out. Their acks are
        # gs's, and must not answer an operator's command of the same number sent after them.
        self._internal_sent: dict[int, deque[int]] = {}
        # PX4 is running a calibration ("[cal] calibration started" until done, failed or cancelled).
        self._cal_running = False
        # cid -> {"expect": mode, "until": mono ms, "reason": str | None}
        self._mode_verify: dict[str, dict[str, Any]] = {}
        self._text_runs: dict[int, dict[str, Any]] = {}    # chunked STATUSTEXTs, by id
        self._boot_suspect: int | None = None    # a backward uptime jump held for one frame
        # Where position frames arrive FROM, counted per peer. On a UDP or TCP
        # link pymavlink exposes the sender's address, and when two sources
        # share a sysid that address is the only thing that tells them apart --
        # so the storm report names them instead of asking the operator to go
        # looking. Bounded: a handful of peers on any real link, and a flood of
        # spoofed sources would be the finding, not a leak.
        self._pos_peers: dict[str, int] = {}     # where position frames come from, for the storm report
        # The peer the frame being folded arrived from, or None on a link that
        # has no such notion (serial). Set by the receive loop, read under the
        # lock by the folder; a plain attribute is enough since only the one
        # loop writes it and it is only ever a diagnostic.
        self._mav_peer: str | None = None
        self._reboot_times: list[int] = []
        self._storm_reported = False
        self._src_at: dict[str, int] = {}        # per-message-group freshness (_AGE_GROUPS)
        self._tasks: set[asyncio.Task[Any]] = set()
        self.link_reopens = 0
        self._hb_at = 0
        # A pin is the operator saying what is really downstream of a UDP
        # socket (a router in front of a radio); it survives a reopen.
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
    # Reset the per-link state a reopen invalidates (H5).
    #
    # `_vehicle` locks onto the first autopilot heartbeat and is never
    # released on a live link -- that is what keeps a companion computer from
    # overwriting vehicle state. Across a reopen it is a trap: unplug the USB
    # autopilot, attach the radio to an aircraft with a different MAV_SYS_ID,
    # and the `src != self._vehicle` guard silently drops every message from
    # it. The console shows `connecting` forever with a perfectly healthy
    # radio, and commands keep going to a sysid that is not there. A reopened
    # link is a new link, so it starts with nothing locked.
    #
    # `_last_pos_boot_ms` goes with it: the new vehicle's uptime clock is
    # unrelated to the old one's, and a lower value would be rejected as a
    # reordered frame.
    def _on_reopen(self) -> None:
        """A reopened link is a new link: nothing stays locked, in flight or
        queued to be written, and what described the old vehicle is forgotten."""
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
        for table in (self._last_req_at, self._req_tries, self._param_types, self._trim_at, self._trim_tries):
            table.clear()
        self._forget_output_map()
        # A reopened link may be another board: its uid, and the copy compared with it, are asked again.
        self._forget_board()
        with self._lock:
            self._vehicle = None
            # The packs and their ages are kept: a reopen is usually the same
            # aircraft back. They go only when a different sysid locks.
            # The packs are NOT forgotten here. A reopen is usually the same
            # aircraft back after a radio drop, and forgetting them re-announced
            # every pack as "heard for the first time" and lost a pack that had
            # gone silent or locked out during the outage. They go only when a
            # DIFFERENT sysid locks (_forget_packs, from _on_mav). Their ages
            # are kept with them: a pack's silence clock runs on link time.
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

    def _forget_board(self) -> None:
        """The board's params and what it last said was failing belong to the instance that is gone: a reboot
        reverts what was not saved (or was a flash: the commit is asked again), and a reopened link may be another
        board."""
        self._board.clear()
        self._failing.clear()
        self._cal_running = False
        self._board_commit = None
        self._uid_tries = 0
        self._uid_asked_at = -UID_ASK_MS
        # Which board this is, and the calibration copy compared with it, are confirmed again from the board's
        # own AUTOPILOT_VERSION after every reboot and reopen: a board swapped behind a router keeps the link and
        # the sysid, and a copy kept across the swap was written onto (or saved as) the wrong board.
        self._cal_values.clear()
        self._cal_snapshot_due = False
        if self._board_uid is not None or self._cal_saved is not None:
            self._board_uid, self._cal_saved = None, None
            self._broadcast(self._calibration_message())
        self._fence_want, self._fence_at, self._fence_tries = True, 0, 0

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

    # Open the DECLARED endpoint, retrying with backoff: the same one every
    # time, first open and reopen alike. A serial device that is not plugged
    # in yet, or a TCP peer that is not up, must not kill the daemon; a
    # serial port another process holds is not opened at all (endpoint.py),
    # and consoles are told why the link is down.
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

    # Log what gs transmits, and count the writes that failed, by wrapping
    # the one place it leaves. pymavlink's serial write returns -1 rather
    # than raising (see SERIAL_WRITE_TIMEOUT_S); the mav loop reads the count.
    #
    # Every send helper in pymavlink -- command_long_send, param_set_send,
    # mission_item_int_send -- ends at `conn.write`, so wrapping that covers
    # all of them and cannot be forgotten when a new one is added. Wrapping
    # each call site instead would have been a list to keep in step with the
    # code, and that list is wrong the first time somebody adds a message.
    #
    # Commands are the half of a debrief that says what the OPERATOR did; a
    # log of only what arrived answers "what did the aircraft do" and leaves
    # "what were we asking it to do" to memory.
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
                    # The raw frame, not a re-encode: a log is evidence, and a
                    # re-encode records what gs believes rather than what the
                    # aircraft said. The two differing is the kind of thing a
                    # log exists to settle.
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

    def _send_internal(self, conn: Any, tsys: int, tcomp: int, mav_cmd: int, params: list[float]) -> None:
        """A COMMAND_LONG gs sends for itself, nobody waiting on it: noted, so its ack is not taken as the answer
        to an operator's command of the same number (_internal_ack)."""
        conn.mav.command_long_send(tsys, tcomp, mav_cmd, 0, *params)
        self._internal_sent.setdefault(mav_cmd, deque(maxlen=INTERNAL_SENT_MAX)).append(_mono_ms())

    def _internal_ack(self, mav_cmd: int, now: int) -> bool:
        """Is this ack the answer to one of gs's own sends? The oldest of them, if it went out before every
        operator command of this number now pending: acks come back in order. Lost ones age out."""
        sent = self._internal_sent.get(mav_cmd)
        while sent and now - sent[0] > CMD_RETRY_MS * CMD_MAX_TRIES:
            sent.popleft()
        if not sent:
            return False
        firsts = [e.get("first_sent_ms") for e in self._pending.values() if e["mav_cmd"] == mav_cmd]
        if any(f is not None and f < sent[0] for f in firsts):
            return False
        sent.popleft()
        return True

    # Mav-thread: announce ourselves to PX4 as a ground station, 1 Hz.
    #
    # This is not cosmetic. Without it PX4's commander never sees a data link
    # at all (see GCS_HEARTBEAT_MS) and will run the datalink-loss failsafe
    # mid-flight with a perfectly healthy radio. We declare MAV_TYPE_GCS with
    # MAV_AUTOPILOT_INVALID -- the same identity QGC uses, and the identity
    # our own _on_mav ignores, so a second gs on the link can never be
    # mistaken for the vehicle.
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
            params = item.get("params") or [0.0]
            if item["mav_cmd"] == M.MAV_CMD_COMPONENT_ARM_DISARM and params and params[0] == 1.0:
                self._arm_asked_at = now        # PX4's refusal in the next seconds is this arm's answer
            elif item["mav_cmd"] == M.MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN:
                self._reboot_told_at = now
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
            relay = _RELAYS.get(e["mav_cmd"])
            pack = relay is not None
            if waiting and now - waiting <= CMD_IN_PROGRESS_MS:
                continue
            if not waiting and now - e["last_send_ms"] < (relay[0].ACK_WAIT_MS if relay else CMD_RETRY_MS):
                continue
            if waiting or e["tries"] >= (1 if pack else CMD_MAX_TRIES):
                del self._pending[cid]
                if pack:
                    # It went out and was never answered: its late ack may still
                    # come, and an ack names no pack (_emit_ack holds the next).
                    self._relay_timed_out[e["mav_cmd"]] = cid
                self._report(cid, ok=False, result=-1, text="timeout (in progress)" if waiting
                             else relay[0].no_answer(e["params"]) if relay else "timeout")
                # One owed ACK, not one per send: a timeout usually means the
                # ACKs were lost, and owing them all would eat the retry's replies.
                self._ack_echoes[e["mav_cmd"]] = {"n": 1, "until": now + LATE_ACK_WINDOW_MS, "late": 1}
                continue
            params = e["params"]
            if e["mav_cmd"] == M.MAV_CMD_ACTUATOR_TEST:
                # PX4 restarts the hold on every ACTUATOR_TEST it takes: a resend asks only for what is left of
                # the one hold the operator asked for, and none once that has run out.
                if e["tries"] == 0:
                    e["hold_ends_ms"] = now + params[1] * 1000
                left = (e["hold_ends_ms"] - now) / 1000
                if left < ACTUATOR_TEST_RESEND_MIN_S:
                    del self._pending[cid]
                    self._report(cid, ok=False, result=-1, text="timeout: no answer within the one hold asked for")
                    self._ack_echoes[e["mav_cmd"]] = {"n": 1, "until": now + LATE_ACK_WINDOW_MS, "late": 1}
                    continue
                params = [params[0], left, *params[2:]]
            if e["tries"] == 0:
                e["first_sent_ms"] = now
            try:
                self._send_command_long(conn, e["mav_cmd"], params, e["tries"])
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

    def _report(self, cid: str, ok: bool, result: int, text: str, final: bool = True,
                level: str | None = None) -> None:
        """A command's result, for WS delivery. `final=False` is an interim
        notice: the client keeps waiting for the real one. `level` (loudness.py's
        words) marks a failure that is worth knowing rather than a refusal."""
        event = {"id": cid, "ok": ok, "result": result, "text": text, "final": final}
        if level is not None:
            event["level"] = level
        self._post(self._emit_ack, event)

    def _report_param_ack(self, job: dict[str, Any], ok: bool, text: str, echoed: float | None = None) -> None:
        """`value` is the board's own PARAM_VALUE echo (None when none came): what the console compares with what
        it asked for, never the value sent. `sent` is what was asked."""
        if ok and job.get("retyped"):
            text = f"{text} (sent as the vehicle's own type)"   # the client's idea of the type was wrong
        self._post(self._emit_param_ack, {"id": job["id"], "name": job["name"], "value": echoed,
                                          "sent": job["value"], "ok": ok, "text": text})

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
            if "level" not in obj:
                obj = _loud.tag(obj, self._situation(), self._repeats, _mono_ms())
            self._record("pack" if obj.get("source") == "pack" else "statustext",
                         **{k: v for k, v in obj.items() if k not in ("type", "t")})
        # The public viewer (relay) sees what a console asked and was answered,
        # never who asked or from which script, nor the operator's script list.
        payload = dumps(obj)
        relayed = (None if kind in NOT_RELAYED or (kind == "cmd_log" and obj.get("phase") == "refused")
                   else dumps({k: v for k, v in obj.items() if k not in ("by", "via")}) if kind == "cmd_log"
                   else payload)
        self._post(self._do_broadcast, payload, kind or "event", relayed)

    # Close any console whose unsent backlog is running away.
    #
    # `websockets.broadcast` is deliberately NOT flow-controlled -- from its
    # own docs, it "pushes the message synchronously to all connections even
    # if their write buffers are overflowing... messages will pile up in its
    # write buffer until the connection times out". That is the right
    # primitive here (one serialisation, no awaiting, so no console can delay
    # another or the 25 Hz tick), but it makes the backlog OUR memory, in the
    # flight-critical process, on a Pi. The relay had exactly this defect and
    # was given a guard; the hub, which matters more, had none -- three
    # broadcast sites and no write-buffer check anywhere in this file.
    #
    # The 5 s ping/5 s timeout usually reclaims a vanished console first, so
    # this is the backstop for a socket that answers pings while its data path
    # is wedged. The threshold is deliberately well past what the ping cycle
    # allows (~10 s of 25 Hz telemetry) so that a console which is merely
    # briefly behind is not disconnected -- dropping one costs the operator
    # their command authority until they reconnect, which is its own hazard.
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
                self._presence.leave(ws)
                self._presence_changed()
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

    # Cap a requested stream rate to the link's budget, visibly.
    #
    # An operator picking a rate in the UI cannot know the link's budget, so a
    # 50 Hz request off a phone would saturate a telemetry radio and drop the
    # commands it is competing with. Capping is announced on the statustext
    # channel rather than applied in silence, because a rate that was quietly
    # changed is indistinguishable from one the autopilot refused.
    #
    # Both stream paths call this -- the tracked `set_message_interval`
    # command and the legacy unacked `{type:"stream"}` message -- so the
    # budget cannot be escaped by choosing the older spelling.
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
                self._send_internal(conn, self.tsys, self.tcomp, mav_cmd, params)    # the legacy message waits for nothing
            except Exception as exc:
                print(f"[gs] stream request failed: {exc}")
        self._ask_board_uid(conn)

    def _ask_board_uid(self, conn: Any) -> None:
        """AUTOPILOT_VERSION once per vehicle: its uid names the board whose calibration gs keeps."""
        if (self._vehicle is None or (self._board_uid is not None and self._board_commit is not None)
                or self._uid_tries >= UID_ASK_MAX):
            return
        now = _mono_ms()
        if now - self._uid_asked_at < UID_ASK_MS:
            return
        self._uid_asked_at = now
        self._uid_tries += 1
        try:
            self._send_internal(conn, self.tsys, self.tcomp, M.MAV_CMD_REQUEST_MESSAGE,
                                [M.MAVLINK_MSG_ID_AUTOPILOT_VERSION, 0, 0, 0, 0, 0, 0])
        except Exception as exc:
            print(f"[gs] AUTOPILOT_VERSION request failed: {exc}")

    def _on_autopilot_version(self, conn: Any, now: int, msg: Any) -> None:
        self._board_commit = board_commit(msg) or self._board_commit
        uid = board_uid(msg)
        if uid is None or uid == self._board_uid:
            return
        self._board_uid = uid
        self._cal_saved = self._cal_store.load(uid) if self._cal_store else None
        print(f"[gs] board uid {uid}: " + (f"calibration copy from {self._cal_saved['at']}" if self._cal_saved
                                          else "no calibration copy kept yet"))
        self._broadcast(self._calibration_message())

    def _calibration_message(self) -> dict[str, Any]:
        """What the console compares the board with: the board's uid and the copy kept for it."""
        return {"type": "calibration", "uid": self._board_uid, "stored": self._cal_store is not None,
                "saved": self._cal_saved}

    def _hitl_calibration(self) -> str | None:
        """Why the board's CAL_* are not its own sensors' now, or None. Under SYS_HITL the simulator writes
        simulated slots (AircraftSim's HITL), so nothing read then is adopted, kept or restored; a board whose
        SYS_HITL has not been read is not known to be out of HITL."""
        hitl = self._board.get(HITL_PARAM)
        if hitl is None:
            return f"the board's {HITL_PARAM} has not been read"
        if hitl != 0:
            return f"the board is in HITL ({HITL_PARAM}={hitl:g}): its calibration slots are the simulator's"
        return None

    def _restore_refusal(self, uid: Any, name: Any) -> str | None:
        """Why a calibration restore (a param_set carrying the copy's board uid) may not be written, or None.
        The copy goes back only onto the board it was kept for, as confirmed since the board's latest reboot."""
        if not isinstance(name, str) or not CAL_SET.match(name):
            return f"refused: {name!r} is not part of a calibration"
        if self._board_uid is None:
            return "refused: the board has not said which board it is since it last started"
        if uid != self._board_uid:
            return f"refused: the saved calibration is board {uid}'s, and this is board {self._board_uid}"
        return self._hitl_calibration() and f"refused: {self._hitl_calibration()}"

    def _keep_calibration(self, how: str) -> bool:
        """Keep the board's calibration as last read. False when there is nowhere or nothing to keep."""
        if (self._cal_store is None or self._board_uid is None or not calibrated_any(self._cal_values)
                or self._hitl_calibration() is not None):
            return False
        try:
            self._cal_saved = self._cal_store.save(self._board_uid, dict(self._cal_values), _now_ms(), how)
        except OSError as exc:
            self._say(4, f"the board's calibration could not be kept ({exc})")
            return False
        self._record("calibration", text=f"calibration kept for board {self._board_uid} ({how})",
                     uid=self._board_uid, how=how, count=len(self._cal_saved["params"]))
        return True

    def _after_param_table(self) -> None:
        """A full table has been read: keep the calibration a calibration just made, or adopt the one a board
        arrived with when none is kept for it. A differing table is never kept by itself: the console asks."""
        if self._board_uid is None:
            return
        kept = False
        if self._cal_snapshot_due:
            self._cal_snapshot_due = False
            kept = self._keep_calibration("calibrated")
        elif self._cal_saved is None:
            kept = self._keep_calibration("adopted")
        if kept:
            self._broadcast(self._calibration_message())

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
        if error is None:
            self._after_param_table()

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
                # Two tabs clicking Refresh must not double the radio load.
                # Say so rather than dropping it in silence: a client that
                # hears nothing cannot tell its request from a lost one,
                # and the console used to clear its table on the strength
                # of a request that was never going to be acted on.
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
                    # Most of the table is missing: the list was cut short (PX4
                    # still booting). One whole list is cheaper than hundreds of
                    # single reads; once only, so a vehicle that keeps cutting
                    # it short falls through to the reads below.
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

    # Fail every in-flight handshake with `reason`, and say what was lost.
    #
    # Shared by the two events that invalidate everything addressed to the
    # thing on the other end: a vehicle reboot, and a link reopen. It was
    # written for the reboot path only, and `_on_reopen` -- which can be
    # handing the link to a DIFFERENT airframe -- did not call it, so an arm
    # pressed just before a radio drop was retransmitted on the new link to
    # whatever answered there. See _on_reopen.
    #
    # Must not be called with `self._lock` held: reporting transmits.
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

    # Answer every WRITE still waiting in a queue with `reason`, unsent.
    #
    # The queues are drained only while a link is open: with the radio
    # unplugged the mav thread sits in _open_with_retry, and what a console
    # sent meanwhile waited here for as long as the outage lasted and went
    # out the moment a link came up -- an arm pressed at a dead link, carried
    # out minutes later, on whichever aircraft answered. _abandon_in_flight
    # covers what had been admitted; this is the same rule for what had not.
    #
    # Reads (a param refresh, a plan pull) stay queued: late, they are
    # harmless, and a console asks for both as it connects.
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

    # The vehicle restarted. Abandon everything addressed to the instance
    # that is gone, and say so.
    #
    # Every in-flight handshake was a conversation with a process that no
    # longer exists: the autopilot will not answer a PARAM_SET it never
    # received, or ask for the next item of an upload it has forgotten. Left
    # alone they each sit until their own timeout and then report `timeout`,
    # which tells the operator the link is bad when the truth is that the
    # vehicle rebooted -- a much more useful thing to know, and a different
    # action.
    #
    # Clients also hold state a reboot invalidates. Params are the dangerous
    # one: PX4 reverts anything that was not saved, so a console that keeps
    # showing the pre-reboot values will show an edit as applied when the
    # vehicle has dropped it. gs holds no param cache of its own, so this is
    # broadcast rather than handled here.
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
        self._reboot_told_at = now_mono      # its packs may restart with it (loudness.py)
        self._forget_run()
        self._forget_board()
        aborted = self._abandon_in_flight("vehicle rebooted")
        # The new instance never saw our stream requests: ask again, promptly.
        # The extra streams have to be re-requested: the new instance is back on
        # PX4's defaults and never saw our SET_MESSAGE_INTERVALs. The backoff
        # resets too, or a reboot after a long quiet spell would wait a minute
        # before asking -- see _request_message.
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

    # Walk the param indices at a rate the link can spare.
    #
    # The alternative, PARAM_REQUEST_LIST, hands the pacing to the autopilot,
    # which sends as fast as the link allows and starves everything else --
    # including the COMMAND_ACK for an arm the operator just pressed. Here gs
    # issues the reads, so the rate is ours to choose.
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
        # How many reads this tick is allowed, from the elapsed time and the rate.
        # The first tick after the count arrives gets a full burst: the budget
        # has been idle through the bootstrap, and making this tick wait out one
        # interval meant the walk did not start at all until the next one.
        interval_ms = 1000.0 / param_read_hz(self.link_budget_bps)
        allowed = (PARAM_READ_BURST if self._param_paced_at == 0
                   else int((now - self._param_paced_at) / interval_ms))
        if allowed <= 0:
            return
        # Resume where the walk left off: a scan from 0 per message was tens of
        # thousands of index checks a second to issue at most 8 reads.
        # Resume the walk where it left off rather than rescanning from zero.
        # This runs once per mav-loop iteration, i.e. once per received message,
        # so a scan from 0 over ~1000 params came to tens of thousands of index
        # checks per second -- on a Raspberry Pi, to issue at most 8 reads. The
        # cursor wraps once per pass, which also interleaves retries of indices
        # that never answered with new ones instead of letting the early ones
        # consume every burst.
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
        # The fence, once per run, after the mission: Preflight needs to know it is on the vehicle.
        elif (self._fence_want and self._mission is None and self._vehicle is not None and want is None
                and now >= self._fence_at and now - self._foreign_mission_at >= PLAN_AUTO_QUIET_MS):
            self._fence_want = False
            self._start_mission_download(conn, {
                "mtype": MAV_MISSION_TYPE_FENCE, "rtype": "fence", "ack_type": "fence_ack", "own": True})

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
              "auto": bool(job.get("auto")), "verify": job.get("verify"), "own": bool(job.get("own"))}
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
        if op.get("own"):       # gs's own read of the fence: quiet, retried a few times
            self._fence_tries += 1
            if retry and self._fence_tries < PLAN_AUTO_TRIES:
                self._fence_want, self._fence_at = True, _mono_ms() + PLAN_AUTO_RETRY_MS
            return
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
        if op.get("own"):
            # gs's own read of the fence, for Preflight: kept, not broadcast, since a console takes a `fence`
            # as its draft and the operator may be editing one.
            self._last_fence = asked
            return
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

    # Ask the vehicle to stream a message, with a backoff that matters.
    #
    # The caller re-asks on every heartbeat for anything it has not seen, and
    # this was throttled to once a second per message with no backoff and no
    # end. That is fine when the stream eventually arrives, which is what the
    # stand-in autopilot always did. Real PX4 ACCEPTS the request and then
    # sends nothing, forever, whenever the vehicle has no such data -- no
    # airspeed sensor means no WIND_COV, no configured actuators means no
    # ACTUATOR_OUTPUT_STATUS, no active setpoint means no POSITION_TARGET.
    # MEASURED against real PX4: 66 COMMAND_ACKs in 25 s, all ACCEPTED, for
    # three streams that never came.
    #
    # On a 57600 radio that standing conversation costs 135 B/s up and 66 B/s
    # down -- 5.8% of a half-duplex link's air time, permanently, to re-ask a
    # question that was answered the first time. Backing off to a minute
    # makes it 1/60th of that while still recovering from a genuinely lost
    # request. The watermarks reset on a link reopen and on a vehicle lock,
    # so a reboot or a swapped radio starts asking promptly again.
    def _request_message(self, conn: Any, tsys: int, tcomp: int, msg_id: int,
                         hz_max: float = REQUEST_HZ_MAX) -> None:
        """Ask the vehicle to stream a message, at a rate from the link budget
        that the extra streams share equally."""
        if not self._backoff_due(self._last_req_at, self._req_tries, msg_id):
            return
        hz = min(hz_max, budgeted_hz(self.link_budget_bps, msg_id, shares=len(_REQUESTED_IDS)))
        self._send_internal(conn, tsys, tcomp, M.MAV_CMD_SET_MESSAGE_INTERVAL, [msg_id, int(1e6 / hz), 0, 0, 0, 0, 0])

    # Ask the vehicle to stop sending a message gs never reads.
    #
    # Triggered by RECEIVING one, which makes it self-limiting and
    # self-healing: if PX4 honours the request the message stops arriving and
    # we stop asking, and if the vehicle reboots onto its defaults the next
    # one that arrives asks again. Backs off the same way _request_message
    # does, so a firmware that ignores the request costs a message a minute
    # rather than one per arrival.
    #
    # The flight log loses these messages, which is the real cost. PX4's own
    # onboard ulog keeps far more than this ever would, and on the radio link
    # this is written for they would not have been sent at all.
    def _trim_stream(self, conn: Any, t: str) -> None:
        """Ask the vehicle to stop sending a message gs never reads. Triggered
        by RECEIVING one, so it stops when honoured and resumes after a reboot."""
        msg_id = _TRIMMABLE.get(t)
        if (msg_id is None or not self.trim_streams or self._vehicle is None
                or not self._backoff_due(self._trim_at, self._trim_tries, msg_id)):
            return
        try:
            self._send_internal(conn, self._vehicle[0], self._vehicle[1], M.MAV_CMD_SET_MESSAGE_INTERVAL,
                                [msg_id, -1, 0, 0, 0, 0, 0])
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
        if self._pack_events or self._notes:
            self._say_pack_events()
        self._on_mav_protocol(conn, now, t, msg)

    # Fold the vehicle's uptime clock forward. Returns False if this frame
    # is a reordered straggler the caller should ignore.
    #
    # Lifted out of the GLOBAL_POSITION_INT handler without changing a line of
    # its reasoning, because that was the ONLY message feeding it -- and real
    # PX4 does not always send it. MEASURED against the firmware with no
    # position estimate: 22 SYSTEM_TIME and ZERO GLOBAL_POSITION_INT in 25
    # seconds. A vehicle on the bench, indoors, on a HITL rig, or simply
    # before GPS lock therefore had NO reboot detection at all -- and a reboot
    # is the event that invalidates every cached parameter, which is the whole
    # reason gs announces it. SYSTEM_TIME carries the same clock at 1 Hz and
    # PX4 sends it unconditionally, so it feeds this too.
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
                # Only just booted: ACCEPT the frame and resync, without
                # declaring a reboot. Dropping it instead was the first
                # version of this guard, and it reintroduced the H24
                # freeze -- every post-jump frame dropped, the watermark
                # never advancing, the position stuck forever.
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
        L["relativeAlt"] = msg.relative_alt / 1000.0    # above HOME: the frame mission items are in
        # The EKF's own NED velocity (cm/s): track and groundspeed from it are
        # exact, where differencing positions is noise-limited.
        # EKF velocity in NED, cm/s on the wire. These were being thrown
        # away, and the console was reconstructing a worse version of the
        # same information by differencing consecutive positions — a 1.3 m
        # baseline at 10 Hz against 1.5 m of GPS noise. This is the
        # estimator's own output, derived from Doppler rather than position
        # differences, so track and groundspeed below are exact rather than
        # noise-limited.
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
        # The RC receiver as PX4 sees it: not present, present and healthy, or present and failing.
        rc = M.MAV_SYS_STATUS_SENSOR_RC_RECEIVER
        present = getattr(msg, "onboard_control_sensors_present", 0)   # a hand-built SYS_STATUS may lack it
        self.latest["rcReceiver"] = (None if not present & rc
                                     else "ok" if msg.onboard_control_sensors_health & rc else "fail")
        # PX4's own verdict on its pre-arm checks (the bit PX4 sets in SYS_STATUS), null where not reported.
        pre = M.MAV_SYS_STATUS_PREARM_CHECK
        self.latest["prearmOk"] = (None if not present & pre
                                   else bool(msg.onboard_control_sensors_health & pre))

    def _fold_rc(self, now: int, msg: Any) -> None:
        """RC_CHANNELS: what the receiver gives PX4, each channel in microseconds before any calibration (the
        Setup page applies PX4's own). A channel beyond `chancount`, or UINT16_MAX, has no value: null."""
        L = self.latest
        L["rcCount"] = msg.chancount
        L["rcRssi"] = None if msg.rssi == RC_RSSI_UNKNOWN else msg.rssi
        for i in range(1, P.RC_CHANNELS_MAX + 1):
            v = getattr(msg, f"chan{i}_raw", 0)
            L[f"rc{i}"] = v if 0 < v < RC_NO_VALUE and i <= msg.chancount else None

    def _fold_servo(self, now: int, msg: Any) -> None:
        """SERVO_OUTPUT_RAW, port 0: what each output drives, in microseconds (0: not driven: null)."""
        if getattr(msg, "port", 0) != 0:
            return
        for i in range(1, SERVO_OUTPUTS + 1):
            v = getattr(msg, f"servo{i}_raw", 0) or 0
            self.latest[f"servo{i}"] = v if v > 0 else None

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
        "RC_CHANNELS": _fold_rc, "SERVO_OUTPUT_RAW": _fold_servo,
        "WIND_COV": _fold_wind, "GPS_RAW_INT": _fold_gps, "EXTENDED_SYS_STATE": _fold_landed,
        "EKF_STATUS_REPORT": _fold_ekf, "ESTIMATOR_STATUS": _fold_ekf, "HEARTBEAT": _fold_heartbeat,
    }

    # Reassemble PX4's chunked status messages.
    #
    # MAVLink 2 STATUSTEXT carries 50 characters. Anything longer is split
    # across several messages sharing an `id`, numbered by `chunk_seq`, and
    # the receiver is expected to join them. gs ignored both fields, so the
    # most important messages the autopilot sends -- the long ones, which are
    # the ones that explain a refusal -- reached the operator broken mid-word
    # across two log lines. MEASURED against real PX4: declining to arm sends
    # id=15 chunk_seq=0 "Arming denied: Resolve system health failures firs"
    # and id=15 chunk_seq=1 "t". The stand-in autopilot only ever sent short
    # strings, so five passes of testing could not see this.
    #
    # id == 0 means "not chunked" and is the common case, so it costs nothing.
    #
    # On a radio, chunks get lost and reordered, which decides the rest:
    # - chunks are held by seq and joined in order, so a reordered pair is
    #   still correct;
    # - a run is flushed on its terminating chunk (a NUL, or short of the full
    #   50 characters), which is how the sender marks the end;
    # - and a run with a hole in it is flushed anyway once it goes quiet,
    #   marked with an ellipsis. A dropped middle chunk must not swallow the
    #   whole message: a partial refusal reason beats silence, as long as the
    #   operator can see it is partial.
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
            # A run under this id whose SEVERITY changed is a different message
            # reusing the id, so flush rather than splice two messages together.
            # A different id is left alone: ids exist so concurrent runs can
            # interleave, and flushing one because another began would truncate
            # a message that was only interleaved. Abandoned runs are the
            # timeout's job.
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

    # The bus's three numbers from the batteries PX4 is reporting now.
    # Called with the lock held, on every BATTERY_STATUS and every drop.
    #
    # Real packs are the bus: mean voltage, summed current, mean remaining.
    # Once this vehicle has reported a real pack the source is "packs" and
    # does not go back, whatever goes quiet: with no real pack measuring, the
    # three are blank and gs says so. PX4's battery instance 0 is shown only
    # on a vehicle that has never reported a real pack.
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

    def _situation(self) -> _loud.Situation:
        """What loudness.py may know now: armed, an operator arming, the estimator's grace, a reboot told."""
        now = _mono_ms()
        armed = self.latest.get("armed")
        up = self._last_pos_boot_ms
        return _loud.Situation(
            armed=None if armed is None else bool(armed),
            arming=self._arm_asked_at is not None and now - self._arm_asked_at <= _loud.ARM_ATTEMPT_MS,
            settled=None if up < 0 else up >= _loud.ESTIMATOR_SETTLE_MS,
            rebooting=self._rebooting(now))

    def _rebooting(self, now: int) -> bool:
        """The vehicle was told to reboot (or flashed, or restarted) within REBOOT_EXPECT_MS."""
        told = self._reboot_told_at is not None and now - self._reboot_told_at <= _loud.REBOOT_EXPECT_MS
        return told or bool(getattr(self.firmware, "running", None))

    def _explain_context(self) -> ExplainContext:
        """What the explanations may say about this aircraft now (explain.py)."""
        with self._lock:
            L = self.latest
            packs = {int(k[4:-5]): L[k] for k in list(L) if k.startswith("pack") and k.endswith("State")
                     and k[4:-5].isdigit()}
        hitl = self._board.get("SYS_HITL")
        return ExplainContext(packs=packs, hitl=None if hitl is None else hitl != 0,
                              failing=self._failing.recent(_mono_ms()))

    def _emit_statustext(self, severity: int, text: str, check: bool = False, **more: Any) -> None:
        """A status text from the vehicle, with its plain words and fix where explain.py knows them. An error
        while a mode change is unconfirmed is, overwhelmingly, why it is not happening: kept for the verdict."""
        if severity <= M.MAV_SEVERITY_WARNING and (check or is_check(text)):
            self._failing.heard(text, _mono_ms())
        said = explain(text, self._explain_context())
        if said is not None:
            more = {**more, **said}
            if text.startswith("Arming denied: Resolve system health"):
                more["checks"] = list(self._failing.recent(_mono_ms()))
        if self._mode_verify and severity <= M.MAV_SEVERITY_ERROR:
            for v in self._mode_verify.values():
                v["reason"] = text
        if text.startswith(P.CAL_PREFIX + "calibration started"):
            self._cal_running = True
        elif text.startswith(tuple(P.CAL_PREFIX + w for w in ("calibration done", "calibration failed",
                                                              "calibration cancelled"))):
            self._cal_running = False
            if "cancelled" in text:     # the cancel's verdict, whatever its acks said
                for cid, e in list(self._pending.items()):
                    if e["mav_cmd"] == M.MAV_CMD_PREFLIGHT_CALIBRATION and not any(e["params"]):
                        del self._pending[cid]
                        self._report(cid, ok=True, result=M.MAV_RESULT_ACCEPTED, text="calibration cancelled")
        if text.startswith(P.CAL_PREFIX + "calibration done"):
            # PX4 has written a new calibration: read the table back, then keep it (_after_param_table).
            self._cal_snapshot_due = True
            self._param_queue.put({"kind": "refresh"})
        if "MPPT" in text and self._relay_cmd.get(P.MAV_CMD_MPPT):
            self._mppt_said = (text, _mono_ms())     # why PX4 is about to deny the MPPT command in flight
        self._broadcast({"type": "statustext", "severity": severity, "text": text, **more, "t": _now_ms()})

    # --- the protocol state machines: lock released, because these transmit -------------
    def _on_mav_protocol(self, conn: Any, now: int, t: str, msg: Any) -> None:
        if self._reboot_pending is not None:
            self._on_vehicle_reboot(now, self._reboot_pending)
            self._reboot_pending = None
        if t in _TRIMMABLE:
            self._trim_stream(conn, t)
            # Before MISSION_COUNT, or past it: not an item of this
            # transfer. Stored, it filled a slot so `len >= count`
            # declared a readback complete with a real item missing --
            # the console showing a plan the vehicle does not hold.
            return
        if (t == "COMMAND_ACK" and msg.command == M.MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN
                and msg.result in (M.MAV_RESULT_ACCEPTED, M.MAV_RESULT_IN_PROGRESS)):
            # Whoever asked (HITL setup on a shared link, a console): the link drop that follows is expected.
            self._reboot_told_at = _mono_ms()
        if t in _ADDRESSED and not addressed_to_gs(msg):
            # PX4 answering another sender on our link. Its mission transfer is
            # not ours to join, but PX4 has one transfer slot, and an upload it
            # accepts changes the plan gs told the consoles about.
            # PX4 answering another sender on our link; see _ADDRESSED. Its
            # mission transfer is not ours to join, but it is worth knowing
            # about: PX4 serves one at a time, and an upload it accepts from
            # another station changes the plan gs told the consoles about.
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
            self._emit_statustext(d["severity"], d["text"], check=d.get("group") in ("arming_check", "health"),
                                  event=d["event"])

    def _on_param_value(self, conn: Any, now: int, msg: Any) -> None:
        pid = msg.param_id
        name = (pid.decode("ascii", "replace") if isinstance(pid, bytes) else str(pid)).rstrip("\x00")
        idx, count = msg.param_index, msg.param_count
        if not self._param_batch:
            self._param_batch_at = now
        value = param_decode(msg.param_value, msg.param_type)
        if name in OUTPUT_MAP_PARAMS:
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
                self._outmap[name] = value
        if CAL_SET.match(name):
            self._cal_values[name] = value
        if name and (name in self._board or len(self._board) < PARAM_TYPES_MAX):
            self._board[name] = value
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
        ptype = int(msg.param_type)
        if param_echo_matches(value, job["value"], ptype):
            del self._param_set_pending[name]
            self._report_param_ack(job, ok=True, text="set", echoed=value)
        elif any(param_echo_matches(value, v, ptype) for v in job.get("stale", ())):
            pass        # the superseded set's echo; ours is still coming
        elif idx == 65535 and job["tries"] > 0:
            del self._param_set_pending[name]
            self._report_param_ack(job, ok=False, text=f"rejected (vehicle kept {value})", echoed=value)

    def _on_command_ack(self, conn: Any, now: int, msg: Any) -> None:
        # A command that needed a retry is owed one ACK per extra send. The
        # first resolves it; the rest are echoes, and an echo of a retried ARM
        # must not resolve the DISARM sent next (both are 400).
        # (Another sender's ACK never gets here: see _ADDRESSED.)
        # A command that needed a retry is owed one ACK per extra send. The
        # first ACK resolves it; the rest are echoes, and an echo of a
        # retried ARM must not resolve the DISARM sent next (both are 400).
        if self._internal_ack(msg.command, now):
            return      # gs's own stream or version request: nobody's command
        echo = self._ack_echoes.get(msg.command)
        if echo is not None:
            if now > echo["until"] or echo["n"] <= 0:
                del self._ack_echoes[msg.command]
            elif msg.result != M.MAV_RESULT_IN_PROGRESS:
                echo["n"] -= 1
                # If the echo was never coming, this was the reply to a command
                # in flight now: counted against it, so its retry owes none.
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
                if msg.command in _RELAYS:
                    self._relay_cmd.pop(msg.command, None)    # the late ack came: nothing more is owed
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
        if (msg.command == M.MAV_CMD_PREFLIGHT_CALIBRATION and self._cal_running
                and msg.result == M.MAV_RESULT_TEMPORARILY_REJECTED):
            # PX4's Commander answers a 241 sent during a calibration "busy", and the calibration's own cancel
            # check then answers ACCEPTED: the busy is not the cancel's verdict. Not final; the next ack (or PX4's
            # "[cal] calibration cancelled") is.
            cancel = next((c for c, e in self._pending.items() if e["mav_cmd"] == msg.command
                           and not any(e["params"])), None)
            if cancel is not None:
                self._pending[cancel]["in_progress_ms"] = now
                self._report(cancel, ok=True, result=msg.result, final=False,
                             text="cancel pending: PX4 is stopping the calibration")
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
        elif msg.command == P.MAV_CMD_MPPT:
            # Confirmed only when the value the MPPT reports back is the value sent.
            said = self._mppt_said[0] if self._mppt_said and now - self._mppt_said[1] < MPPT_SAID_MS else None
            ok, text = _mppt.ack_text(done["params"], msg.result, getattr(msg, "result_param2", 0) or 0, said)
            self._report(cid, ok=ok, result=msg.result, text=text,
                         level="warning" if _mppt.readback_differs(msg.result, ok) else None)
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
        "HEARTBEAT": _on_heartbeat, "AUTOPILOT_VERSION": _on_autopilot_version,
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
                # Recorded BEFORE parsing, and whatever it is: on a flightdyn-only
                # rig this feed is the entire flight, and a feed sending malformed
                # frames is a thing somebody will need to see rather than a thing to
                # discard quietly. See FlightLog.write_json.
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

    # Fold one JSON feed frame into `latest`: the keys the feed owns
    # (FEED_KEYS), checked, and nothing else.
    #
    # Lifted out of the socket loop so that replaying a recorded flight uses
    # exactly this rule rather than a second copy that would drift from it.
    def _apply_json(self, obj: dict[str, Any]) -> None:
        """Fold one feed frame into `latest`: the keys the feed owns, checked,
        and nothing else. A frame with nothing believable in it is not
        evidence of a live link. (A replay uses this same rule.)"""
        now = _mono_ms()
        owned, feed_vehicle = self._feed_owned, self.vehicle_source == "feed"
        if obj.get("type") == P.FEED_MANIFEST_TYPE:
            self._apply_manifest(obj, now)
            return
        with self._lock:
            named = (self._feed_manifest or {}).get("fields", {})
        if not named and "feed unnamed" not in self._said_once:
            self._said_once.add("feed unnamed")
            self._say(4, "the simulator's JSON feed sent values before any manifest naming "
                         "their source. They are ignored until one arrives. Said once.")
        offered = {k: v for k, v in obj.items() if k in owned and k in named and v is not None}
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

    def _apply_manifest(self, obj: dict[str, Any], now: int) -> None:
        """Hold the feed's manifest: what its run produces and from where. A key
        the new one does not name is forgotten at once."""
        manifest = feed_manifest(obj, self._feed_owned)
        if manifest is None:
            self.json_rejected += 1
            if "manifest rejected" not in self._said_once:
                self._said_once.add("manifest rejected")
                self._say(4, "the simulator's JSON feed sent a manifest gs cannot use (a source "
                             "that is not a slot and sim/hw). Its values are ignored until a "
                             "good one arrives. Said once.")
            return
        with self._lock:
            old = self._feed_manifest
            self._manifest_at = now
            self._feed_manifest = manifest
            for k in set((old or {}).get("fields", {})) - set(manifest["fields"]):
                self.latest.pop(k, None)
        if old is None or {k: old.get(k) for k in ("run", "rig", "aircraft")} != \
                {k: manifest.get(k) for k in ("run", "rig", "aircraft")}:
            self._record("feed", text=f"feed manifest: run {manifest['run']}, rig {manifest['rig']}, "
                                      f"aircraft {manifest['aircraft']}, {len(manifest['fields'])} fields",
                         **manifest)

    def _forget_quiet_feed(self, mono: int) -> None:
        """The feed silent P.FEED_QUIET_MS: its manifest and every value it named go
        (call under self._lock). A value with no live source is not shown as one."""
        m = self._feed_manifest
        if m is None or mono - max(self.last_json_at, self._manifest_at) < P.FEED_QUIET_MS:
            return
        for k in m["fields"]:
            self.latest.pop(k, None)
        if self.latest.get("batterySource") == "feed":
            self.latest.pop("batterySource", None)
        self._feed_manifest = None

    # A snapshot of what this daemon currently believes.
    #
    # Deliberately derived, not accumulated: nothing here is a counter kept
    # for the sake of this message, so asking costs nothing and the answer
    # cannot drift from the behaviour it describes.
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
            "feed": self._feed_manifest,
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
            # Nonzero means something is sending this hub values it cannot
            # use -- a sim with a changed contract, or an unauthenticated
            # sender on the flight line. Worth seeing rather than silently
            # dropping. See json_value_ok.
            "jsonRejected": self.json_rejected,
            "pendingCommands": len(self._pending),
            "pendingParamSets": len(self._param_set_pending),
            "paramRefresh": ({"received": len(self._param_received), "count": self._param_count}
                             if self._param_refresh_active else None),
            "missionOp": ({"op": self._mission["op"], "plane": self._mission["rtype"]}
                          if self._mission else None),
            # What gs survived quietly: working, and telling you something.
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

    def _check_origin(self, connection: Any, request: Any) -> Any:
        """Refuse a socket opened from a page that is not a declared console (origin_allowed), before it is
        upgraded: a web page in the operator's browser must not be able to claim command."""
        origin = request.headers.get("Origin")
        if origin_allowed(origin, self.console_origins):
            return None
        self.origin_refused += 1
        if self.origin_refused == 1 or self.origin_refused % 100 == 0:
            print(f"[gs] refused a socket from page origin {origin!r} ({self.origin_refused} so far): not a "
                  f"declared console origin ({', '.join(self.console_origins)}; --console-origin)")
        return connection.respond(403, f"origin {origin} is not a declared console origin\n")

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
        # A stream rate is a command now, so it arrives here rather
        # than on the legacy `{type:"stream"}` path -- and the link
        # budget has to apply to both spellings, or the cap is only
        # a suggestion to whichever client asks the old way.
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
                self._presence.name(ws, name)
            if self._commander is not ws:
                self._record("commander", text=f"command taken over by {_peer(ws)} from {_peer(displaced)}"
                             if displaced is not None else f"command taken by {_peer(ws)}", peer=_peer(ws))
            self._commander = ws
            self._presence.take(ws, _now_ms())
            self._presence_changed()
            if displaced is not None:
                taker = self._presence.who(ws)
                print(f"[gs] command authority taken over by {taker}")
                await self._send(displaced, {"type": "commander", "held": False, "by": taker,
                                             "text": f"{taker} took command"})
            if rid is not None:
                await self._send(ws, {"type": "ack", "id": rid, "ok": True, "result": 0,
                                      "text": "commander (taken over)" if displaced is not None else "commander"})
            # The drill changes hands with command: the new commander is told
            # what was planted, the old one is now crew.
            await self._send_drill_to(ws)
            if displaced is not None:
                await self._send_drill_to(displaced)

        elif mtype == "cal_keep":   # the operator: "keep the board's calibration as it is now"
            if not commander:
                await self._refuse(ws, "cal_ack", rid, "not commander", result=None)
                return
            if not self._keep_calibration("kept"):
                await self._refuse(ws, "cal_ack", rid, result=None, text="nothing to keep: "
                                   + ("gs keeps no files (--no-log)" if self._cal_store is None
                                      else "the board's uid is not known yet" if self._board_uid is None
                                      else self._hitl_calibration() if self._hitl_calibration() is not None
                                      else "the board's calibration has not been read"))
                return
            await self._send(ws, {"type": "cal_ack", "id": rid, "ok": True, "text": "kept"})
            self._broadcast(self._calibration_message())

        elif mtype == "firmware_list":      # read-only, open to any console: what could be flashed
            await self._send(ws, {**self.firmware.state(), "id": rid})

        elif mtype == "flash":
            await self._on_flash(ws, rid, msg.get("name"), commander)

        elif mtype == "hello":      # a console names itself for the presence list; it grants nothing
            if self._presence.name(ws, _console.label(msg.get("name"), "name")):
                self._presence_changed()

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
            with self._lock:
                armed = self.latest.get("armed")
            why = armed_refusal(msg.get("name"), args, armed if isinstance(armed, bool) else None)
            if why:
                await self._refuse(ws, "ack", rid, why)
                return
            if msg.get("name") == "arm" and args.get("preflight") is True:
                # The Preflight panel's Arm: the same list the panel shows (preflight.py), checked again now. It
                # never forces: "anyway" goes past gs's list, never past PX4's own checks.
                if args.get("force"):
                    await self._refuse(ws, "ack", rid, "refused: an arm from Preflight is never forced; PX4 runs "
                                                       "its own checks")
                    return
                checks = self._preflight_list(ws, self._preflight_common())
                why = _preflight.gate(checks, args.get("override"))
                if why:
                    await self._refuse(ws, "ack", rid, why)
                    return
                past = _preflight.blocking(checks)
                if past:
                    self._record("preflight_override", text=f"arm sent past {', '.join(past)}, confirmed by "
                                                            f"{self._presence.who(ws)}", checks=past, id=rid)
            relay = _RELAYS.get(mav_cmd)
            if relay is not None:
                # A second one would meet PX4 busy, and its "busy" ack would be
                # matched to the first (an ack names the command, not the device).
                held = self._relay_cmd.get(mav_cmd)
                if held is not None and _mono_ms() < held[1]:
                    await self._refuse(ws, "ack", rid, f"the previous {relay[1]} command is still waiting "
                                       "for its answer, or for a late answer after it timed out; "
                                       "send this one after it")
                    return
                self._relay_cmd[mav_cmd] = (rid, _mono_ms() + 2 * relay[0].ACK_WAIT_MS)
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
            # Read the current plan; still open to any client, because the
            # result is broadcast to all and a viewer seeing the real plan is
            # the point. Rate-limited for non-commanders: see
            # PLAN_PULL_COOLDOWN_MS for what an unthrottled loop did to the
            # operator's own uploads.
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
            with self._lock:
                armed = self.latest.get("armed")
            why = param_armed_refusal(msg.get("name"), armed)
            if why:
                await self._refuse(ws, "param_ack", rid, why, result=None, name=msg.get("name"),
                                   value=msg.get("value"))
                return
            if P.CAL_RESTORE_FIELD in msg:
                why = self._restore_refusal(msg.get(P.CAL_RESTORE_FIELD), msg.get("name"))
                if why:
                    await self._refuse(ws, "param_ack", rid, why, result=None,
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
            if not isinstance(rid, str) or not rid:     # its answer goes to the asker alone, under its id
                await self._refuse(ws, "mission_current_ack", rid, "mission_set_current needs a string id")
            elif not commander:
                await self._refuse(ws, "mission_current_ack", rid, "not commander")
            elif isinstance(seq, bool) or not isinstance(seq, int) or not 0 <= seq <= 0xFFFF:
                await self._refuse(ws, "mission_current_ack", rid, f"seq must be 0..65535, got {seq!r}")
            else:
                self._pending_clients[rid] = ws
                self._mission_queue.put({"kind": "set_current", "id": rid, "seq": seq})

    # --- flashing the board (flash.py) ------------------------------------------------
    async def _on_flash(self, ws: Any, rid: Any, name: Any, commander: bool) -> None:
        """Flash the board with an image from the declared folder: the command holder's, only with the board on the
        link and saying it is disarmed, one at a time. Answered at once; the run streams to every console."""
        if not commander:
            await self._refuse(ws, "flash_ack", rid, "not commander", result=None)
            return
        if self.firmware.running is not None:
            await self._refuse(ws, "flash_ack", rid, f"already flashing {self.firmware.running['name']}", result=None)
            return
        with self._lock:
            armed = self.latest.get("armed")
            last = self.last_mav_at
        if self._link_state(_mono_ms(), last) != "alive" or armed is None:
            await self._refuse(ws, "flash_ack", rid, result=None, text=(
                "refused: the vehicle is not known to be disarmed (no live link to the board). A board that does not "
                "talk is flashed by hand on the bench: router/flash.sh --not-flying <image>"))
            return
        if armed:
            await self._refuse(ws, "flash_ack", rid, "refused: the vehicle is armed; flash only while disarmed",
                               result=None)
            return
        try:
            image = self.firmware.image(name)
        except _flash.FlashError as exc:
            await self._refuse(ws, "flash_ack", rid, str(exc), result=None)
            return
        assert self.firmware.script is not None
        who = self._presence.who(ws)
        self.firmware.running = {"name": image.name, "since": _now_ms()}
        self.firmware.lines, self.firmware.result = [], None
        self._record("flash", text=f"flashing {image.name} (asked by {who})", image=image.name)
        print(f"[gs] flashing {image.name} with {self.firmware.script} (asked by {who})")
        await self._send(ws, {"type": "flash_ack", "id": rid, "ok": True, "text": f"flashing {image.name}"})
        self._broadcast({"type": "flash_start", **self.firmware.running})
        self._spawn(self._run_flash(self.firmware.script, image))

    async def _run_flash(self, script: Any, image: Any) -> None:
        def line(text: str) -> None:
            self.firmware.lines = [*self.firmware.lines[-(_flash.LINES_KEPT - 1):], text]
            print(f"[gs] flash: {text}")
            self._broadcast({"type": "flash_log", "line": text, "t": _now_ms()})
        try:
            result = await _flash.run(script, image, line)
        except Exception as exc:        # the script could not even start
            result = {"ok": False, "text": f"could not run {script}: {exc}", "code": None, "commit": None}
        result["name"] = image.name
        self.firmware.running, self.firmware.result = None, result
        self._record("flash", text=f"flash {image.name}: {result['text']}", ok=result["ok"], code=result["code"])
        self._broadcast({"type": "flash_done", **result})
        self._say(6 if result["ok"] else 3, f"flash {image.name}: {result['text']}")

    # --- preflight (preflight.py) -------------------------------------------------------
    def _preflight_inputs(self) -> _preflight.Inputs:
        """What the checks read, from what gs already holds."""
        mono = _mono_ms()
        with self._lock:
            frame = dict(self.latest)
            ages = {g: mono - at for g, at in self._src_at.items()}
            last = self.last_mav_at or self.last_json_at
            volts = {_bms.unit_of(i + 1): p[0] for i, p in self._packs.items() if i != PX4_INSTANCE0_BATTERY_ID}
        held = self._last_mission
        return _preflight.Inputs(
            link=self._link_state(mono, last), frame=frame, ages=ages, stale_ms=STREAM_STALE_MS,
            packs_declared=self.packs_declared, pack_volts=volts,
            board=dict(self._board),
            params_complete=(not self._param_refresh_active and self._param_count > 0
                             and len(self._board) >= self._param_count),
            cal_saved=(self._cal_saved or {}).get("params") if self._cal_saved else None,
            toml=self._toml, commit=self._board_commit,
            mission_count=None if held is None else held["count"],
            mission_current=held is not None and (self._held_mission_id == self._seen_mission_id
                                                  or not self._seen_mission_id),
            fence_count=None if self._last_fence is None else self._last_fence.get("count",
                                                                                len(self._last_fence.get("items") or [])),
            prearm_ok=frame.get("prearmOk"),
            failing=self._failing.recent(mono, PREFLIGHT_FAILING_MS))

    def _preflight_common(self) -> list[dict[str, Any]]:
        return _preflight.checks(self._preflight_inputs())

    def _preflight_list(self, ws: Any, common: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """The list as one console sees it: whether IT holds command goes second."""
        holder = self._presence.who(self._commander) if self._commander is not None else None
        return [common[0], _preflight.command_check(ws is self._commander, holder), *common[1:]]

    def _send_preflight(self, ws: Any, common: list[dict[str, Any]]) -> None:
        checks = self._preflight_list(ws, common)
        with self._lock:
            armed = self.latest.get("armed")
        msg = {"type": "preflight", "checks": checks, "blocking": _preflight.blocking(checks),
               "armed": armed if isinstance(armed, bool) else None,
               "calibration": _preflight.calibration(self._board) if self._board else None}
        payload = dumps(msg)
        if self._preflight_sent.get(ws) == payload:
            return
        # A console that is not reading (its socket's buffer not empty) is sent the list once it drains: a send
        # awaiting it would hold a task, and the tick, behind that one tab.
        transport = getattr(ws, "transport", None)
        try:
            backed_up = transport is not None and transport.get_write_buffer_size() > 0
        except Exception:
            backed_up = False
        if backed_up:
            return
        self._preflight_sent[ws] = payload
        self._spawn(self._send(ws, msg))

    def _service_preflight(self) -> None:
        """Every PREFLIGHT_MS: work the list out once and send each console its own copy when it changed. Never
        relayed: the public viewer cannot arm."""
        mono = _mono_ms()
        if mono - self._preflight_at < PREFLIGHT_MS or not self._clients or self.replaying:
            return
        self._preflight_at = mono
        self._toml.refresh()
        if self._toml.version != self._toml_told:      # AircraftSim answered (or failed): every console is told
            self._toml_told = self._toml.version
            for ws in list(self._clients):
                self._spawn(self._send(ws, self._toml.message()))
        common = self._preflight_common()
        for ws in list(self._clients):
            self._send_preflight(ws, common)

    # --- acks, delivered on the asyncio loop to the console that asked ------------------
    def _presence_changed(self) -> None:
        """Tell every console the new record, each with which entry is itself. Sent to each socket on its own,
        never broadcast: addresses stay on the hub's network and never ride the relay."""
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return      # no loop serving consoles: nobody to tell
        for ws in list(self._clients):
            self._spawn(self._send(ws, self._presence.message(ws)))

    def _spawn(self, coro: Any) -> None:
        """create_task, with a strong ref: a pending task can otherwise be collected."""
        task = asyncio.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def _emit_ack(self, event: dict[str, Any]) -> None:
        final = event.get("final", True)
        self._cmd_log(event["id"], "final" if final else "interim",
                      {k: event[k] for k in ("ok", "result", "text", "level") if k in event})
        mav = next((m for m, held in self._relay_cmd.items() if held[0] == event["id"]), None)
        if mav is not None and event.get("final", True):
            # A real timeout (sent, never answered) holds the next pack command
            # until its late ack arrives or LATE_ACK_WINDOW_MS passes; any other
            # end (answered, never sent, refused) releases it now.
            late = self._relay_timed_out.pop(mav, None) == event["id"]
            if late:
                self._relay_cmd[mav] = (event["id"], _mono_ms() + LATE_ACK_WINDOW_MS)
            else:
                del self._relay_cmd[mav]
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
        """To the console that asked. A plan ack nobody is waiting for (its asker gone, or no id) goes to all only
        when it is a failure, for the record: an ok ack broadcast read, on every other console, as "I command"."""
        rid = payload.get("id")
        ws = self._pending_clients.pop(rid, None) if rid is not None or not broadcast else None
        if ws is not None:
            await self._send(ws, payload)
        elif broadcast and payload.get("ok") is not True:
            self._do_broadcast(dumps(payload))

    # --- practice (practice.py) --------------------------------------------------------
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
            history["frames"] = [crew_frame(f) for f in history["frames"]]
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
            if self._board_uid is not None:
                await self._send(ws, self._calibration_message())
            # The command log so far and every line after it: copied and
            # registered with no await between, so no cmd_log falls in a gap.
            cmd_history = {"type": "cmd_history", "items": list(self._cmd_ring)}
            self._clients.add(ws)
            self._presence.join(ws, _now_ms())
            await self._send(ws, cmd_history)
            self._presence_changed()
            self._send_preflight(ws, self._preflight_common())
            await self._send(ws, self._toml.message())
            if self.firmware.running is not None:      # mid-flash: what it has said so far, and that the link is down
                await self._send(ws, self.firmware.state())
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
                self._preflight_sent.pop(ws, None)
                self._names.pop(ws, None)
                self._presence.leave(ws)
                self._presence_changed()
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
                                         ping_interval=self.ws_ping_s, ping_timeout=self.ws_ping_s,
                                         close_timeout=self.ws_ping_s, process_request=self._check_origin)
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
                    self._service_preflight()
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
            self._forget_quiet_feed(mono)
            mav_at, json_at = self.last_mav_at, self.last_json_at
            frame = dict(self.latest)
            src_at = dict(self._src_at)
            if self._feed_manifest is not None:
                frame[P.FEED_FRAME_KEY] = self._feed_manifest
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
        frame[P.MPPT_NODES_FRAME_KEY] = list(self.mppts)      # the declared slots: the only MPPTs shown
        frame[P.PACK_NODES_FRAME_KEY] = None if self.packs_declared is None else list(self.packs_declared)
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
        rc_at = src_at.get("rc")
        frame["rcState"] = P.rc_state(frame.get("rcReceiver"), frame.get("rcCount"),
                                      None if rc_at is None else mono - rc_at, STREAM_STALE_MS)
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
            crew_payload = dumps(crew_frame(frame))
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
            # Say it in the daemon's own log too. When the PX4 container
            # went away under a live run, every console was told and gs's
            # log recorded nothing -- so the operator reading the daemon
            # (the thing `commandant logs` shows) had no line to find.
            print(f"[gs] link {self._last_link_state} -> {state}"
                  + ("" if state == "alive" or age is None else f" (no vehicle data for {age / 1000:.0f}s)"))
            # lastMsgMs is a wall-clock figure: convert the monotonic watermark back.
            link_msg: dict[str, Any] = {"type": "link", "state": state, "lastMsgMs": wall - age if age is not None else 0}
            if state != "alive" and self._rebooting(mono):
                link_msg["expected"] = "reboot"     # the vehicle was told to reboot: a drop is expected
            link = dumps(link_msg)
            if self._clients:
                websockets.broadcast(self._clients, link)
            if self.relay is not None:
                self.relay.offer(link, "link")
        self._last_link_state = state   # tracked with no clients too, so the next connect is correct

    # Serve a recorded flight to the console instead of a live link.
    #
    # No MAVLink or JSON socket is opened at all: there is nothing to talk to,
    # and a replay that bound the live ports would collide with the daemon
    # actually flying the aircraft.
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
