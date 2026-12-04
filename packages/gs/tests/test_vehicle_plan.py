"""The mission the vehicle holds: every kind through an upload and its readback, a readback
that differs refused, and the plan read unasked (on arm, when PX4 says it changed, after
another station's upload) and handed to late consoles. No Docker needed."""

from __future__ import annotations

import asyncio
import json
import struct
import threading
import time
from types import SimpleNamespace

import pytest
import websockets

from gs import bridge as B
from gs.bridge import Bridge

from _helpers import ack_for, claim, m, px4_link, recv_until, run_served, send, ws_bridge, ws_url

HOST_SYSID = 100        # the AircraftSim host on a shared HITL link


class StandInVehicle(threading.Thread):
    """A PX4 stand-in for the mission plane: stores an upload as it arrived, serves it back and
    reports MISSION_CURRENT (with `mission_id` in its extension field when not None).
    `corrupt(seq, item)` may change what it stores; `serve_readback=False` makes it deaf."""

    def __init__(self, port: int, stored: list[dict] | None = None, armed: bool = False,
                 corrupt=None, serve_readback: bool = True, mission_id: int | None = None,
                 send_current: bool = True) -> None:
        super().__init__(daemon=True)
        self.px4 = px4_link(port)
        self.stored: list[dict] = list(stored or [])
        self.armed = armed
        self.corrupt = corrupt
        self.serve_readback = serve_readback
        self.mission_id = mission_id
        self.send_current = send_current
        self.current_seq = 0
        self.stop = threading.Event()
        self.log: list[tuple[float, str, int]] = []      # (time, type, seq): mission plane, from gs
        self.foreign_until = 0.0     # keep sending another station's transfer until then
        self.last_foreign = 0.0
        self.foreign_ack = False
        self._incoming: dict[int, dict] = {}
        self._count = 0

    def heard(self, kind: str) -> list[tuple[float, str, int]]:
        return [e for e in self.log if e[1] == kind]

    def _send_current(self) -> None:
        total = len(self.stored)
        if self.mission_id is None:
            self.px4.mav.mission_current_send(self.current_seq, total, 0, 0)
            return
        # pymavlink cannot pack the extension fields, so the frame is built here.
        payload = struct.pack("<HHBBI", self.current_seq, total, 0, 0, self.mission_id)
        msg_id = struct.pack("<I", m.MAVLINK_MSG_ID_MISSION_CURRENT)[:3]
        hdr = bytes([0xFD, len(payload), 0, 0, 0, 1, 1]) + msg_id
        crc = m.x25crc(hdr[1:] + payload)
        crc.accumulate(bytes([m.MAVLink_mission_current_message.crc_extra]))
        self.px4.write(hdr + payload + struct.pack("<H", crc.crc))

    def _send_item(self, seq: int, target: int = 255, comp: int = 0) -> None:
        it = self.stored[seq]
        self.px4.mav.mission_item_int_send(
            target, comp, seq, it["frame"], it["command"], 0, 1,
            it["param1"], it["param2"], it["param3"], it["param4"],
            it["x"], it["y"], it["z"], 0)

    def run(self) -> None:
        px4 = self.px4
        last_hb = last_cur = 0.0
        while not self.stop.is_set():
            now = time.time()
            if now - last_hb > 0.1:
                base = m.MAV_MODE_FLAG_SAFETY_ARMED if self.armed else 0
                px4.mav.heartbeat_send(m.MAV_TYPE_FIXED_WING, m.MAV_AUTOPILOT_PX4, base, 0,
                                       m.MAV_STATE_ACTIVE)
                last_hb = now
            if self.send_current and now - last_cur > 0.2:
                self._send_current()
                last_cur = now
            if now < self.foreign_until:
                # PX4's half of the host's transfer, as a shared link carries it.
                px4.mav.mission_request_int_send(HOST_SYSID, 0, 0, 0)
                px4.mav.mission_item_int_send(HOST_SYSID, 0, 0, 6, 16, 0, 1, 0, 0, 0, 0, 1, 1, 10.0, 0)
                self.last_foreign = time.time()
            elif self.foreign_ack:
                self.foreign_ack = False
                px4.mav.mission_ack_send(HOST_SYSID, 0, 0, 0)
                self.last_foreign = time.time()
            msg = px4.recv_match(blocking=True, timeout=0.02)
            if msg is None:
                continue
            t = msg.get_type()
            plane = getattr(msg, "mission_type", 0)
            if plane != 0:
                # It holds a mission and no fence, and says so: gs's arm-time fence read would
                # otherwise hold the one transfer slot for its whole 6 s timeout.
                if t == "MISSION_REQUEST_LIST":
                    px4.mav.mission_count_send(255, 0, 0, plane)
                continue
            if t.startswith("MISSION"):
                self.log.append((time.time(), t, getattr(msg, "seq", -1)))
            if t == "MISSION_COUNT":
                self._count, self._incoming = msg.count, {}
                if msg.count == 0:
                    self.stored = []
                    px4.mav.mission_ack_send(255, 0, 0, 0)
                else:
                    px4.mav.mission_request_int_send(255, 0, 0, 0)
            elif t == "MISSION_ITEM_INT":
                item = {k: getattr(msg, k) for k in
                        ("frame", "command", "param1", "param2", "param3", "param4", "x", "y", "z")}
                if self.corrupt is not None:
                    self.corrupt(msg.seq, item)
                self._incoming[msg.seq] = item
                nxt = next((s for s in range(self._count) if s not in self._incoming), None)
                if nxt is not None:
                    px4.mav.mission_request_int_send(255, 0, nxt, 0)
                else:
                    self.stored = [self._incoming[s] for s in range(self._count)]
                    if self.mission_id is not None:
                        self.mission_id += 1
                    px4.mav.mission_ack_send(255, 0, 0, 0)
            elif t == "MISSION_REQUEST_LIST" and self.serve_readback:
                px4.mav.mission_count_send(255, 0, len(self.stored), 0)
            elif t in ("MISSION_REQUEST_INT", "MISSION_REQUEST") and self.serve_readback:
                if 0 <= msg.seq < len(self.stored):
                    self._send_item(msg.seq)


