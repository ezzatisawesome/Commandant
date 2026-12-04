"""The flight log is only worth having if pymavlink (what MAVExplorer uses) can read it back."""

from __future__ import annotations

import json
import os
import struct
import time

os.environ.setdefault("MAVLINK20", "1")

import pytest                                                    # noqa: E402
from pymavlink import mavutil                                    # noqa: E402
from pymavlink.dialects.v20 import common as m                   # noqa: E402

from gs.flightlog import FlightLog                               # noqa: E402

EPOCH_2020_US = 1_577_836_800_000_000
JSON_FRAME = b'{"genW": 100}'


def _frames(n: int, start_boot: int = 1000) -> list[bytes]:
    """Real encoded MAVLink 2 frames: the reader under test parses them."""
    mav = m.MAVLink(None, srcSystem=1, srcComponent=1)
    return [m.MAVLink_global_position_int_message(
        start_boot + i * 100, int(37.4e7), int(-122.1e7), 100_000, 50_000, 0, 0, 0, 18_000).pack(mav)
        for i in range(n)]


def _settle(log: FlightLog) -> None:
    """Wait for the writer thread to catch up."""
    for _ in range(200):
        if log._q.empty():
            break
        time.sleep(0.01)


def _drain(log: FlightLog) -> None:
    _settle(log)
    log.stop()


def _write(log: FlightLog, frames=(), jsons=(), gap_s=0.0) -> FlightLog:
    for f in frames:
        log.write(f)
        if gap_s:
            time.sleep(gap_s)
    for j in jsons:
        log.write_json(j if isinstance(j, bytes) else json.dumps(j).encode())
    return log


def _replay(log: FlightLog, mtype=None) -> list:
    conn = mavutil.mavlink_connection(str(log.path))
    return list(iter(lambda: conn.recv_match(type=mtype, blocking=False), None))


def _json_lines(log: FlightLog) -> list[dict]:
    return [json.loads(l) for l in log.json_path.read_text().splitlines()]


def _total_bytes(tmp_path, pattern="commandant-*") -> int:
    return sum(p.stat().st_size for p in tmp_path.glob(pattern))


def test_a_log_replays_through_pymavlink(tmp_path):
    log = _write(FlightLog(tmp_path).start(), _frames(50))
    _drain(log)
    boots = [msg.time_boot_ms for msg in _replay(log, "GLOBAL_POSITION_INT")]
    assert len(boots) == 50, f"replayed {len(boots)} of 50"
    assert boots == [1000 + i * 100 for i in range(50)], "frames came back altered"


def test_timestamps_are_recoverable_and_ascending(tmp_path):
    log = _write(FlightLog(tmp_path).start(), _frames(20), gap_s=0.002)
    _drain(log)

    raw = log.path.read_bytes()
    stamps, off = [], 0
    while off < len(raw):
        stamps.append(struct.unpack(">Q", raw[off:off + 8])[0])
        length = raw[off + 8 + 1]          # MAVLink 2: len is the 2nd byte
        off += 8 + 12 + length             # header(10)+payload+crc(2)
    assert len(stamps) == 20
    assert stamps == sorted(stamps), "a log that goes backwards cannot be replayed"
    assert all(s > EPOCH_2020_US for s in stamps), "not microseconds since epoch"


def test_a_wall_clock_step_cannot_rewind_the_log(monkeypatch, tmp_path):
    """The Pi has no RTC and NTP steps time.time(): stamps are one anchor plus monotonic deltas."""
    log = FlightLog(tmp_path)
    first = log.stamp_us()
    monkeypatch.setattr(time, "time", lambda: 0.0)   # clock yanked backwards
    assert log.stamp_us() >= first, "a wall-clock step rewound the log"


def test_a_full_queue_drops_records_instead_of_blocking_the_link(tmp_path):
    """Back-pressure would turn a disk stall into a telemetry stall; drops are counted instead."""
    log = FlightLog(tmp_path, queue_max=4)      # never started: nothing drains the queue
    started = time.monotonic()
    _write(log, _frames(200))
    assert time.monotonic() - started < 1.0, "write() blocked on a full queue"
    assert log.dropped >= 190, f"only dropped {log.dropped}"


