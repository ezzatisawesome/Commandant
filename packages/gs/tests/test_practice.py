"""Ops plans and practice sessions (gs/practice.py).

The session logic runs on a fake clock; the wiring runs against a real Bridge,
a stand-in PX4 and a stand-in sim API, because the guarantees that matter --
nothing fires without --practice, a link_loss drill really silences gs, a fault
reaches the sim and PX4 as the right bytes -- are properties of the wiring.
"""

from __future__ import annotations

import asyncio
import json
import math
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import websockets

from gs.bridge import JSON_ONLY_KEYS, SCENE_KEYS, SIM_TRUTH_KEYS, Bridge
from gs.practice import (OpsPlanError, Practice, duration_ms, inject_command, sim_records,
                         validate_ops_plan)
from pymavlink import mavutil

m = mavutil.mavlink


def plan(*faults, stations=()):
    return {"name": "drill", "vlosM": 800, "stations": list(stations), "faults": list(faults)}


def fault(fid, kind="gust", trigger=None, expect=None, label="", **params):
    return {"id": fid, "kind": kind, "label": label, "trigger": trigger or {"at": "manual"},
            "params": params, "expect": expect}


# --- validation ----------------------------------------------------------------

def test_plan_defaults_are_filled_and_roles_checked():
    p = validate_ops_plan(plan(fault("g1"), stations=[
        {"id": "s1", "role": "pic", "name": "Pilot", "lat": 37.4, "lon": -122.1}]))
    assert p["stations"][0]["eyeM"] == 1.7
    assert p["faults"][0]["params"] == {"speedMps": 6.0, "fromDeg": 270.0, "rampS": 8.0, "holdS": 30.0}
    with pytest.raises(OpsPlanError, match="role"):
        validate_ops_plan(plan(stations=[{"id": "s", "role": "boss", "lat": 0, "lon": 0}]))


@pytest.mark.parametrize("bad, why", [
    (fault("f", kind="meteor"), "kind"),
    (fault("f", speedMps=80), "speedMps"),
    (fault("f", kind="link_loss", durationS=0), "durationS"),      # never latched
    (fault("f", kind="gps_loss", bogus=1), "takes no bogus"),
    (fault("f", trigger={"at": "waypoint", "seq": -1}), "seq"),
    (fault("f", expect={"mode": "rtl; rm -rf"}), "expect.mode"),
    (fault("f", kind="rail_fault", rail="../x"), "rail"),
])
def test_a_fault_gs_cannot_fire_safely_is_refused_by_name(bad, why):
    with pytest.raises(OpsPlanError, match=why):
        validate_ops_plan(plan(bad))


def test_ids_are_unique_across_stations_and_faults():
    with pytest.raises(OpsPlanError, match="twice"):
        validate_ops_plan(plan(fault("x"), stations=[{"id": "x", "role": "vo", "lat": 0, "lon": 0}]))


# --- what a fault does ---------------------------------------------------------

def test_a_gust_from_the_west_blows_the_air_east():
    recs = {r["path"]: r for r in sim_records(validate_ops_plan(plan(
        fault("g", speedMps=6, fromDeg=270, rampS=8)))["faults"][0])}
    assert math.isclose(recs["env.wind_e"]["to"], 6.0, abs_tol=1e-3)
    assert math.isclose(recs["env.wind_n"]["to"], 0.0, abs_tol=1e-3)
    # Rides on the ambient wind rather than replacing it.
    assert recs["env.wind_e"]["shape"] == "ramp_offset" and recs["env.wind_e"]["t1_s"] == 8


def test_sensor_faults_use_px4_inject_failure_and_undo_it():
    f = validate_ops_plan(plan(fault("g", kind="gps_loss")))["faults"][0]
    cmd, on = inject_command(f, True)
    _, off = inject_command(f, False)
    assert cmd == m.MAV_CMD_INJECT_FAILURE
    assert on[:2] == [m.FAILURE_UNIT_SENSOR_GPS, m.FAILURE_TYPE_OFF]
    assert off[:2] == [m.FAILURE_UNIT_SENSOR_GPS, m.FAILURE_TYPE_OK]


