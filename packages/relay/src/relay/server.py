"""The relay: one publisher (the hub), many viewers (browsers).

1. No path from a viewer to the aircraft: nothing a viewer sends is parsed, and
   the publisher socket is never written to. A viewer that sends is hung up on.
2. A fresh page load is instant: the last frame of each kind is replayed.
3. A slow viewer cannot affect the hub or other viewers: it is closed, and
   reconnects to the retained state instead of a backlog.
4. The hub authenticates with a bearer token; watching is open.

The measured failure behind each limit is in README.md, "Limits".
"""

from __future__ import annotations

import asyncio
import json
import os
import secrets
import time
from http import HTTPStatus
from typing import Any
from urllib.parse import parse_qs, urlsplit

import websockets
from websockets.asyncio.server import ServerConnection, serve
from websockets.http11 import Request

# Kinds whose last frame is replayed to a late joiner. Anything else (statustext)
# is an event: forwarded live, not retained.
RETAINED = ("telemetry", "link", "mission", "vehicle_mission", "fence", "rally", "flight", "ops",
            "practice")
SLOW_VIEWER_BYTES = 256 * 1024  # unsent data beyond which a viewer is closed (3)
# The inbound cap is on EVERY connection, so it must clear the hub's largest frame:
# a retained `mission`, MEASURED at ~115 B per waypoint (1000 items = 114 KiB).
MAX_FRAME_BYTES = 256 * 1024
MAX_QUEUED_FRAMES = 1           # what an unread viewer can park: one frame, then TCP backpressure
STALE_AFTER_S = 10.0            # no publisher frame for this long -> viewers told "lost"
WATCHDOG_TICK_S = 1.0


def _link(state: str, last_ms: int | None = None) -> str:
    ms = int(time.time() * 1000) if last_ms is None else last_ms
    return json.dumps({"type": "link", "state": state, "lastMsgMs": ms})


def _unsent(ws: Any) -> int:
    try:
        return ws.transport.get_write_buffer_size()
    except Exception:
        return 0    # no transport to ask: unknown is not evidence of a slow viewer


def _token(request: Request) -> str:
    """The Authorization bearer token, else ?token= (which eases curl testing)."""
    auth = request.headers.get("Authorization", "")
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return (parse_qs(urlsplit(request.path).query).get("token") or [""])[0]