def _wire(command: int, lat: float = 0.0, lon: float = 0.0, alt: float = 0.0,
          p1: float = 0.0, p2: float = 0.0, p3: float = 0.0, p4: float = 0.0,
          frame: int = m.MAV_FRAME_GLOBAL_RELATIVE_ALT) -> dict:
    return {"frame": frame, "command": command, "param1": p1, "param2": p2, "param3": p3,
            "param4": p4, "x": int(round(lat * 1e7)), "y": int(round(lon * 1e7)), "z": alt}


# A descending-circles + speed-sweep plan: one of every kind the console authors.
EVERY_KIND = [
    {"kind": "takeoff", "lat": 37.401518, "lon": -122.154054, "alt": 20, "params": {"pitch": 12}},
    {"kind": "change_speed", "params": {"speedType": 0, "speed": 9.7}},
    {"kind": "waypoint", "lat": 37.4012, "lon": -122.1551, "alt": 121.92, "params": {"acceptRadius": 25}},
    {"kind": "loiter_to_alt", "lat": 37.400549, "lon": -122.154863, "alt": 90,
     "params": {"radius": -75, "exitXtrack": 1}},
    {"kind": "loiter_to_alt", "lat": 37.400549, "lon": -122.154863, "alt": 60,
     "params": {"radius": 75, "headingRequired": 1}},
    {"kind": "change_speed", "params": {"speedType": 1, "speed": 12.5, "throttle": 60}},
    {"kind": "loiter_time", "lat": 37.4004, "lon": -122.1549, "alt": 60,
     "params": {"seconds": 45, "radius": 80}},
    {"kind": "loiter_turns", "lat": 37.4004, "lon": -122.1549, "alt": 60,
     "params": {"turns": 3, "radius": -80}},
    {"kind": "loiter_unlim", "lat": 37.4003, "lon": -122.1548, "alt": 55.5, "params": {"radius": 100}},
    {"kind": "land", "lat": 37.3999, "lon": -122.1533, "alt": 0},
    {"kind": "rtl"},
]


def _console(ports):
    """Unbounded receive queue: with websockets' 16-frame default a console that pauses reading
    never hears the close echo and waits out its 10 s close_timeout."""
    return websockets.connect(ws_url(ports), max_queue=None)


def _fly(ports, scenario, **vehicle_kw):
    """Run `scenario(vehicle)` against a served bridge and a stand-in vehicle; both come back."""
    vehicle = StandInVehicle(ports["mav"], **vehicle_kw)
    vehicle.start()
    return vehicle, run_served(ws_bridge(ports), lambda: scenario(vehicle), settle=0.4, stop=vehicle.stop)


