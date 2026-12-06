"""Transport-chain robustness: the failure modes a field link actually hits.

Unit-level where possible (a fake connection drives the mav-thread service
functions directly), integration where the WS fan-out is the thing under test.
"""

from __future__ import annotations

import asyncio
import json
import math
import socket
import struct
import threading
import time

import pytest
import websockets

from gs import bridge as bridgemod
from gs.bridge import Bridge, dumps, param_decode, param_echo_matches, param_encode
from pymavlink import mavutil

from _helpers import TEST_MANIFEST  # noqa: E402
from _helpers import (MISSION_MODE, RecordingConn as FakeConn, bridge_with_loop as _bridge_with_loop,
                      heartbeat, msg as _msg, recv_until as _recv_until, run_served, run_ws,
                      send, send_json, ws_bridge, ws_url)

m = mavutil.mavlink
AUTO_LOITER = (4 << 16) | (3 << 24)
ARM = m.MAV_CMD_COMPONENT_ARM_DISARM


def rig(**kw):
    """A bridge with a captured loop, what it emitted, and a recording connection."""
    b, emitted = _bridge_with_loop(**kw)
    return b, emitted, FakeConn()


def emitted_by(emitted, fn: str) -> list:
    """The first argument of every hand-off to the bridge method `fn`."""
    return [a[0] for name, a in emitted if name == fn]


def broadcasts(emitted, kind: str | None = None) -> list[dict]:
    """Decoded `_do_broadcast` payloads (payload_json, kind), optionally of one kind."""
    return [json.loads(a[0]) for name, a in emitted
            if name == "_do_broadcast" and (kind is None or a[1] == kind)]


def command(b, conn, cid, mav_cmd, params=None):
    b._cmd_queue.put({"id": cid, "mav_cmd": mav_cmd, "params": params or [0] * 7})
    b._service_commands(conn)


def push(b, conn, *ids, mtype=0):
    for mid in ids:
        b._mission_queue.put({"kind": "push", "id": mid, "items": [{"kind": "rtl"}],
                              "mtype": mtype, "rtype": "mission", "ack_type": "mission_ack"})
    b._service_missions(conn)


def param_set(b, conn, sid, name, value, ptype=9):
    b._param_queue.put({"kind": "set", "id": sid, "name": name, "value": value, "ptype": ptype})
    b._service_params(conn)


def pvalue(name: bytes, value: float, index=65535, count=10, ptype=9):
    return _msg("PARAM_VALUE", param_id=name, param_value=value, param_type=ptype,
                param_index=index, param_count=count)


# --- JSON safety ------------------------------------------------------------

def feed_json(bridge, port, payload, key, tries=60, interval=0.05):
    """Resend a JSON frame until it lands: a datagram sent before `_json_loop` binds is dropped."""
    for _ in range(tries):
        send_json(port, payload)
        if key in bridge.latest:
            return
        time.sleep(interval)
    raise AssertionError(f"bridge never ingested {key!r} from the JSON feed")


def test_dumps_never_emits_nan():
    out = dumps({"alt": float("nan"), "v": float("inf"), "ok": 1.5, "nest": [float("-inf"), 2]})
    assert "NaN" not in out and "Infinity" not in out
    assert json.loads(out) == {"alt": None, "v": None, "ok": 1.5, "nest": [None, 2]}


def test_nan_from_json_feed_does_not_poison_frames(ports):
    """json.loads accepts `NaN`; one from the feed must not make every later frame unparseable."""
    bridge = ws_bridge(ports, loops=("json",))

    async def scenario(ws):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.sendto(json.dumps(TEST_MANIFEST).encode(), ("127.0.0.1", ports["json"]))
        s.sendto(b'{"genW": 37.4, "loadW": NaN}', ("127.0.0.1", ports["json"]))
        got = None
        for _ in range(30):
            got = json.loads(await asyncio.wait_for(ws.recv(), timeout=1.0))  # strict: raises on NaN
            if got.get("genW") == 37.4:
                break
        assert got is not None and got["genW"] == 37.4
        assert got["loadW"] is None

    run_ws(bridge, ports, scenario)


# --- command path -----------------------------------------------------------

