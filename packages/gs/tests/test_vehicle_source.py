"""What the vehicle is, is declared: `--vehicle mavlink` or `--vehicle feed`.

A flight-dynamics-only rig has no autopilot, so its flight state and battery
come on the simulator's JSON feed. gs used to work that out for itself (the
feed owned them "until a vehicle was seen"); HEAD then gave them to MAVLink
always, which left such a rig with a blank console. Now the operator says
which, there is no default, the frame carries it and the session records it.
"""

from __future__ import annotations

import asyncio
import json
import sys

import pytest

from gs import bridge as bridgemod
from gs import replay
from gs.__main__ import main
from gs.bridge import FEED_KEYS, FEED_VEHICLE_KEYS, Bridge

FEED_FRAME = {"lat": 37.4, "lon": -122.1, "alt": 120.0, "roll": 0.1, "airspeed": 14.0,
              "armed": True, "mode": "CRUISE", "voltage": 24.1, "current": -3.0,
              "batteryRemaining": 71, "genW": 50.0, "targetLat": 37.5}


def _main(monkeypatch, *argv, env=()):
    for name in ("GS_VEHICLE", "GS_MAVLINK", "GS_MPPTS", "GS_WAIT_FOR_PORT"):
        monkeypatch.delenv(name, raising=False)
    for name, value in env:
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(sys, "argv", ["gs", "--no-log", *argv])
    started = []
    monkeypatch.setattr(Bridge, "run", lambda self: started.append(self))
    monkeypatch.setattr(Bridge, "run_replay", lambda self, *a: started.append(self))
    return main(), started


def test_the_vehicle_has_no_default(monkeypatch, capsys):
    rc, started = _main(monkeypatch, "--mavlink", "udpin:127.0.0.1:1")
    err = capsys.readouterr().err
    assert rc == 2 and not started
    assert "gs needs to be told what the vehicle is, and --vehicle was not given." in err
    assert "--vehicle mavlink" in err and "--vehicle feed" in err and "There is no default." in err
    rc, started = _main(monkeypatch, "--vehicle", "px4", "--mavlink", "udpin:127.0.0.1:1")
    assert rc == 2 and not started and "--vehicle 'px4' is not one gs knows." in capsys.readouterr().err


def test_feed_opens_no_mavlink_link_and_refuses_one_given_as_well(monkeypatch, capsys):
    rc, started = _main(monkeypatch, env=[("GS_VEHICLE", "feed")])
    assert rc == 0 and started[0].vehicle_source == "feed" and started[0].mavlink_endpoint is None
    rc, started = _main(monkeypatch, "--vehicle", "feed", "--mavlink", "udpin:127.0.0.1:1")
    assert rc == 2 and not started
    assert "--vehicle feed opens no MAVLink link" in capsys.readouterr().err
    rc, started = _main(monkeypatch, "--vehicle", "mavlink", "--mavlink", "udpin:127.0.0.1:1",
                        "--mppts", "124,125")
    assert rc == 0 and (started[0].vehicle_source, started[0].mppts) == ("mavlink", (124, 125))


def test_a_feed_session_starts_no_mav_thread_and_records_what_it_is(monkeypatch, tmp_path):
    names = []
    monkeypatch.setattr(bridgemod.asyncio, "run", lambda coro: coro.close())
    b = Bridge(vehicle="feed", log_dir=str(tmp_path), json_port=0, ws_port=0)
    monkeypatch.setattr(b.watchdog, "start", lambda: None)
    b._mav_loop = lambda: names.append("_mav_loop")
    b._json_loop = lambda: names.append("_json_loop")
    b.run()
    assert names == ["_json_loop"]
    session = json.loads(b.flight_log.events_path.read_text().splitlines()[0])
    assert (session["kind"], session["vehicle"], session["endpoint"]) == ("session", "feed", None)
    assert "with no MAVLink vehicle" in session["text"]
    assert replay.recorded_vehicle(b.flight_log.path) == "feed"
    with pytest.raises(ValueError, match="remove one"):
        Bridge(vehicle="feed", mavlink_endpoint="udpin:127.0.0.1:1").run()
    with pytest.raises(ValueError, match="vehicle must be one of mavlink, feed"):
        Bridge(vehicle="auto")


