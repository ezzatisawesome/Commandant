"""Who holds command, as every console is told it (gs/presence.py): the holder's name, address and since when,
a takeover that names the taker, and command released when a socket closes or stops answering."""

from __future__ import annotations

import time

import websockets
from _helpers import claim, recv_until, run_served, send, ws_bridge, ws_url

from gs.presence import Presence


def _presence(ws, pred=lambda p: True, tries=200):
    return recv_until(ws, lambda x: x.get("type") == "presence" and pred(x), tries=tries)


def test_every_console_is_told_who_holds_command(ports):
    async def scenario():
        async with websockets.connect(ws_url(ports)) as mac, websockets.connect(ws_url(ports)) as ipad:
            # hello names a console for everyone's list; it grants nothing
            await send(mac, type="hello", name="Ezzat's MacBook")
            await send(ipad, type="hello", name="Ezzat's iPad")
            t0 = int(time.time() * 1000)
            assert (await claim(mac))["ok"] is True
            seen = await _presence(ipad, lambda p: p["commander"] is not None
                                   and all(c["name"] for c in p["clients"]))
            assert seen["commander"]["name"] == "Ezzat's MacBook"
            assert seen["commander"]["addr"] == "127.0.0.1"
            assert abs(seen["commander"]["since"] - t0) < 5000
            assert seen["you"] != seen["commander"]["id"]
            names = {c["name"]: c["commanding"] for c in seen["clients"]}
            assert names == {"Ezzat's MacBook": True, "Ezzat's iPad": False}
            mine = await _presence(mac, lambda p: p["commander"] is not None)
            assert mine["you"] == mine["commander"]["id"]

    run_served(ws_bridge(ports), scenario)


def test_a_takeover_names_the_taker_to_the_one_who_lost_it(ports):
    async def scenario():
        async with websockets.connect(ws_url(ports)) as mac, websockets.connect(ws_url(ports)) as ipad:
            assert (await claim(mac, name="Ezzat's MacBook"))["ok"] is True
            assert (await claim(ipad, cid="c2"))["ok"] is False      # a plain claim never takes it
            assert (await claim(ipad, cid="c3", force=True, name="Ezzat's iPad"))["ok"] is True
            told = await recv_until(mac, lambda x: x.get("type") == "commander")
            assert told["held"] is False
            assert told["text"] == "Ezzat's iPad (127.0.0.1) took command"
            now = await _presence(mac, lambda p: (p["commander"] or {}).get("name") == "Ezzat's iPad")
            assert now is not None

    run_served(ws_bridge(ports), scenario)


def test_command_is_released_when_the_holder_disconnects(ports):
    async def scenario():
        async with websockets.connect(ws_url(ports)) as other:
            async with websockets.connect(ws_url(ports)) as mac:
                assert (await claim(mac, name="mac"))["ok"] is True
                assert await _presence(other, lambda p: p["commander"] is not None)
            freed = await _presence(other, lambda p: p["commander"] is None and len(p["clients"]) == 1)
            assert freed is not None

    run_served(ws_bridge(ports), scenario)


def test_a_silent_holder_loses_command_within_the_ping_timeout(ports):
    """A socket that stops answering (a closed laptop, a dead WiFi) must not keep command: gs's ping finds it
    and closes it within two ping periods."""
    bridge = ws_bridge(ports)
    bridge.ws_ping_s = 0.3

    async def scenario():
        async with websockets.connect(ws_url(ports)) as other:
            silent = await websockets.connect(ws_url(ports), ping_interval=None)
            assert (await claim(silent, name="laptop"))["ok"] is True
            assert await _presence(other, lambda p: p["commander"] is not None)
            silent.transport.pause_reading()       # it hears nothing more, so it answers no ping
            t0 = time.monotonic()
            freed = await _presence(other, lambda p: p["commander"] is None, tries=400)
            assert freed is not None
            assert time.monotonic() - t0 < 4 * bridge.ws_ping_s + 1.0
            silent.transport.abort()

    run_served(bridge, scenario)


def test_the_record_itself():
    p = Presence()
    a, b = object(), object()
    p.join(a, 1000)
    p.join(b, 2000)
    assert p.name(a, "A") and not p.name(a, "A")
    p.take(a, 3000)
    assert p.message(b)["commander"] == {"id": "k1", "name": "A", "addr": "unknown", "since": 3000}
    p.take(a, 9000)                     # holding it again does not restart the clock
    assert p.holder_since == 3000
    assert p.leave(b) is False and p.leave(a) is True
    assert p.message(a)["commander"] is None and p.message(a)["you"] is None
