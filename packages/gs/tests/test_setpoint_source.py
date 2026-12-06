"""PX4 owns the commanded-path overlay; the sim feed's target is never shown.

MEASURED on a live run: the path sat a constant 2310 m from the aircraft, because the sim
projects its setpoint about its own home and the position comes from PX4's estimator."""

from __future__ import annotations

import time

from _helpers import m, px4_link, send_json, with_manifest, ws_bridge
from gs import bridge as B

# The sim's (wrong, origin-shifted) target, and PX4's real one.
JSON_TARGET = {"targetLat": 37.396951, "targetLon": -122.164862}
MAV_TARGET = (37.3975, -122.1358)


def _until(bridge, landed, resend) -> None:
    """Resend (UDP drops what arrives before the socket is bound) until `landed(latest)`."""
    for _ in range(100):
        resend()
        with bridge._lock:
            if landed(bridge.latest):
                return
        time.sleep(0.02)
    raise AssertionError("the bridge never ingested the datagram")


def _feed_target(bridge, port: int, marker: float) -> None:
    """The feed's target, in one datagram with a key the feed owns, so its arrival is seen."""
    payload = {**JSON_TARGET, "targetAlt": 211.5, "genW": marker}
    _until(bridge, lambda latest: latest.get("genW") == marker, lambda: send_json(port, payload))


def _mav_target(bridge, port: int) -> None:
    tx = px4_link(port)
    _until(bridge, lambda latest: "targetLat" in latest,
           lambda: tx.mav.position_target_global_int_send(
               0, m.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, 0,     # type_mask 0: the position is valid
               int(MAV_TARGET[0] * 1e7), int(MAV_TARGET[1] * 1e7), 150.0, 0, 0, 0, 0, 0, 0, 0, 0))
    tx.close()


def test_px4_owns_the_target_whichever_source_speaks_first(ports):
    bridge = ws_bridge(ports, loops=("mav", "json"))

    _feed_target(bridge, ports["json"], 1.0)    # the sim first: the one that used to be shown
    with bridge._lock:
        assert "targetLat" not in bridge.latest and "targetAlt" not in bridge.latest

    _mav_target(bridge, ports["mav"])
    with bridge._lock:
        assert bridge.latest["targetLat"] == MAV_TARGET[0]
        assert bridge.latest["targetLon"] == MAV_TARGET[1]

    _feed_target(bridge, ports["json"], 2.0)
    with bridge._lock:
        assert (bridge.latest["targetLat"], bridge.latest["targetLon"]) == MAV_TARGET
        assert bridge.latest["targetAlt"] == 150.0


def test_the_feeds_target_is_never_shown_however_long_px4_is_quiet(monkeypatch, ports):
    """No timer hands the overlay to the feed: with PX4's setpoint an hour old the feed's
    target is still ignored, and gs has said which keys and why, once."""
    bridge = ws_bridge(ports, loops=())
    said = []
    bridge._broadcast = said.append
    bridge.latest.update({"targetLat": MAV_TARGET[0], "targetLon": MAV_TARGET[1]})
    start = B._mono_ms()
    monkeypatch.setattr(B, "_mono_ms", lambda: start + 3_600_000)
    with_manifest(bridge)
    for _ in range(3):
        bridge._apply_json({**JSON_TARGET, "genW": 80.0})
    assert (bridge.latest["targetLat"], bridge.latest["targetLon"]) == MAV_TARGET
    assert bridge.latest["genW"] == 80.0            # what the feed does own still lands
    assert len(said) == 1 and "targetLat, targetLon" in said[0]["text"]
    assert bridge.status()["feedRefusedKeys"] == ["targetLat", "targetLon"]