async def _push(ws, items, **kw):
    await send(ws, type="mission_push", id="m1", items=items)
    return await ack_for(ws, "m1", "mission_ack", **kw)


def _held(x):
    return x.get("type") == "vehicle_mission"


def _same_item(sent: dict, got: dict) -> None:
    assert got["kind"] == sent["kind"]
    for k in ("lat", "lon"):
        if k in sent:
            assert got[k] == pytest.approx(sent[k], abs=1e-7), (k, sent, got)
        else:
            assert got.get(k, 0) == 0, (k, sent, got)
    if "alt" in sent:
        assert got["alt"] == sent["alt"], (sent, got)
    assert got.get("params", {}) == sent.get("params", {}), (sent, got)


# --- item 1: every kind, gs -> vehicle -> readback -> console ----------------

def test_every_kind_round_trips_through_the_vehicle_unchanged(ports):
    """The console gets back exactly what it sent, and the vehicle was sent the MAVLink each
    kind stands for."""
    async def scenario(vehicle):
        async with _console(ports) as ws:
            assert await claim(ws)
            ack = await _push(ws, EVERY_KIND)
            await send(ws, type="mission_pull")
            return ack, await recv_until(ws, lambda x: x.get("type") == "mission")

    vehicle, (ack, mission) = _fly(ports, scenario, send_current=False)
    assert ack is not None and ack["ok"] is True, ack
    assert "read back" in ack["text"]
    items = mission["items"]
    assert [it["seq"] for it in items] == list(range(len(EVERY_KIND)))
    for sent, back in zip(EVERY_KIND, items):
        _same_item(sent, back)
    # A command carries no place: not 0/0/0, which a client would plot.
    assert "lat" not in items[1] and "lon" not in items[1] and "alt" not in items[1]

    # What went on the wire.
    speed = vehicle.stored[1]
    assert speed["command"] == m.MAV_CMD_DO_CHANGE_SPEED == 178
    assert speed["frame"] == m.MAV_FRAME_MISSION
    assert (speed["param1"], speed["param3"]) == (0, -1)
    assert speed["param2"] == pytest.approx(9.7, abs=1e-6)
    assert (speed["x"], speed["y"], speed["z"]) == (0, 0, 0)
    ground = vehicle.stored[5]
    assert (ground["param1"], ground["param2"], ground["param3"]) == (1, 12.5, 60)
    lta = vehicle.stored[3]
    assert lta["command"] == m.MAV_CMD_NAV_LOITER_TO_ALT == 31
    # LOITER_TO_ALT keeps its radius in param2, unlike the other loiters (param3).
    assert (lta["param1"], lta["param2"], lta["param3"], lta["param4"]) == (0, -75, 0, 1)
    assert lta["frame"] == m.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT and lta["z"] == 90
    assert vehicle.stored[4]["param1"] == 1


def test_an_upload_is_refused_when_the_readback_differs(ports):
    """PX4 acks, then holds a different radius: the operator is told no and which item, and
    every console is shown what the vehicle really holds."""
    def corrupt(seq, item):
        if seq == 3:
            item["param2"] = -60.0          # the loiter_to_alt's radius

    async def scenario(vehicle):
        async with _console(ports) as ws, _console(ports) as watcher:
            assert await claim(ws)
            return await _push(ws, EVERY_KIND), await recv_until(watcher, _held, tries=200)

    _, (ack, held) = _fly(ports, scenario, corrupt=corrupt, send_current=False)
    assert ack is not None and ack["ok"] is False, ack
    assert "item 3" in ack["text"] and "radius" in ack["text"], ack["text"]
    assert "-75" in ack["text"] and "-60" in ack["text"], ack["text"]
    assert held is not None and held["items"][3]["params"]["radius"] == -60


async def _push_three(ports, **kw):
    async with _console(ports) as ws:
        assert await claim(ws)
        return await _push(ws, EVERY_KIND[:3], **kw)


def test_an_upload_is_refused_when_a_change_speed_comes_back_different(ports):
    def corrupt(seq, item):
        if item["command"] == m.MAV_CMD_DO_CHANGE_SPEED:
            item["param2"] = 11.0

    _, ack = _fly(ports, lambda vehicle: _push_three(ports), corrupt=corrupt, send_current=False)
    assert ack["ok"] is False
    assert "item 1 (change_speed): speed sent 9.7, read back 11" in ack["text"], ack["text"]


