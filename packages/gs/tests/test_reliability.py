"""Nothing may end a thread silently, or lose what it was carrying."""

from __future__ import annotations

import asyncio
import threading

import pytest

import gs.bridge as mod
from gs.bridge import Bridge
from gs.relay import RelayPublisher


def test_an_error_outside_a_handler_reopens_the_link_instead_of_ending_the_mav_thread(monkeypatch):
    """Only the handlers were guarded: an exception from the reopen path
    itself ended the thread, and a dead mav thread is a dead radio nobody is
    told about."""
    monkeypatch.setattr(mod.time, "sleep", lambda s: None)
    b, opens, closed = Bridge(mavlink_endpoint="udpin:127.0.0.1:1"), [], []

    class Conn:
        def recv_match(self, **k):
            raise SystemExit        # ends the test's thread once a link is served

        def close(self):
            closed.append(self)

    def open_link():
        opens.append(1)
        if len(opens) == 1:
            raise RuntimeError("bug in the reopen path")
        return Conn()
    b._open_with_retry = open_link
    t = threading.Thread(target=b._mav_loop, daemon=True)
    t.start()
    t.join(3)
    assert len(opens) == 2 and (b.handler_errors, b.link_reopens) == (1, 1)


def test_a_broken_feed_socket_is_counted_and_does_not_spin(monkeypatch):
    # Counted by the socket, not by time.sleep: sleep is the time module's, and
    # any other thread's sleep would land in the list and the loop never end.
    calls, slept = [], []

    class Sock:
        def setsockopt(self, *a): pass
        def bind(self, addr): pass

        def recvfrom(self, n):
            calls.append(n)
            if len(calls) > 3:
                raise SystemExit
            raise OSError("socket is gone")
    monkeypatch.setattr(mod.socket, "socket", lambda *a: Sock())
    monkeypatch.setattr(mod.time, "sleep", slept.append)
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1")
    with pytest.raises(SystemExit):
        b._json_loop()
    assert b.json_errors == 3 and slept.count(0.05) >= 3


def test_an_event_survives_the_uplink_dropping_mid_send():
    """The event was popped before it was sent, so the send that found the
    uplink gone took a status text or a plan ack with it."""
    async def scenario():
        pub = RelayPublisher("ws://x", "t")
        pub._wake = asyncio.Event()
        pub._enqueue('{"type":"statustext","text":"Arming denied"}', "statustext")

        class Dropped:
            async def send(self, payload):
                raise ConnectionError("uplink lost")
        with pytest.raises(ConnectionError):
            await pub._pump(Dropped())
        assert pub._events == ['{"type":"statustext","text":"Arming denied"}'] and pub.sent == 0
    asyncio.run(scenario())


def test_a_sim_fault_that_raises_is_told_to_the_session_not_lost_with_its_thread(monkeypatch):
    b, results = Bridge(mavlink_endpoint="udpin:127.0.0.1:1", practice=True), []
    monkeypatch.setattr(mod, "sim_records", lambda fault: 1 / 0)
    b._practice_result = lambda *a: results.append(a)
    b._practice_execute("fire", {"kind": "gust", "id": "f1"})
    for t in threading.enumerate():
        if t.name == "practice-f1":
            t.join(3)
    assert len(results) == 1 and results[0][:3] == ("f1", "fire", False)
    assert "ZeroDivisionError" in results[0][3]


def test_a_complete_output_map_is_not_rechecked_on_every_message():
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1")
    b._vehicle = (1, 1)
    b._outmap.update({n: 0 for n in mod.OUTPUT_MAP_PARAMS})
    now = mod._mono_ms()
    b._request_output_map(None, now)
    assert b._outmap_asked_at == now and b._outmap_tries == 0