def test_command_retries_then_times_out(monkeypatch):
    monkeypatch.setattr(bridgemod, "CMD_RETRY_MS", 0)
    b, emitted, conn = rig()
    b._cmd_queue.put({"id": "c1", "mav_cmd": ARM, "params": [1, 0, 0, 0, 0, 0, 0]})
    for _ in range(bridgemod.CMD_MAX_TRIES + 1):
        b._service_commands(conn)
    sends = conn.mav.of("command_long_send")
    assert len(sends) == bridgemod.CMD_MAX_TRIES
    # confirmation field increments per retry (MAVLink: 0, 1, 2 ...)
    assert [a[3] for a in sends] == list(range(bridgemod.CMD_MAX_TRIES))
    assert emitted[-1][1][0]["text"] == "timeout" and emitted[-1][1][0]["ok"] is False
    assert b._pending == {}


def test_command_in_progress_ack_extends_wait_without_resend(monkeypatch):
    monkeypatch.setattr(bridgemod, "CMD_RETRY_MS", 0)
    b, emitted, conn = rig()
    command(b, conn, "c1", m.MAV_CMD_NAV_TAKEOFF)
    assert len(conn.mav.sent) == 1
    b._on_mav(conn, _msg("COMMAND_ACK", command=m.MAV_CMD_NAV_TAKEOFF, result=m.MAV_RESULT_IN_PROGRESS))
    # An interim (final=False) notice goes out so the console re-arms its timeout.
    assert len(emitted) == 1 and emitted[0][1][0]["final"] is False
    for _ in range(5):
        b._service_commands(conn)
    assert len(conn.mav.sent) == 1  # and no retries while in progress
    b._on_mav(conn, _msg("COMMAND_ACK", command=m.MAV_CMD_NAV_TAKEOFF, result=m.MAV_RESULT_ACCEPTED))
    assert emitted[-1][1][0]["ok"] is True and emitted[-1][1][0]["result"] == 0
    assert b._pending == {}


def test_command_in_progress_eventually_times_out(monkeypatch):
    monkeypatch.setattr(bridgemod, "CMD_IN_PROGRESS_MS", 0)
    b, emitted, conn = rig()
    command(b, conn, "c1", m.MAV_CMD_NAV_LAND)
    b._on_mav(conn, _msg("COMMAND_ACK", command=m.MAV_CMD_NAV_LAND, result=m.MAV_RESULT_IN_PROGRESS))
    time.sleep(0.002)
    b._service_commands(conn)
    assert emitted[-1][1][0]["ok"] is False and "timeout" in emitted[-1][1][0]["text"]


def test_command_send_error_is_reported():
    b, emitted, conn = rig()

    def boom(*a):
        raise OSError("serial write failed")

    conn.mav.command_long_send = boom
    command(b, conn, "c1", 400)
    assert emitted[-1][1][0]["ok"] is False and "send error" in emitted[-1][1][0]["text"]
    assert b._pending == {}


# --- param path -------------------------------------------------------------

def test_param_refresh_gives_up_after_bounded_sweeps(monkeypatch):
    monkeypatch.setattr(bridgemod, "PARAM_GAP_QUIET_MS", 0)
    monkeypatch.setattr(bridgemod, "PARAM_GAP_MAX_SWEEPS", 2)
    b, emitted, conn = rig()
    b._param_queue.put({"kind": "refresh"})
    b._service_params(conn)
    b._on_mav(conn, pvalue(b"A", 1.0, index=0, count=3))     # one of three, then silence
    for _ in range(6):
        time.sleep(0.001)
        b._service_params(conn)
    assert b._param_refresh_active is False
    assert 0 < len(conn.mav.of("param_request_read_send")) <= 2 * 2  # bounded: ≤ sweeps × missing
    progress = broadcasts(emitted)
    done = [p for p in progress if p.get("type") == "param_progress" and p.get("done")]
    assert done and done[-1]["error"] == "timeout" and done[-1]["received"] == 1
    # The one value we did get was flushed before the done marker.
    types = [p["type"] for p in progress]
    assert "params" in types and types.index("params") < types.index("param_progress")


def test_param_values_are_batched(monkeypatch):
    b, emitted, conn = rig()
    n = bridgemod.PARAM_BATCH_MAX + 5
    for i in range(n):
        b._on_mav(conn, pvalue(f"P{i}".encode(), float(i), index=i, count=n))
    # Size-triggered flush happened once; the remainder waits for the timer.
    batches = [p for p in broadcasts(emitted) if p["type"] == "params"]
    assert len(batches) == 1 and len(batches[0]["items"]) == bridgemod.PARAM_BATCH_MAX
    assert len(b._param_batch) == 5
    monkeypatch.setattr(bridgemod, "PARAM_BATCH_MS", 0)
    time.sleep(0.001)
    b._service_params(conn)
    assert b._param_batch == []