def test_an_upload_is_not_called_accepted_when_it_cannot_be_read_back(ports, monkeypatch):
    monkeypatch.setattr(B, "MISSION_OP_TIMEOUT_MS", 300)    # the readback's four tries: 1.2 s, not 6
    _, ack = _fly(ports, lambda vehicle: _push_three(ports, tries=600, timeout=0.1),
                  serve_readback=False, send_current=False)
    assert ack is not None and ack["ok"] is False
    assert "reading it back failed" in ack["text"]


# --- item 1: the kinds themselves --------------------------------------------

def test_change_speed_is_a_command_with_no_place():
    f = B.mission_item_fields(2, {"kind": "change_speed", "lat": 37.0, "lon": -122.0, "alt": 50,
                                  "params": {"speed": 14}})
    assert f["command"] == 178 and f["frame"] == m.MAV_FRAME_MISSION
    assert (f["param1"], f["param2"], f["param3"]) == (0, 14, -1)     # airspeed by default
    assert (f["x"], f["y"], f["z"]) == (0, 0, 0)


@pytest.mark.parametrize("params, why", [
    ({}, "speed is required"),
    ({"speed": 0}, "above 0"),
    ({"speed": -3}, "above 0"),
    ({"speed": "12"}, "finite number"),
    ({"speed": float("nan")}, "finite number"),
    ({"speed": 12, "speedType": 2}, "speedType"),
    ({"speed": 12, "speedType": True}, "finite number"),
    ({"speed": 12, "throttle": 140}, "throttle"),
    ({"speed": -1}, "above 0"),             # "no change" with no throttle changes nothing
])
def test_a_change_speed_that_would_not_change_the_speed_is_refused(params, why):
    with pytest.raises(ValueError, match=why):
        B.mission_item_fields(1, {"kind": "change_speed", "params": params})


def test_loiter_to_alt_needs_a_place_and_an_altitude():
    with pytest.raises(ValueError, match="lat is required"):
        B.mission_item_fields(1, {"kind": "loiter_to_alt", "alt": 50, "params": {"radius": 75}})
    with pytest.raises(ValueError, match="alt is required"):
        B.mission_item_fields(1, {"kind": "loiter_to_alt", "lat": 37.4, "lon": -122.1})
    with pytest.raises(ValueError, match="radius"):
        B.mission_item_fields(1, {"kind": "loiter_to_alt", "lat": 37.4, "lon": -122.1, "alt": 50,
                                  "params": {"radius": "wide"}})


def test_a_readback_of_px4s_change_speed_and_loiter_to_alt_is_named():
    """The vehicle's plan used to read back as cmd_178 / cmd_31."""
    speed = B.mission_item_to_console(SimpleNamespace(
        seq=4, command=178, frame=2, param1=0.0, param2=9.699999809265137, param3=-1.0,
        param4=0.0, x=0, y=0, z=0.0))
    assert speed == {"seq": 4, "kind": "change_speed", "params": {"speedType": 0, "speed": 9.7}}
    lta = B.mission_item_to_console(SimpleNamespace(
        seq=5, command=31, frame=3, param1=0.0, param2=-75.0, param3=0.0,
        param4=float("nan"), x=374005490, y=-1221548630, z=60.959999084472656))
    assert lta["kind"] == "loiter_to_alt" and lta["params"] == {"radius": -75}
    assert lta["alt"] == 60.96


def test_plan_difference_names_the_first_item_that_differs():
    a = [B.sent_item_to_console(i, B.mission_item_fields(i, it)) for i, it in enumerate(EVERY_KIND)]
    assert B.plan_difference(a, [dict(x) for x in a]) is None
    assert "sent 11 items, the vehicle holds 10" in B.plan_difference(a, a[:-1])
    moved = [dict(x) for x in a]
    moved[2] = {**moved[2], "lat": moved[2]["lat"] + 1e-5}
    assert B.plan_difference(a, moved).startswith("item 2 (waypoint): lat")
    kind = [dict(x) for x in a]
    kind[8] = {**kind[8], "kind": "waypoint"}
    assert "item 8: sent loiter_unlim" in B.plan_difference(a, kind)
    dropped = [dict(x) for x in a]
    dropped[5] = {**dropped[5], "params": {"speedType": 1, "speed": 12.5}}
    assert "item 5 (change_speed): throttle sent 60" in B.plan_difference(a, dropped)


