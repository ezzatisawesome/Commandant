"""Who is connected, and who holds command: the record every console is shown.

gs is the one source of truth for it. Each console's socket gets an entry when it opens (its address as gs sees
it, a short id, when it came) and loses it when it closes; a console names itself (`hello`, or the name on its
claim). The holder of command is one of those entries, with when it took command. Every console is sent the
whole record (`presence`), each told which entry is itself, so "Command: Ezzat's MacBook · 192.168.1.20 · 12 min"
and "You" are read off the same record everywhere.

Pure bookkeeping on the asyncio loop: the bridge sends the messages. A socket that stops answering gs's pings is
closed by the server (WS_PING_S) and so leaves this record, and command with it.
"""

from __future__ import annotations

import itertools
from typing import Any


def address(ws: Any) -> str:
    """The console's IP as gs sees it (no port: a person reads it)."""
    addr = getattr(ws, "remote_address", None)
    return str(addr[0]) if isinstance(addr, tuple) and addr else "unknown"


class Presence:
    def __init__(self) -> None:
        self._seq = itertools.count(1)
        self.entries: dict[Any, dict[str, Any]] = {}     # ws -> {id, name, addr, since}
        self.holder: Any = None
        self.holder_since: int | None = None

    def join(self, ws: Any, now_ms: int) -> dict[str, Any]:
        e = {"id": f"k{next(self._seq)}", "name": None, "addr": address(ws), "since": now_ms}
        self.entries[ws] = e
        return e

    def leave(self, ws: Any) -> bool:
        """Forget a console; True if it held command (released with it)."""
        self.entries.pop(ws, None)
        if self.holder is ws:
            self.holder, self.holder_since = None, None
            return True
        return False

    def name(self, ws: Any, name: str | None) -> bool:
        """Set a console's own name; True if it changed."""
        e = self.entries.get(ws)
        if e is None or name is None or e["name"] == name:
            return False
        e["name"] = name
        return True

    def take(self, ws: Any, now_ms: int) -> None:
        if self.holder is not ws:
            self.holder, self.holder_since = ws, now_ms

    def release(self, ws: Any) -> None:
        if self.holder is ws:
            self.holder, self.holder_since = None, None

    def who(self, ws: Any) -> str:
        """A console as a person says it: "Ezzat's iPad (192.168.1.31)", or its address alone."""
        e = self.entries.get(ws)
        if e is None:
            return address(ws)
        return f"{e['name']} ({e['addr']})" if e["name"] else e["addr"]

    def message(self, you: Any) -> dict[str, Any]:
        """The `presence` message for one console: everyone, the holder, and which entry is `you`."""
        holder = self.entries.get(self.holder) if self.holder is not None else None
        return {
            "type": "presence",
            "you": self.entries[you]["id"] if you in self.entries else None,
            "commander": ({"id": holder["id"], "name": holder["name"], "addr": holder["addr"],
                           "since": self.holder_since} if holder else None),
            "clients": [{"id": e["id"], "name": e["name"], "addr": e["addr"], "since": e["since"],
                         "commanding": ws is self.holder} for ws, e in self.entries.items()],
        }