def test_param_set_rejected_echo_fails_fast():
    """PX4 answers a refused PARAM_SET with a targeted PARAM_VALUE (index 65535) carrying the OLD
    value: that must fail now, not after 3 retries."""
    b, emitted, conn = rig()
    param_set(b, conn, "s1", "X", 5.0)
    b._on_mav(conn, pvalue(b"X", 4.0, index=3))      # list-stream value: not a verdict
    assert emitted_by(emitted, "_emit_param_ack") == []
    b._on_mav(conn, pvalue(b"X", 4.0))
    acks = emitted_by(emitted, "_emit_param_ack")
    assert acks and acks[-1]["ok"] is False and "rejected" in acks[-1]["text"]
    assert b._param_set_pending == {}


def test_param_set_matching_echo_resolves():
    b, emitted, conn = rig()
    param_set(b, conn, "s1", "X", 5.0)
    b._on_mav(conn, pvalue(b"X", 5.0, count=1))
    acks = emitted_by(emitted, "_emit_param_ack")
    assert acks and acks[-1]["ok"] is True


def test_int32_params_use_bytewise_encoding():
    """PX4 memcpy's integer params into the float field: an INT32 of 2 must display as 2 (not
    2.8e-45) and a set of 2 must put the int bit pattern on the wire."""
    wire = struct.unpack("<f", struct.pack("<i", 2))[0]
    assert param_decode(wire, m.MAV_PARAM_TYPE_INT32) == 2
    assert param_decode(2.5, m.MAV_PARAM_TYPE_REAL32) == 2.5
    assert struct.unpack("<i", struct.pack("<f", param_encode(2, m.MAV_PARAM_TYPE_INT32)))[0] == 2
    # -7's bit pattern is a NaN as a float, so compare bytes, not values.
    assert struct.pack("<f", param_encode(-7, m.MAV_PARAM_TYPE_INT32)) == struct.pack("<i", -7)

    b, emitted, conn = rig()
    param_set(b, conn, "s1", "NAV_RCL_ACT", 2, ptype=m.MAV_PARAM_TYPE_INT32)
    assert conn.mav.of("param_set_send")[-1][3] == wire  # wire float carries the int's bytes
    # The echo (same bytes back) resolves the set, and the batch shows the logical value.
    b._on_mav(conn, pvalue(b"NAV_RCL_ACT", wire, count=1, ptype=m.MAV_PARAM_TYPE_INT32))
    acks = emitted_by(emitted, "_emit_param_ack")
    assert acks and acks[-1]["ok"] is True
    assert b._param_batch[-1]["value"] == 2


def test_malformed_param_set_is_acked_not_fatal():
    b, emitted, conn = rig()
    for bad in ({"kind": "set", "id": "p1", "name": "X", "value": "abc", "ptype": None},
                {"kind": "set", "id": "p2", "name": None, "value": 1.0},
                {"kind": "set", "id": "p3", "name": "WAY_TOO_LONG_PARAM_NAME", "value": 1.0}):
        b._param_queue.put(bad)
    b._service_params(conn)
    acks = emitted_by(emitted, "_emit_param_ack")
    assert [a["id"] for a in acks] == ["p1", "p2", "p3"] and all(not a["ok"] for a in acks)
    assert conn.mav.sent == []


def test_handler_exception_does_not_kill_mav_thread(monkeypatch):
    monkeypatch.setattr(bridgemod, "LINK_REOPEN_MIN_S", 0.001)
    conn = FakeConn()
    monkeypatch.setattr(bridgemod, "open_connection", lambda e, b: conn)
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1")
    calls = {"n": 0}

    def exploding(c):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("bug in a handler")
        if calls["n"] >= 3:
            raise SystemExit  # stop the loop
    monkeypatch.setattr(b, "_service_misc", exploding)
    t = threading.Thread(target=b._mav_loop, daemon=True)
    t.start()
    t.join(timeout=3)
    assert calls["n"] >= 3 and b.handler_errors == 1