def test_a_disk_error_stops_logging_without_stopping_gs(tmp_path):
    log = _write(FlightLog(tmp_path).start(), _frames(1))
    time.sleep(0.05)

    class Exploding:
        def write(self, *_a): raise OSError("No space left on device")
        def flush(self): pass
        def tell(self): return 0
        def close(self): pass
        def fileno(self): raise OSError("No space left on device")

    log._fh = Exploding()
    _write(log, _frames(1))
    time.sleep(0.2)
    assert log.error is not None and "No space" in log.error
    assert not log.enabled, "kept queueing into a dead disk"
    _write(log, _frames(1))         # must not raise
    log.stop()


def test_rotation_keeps_the_directory_under_its_cap(tmp_path):
    """A hub that fills its SD card cannot write the log that would explain why it stopped flying."""
    log = FlightLog(tmp_path, max_file_bytes=2000, max_total_bytes=6000, flush_interval_s=0.01).start()
    _drain(_write(log, _frames(400)))
    assert log.rotations > 1, "never rotated"
    assert log.pruned > 0, "never pruned"
    # The cap is enforced at rotation, so the live file may carry it over by one file's worth.
    total = _total_bytes(tmp_path, "commandant-*.tlog")
    assert total <= 6000 + 2000 + 300, f"{total} bytes over a 6000 cap"


def test_an_unset_clock_is_named_as_such_not_dated_1970(monkeypatch, tmp_path):
    monkeypatch.setattr(time, "time", lambda: 1000.0)   # no RTC, never synced
    log = FlightLog(tmp_path).start()
    assert not log.clock_was_set
    assert "nortc" in log.path.name, log.path.name
    log.stop()


@pytest.mark.parametrize("fsync_interval_s,wait_s", [(0.02, 0.2), (0, 0.15)])
def test_fsync_reaches_the_device_on_its_interval_and_never_when_it_is_zero(
        tmp_path, monkeypatch, fsync_interval_s, wait_s):
    """flush() stops at the page cache and only fsync() survives a power cut; 0 leaves it to the
    filesystem (SD-card write amplification) and must not mean 'constantly'."""
    synced = []
    real = os.fsync
    monkeypatch.setattr(os, "fsync", lambda fd: (synced.append(fd), real(fd))[1])
    log = FlightLog(tmp_path, flush_interval_s=0.01, fsync_interval_s=fsync_interval_s).start()
    _write(log, _frames(10))
    time.sleep(wait_s)
    _drain(log)
    if fsync_interval_s:
        assert synced, "never reached the device"
        assert log.fsyncs > 0
    else:
        assert not synced, f"fsynced {len(synced)} times with the interval off"
        # Still readable: turning off fsync must not turn off flushing.
        assert sorted(tmp_path.glob("*.tlog"))[0].stat().st_size > 0


def test_a_crash_loses_at_most_the_flush_interval_not_the_whole_buffer(tmp_path):
    """Without the flush the 64 kB buffer holds ~18 s of a 57600 link and a kill -9 takes it all."""
    log = _write(FlightLog(tmp_path, flush_interval_s=0.01, fsync_interval_s=0).start(), _frames(30))
    time.sleep(0.2)                      # a flush interval or two, no stop()
    n = len(_replay(log))
    assert n >= 25, f"only {n} of 30 frames were readable before shutdown"
    log.stop()


# --- the JSON ingest path, which the tlog could not hold --------------------

def test_the_json_feed_is_recorded_beside_the_mavlink_log(tmp_path):
    """On a flightdyn-only rig this feed IS the flight; it is not MAVLink, so JSON Lines beside
    the .tlog, sharing its basename."""
    log = _write(FlightLog(tmp_path).start(), _frames(1),
                 [{"genW": 120 + i, "windN": 2.5} for i in range(4)])
    _drain(log)

    assert log.json_path.name.endswith(".jsonl")
    assert log.json_path.stem == log.path.stem, "the two halves do not pair up"
    lines = _json_lines(log)
    assert len(lines) == 4, lines
    assert [l["frame"]["genW"] for l in lines] == [120, 121, 122, 123]
    assert all(l["tUs"] > EPOCH_2020_US for l in lines), "no usable timestamp"
    # And the MAVLink half is untouched and still replayable.
    assert _replay(log, "GLOBAL_POSITION_INT")


