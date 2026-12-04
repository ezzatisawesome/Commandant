"""Relay behaviour, with the read-only guarantee as the headline test.

The relay is the only Commandant component exposed to the internet, so its
contract is narrow and pinned precisely: a viewer can receive and can never
transmit anywhere that matters, a late joiner sees current state at once, and
the publisher needs a token.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import socket

import pytest
import websockets
from websockets.exceptions import ConnectionClosed

from relay import server
from relay.server import MAX_FRAME_BYTES, RETAINED, SLOW_VIEWER_BYTES, Relay

TELEM = {"type": "telemetry", "t": 1, "connected": True, "linkState": "alive",
         "lat": 37.4, "lon": -122.1, "alt": 120, "mode": "AUTO.MISSION"}
MISSION = {"type": "mission", "count": 1, "items": [
    {"seq": 0, "kind": "waypoint", "lat": 37.4, "lon": -122.1, "alt": 100}]}


class Harness:
    """A running relay, and clients that are known to it before they return:
    no test sleeps to let a connection or a frame land."""

    def __init__(self, token: str, monkeypatch) -> None:
        # The watchdog looks 50x a second; staleness itself stays 10 s until a test
        # asks otherwise, so a loaded machine cannot make a quiet moment "lost".
        monkeypatch.setattr(server, "WATCHDOG_TICK_S", 0.02)
        self.stale_after = lambda s: monkeypatch.setattr(server, "STALE_AFTER_S", s)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.url = f"ws://127.0.0.1:{self.port}"
        self.relay = Relay(token=token, host="127.0.0.1", port=self.port)
        self.clients: list = []

    async def until(self, condition, why: str = "", timeout: float = 3.0) -> None:
        async with asyncio.timeout(timeout):
            while not condition():
                await asyncio.sleep(0.002)

    async def connect(self, path: str, **kw):
        # proxy=None: looking up the system's proxies costs ~40 ms a connection on macOS.
        self.clients.append(await websockets.connect(self.url + path, proxy=None, **kw))
        return self.clients[-1]

    async def publisher(self, **kw):
        before = self.relay._publisher
        ws = await self.connect(f"/publish?token={self.relay.token}", **kw)
        await self.until(lambda: self.relay._publisher not in (None, before))
        return ws

    async def viewer(self):
        before = set(self.relay._viewers)
        ws = await self.connect("/")        # no token: watching is open
        await self.until(lambda: self.relay._viewers - before)
        return ws

    async def publish(self, pub, *messages) -> None:
        """Send, and return once the relay has taken every frame in."""
        n = self.relay.frames_in + len(messages)
        for m in messages:
            await pub.send(m if isinstance(m, str) else json.dumps(m))
        await self.until(lambda: self.relay.frames_in >= n)


@pytest.fixture
async def h(request, monkeypatch):
    harness = Harness(getattr(request, "param", "t0k3n"), monkeypatch)
    task = asyncio.create_task(harness.relay.serve_forever())
    await harness.until(lambda: _listening(harness.port))
    yield harness
    for ws in harness.clients:
        await ws.close()
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)


def _listening(port: int) -> bool:
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) == 0


async def recv(ws, kind: str, **fields) -> dict:
    """The next message of `kind` (with these fields), or a TimeoutError."""
    async with asyncio.timeout(3.0):
        while True:
            msg = json.loads(await ws.recv())
            if msg.get("type") == kind and all(msg.get(k) == v for k, v in fields.items()):
                return msg


async def replayed(ws, pub=None, quiet: float = 0.15) -> list[dict]:
    """Everything a viewer was sent on joining: up to a marker event `pub` sends
    live, or with no publisher until nothing more comes."""
    if pub is not None:
        await pub.send(json.dumps({"type": "statustext", "text": "marker"}))
    got = []
    try:
        while not got or got[-1].get("text") != "marker":
            got.append(json.loads(await asyncio.wait_for(ws.recv(), quiet if pub is None else 3)))
        return got[:-1]
    except asyncio.TimeoutError:
        assert pub is None, "the marker never arrived"
        return got


async def closed(ws) -> int:
    """Read `ws` until the relay hangs up on it; the close code it was given."""
    with pytest.raises(ConnectionClosed) as e:
        async with asyncio.timeout(3.0):
            while True:
                await ws.recv()
    return e.value.rcvd.code


# --- fan-out, and who may publish ------------------------------------------------

async def test_frame_reaches_every_viewer(h):
    pub, v1, v2 = await h.publisher(), await h.viewer(), await h.viewer()
    await pub.send(json.dumps(TELEM))
    for v in (v1, v2):
        assert (await recv(v, "telemetry"))["lat"] == 37.4


@pytest.mark.parametrize("h, attempt", [
    ("t0k3n", "wrong"), ("t0k3n", ""),
    # compare_digest raises on a non-ASCII str: the handler crashed (close 1011,
    # a traceback per attempt) instead of refusing. Compared as bytes now.
    ("t0k3n", "t%C3%B6k3n"),
    # Fail closed: a relay with no token must not be an open write endpoint.
    ("", ""), ("", "anything"), ("", "None"),
], indirect=["h"])
async def test_publishing_requires_the_token(h, attempt):
    ws = await h.connect(f"/publish?token={attempt}")
    assert await closed(ws) == 4003
    assert h.relay._publisher is None and h.relay.frames_in == 0


async def test_the_hub_authenticates_with_a_bearer_header(h):
    """What gs sends. The query form is the test harness's (and curl's)."""
    pub = await h.connect("/publish", additional_headers={"Authorization": "Bearer t0k3n"})
    v = await h.viewer()
    await pub.send(json.dumps(TELEM))
    await recv(v, "telemetry")


def test_the_token_is_compared_in_constant_time():
    """Source inspection, deliberately: the property is which function is used,
    and timing cannot be asserted reliably. Hygiene, not a measured hole."""
    assert "compare_digest" in inspect.getsource(Relay._handler), "token compared with !="


async def test_a_viewer_can_never_reach_the_publisher(h):
    """THE safety property: nothing a viewer sends is ever interpreted, and the
    publisher socket is never written to. A viewer that sends anything is hung
    up on at the first frame, so each shape is tried on its own socket."""
    pub = await h.publisher()
    for hostile in ({"type": "claim", "id": "x"},
                    {"type": "command", "id": "x", "name": "arm", "args": {}},
                    {"type": "command", "id": "x", "name": "disarm", "args": {}},
                    {"type": "param_set", "id": "x", "name": "NAV_RCL_ACT", "value": 0},
                    {"type": "mission_push", "id": "x", "items": []}):
        v = await h.viewer()
        await v.send(json.dumps(hostile))
        assert await closed(v) == 1003      # hung up on, not answered
    # The publisher received nothing whatsoever, from any of them.
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(pub.recv(), timeout=0.3)
    # And the relay is still healthy: a real frame reaches a viewer that behaves.
    good = await h.viewer()
    await pub.send(json.dumps(TELEM))
    await recv(good, "telemetry")


# --- retained state: instant for a late joiner, never stale ---------------------

@pytest.mark.parametrize("kind", RETAINED)
async def test_late_joiner_gets_current_state_immediately(h, kind):
    """A fresh page load must not wait for the next tick, and a viewer cannot ask
    for a plan: the last frame of every retained kind is replayed, verbatim."""
    pub = await h.publisher()
    frame = json.dumps({"type": kind, "n": 2, "items": [{"seq": 0, "kind": "loiter_to_alt"}]})
    await h.publish(pub, {"type": kind, "n": 1}, frame, {"type": "statustext", "text": "an event"})
    v = await h.viewer()        # joins after all three were sent
    replay = [json.dumps(m) for m in await replayed(v, pub) if m["type"] in (kind, "statustext")]
    assert replay == [frame]


async def test_viewers_are_told_when_the_hub_disappears(h):
    """Freezing the last frame would read as a live aircraft. It must not."""
    pub, v = await h.publisher(), await h.viewer()
    await pub.send(json.dumps(TELEM))
    await recv(v, "telemetry")
    await pub.close()
    await recv(v, "link", state="lost")


async def test_a_viewer_with_no_hub_yet_is_told_lost(h):
    assert [(m["state"], m["lastMsgMs"]) for m in await replayed(await h.viewer())] == [("lost", 0)]


async def test_a_finished_flight_is_not_replayed_to_a_later_viewer(h):
    """After the hub goes away the next viewer must not be handed the last frame,
    or the page shows an aircraft parked at the previous flight's final position
    as though it were live."""
    pub = await h.publisher()
    await h.publish(pub, TELEM, MISSION)
    await recv(await h.viewer(), "telemetry")       # mid-flight: replayed at once
    await pub.close()
    await h.until(lambda: h.relay._publisher is None)
    kinds = [(m["type"], m["state"]) for m in await replayed(await h.viewer())]
    assert kinds == [("link", "lost")], f"stale flight replayed: {kinds}"


async def test_a_wedged_hub_also_stops_being_replayed(h):
    """A hub whose socket stays open but stops sending is not flying either."""
    pub = await h.publisher()
    await h.publish(pub, TELEM, MISSION)
    h.stale_after(0.2)
    await h.until(lambda: h.relay._stale)           # go quiet without closing
    kinds = [m["type"] for m in await replayed(await h.viewer(), pub)]
    assert kinds == ["link", "mission"], f"stale frame replayed, or the plan lost: {kinds}"


async def test_a_recovered_uplink_is_announced(h):
    """The relay invents `link: lost` after STALE_AFTER_S of silence and never
    retracted it. The hub sends `link` only when ITS state changes, so a recovered
    uplink left viewers showing "lost" over a moving aircraft all flight."""
    pub, v = await h.publisher(), await h.viewer()
    await pub.send(json.dumps(TELEM))
    h.stale_after(0.2)
    await recv(v, "link", state="lost")             # went quiet
    h.stale_after(10)
    await pub.send(json.dumps(TELEM))               # uplink comes back
    assert (await recv(v, "link", state="alive"))["lastMsgMs"] > 0
    # And the retained state agrees, so a page load after recovery is right.
    assert (await recv(await h.viewer(), "link"))["state"] == "alive"


async def test_a_lost_said_of_the_old_socket_is_not_an_alive_over_the_new_hubs_own_link(h):
    """The watchdog's "I said lost" outlived the socket it was said about. A hub
    that went quiet, dropped and reconnected resends its own `link` (PX4 -> hub,
    here `stale`), and the relay then announced "alive" on top of it."""
    pub = await h.publisher()
    await h.publish(pub, TELEM)
    h.stale_after(0.2)
    await h.until(lambda: h.relay._stale)
    h.stale_after(10)
    await pub.close()
    await h.until(lambda: h.relay._publisher is None)
    own = {"type": "link", "state": "stale", "lastMsgMs": 7}
    await h.publish(await h.publisher(), own, TELEM)
    await asyncio.sleep(server.WATCHDOG_TICK_S * 5)
    assert await recv(await h.viewer(), "link") == own


# --- the publisher slot ------------------------------------------------------------

async def test_reconnecting_hub_supersedes_its_stale_socket(h):
    """A hub that reconnects after a network blip must take over the stream
    rather than be refused by its own half-open previous connection."""
    old, new, v = await h.publisher(), await h.publisher(), await h.viewer()
    assert await closed(old) == 4000
    await new.send(json.dumps(TELEM))
    await recv(v, "telemetry")
    assert h.relay._publisher is not None


class FakePublisher:
    """A hub socket that delivers `frames`, and whose close never completes: a
    half-open TCP connection, which is what a reconnecting hub leaves behind."""

    def __init__(self, *frames: dict):
        self.frames = [json.dumps(f) for f in frames]
        self.closing = False

    def __aiter__(self):
        return self

    async def __anext__(self) -> str:
        await asyncio.sleep(0)
        if not self.frames:
            raise StopAsyncIteration
        return self.frames.pop(0)

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.closing = True
        await asyncio.Event().wait()


async def test_a_superseding_publisher_does_not_wait_for_the_stale_socket_to_close():
    """The stale socket's close was AWAITED before the new hub's first frame was
    read: half-open, it takes the close timeout (10 s) to give up, and the public
    feed stood still for that long after every reconnect."""
    relay = Relay(token="t")
    relay._publisher = old = FakePublisher()
    new = FakePublisher(TELEM, MISSION)
    await asyncio.wait_for(relay._handle_publisher(new), timeout=1.0)
    assert old.closing and relay.frames_in == 2


async def test_a_superseded_publisher_stops_feeding_the_stream():
    """Until its close completes the old socket is still being read. Its late
    frames were fanned out beside the new hub's: two flights in one stream."""
    relay = Relay(token="t")
    old, new = FakePublisher({**TELEM, "lat": 1.0}, {**TELEM, "lat": 2.0}), FakePublisher()
    feeding = asyncio.create_task(relay._handle_publisher(old))
    await asyncio.sleep(0)                      # old holds the slot, nothing read yet
    relay._publisher = new
    await feeding
    assert relay.frames_in == 0 and relay._retained == {}
    assert relay._publisher is new, "the old socket's exit cleared the new hub's slot"