def test_durations():
    faults = validate_ops_plan(plan(fault("a", rampS=5, holdS=10),
                                    fault("b", kind="rail_fault")))["faults"]
    assert duration_ms(faults[0]) == 15000
    assert duration_ms(faults[1]) is None        # latched until cleared by hand


# --- the session, on a fake clock ------------------------------------------------

class Rig:
    def __init__(self, enabled=True):
        self.actions: list[tuple[str, str]] = []
        self.p = Practice(enabled, execute=lambda a, f: self.actions.append((a, f["id"])))


def test_nothing_fires_without_practice_mode():
    r = Rig(enabled=False)
    r.p.set_plan(plan(fault("g")))           # holding a plan is fine
    with pytest.raises(OpsPlanError, match="--practice"):
        r.p.start(0, armed=True)
    assert r.actions == []


def test_time_triggers_count_from_the_arm_not_the_start():
    r = Rig()
    r.p.set_plan(plan(fault("g", trigger={"at": "time", "s": 60})))
    r.p.start(0, armed=False)
    r.p.tick(100_000, armed=False, mode="MANUAL", mission_seq=None)   # 100 s on the ground
    assert r.actions == []
    r.p.tick(100_000, armed=True, mode="AUTO.TAKEOFF", mission_seq=0)  # T+0
    r.p.tick(159_000, armed=True, mode="AUTO.MISSION", mission_seq=1)
    assert r.actions == []
    r.p.tick(160_000, armed=True, mode="AUTO.MISSION", mission_seq=1)
    assert r.actions == [("fire", "g")]
    # ...and it ends itself when its ramp and hold have run (8 + 30 s).
    r.p.tick(198_000, armed=True, mode="AUTO.MISSION", mission_seq=1)
    assert r.actions == [("fire", "g"), ("clear", "g")]


def test_a_live_fault_starts_a_session_fires_at_once_and_joins_the_plan():
    r = Rig()
    msg = r.p.inject({"id": "live1", "kind": "gps_loss", "params": {"durationS": 20},
                      "trigger": {"at": "time", "s": 999}}, 5_000, armed=True)
    assert msg == "practice started; fired"
    assert r.actions == [("fire", "live1")]
    assert r.p.active and r.p.plan["faults"][0]["trigger"] == {"at": "manual"}
    # A second one joins the running session; the first is untouched.
    assert r.p.inject({"id": "live2", "kind": "gust"}, 6_000, armed=True) == "fired"
    assert [f["id"] for f in r.p.plan["faults"]] == ["live1", "live2"]
    assert r.actions == [("fire", "live1"), ("fire", "live2")]
    # The same limits as a planned fault; nothing fires and the plan is kept.
    with pytest.raises(OpsPlanError, match="speedMps"):
        r.p.inject({"id": "x", "kind": "gust", "params": {"speedMps": 99}}, 7_000, armed=True)
    with pytest.raises(OpsPlanError, match="used twice"):
        r.p.inject({"id": "live1", "kind": "cloud"}, 7_000, armed=True)
    assert len(r.p.plan["faults"]) == 2 and len(r.actions) == 2


def test_no_live_fault_without_practice_mode():
    r = Rig(enabled=False)
    with pytest.raises(OpsPlanError, match="--practice"):
        r.p.inject({"id": "x", "kind": "gust"}, 0, armed=True)
    assert r.actions == [] and r.p.plan is None


def test_waypoint_trigger_fires_once_on_arrival():
    r = Rig()
    r.p.set_plan(plan(fault("w", kind="gps_loss", trigger={"at": "waypoint", "seq": 3})))
    r.p.start(0, armed=True)
    for seq in (1, 2, 3, 3, 3):
        r.p.tick(1000, armed=True, mode="AUTO.MISSION", mission_seq=seq)
    assert r.actions == [("fire", "w")]