def test_foreign_heartbeats_do_not_overwrite_vehicle_state():
    b, emitted, conn = rig()
    gcs = dict(src=(255, 190), type=m.MAV_TYPE_GCS, autopilot=m.MAV_AUTOPILOT_INVALID, custom_mode=0)
    # A QGC heartbeat first: not a vehicle, must not lock.
    b._on_mav(conn, heartbeat(**gcs))
    assert b._vehicle is None and b.last_mav_at == 0
    # PX4 with a non-default sysid: lock on, armed, AUTO.LOITER.
    b._on_mav(conn, heartbeat(src=(7, 1), base_mode=128, custom_mode=AUTO_LOITER))
    assert b._vehicle == (7, 1) and b.tsys == 7
    assert b.latest["armed"] is True and b.latest["mode"] == "AUTO.LOITER"
    # A companion computer / second autopilot must not flip it.
    b._on_mav(conn, heartbeat(src=(42, 1), type=m.MAV_TYPE_ONBOARD_CONTROLLER,
                              autopilot=m.MAV_AUTOPILOT_GENERIC, custom_mode=0))
    b._on_mav(conn, heartbeat(**gcs))
    assert b.latest["armed"] is True and b.latest["mode"] == "AUTO.LOITER"
    # And commands go to the locked ids.
    command(b, conn, "c1", 400)
    assert conn.mav.sent[-1][1][:2] == (7, 1)


# --- mission path -----------------------------------------------------------

def test_mission_download_nak_fails_fast():
    b, emitted, conn = rig()
    b._mission_queue.put({"kind": "pull", "mtype": 0, "rtype": "mission", "ack_type": "mission_ack"})
    b._service_missions(conn)
    b._on_mav(conn, _msg("MISSION_ACK", type=m.MAV_MISSION_DENIED, mission_type=0))
    last = broadcasts(emitted)[-1]
    assert last["type"] == "mission_ack" and last["ok"] is False
    assert last["result"] == m.MAV_MISSION_DENIED
    assert b._mission is None


def test_mission_upload_times_out_after_bounded_retries(monkeypatch):
    monkeypatch.setattr(bridgemod, "MISSION_OP_TIMEOUT_MS", 0)
    b, emitted, conn = rig()
    push(b, conn, "m1")
    for _ in range(bridgemod.MISSION_MAX_TRIES + 2):
        time.sleep(0.001)
        b._service_missions(conn)
    # kickoff + bounded retries
    assert len(conn.mav.of("mission_count_send")) == bridgemod.MISSION_MAX_TRIES + 1
    acks = emitted_by(emitted, "_emit_mission_ack")
    assert acks and acks[-1]["text"] == "timeout" and acks[-1]["ok"] is False
    assert b._mission is None


def test_second_mission_op_rejected_as_busy():
    b, emitted, conn = rig()
    push(b, conn, "m1", "m2")
    acks = emitted_by(emitted, "_emit_mission_ack")
    assert [a["id"] for a in acks] == ["m2"] and acks[0]["text"] == "busy"
    assert b._mission["id"] == "m1"


def test_mission_request_for_wrong_plane_is_ignored():
    b, emitted, conn = rig()
    push(b, conn, "m1", mtype=m.MAV_MISSION_TYPE_MISSION)
    b._on_mav(conn, _msg("MISSION_REQUEST_INT", seq=0, mission_type=m.MAV_MISSION_TYPE_FENCE))
    assert not conn.mav.of("mission_item_int_send")
    b._on_mav(conn, _msg("MISSION_REQUEST_INT", seq=0, mission_type=m.MAV_MISSION_TYPE_MISSION))
    assert conn.mav.of("mission_item_int_send")
    b._on_mav(conn, _msg("MISSION_REQUEST_INT", seq=7, mission_type=m.MAV_MISSION_TYPE_MISSION))
    assert len(conn.mav.of("mission_item_int_send")) == 1  # out-of-range seq ignored


# --- transport reopen ---------------------------------------------------------

def test_open_retries_until_transport_appears(monkeypatch):
    monkeypatch.setattr(bridgemod, "LINK_REOPEN_MIN_S", 0.001)
    monkeypatch.setattr(bridgemod, "LINK_REOPEN_MAX_S", 0.002)
    attempts = []

    def flaky(endpoint, baud):
        attempts.append(endpoint)
        if len(attempts) < 3:
            raise OSError("no such device")
        return FakeConn()

    monkeypatch.setattr(bridgemod, "open_connection", flaky)
    conn = Bridge(mavlink_endpoint="/dev/ttyUSB0")._open_with_retry()
    assert isinstance(conn, FakeConn) and len(attempts) == 3


