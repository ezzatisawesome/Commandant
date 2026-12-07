"""The simulator's feed says what its run produces (the manifest): gs believes a
feed value only while the manifest it holds names it, carries the manifest to
every console in the frame's `feed`, and forgets it and its values when the feed
goes quiet. A run without solar sends no solar field, so no console has one."""

from __future__ import annotations

import json
import os

os.environ.setdefault("MAVLINK20", "1")

from gs import bridge as B                                         # noqa: E402
from gs import protocol as P                                       # noqa: E402
from gs.bridge import SIM_TRUTH_KEYS, crew_frame, feed_manifest    # noqa: E402

from _helpers import recv_until, run_ws, send_json, stub_bridge, ws_bridge  # noqa: E402

# What AircraftSim's flightlink sends for hitl_5x_motor: the motor and the power
# model, no battery (PX4 reports the board's real packs) and, here, no solar slot.
NO_SOLAR = {"type": "manifest", "run": "r1", "rig": "hitl_5x_motor", "aircraft": "rev7",
            "fields": {"loadW": {"slot": "power", "variant": "sim"},
                       "propW": {"slot": "motor", "variant": "hw"},
                       "motorCurrent": {"slot": "motor", "variant": "hw"},
                       "windN": {"slot": "environment", "variant": "sim"}}}
SOLAR = {"type": "manifest", "run": "r2", "rig": "sitl", "aircraft": "rev7",
         "fields": {"genW": {"slot": "solar", "variant": "sim"},
                    "irradiance": {"slot": "environment", "variant": "sim"},
                    "loadW": {"slot": "power", "variant": "sim"}}}


def _bridge():
    b = stub_bridge(json_port=0)
    b._broadcast = lambda obj: None
    return b


def test_a_value_is_believed_only_while_the_manifest_names_it():
    b = _bridge()
    b._apply_json({"genW": 80.0})
    assert "genW" not in b.latest, "a value with no declared source was believed"
    b._apply_json(NO_SOLAR)
    b._apply_json({"genW": 80.0, "irradiance": 900.0, "loadW": 40.0, "propW": 30.0})
    assert "genW" not in b.latest and "irradiance" not in b.latest, "a solar value from a run without solar"
    assert (b.latest["loadW"], b.latest["propW"]) == (40.0, 30.0)


def test_the_frame_carries_the_manifest_and_a_new_one_drops_what_it_does_not_name():
    b = _bridge()
    b._apply_json(SOLAR)
    b._apply_json({"genW": 80.0, "loadW": 40.0})
    f = b._frame()
    assert f[P.FEED_FRAME_KEY] == {k: SOLAR[k] for k in ("run", "rig", "aircraft", "fields")}
    b._apply_json(NO_SOLAR)                         # the next run, on the same gs
    f = b._frame()
    assert "genW" not in f and f["loadW"] == 40.0
    assert f[P.FEED_FRAME_KEY]["rig"] == "hitl_5x_motor"
    assert f[P.FEED_FRAME_KEY]["fields"]["propW"] == {"slot": "motor", "variant": "hw"}
    assert b.status()["feed"]["run"] == "r1"


def test_a_quiet_feed_is_forgotten(monkeypatch):
    b = _bridge()
    b._apply_json(SOLAR)
    b._apply_json({"genW": 80.0, "loadW": 40.0})
    now = B._mono_ms()
    monkeypatch.setattr(B, "_mono_ms", lambda: now + P.FEED_QUIET_MS - 100)
    assert b._frame()["genW"] == 80.0
    monkeypatch.setattr(B, "_mono_ms", lambda: now + P.FEED_QUIET_MS + 100)
    f = b._frame()
    assert P.FEED_FRAME_KEY not in f and "genW" not in f and "loadW" not in f
    assert b.status()["feed"] is None


def test_a_manifest_that_is_not_one_is_refused():
    owned = B.FEED_KEYS
    assert feed_manifest({**SOLAR, "fields": {"genW": {"slot": "solar", "variant": "real"}}}, owned) is None
    assert feed_manifest({**SOLAR, "fields": {"genW": "solar"}}, owned) is None
    assert feed_manifest({**SOLAR, "rig": {"x": 1}}, owned) is None
    # a field the feed does not own here is left out, not believed
    m = feed_manifest({**SOLAR, "fields": {**SOLAR["fields"], "voltage": {"slot": "battery", "variant": "sim"}}},
                      owned)
    assert m is not None and "voltage" not in m["fields"]
    b = _bridge()
    b._apply_json({**SOLAR, "fields": {"genW": {"slot": "solar", "variant": "real"}}})
    b._apply_json({"genW": 80.0})
    assert "genW" not in b.latest and b.json_rejected == 1


def test_a_crew_console_is_not_told_the_simulated_truths_source_either():
    b = _bridge()
    b._apply_json(SOLAR)
    b._apply_json({"genW": 80.0, "irradiance": 900.0})
    crew = crew_frame(b._frame())
    assert "irradiance" in SIM_TRUTH_KEYS and "irradiance" not in crew
    assert "irradiance" not in crew[P.FEED_FRAME_KEY]["fields"] and crew["genW"] == 80.0


def test_the_manifest_round_trips_from_the_feed_to_a_console(ports):
    bridge = ws_bridge(ports, loops=("json",))

    async def scenario(ws):
        send_json(ports["json"], {"loadW": 41.0, "genW": 7.0}, manifest=NO_SOLAR)
        got = await recv_until(ws, lambda x: x.get("loadW") == 41.0)
        assert got is not None, "the feed never reached the console"
        assert got[P.FEED_FRAME_KEY] == json.loads(json.dumps(
            {k: NO_SOLAR[k] for k in ("run", "rig", "aircraft", "fields")}))
        assert "genW" not in got

    run_ws(bridge, ports, scenario)


def test_the_manifest_may_say_the_run_gives_px4_its_battery_and_the_frame_carries_it():
    sitl = {**SOLAR, P.FEED_PX4_BATTERY_KEY: {"slot": "battery", "variant": "sim"}}
    b = _bridge()
    b._apply_json(sitl)
    assert b._frame()[P.FEED_FRAME_KEY][P.FEED_PX4_BATTERY_KEY] == {"slot": "battery", "variant": "sim"}
    assert feed_manifest({**SOLAR, P.FEED_PX4_BATTERY_KEY: {"slot": "battery", "variant": "model"}},
                         frozenset(P.FEED_KEYS)) is None
    b._apply_json(NO_SOLAR)                     # a HITL run: PX4 reports the board's packs
    assert P.FEED_PX4_BATTERY_KEY not in b._frame()[P.FEED_FRAME_KEY]


def test_the_frame_lists_the_declared_mppts():
    b = stub_bridge(json_port=0, mppts=(124, 125))
    assert b._frame()[P.MPPT_NODES_FRAME_KEY] == [124, 125]


def test_the_frame_lists_the_declared_packs():
    assert stub_bridge(json_port=0, packs=(43, 44))._frame()[P.PACK_NODES_FRAME_KEY] == [43, 44]
    assert stub_bridge(json_port=0)._frame()[P.PACK_NODES_FRAME_KEY] is None
