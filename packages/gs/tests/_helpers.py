"""The stand-ins every test file shares: fake MAVLink messages and connections,
bridges with a captured loop, and the "serve, connect a console, claim" preamble."""

from __future__ import annotations

import asyncio
import json
import socket
import threading
import time
from types import SimpleNamespace

import websockets

# Importing the bridge first sets MAVLINK20=1 so pymavlink loads the v2 dialect.
from gs.bridge import FEED_KEYS, FEED_VEHICLE_KEYS, Bridge
from pymavlink import mavutil

m = mavutil.mavlink
MISSION_MODE = (4 << 16) | (4 << 24)      # PX4 custom_mode for AUTO.MISSION


# --- messages as pymavlink presents them -------------------------------------

def msg(mtype: str, src=(1, 1), **fields):
    ns = SimpleNamespace(**fields)
    ns.get_type = lambda: mtype
    ns.get_srcSystem = lambda: src[0]
    ns.get_srcComponent = lambda: src[1]
    return ns


def heartbeat(src=(1, 1), **over):
    f = dict(type=m.MAV_TYPE_FIXED_WING, autopilot=m.MAV_AUTOPILOT_PX4,
             base_mode=0, custom_mode=1 << 16, system_status=m.MAV_STATE_ACTIVE)
    f.update(over)
    return msg("HEARTBEAT", src=src, **f)


# --- a connection that records what gs transmits ------------------------------

class RecordingMav:
    """Records every `*_send` as (name, args)."""

    def __init__(self, on_send=None):
        self.sent: list[tuple[str, tuple]] = []
        self._on_send = on_send

    def __getattr__(self, name):
        if name.endswith("_send"):
            def _send(*args):
                if self._on_send:
                    self._on_send(name)
                self.sent.append((name, args))
            return _send
        raise AttributeError(name)

    def of(self, name: str) -> list[tuple]:
        """The args of every send called `name`, in order."""
        return [args for n, args in self.sent if n == name]

    def names(self) -> list[str]:
        return [n for n, _ in self.sent]


class RecordingConn:
    def __init__(self, on_send=None, recv_exc: Exception | None = None):
        self.mav = RecordingMav(on_send)
        self.recv_exc = recv_exc
        self.closed = False

    def recv_match(self, blocking=True, timeout=0.5):
        if self.recv_exc:
            raise self.recv_exc
        time.sleep(0.01)
        return None

    def close(self):
        self.closed = True


# --- bridges whose asyncio hand-off is captured -------------------------------

class _Loop:
    def __init__(self, on_call):
        self.call_soon_threadsafe = on_call


def stub_bridge(**kw) -> Bridge:
    """A Bridge whose hand-offs to the asyncio loop go nowhere."""
    kw.setdefault("mavlink_endpoint", "udpin:127.0.0.1:1")
    b = Bridge(**kw)
    b._loop = _Loop(lambda fn, *a: None)
    return b


def with_manifest(b: Bridge) -> Bridge:
    """`b` holding TEST_MANIFEST, so the feed values a test applies are believed."""
    b._apply_json(TEST_MANIFEST)
    return b


def capturing_loop(sink: list):
    """Records the first argument of each hand-off; `_broadcast`'s JSON string is decoded."""
    def on_call(fn, *a):
        if a and isinstance(a[0], str):
            try:
                sink.append(json.loads(a[0]))
                return
            except ValueError:
                pass
        if a:
            sink.append(a[0])
    return _Loop(on_call)


def first_arg_loop(sink: list):
    """Records the first argument of each hand-off, undecoded."""
    return _Loop(lambda fn, *a: sink.append(a[0]))


def captured_bridge(**kw) -> tuple[Bridge, list]:
    """`stub_bridge` plus the decoded list of what it handed to the loop."""
    events: list = []
    b = stub_bridge(**kw)
    b._loop = capturing_loop(events)
    return b, events


def bridge_with_loop(_monkeypatch=None, **kw) -> tuple[Bridge, list]:
    """A Bridge whose hand-offs are captured as (function name, args)."""
    b = Bridge(**kw)
    emitted: list = []
    b._loop = _Loop(lambda fn, *args: emitted.append((fn.__name__, args)))
    return b, emitted


# --- a bridge on real sockets, and a console connected to it ------------------

def udp_endpoint(ports) -> str:
    return f"udpin:127.0.0.1:{ports['mav']}"


def ws_url(ports) -> str:
    return f"ws://127.0.0.1:{ports['ws']}"


