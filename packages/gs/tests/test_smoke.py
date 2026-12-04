"""Phase 0 smoke: a flightlink JSON frame in on UDP comes back merged over the WS; pure decoders."""

from __future__ import annotations

import pytest

from _helpers import recv_until, run_ws, send_json, ws_bridge
from gs.bridge import decode_mode, pwm_pct


@pytest.mark.parametrize("pwm,pct", [(1500, 0), (2000, 100), (1000, -100), (3000, 100), (0, -100)])
def test_pwm_pct(pwm, pct):
    assert pwm_pct(pwm) == pct      # the last two are clamped


@pytest.mark.parametrize("custom_mode,name", [
    (1 << 16, "MANUAL"),
    ((4 << 16) | (2 << 24), "AUTO.TAKEOFF"),
    ((4 << 16) | (3 << 24), "AUTO.LOITER"),
])
def test_decode_mode(custom_mode, name):
    assert decode_mode(custom_mode) == name


def test_json_to_ws_roundtrip(ports):
    async def scenario(ws):
        # lat/mode/voltage are keys the feed does not own (FEED_KEYS): those are MAVLink's.
        send_json(ports["json"], {"lat": 37.4, "mode": "AUTO.LOITER", "voltage": 24.3,
                                  "genW": 120.0, "loadW": 45.5, "truthLat": 37.4})
        got = await recv_until(ws, lambda x: x.get("genW") == 120.0, tries=20, timeout=1.0)
        assert got is not None
        assert got["genW"] == 120.0 and got["loadW"] == 45.5 and got["truthLat"] == 37.4
        assert "lat" not in got and "mode" not in got and "voltage" not in got
        assert got["connected"] is True  # just saw traffic
        assert "t" in got

    run_ws(ws_bridge(ports, loops=("json",)), ports, scenario)
