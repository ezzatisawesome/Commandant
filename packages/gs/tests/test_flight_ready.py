"""Hypothesis probes: what stops gs from being plug-and-play against a real PX4.

Each test was written to fail first, as evidence for one fault that only shows
on a real radio or under HITL, and then to pin the fix.
"""

from __future__ import annotations

import asyncio
import json
import math
import re
import socket
import subprocess
import sys
import threading
import time

import pytest
import websockets
from pymavlink import mavutil

from gs import bridge as bridgemod
from gs.__main__ import _print_status, print_status
from gs.bridge import Bridge, dumps
from gs.relay import EVENT_QUEUE_MAX, RelayPublisher

# The underscore names are imported from this file by other test files.
from _helpers import (MISSION_MODE, RecordingConn, ack_for, captured_bridge, claim, first_arg_loop,
                      px4_link, recv_until, run_served, run_ws, send, ws_bridge, ws_url)
from _helpers import TEST_MANIFEST
from _helpers import capturing_loop as _capturing_loop
from _helpers import heartbeat as _heartbeat
from _helpers import msg as _msg
from _helpers import stub_bridge as _bridge

m = mavutil.mavlink

RADIO = "serial:/dev/ttyUSB0:57600"       # a SiK radio: ~3.4 kB/s of goodput, shared
ARM = m.MAV_CMD_COMPONENT_ARM_DISARM
BOOT_WRAP = 2 ** 32                       # time_boot_ms is uint32 ms


def _served(ports, **kw):
    return _bridge(json_port=ports["json"], ws_port=ports["ws"], **kw)


def _tracked(**kw):
    """A bridge already locked onto vehicle (1, 1): (bridge, conn, events it handed the loop)."""
    b, events = captured_bridge(**kw)
    b._vehicle = (1, 1)
    return b, RecordingConn(), events


def _command(b, conn, cid="c1", cmd=ARM, params=(1, 0, 0, 0, 0, 0, 0)):
    b._cmd_queue.put({"id": cid, "mav_cmd": cmd, "params": list(params)})
    b._service_commands(conn)


def _param_set(b, cid="p1", name="FW_AIRSPD_TRIM", value=15.0):
    b._param_queue.put({"kind": "set", "id": cid, "name": name, "value": value,
                        "ptype": m.MAV_PARAM_TYPE_REAL32})


def _refresh(b, conn):
    b._param_queue.put({"kind": "refresh"})
    b._service_params(conn)


def _upload(b, conn, n=10):
    items = [{"kind": "waypoint", "lat": 37.0 + i * 1e-4, "lon": -122.0, "alt": 50}
             for i in range(n)]
    b._mission_queue.put({"kind": "push", "id": "m1", "items": items,
                          "mtype": bridgemod.MAV_MISSION_TYPE_MISSION,
                          "rtype": "mission", "ack_type": "mission_ack"})
    b._service_missions(conn)
    return items


def _request_item(b, conn, seq):
    b._on_mav_protocol(conn, 0, "MISSION_REQUEST_INT",
                       _msg("MISSION_REQUEST_INT", seq=seq, mission_type=0))


def _gpi(boot_ms, lat=374000000, src=(1, 1)):
    return _msg("GLOBAL_POSITION_INT", src=src, time_boot_ms=boot_ms, lat=lat,
                lon=-1221000000, alt=120000, relative_alt=11000, hdg=9000, vx=0, vy=0, vz=0)


def _param_value(idx, count, name=None, value=1.0):
    return _msg("PARAM_VALUE", param_id=(name or f"P_{idx:03d}").encode(),
                param_value=value, param_type=m.MAV_PARAM_TYPE_REAL32,
                param_index=idx, param_count=count)


def _reboots(events):
    return [e for e in events if e.get("type") == "vehicle_reboot"]


def _shared_sysid(events):
    return [e for e in events if e.get("type") == "statustext"
            and "share sysid" in (e.get("text") or "")]


async def _recv_telemetry(ws, pred, tries=60):
    return await recv_until(ws, lambda g: g.get("type") == "telemetry" and pred(g),
                            tries=tries, timeout=1.0)


async def _telemetry_frames(ws, reads):
    got = [json.loads(await asyncio.wait_for(ws.recv(), timeout=1.0)) for _ in range(reads)]
    return [f for f in got if f.get("type") == "telemetry"]


def _two_consoles(b, ports, scenario):
    """Serve `b` and run `scenario(a, c)` with two consoles connected."""
    async def main():
        async with websockets.connect(ws_url(ports)) as a, websockets.connect(ws_url(ports)) as c:
            await scenario(a, c)
    run_served(b, main)


# --- H1: gs never identifies itself to PX4 as a ground station --------------

def test_h1_gs_sends_a_gcs_heartbeat():
    """PX4 decides a GCS is connected from its HEARTBEATs; without one the commander reports
    the data link lost (and failsafes, if NAV_DLL_ACT is set) on a healthy link."""
    b, conn = _bridge(), RecordingConn()
    b._service_heartbeat(conn)
    hb = conn.mav.of("heartbeat_send")
    assert len(hb) == 1, "no GCS heartbeat was ever transmitted"
    assert hb[0][0] == m.MAV_TYPE_GCS
    assert hb[0][1] == m.MAV_AUTOPILOT_INVALID, "a GCS must not claim to be an autopilot"


def test_h1_gcs_heartbeat_is_rate_limited_to_1hz():
    b, conn = _bridge(), RecordingConn()
    for _ in range(50):          # the mav loop calls the servicers ~2 Hz..200 Hz
        b._service_heartbeat(conn)
    assert len(conn.mav.of("heartbeat_send")) == 1


# --- H2: stream requests ignore how much bandwidth the link actually has ----

@pytest.mark.parametrize("endpoint,budgeted", [
    ("udpin:0.0.0.0:14550", False),          # localhost/WiFi: plenty
    (RADIO, True),
])
def test_h2_stream_rate_is_budgeted_for_the_transport(endpoint, budgeted):
    """A hardcoded 25 Hz of a ~140-byte message is ~3.5 kB/s: it saturates a 57600 radio and
    the frames that get dropped are the commands."""
    b, conn = _bridge(mavlink_endpoint=endpoint), RecordingConn()
    b._request_message(conn, 1, 1, bridgemod.MSG_ACTUATOR_OUTPUT_STATUS)
    sent = conn.mav.of("command_long_send")
    assert sent, "no SET_MESSAGE_INTERVAL was sent"
    hz = 1e6 / sent[0][5]
    if budgeted:
        assert hz <= 5.0, f"asked PX4 for {hz:g} Hz of a 140-byte message over a 57600 radio"
    else:
        assert hz >= 10.0, f"needlessly throttled a fat-pipe link to {hz:g} Hz"


# --- H3: transport writes happen while the telemetry lock is held -----------

def test_h3_no_mavlink_write_happens_under_the_telemetry_lock():
    """A serial write that blocks while holding the lock stalls the 25 Hz broadcast, and every
    console disconnects while the aircraft is fine: the lock must not span I/O."""
    held: list[str] = []

    def on_send(name):
        if not b._lock.acquire(blocking=False):
            held.append(name)
        else:
            b._lock.release()

    b = _bridge()
    conn = RecordingConn(on_send)
    b._vehicle = (1, 1)
    b._on_mav(conn, _heartbeat())       # no actuator data yet: triggers the _request_message sends
    b._mission = {"op": "upload", "id": "u1", "mtype": 0, "rtype": "mission",
                  "ack_type": "mission_ack", "count": 1, "last": 0, "tries": 0,
                  "items": [bridgemod.mission_item_fields(0, {"kind": "waypoint",
                                                              "lat": 1.0, "lon": 2.0, "alt": 30})]}
    b._on_mav(conn, _msg("MISSION_REQUEST_INT", seq=0, mission_type=0))
    assert held == [], f"these transmitted while holding the telemetry lock: {held}"


# --- H4: the sim's JSON feed outranks a live autopilot ----------------------