def test_the_feed_owns_flight_state_and_battery_only_when_it_is_the_vehicle():
    assert not FEED_KEYS & FEED_VEHICLE_KEYS
    said = []
    b = Bridge(vehicle="feed", json_port=0, ws_port=0)
    b._broadcast = said.append
    b._apply_json(dict(FEED_FRAME, alt=True, mode=["x"]))        # wrong types are still refused
    L = b.latest
    assert (L["lat"], L["armed"], L["voltage"], L["genW"]) == (37.4, True, 24.1, 50.0)
    assert "alt" not in L and "mode" not in L and "targetLat" not in L
    assert L["batterySource"] == "feed"
    assert [s["text"] for s in said] == [
        "gs: the simulator's JSON feed sent unusable values for alt, mode (wrong type or out of "
        "range). They are ignored, so those readings are missing or old. Said once.",
        "gs: the simulator's JSON feed sent targetLat. Only an autopilot has those, and this "
        "session has none (--vehicle feed), so the feed's copy is ignored. Said once per key."]

    b = Bridge(vehicle="mavlink", mavlink_endpoint="udpin:127.0.0.1:1", json_port=0, ws_port=0)
    b._broadcast = lambda obj: None
    b._apply_json(FEED_FRAME)
    assert b.latest.get("genW") == 50.0 and not FEED_VEHICLE_KEYS & set(b.latest)


def test_every_frame_and_the_status_say_who_the_vehicle_is():
    for vehicle, kw in (("feed", {}), ("mavlink", {"mavlink_endpoint": "udpin:127.0.0.1:1"})):
        b = Bridge(vehicle=vehicle, json_port=0, ws_port=0, **kw)
        sent = []
        b._clients = {object()}
        real = bridgemod.websockets.broadcast
        bridgemod.websockets.broadcast = lambda clients, payload: sent.append(json.loads(payload))
        try:
            b._broadcast_tick()
        finally:
            bridgemod.websockets.broadcast = real
        assert sent[0]["vehicleSource"] == vehicle and b.status()["vehicleSource"] == vehicle


def test_a_feed_session_refuses_command_in_words():
    b = Bridge(vehicle="feed", json_port=0, ws_port=0)
    sent = []

    class Ws:
        async def send(self, payload):
            sent.append(json.loads(payload))
    asyncio.run(b._on_ws_message(Ws(), json.dumps({"type": "claim", "id": "c1"})))
    assert b._commander is None and sent == [{
        "type": "ack", "id": "c1", "ok": False, "result": -1,
        "text": "this session has no MAVLink vehicle (--vehicle feed): there is nothing to command"}]


def test_a_replay_is_read_the_way_it_was_flown(monkeypatch, tmp_path, capsys):
    tlog = tmp_path / "flight.tlog"
    tlog.write_bytes(b"")
    events = tmp_path / "flight.events.jsonl"
    # No session line: gs will not guess who owned flight state.
    rc, started = _main(monkeypatch, "--replay", str(tlog))
    err = capsys.readouterr().err
    assert rc == 2 and not started
    assert "flight.tlog does not say what its vehicle was" in err
    assert "--replay-owner mavlink | feed" in err
    rc, started = _main(monkeypatch, "--replay", str(tlog), "--replay-owner", "feed")
    assert rc == 0 and started[0].vehicle_source == "feed"
    # The recording says: no flag needed, and a flag that disagrees is refused.
    events.write_text('not json\n{"kind":"link"}\n'
                      '{"kind":"session","vehicle":"mavlink","mppts":[124,125]}\n')
    rc, started = _main(monkeypatch, "--replay", str(tlog))
    assert rc == 0 and (started[0].vehicle_source, started[0].mppts) == ("mavlink", (124, 125))
    rc, started = _main(monkeypatch, "--replay", str(tlog), "--replay-owner", "feed")
    assert rc == 2 and "was recorded with --vehicle mavlink" in capsys.readouterr().err
    # A feed recording replays its flight state from the sidecar.
    b = Bridge(vehicle=replay.replay_owner(tlog, "mavlink", ("mavlink", "feed")), json_port=0, ws_port=0)
    b._apply_json(FEED_FRAME)
    assert "lat" not in b.latest
    events.write_text('{"kind":"session","vehicle":"feed"}\n')
    b = Bridge(vehicle=replay.replay_owner(tlog, None, ("mavlink", "feed")), json_port=0, ws_port=0)
    b._broadcast = lambda obj: None
    b._apply_json(FEED_FRAME)
    assert b.latest["lat"] == 37.4


def test_the_start_script_and_the_docs_declare_the_vehicle():
    from pathlib import Path
    root = Path(__file__).parents[3]
    script = (root / "start-gs-relay.sh").read_text()
    assert script.count('--vehicle "$GS_VEHICLE"') == 2 and "GS_VEHICLE is not set" in script
    for doc in ("README.md", "packages/gs/README.md", "docs/ws-contract.md"):
        assert "--vehicle" in (root / doc).read_text(), doc