def test_recv_errors_trigger_reopen(monkeypatch):
    monkeypatch.setattr(bridgemod, "LINK_REOPEN_MIN_S", 0.001)
    monkeypatch.setattr(bridgemod, "LINK_RECV_ERRORS_BEFORE_REOPEN", 3)
    conns: list[FakeConn] = []

    def opener(endpoint, baud):
        c = FakeConn(recv_exc=OSError("device gone") if not conns else None)
        conns.append(c)
        if len(conns) >= 2:
            # Second connection is healthy; stop the loop shortly after.
            threading.Timer(0.05, lambda: setattr(c, "recv_exc", SystemExit)).start()
        return c

    monkeypatch.setattr(bridgemod, "open_connection", opener)
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1")
    t = threading.Thread(target=b._mav_loop, daemon=True)
    t.start()
    t.join(timeout=3)
    assert len(conns) >= 2 and conns[0].closed is True
    assert b.link_reopens >= 1


# --- WS fan-out -------------------------------------------------------------

def test_slow_client_does_not_stall_others(ports):
    """A browser tab that stops reading (backgrounded, frozen) must not hold back telemetry for
    every other viewer on the hub WiFi."""
    bridge = ws_bridge(ports, loops=("json",))

    async def scenario():
        # max_queue=1 + never calling recv(): the client stops reading its socket once one frame
        # is queued, so the server's writes to it back up. close_timeout: its close handshake
        # can never complete either, and the default waits 10 s for it.
        slow = await websockets.connect(ws_url(ports), max_queue=1, close_timeout=0.1)
        async with websockets.connect(ws_url(ports)) as fast:
            t0 = time.time()
            n = 0
            # Feed 1.5 s of 25 Hz frames while `slow` never reads; `fast` must keep up.
            while time.time() - t0 < 1.5:
                send_json(ports["json"], {"lat": 37.4, "airspeed": n})
                got = json.loads(await asyncio.wait_for(fast.recv(), timeout=1.0))
                if got["type"] == "telemetry":
                    n += 1
            assert n >= 20, f"fast client starved: only {n} frames in 1.5 s"
        await slow.close()

    run_served(bridge, scenario)


def test_client_disconnect_mid_command_is_harmless(ports):
    """Commander drops before its ack arrives: no crash, no dangling state, and the next client
    can claim."""
    bridge = ws_bridge(ports)

    async def scenario():
        async with websockets.connect(ws_url(ports)) as ws:
            await send(ws, type="claim", id="c1")
            await send(ws, type="command", id="a1", name="arm", args={})
        await asyncio.sleep(0.2)  # socket gone; the command is still in flight on the mav thread
        async with websockets.connect(ws_url(ports)) as ws2:
            await send(ws2, type="claim", id="c2")
            for _ in range(20):
                got = json.loads(await asyncio.wait_for(ws2.recv(), timeout=1.0))
                if got.get("type") == "ack" and got.get("id") == "c2":
                    assert got["ok"] is True
                    break
            else:
                pytest.fail("second client could not claim after the first vanished")
        # Let the orphaned command time out; the asyncio side must not blow up.
        await asyncio.sleep(0.5)
        assert bridge._commander is None

    run_served(bridge, scenario)


def test_port_conflict_is_a_clean_error_not_a_traceback(ports):
    """Two gs instances is a normal operator mistake: the second must say what is wrong in one line."""
    first = ws_bridge(ports, loops=("json",))

    async def scenario():
        with pytest.raises(SystemExit) as exc:
            await ws_bridge(ports, loops=())._serve()
        assert "cannot serve" in str(exc.value) and "--ws-port" in str(exc.value)

    run_served(first, scenario)


def test_json_feed_disabled_when_its_port_is_taken(ports, capsys):
    """A clashing JSON port disables that optional feed and returns; raising out of the thread
    read as a crash in the operator's terminal."""
    hog = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    hog.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    hog.bind(("0.0.0.0", ports["json"]))
    try:
        ws_bridge(ports, loops=())._json_loop()  # returns rather than raising
        assert "JSON telemetry disabled" in capsys.readouterr().out
    finally:
        hog.close()


