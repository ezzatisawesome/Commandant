"""Mission protocol (Phase 4): upload and download round-trips against a synthetic PX4, plus
commander-gating. No Docker needed."""

from __future__ import annotations

import threading
import time

from gs.bridge import mission_item_fields

from _helpers import ack_for, claim, hb, m, px4_link, recv_until, run_ws, send, spawn, ws_bridge


def with_px4(ports, scenario, fake, *args):
    """Run `scenario(ws)` on a served bridge with `fake(port, stop, *args)` as the autopilot."""
    stop = threading.Event()
    spawn(fake, ports["mav"], stop, *args)
    return run_ws(ws_bridge(ports), ports, scenario, settle=0.4, stop=stop)


def _fake_px4_upload(port: int, stop: threading.Event, received: dict) -> None:
    """Requests items out of order with a re-request, acks once every seq has arrived, then
    serves the plan back, since gs verifies an upload by reading it."""
    stored: dict = {}
    px4 = px4_link(port)
    last_hb = 0.0
    plan: list[int] = []
    idx = count = 0
    acked = False
    while not stop.is_set():
        last_hb = hb(px4, last_hb)
        msg = px4.recv_match(blocking=True, timeout=0.1)
        if msg is None:
            continue
        t = msg.get_type()
        if t == "MISSION_COUNT":
            count = msg.count
            plan = [0, 2, 1, 1] if count >= 3 else list(range(count))  # out-of-order + re-request
            idx, acked = 0, False
            received.clear()
            px4.mav.mission_request_int_send(255, 0, plan[0], 0)
        elif t == "MISSION_ITEM_INT":
            received[msg.seq] = {"lat": msg.x / 1e7, "lon": msg.y / 1e7,
                                 "cmd": msg.command, "z": msg.z}
            stored[msg.seq] = msg
            idx += 1
            if idx < len(plan):
                px4.mav.mission_request_int_send(255, 0, plan[idx], 0)
            elif not acked and all(s in received for s in range(count)):
                px4.mav.mission_ack_send(255, 0, 0, 0)  # MAV_MISSION_ACCEPTED
                acked = True
        elif t == "MISSION_REQUEST_LIST":
            px4.mav.mission_count_send(255, 0, count, 0)
        elif t == "MISSION_REQUEST_INT" and acked:
            it = stored[msg.seq]
            px4.mav.mission_item_int_send(
                255, 0, it.seq, it.frame, it.command, 0, 1, it.param1, it.param2,
                it.param3, it.param4, it.x, it.y, it.z, 0)


def fake_px4_download(port: int, stop: threading.Event, items: list[dict], mtype: int = 0,
                      seen: dict | None = None, frame: int = m.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                      arm_after_s: float | None = None) -> None:
    """Serves `items` on the `mtype` plane and notes the plane each list request named; with
    `arm_after_s` it heartbeats disarmed, then armed."""
    px4 = px4_link(port)
    last_hb = 0.0
    t0 = time.time()
    while not stop.is_set():
        armed = arm_after_s is not None and time.time() - t0 > arm_after_s
        last_hb = hb(px4, last_hb, m.MAV_MODE_FLAG_SAFETY_ARMED if armed else 0)
        msg = px4.recv_match(blocking=True, timeout=0.1)
        if msg is None:
            continue
        t = msg.get_type()
        if t.startswith("MISSION_REQUEST") and getattr(msg, "mission_type", 0) != mtype:
            continue    # a vehicle answers the plane it was asked for (gs reads the mission on arm too)
        if t == "MISSION_REQUEST_LIST":
            if seen is not None:
                seen["list"] = getattr(msg, "mission_type", 0)
            px4.mav.mission_count_send(255, 0, len(items), mtype)
        elif t in ("MISSION_REQUEST_INT", "MISSION_REQUEST"):
            it = items[msg.seq]
            px4.mav.mission_item_int_send(
                255, 0, msg.seq, frame, it["cmd"], 0, 1, it.get("p1", 0), 0, 0, 0,
                int(it["lat"] * 1e7), int(it["lon"] * 1e7), it.get("alt", 0), mtype)


def test_mission_upload_roundtrip(ports):
    received: dict = {}
    items = [
        {"kind": "takeoff", "alt": 30},
        {"kind": "waypoint", "lat": 37.10, "lon": -122.20, "alt": 80, "params": {"acceptRadius": 50}},
        {"kind": "loiter_unlim", "lat": 37.12, "lon": -122.22, "alt": 90, "params": {"radius": 60}},
    ]

    async def scenario(ws):
        assert await claim(ws)
        await send(ws, type="mission_push", id="m1", items=items)
        prog = await recv_until(
            ws, lambda x: x.get("type") == "mission_progress" and x.get("phase") == "upload")
        assert prog is not None, "no upload progress"
        ack = await ack_for(ws, "m1", "mission_ack")
        assert ack is not None, "no mission_ack"
        assert ack["ok"] is True and ack["result"] == 0

    with_px4(ports, scenario, _fake_px4_upload, received)
    assert set(received) == {0, 1, 2}, f"PX4 did not receive all items: {received}"
    assert received[0]["cmd"] == m.MAV_CMD_NAV_TAKEOFF
    assert received[1]["cmd"] == m.MAV_CMD_NAV_WAYPOINT
    assert abs(received[1]["lat"] - 37.10) < 1e-5
    assert received[2]["cmd"] == m.MAV_CMD_NAV_LOITER_UNLIM


def test_mission_download_roundtrip(ports):
    items = [
        {"cmd": m.MAV_CMD_NAV_WAYPOINT, "lat": 37.30, "lon": -122.10, "alt": 70},
        {"cmd": m.MAV_CMD_NAV_LOITER_UNLIM, "lat": 37.33, "lon": -122.13, "alt": 100},
    ]

    async def scenario(ws):
        await send(ws, type="mission_pull")
        mission = await recv_until(ws, lambda x: x.get("type") == "mission")
        assert mission is not None, "no mission downloaded"
        assert mission["count"] == 2
        got = mission["items"]
        assert got[0]["kind"] == "waypoint"
        assert abs(got[0]["lat"] - 37.30) < 1e-5
        assert got[1]["kind"] == "loiter_unlim"

    with_px4(ports, scenario, fake_px4_download, items)


def test_mission_push_non_commander(ports):
    async def scenario(ws):
        await send(ws, type="mission_push", id="z1", items=[])      # no claim first
        ack = await ack_for(ws, "z1", "mission_ack")
        assert ack is not None and ack["ok"] is False and ack["text"] == "not commander"

    run_ws(ws_bridge(ports), ports, scenario)


def test_mission_item_frames():
    """Live-SITL finding: command-only items (rtl) MUST use MAV_FRAME_MISSION or PX4 rejects
    the whole mission as UNSUPPORTED; coordinate items use the global relative-alt frame."""
    wp = mission_item_fields(1, {"kind": "waypoint", "lat": 37.4, "lon": -122.1, "alt": 80})
    assert wp["frame"] == m.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT
    rtl = mission_item_fields(2, {"kind": "rtl"})
    assert rtl["frame"] == m.MAV_FRAME_MISSION