def test_response_is_graded_against_the_expected_mode():
    r = Rig()
    r.p.set_plan(plan(fault("ok", kind="link_loss", expect={"mode": "AUTO.RTL", "withinS": 30}),
                      fault("late", kind="gps_loss", expect={"mode": "AUTO.LOITER", "withinS": 10})))
    r.p.start(0, armed=True)
    r.p.tick(0, True, "AUTO.MISSION", 1)
    r.p.fire("ok", 1000)
    r.p.fire("late", 1000)
    r.p.note_result("ok", "fire", True, "")
    r.p.note_result("late", "fire", True, "")
    r.p.tick(13_500, True, "AUTO.RTL", 1)
    ev = {e["faultId"]: e for e in r.p.message(13_500, 0)["events"]}
    assert ev["ok"]["verdict"]["state"] == "pass" and ev["ok"]["verdict"]["responseS"] == 12.5
    assert ev["late"]["verdict"]["state"] == "fail"
    assert "AUTO.RTL" in ev["late"]["verdict"]["text"]


def test_a_fault_that_never_happened_is_not_graded():
    r = Rig()
    r.p.set_plan(plan(fault("g", expect={"mode": "AUTO.RTL"})))
    r.p.start(0, armed=True)
    r.p.fire("g", 0)
    r.p.note_result("g", "fire", False, "no sim API")
    r.p.tick(60_000, True, "AUTO.MISSION", 0)
    ev = r.p.message(60_000, 0)["events"][0]
    assert ev["state"] == "failed" and ev.get("verdict") is None


def test_stopping_clears_every_active_fault_and_locks_nothing():
    r = Rig()
    r.p.set_plan(plan(fault("a", kind="rail_fault"), fault("b", trigger={"at": "time", "s": 999})))
    r.p.start(0, armed=True)
    r.p.fire("a", 0)
    with pytest.raises(OpsPlanError, match="stop the practice"):
        r.p.set_plan(plan())
    r.p.stop(5000)
    assert ("clear", "a") in r.actions
    states = {e["faultId"]: e["state"] for e in r.p.message(5000, 0)["events"]}
    assert states == {"a": "cleared", "b": "skipped"}
    r.p.set_plan(plan())                      # free again


# --- the wiring ------------------------------------------------------------------

class FakeSim(BaseHTTPRequestHandler):
    calls: list = []

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        FakeSim.calls.append((self.path, body))
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"active": []}')

    def log_message(self, *a):
        pass


def fake_px4(port, stop, seen):
    """Heartbeats armed in AUTO.MISSION, ACKs INJECT_FAILURE, counts GCS heartbeats."""
    px4 = mavutil.mavlink_connection(f"udpout:127.0.0.1:{port}", source_system=1, source_component=1)
    mission = (4 << 16) | (4 << 24)
    last = 0.0
    while not stop.is_set():
        if time.time() - last > 0.1:
            px4.mav.heartbeat_send(m.MAV_TYPE_FIXED_WING, m.MAV_AUTOPILOT_PX4, 128 | 1, mission,
                                   m.MAV_STATE_ACTIVE)
            last = time.time()
        msg = px4.recv_match(blocking=True, timeout=0.05)
        if msg is None:
            continue
        if msg.get_type() == "HEARTBEAT" and msg.type == m.MAV_TYPE_GCS:
            seen.setdefault("gcs_hb", []).append(time.time())
        if msg.get_type() == "COMMAND_LONG" and msg.command == m.MAV_CMD_INJECT_FAILURE:
            seen.setdefault("inject", []).append((msg.param1, msg.param2))
            px4.mav.command_ack_send(msg.command, m.MAV_RESULT_ACCEPTED, 0, 0, 255, 0)


async def recv_until(ws, pred, tries=200):
    for _ in range(tries):
        try:
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=0.5))
        except asyncio.TimeoutError:
            continue
        if pred(msg):
            return msg
    return None