def spawn(target, *args) -> threading.Thread:
    t = threading.Thread(target=target, args=args, daemon=True)
    t.start()
    return t


def ws_bridge(ports, loops=("mav",), **kw) -> Bridge:
    """A Bridge on the test's ports with the named loops (`mav`, `json`) running."""
    kw.setdefault("mavlink_endpoint", udp_endpoint(ports))
    b = Bridge(json_port=ports["json"], ws_port=ports["ws"], **kw)
    for name in loops:
        spawn(getattr(b, f"_{name}_loop"))
    return b


async def recv_until(ws, predicate, tries=300, timeout=0.5):
    """The first WS message matching `predicate`, or None after `tries` reads."""
    for _ in range(tries):
        try:
            got = json.loads(await asyncio.wait_for(ws.recv(), timeout=timeout))
        except asyncio.TimeoutError:
            continue
        if predicate(got):
            return got
    return None


async def send(ws, **fields) -> None:
    await ws.send(json.dumps(fields))


async def ack_for(ws, mid, mtype=None, **kw):
    """The reply carrying id `mid` (and type `mtype`, when given)."""
    return await recv_until(
        ws, lambda x: x.get("id") == mid and (mtype is None or x.get("type") == mtype), **kw)


async def claim(ws, cid="c1", **extra):
    """Claim command authority and return the ack."""
    await send(ws, type="claim", id=cid, **extra)
    return await ack_for(ws, cid, "ack")


def run_ws(bridge, ports, scenario, settle=0.3, stop=None):
    """Serve `bridge`, connect one console and run `scenario(ws)`; `stop` is set at the end."""
    async def main():
        serve = asyncio.create_task(bridge._serve())
        await asyncio.sleep(settle)
        try:
            async with websockets.connect(ws_url(ports)) as ws:
                return await scenario(ws)
        finally:
            serve.cancel()
    try:
        return asyncio.run(main())
    finally:
        if stop is not None:
            stop.set()


def run_served(bridge, scenario, settle=0.3, stop=None):
    """Serve `bridge` and run `scenario()`, which opens its own consoles."""
    async def main():
        serve = asyncio.create_task(bridge._serve())
        await asyncio.sleep(settle)
        try:
            return await scenario()
        finally:
            serve.cancel()
    try:
        return asyncio.run(main())
    finally:
        if stop is not None:
            stop.set()


# --- a stand-in autopilot on the UDP link -------------------------------------

def px4_link(port: int):
    return mavutil.mavlink_connection(f"udpout:127.0.0.1:{port}", source_system=1, source_component=1)


def hb(px4, last_hb, base_mode=0, custom_mode=0):
    """Heartbeat at 10 Hz; returns the time of the last one sent."""
    now = time.time()
    if now - last_hb > 0.1:
        px4.mav.heartbeat_send(m.MAV_TYPE_FIXED_WING, m.MAV_AUTOPILOT_PX4, base_mode, custom_mode,
                               m.MAV_STATE_ACTIVE)
        return now
    return last_hb


def fake_px4(port: int, stop: threading.Event, on_msg=None, base_mode=0, custom_mode=0, timeout=0.1):
    """Heartbeats so gs learns the address, and hands each received message to `on_msg(px4, msg)`."""
    px4 = px4_link(port)
    last = 0.0
    while not stop.is_set():
        last = hb(px4, last, base_mode, custom_mode)
        got = px4.recv_match(blocking=True, timeout=timeout)
        if got is not None and on_msg is not None:
            on_msg(px4, got)


def start_px4(port: int, on_msg=None, **kw) -> threading.Event:
    """Run `fake_px4` on a thread; set the returned event to stop it."""
    stop = threading.Event()
    threading.Thread(target=fake_px4, args=(port, stop, on_msg), kwargs=kw, daemon=True).start()
    return stop


# A test feed's manifest: every key a feed may own, from a modelled slot. A
# feed's values are believed only while gs holds a manifest naming them.
TEST_MANIFEST = {"type": "manifest", "run": "test", "rig": "test", "aircraft": "test",
                 "fields": {k: {"slot": "test", "variant": "sim"}
                            for k in sorted(FEED_KEYS | FEED_VEHICLE_KEYS)}}


def send_json(port: int, payload: dict, manifest: dict | None = TEST_MANIFEST) -> None:
    """One feed datagram, after `manifest` (None: the payload alone)."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    if manifest is not None and payload.get("type") != "manifest":
        sock.sendto(json.dumps(manifest).encode(), ("127.0.0.1", port))
    sock.sendto(json.dumps(payload).encode(), ("127.0.0.1", port))