class Relay:
    def __init__(self, token: str, host: str = "0.0.0.0", port: int = 8791) -> None:
        self.token = token
        self.host = host
        self.port = port
        self._viewers: set[ServerConnection] = set()
        self._publisher: ServerConnection | None = None
        self._retained: dict[str, str] = {}
        self._last_publish_at = 0.0
        self._stale = False     # the watchdog has said "lost" for the current publisher
        self._closing: set[asyncio.Task] = set()
        self.frames_in = 0      # these two are /healthz's diagnostics
        self.viewers_dropped = 0

    # --- fan-out -----------------------------------------------------------
    def _close_later(self, ws: Any, code: int, reason: str) -> None:
        """Close without awaiting: a backed-up or half-open socket takes the close
        timeout to give up, and no frame waits on that. The task is held, or it
        can be collected before it has run."""
        task = asyncio.get_running_loop().create_task(ws.close(code=code, reason=reason))
        self._closing.add(task)
        task.add_done_callback(self._closing.discard)

    def _drop_slow_viewers(self) -> int:
        """Close viewers whose write buffer is running away; return how many.
        `websockets.broadcast` has no backpressure: without this a phone on bad
        cell data grows a buffer inside this process, and anyone can open one."""
        slow = [ws for ws in self._viewers if _unsent(ws) > SLOW_VIEWER_BYTES]
        for ws in slow:
            self._viewers.discard(ws)
            self._close_later(ws, 1013, "too slow")
        if slow:
            self.viewers_dropped += len(slow)
            print(f"[relay] dropped {len(slow)} viewer(s) over {SLOW_VIEWER_BYTES} B of unsent data")
        return len(slow)

    def _broadcast(self, payload: str) -> None:
        """One encode, no awaiting: no viewer can delay the hub or another viewer."""
        self._drop_slow_viewers()
        websockets.broadcast(self._viewers, payload)

    def _announce(self, state: str) -> None:
        self._retained["link"] = _link(state)
        self._broadcast(self._retained["link"])

    # --- publisher (the hub) ----------------------------------------------
    async def _handle_publisher(self, ws: ServerConnection) -> None:
        # A second hub is almost always the first one reconnecting: the newcomer
        # takes the slot at once. The stale socket's close is not awaited (it is
        # half-open, and the new hub's frames sat unread until it timed out).
        old, self._publisher = self._publisher, ws
        if old is not None:
            self._close_later(old, 4000, "superseded by a new publisher")
        # A new connection starts fresh: the hub resends its own `link`, and a
        # "lost" said about the previous socket must not turn into an "alive" over it.
        self._stale, self._last_publish_at = False, time.monotonic()
        print(f"[relay] publisher connected ({len(self._viewers)} viewers watching)")
        try:
            async for raw in ws:
                if self._publisher is not ws:
                    break       # superseded: its late frames must not interleave
                if not isinstance(raw, str):
                    continue
                self.frames_in += 1
                self._last_publish_at = time.monotonic()
                # Forwarded verbatim: only `type` is read, to retain by kind.
                try:
                    kind = json.loads(raw).get("type")
                except Exception:
                    continue
                if kind in RETAINED:
                    self._retained[kind] = raw
                self._broadcast(raw)
        except Exception as exc:
            print(f"[relay] publisher dropped: {exc!r}")
        finally:
            if self._publisher is ws:
                # The flight is over. Retained state replayed to a later viewer
                # would show an aircraft parked at its final position as live.
                self._publisher = None
                self._retained.clear()
                self._announce("lost")
                print("[relay] publisher disconnected; retained state cleared")

    # --- viewer (a browser) -------------------------------------------------
    async def _handle_viewer(self, ws: ServerConnection) -> None:
        self._viewers.add(ws)
        print(f"[relay] viewer connected ({len(self._viewers)} total)")
        try:
            for kind in RETAINED:   # the current state, before the next tick
                if kind in self._retained:
                    await ws.send(self._retained[kind])
            if self._publisher is None and "link" not in self._retained:
                await ws.send(_link("lost", 0))     # no hub has ever published here
            # A viewer has no inbound protocol: its first data frame closes it,
            # unread (1). Pings and pongs never reach here.
            async for _ in ws:
                print("[relay] closing a viewer that sent data; viewers have no inbound protocol")
                await ws.close(code=1003, reason="viewers do not send")
                break
        except websockets.ConnectionClosed:
            pass    # gone without a close frame (a phone off cell data): not an error
        finally:
            self._viewers.discard(ws)

    # --- routing ------------------------------------------------------------
    async def _handler(self, ws: ServerConnection) -> None:
        if not ws.request.path.startswith("/publish"):
            return await self._handle_viewer(ws)
        # Constant-time, on bytes (compare_digest raises on a non-ASCII str), and
        # fail closed on an unset token.
        given = _token(ws.request).encode()
        if not self.token or not secrets.compare_digest(given, self.token.encode()):
            return await ws.close(code=4003, reason="bad token")
        await self._handle_publisher(ws)

    # --- staleness watchdog --------------------------------------------------
    async def _watchdog(self) -> None:
        """A hub that holds its socket open but stops sending is not flying:
        viewers are told "lost" and its last frame is no longer replayed. When it
        resumes they are told "alive", because the hub sends `link` only when ITS
        state (PX4 -> hub) changes, and "lost" would stand for the rest of the flight."""
        while True:
            await asyncio.sleep(WATCHDOG_TICK_S)
            if self._publisher is None or self._last_publish_at == 0.0:
                continue
            stale = time.monotonic() - self._last_publish_at > STALE_AFTER_S
            if stale != self._stale:
                self._stale = stale
                if stale:
                    self._retained.pop("telemetry", None)
                self._announce("lost" if stale else "alive")

    # --- health ---------------------------------------------------------------
    def _health_body(self) -> str:
        last = self._last_publish_at
        return json.dumps({
            "ok": True,
            "viewers": len(self._viewers),
            "publisher_connected": self._publisher is not None,
            "frames_in": self.frames_in,
            "viewers_dropped": self.viewers_dropped,
            "seconds_since_last_publish":
                None if last == 0.0 else round(time.monotonic() - last, 3),
        })

    def _process_request(self, connection: ServerConnection, request: Request):
        """Answer GET /healthz with plain HTTP instead of a WebSocket upgrade."""
        if request.path.split("?", 1)[0].rstrip("/") != "/healthz":
            return None
        response = connection.respond(HTTPStatus.OK, self._health_body() + "\n")
        del response.headers["Content-Type"]    # respond() says text/plain; it is JSON
        response.headers["Content-Type"] = "application/json"
        return response

    async def serve_forever(self) -> None:
        # A short ping cycle is the other half of (3): a stalled socket is only
        # reclaimed when its ping times out, and 20 s each buffered 40 s of stream.
        async with serve(self._handler, self.host, self.port,
                         ping_interval=10, ping_timeout=10,
                         process_request=self._process_request,
                         max_size=MAX_FRAME_BYTES, max_queue=MAX_QUEUED_FRAMES):
            print(f"[relay] listening on ws://{self.host}:{self.port}"
                  f"  (publish at /publish, watch at /, health at /healthz)")
            await self._watchdog()

    def run(self) -> None:
        asyncio.run(self.serve_forever())


def main(argv: list[str] | None = None) -> int:
    import argparse

    p = argparse.ArgumentParser(prog="relay", description=__doc__)
    p.add_argument("--host", default="0.0.0.0")
    p.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8791)))
    p.add_argument("--token", default=os.environ.get("RELAY_TOKEN", ""),
                   help="bearer token the hub must present to publish "
                        "(env RELAY_TOKEN; publishing is refused if unset)")
    a = p.parse_args(argv)
    if not a.token:
        print("[relay] refusing to start without a token: set --token or RELAY_TOKEN")
        return 2
    Relay(token=a.token, host=a.host, port=a.port).run()
    return 0
