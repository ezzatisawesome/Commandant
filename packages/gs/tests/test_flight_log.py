"""The flight log is only worth having if something else can read it.

Every test here that matters reads the log back with pymavlink rather than
asserting bytes landed on disk: "we wrote 400 records" is a claim about this
code, and "MAVExplorer can replay it" is a claim about the thing we actually
need. Only the second one survives a bad day in the field.
"""

from __future__ import annotations

import json
import os
import struct
import time

os.environ.setdefault("MAVLINK20", "1")

from pymavlink import mavutil                                    # noqa: E402
from pymavlink.dialects.v20 import common as m                   # noqa: E402

from gs.flightlog import FlightLog                               # noqa: E402


def _frames(n: int, start_boot: int = 1000) -> list[bytes]:
    """Real encoded MAVLink 2 frames, not stand-in bytes: the reader we are
    testing against parses them, so anything less tests nothing."""
    mav = m.MAVLink(None, srcSystem=1, srcComponent=1)
    out = []
    for i in range(n):
        msg = m.MAVLink_global_position_int_message(
            start_boot + i * 100, int(37.4e7), int(-122.1e7),
            100_000, 50_000, 0, 0, 0, 18_000)
        out.append(msg.pack(mav))
    return out


def _drain(log: FlightLog) -> None:
    """Wait for the writer thread to catch up, then flush to disk."""
    for _ in range(200):
        if log._q.empty():
            break
        time.sleep(0.01)
    log.stop()


def test_a_log_replays_through_pymavlink(tmp_path):
    """The whole point: open the file with the same library a ground station
    would, and get the messages back."""
    log = FlightLog(tmp_path).start()
    for f in _frames(50):
        log.write(f)
    _drain(log)

    conn = mavutil.mavlink_connection(str(log.path))
    boots = []
    while True:
        msg = conn.recv_match(type="GLOBAL_POSITION_INT", blocking=False)
        if msg is None:
            break
        boots.append(msg.time_boot_ms)
    assert len(boots) == 50, f"replayed {len(boots)} of 50"
    assert boots == [1000 + i * 100 for i in range(50)], "frames came back altered"


def test_timestamps_are_recoverable_and_ascending(tmp_path):
    log = FlightLog(tmp_path).start()
    for f in _frames(20):
        log.write(f)
        time.sleep(0.002)
    _drain(log)

    raw = log.path.read_bytes()
    stamps, off = [], 0
    while off < len(raw):
        stamps.append(struct.unpack(">Q", raw[off:off + 8])[0])
        length = raw[off + 8 + 1]          # MAVLink 2: len is the 2nd byte
        off += 8 + 12 + length             # header(10)+payload+crc(2)
    assert len(stamps) == 20
    assert stamps == sorted(stamps), "a log that goes backwards cannot be replayed"
    assert all(s > 1_577_836_800_000_000 for s in stamps), "not microseconds since epoch"


def test_a_wall_clock_step_cannot_rewind_the_log(monkeypatch, tmp_path):
    """The Pi has no RTC. When NTP finally answers, time.time() STEPS -- and a
    log whose timestamps jump backwards has a hole no reader can straighten
    out. Stamps come from one anchor plus monotonic deltas for this reason."""
    log = FlightLog(tmp_path)
    first = log.stamp_us()
    monkeypatch.setattr(time, "time", lambda: 0.0)   # clock yanked backwards
    second = log.stamp_us()
    assert second >= first, "a wall-clock step rewound the log"


def test_a_full_queue_drops_records_instead_of_blocking_the_link(tmp_path):
    """The alternative is back-pressure into the MAVLink receive loop, i.e. a
    disk stall quietly becoming a telemetry stall. Dropping is the lesser
    failure, and it is counted so nobody has to guess whether it happened."""
    log = FlightLog(tmp_path, queue_max=4)
    # Never started: nothing drains the queue, so it fills immediately.
    started = time.monotonic()
    for f in _frames(200):
        log.write(f)
    assert time.monotonic() - started < 1.0, "write() blocked on a full queue"
    assert log.dropped >= 190, f"only dropped {log.dropped}"


def test_a_disk_error_stops_logging_without_stopping_gs(tmp_path):
    log = FlightLog(tmp_path).start()
    log.write(_frames(1)[0])
    time.sleep(0.05)

    class Exploding:
        def write(self, *_a): raise OSError("No space left on device")
        def flush(self): pass
        def tell(self): return 0
        def close(self): pass
        def fileno(self): raise OSError("No space left on device")

    log._fh = Exploding()
    log.write(_frames(1)[0])
    time.sleep(0.2)
    assert log.error is not None and "No space" in log.error
    assert not log.enabled, "kept queueing into a dead disk"
    log.write(_frames(1)[0])        # must not raise
    log.stop()


