"""Command path, authority and link state, against a pymavlink UDP stand-in that ACKs COMMAND_LONG."""

from __future__ import annotations

from _helpers import ack_for, claim, m, recv_until, run_ws, send, send_json, start_px4, ws_bridge
from gs import bridge as bridgemod


def _ack_commands(px4, got):
    if got.get_type() == "COMMAND_LONG":
        px4.mav.command_ack_send(got.command, m.MAV_RESULT_ACCEPTED)


def test_arm_command_acked(ports):
    bridge = ws_bridge(ports)
    stop = start_px4(ports["mav"], _ack_commands)

    async def scenario(ws):
        assert (await claim(ws))["ok"] is True
        await send(ws, type="command", id="a1", name="arm", args={})
        ack = await ack_for(ws, "a1", "ack", tries=200)
        assert ack is not None, "no ack for arm"
        assert ack["ok"] is True
        assert ack["result"] == 0

    run_ws(bridge, ports, scenario, settle=0.4, stop=stop)


def test_non_commander_rejected(ports):
    async def scenario(ws):
        await send(ws, type="command", id="x1", name="arm", args={})    # no claim first
        ack = await ack_for(ws, "x1", "ack", tries=200)
        assert ack is not None
        assert ack["ok"] is False
        assert ack["text"] == "not commander"

    run_ws(ws_bridge(ports), ports, scenario)


def test_link_state_transition(monkeypatch, ports):
    monkeypatch.setattr(bridgemod, "STALE_MS", 200)
    monkeypatch.setattr(bridgemod, "LOST_MS", 600)

    async def scenario(ws):
        send_json(ports["json"], {"genW": 1.0})     # one frame of traffic, then silence
        assert await recv_until(ws, lambda x: x.get("linkState") == "alive", tries=200), "never alive"
        assert await recv_until(ws, lambda x: x.get("linkState") == "stale", tries=50), "never stale"

    run_ws(ws_bridge(ports, loops=("json",)), ports, scenario, settle=0.2)


def test_malformed_messages_keep_socket_and_authority(ports, monkeypatch):
    """A bad `command` (args as a list, main=null) must be acked ok:false, not
    close the socket and silently drop our commander claim."""
    monkeypatch.setattr(bridgemod, "CMD_RETRY_MS", 50)   # no vehicle: the last arm only times out
    bridge = ws_bridge(ports)

    async def scenario(ws):
        assert (await claim(ws))["ok"] is True
        await send(ws, type="command", id="b1", name="set_mode", args=[])
        await send(ws, type="command", id="b2", name="set_mode", args={"main": None})
        await send(ws, type="command", name="arm")                       # no id
        await send(ws, type="param_set", id="p1", name="X", value="nope")
        await send(ws, type="stream", msgId="x", hz="y")
        await ws.send(b"\x00\xff")                                       # binary junk
        await ws.send("[1,2,3]")
        await send(ws, type="mission_push", id="m1", items=[{"kind": "waypoint", "lat": "x"}])
        for mid, mtype in (("b2", None), ("p1", "param_ack"), ("m1", "mission_ack")):
            bad = await ack_for(ws, mid, mtype, tries=200)
            assert bad and bad["ok"] is False, mid
        # Still open, still commander: a well-formed command is accepted for TX.
        await send(ws, type="command", id="ok1", name="arm", args={})
        ack = await ack_for(ws, "ok1", tries=400)
        assert ack is not None and ack["text"] != "not commander"

    run_ws(bridge, ports, scenario)
    assert bridge.handler_errors == 0, "a malformed message reached the mav thread as an exception"