def run_bridge(ports, practice, scenario):
    sim = ThreadingHTTPServer(("127.0.0.1", 0), FakeSim)
    threading.Thread(target=sim.serve_forever, daemon=True).start()
    FakeSim.calls = []
    bridge = Bridge(mavlink_endpoint=f"udpin:127.0.0.1:{ports['mav']}", json_port=ports["json"],
                    ws_port=ports["ws"], practice=practice,
                    sim_api=f"http://127.0.0.1:{sim.server_address[1]}")
    threading.Thread(target=bridge._mav_loop, daemon=True).start()
    threading.Thread(target=bridge._json_loop, daemon=True).start()
    stop, seen = threading.Event(), {}
    threading.Thread(target=fake_px4, args=(ports["mav"], stop, seen), daemon=True).start()

    async def main():
        serve = asyncio.create_task(bridge._serve())
        await asyncio.sleep(0.5)
        try:
            async with websockets.connect(f"ws://127.0.0.1:{ports['ws']}") as ws:
                await ws.send(json.dumps({"type": "claim", "id": "c"}))
                await recv_until(ws, lambda x: x.get("type") == "ack" and x.get("id") == "c")
                await scenario(ws, bridge, seen)
        finally:
            serve.cancel()

    try:
        asyncio.run(main())
    finally:
        stop.set()
        sim.shutdown()
    return seen


async def share(ws, p):
    await ws.send(json.dumps({"type": "ops_push", "id": "o", "plan": p}))
    return await recv_until(ws, lambda x: x.get("type") == "ops_ack")


async def ask(ws, **msg):
    await ws.send(json.dumps({"id": "p", **msg}))
    return await recv_until(ws, lambda x: x.get("type") == "practice_ack")


def test_without_practice_mode_the_plan_shares_but_nothing_fires(ports):
    async def scenario(ws, bridge, seen):
        assert (await share(ws, plan(fault("g"))))["ok"]
        ack = await ask(ws, type="practice_start")
        assert not ack["ok"] and "--practice" in ack["text"]
        # Frames do not claim practice when it is off.
        frame = await recv_until(ws, lambda x: x.get("type") == "telemetry")
        assert "practice" not in frame
    run_bridge(ports, False, scenario)
    assert FakeSim.calls == []


def test_a_gust_reaches_the_sim_and_a_late_console_sees_the_session(ports):
    async def scenario(ws, bridge, seen):
        assert (await share(ws, plan(fault("g", label="west gust"))))["ok"]
        assert (await ask(ws, type="practice_start"))["ok"]
        assert (await ask(ws, type="fault_fire", faultId="g"))["ok"]
        active = await recv_until(ws, lambda x: x.get("type") == "practice"
                                  and x["events"][0]["state"] == "active")
        assert active is not None, "the sim's accept never made it active"
        frame = await recv_until(ws, lambda x: x.get("type") == "telemetry")
        assert frame["practice"] is True
        async with websockets.connect(f"ws://127.0.0.1:{ports['ws']}") as late:
            ops = await recv_until(late, lambda x: x.get("type") == "ops", tries=5)
            sess = await recv_until(late, lambda x: x.get("type") == "practice", tries=5)
            # Crew: a session is on, and nothing about what was planted.
            assert ops["plan"]["faults"] == [] and sess["active"] and sess["events"] == []
        assert (await ask(ws, type="practice_stop"))["ok"]
        await asyncio.sleep(0.5)
    run_bridge(ports, True, scenario)
    paths = [(p, b.get("path")) for p, b in FakeSim.calls]
    assert ("/api/disturb", "env.wind_e") in paths and ("/api/disturb", "env.wind_n") in paths
    assert ("/api/disturb/clear", "env.wind_e") in paths, "stop did not clear the gust"