async def test_junk_from_the_publisher_is_ignored(h):
    pub, v = await h.publisher(), await h.viewer()
    await h.publish(pub, "not json", [1, 2, 3], b"\x00binary".decode(), TELEM)
    assert [m["type"] for m in await replayed(v, pub)] == ["telemetry"]


async def test_a_publisher_sized_frame_still_fits(h):
    """Rejecting a publisher frame closes the uplink, so the worst case matters:
    a retained `mission`, and gs puts NO cap on item count. MEASURED at ~115 B
    per waypoint, 1000 items is 114 KiB; the 64 KiB first tried broke big plans."""
    pub, v = await h.publisher(), await h.viewer()
    n = 1000
    raw = json.dumps({"type": "mission", "count": n, "items": [
        {"seq": i, "kind": "waypoint", "lat": 37.4 + i * 1e-4, "lon": -122.654321, "alt": 100.0,
         "params": {"acceptRadius": 50}} for i in range(n)]})
    assert 100 * 1024 < len(raw) < MAX_FRAME_BYTES, "meant to be the big one, under the cap"
    await pub.send(raw)
    assert (await recv(v, "mission"))["count"] == n


# --- a viewer cannot hurt the relay or the others ---------------------------------

class FakeViewer:
    """Stands in for a viewer socket with a given amount of unsent data."""

    def __init__(self, buffered: int):
        self.transport = self
        self.buffered = buffered
        self.closed_with: tuple | None = None

    def get_write_buffer_size(self) -> int:
        return self.buffered

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.closed_with = (code, reason)


