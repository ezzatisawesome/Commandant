"""A recorded flight, flown again through the daemon that recorded it: replay feeds
the live `_on_mav` / `_apply_json`, because a second decoder would eventually disagree."""

from __future__ import annotations

import json
import os
import struct
import tracemalloc
from pathlib import Path
from types import SimpleNamespace

os.environ.setdefault("MAVLINK20", "1")

from pymavlink.dialects.v20 import common as m                   # noqa: E402

from gs.flightlog import FlightLog                               # noqa: E402
from gs import replay as replaymod                               # noqa: E402
from gs.replay import _NullConn, _mav_records, merged, records, replay   # noqa: E402

from _helpers import TEST_MANIFEST, captured_bridge, stub_bridge  # noqa: E402


def _mav():
    return m.MAVLink(None, srcSystem=1, srcComponent=1)


def _hb_frame(mav) -> bytes:
    return m.MAVLink_heartbeat_message(
        m.MAV_TYPE_FIXED_WING, m.MAV_AUTOPILOT_PX4, 0, 0, 0, 3).pack(mav)


def _write_log(tmp_path, n=5, with_json=True):
    """A real log, written by the real recorder."""
    log = FlightLog(tmp_path, fsync_interval_s=0).start()
    mav = _mav()
    for i in range(n):
        log.write(_hb_frame(mav))
        pos = m.MAVLink_global_position_int_message(
            1000 + i * 100, int(37.4e7) + i * 1000, int(-122.1e7),
            120_000, 100_000, 0, 0, 0, 18_000)
        log.write(pos.pack(mav))
        if with_json:
            if i == 0:
                log.write_json(json.dumps(TEST_MANIFEST).encode())
            log.write_json(json.dumps({"genW": 100 + i, "windN": 2.0}).encode())
    log.stop()
    return log.path


def _replayed(path, **kw):
    """Replay `path` flat out through a bridge; return it and what it told the console."""
    b, events = captured_bridge(**kw)
    replay(b, path, speed=1000.0)
    return b, events


def test_a_recorded_flight_replays_through_the_live_code_path(tmp_path):
    b, _ = captured_bridge()
    b.replaying = True
    replay(b, _write_log(tmp_path, n=5), speed=1000.0)          # no waiting about

    assert b._vehicle == (1, 1), "the recorded heartbeats did not lock a vehicle"
    assert b.latest["lat"] > 37.4, "position never arrived"
    assert b.latest["genW"] == 104, "the JSON sidecar was not replayed"
    assert b.handler_errors == 0


def test_both_halves_interleave_by_their_recorded_timestamps(tmp_path):
    """The sidecar carries what MAVLink cannot (solar, power, the sim's wind)."""
    recs = merged(_write_log(tmp_path, n=4))
    kinds = {k for _, k, _ in recs}
    assert kinds == {"mav", "json"}, kinds
    stamps = [r[0] for r in recs]
    assert stamps == sorted(stamps), "records are not in recorded order"


def test_a_replay_transmits_nothing(tmp_path):
    """The connection handed to the ingest path swallows sends: a replay must not arm anything."""
    conn = _NullConn()
    conn.mav.command_long_send(1, 1, 400, 0, 1, 0, 0, 0, 0, 0, 0)
    conn.mav.param_request_list_send(1, 1)
    conn.write(b"anything")                # must not raise, must do nothing


def test_every_frame_says_it_is_a_replay(tmp_path):
    """Announced once, a console that joins halfway would read a recording as the present."""
    b = stub_bridge()
    b.replaying = True
    frame = b._frame() if hasattr(b, "_frame") else None
    if frame is None:              # built inside the broadcast loop
        import inspect
        src = inspect.getsource(type(b))
        assert 'frame["replay"] = True' in src
        assert "if self.replaying:" in src
    else:
        assert frame.get("replay") is True


def test_a_replay_does_not_record_itself(tmp_path):
    """It would record our own echo, and prune the real logs to make room for it."""
    b = stub_bridge(log_dir=str(tmp_path))
    assert b.flight_log is not None
    path = _write_log(tmp_path / "src", n=2)
    b._serve = lambda: None                # do not start a websocket here
    try:
        b.run_replay(str(path))
    except Exception:
        pass
    assert b.flight_log is None, "a replay kept recording"


def test_a_damaged_record_does_not_stop_the_replay(tmp_path):
    """A log that was being written when the power went off ends mid-record."""
    path = _write_log(tmp_path, n=3)
    raw = path.read_bytes()
    path.write_bytes(raw + struct.pack(">Q", 1) + b"\x00\x01\x02")
    b, _ = _replayed(path)
    assert b._vehicle == (1, 1), "the good records before the damage were lost"


