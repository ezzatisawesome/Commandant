"""Stream control: a rate the autopilot refused used to look exactly like one it took
(the COMMAND_ACK was dropped); it is a tracked, commander-only command now."""

from __future__ import annotations

import pytest

from _helpers import ack_for, claim, m, run_ws, send, start_px4, ws_bridge
from gs.bridge import build_command


def _run_stream(ports, ack_result, msg_id=30, hz=10.0):
    """Claim authority, ask for a rate, return (ack, SET_MESSAGE_INTERVAL params PX4 saw)."""
    seen: list = []

    def on_msg(px4, got):
        if got.get_type() == "COMMAND_LONG":
            if got.command == m.MAV_CMD_SET_MESSAGE_INTERVAL:
                seen.append((got.param1, got.param2))
            px4.mav.command_ack_send(got.command, ack_result)

    bridge = ws_bridge(ports)
    stop = start_px4(ports["mav"], on_msg)

    async def scenario(ws):
        assert (await claim(ws))["ok"] is True
        await send(ws, type="command", id="s1", name="set_message_interval",
                   args={"msgId": msg_id, "hz": hz})
        return await ack_for(ws, "s1", "ack", tries=200)

    return run_ws(bridge, ports, scenario, settle=0.4, stop=stop), seen


def _period_for(seen: list, msg_id: int) -> float:
    """The period asked for `msg_id` (gs also requests 375, 87, 231 itself at startup)."""
    for p1, p2 in seen:
        if round(p1) == msg_id:
            return p2
    raise AssertionError(f"PX4 never saw a SET_MESSAGE_INTERVAL for {msg_id}: {seen}")


def test_stream_change_is_acked(ports):
    ack, seen = _run_stream(ports, m.MAV_RESULT_ACCEPTED, msg_id=30, hz=10.0)
    assert ack is not None, "no ack for a stream rate change"
    assert ack["ok"] is True
    assert ack["result"] == 0
    assert ack["text"] == "accepted"
    assert _period_for(seen, 30) == pytest.approx(100_000, rel=1e-3)


def test_unsupported_rate_says_so(ports):
    """PX4 declining the request used to be indistinguishable from success."""
    ack, _ = _run_stream(ports, m.MAV_RESULT_UNSUPPORTED)
    assert ack is not None
    assert ack["ok"] is False
    assert ack["text"] == "unsupported"


def test_zero_hz_asks_px4_to_stop_the_stream(ports):
    _, seen = _run_stream(ports, m.MAV_RESULT_ACCEPTED, msg_id=147, hz=0)
    assert _period_for(seen, 147) == pytest.approx(-1)   # PX4 reads 0 as "default rate", not "off"


def test_stream_change_needs_authority(ports):
    """A rate change alters what the vehicle transmits for every client, so it is commander-only."""
    async def scenario(ws):
        await send(ws, type="command", id="x1", name="set_message_interval",
                   args={"msgId": 30, "hz": 5})
        ack = await ack_for(ws, "x1", "ack", tries=200)
        assert ack is not None
        assert ack["ok"] is False
        assert ack["text"] == "not commander"

    run_ws(ws_bridge(ports), ports, scenario)


# --- the Hz -> microseconds mapping, which both paths share ------------------

def test_rate_maps_to_microsecond_period():
    cmd, params = build_command("set_message_interval", {"msgId": 30, "hz": 10})
    assert cmd == m.MAV_CMD_SET_MESSAGE_INTERVAL
    assert params[0] == pytest.approx(30)
    assert params[1] == pytest.approx(100_000)
    assert params[2:] == [0, 0, 0, 0, 0]


@pytest.mark.parametrize("msg_id,hz,period_us", [
    (33, 0, -1), (33, 0.0, -1), (33, -1, -1), (33, None, -1),   # no rate = off, and off is -1
    (147, 0.1, 10_000_000),                                     # one sample every ten seconds
])
def test_rate_edge_cases(msg_id, hz, period_us):
    _, params = build_command("set_message_interval", {"msgId": msg_id, "hz": hz})
    assert params[1] == pytest.approx(period_us)


@pytest.mark.parametrize("args", [
    {},                                 # no msgId at all
    {"msgId": None, "hz": 5},
    {"msgId": "ATTITUDE", "hz": 5},     # a label, not an id
    {"msgId": -3, "hz": 5},
    {"msgId": 30, "hz": float("nan")},  # 1e6/nan would be nan on the wire
])
def test_malformed_requests_are_refused(args):
    """The WS handler turns this ValueError into an ok:false ack."""
    with pytest.raises(ValueError):
        build_command("set_message_interval", args)