def test_json_feed_cannot_keep_the_link_green_for_a_dead_autopilot(ports, monkeypatch):
    """Observed live: PX4's MAVLink died mid-flight, the sim's JSON feed kept arriving, and gs
    reported "alive" for an hour over one frozen position. Once a vehicle is seen, only MAVLink
    freshness decides link health."""
    monkeypatch.setattr(bridgemod, "STALE_MS", 200)
    monkeypatch.setattr(bridgemod, "LOST_MS", 600)
    b = ws_bridge(ports, loops=("json",))

    async def scenario(ws):
        # A vehicle exists and is healthy.
        b._on_mav(FakeConn(), heartbeat(base_mode=128, custom_mode=AUTO_LOITER))
        assert await _recv_until(ws, lambda x: x.get("linkState") == "alive", tries=200) is not None

        # Now MAVLink dies, but the sim keeps publishing its JSON feed.
        async def keep_json_alive():
            for _ in range(40):
                send_json(ports["json"], {"genW": 210.0, "loadW": 70.0})
                await asyncio.sleep(0.05)

        pump = asyncio.create_task(keep_json_alive())
        lost = await _recv_until(ws, lambda x: x.get("linkState") in ("stale", "lost"), tries=60)
        pump.cancel()
        assert lost is not None, "JSON traffic kept the vehicle link reported alive"
        assert lost["dataAgeMs"] is not None and lost["dataAgeMs"] >= 200
        # The JSON values still flow through — only the link VERDICT changed.
        assert lost.get("genW") == 210.0

    run_ws(b, ports, scenario)


def test_a_flightlink_only_run_still_reports_alive(ports, monkeypatch):
    """The no-PX4 path (a power-only bench rig): with no vehicle ever seen, the JSON feed is the
    only thing talking and still drives link health."""
    monkeypatch.setattr(bridgemod, "STALE_MS", 400)
    b = ws_bridge(ports, loops=("json",))

    async def scenario(ws):
        send_json(ports["json"], {"genW": 37.4, "loadW": 12.1})
        assert await _recv_until(ws, lambda x: x.get("linkState") == "alive", tries=200) is not None

    run_ws(b, ports, scenario)


# --- decoding ---------------------------------------------------------------

def test_setpoint_ignored_unless_frame_and_mask_say_it_is_a_position():
    """The commanded-path overlay appeared far from the actual path: lat_int/lon_int are
    degrees*1e7 only in the GLOBAL frames (LOCAL_NED metres /1e7 land near null island), and a
    type_mask with the position bits set to IGNORE carries no position at all."""
    b, _, conn = rig()

    def target(frame, mask, lat_e7, lon_e7):
        return _msg("POSITION_TARGET_GLOBAL_INT", coordinate_frame=frame,
                    type_mask=mask, lat_int=lat_e7, lon_int=lon_e7, alt=233.0)

    # A genuine global position setpoint is used.
    b._on_mav(conn, target(m.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, 0b111111000, 373985511, -1221488530))
    assert abs(b.latest["targetLat"] - 37.3985511) < 1e-6
    assert abs(b.latest["targetLon"] - (-122.148853)) < 1e-6

    # A LOCAL_NED setpoint must be dropped: 500 m north would plot as 50 degrees of latitude.
    b._on_mav(conn, target(m.MAV_FRAME_LOCAL_NED, 0b111111000, 500_000_000, 0))
    assert "targetLat" not in b.latest, "LOCAL_NED coordinates were treated as lat/lon"

    # A position-IGNORE mask clears a good one rather than leaving a stale overlay.
    b._on_mav(conn, target(m.MAV_FRAME_GLOBAL_INT, 0, 373985511, -1221488530))
    assert "targetLat" in b.latest
    b._on_mav(conn, target(m.MAV_FRAME_GLOBAL_INT, 0b000000011, 373985511, -1221488530))
    assert "targetLat" not in b.latest, "a velocity-only setpoint was plotted as a position"

    # The stream still counts as alive, so gs does not re-request a message it is receiving.
    assert b._last_target_at > 0