def test_a_malformed_datagram_is_kept_rather_than_dropped(tmp_path):
    """The feed coming out wrong is a fault worth seeing, without costing line-by-line reads."""
    log = _write(FlightLog(tmp_path).start(), jsons=[
        b'{"genW": 120}', b'{"genW": not-json', b'\xff\xfe binary nonsense'])
    _drain(log)

    lines = _json_lines(log)
    assert len(lines) == 3, "a malformed frame was dropped"
    assert lines[0]["frame"]["genW"] == 120
    assert "invalid" in lines[1] and "not-json" in lines[1]["invalid"]
    assert "invalid" in lines[2], "binary input broke the line"


def test_both_streams_share_one_bound_so_neither_can_starve_the_link(tmp_path):
    """Two independent bounds would let a flood on one path fill memory while the other looked fine."""
    log = FlightLog(tmp_path, queue_max=4)      # never started: nothing drains
    for _ in range(50):
        _write(log, _frames(1), [b'{"genW": 1}'])
    assert log.dropped >= 90, log.dropped
    assert log._q.qsize() <= 4


def test_pruning_takes_the_json_sidecars_with_the_tlogs(tmp_path):
    """Otherwise the cap counts half the bytes and the SD card fills anyway."""
    log = FlightLog(tmp_path, max_file_bytes=2000, max_total_bytes=6000,
                    flush_interval_s=0.01, fsync_interval_s=0).start()
    for f in _frames(400):
        _write(log, [f], [JSON_FRAME])
    _drain(log)

    total = _total_bytes(tmp_path)
    assert log.pruned > 0, "never pruned"
    assert total <= 6000 + 2000 + 600, f"{total} bytes over a 6000 cap"
    assert any(p.suffix == ".jsonl" for p in tmp_path.glob("commandant-*"))


def test_the_json_sidecar_is_readable_while_gs_is_still_running(tmp_path):
    """MEASURED: with fsync_interval_s=0 the sidecar was never flushed -- 200 records written,
    0 bytes on disk after 3 s -- so a kill -9 lost it all and nothing could tail it."""
    log = FlightLog(tmp_path, flush_interval_s=0.02, fsync_interval_s=0).start()
    _write(log, jsons=[{"genW": i} for i in range(200)])
    _settle(log)                       # a few flush intervals, no stop()
    time.sleep(0.2)

    lines = log.json_path.read_text().splitlines()
    assert len(lines) >= 190, f"{len(lines)} of 200 records on disk before stop()"
    assert json.loads(lines[0])["frame"]["genW"] == 0
    log.stop()


def test_a_flightdyn_only_flight_still_rotates_and_prunes(tmp_path):
    """MEASURED with max_file_bytes=4096: the size check ran only in the tlog branch, so a
    json-only flight made 0 rotations and a 270,890-byte sidecar, 66x over its cap."""
    log = FlightLog(tmp_path, max_file_bytes=4096, max_total_bytes=12_000,
                    flush_interval_s=0.01, fsync_interval_s=0).start()
    _drain(_write(log, jsons=[{"genW": i, "windN": 2.0} for i in range(1500)]))

    assert log.rotations > 1, "a json-only flight never rotated"
    for p in tmp_path.glob("commandant-*.jsonl"):
        assert p.stat().st_size <= 4096 + 200, f"{p.name} is {p.stat().st_size} bytes"
    assert log.pruned > 0, "a json-only flight never pruned"
    total = _total_bytes(tmp_path)
    assert total <= 12_000 + 4096 + 600, f"{total} bytes over a 12000 cap"


# --- the event log: on the device per line, and a failure is told -------------

def test_each_batch_of_event_lines_is_fsynced(tmp_path, monkeypatch):
    """flush() stops at the page cache. These are the lines wanted after a hub
    loses power, so the writer thread fsyncs each batch it writes."""
    import os as _os
    log = FlightLog(tmp_path).start()
    synced = []
    real = _os.fsync
    monkeypatch.setattr(_os, "fsync", lambda fd: (synced.append(fd), real(fd))[1])
    log.write_event("statustext", text="one")
    assert log.flush_events() and synced.count(log._efh.fileno()) == 1
    log.write_event("statustext", text="two")
    assert log.flush_events() and synced.count(log._efh.fileno()) == 2
    assert len(log.events_path.read_text().splitlines()) == 2
    log.stop()


