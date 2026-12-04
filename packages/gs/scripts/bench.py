#!/usr/bin/env python
"""How fast is the frame path, and did a change alter what gs sends?

Replays a recorded .tlog through a Bridge with no sockets: every record goes
through one turn of the mav loop, and a telemetry frame is built every 40 ms of
recorded time.

    uv run python scripts/bench.py logs/x.tlog                  # msg/s, frames/s
    uv run python scripts/bench.py logs/x.tlog --profile        # cProfile, top 25
    uv run python scripts/bench.py logs/x.tlog --dump out.jsonl # every message sent
    uv run python scripts/bench.py logs/x.tlog --src /path/to/another/src ...

--dump runs on the recording's own clock, so two trees fed the same log write
the same file byte for byte unless what gs sends has changed: `cmp` them.
"""

from __future__ import annotations

import argparse
import asyncio
import cProfile
import itertools
import os
import pstats
import sys
import time
from pathlib import Path

os.environ.setdefault("MAVLINK20", "1")
FRAME_EVERY_US = 40_000


class Inline:
    """Stands in for the asyncio loop: a hand-off runs at once, in order."""
    def call_soon_threadsafe(self, fn, *args):
        fn(*args)


class Sent:
    """Stands in for the relay, which is offered every payload a console gets."""
    connected, sent, dropped = True, 0, 0

    def __init__(self):
        self.payloads = []

    def offer(self, payload, kind):
        self.payloads.append(payload)


def turn_of(bridge, conn):
    if hasattr(bridge, "_turn"):
        return lambda msg: bridge._turn(conn, msg)
    b = bridge

    def turn(msg):      # the mav loop's body before it had a name
        b._service_heartbeat(conn)
        b._on_mav(conn, msg)
        b._service_commands(conn)
        b._service_params(conn)
        b._service_misc(conn)
        b._service_missions(conn)
        b._service_event_metadata(conn)
        b._service_packs()
        b._expire_text_runs()
    return turn


async def drive(mod, replay, recs, mppts, recorded_clock):
    b = mod.Bridge(mavlink_endpoint="udpin:127.0.0.1:1", mppts=mppts, events_meta=None)
    b._loop, b.relay = Inline(), Sent()
    turn, clock = turn_of(b, replay._NullConn()), [recs[0][0]]
    if recorded_clock:
        mod._mono_ms = lambda: mod._MONO_ORIGIN_MS + (clock[0] - recs[0][0]) // 1000
        mod._now_ms = lambda: clock[0] // 1000
    next_frame, frames, t_frames = recs[0][0], 0, 0.0
    t0 = time.perf_counter()
    for stamp, kind, payload in recs:
        clock[0] = stamp
        turn(payload) if kind == "mav" else b._apply_json(payload)
        if stamp >= next_frame:
            next_frame = stamp + FRAME_EVERY_US
            f0 = time.perf_counter()
            b._broadcast_tick()
            t_frames += time.perf_counter() - f0
            frames += 1
            if recorded_clock:
                await asyncio.sleep(0)      # let spawned deliveries run, in order
    total = time.perf_counter() - t0
    return b, len(recs) / (total - t_frames), frames / t_frames


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("tlog")
    ap.add_argument("--src", default=str(Path(__file__).resolve().parent.parent / "src"))
    ap.add_argument("--limit", type=int, default=200_000, help="records replayed")
    ap.add_argument("--mppts", default="", help="as gs --mppts")
    ap.add_argument("--dump", help="write every payload sent, on the recorded clock")
    ap.add_argument("--profile", action="store_true")
    args = ap.parse_args()
    sys.path.insert(0, args.src)
    import gs.bridge as mod
    import gs.replay as replay

    t0 = time.perf_counter()
    recs = list(itertools.islice(replay.records(Path(args.tlog)), args.limit))
    print(f"{len(recs)} records decoded at {len(recs) / (time.perf_counter() - t0):,.0f} /s (pymavlink)")
    mppts = mod.parse_mppts(args.mppts)
    if args.dump:
        b, _, _ = asyncio.run(drive(mod, replay, recs, mppts, True))
        Path(args.dump).write_text("\n".join(b.relay.payloads) + "\n")
        print(f"{len(b.relay.payloads)} payloads -> {args.dump}; handler errors {b.handler_errors}")
        return 0
    if args.profile:
        prof = cProfile.Profile()
        prof.runcall(lambda: asyncio.run(drive(mod, replay, recs, mppts, False)))
        pstats.Stats(prof).strip_dirs().sort_stats("tottime").print_stats(25)
        return 0
    runs = [asyncio.run(drive(mod, replay, recs, mppts, False))[1:] for _ in range(5)]
    print(f"mav loop turns: {max(r[0] for r in runs):,.0f} msg/s   "
          f"telemetry frames built and encoded: {max(r[1] for r in runs):,.0f} /s   (best of 5)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