def test_h4_json_feed_cannot_overwrite_a_live_autopilots_flight_state(ports):
    """In HITL both feeds are live: once a vehicle is locked MAVLink owns flight state, and
    JSON keeps only what MAVLink has no carrier for (the power model)."""
    b = _served(ports)
    threading.Thread(target=b._json_loop, daemon=True).start()
    conn = RecordingConn()
    b._on_mav(conn, _heartbeat(base_mode=128, custom_mode=MISSION_MODE))
    b._on_mav(conn, _msg("GLOBAL_POSITION_INT", time_boot_ms=1000,
                         lat=374000000, lon=-1221000000, alt=120000,
                         relative_alt=11000, hdg=9000, vx=1500, vy=0, vz=0))
    assert b.latest["mode"] == "AUTO.MISSION" and b.latest["armed"] is True

    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    blob = (b'{"lat": 0.5, "lon": 0.5, "alt": 9999.0, "mode": "MANUAL", '
            b'"armed": false, "genW": 123.0, "irradiance": 900.0}')
    for _ in range(60):
        s.sendto(json.dumps(TEST_MANIFEST).encode(), ("127.0.0.1", ports["json"]))
        s.sendto(blob, ("127.0.0.1", ports["json"]))
        if b.latest.get("genW") == 123.0:
            break
        time.sleep(0.05)
    assert b.latest.get("genW") == 123.0, "JSON feed never ingested"

    assert b.latest["irradiance"] == 900.0      # power-model keys: JSON is the only source
    assert b.latest["lat"] == pytest.approx(37.4), "sim JSON overwrote the autopilot's position"
    assert b.latest["alt"] == pytest.approx(120.0)
    assert b.latest["mode"] == "AUTO.MISSION", "sim JSON overwrote the autopilot's mode"
    assert b.latest["armed"] is True, "sim JSON overwrote the autopilot's armed state"


# --- H5: the vehicle lock survives a reopen onto a different vehicle --------

def test_h5_vehicle_lock_is_released_when_the_link_is_reopened():
    """Swap the USB autopilot for a radio to an aircraft with another MAV_SYS_ID and every
    message was dropped as foreign: `connecting` forever, cured only by a restart."""
    b, conn = _bridge(), RecordingConn()
    b._on_mav(conn, _heartbeat())
    assert b._vehicle == (1, 1)
    b._on_reopen()
    assert b._vehicle is None, "a reopened link is still bound to the old vehicle"
    b._on_mav(conn, _heartbeat(src=(7, 1), base_mode=128))
    assert b._vehicle == (7, 1)
    assert b.latest["armed"] is True
    assert b.tsys == 7, "commands would still be addressed to the old vehicle"


# --- the whole claim, end to end --------------------------------------------

class FakePX4:
    """Indistinguishable from SITL, HITL or the airframe: heartbeats, streams a position,
    ACKs COMMAND_LONG, and records what the GCS sent it."""

    def __init__(self, gs_port: int):
        self.conn = px4_link(gs_port)
        self.gcs_heartbeats = 0
        self.commands: list[int] = []
        self.stream_requests: dict[int, int] = {}
        self.armed = False
        self._stop = threading.Event()

    def start(self):
        threading.Thread(target=self._tx, daemon=True).start()
        threading.Thread(target=self._rx, daemon=True).start()
        return self

    def stop(self):
        self._stop.set()

    def _tx(self):
        boot = 0
        while not self._stop.is_set():
            boot += 100
            self.conn.mav.heartbeat_send(
                m.MAV_TYPE_FIXED_WING, m.MAV_AUTOPILOT_PX4,
                128 if self.armed else 0, MISSION_MODE, m.MAV_STATE_ACTIVE)
            self.conn.mav.global_position_int_send(
                boot, 374000000, -1221000000, 120000, 9000, 1500, 0, 0, 9000)
            time.sleep(0.1)

    def _rx(self):
        while not self._stop.is_set():
            msg = self.conn.recv_match(blocking=True, timeout=0.2)
            if msg is None:
                continue
            t = msg.get_type()
            if t == "HEARTBEAT" and msg.type == m.MAV_TYPE_GCS:
                self.gcs_heartbeats += 1
            elif t == "COMMAND_LONG":
                if msg.command == m.MAV_CMD_SET_MESSAGE_INTERVAL:
                    self.stream_requests[int(msg.param1)] = int(msg.param2)
                    continue
                self.commands.append(msg.command)
                if msg.command == ARM:
                    self.armed = bool(msg.param1)
                self.conn.mav.command_ack_send(msg.command, m.MAV_RESULT_ACCEPTED)


def test_plug_and_play_end_to_end(ports):
    """Declare the endpoint and nothing else: the declared link is the one opened, PX4 hears
    a GCS, telemetry reaches the console, and a command round-trips and changes the vehicle."""
    px4 = FakePX4(ports["mav"]).start()
    b = ws_bridge(ports)

    async def scenario(ws):
        assert b.status()["endpoint"] == f"udpin:127.0.0.1:{ports['mav']}"

        frame = await recv_until(ws, lambda g: g.get("type") == "telemetry"
                                 and g.get("linkState") == "alive", tries=80, timeout=1.0)
        assert frame is not None, "no live telemetry frame"
        assert frame["lat"] == pytest.approx(37.4)
        assert frame["mode"] == "AUTO.MISSION"
        assert frame["dataAgeMs"] is not None and frame["dataAgeMs"] < 2000

        for _ in range(40):
            if px4.gcs_heartbeats >= 2:
                break
            await asyncio.sleep(0.1)
        assert px4.gcs_heartbeats >= 2, "PX4 never heard a GCS heartbeat from gs"

        await send(ws, type="claim", id="k1")
        await send(ws, type="command", id="a1", name="arm")
        ack = await ack_for(ws, "a1", "ack", tries=80, timeout=1.0)
        assert ack is not None and ack["ok"] is True, f"arm not acked: {ack}"
        assert ARM in px4.commands
        assert px4.armed is True
        armed = await recv_until(ws, lambda g: g.get("type") == "telemetry" and g.get("armed"),
                                 tries=40, timeout=1.0)
        assert armed is not None and armed["armed"] is True, "the console never saw the vehicle arm"

        # The extra streams go at the fat-pipe rate on UDP (the radio case is H2).
        assert px4.stream_requests, "no SET_MESSAGE_INTERVAL reached PX4"
        imu = m.MAVLINK_MSG_ID_HIGHRES_IMU      # capped at LOAD_FACTOR_HZ, not the link rate
        rc = m.MAVLINK_MSG_ID_RC_CHANNELS       # capped at RC_HZ, the console's drawing rate
        assert all(iv == 40000 for mid, iv in px4.stream_requests.items() if mid not in (imu, rc)), \
            px4.stream_requests
        assert px4.stream_requests.get(imu) == 100000, px4.stream_requests
        assert px4.stream_requests.get(rc) == 100000, px4.stream_requests

    try:
        run_ws(b, ports, scenario)
    finally:
        px4.stop()


# --- H6: the MAVLink 2 dialect must not depend on import order -------------

def test_h6_v2_only_messages_exist_whatever_the_import_order():
    """Import pymavlink before gs and the daemon ran on the v1 dialect without erroring:
    ACTUATOR_OUTPUT_STATUS and WIND_COV silently never arrived."""
    code = (
        "from pymavlink import mavutil\n"              # v1 dialect binds here
        "from gs import bridge\n"
        "assert bridge.mavutil.mavlink.__name__.endswith('v20.all'), "
        "bridge.mavutil.mavlink.__name__\n"
        "assert bridge.MSG_ACTUATOR_OUTPUT_STATUS == 375\n"
        "assert bridge.MSG_WIND_COV == 231\n"
        "assert bridge.message_bytes(375) > 100\n"
        "print('ok')\n"
    )
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    assert out.returncode == 0, out.stderr
    assert "ok" in out.stdout


# --- H7: a stalled mission upload restarted from scratch -------------------

@pytest.fixture
def instant_mission_timeout(monkeypatch):
    monkeypatch.setattr(bridgemod, "MISSION_OP_TIMEOUT_MS", 0)


def _stalled_tick(b, conn):
    """One service tick with the progress clock zeroed, so a retry is due without sleeping."""
    if b._mission is not None:
        b._mission["last"] = 0
    b._service_missions(conn)


def test_h7_a_stalled_upload_retransmits_one_item_not_the_whole_mission(instant_mission_timeout):
    """Re-sending MISSION_COUNT restarts the autopilot at seq 0. MEASURED at 5 % loss on a
    3.4 kB/s link: a 40-item upload burned all three kickoffs and took 9.4 s."""
    b, conn = _bridge(), RecordingConn()
    _upload(b, conn)
    assert conn.mav.names() == ["mission_count_send"]

    for seq in range(4):                 # the autopilot works through seq 0..3, then goes quiet
        _request_item(b, conn, seq)
    assert b._mission["last_seq"] == 3
    conn.mav.sent.clear()

    _stalled_tick(b, conn)
    assert conn.mav.names() == ["mission_item_int_send"], "a lost frame restarted the whole upload"
    assert conn.mav.sent[0][1][2] == 3, "retransmitted the wrong sequence number"
    assert b._mission is not None and b._mission["count"] == 10


def test_h7_mission_count_is_still_resent_when_the_kickoff_went_unanswered(instant_mission_timeout):
    """With the kickoff unacknowledged there is no transfer in progress to resume."""
    b, conn = _bridge(), RecordingConn()
    _upload(b, conn)
    conn.mav.sent.clear()
    _stalled_tick(b, conn)
    assert conn.mav.names() == ["mission_count_send"]