def test_a_px4_event_in_a_recording_is_decoded_on_replay(tmp_path):
    """On replay PX4 EVENTs vanished: pymavlink leaves source 0/0 on a message it cannot
    name and the vehicle filter dropped them. The frame is a real recorded mission refusal."""
    log = FlightLog(tmp_path, fsync_interval_s=0).start()
    log.write(_hb_frame(_mav()))
    log.write(bytes.fromhex("fd0d00007c01019a010091168101746b05001a000000638af1"))
    log.stop()

    _, events = _replayed(
        log.path, events_meta=str(Path(__file__).parent / "fixtures" / "px4_events_min.json"))
    texts = [e for e in events if e.get("type") == "statustext"]
    assert texts, "the event never reached the console"
    assert texts[0]["text"] == "Mission rejected: Landing waypoint/pattern required"
    assert texts[0]["event"] == "navigator_mis_land_missing"


def test_replay_starts_streaming_rather_than_reading_the_whole_file_first(tmp_path):
    """MEASURED: 301 s to the first frame of a real recording with parse-and-sort."""
    first = next(records(_write_log(tmp_path, n=50)))
    assert first[1] in ("mav", "json")


class _FakeBridge:
    """The two calls replay() makes; a real bridge would time its own decode."""

    def __init__(self) -> None:
        self.handler_errors = 0
        self.seen = 0

    def _on_mav(self, conn, msg):
        self.seen += 1

    def _apply_json(self, frame):
        self.seen += 1


def _signing_mav():
    mav = _mav()
    mav.signing.secret_key = bytes(range(32))
    mav.signing.link_id = 0
    mav.signing.timestamp = 1
    mav.signing.sign_outgoing = True
    return mav


def test_a_signed_mavlink2_log_replays(tmp_path):
    """The framing had no term for the 13-byte signature: a 20-frame signed log gave 0 records."""
    path = tmp_path / "signed.tlog"
    mav = _signing_mav()
    with open(path, "wb") as fh:
        for i in range(20):
            frame = _hb_frame(mav)
            assert frame[2] & 0x01, "the fixture is not actually signed"
            fh.write(struct.pack(">Q", 1_000_000 + i * 1000) + frame)

    recs = list(_mav_records(path))
    assert len(recs) == 20, f"read {len(recs)} of 20 signed frames"
    assert all(r[1].get_type() == "HEARTBEAT" for r in recs)


def test_one_signed_frame_does_not_cost_its_own_record(tmp_path):
    """Mixed is the realistic case -- signing turned on mid-session, or one
    component signing. The short read used to eat exactly that record."""
    from gs.replay import _mav_records
    path = tmp_path / "mixed.tlog"
    plain, signed = m.MAVLink(None, srcSystem=1, srcComponent=1), _signing_mav()
    with open(path, "wb") as fh:
        for i, mav in enumerate((plain, signed, plain)):
            msg = m.MAVLink_global_position_int_message(
                1000 + i * 100, int(37.4e7), int(-122.1e7),
                100_000, 50_000, 0, 0, 0, 18_000)
            fh.write(struct.pack(">Q", 1_000_000 + i * 1000) + msg.pack(mav))

    boots = [r[1].time_boot_ms for r in _mav_records(path)]
    assert boots == [1000, 1100, 1200], boots


def test_the_sidecar_is_streamed_not_slurped(tmp_path, monkeypatch):
    """MEASURED: a 65 MB sidecar left 229.9 MB resident at the first yield (OOM on a 1 GB Pi)."""
    big = tmp_path / "big.jsonl"
    with open(big, "w") as fh:
        for i in range(60_000):
            fh.write(json.dumps({"tUs": 1_000_000 + i, "frame": {"genW": i}}) + "\n")
    size = big.stat().st_size
    assert size > 2_000_000, size

    def no_slurp(self, *a, **k):
        raise AssertionError("the sidecar was read whole")

    monkeypatch.setattr(Path, "read_text", no_slurp)
    tracemalloc.start()
    it = replaymod._json_records(big)
    assert next(it)[0] == 1_000_000
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert sum(1 for _ in it) == 59_999, "records were lost while streaming"
    assert peak < size // 4, f"{peak} bytes held for a {size}-byte sidecar"


def test_speed_is_honoured_rather_than_drifted_past(tmp_path, monkeypatch):
    """MEASURED: the open-loop clock took 2.64 s for 2.00 s at 1x and ran 5x slow at 100x.
    On a simulated clock (each sleep overshoots ~60 us): the wall clock measured the load."""
    path = tmp_path / "fast.tlog"
    frame = _hb_frame(_mav())
    n = 4000
    with open(path, "wb") as fh:
        for i in range(n):            # 1 ms apart: 4.00 s of recorded flight
            fh.write(struct.pack(">Q", 1_000_000 + i * 1000) + frame)

    clock = {"t": 0.0}
    overshoot = 60e-6

    def sleep(s):
        clock["t"] += s + overshoot

    # The module's `time`, not the shared one: other tests' daemon threads still sleep.
    monkeypatch.setattr(replaymod, "time",
                        SimpleNamespace(monotonic=lambda: clock["t"], sleep=sleep))
    b = _FakeBridge()
    replay(b, path, speed=200.0)      # 4.00 s of flight asks for 0.02 s
    assert b.seen == n, b.seen
    # Open loop would take 4000 x (5 + 60) us = 0.26 s.
    assert clock["t"] < 0.03, f"{clock['t']:.3f}s for 0.02s of replay at 200x"