def test_gps_loss_goes_to_px4_and_its_ack_comes_back(ports):
    async def scenario(ws, bridge, seen):
        await share(ws, plan(fault("gps", kind="gps_loss", durationS=1)))
        await ask(ws, type="practice_start")
        await ask(ws, type="fault_fire", faultId="gps")
        line = await recv_until(ws, lambda x: x.get("type") == "statustext"
                                and "practice" in x["text"] and "injected" in x["text"])
        assert line is not None and "PX4" in line["text"]
        cleared = await recv_until(ws, lambda x: x.get("type") == "statustext"
                                   and "cleared" in x.get("text", ""))
        assert cleared is not None, "the 1 s fault did not undo itself"
    seen = run_bridge(ports, True, scenario)
    assert (m.FAILURE_UNIT_SENSOR_GPS, m.FAILURE_TYPE_OFF) in seen["inject"]
    assert (m.FAILURE_UNIT_SENSOR_GPS, m.FAILURE_TYPE_OK) in seen["inject"]


def test_link_loss_silences_gs_both_ways_and_ends_on_time(ports):
    async def scenario(ws, bridge, seen):
        await share(ws, plan(fault("ll", kind="link_loss", durationS=3)))
        await ask(ws, type="practice_start")
        await asyncio.sleep(1.5)
        t0 = time.time()
        await ask(ws, type="fault_fire", faultId="ll")
        lost = await recv_until(ws, lambda x: x.get("type") == "telemetry"
                                and x["linkState"] != "alive")
        assert lost is not None, "the crew's console never saw the link go"
        await asyncio.sleep(3.5)
        back = await recv_until(ws, lambda x: x.get("type") == "telemetry"
                                and x["linkState"] == "alive")
        assert back is not None, "the link never came back"
        seen["window"] = (t0, t0 + 3)
    seen = run_bridge(ports, True, scenario)
    t0, t1 = seen["window"]
    during = [t for t in seen["gcs_hb"] if t0 + 0.3 < t < t1 - 0.3]
    assert during == [], "gs kept heartbeating to PX4 through a link_loss drill"
    assert any(t > t1 for t in seen["gcs_hb"]), "gs never resumed its GCS heartbeat"


def test_a_live_gust_reaches_the_sim_and_every_console_hears_of_it(ports):
    async def scenario(ws, bridge, seen):
        r = await ask(ws, type="fault_inject", fault={"id": "now", "kind": "gust", "params": {"speedMps": 9}})
        assert r["ok"], r
        ops = await recv_until(ws, lambda x: x.get("type") == "ops" and x["plan"] and x["plan"]["faults"])
        assert ops["plan"]["faults"][0]["id"] == "now"
        active = await recv_until(ws, lambda x: x.get("type") == "practice"
                                  and x["events"] and x["events"][0]["state"] == "active")
        assert active is not None and active["active"]
        assert (await ask(ws, type="practice_stop"))["ok"]
        await asyncio.sleep(0.5)
    run_bridge(ports, True, scenario)
    assert ("/api/disturb", "env.wind_e") in [(p, b.get("path")) for p, b in FakeSim.calls]