def test_rotation_keeps_the_directory_under_its_cap(tmp_path):
    """A hub that fills its SD card cannot write the log that would explain
    why it stopped flying."""
    log = FlightLog(tmp_path, max_file_bytes=2000, max_total_bytes=6000,
                    flush_interval_s=0.01)
    log.start()
    for f in _frames(400):
        log.write(f)
    _drain(log)

    files = list(tmp_path.glob("commandant-*.tlog"))
    total = sum(p.stat().st_size for p in files)
    assert log.rotations > 1, "never rotated"
    assert log.pruned > 0, "never pruned"
    # The cap is enforced at rotation, so the live file may carry it over by
    # one file's worth -- bounded, which is the property that matters.
    assert total <= 6000 + 2000 + 300, f"{total} bytes over a 6000 cap"


def test_an_unset_clock_is_named_as_such_not_dated_1970(monkeypatch, tmp_path):
    monkeypatch.setattr(time, "time", lambda: 1000.0)   # no RTC, never synced
    log = FlightLog(tmp_path).start()
    assert not log.clock_was_set
    assert "nortc" in log.path.name, log.path.name
    log.stop()


def test_the_log_is_pushed_to_the_device_not_just_to_the_page_cache(tmp_path):
    """flush() moves our buffer into the OS; only fsync() reaches the card.
    The first version of this file flushed on a timer and said in a comment
    that this protected the tail "on a power cut" -- it did not, and the whole
    point of a flight recorder is the flight where the power went away. The
    distinction is invisible in the file's contents, so it is asserted on the
    syscall."""
    import gs.flightlog as fl

    synced = []
    real = fl.os.fsync
    fl.os.fsync = lambda fd: (synced.append(fd), real(fd))[1]
    try:
        log = fl.FlightLog(tmp_path, flush_interval_s=0.01, fsync_interval_s=0.02)
        log.start()
        for f in _frames(10):
            log.write(f)
        time.sleep(0.2)
        _drain(log)
    finally:
        fl.os.fsync = real
    assert synced, "never reached the device"
    assert log.fsyncs > 0


def test_durability_can_be_left_to_the_filesystem(tmp_path):
    """fsync costs write amplification on an SD card, and a filesystem's own
    commit interval may already be the bound somebody wants. Zero means do not
    do it -- and must not mean 'do it constantly'."""
    import gs.flightlog as fl

    synced = []
    real = fl.os.fsync
    fl.os.fsync = lambda fd: synced.append(fd)
    try:
        log = fl.FlightLog(tmp_path, flush_interval_s=0.01, fsync_interval_s=0)
        log.start()
        for f in _frames(10):
            log.write(f)
        time.sleep(0.15)
        _drain(log)
    finally:
        fl.os.fsync = real
    assert not synced, f"fsynced {len(synced)} times with the interval off"
    # Still readable: turning off fsync must not turn off flushing.
    assert sorted(tmp_path.glob("*.tlog"))[0].stat().st_size > 0


def test_a_crash_loses_at_most_the_flush_interval_not_the_whole_buffer(tmp_path):
    """The real justification for the 1 s flush, stated as a test: without it
    the 64 kB buffer holds ~18 seconds of a 57600 link, and a kill -9 takes all
    of it. Read the file back WITHOUT closing the log, which is what a reader
    would see if gs were killed right now."""
    log = FlightLog(tmp_path, flush_interval_s=0.01, fsync_interval_s=0)
    log.start()
    for f in _frames(30):
        log.write(f)
    time.sleep(0.2)                      # a flush interval or two, no stop()

    conn = mavutil.mavlink_connection(str(log.path))
    n = 0
    while conn.recv_match(blocking=False) is not None:
        n += 1
    assert n >= 25, f"only {n} of 30 frames were readable before shutdown"
    log.stop()


# --- the JSON ingest path, which the tlog could not hold --------------------