def test_an_event_is_never_written_or_fsynced_on_the_callers_thread(tmp_path, monkeypatch):
    """The caller is the MAVLink thread. An SD card's fsync can outlast a
    heartbeat, and it used to run there, once per line."""
    import os as _os
    import threading
    log = FlightLog(tmp_path).start()
    release, threads = threading.Event(), []
    real = _os.fsync

    def slow_fsync(fd):
        threads.append(threading.current_thread().name)
        release.wait(5)
        return real(fd)
    monkeypatch.setattr(_os, "fsync", slow_fsync)
    t0 = time.monotonic()
    for i in range(50):
        log.write_event("statustext", severity=2, text=f"line {i}")
    assert time.monotonic() - t0 < 0.5, "write_event waited for the disk"
    release.set()
    assert log.flush_events()
    assert set(threads) == {"eventlog"}
    assert len(log.events_path.read_text().splitlines()) == 50
    log.stop()


def test_a_stalled_disk_sheds_routine_lines_first_and_says_what_it_lost(tmp_path, monkeypatch):
    """The queue is bounded. Routine lines go first; a line that matters is
    lost only when nothing else is queued, and then it is counted, the consoles
    are told once, and the log itself carries a `dropped` line."""
    import json as _json
    import os as _os
    import threading
    from gs.bridge import Bridge
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1", log_dir=str(tmp_path))
    log = b.flight_log.start()
    log.event_queue_max = 4
    release, real = threading.Event(), _os.fsync
    monkeypatch.setattr(_os, "fsync", lambda fd: (release.wait(5), real(fd))[1])
    log.write_event("statustext", severity=6, text="taken by the writer, which then stalls")
    while not log._ebusy:
        time.sleep(0.001)
    for i in range(2):
        log.write_event("statustext", severity=6, text=f"routine {i}")
    for i in range(4):
        log.write_event("pack", severity=2, text=f"critical {i}")     # evicts both routine lines
    assert (log.events_dropped, log.events_lost) == (2, 0)
    log.write_event("statustext", severity=6, text="routine, queue full of critical")
    assert (log.events_dropped, log.events_lost) == (3, 0)
    said = []
    b._broadcast = lambda obj: said.append(obj["text"])
    b._record("pack", severity=2, text="critical 4")                  # nothing left to shed
    b._record("pack", severity=2, text="critical 5")
    assert log.events_lost == 2 and len(said) == 1 and "NOT saved" in said[0]
    release.set()
    assert log.flush_events()
    lines = [_json.loads(l) for l in log.events_path.read_text().splitlines()]
    assert [l["text"] for l in lines if l["kind"] == "pack"] == [f"critical {i}" for i in range(4)]
    assert (lines[-1]["kind"], lines[-1]["routine"], lines[-1]["critical"]) == ("dropped", 3, 2)
    assert log.status()["eventsLost"] == 2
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
    b.flight_log.flush_events()     # the writer thread meets the full disk
    b._say(4, "second")
    assert [s["text"] for s in said] == [
        "gs: first",
        "gs: second",
        "gs: the event log can no longer be written (OSError: [Errno 28] No space left on "
        "device). Messages from now on are shown here but NOT saved: note by hand anything "
        "you will need after the flight."]
    assert said[2]["severity"] == 2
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
    b.flight_log.flush_events()
    lines = [_json.loads(l) for l in b.flight_log.events_path.read_text().splitlines()]
    b.flight_log.stop()
    assert [(l["kind"], l["text"]) for l in lines if l["kind"] != "link"] == [
        ("console", "console connected from 10.0.0.7:5001"),
        ("commander", "command taken by 10.0.0.7:5001"),
        ("console", "console disconnected (10.0.0.7:5001)"),
        ("commander", "command released: the commander's console (10.0.0.7:5001) disconnected"),
        ("commander", "command taken over by 10.0.0.7:5003 from 10.0.0.7:5002"),
        ("source", "batterySource None -> packs")]