def test_h7_upload_still_gives_up_eventually(instant_mission_timeout):
    """A vehicle that stops answering must produce a timeout ack, not an op pending forever."""
    acks: list = []
    b, conn = _bridge(), RecordingConn()
    b._loop = first_arg_loop(acks)
    _upload(b, conn)
    _request_item(b, conn, 0)
    for _ in range(bridgemod.MISSION_MAX_TRIES + 2):
        _stalled_tick(b, conn)
    assert b._mission is None
    assert acks and acks[-1]["text"] == "timeout" and acks[-1]["ok"] is False


def test_h7_a_restart_loop_cannot_run_forever(instant_mission_timeout):
    """`tries` resets on progress, and a restart at seq 0 counted as progress. MEASURED at 5 %
    loss: 39 restarts, no completion in 90 s and no timeout ever reported."""
    acks: list = []
    b, conn = _bridge(), RecordingConn()
    b._loop = first_arg_loop(acks)
    _upload(b, conn, n=10)

    for _ in range(200):                      # pre-fix this never terminates
        if b._mission is None:
            break
        b._mission["last_seq"] = None         # the restart threw progress away
        _stalled_tick(b, conn)
        _request_item(b, conn, 0)             # the restarted autopilot asks for seq 0: "progress"
    assert b._mission is None, "the upload neither completed nor failed"
    assert acks[-1]["ok"] is False
    assert acks[-1]["text"] == "timeout (restart loop)"
    kickoffs = len(conn.mav.of("mission_count_send"))
    assert kickoffs <= bridgemod.MISSION_MAX_TRIES + 1, kickoffs


# --- H8: every duration was computed from the wall clock --------------------

class SteppedClock:
    """A `time.time` that jumps, the way NTP does on a machine with no RTC."""

    def __init__(self, delta_s: float):
        self.delta_s = delta_s
        self.real = time.time

    def __call__(self):
        return self.real() + self.delta_s


def test_h8_a_wall_clock_step_cannot_make_a_dead_link_look_alive(ports, monkeypatch):
    """The hub is a Pi with no RTC. MEASURED pre-fix: a 1 h backward step gave
    `linkState="alive", dataAgeMs=-3600000` for an hour on a silent autopilot."""
    monkeypatch.setattr(bridgemod, "STALE_MS", 200)
    monkeypatch.setattr(bridgemod, "LOST_MS", 400)
    b, conn = _served(ports), RecordingConn()

    async def scenario(ws):
        b._on_mav(conn, _heartbeat())            # one frame, then silence
        got = await _recv_telemetry(ws, lambda g: g.get("linkState") == "alive")
        assert got is not None, "never reported alive"

        monkeypatch.setattr(time, "time", SteppedClock(-3600.0))
        await asyncio.sleep(0.8)                 # real time well past LOST_MS
        seen = await _telemetry_frames(ws, 20)
        assert seen, "no frames after the step"
        for f in seen:
            assert f["dataAgeMs"] is None or f["dataAgeMs"] >= 0, \
                f"negative data age: {f['dataAgeMs']}"
        assert seen[-1]["linkState"] == "lost", \
            f"a dead link reported {seen[-1]['linkState']!r} after a backward clock step"
        assert seen[-1]["connected"] is False

    run_ws(b, ports, scenario)


def test_h8_a_wall_clock_step_does_not_expire_in_flight_commands(monkeypatch):
    """MEASURED pre-fix: one step, either sign, cost one spurious COMMAND_LONG retransmit;
    a retry budget is real seconds, not clock seconds."""
    acks: list = []
    b, conn = _bridge(), RecordingConn()
    b._loop = first_arg_loop(acks)
    _command(b, conn)
    assert len(conn.mav.of("command_long_send")) == 1

    monkeypatch.setattr(time, "time", SteppedClock(3600.0))
    for _ in range(5):
        b._service_commands(conn)
    assert acks == [], f"a clock step expired a live command: {acks}"
    assert "c1" in b._pending
    assert len(conn.mav.of("command_long_send")) == 1


def test_h8_mission_and_param_retries_are_also_real_seconds(monkeypatch):
    """A clock step must not spend a retry on the param and mission paths either."""
    b, conn = _bridge(), RecordingConn()
    _upload(b, conn, n=5)
    _param_set(b)
    b._service_params(conn)
    assert "FW_AIRSPD_TRIM" in b._param_set_pending
    baseline = len(conn.mav.sent)

    monkeypatch.setattr(time, "time", SteppedClock(86400.0))   # a full day
    for _ in range(5):
        b._service_missions(conn)
        b._service_params(conn)
    assert len(conn.mav.sent) == baseline, \
        f"a clock step cost {len(conn.mav.sent) - baseline} spurious retransmit(s)"
    assert b._mission is not None and "FW_AIRSPD_TRIM" in b._param_set_pending


def test_h8_frame_carries_a_wall_timestamp_and_a_monotone_one(ports, monkeypatch):
    """`t` stays the wall clock (the contract); `upMs` is the one a client should difference."""
    # The origin is gs's import time: without this the < 60 s check failed once the suite ran 60 s.
    monkeypatch.setattr(bridgemod, "_MONO_ORIGIN_MS", bridgemod._mono_ms())

    async def scenario(ws):
        frames = await _telemetry_frames(ws, 12)
        assert len(frames) >= 4
        wall_now = int(time.time() * 1000)
        assert abs(frames[-1]["t"] - wall_now) < 5000, "`t` is not a wall clock"
        ups = [f["upMs"] for f in frames]
        assert ups == sorted(ups), f"upMs is not monotone: {ups}"
        assert ups[0] < 60_000, "upMs should be ms since the daemon started"

    run_ws(_served(ports), ports, scenario)


def test_h8b_a_zero_watermark_still_means_long_ago():
    """0 is the "never happened" sentinel; measured from daemon start `now - 0` is only the
    uptime, so for the first second nothing was sent: no heartbeat, command or stream request."""
    assert bridgemod._mono_ms() >= bridgemod._MONO_ORIGIN_MS
    for timeout in (bridgemod.GCS_HEARTBEAT_MS, bridgemod.CMD_RETRY_MS,
                    bridgemod.PARAM_BATCH_MS, bridgemod.PARAM_SET_TIMEOUT_MS,
                    bridgemod.MISSION_OP_TIMEOUT_MS, bridgemod.PARAM_GAP_QUIET_MS,
                    bridgemod.PARAM_READ_RETRY_MS, bridgemod.PARAM_PACED_STALL_MS):
        assert bridgemod._mono_ms() - 0 >= timeout, timeout

    b, conn = _bridge(), RecordingConn()
    b._service_heartbeat(conn)
    assert conn.mav.names() == ["heartbeat_send"]

    conn.mav.sent.clear()
    _command(b, conn)
    assert conn.mav.names() == ["command_long_send"], "a command queued at startup was not sent"

    conn.mav.sent.clear()
    b._request_message(conn, 1, 1, bridgemod.MSG_WIND_COV)
    assert conn.mav.names() == ["command_long_send"], \
        "the startup stream request was throttled against a never-sent watermark"


# --- H13: gs forwarded a fence it could prove was not a fence ---------------

def _push_fence(b, conn, items):
    """Queue a fence_push and run one tick: the ack, or None if the upload started."""
    acks: list = []
    b._loop = first_arg_loop(acks)
    b._mission_queue.put({"kind": "push", "id": "f1", "items": items,
                          "mtype": bridgemod.MAV_MISSION_TYPE_FENCE,
                          "rtype": "fence", "ack_type": "fence_ack"})
    b._service_missions(conn)
    return acks[0] if acks else None


def _poly(n, kind="fence_inclusion", claim=None):
    return [{"kind": kind, "lat": 37.40 + i * 0.01, "lon": -122.20,
             **({"params": {"vertexCount": claim}} if claim is not None else {})}
            for i in range(n)]


@pytest.mark.parametrize("items,needles", [
    (_poly(1, claim=1), ("3", "vert")),         # two points bound no area
    (_poly(2, claim=2), ("3", "vert")),
    (_poly(3, claim=7), ("7", "3")),            # the client's count and the geometry disagree
    ([{"kind": "fence_circle_inclusion", "lat": 37.4, "lon": -122.2, "params": {"radius": 0}}],
     ("radius",)),
    ([{"kind": "fence_circle_inclusion", "lat": 37.4, "lon": -122.2, "params": {"radius": -5}}],
     ("radius",)),
])
def test_h13_what_is_provably_not_a_fence_is_refused_and_says_why(items, needles):
    """gs forwarded a 2-vertex "polygon" and the operator got `accepted`: told they have a
    geofence when they have nothing. A disagreeing count is refused too, not silently fixed."""
    b = _bridge()
    ack = _push_fence(b, RecordingConn(), items)
    assert ack is not None and ack["ok"] is False, f"accepted as a fence: {items}"
    assert all(n in ack["text"].lower() for n in needles), ack["text"]
    assert b._mission is None