def test_ekf_velocity_decoding_is_physically_consistent():
    """Track, groundspeed and NED velocity are the EKF's own (GLOBAL_POSITION_INT vx/vy/vz,
    cm/s), with the right units and sign; differencing GPS positions amplified noise. `climb`
    is VFR_HUD's, so this message's vertical velocity is `vd`."""
    b, _, conn = rig()

    def pos(vx_cms, vy_cms, vz_cms, boot=1000):
        return _msg("GLOBAL_POSITION_INT", time_boot_ms=boot,
                    lat=373985511, lon=-1221488530, alt=233_000,
                    relative_alt=122_000, vx=vx_cms, vy=vy_cms, vz=vz_cms, hdg=9000)

    # Due north at 13 m/s: track 0, groundspeed 13, level.
    b._on_mav(conn, pos(1300, 0, 0))
    assert abs(b.latest["trackDeg"] - 0.0) < 1e-6
    assert abs(b.latest["groundspeed"] - 13.0) < 1e-9
    assert abs(b.latest["vd"] - 0.0) < 1e-9 and "climb" not in b.latest
    assert abs(b.latest["vn"] - 13.0) < 1e-9

    # Due east: track 90.
    b._on_mav(conn, pos(0, 1300, 0, boot=1100))
    assert abs(b.latest["trackDeg"] - 90.0) < 1e-6

    # South-west: track 225, and groundspeed is the vector magnitude.
    b._on_mav(conn, pos(-1300, -1300, 0, boot=1200))
    assert abs(b.latest["trackDeg"] - 225.0) < 1e-6
    assert abs(b.latest["groundspeed"] - 13.0 * math.sqrt(2)) < 1e-9

    # NED's down axis is POSITIVE down: backwards would show a descent as a climb.
    b._on_mav(conn, pos(1300, 0, -250, boot=1300))
    assert abs(b.latest["vd"] + 2.5) < 1e-9, "vd is positive DOWN"
    b._on_mav(conn, pos(1300, 0, 250, boot=1400))
    assert abs(b.latest["vd"] - 2.5) < 1e-9

    # Track must stay in [0, 360).
    for vx, vy in ((1300, -1300), (-1300, 1300), (0, -1300)):
        b._on_mav(conn, pos(vx, vy, 0, boot=1500))
        assert 0.0 <= b.latest["trackDeg"] < 360.0


def _wind(wx, wy, var=0.25):
    return _msg("WIND_COV", time_usec=1, wind_x=wx, wind_y=wy, wind_z=0.0, var_horiz=var,
                var_vert=0.1, wind_alt=233.0, horiz_accuracy=0.5, vert_accuracy=0.5)


def test_wind_cov_is_decoded_in_the_aviation_convention():
    """WIND_COV carries the direction the air blows TOWARD; aviation names the direction it blows
    FROM. Backwards puts a headwind on the tail."""
    b, _, conn = rig()

    # Air moving north is a wind FROM the south (180); east, from the west; south, from the north.
    for wx, wy, from_deg in ((5.0, 0.0, 180.0), (0.0, 5.0, 270.0), (-5.0, 0.0, 0.0)):
        b._on_mav(conn, _wind(wx, wy))
        assert abs(b.latest["windSpeed"] - 5.0) < 1e-9
        assert abs(b.latest["windFromDeg"] - from_deg) < 1e-6

    # Magnitude is the vector sum, not a component.
    b._on_mav(conn, _wind(3.0, 4.0))
    assert abs(b.latest["windSpeed"] - 5.0) < 1e-9

    # The estimator's variance becomes a 1-sigma, so an unreliable estimate can say so.
    b._on_mav(conn, _wind(3.0, 4.0, var=4.0))
    assert abs(b.latest["windSigma"] - 2.0) < 1e-9
    b._on_mav(conn, _wind(3.0, 4.0, var=-1.0))      # garbage variance
    assert b.latest["windSigma"] == 0.0


def test_wind_triangle_identity_matches_the_estimator():
    """ground = air + wind: nose north at 12 airspeed, wind from the north at 4 => 8 over the ground."""
    heading, airspeed = 0.0, 12.0
    wind_from, wind_speed = 0.0, 4.0
    toward = math.radians(wind_from + 180.0)      # the wind vector points TOWARD
    wx, wy = wind_speed * math.cos(toward), wind_speed * math.sin(toward)
    gx = airspeed * math.cos(math.radians(heading)) + wx
    gy = airspeed * math.sin(math.radians(heading)) + wy
    assert abs(math.hypot(gx, gy) - 8.0) < 1e-9
    assert abs((math.degrees(math.atan2(gy, gx)) + 360) % 360 - 0.0) < 1e-6


def test_sim_modelled_wind_is_never_confused_with_the_estimated_wind(ports):
    """The frame carries TWO winds: `windN/E/D` is the sim's model (JSON), `windSpeed/windFromDeg`
    is PX4's EKF (WIND_COV). MEASURED live: the JSON said 6.21 m/s while WIND_COV said 0.14."""
    b = ws_bridge(ports, loops=("json",))

    # The sim asserts a strong wind over the JSON feed...
    feed_json(b, ports["json"], {"windN": -0.11, "windE": 6.21, "windD": 0.0}, "windE")
    assert b.latest.get("windE") == 6.21

    # ...while the autopilot reports still air. Both are retained, unmixed.
    b._on_mav(FakeConn(), _wind(0.1, 0.1, var=0.0784))
    assert abs(b.latest["windSpeed"] - math.hypot(0.1, 0.1)) < 1e-9
    assert b.latest["windE"] == 6.21, "the JSON feed must not be overwritten"
    assert abs(b.latest["windSpeed"]) < 1.0, "the estimate must not absorb the model"

    # The two names never collide: no key carries both meanings.
    assert "windSpeed" in b.latest and "windE" in b.latest
    assert b.latest["windSpeed"] != b.latest["windE"]