async def test_a_viewer_that_cannot_keep_up_is_dropped():
    """`websockets.broadcast` is NOT flow-controlled: "messages will pile up in
    its write buffer". Closing the slow viewer is also better for it: it
    reconnects to the retained state instead of a backlog."""
    relay = Relay(token="t")
    keeping_up, backed_up = FakeViewer(1024), FakeViewer(SLOW_VIEWER_BYTES + 1)
    relay._viewers.update({keeping_up, backed_up})
    assert relay._drop_slow_viewers() == 1
    assert relay._viewers == {keeping_up}, "kept a runaway viewer, or dropped a healthy one"
    assert relay.viewers_dropped == 1, "/healthz's counter did not move"
    # The close is not awaited, and its task is HELD until done: asyncio keeps
    # only a weak reference, so an unheld task can be collected before it runs.
    assert len(relay._closing) == 1
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    assert backed_up.closed_with == (1013, "too slow") and not relay._closing


async def test_every_broadcast_runs_the_slow_viewer_check():
    """The bug was not a wrong check, it was a check nothing called (the drop
    counter was permanently 0). Pin the call site, not just the helper."""
    relay = Relay(token="t")
    relay._viewers.add(slow := FakeViewer(SLOW_VIEWER_BYTES * 4))
    relay._broadcast(json.dumps(TELEM))
    assert slow not in relay._viewers and relay.viewers_dropped == 1


