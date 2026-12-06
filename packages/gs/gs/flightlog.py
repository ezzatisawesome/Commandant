"""A replayable record of everything that crossed the link.

gs decoded every frame and then dropped it. That makes a field anomaly
unreproducible: you cannot replay it, diff it against a good flight, or show
anyone what the radio actually carried -- only describe it from memory, which is
exactly what a debrief should not rest on.

FORMAT. The standard telemetry log: each record is an 8-byte big-endian
microsecond timestamp followed by the raw MAVLink frame, concatenated with no
framing of its own (the frame's own length field is the framing). pymavlink,
MAVExplorer and QGroundControl all read this directly, so the log is useful
without anything from this repo -- which is the point. A custom format would
have been easier to write and useless on a laptop that does not have Commandant
checked out.

CLOCKS. The hub is a Raspberry Pi with no RTC: its wall clock is wrong until
something tells it otherwise, and then it STEPS, possibly mid-flight. Timestamps
are therefore anchored once at startup and advanced by monotonic deltas, so a
step cannot make the log go backwards or open a hole in it. If the clock looked
unset when the log opened, the filename says so rather than implying a date
nobody should trust.

BLOCKING. Writes happen on their own thread behind a bounded queue. An SD card
flush can block for tens of milliseconds, and the MAVLink receive loop is not a
place to discover that -- it is the thread that notices the aircraft. If the
queue fills, records are DROPPED and counted: losing part of the log is a bad
day, and blocking the link to avoid it would be a worse one.

EVENTS. What went wrong, in words, is a third file: `<first tlog>.events.jsonl`,
one per session (it does not rotate with the tlog). See write_event.
"""

# --- notes kept from docs/gs-notes.md: the module as first written, and lines since rewritten (each under
# the line it was filed on) ---
# [module]
# A replayable record of everything that crossed the link.
#
# gs decoded every frame and then dropped it. That makes a field anomaly
# unreproducible: you cannot replay it, diff it against a good flight, or show
# anyone what the radio actually carried -- only describe it from memory, which is
# exactly what a debrief should not rest on.
#
# FORMAT. The standard telemetry log: each record is an 8-byte big-endian
# microsecond timestamp followed by the raw MAVLink frame, concatenated with no
# framing of its own (the frame's own length field is the framing). pymavlink,
# MAVExplorer and QGroundControl all read this directly, so the log is useful
# without anything from this repo -- which is the point. A custom format would
# have been easier to write and useless on a laptop that does not have Commandant
# checked out.
#
# CLOCKS. The hub is a Raspberry Pi with no RTC: its wall clock is wrong until
# something tells it otherwise, and then it STEPS, possibly mid-flight. Timestamps
# are therefore anchored once at startup and advanced by monotonic deltas, so a
# step cannot make the log go backwards or open a hole in it. If the clock looked
# unset when the log opened, the filename says so rather than implying a date
# nobody should trust.
#
# BLOCKING. Writes happen on their own thread behind a bounded queue. An SD card
# flush can block for tens of milliseconds, and the MAVLink receive loop is not a
# place to discover that -- it is the thread that notices the aircraft. If the
# queue fills, records are DROPPED and counted: losing part of the log is a bad
# day, and blocking the link to avoid it would be a worse one.
#
# EVENTS. What went wrong, in words, is a third file: `<first tlog>.events.jsonl`,
# one per session (it does not rotate with the tlog). See write_event.

from __future__ import annotations

import collections
import json
import os
import queue
import struct
import shutil
import threading
import time
from pathlib import Path

