"""Geofence + rally (Phase 4 extension): the mission handshake generalized by mission_type,
against a synthetic PX4 that reports the mission_type on the wire. No Docker needed."""

from __future__ import annotations

import threading

import websockets

from _helpers import ack_for, claim, hb, m, px4_link, recv_until, run_served, send, spawn, ws_bridge, ws_url
from test_mission import fake_px4_download, with_px4

FENCE, RALLY = m.MAV_MISSION_TYPE_FENCE, m.MAV_MISSION_TYPE_RALLY


def _fake_px4_upload(port: int, stop: threading.Event, received: dict, seen_type: dict) -> None:
    """Requests items in order and acks on the plane MISSION_COUNT named, recording it."""
    px4 = px4_link(port)
    last_hb = 0.0
    count = idx = 0
    mtype = 0
    acked = False
    while not stop.is_set():
        last_hb = hb(px4, last_hb)
        msg = px4.recv_match(blocking=True, timeout=0.1)
        if msg is None:
            continue
        t = msg.get_type()
        if t == "MISSION_COUNT":
            count = msg.count
            mtype = getattr(msg, "mission_type", 0)
            seen_type["count"] = mtype
            idx, acked = 0, False
            received.clear()
            if count:
                px4.mav.mission_request_int_send(255, 0, 0, mtype)
            else:
                px4.mav.mission_ack_send(255, 0, 0, mtype)
        elif t == "MISSION_ITEM_INT":
            received[msg.seq] = {"cmd": msg.command, "frame": msg.frame, "p1": msg.param1,
                                 "lat": msg.x / 1e7, "lon": msg.y / 1e7,
                                 "mtype": getattr(msg, "mission_type", 0)}
            idx += 1
            if idx < count:
                px4.mav.mission_request_int_send(255, 0, idx, mtype)
            elif not acked:
                px4.mav.mission_ack_send(255, 0, 0, mtype)  # ACCEPTED, same plane
                acked = True


def _upload(ports, plane, items):
    """Claim, push `items` as a `plane` plan; the ack, what PX4 received and the plane it saw."""
    received: dict = {}
    seen: dict = {}

    async def scenario(ws):
        assert await claim(ws)
        await send(ws, type=f"{plane}_push", id="p1", items=items)
        return await ack_for(ws, "p1", f"{plane}_ack")

    return with_px4(ports, scenario, _fake_px4_upload, received, seen), received, seen


def test_fence_upload_roundtrip(ports):
    # A 3-vertex inclusion polygon + one circular exclusion.
    ack, received, seen = _upload(ports, "fence", [
        {"kind": "fence_inclusion", "lat": 37.40, "lon": -122.20, "params": {"vertexCount": 3}},
        {"kind": "fence_inclusion", "lat": 37.41, "lon": -122.20, "params": {"vertexCount": 3}},
        {"kind": "fence_inclusion", "lat": 37.41, "lon": -122.19, "params": {"vertexCount": 3}},
        {"kind": "fence_circle_exclusion", "lat": 37.405, "lon": -122.195, "params": {"radius": 50}},
    ])
    assert ack is not None, "no fence_ack"
    assert ack["ok"] is True and ack["result"] == 0
    assert seen.get("count") == FENCE, "MISSION_COUNT not on the FENCE plane"
    assert set(received) == {0, 1, 2, 3}
    assert received[0]["cmd"] == m.MAV_CMD_NAV_FENCE_POLYGON_VERTEX_INCLUSION
    assert received[0]["p1"] == 3          # vertexCount
    assert received[0]["frame"] == m.MAV_FRAME_GLOBAL
    assert all(r["mtype"] == FENCE for r in received.values())
    assert received[3]["cmd"] == m.MAV_CMD_NAV_FENCE_CIRCLE_EXCLUSION
    assert received[3]["p1"] == 50          # radius


def test_rally_upload_roundtrip(ports):
    ack, received, seen = _upload(ports, "rally", [
        {"kind": "rally", "lat": 37.50, "lon": -122.30, "alt": 60},
        {"kind": "rally", "lat": 37.52, "lon": -122.32, "alt": 60},
    ])
    assert ack is not None and ack["ok"] is True
    assert seen.get("count") == RALLY
    assert set(received) == {0, 1}
    assert all(r["cmd"] == m.MAV_CMD_NAV_RALLY_POINT for r in received.values())
    assert all(r["mtype"] == RALLY for r in received.values())


def test_fence_download_roundtrip(ports):
    items = [
        {"cmd": m.MAV_CMD_NAV_FENCE_POLYGON_VERTEX_INCLUSION, "lat": 37.40, "lon": -122.20, "p1": 3},
        {"cmd": m.MAV_CMD_NAV_FENCE_CIRCLE_EXCLUSION, "lat": 37.405, "lon": -122.195, "p1": 50},
    ]
    seen: dict = {}

    async def scenario(ws):
        await send(ws, type="fence_pull")
        fence = await recv_until(ws, lambda x: x.get("type") == "fence")
        assert fence is not None, "no fence downloaded"
        assert fence["count"] == 2
        assert fence["items"][0]["kind"] == "fence_inclusion"
        assert fence["items"][0]["params"]["vertexCount"] == 3
        assert fence["items"][1]["kind"] == "fence_circle_exclusion"
        assert fence["items"][1]["params"]["radius"] == 50

    with_px4(ports, scenario, fake_px4_download, items, FENCE, seen, m.MAV_FRAME_GLOBAL)
    assert seen.get("list") == FENCE, "REQUEST_LIST not on the FENCE plane"


def test_fence_pulled_when_the_vehicle_arms(ports):
    """No client asks: the vehicle arming makes gs read the fence and broadcast it, so a
    console that never pressed Download still draws it."""
    items = [{"cmd": m.MAV_CMD_NAV_FENCE_POLYGON_VERTEX_INCLUSION, "lat": la, "lon": lo, "p1": 3}
             for la, lo in ((37.40, -122.20), (37.41, -122.20), (37.41, -122.19))]
    seen: dict = {}
    stop = threading.Event()
    spawn(fake_px4_download, ports["mav"], stop, items, FENCE, seen, m.MAV_FRAME_GLOBAL, 1.0)

    async def scenario():
        async with websockets.connect(ws_url(ports)) as ws:
            fence = await recv_until(ws, lambda x: x.get("type") == "fence")
            assert fence is not None, "the fence was never read when the vehicle armed"
            assert fence["count"] == 3 and fence["items"][0]["kind"] == "fence_inclusion"
        # A console that connects afterwards is handed the same fence at once.
        async with websockets.connect(ws_url(ports)) as late:
            again = await recv_until(late, lambda x: x.get("type") == "fence", tries=5)
            assert again is not None and again["count"] == 3, "a late console got no fence"

    run_served(ws_bridge(ports), scenario, settle=0.4, stop=stop)
    assert seen.get("list") == FENCE