# --- item 2: the vehicle's plan, without anyone pressing Download ------------

STORED = [
    _wire(m.MAV_CMD_NAV_TAKEOFF, 37.4015, -122.1540, 20.0),
    _wire(m.MAV_CMD_DO_CHANGE_SPEED, p1=0, p2=9.7, p3=-1, frame=m.MAV_FRAME_MISSION),
    _wire(m.MAV_CMD_NAV_LOITER_TO_ALT, 37.4005, -122.1548, 90.0, p2=-75),
    _wire(m.MAV_CMD_NAV_LOITER_TO_ALT, 37.4005, -122.1548, 60.0, p2=-75),
]


async def _next_plan(ws):
    return await recv_until(ws, _held, tries=400, timeout=0.2)


def test_the_mission_is_read_when_the_vehicle_arms_and_given_to_a_late_console(ports):
    """Nobody asks: the vehicle arms, gs reads its mission and tells every console, and a late
    console is handed the plan and the item the vehicle is on."""
    async def scenario(vehicle):
        async with _console(ports) as ws:
            await asyncio.sleep(0.7)
            before = len(vehicle.heard("MISSION_REQUEST_LIST"))
            vehicle.armed = True
            held = await _next_plan(ws)
            vehicle.current_seq, vehicle.send_current = 2, True
            await recv_until(ws, lambda x: x.get("type") == "mission_current" and x.get("seq") == 2,
                             tries=400)
            seen = []
            async with _console(ports) as late:
                for _ in range(12):
                    try:
                        seen.append(json.loads(await asyncio.wait_for(late.recv(), timeout=0.3)))
                    except asyncio.TimeoutError:
                        break
                    if seen[-1].get("type") == "mission_current":
                        break
            return before, held, seen

    _, (before, held, late) = _fly(ports, scenario, stored=STORED, send_current=False)
    assert before == 0, "gs read the mission of a disarmed vehicle that reported none"
    assert held is not None, "the mission was never read when the vehicle armed"
    assert held["count"] == 4
    assert [it["kind"] for it in held["items"]] == [
        "takeoff", "change_speed", "loiter_to_alt", "loiter_to_alt"]
    types = [x.get("type") for x in late]
    assert "vehicle_mission" in types, f"a late console got no plan: {types}"
    assert "mission" not in types, "a late console must not have its draft replaced"
    plan = next(x for x in late if x.get("type") == "vehicle_mission")
    assert plan["items"] == held["items"]
    cur = next((x for x in late if x.get("type") == "mission_current"), None)
    assert cur is not None and cur["seq"] == 2, "a late console was not told the current item"
    assert types.index("vehicle_mission") < types.index("mission_current")


def test_the_mission_is_reread_when_px4_says_it_changed(ports):
    """MISSION_CURRENT carries the mission's id (PX4 1.15+): a new id means another station
    changed the plan and gs reads it again; the same id does not cost the link a second read."""
    async def scenario(vehicle):
        async with _console(ports) as ws:
            first = await _next_plan(ws)
            await asyncio.sleep(1.5)
            unchanged = len(vehicle.heard("MISSION_REQUEST_LIST"))
            vehicle.armed = True        # arming with the id unchanged is no reason to read again
            await asyncio.sleep(1.0)
            after_arm = len(vehicle.heard("MISSION_REQUEST_LIST"))
            # Same number of items, different mission.
            vehicle.stored = [*STORED[:3],
                              _wire(m.MAV_CMD_NAV_LOITER_TO_ALT, 37.4005, -122.1548, 30.0, p2=-75)]
            vehicle.mission_id = 0xBEEF
            return first, unchanged, after_arm, await _next_plan(ws)

    _, got = _fly(ports, scenario, stored=STORED, mission_id=0xC0FFEE)
    first, unchanged, after_arm, second = got
    assert first is not None and first["count"] == 4, "not read on first sight"
    assert unchanged == 1, "an unchanged mission was read again"
    assert after_arm == 1, "armed with the same mission id, and read it again"
    assert second is not None, "PX4 reported a new mission id and gs did not read it"
    assert second["items"][3]["alt"] == 30