def test_an_accepted_ack_is_not_proof_the_vehicle_obeyed():
    """MEASURED on a live flight: set_mode AUTO.MISSION was acked "accepted" while PX4 stayed in
    AUTO.LOITER. The ack is receipt; the frame is the authority on what the aircraft is doing."""
    b, emitted, conn = rig()

    command(b, conn, "m1", m.MAV_CMD_DO_SET_MODE,
            [float(m.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED), 4, 4, 0, 0, 0, 0])
    b._on_mav(conn, _msg("COMMAND_ACK", command=m.MAV_CMD_DO_SET_MODE, result=m.MAV_RESULT_ACCEPTED))
    acks = emitted_by(emitted, "_emit_ack")
    assert acks and acks[-1]["ok"] is True and acks[-1]["result"] == 0

    # ...but the vehicle keeps reporting the OLD mode.
    b._on_mav(conn, heartbeat(base_mode=128, custom_mode=AUTO_LOITER))
    assert b.latest["mode"] == "AUTO.LOITER", "state must reflect the vehicle, not the ack"

    # And when it DOES apply, the frame is what says so.
    b._on_mav(conn, heartbeat(base_mode=128, custom_mode=MISSION_MODE))
    assert b.latest["mode"] == "AUTO.MISSION"


def test_an_int_param_echo_one_off_is_a_rejection_and_the_ack_carries_the_boards_value():
    """Float32 ulps span several integers above ~2M: a device id one off must not read as set, and the ack's value
    is the board's echo, not the value sent (the console compares that)."""
    assert not param_echo_matches(2490378, 2490379.0, m.MAV_PARAM_TYPE_INT32)
    assert not param_echo_matches(2490378, 2490379.0)             # an int from param_decode is an int param
    assert param_echo_matches(2490378, 2490378.0, m.MAV_PARAM_TYPE_INT32)
    b, emitted, conn = rig()
    param_set(b, conn, "s1", "CAL_ACC0_ID", 2490379, ptype=m.MAV_PARAM_TYPE_INT32)
    kept = struct.unpack("<f", struct.pack("<i", 2490378))[0]
    b._on_mav(conn, pvalue(b"CAL_ACC0_ID", kept, ptype=m.MAV_PARAM_TYPE_INT32))
    acks = emitted_by(emitted, "_emit_param_ack")
    assert acks[-1]["ok"] is False and acks[-1]["value"] == 2490378 and acks[-1]["sent"] == 2490379

    b, emitted, conn = rig()
    param_set(b, conn, "s1", "X", 5.0)
    b._on_mav(conn, pvalue(b"X", 5.0, count=1))
    assert emitted_by(emitted, "_emit_param_ack")[-1]["value"] == 5.0


# --- authority: an answer goes to its asker alone ---------------------------------------------

def test_a_jump_needs_an_id_and_an_ok_ack_is_never_broadcast():
    import json as _json

    class Sock:
        remote_address = ("127.0.0.1", 1)

        def __init__(self):
            self.sent = []

        async def send(self, raw):
            self.sent.append(_json.loads(raw))

    async def scenario():
        b, _ = _bridge_with_loop()
        b._loop = asyncio.get_running_loop()
        broadcast = []
        b._do_broadcast = lambda raw: broadcast.append(_json.loads(raw))
        pilot = Sock()
        await b._on_ws_message(pilot, _json.dumps({"type": "claim", "id": "c1"}))
        await b._on_ws_message(pilot, _json.dumps({"type": "mission_set_current", "seq": 2}))
        assert pilot.sent[-1]["ok"] is False and "string id" in pilot.sent[-1]["text"]
        assert b._mission_queue.empty()
        # The asker is gone: its ok ack is dropped, a failure is said to all.
        await b._deliver_routed({"type": "mission_current_ack", "id": "gone", "ok": True, "text": "x"}, broadcast=True)
        await b._deliver_routed({"type": "mission_ack", "id": None, "ok": True, "text": "x"}, broadcast=True)
        assert broadcast == []
        await b._deliver_routed({"type": "mission_ack", "id": "gone", "ok": False, "text": "denied"}, broadcast=True)
        assert broadcast[-1]["ok"] is False

    asyncio.run(scenario())