def test_the_json_feed_is_recorded_beside_the_mavlink_log(tmp_path):
    """On a flightdyn-only rig this feed IS the flight: the solar and power
    model, the sim's wind, and on a run with no autopilot locked, the whole of
    the vehicle state. A log that recorded only MAVLink was missing its own data
    source on exactly the runs it was written for.

    It cannot go in the .tlog -- these are not MAVLink frames, and inventing a
    message id to smuggle them in would break every reader that makes a .tlog
    worth writing. So: JSON Lines beside it, sharing the basename."""
    log = FlightLog(tmp_path).start()
    log.write(_frames(3)[0])
    for i in range(4):
        log.write_json(json.dumps({"genW": 120 + i, "windN": 2.5}).encode())
    _drain(log)

    assert log.json_path.name.endswith(".jsonl")
    assert log.json_path.stem == log.path.stem, "the two halves do not pair up"
    lines = [json.loads(l) for l in log.json_path.read_text().splitlines()]
    assert len(lines) == 4, lines
    assert [l["frame"]["genW"] for l in lines] == [120, 121, 122, 123]
    assert all(l["tUs"] > 1_577_836_800_000_000 for l in lines), "no usable timestamp"
    # And the MAVLink half is untouched and still replayable.
    conn = mavutil.mavlink_connection(str(log.path))
    assert conn.recv_match(type="GLOBAL_POSITION_INT", blocking=False) is not None


def test_a_malformed_datagram_is_kept_rather_than_dropped(tmp_path):
    """The feed coming out wrong is a fault worth seeing. Keeping it must not
    cost the file its line-by-line readability."""
    log = FlightLog(tmp_path).start()
    log.write_json(b'{"genW": 120}')
    log.write_json(b'{"genW": not-json')
    log.write_json(b'\xff\xfe binary nonsense')
    _drain(log)

    lines = [json.loads(l) for l in log.json_path.read_text().splitlines()]
    assert len(lines) == 3, "a malformed frame was dropped"
    assert lines[0]["frame"]["genW"] == 120
    assert "invalid" in lines[1] and "not-json" in lines[1]["invalid"]
    assert "invalid" in lines[2], "binary input broke the line"


def test_both_streams_share_one_bound_so_neither_can_starve_the_link(tmp_path):
    """One queue, one writer thread, one drop counter. Two independent bounds
    would mean a flood on one path could still fill memory while the other
    looked healthy."""
    log = FlightLog(tmp_path, queue_max=4)      # never started: nothing drains
    for _ in range(50):
        log.write(_frames(1)[0])
        log.write_json(b'{"genW": 1}')
    assert log.dropped >= 90, log.dropped
    assert log._q.qsize() <= 4


def test_pruning_takes_the_json_sidecars_with_the_tlogs(tmp_path):
    """Otherwise the cap counts half the bytes and the SD card fills anyway."""
    log = FlightLog(tmp_path, max_file_bytes=2000, max_total_bytes=6000,
                    flush_interval_s=0.01, fsync_interval_s=0)
    log.start()
    for f in _frames(400):
        log.write(f)
        log.write_json(b'{"genW": 100}')
    _drain(log)

    total = sum(p.stat().st_size for p in tmp_path.glob("commandant-*"))
    assert log.pruned > 0, "never pruned"
    assert total <= 6000 + 2000 + 600, f"{total} bytes over a 6000 cap"
    assert any(p.suffix == ".jsonl" for p in tmp_path.glob("commandant-*"))


def test_the_json_sidecar_is_readable_while_gs_is_still_running(tmp_path):
    """The sidecar was flushed only from _sync(), which returns at the top when
    fsync is off, so with fsync_interval_s=0 -- documented as supported -- it
    sat in its userspace buffer forever: MEASURED, 200 records written and the
    .jsonl was 0 bytes on disk after 3 seconds. A kill -9, an OOM or a systemd
    restart lost the whole thing, which is exactly what FLUSH_INTERVAL_S exists
    to bound, and nothing could tail the file meanwhile."""
    log = FlightLog(tmp_path, flush_interval_s=0.02, fsync_interval_s=0).start()
    for i in range(200):
        log.write_json(json.dumps({"genW": i}).encode())
    for _ in range(200):               # a few flush intervals, no stop()
        if log._q.empty():
            break
        time.sleep(0.01)
    time.sleep(0.2)

    lines = log.json_path.read_text().splitlines()
    assert len(lines) >= 190, f"{len(lines)} of 200 records on disk before stop()"
    assert json.loads(lines[0])["frame"]["genW"] == 0
    log.stop()