def test_there_is_no_counter_that_claims_to_count_frames_dropped():
    """`frames_dropped` was incremented once per closed VIEWER. The relay cannot
    count undelivered frames (a closed socket's backlog is bytes in a kernel
    buffer), so there is one counter and its name matches what it counts."""
    relay = Relay(token="t")
    assert not hasattr(relay, "frames_dropped")
    assert "frames_dropped" not in relay._health_body()


def test_a_viewer_with_no_transport_is_left_alone():
    """An unknown buffer state is not evidence of a slow viewer, and guessing
    would disconnect healthy browsers."""
    relay = Relay(token="t")
    relay._viewers.add(v := type("NoTransport", (), {"transport": None})())
    assert relay._drop_slow_viewers() == 0
    assert v in relay._viewers and relay.viewers_dropped == 0


async def test_a_dead_viewer_does_not_stop_the_others(h, caplog):
    pub, doomed, alive = await h.publisher(), await h.viewer(), await h.viewer()
    with caplog.at_level(logging.ERROR, logger="websockets.server"):
        doomed.transport.abort()        # gone with no close frame: a phone off cell data
        await h.until(lambda: len(h.relay._viewers) == 1)
        await h.publish(pub, *({**TELEM, "t": i} for i in range(10)))
        assert (await recv(alive, "telemetry", t=9))["t"] == 9
    # That exit is normal on the public internet: it was a "connection handler
    # failed" traceback in the log for every viewer that left without a close.
    assert not caplog.records, caplog.text