@pytest.mark.parametrize("items,param1", [
    (_poly(4), [4.0] * 4),              # no vertexCount (an older console): pre-fix param1 was 0
    (_poly(3, "fence_inclusion") + _poly(4, "fence_exclusion"), [3.0] * 3 + [4.0] * 4),
])
def test_h13_vertex_count_is_derived_by_gs_per_polygon(items, param1):
    """gs is the authority on the wire: each contiguous same-kind run is one polygon and gets
    its own count, whatever the client supplied."""
    b = _bridge()
    ack = _push_fence(b, RecordingConn(), items)
    assert ack is None, f"a valid fence was rejected: {ack}"
    assert b._mission is not None
    assert [f["param1"] for f in b._mission["items"]] == param1


def test_h13_a_valid_fence_and_a_mission_are_both_unaffected():
    """The guard is fence-shaped: a 1-item mission with no vertexCount is perfectly legal."""
    b, conn = _bridge(), RecordingConn()
    ack = _push_fence(b, conn, _poly(3, claim=3))
    assert ack is None and b._mission is not None
    b._mission = None
    acks: list = []
    b._loop = first_arg_loop(acks)
    _upload(b, conn, n=1)
    assert acks == [] and b._mission is not None, "a 1-item mission was rejected"


# --- H14: a param refresh starved the commands on a narrow link ------------

def _paced_refresh():
    """A refresh started on the radio: (bridge, conn, events), the bootstrap read already sent."""
    b, events = captured_bridge(mavlink_endpoint=RADIO)
    conn = RecordingConn()
    _refresh(b, conn)
    return b, conn, events


def _answer(b, conn, idx, count):
    b._on_mav_protocol(conn, bridgemod._mono_ms(), "PARAM_VALUE", _param_value(idx, count))


def _paced_reads(b, conn, ticks):
    """The indices asked for over `ticks` service ticks, each made eligible without sleeping."""
    asked: list[int] = []
    for _ in range(ticks):
        conn.mav.sent.clear()
        b._param_paced_at = 0
        b._service_params(conn)
        asked += [args[3] for args in conn.mav.of("param_request_read_send")]
    return asked


def test_h14_a_narrow_link_paces_the_param_fetch_instead_of_flooding():
    """PARAM_REQUEST_LIST is the whole 3.4 kB/s link for ten seconds. MEASURED: an `arm` one
    second into a refresh took 3.02 s and came back `timeout` on a healthy link."""
    b, conn, _ = _paced_refresh()
    assert "param_request_list_send" not in conn.mav.names(), \
        "flooded a telemetry radio with PARAM_REQUEST_LIST"
    assert conn.mav.names() == ["param_request_read_send"], conn.mav.names()
    assert conn.mav.sent[0][1][3] == 0, "the bootstrap read should be index 0"


@pytest.mark.parametrize("endpoint", [
    "udpin:0.0.0.0:14550", "tcp:127.0.0.1:5760", "serial:/dev/ttyACM0:921600"])
def test_h14_a_fat_pipe_still_uses_the_fast_path(endpoint):
    """SITL, HITL and PX4 over USB keep the one-message flood."""
    b, conn = _bridge(mavlink_endpoint=endpoint), RecordingConn()
    _refresh(b, conn)
    assert conn.mav.names() == ["param_request_list_send"], (endpoint, conn.mav.names())


def test_h14_paced_mode_learns_the_count_then_walks_the_indices(monkeypatch):
    monkeypatch.setattr(bridgemod, "PARAM_READ_RETRY_MS", 0)
    b, conn, _ = _paced_refresh()
    assert b._param_count == 0

    _answer(b, conn, 0, 12)                       # index 0 answers, carrying the total
    assert b._param_count == 12

    reads = _paced_reads(b, conn, 1)              # a bounded burst per tick
    assert reads, "paced mode stopped asking"
    assert len(reads) <= bridgemod.PARAM_READ_BURST, f"burst of {len(reads)}"
    assert 0 not in reads, "re-requested an index already received"
    assert all(1 <= i < 12 for i in reads), reads


def test_h14_paced_mode_completes_and_marks_done(monkeypatch):
    monkeypatch.setattr(bridgemod, "PARAM_READ_RETRY_MS", 0)
    b, conn, events = _paced_refresh()
    for idx in range(6):
        _answer(b, conn, idx, 6)
        b._param_paced_at = 0
        b._service_params(conn)
    done = [e for e in events if e.get("type") == "param_progress" and e.get("done")]
    assert done, f"never emitted a done marker: {events}"
    assert done[-1]["received"] == 6 and done[-1].get("error") is None
    assert b._param_refresh_active is False
    values = [it["name"] for e in events if e.get("type") == "params" for it in e["items"]]
    assert len(values) == 6, values


def test_h14_paced_mode_gives_up_loudly_if_nothing_answers(monkeypatch):
    """A refresh with no answers fails with an error marker, not by polling the radio forever."""
    monkeypatch.setattr(bridgemod, "PARAM_PACED_STALL_MS", 0)
    b, conn, events = _paced_refresh()
    for _ in range(3):
        b._param_last_rx_ms = 0        # deterministic stall, no sleeping
        b._service_params(conn)
    err = [e for e in events if e.get("error")]
    assert err, f"polled forever instead of failing: {events}"
    assert err[-1]["error"] == "timeout"
    assert b._param_refresh_active is False


def test_h14_the_paced_walk_resumes_rather_than_rescanning(monkeypatch):
    """Rescanning ~1000 indices per received message to issue 8 reads was tens of thousands
    of checks a second on a Pi: consecutive ticks must ask for different, later indices."""
    monkeypatch.setattr(bridgemod, "PARAM_READ_RETRY_MS", 10_000)
    b, conn, _ = _paced_refresh()
    _answer(b, conn, 0, 60)
    asked = _paced_reads(b, conn, 5)
    assert len(asked) == len(set(asked)), f"re-asked an index already requested: {asked}"
    assert asked == sorted(asked), f"the walk did not move forward: {asked}"
    assert len(asked) >= 5 * 1, "the walk stopped making progress"
    assert b._param_next_idx > 1


def test_h14_the_paced_walk_wraps_to_retry_what_never_answered(monkeypatch):
    """Otherwise a single lost reply leaves the refresh one short forever."""
    monkeypatch.setattr(bridgemod, "PARAM_READ_RETRY_MS", 0)
    b, conn, _ = _paced_refresh()
    for idx in (0, 1, 3):              # 2 never replies
        _answer(b, conn, idx, 4)
    asked = _paced_reads(b, conn, 6)
    assert asked, "stopped asking entirely"
    assert set(asked) == {2}, f"asked for something other than the missing index: {set(asked)}"


def test_h14_param_read_rate_comes_from_the_budget():
    slow = bridgemod.param_read_hz(3456)        # 57600 SiK
    fast = bridgemod.param_read_hz(1_000_000)   # UDP
    assert 10 < slow < 60, slow
    assert fast > slow
    pv = bridgemod.message_bytes(m.MAVLINK_MSG_ID_PARAM_VALUE)
    assert slow * pv <= 3456 * bridgemod.PARAM_LINK_SHARE + 1      # most of the link left alone


def test_h14_a_pinned_link_budget_survives_a_reopen(monkeypatch):
    """mavlink-router in front of a radio looks like UDP; the pin is the operator correcting
    that, and a reopen must not discard it."""
    monkeypatch.setattr(bridgemod, "open_connection", lambda *a, **k: RecordingConn())
    b = Bridge(mavlink_endpoint="udpin:0.0.0.0:14550", budget_bps=3456)
    assert b.link_budget_bps == 3456
    b._open_with_retry()
    assert b.link_budget_bps == 3456, "a reopen threw the pin away"
    conn = RecordingConn()
    _refresh(b, conn)
    assert "param_request_list_send" not in conn.mav.names()
    b._request_message(conn, 1, 1, bridgemod.MSG_ACTUATOR_OUTPUT_STATUS)    # stream rates follow too
    hz = 1e6 / conn.mav.of("command_long_send")[0][5]
    assert hz <= 5.0, hz


# --- H16: a PX4 reboot was silent, and left stale state on screen ----------

def _rebooted_bridge():
    b, conn, events = _tracked(mavlink_endpoint=RADIO)
    b._on_mav(conn, _gpi(600_000))        # ten minutes of uptime
    return b, conn, events