def test_the_drill_is_blind_to_everyone_but_the_commander(ports):
    async def scenario(ws, bridge, seen):
        crew_plan = plan(fault("g", label="west gust", trigger={"at": "time", "s": 600}),
                         stations=[{"id": "p", "role": "pic", "name": "PIC", "lat": 37.4, "lon": -122.15}])
        async with websockets.connect(f"ws://127.0.0.1:{ports['ws']}") as crew:
            assert (await share(ws, crew_plan))["ok"]
            ops = await recv_until(crew, lambda x: x.get("type") == "ops")
            assert ops["plan"]["faults"] == [], "the crew was shown the planted faults"
            assert ops["plan"]["stations"][0]["name"] == "PIC", "the crew lost where it stands"
            mine = await recv_until(ws, lambda x: x.get("type") == "ops")
            assert mine["plan"]["faults"][0]["label"] == "west gust"

            assert (await ask(ws, type="fault_inject", fault={"id": "now", "kind": "gps_loss", "params": {"durationS": 5}}))["ok"]
            boss = await recv_until(ws, lambda x: x.get("type") == "practice" and x["events"])
            assert boss is not None and boss["active"]
            sess = await recv_until(crew, lambda x: x.get("type") == "practice" and x["active"])
            assert sess["events"] == [], "the crew was told which fault fired"
            said = await recv_until(crew, lambda x: x.get("type") == "statustext"
                                    and x["text"].startswith("practice:"), tries=6)
            assert said is None, f"the crew's log announced the fault: {said}"
            ops = await recv_until(crew, lambda x: x.get("type") == "ops", tries=10)
            assert ops is None or ops["plan"]["faults"] == []

            # Command changes hands, and the drill with it.
            await crew.send(json.dumps({"type": "claim", "id": "t", "force": True}))
            got = await recv_until(crew, lambda x: x.get("type") == "ops")
            assert {f["id"] for f in got["plan"]["faults"]} == {"g", "now"}
            demoted = await recv_until(ws, lambda x: x.get("type") == "ops")
            assert demoted["plan"]["faults"] == []
            await crew.send(json.dumps({"type": "practice_stop", "id": "s"}))
            await recv_until(crew, lambda x: x.get("type") == "practice_ack")
            await asyncio.sleep(0.3)
    run_bridge(ports, True, scenario)


def test_the_crew_gets_only_what_the_aircraft_could_send(ports):
    """No truth about the simulated world reaches a crew console: a gust is to
    be found in PX4's wind estimate, not in the sim's wind model."""
    import socket
    async def scenario(ws, bridge, seen):
        feed = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        async with websockets.connect(f"ws://127.0.0.1:{ports['ws']}") as crew:
            for _ in range(20):
                feed.sendto(json.dumps({"windN": 3.0, "windE": -1.0, "windD": 0.0, "irradiance": 420.0,
                                        "genW": 80.0, "sunEpochMs": 1782073407513, "truthLat": 37.4,
                                        "truthLon": -122.15, "truthAlt": 170.0, "daylight": 1.0,
                                        "cloudCover": 0.8}).encode(),
                            ("127.0.0.1", ports["json"]))
                await asyncio.sleep(0.05)
            mine = await recv_until(ws, lambda x: x.get("type") == "telemetry" and "irradiance" in x)
            assert mine is not None and mine["windN"] == 3.0, "the commander lost the sim's values"
            theirs = await recv_until(crew, lambda x: x.get("type") == "telemetry" and "sunEpochMs" in x)
            assert theirs is not None
            assert not SIM_TRUTH_KEYS & theirs.keys(), "the crew was handed the simulated world's truth"
            # What they could see outside, and their own aircraft's power, they keep.
            assert theirs["cloudCover"] == 0.8 and theirs["truthLat"] == 37.4 and theirs["genW"] == 80.0
        feed.close()
    run_bridge(ports, True, scenario)


def test_only_the_sims_side_channel_is_withheld_or_drawn():
    # Anything PX4 reports is what the real aircraft reports: never withheld,
    # and never overridden by the scene.
    assert SIM_TRUTH_KEYS <= JSON_ONLY_KEYS and SCENE_KEYS <= JSON_ONLY_KEYS
    assert not SIM_TRUTH_KEYS & SCENE_KEYS


def test_a_viewer_cannot_run_a_drill(ports):
    async def scenario(ws, bridge, seen):
        await share(ws, plan(fault("g")))
        async with websockets.connect(f"ws://127.0.0.1:{ports['ws']}") as other:
            await other.send(json.dumps({"type": "practice_start", "id": "x"}))
            ack = await recv_until(other, lambda x: x.get("type") == "practice_ack")
            assert not ack["ok"] and ack["text"] == "not commander"
            await other.send(json.dumps({"type": "ops_push", "id": "y", "plan": plan()}))
            ack = await recv_until(other, lambda x: x.get("type") == "ops_ack")
            assert not ack["ok"]
    run_bridge(ports, True, scenario)
