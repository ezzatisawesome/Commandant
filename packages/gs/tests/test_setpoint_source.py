"""Who owns the commanded-path overlay: PX4, or the sim's JSON feed?

The orange path sat 2310 m from the aircraft on a live run, holding a CONSTANT
offset while the aircraft flew 302 m. A distant destination would have closed;
an orbit would have kept a fixed CENTRE. A bias that rides along with the
aircraft means two different origins — the sim projects its setpoint about its
own home (AircraftSim systems/flightlink.py) while the position comes from PX4's
estimator about PX4's origin.

PX4 then won "whenever it was arriving", on a 2 s timer, and the feed's target
came back in the gaps. Now the target has one owner, PX4's
POSITION_TARGET_GLOBAL_INT, and the feed's copy is never shown (bridge.py
FEED_KEYS): these tests hold that in both orders, and that gs says so once.
"""
from __future__ import annotations

import socket
import threading
import time

from gs.bridge import Bridge
from pymavlink import mavutil

# One port trio per test: each Bridge binds its own UDP sockets and its thread
# outlives the test, so sharing ports makes the second test silently talk to the
# first test's bridge (observed as "Address already in use" and a None target).
PORTS = {
    "beats": (14991, 14992, 8791),
    "never": (14993, 14994, 8792),
}

# The sim's (wrong, origin-shifted) target, and PX4's real one.
JSON_TARGET = (37.396951, -122.164862)
MAV_TARGET = (37.3975, -122.1358)


def _bridge(which: str):
    mav, js, ws = PORTS[which]
    return Bridge(
        mavlink_endpoint=f"udpin:127.0.0.1:{mav}",
        json_port=js,
        ws_port=ws,
    ), mav, js


def _send_json(payload: dict, port: int) -> None:
    import json as _json
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.sendto(_json.dumps(payload).encode(), ("127.0.0.1", port))
    s.close()


def _mav_target(port: int) -> None:
    """Feed one usable POSITION_TARGET_GLOBAL_INT straight through the handler."""
    tx = mavutil.mavlink_connection(
        f"udpout:127.0.0.1:{port}", source_system=1, source_component=1,
    )
    tx.mav.position_target_global_int_send(
        0,
        mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
        0,  # type_mask: nothing ignored, so the position is valid
        int(MAV_TARGET[0] * 1e7), int(MAV_TARGET[1] * 1e7), 150.0,
        0, 0, 0, 0, 0, 0, 0, 0,
    )
    tx.close()


def test_px4_owns_the_target_whichever_source_speaks_first():
    bridge, mav_port, js_port = _bridge("beats")
    threading.Thread(target=bridge._mav_loop, daemon=True).start()
    threading.Thread(target=bridge._json_loop, daemon=True).start()
    time.sleep(0.4)

    # The sim claims a target first: this is the one that used to be shown.
    _send_json({"targetLat": JSON_TARGET[0], "targetLon": JSON_TARGET[1], "targetAlt": 211.5}, js_port)
    time.sleep(0.3)
    with bridge._lock:
        assert "targetLat" not in bridge.latest and "targetAlt" not in bridge.latest

    _mav_target(mav_port)
    time.sleep(0.5)
    with bridge._lock:
        assert bridge.latest["targetLat"] == MAV_TARGET[0]
        assert bridge.latest["targetLon"] == MAV_TARGET[1]

    _send_json({"targetLat": JSON_TARGET[0], "targetLon": JSON_TARGET[1], "targetAlt": 211.5}, js_port)
    time.sleep(0.3)
    with bridge._lock:
        assert (bridge.latest["targetLat"], bridge.latest["targetLon"]) == MAV_TARGET
        assert bridge.latest["targetAlt"] == 150.0


def test_the_feeds_target_is_never_shown_however_long_px4_is_quiet(monkeypatch):
    """No timer hands the overlay to the feed: with PX4's setpoint an hour old,
    the feed's target is still ignored, and gs has said which keys and why,
    once."""
    import gs.bridge as B
    bridge, _mav_port, _js_port = _bridge("never")
    said = []
    bridge._broadcast = said.append
    bridge.latest.update({"targetLat": MAV_TARGET[0], "targetLon": MAV_TARGET[1]})
    start = B._mono_ms()
    monkeypatch.setattr(B, "_mono_ms", lambda: start + 3_600_000)
    for _ in range(3):
        bridge._apply_json({"targetLat": JSON_TARGET[0], "targetLon": JSON_TARGET[1], "genW": 80.0})
    assert (bridge.latest["targetLat"], bridge.latest["targetLon"]) == MAV_TARGET
    assert bridge.latest["genW"] == 80.0            # what the feed does own still lands
    assert len(said) == 1 and "targetLat, targetLon" in said[0]["text"]
    assert bridge.status()["feedRefusedKeys"] == ["targetLat", "targetLon"]