def test_inbound_frames_are_bounded_for_every_connection():
    """websockets queues a viewer's inbound frames whether or not anyone reads:
    at the defaults (1 MiB, 16 deep) eight viewers parked ~20 MB each on a 256 MB
    machine. The only thing that bounds it is what `serve()` is given."""
    src = inspect.getsource(Relay.serve_forever)
    assert "max_size=MAX_FRAME_BYTES" in src and "max_queue=MAX_QUEUED_FRAMES" in src
    assert MAX_FRAME_BYTES * server.MAX_QUEUED_FRAMES <= 512 * 1024    # not 20 MB
    assert MAX_FRAME_BYTES >= 64 * 1024     # and above what the publisher sends


async def test_a_viewer_blasting_junk_cannot_park_unbounded_data(h):
    """Behavioural half: a viewer sending oversized junk is cut off rather than
    accommodated, and the relay keeps serving everyone else."""
    pub, junk, good = await h.publisher(), await h.viewer(), await h.viewer()
    try:
        await junk.send("x" * (MAX_FRAME_BYTES * 4))
    except ConnectionClosed:
        pass
    assert await closed(junk) == 1009       # message too big: enforced, not absorbed
    await pub.send(json.dumps(TELEM))
    await recv(good, "telemetry")


# --- /healthz -----------------------------------------------------------------------

async def test_healthz_is_actually_served(h):
    """Comments and a test name referred to /healthz while no such route existed:
    an HTTP probe got a failed WebSocket handshake."""
    pub = await h.publisher()
    await h.viewer()
    await h.publish(pub, TELEM)
    reader, writer = await asyncio.open_connection("127.0.0.1", h.port)
    writer.write(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
    head, _, payload = (await asyncio.wait_for(reader.read(65536), 2.0)).decode().partition(
        "\r\n\r\n")
    writer.close()
    assert "200" in head.splitlines()[0] and "application/json" in head.lower()
    doc = json.loads(payload)
    assert doc.pop("seconds_since_last_publish") < 5
    assert doc == {"ok": True, "viewers": 1, "publisher_connected": True, "frames_in": 1,
                   "viewers_dropped": 0}