# A record is 8 bytes of timestamp plus the frame; MAVLink 2 frames run to 280
# bytes, so files are sized in megabytes rather than records.
MAX_FILE_BYTES = 32 * 1024 * 1024
# Total across all files, sized from the disk (a fixed 512 MiB was 4.6 h of HITL
# over USB, and pruning deleted the start of the run being flown): up to
# LOG_DISK_SHARE of the filesystem, always leaving DISK_RESERVE_BYTES free.
# `max_total_bytes` (gs --log-max-mb) pins a fixed cap instead.
# Total across all files, by default sized from the disk rather than fixed.
#
# It was a fixed 512 MiB, said to be "days of flying". It was not: a 57600
# radio carries ~12 MB/hour, so ~42 h, and HITL over USB MEASURED on thror ~31
# kB/s -- ~112 MB/hour, 4.6 h -- while HITL runs and flights last days. Pruning
# then deleted the start of the run being flown. So the logs may take up to
# LOG_DISK_SHARE of the filesystem, and always leave DISK_RESERVE_BYTES free,
# whichever is smaller: a full card is still a daemon that cannot write
# anything, including the logs that would explain why. `max_total_bytes` (or
# gs --log-max-mb) pins a fixed cap instead.
LOG_DISK_SHARE = 0.5
DISK_RESERVE_BYTES = 1024 * 1024 * 1024
# Messages logged at most this often, by MAVLink id. HIL_ACTUATOR_CONTROLS (93)
# is 190 Hz and over half of HITL's log bytes. --log-full-rate keeps all.
# Messages logged at most this often, by MAVLink id. HIL_ACTUATOR_CONTROLS (93)
# is PX4's output to the simulator: 190 Hz MEASURED on thror, over half of
# HITL's log bytes, and a record of commands that also reach the console as
# telemetry. 10 Hz keeps the shape of every manoeuvre. --log-full-rate keeps all.
LOG_RATE_CAPS_HZ = {93: 10.0}
# Bounded so a stalled disk cannot grow it without limit. At 100 Hz of traffic
# this is ~80 seconds of slack, far more than any plausible flush.
QUEUE_MAX = 8192
# flush() reaches the OS page cache: it protects against gs DYING, not power loss.
# Two different timers, because they buy two different things and conflating
# them is how the first version of this file justified the wrong one.
#
# flush() moves our userspace buffer into the OS page cache. It does NOT reach
# the card, so it protects against gs DYING -- kill -9, OOM, a systemd restart,
# an unhandled crash -- and not against power loss. At a 57600 radio's ~3.5 kB/s
# the 64 kB buffer holds ~18 seconds of flight, which is how much a crash would
# otherwise take with it. It also makes the file readable while gs is running.
FLUSH_INTERVAL_S = 1.0
# fsync() reaches the device, and bounds what a battery coming off loses. It runs
# on the writer thread, so a slow one shows as queue depth, never a stalled link.
# 0 leaves durability to the filesystem. Its cost on a Pi SD card is NOT MEASURED.
# fsync() is the one that reaches the device, and it is the only thing that
# survives the battery coming off -- which is the flight you most want the log
# from. It costs real write amplification on an SD card, so it runs on a much
# longer timer and bounds loss to that interval rather than eliminating it.
# A filesystem's own commit (ext4 defaults to 5 s) already bounds this; doing it
# here makes the bound ours rather than a mount option nobody checked. Set to 0
# to leave durability entirely to the filesystem.
#
# NOT MEASURED ON A REAL PI SD CARD: the cost here is reasoned, not timed. It
# runs on the writer thread behind the queue, so a slow fsync shows up as queue
# depth and then as `dropped`, never as a stalled link.
FSYNC_INTERVAL_S = 10.0
# Below this the wall clock has obviously never been set (2020-01-01).
CLOCK_SANE_EPOCH = 1_577_836_800
# Event lines waiting for the disk. A flight says a few a minute; a stalled SD
# card must not grow this without limit, nor stall the thread that says them.
EVENT_QUEUE_MAX = 2048


def _routine(kind: str, fields: dict) -> bool:
    """A line the event log may shed first when its disk falls behind: a
    console coming or going, a status text of notice severity or milder."""
    return kind == "console" or (kind == "statustext" and (fields.get("severity") or 0) >= 5)