def test_the_mission_is_reread_when_its_item_count_changes(ports):
    """An older PX4 sends no mission id; the item count is what there is."""
    async def scenario(vehicle):
        async with _console(ports) as ws:
            first = await _next_plan(ws)
            vehicle.stored = STORED[:3]
            return first, await _next_plan(ws)

    _, (first, second) = _fly(ports, scenario, stored=STORED)
    assert first is not None and first["count"] == 4
    assert second is not None and second["count"] == 3


def test_gs_waits_out_another_stations_transfer_before_reading(ports, monkeypatch):
    """HITL: the AircraftSim host uploads on the shared link and PX4 serves one transfer at a
    time. gs must not answer the host's transfer nor start its own read until it goes quiet."""
    monkeypatch.setattr(B, "PLAN_AUTO_QUIET_MS", 1_500)

    async def scenario(vehicle):
        async with _console(ports) as ws:
            vehicle.foreign_ack = True
            vehicle.foreign_until = time.time() + 1.0
            await asyncio.sleep(0.3)
            vehicle.armed = True            # the arm-time read falls inside the transfer
            return await _next_plan(ws)

    vehicle, held = _fly(ports, scenario, stored=STORED, send_current=False)
    assert held is not None and held["count"] == 4
    asked = vehicle.heard("MISSION_REQUEST_LIST")
    assert asked, "gs never read the mission"
    quiet = asked[0][0] - vehicle.last_foreign
    assert quiet >= B.PLAN_AUTO_QUIET_MS / 1000 - 0.3, (
        f"gs asked for the mission {quiet:.2f}s after the other station's transfer")
    assert not vehicle.heard("MISSION_ITEM_INT"), "gs answered a request addressed to the host"
    assert not vehicle.heard("MISSION_COUNT")


def test_an_automatic_read_that_fails_says_nothing_and_leaves_the_slot_free(ports, monkeypatch):
    """Nobody asked for it, so nobody is told `timeout`."""
    monkeypatch.setattr(B, "MISSION_OP_TIMEOUT_MS", 150)    # one whole read fails in 0.6 s, not 6

    async def scenario(vehicle):
        async with _console(ports) as ws:
            return await recv_until(
                ws, lambda x: x.get("type") in ("mission_ack", "vehicle_mission", "mission"),
                tries=80, timeout=0.04)

    vehicle, noise = _fly(ports, scenario, stored=STORED, serve_readback=False)
    assert len(vehicle.heard("MISSION_REQUEST_LIST")) > B.MISSION_MAX_TRIES, "no read ran to its failure"
    assert noise is None, f"a failed automatic read reached the consoles: {noise}"


def test_mission_current_id_reads_the_extension_field():
    def frame(payload: bytes):
        hdr = bytes([0xFD, len(payload), 0, 0, 0, 1, 1]) + struct.pack("<I", 42)[:3]
        return SimpleNamespace(get_msgbuf=lambda: hdr + payload + b"\x00\x00")

    assert B.mission_current_id(frame(struct.pack("<HHBBI", 1, 4, 0, 0, 0xC0FFEE))) == 0xC0FFEE
    assert B.mission_current_id(frame(struct.pack("<HHBB", 1, 4, 0, 0))) == 0
    # MAVLink 2 drops trailing zero bytes: 0x00000100 arrives as two bytes.
    assert B.mission_current_id(frame(struct.pack("<HHBB", 1, 4, 0, 0) + b"\x00\x01")) == 0x100


# --- item 4c: a reopened link may be a different aircraft --------------------

def test_a_reopened_link_forgets_the_last_aircrafts_track_fence_and_plan():
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1", json_port=0, ws_port=0)
    for i in range(5):
        b._track.add({"lat": 37.4 + i * 1e-3, "lon": -122.1, "alt": 100.0, "connected": True})
    b._last_fence = {"type": "fence", "count": 3, "items": []}
    b._last_mission = {"type": "vehicle_mission", "count": 2, "items": []}
    b._mission_seq = 1
    b._pos_peers["10.0.0.7:14550"] = 40
    b._was_armed = True
    assert b._track.message()["track"], "the fixture drew no track"
    b._on_reopen()
    assert b._track.message()["track"] == [], "the new link inherited the old aircraft's track"
    assert b._last_fence is None, "the new link inherited the old aircraft's fence"
    assert b._last_mission is None and b._mission_seq is None
    assert b._pos_peers == {}, "the position-sender table still names the old link's peers"
    assert b._was_armed is None