def _reboot(b, conn):
    b._on_mav(conn, _gpi(120))            # uptime restarts


def test_h16_a_vehicle_reboot_is_announced():
    """Every bench restart and flash: the backward uptime jump was tolerated but nothing was
    told, so a console went on showing pre-reboot state."""
    b, conn, events = _rebooted_bridge()
    _reboot(b, conn)
    reboots = _reboots(events)
    assert reboots, f"a reboot went unannounced: {[e.get('type') for e in events]}"
    assert reboots[0]["bootMs"] == 120
    b._on_mav(conn, _gpi(400))            # still tracked: a reboot is not a lost link
    assert b.latest["bootMs"] == 400


def test_h16_a_reboot_does_not_fire_on_ordinary_forward_time():
    b, conn, events = _rebooted_bridge()
    for boot in (600_100, 600_200, 700_000, 1_000_000):
        b._on_mav(conn, _gpi(boot))
    assert not _reboots(events)


def test_h16_in_flight_work_is_abandoned_with_the_real_reason():
    """Left alone each handshake reports `timeout`, which says the link is bad when the truth
    is that the vehicle rebooted: a different problem with a different action."""
    b, conn, events = _rebooted_bridge()
    _command(b, conn)
    b._param_queue.put({"kind": "refresh"})
    _param_set(b)
    b._service_params(conn)
    _upload(b, conn, n=4)
    assert b._pending and b._param_refresh_active and b._param_set_pending and b._mission

    _reboot(b, conn)

    assert b._pending == {}, "a command stayed pending against a vehicle that rebooted"
    assert b._param_refresh_active is False
    assert b._param_set_pending == {}
    assert b._mission is None

    texts = [e.get("text") or e.get("error") for e in events]
    assert texts.count("vehicle rebooted") >= 4, texts
    assert "timeout" not in texts, "reported a timeout for a reboot"
    reboot = _reboots(events)[0]
    assert "command" in reboot["aborted"]
    assert "param refresh" in reboot["aborted"]
    assert "mission upload" in reboot["aborted"]


def test_h16_the_extra_streams_are_re_requested_after_a_reboot():
    """The new instance never saw our SET_MESSAGE_INTERVALs: the throttle has to be cleared
    or the actuator and wind streams never come back."""
    b, conn, _ = _rebooted_bridge()
    b._request_message(conn, 1, 1, bridgemod.MSG_WIND_COV)
    assert bridgemod.MSG_WIND_COV in b._last_req_at
    conn.mav.sent.clear()
    b._request_message(conn, 1, 1, bridgemod.MSG_WIND_COV)
    assert conn.mav.sent == [], "the per-message throttle is not working"

    _reboot(b, conn)
    conn.mav.sent.clear()
    b._request_message(conn, 1, 1, bridgemod.MSG_WIND_COV)
    assert conn.mav.names() == ["command_long_send"], \
        "the stream request stayed throttled across a reboot"


# --- H17: the vehicle's uptime counter wraps on a long flight --------------

def test_h17_a_uptime_wrap_is_not_a_reboot():
    """time_boot_ms wraps at 49.7 days, a flight event for a solar aircraft: read as a reboot
    it abandons every handshake and tells the console to discard its param cache."""
    b, conn, events = _tracked()
    b._on_mav(conn, _gpi(BOOT_WRAP - 20, lat=374000000))
    assert b.latest["bootMs"] == BOOT_WRAP - 20
    b._on_mav(conn, _gpi(30, lat=374100000))        # wrapped

    assert not _reboots(events), "an uptime wrap was reported as a reboot"
    assert b.latest["bootMs"] == 30                 # the frame is still taken: it is flying
    assert b.latest["lat"] == pytest.approx(37.41)


def test_h17_a_wrap_does_not_abandon_in_flight_work():
    b, conn, _ = _tracked()
    b._on_mav(conn, _gpi(BOOT_WRAP - 20))
    _command(b, conn)
    _upload(b, conn, n=3)

    b._on_mav(conn, _gpi(30))
    assert "c1" in b._pending, "a wrap cancelled a live command"
    assert b._mission is not None, "a wrap cancelled a live mission upload"


# --- H18: does a long-lived daemon accumulate? ------------------------------

def test_h18_per_session_bookkeeping_stays_bounded(monkeypatch):
    """Flights are measured in days: every per-command / param / mission registry must come
    back to empty, driven here with 400 rounds of churn."""
    monkeypatch.setattr(bridgemod, "CMD_RETRY_MS", 0)
    monkeypatch.setattr(bridgemod, "MISSION_OP_TIMEOUT_MS", 0)
    monkeypatch.setattr(bridgemod, "PARAM_SET_TIMEOUT_MS", 0)
    b, conn, _ = _tracked()

    for i in range(400):
        _command(b, conn, f"c{i}")                                  # answered
        b._on_mav_protocol(conn, bridgemod._mono_ms(), "COMMAND_ACK",
                           _msg("COMMAND_ACK", command=ARM, result=m.MAV_RESULT_ACCEPTED))
        b._cmd_queue.put({"id": f"x{i}", "mav_cmd": m.MAV_CMD_NAV_LAND, "params": [0] * 7})
        for _ in range(bridgemod.CMD_MAX_TRIES + 1):                # never answered: expires
            b._service_commands(conn)
        _param_set(b, f"p{i}", value=float(i))                      # echoed
        b._service_params(conn)
        b._on_mav_protocol(conn, bridgemod._mono_ms(), "PARAM_VALUE",
                           _param_value(65535, 1, "FW_AIRSPD_TRIM", float(i)))
        _param_set(b, f"q{i}", "MIS_TAKEOFF_ALT", float(i))         # never echoed
        for _ in range(bridgemod.PARAM_SET_MAX_TRIES + 1):
            b._service_params(conn)
        _upload(b, conn, n=3)                                       # times out
        for _ in range(bridgemod.MISSION_MAX_TRIES + 2):
            _stalled_tick(b, conn)
        b._on_mav(conn, _gpi(1000 + i * 100))                       # exercises `latest` too

    assert b._pending == {}, f"{len(b._pending)} commands left pending"
    assert b._param_set_pending == {}, f"{len(b._param_set_pending)} param sets left"
    assert b._mission is None
    # A partial batch awaiting its flush is bounded by the batch size, not a leak.
    assert len(b._param_batch) <= bridgemod.PARAM_BATCH_MAX, len(b._param_batch)
    assert len(b._last_req_at) <= 8, b._last_req_at
    assert len(b._param_req_at) <= 1024, len(b._param_req_at)
    assert len(b.latest) < 80, sorted(b.latest)     # fixed telemetry fields, not an accumulator


def test_h18_a_client_that_vanishes_does_not_leak_its_ack_route(monkeypatch):
    """A tab that closes mid-command (a phone sleeping on the hub's WiFi, constantly) must
    not leave its `_pending_clients` entry behind."""
    monkeypatch.setattr(bridgemod, "CMD_RETRY_MS", 0)
    b, sink = captured_bridge()
    conn = RecordingConn()

    class DeadWS:
        async def send(self, _payload):
            raise ConnectionError("tab closed")

    for i in range(200):
        b._pending_clients[f"c{i}"] = DeadWS()
        b._cmd_queue.put({"id": f"c{i}", "mav_cmd": m.MAV_CMD_NAV_LAND, "params": [0] * 7})
        for _ in range(bridgemod.CMD_MAX_TRIES + 1):
            b._service_commands(conn)
    assert b._pending == {}                 # every one resolved, as a timeout
    assert len(b._pending_clients) == 200

    async def drain():                      # the real delivery: the send fails, the route must go
        for event in sink:
            await b._deliver_ack(event)
    asyncio.run(drain())
    assert b._pending_clients == {}, \
        f"{len(b._pending_clients)} ack routes left behind by closed tabs"


# --- H19: a stopped stream kept being redrawn as a live reading ------------