def test_a_flightdyn_only_flight_still_rotates_and_prunes(tmp_path):
    """The size check ran only in the tlog branch and the json branch returned
    before it, so on a flightdyn-only rig -- where write_json's docstring says
    the sidecar "carries the whole flight" -- the tlog position stayed 0, which
    meant no rotation and (since _prune only runs from _open_file) no pruning
    at all. MEASURED with max_file_bytes=4096: 0 rotations and a 270,890-byte
    sidecar, 66x over its cap, heading for the full card the cap exists to
    prevent."""
    log = FlightLog(tmp_path, max_file_bytes=4096, max_total_bytes=12_000,
                    flush_interval_s=0.01, fsync_interval_s=0).start()
    for i in range(1500):
        log.write_json(json.dumps({"genW": i, "windN": 2.0}).encode())
    _drain(log)

    assert log.rotations > 1, "a json-only flight never rotated"
    for p in tmp_path.glob("commandant-*.jsonl"):
        assert p.stat().st_size <= 4096 + 200, f"{p.name} is {p.stat().st_size} bytes"
    assert log.pruned > 0, "a json-only flight never pruned"
    total = sum(p.stat().st_size for p in tmp_path.glob("commandant-*"))
    assert total <= 12_000 + 4096 + 600, f"{total} bytes over a 12000 cap"


# --- the event log: on the device per line, and a failure is told -------------

def test_each_event_line_is_fsynced(tmp_path, monkeypatch):
    """flush() stops at the page cache. These are the lines wanted after a hub
    loses power, and there are a few a minute."""
    import os as _os
    log = FlightLog(tmp_path).start()
    synced = []
    real = _os.fsync
    monkeypatch.setattr(_os, "fsync", lambda fd: (synced.append(fd), real(fd))[1])
    log.write_event("statustext", text="one")
    log.write_event("statustext", text="two")
    assert synced.count(log._efh.fileno()) == 2
    log.stop()


def test_an_event_log_that_stops_being_written_is_told_to_the_consoles_once(tmp_path):
    import json as _json
    from gs.bridge import Bridge
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1", log_dir=str(tmp_path))
    b.flight_log.start()
    said = []
    real = b._broadcast
    b._broadcast = lambda obj: (said.append(obj), real(obj))[1]

    class Full:
        def write(self, text):
            raise OSError(28, "No space left on device")
    b.flight_log._efh = Full()
    b._say(4, "first")
    b._say(4, "second")
    assert [s["text"] for s in said] == [
        "gs: first",
        "gs: the event log can no longer be written (OSError: [Errno 28] No space left on "
        "device). Messages from now on are shown here but NOT saved: note by hand anything "
        "you will need after the flight.",
        "gs: second"]
    assert said[1]["severity"] == 2
    assert b.flight_log.status()["eventsError"].startswith("OSError")
    b.flight_log.stop()


def test_consoles_commander_changes_and_the_battery_source_are_recorded(tmp_path):
    import asyncio
    import json as _json
    from gs.bridge import Bridge
    from test_flight_ready import RecordingConn, _heartbeat, _msg
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1", log_dir=str(tmp_path))
    b.flight_log.start()

    class Ws:
        def __init__(self, port, frames=()):
            self.remote_address = ("10.0.0.7", port)
            self._frames = list(frames)

        async def send(self, payload):
            pass

        def __aiter__(self):
            return self

        async def __anext__(self):
            if not self._frames:
                raise StopAsyncIteration
            return self._frames.pop(0)

    async def session():
        handler = []

        class Stop(Exception):
            pass

        def serve(h, *a, **k):
            handler.append(h)
            raise Stop
        import gs.bridge as B
        real = B.websockets.serve
        B.websockets.serve = serve
        try:
            await b._serve()
        except Stop:
            pass
        finally:
            B.websockets.serve = real
        first = Ws(5001, [_json.dumps({"type": "claim", "id": "c1"})])
        await handler[0](first)
        b._commander = other = Ws(5002)
        await b._on_ws_message(Ws(5003), _json.dumps({"type": "claim", "id": "c2", "force": True}))
        assert b._commander is not other
    asyncio.run(session())
    conn = RecordingConn()
    b._on_mav(conn, _heartbeat())
    b._on_mav(conn, _msg("BATTERY_STATUS", id=39, voltages=[24000] + [65535] * 9,
                         current_battery=300, battery_remaining=80))
    lines = [_json.loads(l) for l in b.flight_log.events_path.read_text().splitlines()]
    b.flight_log.stop()
    assert [(l["kind"], l["text"]) for l in lines if l["kind"] != "link"] == [
        ("console", "console connected from 10.0.0.7:5001"),
        ("commander", "command taken by 10.0.0.7:5001"),
        ("console", "console disconnected (10.0.0.7:5001)"),
        ("commander", "command released: the commander's console (10.0.0.7:5001) disconnected"),
        ("commander", "command taken over by 10.0.0.7:5003 from 10.0.0.7:5002"),
        ("source", "batterySource None -> packs")]