class FlightLog:
    """Append raw MAVLink frames to rotating .tlog files, off the link thread."""

    def __init__(self, directory: str | os.PathLike[str],
                 max_file_bytes: int = MAX_FILE_BYTES,
                 max_total_bytes: int | None = None,
                 queue_max: int = QUEUE_MAX,
                 flush_interval_s: float = FLUSH_INTERVAL_S,
                 fsync_interval_s: float = FSYNC_INTERVAL_S,
                 rate_caps_hz: dict[int, float] | None = None) -> None:
        self.dir = Path(directory)
        self.max_file_bytes = max_file_bytes
        self.max_total_bytes = max_total_bytes      # None: sized from the disk
        self.rate_caps_hz = LOG_RATE_CAPS_HZ if rate_caps_hz is None else rate_caps_hz
        self._last_logged: dict[int, float] = {}
        self.decimated = 0
        self.budget_bytes: int | None = None        # the cap the last prune used
        self.flush_interval_s = flush_interval_s
        self.fsync_interval_s = fsync_interval_s
        self.fsyncs = 0
        # Items are (kind, stamp_us, payload); kind picks the destination file.
        # One queue and one writer thread for both streams, so they share the
        # bound and the drop accounting rather than each having their own.
        self._q: queue.Queue[tuple[str, int, bytes] | None] = queue.Queue(maxsize=queue_max)
        self._thread: threading.Thread | None = None
        self._fh = None
        self._jfh = None
        self._efh = None
        # Event lines waiting for the writer thread: (routine, line). See write_event.
        self._eq: collections.deque[tuple[bool, str]] = collections.deque()
        self._econd = threading.Condition()
        self._ebusy = False
        self._ethread: threading.Thread | None = None
        self.event_queue_max = EVENT_QUEUE_MAX
        self.events_dropped = 0                 # routine lines shed
        self.events_lost = 0                    # lines that matter, lost: told to every console
        self.events_error: str | None = None    # why event lines stopped being saved
        self.path: Path | None = None
        self.json_path: Path | None = None
        self.events_path: Path | None = None
        self.events_written = 0
        # Counters, read by status(). Dropped is the one that matters: a log
        # with a silent hole in it is worse than one that admits the hole.
        self.written = 0
        self.json_written = 0
        self.dropped = 0
        self.bytes_written = 0
        self.rotations = 0
        self.pruned = 0
        self.error: str | None = None
        self.enabled = True
        # One wall-clock anchor, advanced by monotonic deltas. See CLOCKS.
        self._wall0_us = int(time.time() * 1_000_000)
        self._mono0 = time.monotonic()
        self.clock_was_set = time.time() >= CLOCK_SANE_EPOCH

    # --- the link thread's half -------------------------------------------
    def stamp_us(self) -> int:
        return self._wall0_us + int((time.monotonic() - self._mono0) * 1_000_000)

    def write(self, frame: bytes | bytearray | None, msg_id: int | None = None) -> None:
        """Queue one raw frame. Never blocks, never raises: this is called from
        the MAVLink receive loop and from every send, and a logger that can
        interrupt either is not worth having. `msg_id` lets a capped message
        (LOG_RATE_CAPS_HZ) be thinned; without it every frame is kept."""
        if not self.enabled or not frame:
            return
        hz = self.rate_caps_hz.get(msg_id) if msg_id is not None else None
        if hz:
            now = time.monotonic()
            if now - self._last_logged.get(msg_id, -1e9) < 1.0 / hz:
                self.decimated += 1
                return
            self._last_logged[msg_id] = now
        try:
            self._q.put_nowait(("mav", self.stamp_us(), bytes(frame)))
        except queue.Full:
            self.dropped += 1

    # Queue one JSON telemetry datagram, for the sidecar.
    #
    # The MAVLink log could not hold these: they are not MAVLink frames, and
    # inventing a message id to smuggle them into a .tlog would break every
    # reader that makes the log worth writing. They go to a JSON Lines file
    # beside it, sharing its basename so a reader can pair them.
    #
    # This path carries what MAVLink has no carrier for -- the solar and power
    # model, the sim's modelled wind -- and on a flightdyn-only rig it carries
    # the whole flight. A log that omitted it would be missing its own data
    # source on exactly the runs it was written for.
    #
    # The raw datagram is kept even when it is not valid JSON, because a feed
    # sending malformed frames is a thing somebody will need to see.
    def write_json(self, datagram: bytes | bytearray | None) -> None:
        """Queue one JSON telemetry datagram for the .jsonl sidecar beside the
        tlog (not a MAVLink frame, so not in it). Kept raw even when it is not
        valid JSON: on a feed-only rig this is the whole flight."""
        if not self.enabled or not datagram:
            return
        try:
            self._q.put_nowait(("json", self.stamp_us(), bytes(datagram)))
        except queue.Full:
            self.dropped += 1

    # Append one line to the session's event log, and flush it now.
    #
    # The record an operator reviews after a flight: every pack event, every
    # status text, every refused request, and the session's own facts (the
    # declared endpoint, the vehicle locked onto). One JSON object per line:
    # `t` (wall-clock ms), `time` (the same, ISO UTC), `tUs` (this log's
    # anchored clock, to line a line up against the .tlog), `kind`, then the
    # event's own fields.
    #
    # Written on the caller's thread and fsynced per line, unlike the frames:
    # these are a few lines a minute, and the last ones before gs or the hub's
    # power dies are the ones wanted, so they must not be sitting in a queue,
    # a buffer or the page cache (flush alone stops at the page cache: see
    # FSYNC_INTERVAL_S). A failure stops the event log and is kept in
    # `events_error`, which the bridge tells every console once. The
    # wall clock is read fresh (CLOCKS): on a hub whose clock steps mid-flight
    # `t` steps with it and `tUs` does not.
    def write_event(self, kind: str, **fields) -> None:
        """Queue one line for the session's event log: what an operator reviews
        after a flight. One JSON object per line: `t` (wall-clock ms), `time`
        (the same, ISO UTC), `tUs` (this log's anchored clock, to line it up
        against the .tlog), `kind`, then the event's own fields.

        Never blocks and never raises: the caller is the MAVLink thread, and an
        fsync on an SD card can take longer than a heartbeat. The writer thread
        fsyncs each batch, so a line is on the card milliseconds after it is
        said. The queue is bounded: when the disk falls behind, routine lines
        (_routine) are shed first; a line that matters is lost only when the
        queue holds nothing else, and then `events_lost` counts it, the bridge
        tells every console, and the log itself gets a `dropped` line."""
        if self._efh is None:
            return
        routine = _routine(kind, fields)
        line = self._event_line(kind, fields)
        with self._econd:
            if len(self._eq) >= self.event_queue_max:
                oldest = next((i for i, (r, _) in enumerate(self._eq) if r), None)
                if routine or oldest is None:
                    self.events_dropped += routine
                    self.events_lost += not routine
                    return
                del self._eq[oldest]
                self.events_dropped += 1
            self._eq.append((routine, line))
            self._econd.notify_all()

    def _event_line(self, kind: str, fields: dict) -> str:
        now = time.time()       # read fresh: on a hub whose clock steps, `t` steps and `tUs` does not
        rec = {"t": int(now * 1000),
               "time": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + f".{int(now * 1000) % 1000:03d}Z",
               "tUs": self.stamp_us(), "kind": kind, **fields}
        return json.dumps(rec, separators=(",", ":"), default=str) + "\n"

    def flush_events(self, timeout: float = 5.0) -> bool:
        """Wait until every queued event line is on disk. False on a timeout."""
        with self._econd:
            return self._econd.wait_for(lambda: not self._eq and not self._ebusy, timeout)

    def _write_events(self) -> None:
        """The event writer thread: each batch written, flushed and fsynced.
        A failure stops the event log (the frames keep being logged) and is
        kept in `events_error`, which the bridge tells every console once."""
        said = (0, 0)
        while True:
            with self._econd:
                self._ebusy = False
                self._econd.notify_all()
                self._econd.wait_for(lambda: self._eq or self._efh is None)
                fh, lines = self._efh, [line for _, line in self._eq]
                if fh is None:
                    self._eq.clear()
                    return
                self._eq.clear()
                self._ebusy = True
                shed = (self.events_dropped, self.events_lost)
            if shed != said:
                said = shed
                lines.append(self._event_line("dropped", {
                    "severity": 2 if shed[1] else 5, "routine": shed[0], "critical": shed[1],
                    "text": f"the event log could not keep up: so far {shed[0]} routine and "
                            f"{shed[1]} critical lines were not saved"}))
            try:
                fh.write("".join(lines))
                fh.flush()
                os.fsync(fh.fileno())
                self.events_written += len(lines)
            except Exception as exc:
                print(f"[gs] event log write failed ({exc!r}); no more events are saved this session")
                self.events_error = f"{type(exc).__name__}: {exc}"
                with self._econd:
                    self._efh = None

    # --- lifecycle ---------------------------------------------------------
    def start(self) -> "FlightLog":
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
            self._open_file()
            # Named after the session's first tlog, and line-buffered as well
            # as flushed: see write_event.
            self.events_path = self.path.with_suffix(".events.jsonl")
            self._efh = open(self.events_path, "a", buffering=1)
            self._ethread = threading.Thread(target=self._write_events, name="eventlog", daemon=True)
            self._ethread.start()
        except OSError as exc:
            self._fail(f"cannot open flight log in {self.dir}: {exc}")
            return self
        self._thread = threading.Thread(target=self._run, name="flightlog", daemon=True)
        self._thread.start()
        print(f"[gs] flight log: {self.path}")
        return self

    def stop(self, timeout: float = 5.0) -> None:
        """Flush and close. Called on shutdown; the tail of a log is usually the
        interesting part, so this waits rather than abandoning the queue."""
        if self._thread is not None:
            self.enabled = False
            try:
                self._q.put(None, timeout=1.0)
            except queue.Full:
                pass
            self._thread.join(timeout=timeout)
        self._close_file()
        self.flush_events(timeout)
        with self._econd:
            fh, self._efh = self._efh, None
            self._econd.notify_all()
        if self._ethread is not None:
            self._ethread.join(timeout)
        if fh is not None:
            fh.close()

    # --- the writer thread's half -----------------------------------------
    # Both open handles, on the FLUSH_INTERVAL_S timer.
    #
    # The sidecar used to be flushed only from _sync(), which returns at the
    # top when fsync is off, so its flush bound was the 10 s fsync interval at
    # best and never at all with fsync_interval_s=0. MEASURED: 200 records
    # written with fsync off left the .jsonl at 0 bytes on disk after 3
    # seconds -- a kill -9, an OOM or a systemd restart took the entire flight
    # with it, and nothing could read the file while gs was running. That is
    # precisely what the 1 s flush exists to bound (see FLUSH_INTERVAL_S), and
    # it has to bound it for both halves of the log, not just the tlog.
    def _flush(self) -> None:
        """Both open handles, on the FLUSH_INTERVAL_S timer: the sidecar too."""
        if self._jfh is not None:
            self._safely(self._jfh.flush)
        if self._fh is not None:
            self._safely(self._fh.flush)

    # The size of the larger half of the current pair.
    #
    # Rotation was gated on the tlog's position alone, and the json branch of
    # the writer loop returned before reaching the check. On a flightdyn-only
    # rig -- the case write_json's docstring calls out, where the sidecar
    # "carries the whole flight" -- the tlog position stays 0 forever, so
    # nothing ever rotated and _prune() (which only runs from _open_file)
    # never ran either. MEASURED with max_file_bytes=4096: 0 rotations and a
    # 270,890-byte sidecar, 66x over the cap, on the way to the full card
    # MAX_FILE_BYTES exists to prevent.
    def _file_bytes(self) -> int:
        """The size of the larger half of the current pair: on a feed-only rig
        the tlog stays empty and the sidecar is what must rotate."""
        n = 0
        for fh in (self._fh, self._jfh):
            if fh is None:
                continue
            try:
                n = max(n, fh.tell())
            except Exception:
                pass            # a closed handle, or a test double
        return n

    def _sync(self) -> None:
        """Push the page cache to the device. Flush first: fsync does not know
        about our userspace buffer."""
        if self._fh is None or not self.fsync_interval_s:
            return
        self._flush()
        if self._fh is None:
            return
        try:
            fd = self._fh.fileno()
        except Exception:
            return      # not a real file (a closed handle, or a test double)
        if self._safely(os.fsync, fd):
            self.fsyncs += 1

    def _run(self) -> None:
        try:
            self._drain()
        except Exception as exc:
            # The backstop for anything _safely does not wrap: say so and stop
            # accepting records, rather than die with status() reading healthy.
            self._fail(f"flight log writer stopped: {exc!r}")

    def _drain(self) -> None:
        last_flush = last_sync = time.monotonic()
        while True:
            try:
                item = self._q.get(timeout=self.flush_interval_s)
            except queue.Empty:
                item = None
                self._flush()
                last_flush = time.monotonic()
                if time.monotonic() - last_sync >= self.fsync_interval_s:
                    self._sync()
                    last_sync = time.monotonic()
                continue
            if item is None:
                break
            kind, stamp, payload = item
            if kind == "json":
                if self._jfh is None:
                    continue
                try:
                    body = json.loads(payload.decode("utf-8"))
                    line = json.dumps({"tUs": stamp, "frame": body},
                                      separators=(",", ":"))
                except Exception:
                    # Not valid JSON. Keep it anyway, marked, so the file stays
                    # readable line by line and the malformed input survives.
                    line = json.dumps({"tUs": stamp,
                                       "invalid": payload[:400].decode("utf-8", "replace")},
                                      separators=(",", ":"))
                if not self._safely(self._jfh.write, line + "\n"):
                    continue
                self.json_written += 1
                self.bytes_written += len(line) + 1
            else:
                if self._fh is None:
                    continue
                rec = struct.pack(">Q", stamp) + payload
                if not self._safely(self._fh.write, rec):
                    continue
                self.written += 1
                self.bytes_written += len(rec)
            # Both kinds land here: the caps and the timers have to apply to
            # whichever stream the records actually arrived on.
            if self._file_bytes() >= self.max_file_bytes:
                self._rotate()
            if time.monotonic() - last_flush >= self.flush_interval_s:
                self._flush()
                last_flush = time.monotonic()
            if time.monotonic() - last_sync >= self.fsync_interval_s:
                self._sync()
                last_sync = time.monotonic()
        self._flush()
        self._sync()

    def _open_file(self) -> None:
        if self.clock_was_set:
            name = time.strftime("commandant-%Y%m%d-%H%M%S")
        else:
            # Naming this with a 1970 date would invite someone to trust it.
            name = f"commandant-nortc-{os.getpid()}-{self.rotations}"
        # Second resolution is not enough on a fast link: two rotations inside
        # one second produced the SAME name, reopened the same file in append
        # mode, and left one file growing past the cap that could never be
        # pruned (the live file is never deleted) -- the full-card failure the
        # cap exists to prevent, reached by way of the code meant to prevent it.
        # Second resolution is not enough on a fast link: two rotations inside
        # one second produced the SAME name, reopened the same file in append
        # mode, and left one file growing past the cap that could never be
        # pruned (the live file is never deleted) -- the full-card failure the
        # cap exists to prevent, reached by way of the code meant to prevent it.
        candidate = self.dir / f"{name}.tlog"
        n = 1
        while candidate.exists():
            n += 1
            candidate = self.dir / f"{name}-{n}.tlog"
        self.path = candidate
        self._fh = open(self.path, "ab", buffering=1024 * 64)
        # Same basename, so a reader can pair the two halves of one flight.
        self.json_path = candidate.with_suffix(".jsonl")
        self._jfh = open(self.json_path, "a", buffering=1024 * 16)
        self._prune()

    def _rotate(self) -> None:
        self._close_file()
        self.rotations += 1
        try:
            self._open_file()
        except OSError as exc:
            self._fail(f"cannot rotate flight log: {exc}")

    def _close_file(self) -> None:
        if self._fh is not None:
            self._sync()
            self._safely(self._fh.close)
            self._fh = None
        if self._jfh is not None:
            self._safely(self._jfh.flush)
            self._safely(self._jfh.close)
            self._jfh = None

    def _prune(self) -> None:
        """Keep the directory under its cap, oldest first. The current file is
        never pruned: deleting what is being written to would lose the flight in
        progress to save the one before it."""
        try:
            logs = sorted([p for p in self.dir.glob("commandant-*")
                           if p.suffix in (".tlog", ".jsonl")],
                          key=lambda p: p.stat().st_mtime)
        except OSError:
            return
        total = 0
        for p in logs:
            try:
                total += p.stat().st_size
            except OSError:
                pass
        budget = self.budget(total)
        self.budget_bytes = budget
        for p in logs:
            if total <= budget:
                break
            if p in (self.path, self.json_path, self.events_path):
                continue        # never the files being written to
            try:
                size = p.stat().st_size
                p.unlink()
                total -= size
                self.pruned += 1
            except OSError:
                pass

    def budget(self, logs_bytes: int) -> int:
        """The most the logs may occupy, given they occupy `logs_bytes` now."""
        if self.max_total_bytes is not None:
            return self.max_total_bytes
        try:
            du = shutil.disk_usage(self.dir)
        except OSError:
            return logs_bytes           # cannot tell: prune nothing, add nothing
        return max(0, min(int(du.total * LOG_DISK_SHARE),
                          logs_bytes + du.free - DISK_RESERVE_BYTES))

    def _safely(self, fn, *args) -> bool:
        """Any disk error disables logging and is reported once. A full SD card
        must not take the aircraft's telemetry down with it."""
        try:
            fn(*args)
            return True
        except Exception as exc:
            # Not only OSError: a ValueError from a handle closed under a
            # rotation killed the writer thread outright, after which the
            # queue filled and counted drops while status() still said
            # "enabled" -- a log quietly not being written.
            # Not only OSError: a ValueError from a handle closed under a
            # rotation killed the writer thread outright, after which the
            # queue filled and counted drops while status() still said
            # "enabled" -- a log quietly not being written.
            self._fail(f"flight log write failed: {exc!r}")
            return False

    def _fail(self, msg: str) -> None:
        if self.error is None:
            self.error = msg
            print(f"[gs] {msg}; continuing without a flight log")
        self.enabled = False

    def status(self) -> dict:
        return {
            "path": str(self.path) if self.path else None,
            "enabled": self.enabled,
            "records": self.written,
            "jsonRecords": self.json_written,
            "jsonPath": str(self.json_path) if self.json_path else None,
            "eventsPath": str(self.events_path) if self.events_path else None,
            "eventRecords": self.events_written,
            "eventsError": self.events_error,
            "eventsDropped": self.events_dropped,
            "eventsLost": self.events_lost,
            "dropped": self.dropped,
            "bytes": self.bytes_written,
            "rotations": self.rotations,
            "fsyncs": self.fsyncs,
            "pruned": self.pruned,
            "budgetBytes": self.budget_bytes,
            "decimated": self.decimated,
            "clockWasSet": self.clock_was_set,
            "error": self.error,
        }