def test_h19_each_message_group_carries_its_own_age(ports):
    """A stream that stops leaves its last value in every frame, indistinguishable from a
    live one: an airspeed failure left the last wind ever seen shown as the current wind."""
    b, conn = _served(ports), RecordingConn()
    b._vehicle = (1, 1)

    async def scenario(ws):
        b._on_mav(conn, _msg("WIND_COV", wind_x=3.0, wind_y=1.0, wind_z=0.1,
                             var_horiz=0.08, var_vert=0.05))
        b._on_mav(conn, _gpi(1000))
        got = await _recv_telemetry(ws, lambda g: "ages" in g)
        assert got is not None, "no frame carried per-group ages"
        assert set(got["ages"]) >= {"wind", "position"}, got["ages"]
        assert got["ages"]["wind"] < 2000
        first_wind_age = got["ages"]["wind"]

        await asyncio.sleep(0.6)
        for boot in (1100, 1200, 1300):          # position only: a live link, one dead stream
            b._on_mav(conn, _gpi(boot))
        later = await _recv_telemetry(
            ws, lambda g: g.get("ages", {}).get("position", 9e9) < 400
            and g.get("ages", {}).get("wind", 0) > first_wind_age + 400)
        assert later is not None, "the wind age never grew while position stayed fresh"
        # The value is still there (gs invents no gap) but is now explicitly old.
        assert later["windSpeed"] == pytest.approx(math.hypot(3.0, 1.0))
        assert later["linkState"] == "alive"
        assert later["dataAgeMs"] < 1000, "the LINK is fine; only one stream stopped"

    run_ws(b, ports, scenario)


def test_h19_a_group_never_seen_is_absent_not_zero(ports):
    """"No wind estimate yet" and "one from four minutes ago" must be distinguishable."""
    b, conn = _served(ports), RecordingConn()
    b._vehicle = (1, 1)

    async def scenario(ws):
        b._on_mav(conn, _gpi(1000))
        got = await _recv_telemetry(ws, lambda g: "ages" in g)
        assert got is not None
        assert "position" in got["ages"]
        assert "wind" not in got["ages"], "reported an age for a stream never seen"
        assert "gps" not in got["ages"]

    run_ws(b, ports, scenario)


def test_h19_ages_reset_when_the_link_is_reopened():
    """A reopen may be a different aircraft (H5), whose streams have their own history."""
    b, conn = _bridge(), RecordingConn()
    b._vehicle = (1, 1)
    b._on_mav(conn, _msg("GPS_RAW_INT", fix_type=3, satellites_visible=14))
    assert "gps" in b._src_at
    b._on_reopen()
    assert b._src_at == {}


# --- H20: "Take command" could not take command ----------------------------

def test_h20_a_second_console_can_take_command_when_it_says_it_is_doing_that(ports):
    """A phone in a pocket with the page open held command forever, and "Take command" re-sent
    a plain claim gs refused. A plain claim still must not steal; an explicit takeover does."""
    b = _served(ports)

    async def scenario(a, c):
        assert (await claim(a, "a1"))["ok"] is True

        refused = await claim(c, "c1")
        assert refused["ok"] is False and refused["text"] == "not commander"

        took = await claim(c, "c2", force=True)
        assert took is not None and took["ok"] is True, f"takeover refused: {took}"
        assert b._commander is not None

        # The console that lost it is told, so its UI can grey out.
        notice = await recv_until(a, lambda x: x.get("type") == "commander", tries=40, timeout=1.0)
        assert notice is not None, "the displaced console was never told"
        assert notice["held"] is False

    _two_consoles(b, ports, scenario)


def test_h20_a_takeover_makes_the_new_console_the_one_that_can_command(ports):
    """Authority has to actually move, not just be reported as moved."""
    b = _served(ports)

    async def scenario(a, c):
        await claim(a, "a1")
        await claim(c, "c1", force=True)
        await send(a, type="command", id="x1", name="rtl")
        got = await ack_for(a, "x1", "ack", tries=40, timeout=1.0)
        assert got["ok"] is False and got["text"] == "not commander"
        await send(c, type="command", id="y1", name="rtl")
        await asyncio.sleep(0.2)
        assert "y1" in b._pending_clients

    _two_consoles(b, ports, scenario)


def test_h20_a_plain_claim_still_never_steals_authority(ports):
    """A page loading must not take command from someone who is flying."""
    async def scenario(a):
        await claim(a, "a1")
        for i in range(3):
            async with websockets.connect(ws_url(ports)) as other:
                got = await claim(other, f"o{i}")
                assert got["ok"] is False, "a plain claim stole command authority"
        assert (await claim(a, "a2"))["ok"] is True        # the original still holds it

    run_ws(_served(ports), ports, scenario)


# --- H21: the relay uplink on a flaky field hotspot ------------------------

def test_h21_the_flight_start_does_not_move_on_every_reconnect():
    """`flight` is re-announced and retained per reconnect: stamping `startedAt` at connect
    told a viewer three hours in that the flight began seconds ago."""
    p = RelayPublisher(url="wss://example/publish", token="t", flight_id="coyote-hill")
    first = p.started_at_ms
    time.sleep(0.05)
    assert p.started_at_ms == first, "the flight start moved without a new flight"
    assert abs(first - int(time.time() * 1000)) < 5000     # a wall-clock epoch a viewer displays


def test_h21_the_uplink_stays_bounded_while_it_is_down():
    """A field hotspot can be down for hours. MEASURED with 5000 frames + 5000 events offered:
    one telemetry slot (latest wins) and the event queue at its cap, dropping oldest."""
    async def scenario():
        p = RelayPublisher(url="wss://example/publish", token="t", hz=5.0)
        p._loop = asyncio.get_running_loop()
        p._wake = asyncio.Event()
        for i in range(5000):
            p._enqueue(dumps({"type": "telemetry", "i": i}), "telemetry")
            p._enqueue(dumps({"type": "statustext", "i": i}), "statustext")
        assert len(p._latest) == 1, p._latest.keys()
        assert len(p._events) == EVENT_QUEUE_MAX, len(p._events)
        assert json.loads(p._latest["telemetry"])["i"] == 4999      # the newest frame is kept
        assert json.loads(p._events[-1])["i"] == 4999               # and the newest events
        assert p.dropped > 9000

    asyncio.run(scenario())


def test_h21_offer_never_raises_even_before_the_loop_exists():
    """`offer` runs on the mav thread and the broadcast loop every frame: it must never raise
    into either, before the uplink task starts or during shutdown."""
    p = RelayPublisher(url="wss://example/publish", token="t")
    assert p._loop is None
    p.offer(dumps({"type": "telemetry"}), "telemetry")   # must be a no-op

    class ClosedLoop:
        def call_soon_threadsafe(self, *a):
            raise RuntimeError("Event loop is closed")
    p._loop = ClosedLoop()
    p.offer(dumps({"type": "telemetry"}), "telemetry")   # must be swallowed


# --- H22: stream control was not an authority-gated write ------------------

def test_h22_stream_control_is_commander_only(ports):
    """`stream` sends SET_MESSAGE_INTERVAL: it changes what the vehicle transmits for everyone
    out of a finite link budget, and any phone on the hub's WiFi could do it."""
    b = _served(ports)

    async def scenario(a, c):
        assert (await claim(a, "a1"))["ok"] is True

        await send(c, type="stream", id="s1", msgId=bridgemod.MSG_ACTUATOR_OUTPUT_STATUS, hz=25)
        got = await ack_for(c, "s1", "ack", tries=40, timeout=1.0)
        assert got is not None, "a refused stream request said nothing"
        assert got["ok"] is False and got["text"] == "not commander"
        await asyncio.sleep(0.2)
        assert b._misc_queue.empty(), "a non-commander's stream request was queued"

        await send(a, type="stream", msgId=bridgemod.MSG_ACTUATOR_OUTPUT_STATUS, hz=5)
        await asyncio.sleep(0.2)
        assert not b._misc_queue.empty(), "the commander's stream request was dropped"

    _two_consoles(b, ports, scenario)


def test_h22_param_refresh_stays_open_to_any_client(ports):
    """A refresh is a read, deduped and paced (H14): pinned so it is not tightened by reflex
    along with `stream`."""
    b = _served(ports)

    async def scenario(a, c):
        await claim(a, "a1")
        await send(c, type="param_refresh")
        await asyncio.sleep(0.2)
        assert not b._param_queue.empty(), "a viewer's param refresh was refused"

    _two_consoles(b, ports, scenario)


def test_h23_an_id_less_param_set_is_not_filed_under_none():
    """Filed under the key `None`, two clients' id-less param_sets would cross-deliver each
    other's verdicts."""
    b = _bridge()

    async def scenario():
        b._loop = asyncio.get_running_loop()
        ws = object()
        b._commander = ws
        await b._on_ws_message(ws, json.dumps({"type": "param_set", "name": "FW_AIRSPD_TRIM",
                                               "value": 15.0, "ptype": 9}))
        assert None not in b._pending_clients, "filed an ack route under None"
        await b._on_ws_message(ws, json.dumps({"type": "param_set", "id": "p1",
                                               "name": "FW_AIRSPD_TRIM",
                                               "value": 16.0, "ptype": 9}))
        assert b._pending_clients.get("p1") is ws

    asyncio.run(scenario())


# --- H24: a reboot inside 5 s of the last report froze the aircraft --------

def _boot_run(boots):
    """Feed a sequence of GLOBAL_POSITION_INT uptimes: (bridge, events)."""
    b, conn, events = _tracked()
    for i, boot in enumerate(boots):
        b._on_mav(conn, _gpi(boot, lat=374000000 + i))
    return b, events


def test_h24_a_reboot_within_five_seconds_of_the_last_report_is_not_dropped():
    """Up 1.6 s then restarting at 0.2 s is a gap under REBOOT_GAP_MS: every post-reboot frame
    was dropped as reordered and the position froze while heartbeats kept the link green."""
    b, events = _boot_run([800, 1200, 1600, 200, 400, 600])
    assert b.latest["bootMs"] == 600, \
        f"position froze after the reboot (bootMs stuck at {b.latest['bootMs']})"
    assert b._last_pos_boot_ms == 600
    # No reboot EVENT, deliberately: below BOOT_REBOOT_MIN_UPTIME_MS a backward jump cannot
    # be told from jitter, and announcing it is what produced the reboot storm (H27b).
    assert _reboots(events) == [], "announced a reboot it cannot distinguish from jitter"


@pytest.mark.parametrize("boots,reboots,last", [
    ([1000, 1200, 1400, 1300, 1600], 0, 1600),               # H24: a reordered frame is dropped
    ([2000, 1800, 1900, 1850, 2100], 0, 2100),               # H24: nor do reorders accumulate
    ([3000, 3200, 100, 3400, 3600], 0, 3600),                # H24: one low frame is a glitch
    ([600_000, 200], 1, 200),                                # H24/H27: unambiguous on the first frame
    ([200, 600, 200, 400, 800, 400, 600, 1000], 0, None),    # H27b: sub-second jitter (e2e MEASURED)
    ([BOOT_WRAP // 2, 30], "some", None),                    # H17: 25 days up, restarted not wrapped
    ([5800, 6000, 200, 400, 600], "some", None),             # H27b: up 6 s, then the ambiguous window
])
def test_a_reboot_is_told_from_reordering_jitter_and_a_wrap(boots, reboots, last):
    """A late frame must not drag the position back or read as a reboot; a real reboot after
    a real uptime must still be caught, once, without the shared-sysid diagnosis."""
    b, events = _boot_run(boots)
    if reboots == "some":
        assert _reboots(events), f"missed a reboot in {boots}"
    else:
        assert len(_reboots(events)) == reboots, f"{boots} gave {_reboots(events)}"
    assert not _shared_sysid(events)
    if last is not None:
        assert b.latest["bootMs"] == last


# --- H25: a flight command gs could prove was malformed went on the wire ---

@pytest.mark.parametrize("name,args", [
    ("reposition", {}),                                      # no coordinates at all
    ("reposition", {"lat": 37.4}),                           # a latitude and no longitude
    ("reposition", {"lat": 37.4, "lon": float("nan")}),      # an explicit NaN longitude
    ("reposition", {"lat": 200.0, "lon": -122.1}),           # a latitude off the planet
    ("reposition", {"lat": 37.4, "lon": -400.0}),            # a longitude off the planet
    ("takeoff", {"alt": 0}),                                 # a takeoff into the ground
    ("takeoff", {"alt": -50}),
    ("takeoff", {"alt": float("nan")}),
    ("takeoff", {"alt": float("inf")}),
])
def test_h25_a_command_gs_can_prove_malformed_is_refused(name, args):
    """An omitted or non-finite coordinate went out as a NaN position: gs is the last thing
    between a malformed request and the vehicle."""
    with pytest.raises(ValueError):
        bridgemod.build_command(name, args)


def test_h25_reposition_without_an_altitude_is_fine():
    """NaN altitude means "keep the current one", a real and useful request."""
    _, params = bridgemod.build_command("reposition", {"lat": 37.4, "lon": -122.1})
    assert params[4] == pytest.approx(37.4) and params[5] == pytest.approx(-122.1)
    assert math.isnan(params[6])


@pytest.mark.parametrize("args,alt", [({}, 30.0), ({"alt": 120}, 120.0)])
def test_h25_an_ordinary_takeoff_still_works(args, alt):
    _, params = bridgemod.build_command("takeoff", args)
    assert params[6] == pytest.approx(alt)


def test_h25_a_refusal_reaches_the_client_as_an_ack():
    """It comes back as a `not ok` ack under the command's own id: the operator clicked something."""
    b = _bridge()

    async def scenario():
        b._loop = asyncio.get_running_loop()
        sent = []

        class WS:
            async def send(self, payload):
                sent.append(json.loads(payload))
        ws = WS()
        b._commander = ws
        await b._on_ws_message(ws, json.dumps({"type": "command", "id": "r1",
                                               "name": "reposition", "args": {}}))
        assert sent and sent[-1]["type"] == "ack" and sent[-1]["id"] == "r1"
        assert sent[-1]["ok"] is False
        assert "lat" in sent[-1]["text"]
        assert b._cmd_queue.empty(), "a malformed command still reached the mav thread"

    asyncio.run(scenario())


# --- status: ask the daemon what it decided --------------------------------

def test_status_reports_the_declared_link_and_what_gs_found_on_it():
    """The field question is "what is gs doing?": the endpoint it was told, the budget that
    follows from it, and the vehicle it actually locked onto."""
    b, conn = _bridge(mavlink_endpoint=RADIO), RecordingConn()
    assert b.link_budget_bps == 3456
    b._vehicle = (7, 1)                               # a non-default sysid, and a frame from it
    b._on_mav(conn, _gpi(600_000, src=(7, 1)))

    st = b.status()
    assert st["type"] == "status"
    assert st["endpoint"] == RADIO
    assert st["linkBudgetBps"] == 3456
    assert st["paramFetch"] == "paced", "a radio must report the paced strategy"
    assert st["vehicle"] == [7, 1]
    assert st["linkState"] == "alive"
    assert st["bootMs"] == 600_000
    assert "position" in st["streamAges"]
    assert st["version"]


def test_status_surfaces_the_failures_that_are_survivable_by_design():
    """Reopens and handler errors are recovered from silently, which is why they need surfacing."""
    b = _bridge()
    b.link_reopens = 41
    b.handler_errors = 3
    st = b.status()
    assert st["linkReopens"] == 41
    assert st["handlerErrors"] == 3


def test_status_reports_work_in_flight_without_disturbing_it():
    b, conn, _ = _tracked()
    b._vehicle = None
    _command(b, conn)
    _upload(b, conn, n=3)
    _refresh(b, conn)

    before = (dict(b._pending), b._mission["op"], b._param_refresh_active)
    st = b.status()
    assert st["pendingCommands"] == 1
    assert st["missionOp"] == {"op": "upload", "plane": "mission"}
    assert st["paramRefresh"] is not None
    # Asking is not an operation: nothing reported may be consumed by reporting it.
    assert (dict(b._pending), b._mission["op"], b._param_refresh_active) == before


def test_status_is_read_only_and_open_to_any_client(ports):
    """A viewer must not need command authority to diagnose a link."""
    async def scenario(a, c):
        await claim(a, "a1")              # a holds command
        await send(c, type="status")
        st = await recv_until(c, lambda x: x.get("type") == "status", tries=40, timeout=1.0)
        assert st is not None, "a non-commander could not ask for status"
        assert st["commanderHeld"] is True
        assert st["clients"] == 2

    _two_consoles(_served(ports), ports, scenario)


def test_status_allocates_no_state_of_its_own():
    """Asking repeatedly cannot grow the daemon or drift from the behaviour it describes."""
    b = _bridge()
    attrs_before = set(vars(b))
    for _ in range(50):
        b.status()
    assert set(vars(b)) == attrs_before


# --- tightness: state that exists and means nothing ------------------------

def test_no_instance_attribute_is_written_but_never_read():
    """Source inspection on purpose: `_json_target_at` and `_param_gap_requested` were written
    and never read, state the next reader assumes matters."""
    src = open(bridgemod.__file__).read()
    init = src[src.index("    def __init__("):src.index("    # --- MAVLink ingest")]
    attrs = sorted(set(re.findall(r"self\.(_?[a-zA-Z][a-zA-Z0-9_]*)\s*[:=]", init)))
    assert len(attrs) > 30, "the __init__ slice stopped matching; fix this test"

    unread = []
    for a in attrs:
        uses = re.findall(rf"self\.{a}\b(\s*[-+]?=)?", src)
        reads = sum(1 for u in uses if not u.strip().endswith("="))
        if reads == 0:
            unread.append(a)
    assert unread == [], (
        f"written but never read: {unread}. Either something reads it and this "
        f"test is wrong, or it is dead and should go.")


# --- status from a terminal: a field hub has ssh, not a browser ------------

def test_status_cli_reads_a_running_daemon(ports, capsys):
    """The same WS verb the console uses, asked from a shell: a diagnostic on a second code
    path can disagree with the UI."""
    b, conn = _served(ports, mavlink_endpoint=RADIO), RecordingConn()
    b._vehicle = (1, 1)
    b._on_mav(conn, _gpi(600_000))
    b.link_reopens = 2

    ready = threading.Event()

    async def serve():
        task = asyncio.ensure_future(b._serve())
        await asyncio.sleep(0.4)
        ready.set()
        await asyncio.sleep(4)
        task.cancel()

    threading.Thread(target=lambda: asyncio.run(serve()), daemon=True).start()
    assert ready.wait(5)

    rc = print_status("0.0.0.0", ports["ws"])     # a bind address, dialled as localhost
    out = capsys.readouterr().out
    assert rc == 0, out
    assert RADIO in out
    assert "3456 B/s" in out and "pinned" not in out.split("budget")[1][:40]
    assert "paced" in out                          # the strategy the budget implies
    assert "sysid 1 compid 1" in out               # the vehicle it locked onto
    assert "link reopens" in out and "2" in out
    assert "the link has been dropping" in out     # a nonzero count says so


def test_status_cli_fails_clearly_when_nothing_is_listening(capsys):
    """The likeliest field outcome is a daemon that is down or on another port: that has to
    read as a diagnosis, not a traceback."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sk:
        sk.bind(("127.0.0.1", 0))
        free = sk.getsockname()[1]
    rc = print_status("127.0.0.1", free)
    out = capsys.readouterr().out
    assert rc == 1
    assert "cannot reach a daemon" in out
    assert "--ws-port" in out, "say what to check next"


def test_status_cli_formats_a_relay_uplink_when_there_is_one(capsys):
    _print_status({"version": "0.1.0", "upMs": 9000, "endpoint": "udpin:0.0.0.0:14550",
                   "linkBudgetBps": 1000000,
                   "linkBudgetPinned": False, "paramFetch": "flood",
                   "linkState": "alive", "dataAgeMs": 40, "vehicle": [1, 1],
                   "streamAges": {}, "clients": 2, "commanderHeld": True,
                   "pendingCommands": 0, "pendingParamSets": 0,
                   "paramRefresh": None, "missionOp": None,
                   "linkReopens": 0, "handlerErrors": 0,
                   "relay": {"connected": True, "sent": 1200, "dropped": 3}})
    out = capsys.readouterr().out
    assert "relay uplink" in out and "1200 / 3" in out
    assert "udpin:0.0.0.0:14550   (declared" in out and "sysid 1 compid 1" in out
    assert "nothing" in out          # nothing in flight


# --- H26: PX4 over USB was budgeted as if it were a radio ------------------

@pytest.mark.parametrize("endpoint", [
    "/dev/tty.usbmodem14201",            # macOS
    "/dev/cu.usbmodem14201",
    "serial:/dev/ttyACM0:115200",        # Linux
    "serial:/dev/ttyACM1:57600",         # whatever number is set, it is a fiction
])
def test_h26_usb_cdc_acm_is_not_rate_limited_by_its_baud(endpoint):
    """CDC-ACM ignores the baud rate. MEASURED pre-fix: `/dev/tty.usbmodem14201` came out at
    3456 B/s, so the bench and HITL got 1.9 Hz actuator output and a paced param fetch."""
    budget = bridgemod.link_budget_bps(endpoint)
    assert budget == bridgemod.NET_BUDGET_BPS, f"{endpoint} budgeted at {budget}"
    hz = bridgemod.budgeted_hz(budget, bridgemod.MSG_ACTUATOR_OUTPUT_STATUS, 3)
    assert hz == bridgemod.REQUEST_HZ_MAX
    assert budget >= bridgemod.PARAM_PACED_BELOW_BPS, "would pace a USB param fetch"


@pytest.mark.parametrize("endpoint,rate", [
    (RADIO, 57600),                                    # FTDI/CP210x: a real UART
    ("serial:/dev/tty.usbserial-A104:57600", 57600),   # the same, on macOS
    ("/dev/ttyAMA0", bridgemod.DEFAULT_SERIAL_BAUD),   # the Pi's own UART pins
    ("/dev/ttyS0", bridgemod.DEFAULT_SERIAL_BAUD),
])
def test_h26_a_real_uart_is_still_budgeted(endpoint, rate):
    """The distinction is the device class: ttyUSB/usbserial and the Pi's ttyAMA/ttyS are real
    UARTs, and the hub's telemetry radio is wired to exactly those."""
    budget = bridgemod.link_budget_bps(endpoint)
    expected = (rate / 10.0) * bridgemod.SERIAL_GOODPUT_FRACTION
    assert budget == pytest.approx(expected)
    assert budget < bridgemod.PARAM_PACED_BELOW_BPS, "a radio must pace its params"


# --- H27/H28: two sources sharing a sysid drove a reboot storm --------------

def _storm(b, conn, rounds, peers=(None, None), clocks=None):
    """Interleave two ascending uptime clocks, as two sources on one sysid do."""
    clocks = clocks if clocks is not None else [95_000, 400]
    for _ in range(rounds):
        for i, peer in enumerate(peers):
            clocks[i] += 140
            if peer is not None:
                b._mav_peer = peer
            b._on_mav(conn, _gpi(clocks[i]))
    return clocks


@pytest.mark.parametrize("rounds", [40, 200])
def test_h27_two_sources_on_one_sysid_are_named_once_not_treated_as_reboots(rounds):
    """MEASURED pre-fix: two stand-ins at sysid 1, both clocks ascending, produced 40
    `vehicle_reboot` events from 80 frames, each aborting every in-flight handshake."""
    b, conn, events = _tracked()
    _storm(b, conn, rounds)
    assert len(_reboots(events)) <= bridgemod.REBOOT_STORM_MAX, \
        f"{len(_reboots(events))} reboot events from two ascending clocks"

    said = _shared_sysid(events)        # said once: at 25 Hz it would flush the status ring
    assert len(said) == 1, f"expected one diagnosis, got {len(said)}"
    assert "sysid 1" in said[0]["text"]
    assert said[0]["severity"] <= 3, "a misconfiguration this bad is not an info note"


def test_h27_a_storm_aborts_work_a_bounded_number_of_times():
    """The first backward jump is rightly acted on as a reboot; pre-fix every one of 40 frames
    aborted whatever was in flight, so nothing could ever complete."""
    b, conn, _ = _tracked()
    _command(b, conn)
    _upload(b, conn, n=3)
    clocks = _storm(b, conn, 40)

    # Re-queue after the storm has been recognised: from here on, work survives.
    _command(b, conn, "c2", m.MAV_CMD_NAV_LAND, [0] * 7)
    _upload(b, conn, n=3)
    assert b._storm_reported, "never recognised the clash"
    _storm(b, conn, 40, clocks=clocks)
    assert "c2" in b._pending, "still cancelling commands after recognising the clash"
    assert b._mission is not None, "still cancelling mission uploads"


def test_h28_the_storm_report_names_the_senders_it_blames():
    """"Look for a second autopilot" asserted a cause it had not checked; on UDP/TCP pymavlink
    reports the sender, so gs can say whether the frames came from one address or two."""
    b, conn, events = _tracked()
    _storm(b, conn, 12, peers=("127.0.0.1:41001", "127.0.0.1:52002"))

    assert b._storm_reported, "never recognised the clash"
    said = [e["text"] for e in _shared_sysid(events)]
    assert said, "the storm was never announced"
    assert "41001" in said[0] and "52002" in said[0], f"named neither sender: {said[0]}"
    assert "frames" in said[0], "no frame counts to weigh the two by"


def test_h28_one_sender_with_a_restarting_clock_is_not_blamed_on_two():
    """Pre-fix a single address whose clock keeps resetting printed "two sources appear to
    share sysid 1", pointing the operator away from the real fault."""
    b, conn, events = _tracked()
    b._mav_peer = "127.0.0.1:41001"
    boot = 95_000
    for _ in range(12):
        boot += 140
        b._on_mav(conn, _gpi(boot))
        b._on_mav(conn, _gpi(300))      # same peer, clock keeps resetting

    assert b._storm_reported
    said = _shared_sysid(events)[0]["text"]
    assert said.count("127.0.0.1") == 1, f"invented a second sender: {said}"
    assert "one address" in said, f"did not offer the single-sender reading: {said}"


def test_h28_a_serial_link_says_it_cannot_tell_rather_than_guessing():
    """A serial port has no peer address; naming one would be fiction."""
    b, conn, events = _tracked()
    b._mav_peer = None
    _storm(b, conn, 12)
    said = _shared_sysid(events)[0]["text"]
    assert "does not report peer addresses" in said, said
