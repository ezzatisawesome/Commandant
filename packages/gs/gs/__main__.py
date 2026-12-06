"""Entry point for the ground-station daemon.

Phase 0: the MAVLink/JSON -> WebSocket telemetry bridge, ported off the old
in-Next bridge. Command authority, params and missions land incrementally per
docs/roadmap.md.
"""

from __future__ import annotations

import argparse
import os
import sys
import threading
import time
from typing import Any

from . import __version__
from . import console as _console
from . import endpoint as _endpoint
from . import protocol as P
from .bridge import VEHICLE_SOURCES, Bridge, exposure_refusal, parse_mppts
from .packs import parse_packs
from .replay import recorded_session, replay_owner as _replay_owner


class _StampedLines:
    """Prefix each line written to a stream with the local time.

    journald stamps every line itself, so under the `commandant` systemd unit
    this is not installed. Started by hand -- `start-gs-hitl.sh > gs.log` on
    thror -- nothing did: a 13 s stall in gs's own heartbeat on 2026-10-30
    could not be lined up against the relay drops or the bench, because no
    line in gs.log said when it was written."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self._at_line_start = True
        # The mav, JSON and asyncio threads all print, and print() writes the
        # text and its newline as two calls.
        self._lock = threading.Lock()

    def write(self, text: str) -> int:
        with self._lock:
            out = []
            for piece in text.splitlines(keepends=True):
                if self._at_line_start:
                    out.append(time.strftime("%Y-%m-%dT%H:%M:%S ") + piece)
                else:
                    out.append(piece)
                self._at_line_start = piece.endswith("\n")
            self._inner.write("".join(out))
        return len(text)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


def print_status(host: str, port: int, as_json: bool = False) -> int:
    """Connect to a running daemon, ask for its status, print it, exit.

    Deliberately a client of the same WS verb the console uses rather than a
    second code path: a diagnostic that reads the daemon's state through a
    different route than the UI can disagree with the UI, and then you are
    debugging the diagnostic. 0.0.0.0 is a bind address, not a destination, so
    it is dialled as localhost."""
    import asyncio
    import json

    import websockets

    target = "127.0.0.1" if host in ("0.0.0.0", "", "::") else host
    url = f"ws://{target}:{port}"

    async def ask() -> int:
        try:
            async with websockets.connect(url, open_timeout=5) as ws:
                await ws.send(json.dumps({"type": "status"}))
                for _ in range(200):          # skip the telemetry stream
                    msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
                    if msg.get("type") == "status":
                        if as_json:
                            print(json.dumps(msg))
                        else:
                            _print_status(msg)
                        return 0
                print(f"[gs] no status reply from {url} (is it an older daemon?)")
                return 1
        except Exception as exc:
            print(f"[gs] cannot reach a daemon on {url}: {exc}")
            print("      Is it running? --ws-port must match the one it serves.")
            return 1

    return asyncio.run(ask())


def _print_status(s: dict) -> None:
    def line(k: str, v: Any) -> None:
        print(f"  {k:22s} {v}")

    print(f"\ngs {s.get('version')} — up {s.get('upMs', 0) / 1000:.0f}s\n")
    print(" link")
    if s.get("vehicleSource") == "feed":
        line("vehicle is", "the simulator's JSON feed (--vehicle feed): no MAVLink link is open")
    else:
        line("endpoint", f"{s.get('endpoint')}   (declared; gs opens no other)")
    if s.get("mppts"):
        line("MPPTs declared", ", ".join(f"slot {i} = node {n}"
                                         for i, n in enumerate(s["mppts"], start=1)))
    line("budget", f"{s.get('linkBudgetBps')} B/s"
                   + ("  [pinned]" if s.get("linkBudgetPinned") else "  [inferred]"))
    line("param fetch", s.get("paramFetch"))
    line("state", f"{s.get('linkState')}"
                  + (f", data {s.get('dataAgeMs')} ms old"
                     if s.get("dataAgeMs") is not None else ""))
    v = s.get("vehicle")
    line("vehicle", f"sysid {v[0]} compid {v[1]}" if v else "none locked")
    if s.get("batterySource"):
        line("battery shown", {"packs": "the real packs (BATTERY_STATUS)",
                               "px4_instance0": "PX4's battery instance 0, not a pack "
                                                "(BATTERY_STATUS id 255)",
                               "feed": "the simulator's feed"}.get(s["batterySource"],
                                                                 s["batterySource"]))
    if s.get("feedRefusedKeys"):
        line("feed keys ignored", ", ".join(s["feedRefusedKeys"]) + "  (MAVLink owns them)")
    ages = s.get("streamAges") or {}
    if ages:
        line("streams", ", ".join(f"{g} {ms / 1000:.1f}s" for g, ms in sorted(ages.items())))
    print("\n authority")
    # The field question this answers: "why will it not let me arm?"
    line("command token", "REQUIRED" if s.get("commandTokenRequired")
         else "not set — anyone who can reach this port can command")
    print("\n clients")
    line("connected", s.get("clients"))
    line("commander held", s.get("commanderHeld"))
    busy = [f"{s.get('pendingCommands')} command(s)" if s.get("pendingCommands") else "",
            f"{s.get('pendingParamSets')} param set(s)" if s.get("pendingParamSets") else "",
            (f"param refresh {s['paramRefresh']['received']}/{s['paramRefresh']['count']}"
             if s.get("paramRefresh") else ""),
            (f"{s['missionOp']['plane']} {s['missionOp']['op']}"
             if s.get("missionOp") else "")]
    line("in flight", ", ".join(b for b in busy if b) or "nothing")
    # The two that are survivable by design, and so worth saying out loud.
    reopens, errors = s.get("linkReopens", 0), s.get("handlerErrors", 0)
    print("\n quietly survived")
    line("link reopens", f"{reopens}" + ("" if not reopens else "   <-- the link has been dropping"))
    line("handler errors", f"{errors}" + ("" if not errors else "   <-- check the daemon log"))
    wf = s.get("writeFailures", 0)
    if wf:
        line("write timeouts", f"{wf}   <-- the radio or autopilot stopped taking bytes")
    if s.get("watchdogStalls"):
        line("loop stalls", f"{s['watchdogStalls']}   <-- a loop hung; the stacks are in the daemon log")
    h = s.get("host") or {}
    if h:
        print("\n hub")
        if h.get("throttledNow") is not None:
            since = h.get("throttledSinceBoot")
            line("power / throttle", (", ".join(h["throttledNow"]) or "ok")
                 + (f"   (since boot: {', '.join(since)})" if since else ""))
        if h.get("cpuTempC") is not None:
            line("cpu temperature", f"{h['cpuTempC']} C")
        if h.get("logDiskFreeBytes") is not None:
            line("log disk free", f"{h['logDiskFreeBytes'] / 2**30:.1f} GiB")
    ev = s.get("events") or {}
    if ev.get("metadata"):
        # The source matters more than the file name: "checkout" is a file
        # guessed from a sibling PX4 build, which may not be the firmware flying.
        line("PX4 events", f"decoded {ev.get('decoded', 0)}, unknown {ev.get('unknown', 0)}  "
                           f"({os.path.basename(ev['metadata'])}, from the {ev.get('source') or '?'})")
    elif ev.get("missed") or ev.get("fetchFailures"):
        line("PX4 events", f"{ev.get('missed', 0)} UNREADABLE, {ev.get('fetchFailures', 0)} failed "
                           "reads from the vehicle — refusal reasons are being lost; see the daemon log")
    trimmed = s.get("trimmedStreams")
    if trimmed:
        # Said plainly, because the alternative is someone hunting a message in
        # a flight log that gs deliberately turned off.
        line("trimmed streams", ", ".join(trimmed) + "  (gs reads none of these)")
    fl = s.get("flightLog") or {}
    print("\n flight log")
    if not fl.get("enabled") and fl.get("error"):
        line("state", f"STOPPED — {fl['error']}")
    elif not fl.get("enabled"):
        line("state", "off (--no-log)")
    else:
        line("writing", fl.get("path"))
        if fl.get("eventsPath"):
            line("events", f"{fl.get('eventRecords', 0)} lines  "
                           f"({os.path.basename(fl['eventsPath'])})"
                           + (f"   <-- STOPPED: {fl['eventsError']}" if fl.get("eventsError") else ""))
        if fl.get("jsonRecords"):
            # Only when the feed is actually in use, so a plain PX4 flight is
            # not told about a file it has no reason to care about.
            line("json sidecar", f"{fl['jsonRecords']} frames  "
                                 f"({os.path.basename(fl.get('jsonPath') or '')})")
        line("records", f"{fl.get('records', 0)}"
                        + (f"   <-- {fl['dropped']} DROPPED, the disk is not keeping up"
                           if fl.get("dropped") else ""))
        line("on disk", f"{fl.get('bytes', 0) / 1e6:.1f} MB"
                        + (f", {fl['rotations']} rotation(s)" if fl.get("rotations") else "")
                        + (f", {fl['pruned']} pruned" if fl.get("pruned") else ""))
        if fl.get("budgetBytes") is not None:
            line("log budget", f"{fl['budgetBytes'] / 1e9:.1f} GB for all logs, oldest pruned first")
        if fl.get("decimated"):
            line("thinned", f"{fl['decimated']} actuator frames not logged (10 Hz kept; "
                            "--log-full-rate keeps all)")
        if not fl.get("clockWasSet"):
            # Worth saying before someone correlates this log with a video.
            line("clock", "was NOT set when this log opened — times are relative")
    if s.get("relay") is not None:
        r = s["relay"]
        print("\n relay uplink")
        line("connected", r.get("connected"))
        line("sent / dropped", f"{r.get('sent')} / {r.get('dropped')}")
    print()


def main() -> int:
    parser = argparse.ArgumentParser(prog="gs", description="Commandant ground-station daemon")
    parser.add_argument("--version", action="version", version=f"gs {__version__}")
    parser.add_argument("--vehicle", default=os.environ.get("GS_VEHICLE", ""),
                        help="REQUIRED (or $GS_VEHICLE), no default: what the vehicle is. "
                             "`mavlink`: an autopilot on --mavlink owns flight state and "
                             "the battery. `feed`: there is no autopilot; the simulator's "
                             "JSON feed owns them and no MAVLink link is opened")
    parser.add_argument("--mppts", default=os.environ.get("GS_MPPTS", ""), metavar="NODE[,NODE...]",
                        help="the DroneCAN node id of the solar MPPT in each slot, in slot "
                             "order, e.g. 124,125 ($GS_MPPTS). An MPPT not listed is not "
                             "shown, and gs says so once")
    parser.add_argument("--packs", default=os.environ.get("GS_PACKS", ""), metavar="NODE[,NODE...]",
                        help="the CAN node ids of the packs this aircraft flies on, e.g. 40,41 ($GS_PACKS). "
                             "Preflight requires each one on, reporting, fault-free and within 0.3 V of the "
                             "others; undeclared, its Packs line says so")
    parser.add_argument("--aircraftsim-dir", default=os.environ.get("AIRCRAFTSIM_DIR", ""), metavar="DIR",
                        help="the AircraftSim checkout, absolute ($AIRCRAFTSIM_DIR): with --aircraft, gs asks it "
                             "(`python -m aircraftsim board params --json`) what `board upload` sends, and "
                             "Preflight and the Setup page compare the board with that")
    parser.add_argument("--aircraft", default=os.environ.get("AIRCRAFTSIM_AIRCRAFT", ""), metavar="NAME",
                        help="the aircraft folder in --aircraftsim-dir ($AIRCRAFTSIM_AIRCRAFT)")
    parser.add_argument("--firmware-dir", default=os.environ.get("GS_FIRMWARE_DIR", ""), metavar="DIR",
                        help="the folder of .px4 images the Setup page may flash ($GS_FIRMWARE_DIR); with "
                             "--flash-script. Unset, flashing from the page is off and says so")
    parser.add_argument("--flash-script", default=os.environ.get("GS_FLASH_SCRIPT", ""), metavar="FILE",
                        help="the script that flashes an image: Commandant's router/flash.sh ($GS_FLASH_SCRIPT)")
    parser.add_argument("--wait-for-port", action="store_true",
                        default=os.environ.get("GS_WAIT_FOR_PORT", "") not in ("", "0"),
                        help="when the serial port is held by another process at start, "
                             "wait for it and tell the consoles why, instead of exiting "
                             "($GS_WAIT_FOR_PORT=1). For a service manager, where an exit "
                             "is only a silent restart loop")
    parser.add_argument("--mavlink", default=os.environ.get("GS_MAVLINK", ""),
                        help="REQUIRED with --vehicle mavlink (or $GS_MAVLINK): the one MAVLink endpoint the "
                             "vehicle is on -- udpin/udpout/tcp:host:port, "
                             "serial:<device>[:baud], or a bare /dev/… device. gs "
                             "does not search for it: with none, or `auto`, it "
                             "lists what this machine can see and exits")
    parser.add_argument("--baud", type=int, default=57600,
                        help="serial baud when --mavlink is a serial device")
    parser.add_argument("--link-budget", type=float, default=None, metavar="BYTES_PER_SEC",
                        help="pin the MAVLink link's usable goodput instead of inferring "
                             "it from the endpoint. Needed when a proxy (mavlink-router) "
                             "makes a telemetry radio look like a UDP socket: gs would "
                             "otherwise ask a 57600 link for fat-pipe stream rates and a "
                             "PARAM_REQUEST_LIST flood. A 57600 SiK link is about 3456.")
    parser.add_argument("--json-port", type=int, default=14555,
                        help="UDP port for the sim's flightlink JSON telemetry")
    parser.add_argument("--json-host", default="0.0.0.0",
                        help="JSON telemetry bind host. This feed takes no "
                             "token, so on a shared flight-line WiFi "
                             "127.0.0.1 is the safer choice when the sim "
                             "runs on the hub itself")
    parser.add_argument("--ws-host", default="127.0.0.1",
                        help="WebSocket bind host (default 127.0.0.1: this machine only). Any other "
                             "address needs a command token: gs refuses to start without one")
    parser.add_argument("--console-origin", action="append", default=None, metavar="ORIGIN",
                        help="a page origin the console is served from, e.g. http://commandant.local "
                             "(repeatable; env GS_CONSOLE_ORIGINS, comma-separated). A browser socket from "
                             "any other page is refused. Default: the dev console on this machine, "
                             + ", ".join(P.DEFAULT_CONSOLE_ORIGINS))
    parser.add_argument("--ws-port", type=int, default=P.WS_PORT,
                        help="WebSocket port for the console UI")
    parser.add_argument("--relay", default=os.environ.get("COMMANDANT_RELAY", ""),
                        help="publish telemetry outbound to a relay, e.g. "
                             "wss://commandant.guppi.com/publish (env COMMANDANT_RELAY). "
                             "Outbound only: the relay can never command this hub.")
    parser.add_argument("--relay-token", default=os.environ.get("COMMANDANT_RELAY_TOKEN", ""),
                        help="bearer token for --relay (env COMMANDANT_RELAY_TOKEN)")
    parser.add_argument("--relay-hz", type=float, default=5.0,
                        help="telemetry rate republished to the relay (default 5)")
    parser.add_argument("--status", action="store_true",
                        help="ask a RUNNING daemon what it decided and exit. The "
                             "same snapshot the console can request, over the same "
                             "socket -- a field hub has ssh, not a browser.")
    parser.add_argument("--json", action="store_true",
                        help="with --status: print the raw snapshot as one JSON "
                             "line, for scripts (commandant update reads it)")
    parser.add_argument("--replay", metavar="FILE.tlog",
                        help="serve a recorded flight instead of a live link. "
                             "The console connects as usual and every frame is "
                             "marked as a replay. The .jsonl sidecar beside the "
                             "file is interleaved automatically.")
    parser.add_argument("--replay-owner", choices=VEHICLE_SOURCES, default=None,
                        help="with --replay, for a recording that does not say what its "
                             "vehicle was (no session line beside it): who owned flight "
                             "state and the battery")
    parser.add_argument("--replay-speed", type=float, default=1.0,
                        metavar="X", help="replay faster or slower (default 1x)")
    parser.add_argument("--replay-loop", action="store_true",
                        help="start again at the end")
    parser.add_argument("--events-meta", default=None, metavar="all_events.json",
                        help="PX4 event metadata for the FLASHED firmware "
                             "(build/<target>/events/all_events.json[.xz]). Without "
                             "it, the reason PX4 refused a mission or a mode never "
                             "reaches the console. Default: $GS_EVENTS_META, else "
                             "autodetected under $PX4_DIR or a mojave-px4 sibling.")
    parser.add_argument("--keep-all-streams", action="store_true",
                        help="do not ask the vehicle to stop sending messages "
                             "gs never reads. Keeps them in the flight log, at "
                             "about 12 kB/s and half the hub's decode CPU on a "
                             "USB or HITL link.")
    parser.add_argument("--command-token",
                        default=os.environ.get("GS_COMMAND_TOKEN", ""),
                        help="secret a console must present to take command "
                             "authority; telemetry stays open to everyone. "
                             "Empty means anyone who can reach the port can fly "
                             "the aircraft (and gs says so at startup).")
    parser.add_argument("--log-dir", default=os.environ.get("GS_LOG_DIR", "logs"),
                        metavar="DIR",
                        help="where to write replayable .tlog flight logs "
                             "(default: ./logs, or $GS_LOG_DIR)")
    parser.add_argument("--no-log", action="store_true",
                        help="do not record a flight log")
    parser.add_argument("--log-max-mb", type=float,
                        default=float(os.environ.get("GS_LOG_MAX_MB") or 0) or None,
                        metavar="MB",
                        help="fixed cap on all flight logs together, oldest pruned "
                             "first ($GS_LOG_MAX_MB). Default: up to half the disk, "
                             "always leaving 1 GiB free -- days of HITL on an SD card")
    parser.add_argument("--log-full-rate", action="store_true",
                        default=os.environ.get("GS_LOG_FULL_RATE", "") not in ("", "0"),
                        help="log every HIL_ACTUATOR_CONTROLS (190 Hz in HITL, over "
                             "half the log) instead of 10 Hz ($GS_LOG_FULL_RATE=1)")
    parser.add_argument("--practice", action="store_true",
                        help="allow a practice session to inject the ops plan's faults "
                             "(gusts, sensor and link loss). ONLY against a simulated "
                             "vehicle: gs cannot tell a simulator from an airframe")
    parser.add_argument("--sim-api", default="http://127.0.0.1:8765", metavar="URL",
                        help="AircraftSim's API, where --practice sends disturbances")
    parser.add_argument("--scripts", default=None, metavar="DIR",
                        help="the folder of .cmd scripts the /console page lists, runs and saves")
    parser.add_argument("--raw-allow", default=None, metavar="FILE.toml",
                        help="the MAV_CMD numbers the console's raw `cmd` may send, each with its "
                             "reason ([[allow]] command/name/reason); without it raw commands are off")
    parser.add_argument("--flight-id", default="",
                        help="label for this flight on the relay (default: a UTC timestamp)")
    args = parser.parse_args()

    if args.status:
        return print_status(args.ws_host, args.ws_port, as_json=args.json)
    try:
        mppts = parse_mppts(args.mppts)
        packs = parse_packs(args.packs)
        # A replay talks to no vehicle; who owned its keys is the recording's to say.
        owner = (_replay_owner(args.replay, args.replay_owner, VEHICLE_SOURCES)
                 if args.replay else None)
        if args.replay and not mppts:
            # ...and so are its MPPT slots.
            mppts = parse_mppts(",".join(map(str, recorded_session(args.replay).get("mppts") or ())))
        # The console's declared files, read now so a bad one stops gs before it opens a link.
        if args.scripts:
            _console.Scripts(args.scripts)
        if args.raw_allow:
            _console.load_raw_allow(args.raw_allow)
    except ValueError as exc:
        print(f"[gs] {exc}", file=sys.stderr)
        return 2
    if args.replay:
        pass
    elif args.vehicle not in VEHICLE_SOURCES:
        print("[gs] " + (f"--vehicle {args.vehicle!r} is not one gs knows."
                         if args.vehicle else "gs needs to be told what the vehicle is, "
                                              "and --vehicle was not given.")
              + "\n  --vehicle mavlink   an autopilot (PX4) on --mavlink: it owns flight state "
                "and the battery\n  --vehicle feed      no autopilot: the simulator's JSON feed "
                "owns them, and no MAVLink link is opened\n(or GS_VEHICLE=mavlink|feed). "
                "There is no default.", file=sys.stderr)
        return 2
    elif args.vehicle == "feed":
        if args.mavlink:
            print(f"[gs] --vehicle feed opens no MAVLink link, and --mavlink {args.mavlink} "
                  "(or GS_MAVLINK) was given too. Remove one: gs will not pick.", file=sys.stderr)
            return 2
    elif not args.mavlink or args.mavlink == _endpoint.AUTO:
        print(_endpoint.usage(args.mavlink or None), file=sys.stderr)
        return 2
    # Before anything is bound or opened: a serial port someone else holds.
    # Started by hand that is an exit with the reason. Under a service manager
    # (--wait-for-port) an exit is a restart two seconds later, for ever, with
    # the reason only in the journal: so gs starts, and the open waits on the
    # port and tells every console why, exactly as a reopen does.
    elif (why := _endpoint.refusal(args.mavlink)) is not None:
        print(f"[gs] {why}", file=sys.stderr)
        if not args.wait_for_port:
            return 2
        print("[gs] --wait-for-port: starting anyway and waiting for the port to be free",
              file=sys.stderr)
    if not os.environ.get("JOURNAL_STREAM"):
        sys.stdout = _StampedLines(sys.stdout)
        sys.stderr = _StampedLines(sys.stderr)

    origins = tuple(args.console_origin or [o.strip() for o in os.environ.get("GS_CONSOLE_ORIGINS", "").split(",")
                                            if o.strip()] or P.DEFAULT_CONSOLE_ORIGINS)
    why = exposure_refusal(args.ws_host, args.command_token)
    if why:
        parser.error(why)

    relay = None
    if args.relay:
        if not args.relay_token:
            parser.error("--relay needs --relay-token (or COMMANDANT_RELAY_TOKEN)")
        from .relay import RelayPublisher
        flight_id = args.flight_id or time.strftime("flight-%Y%m%d-%H%M%S", time.gmtime())
        relay = RelayPublisher(url=args.relay, token=args.relay_token,
                               hz=args.relay_hz, flight_id=flight_id)
        print(f"[gs] relay uplink: {args.relay} as {flight_id} "
              f"({args.relay_hz:g} Hz, outbound only)")

    print(f"gs {__version__} — telemetry bridge")
    if args.practice:
        # Said at every start, like the missing command token: this flag is the
        # only thing standing between a drill and a real aircraft.
        print("[gs] PRACTICE MODE — consoles may inject faults into this vehicle. "
              f"Sim disturbances go to {args.sim_api}. Never run this against an airframe.")
        if (args.mavlink or "").startswith("serial:") or args.mavlink.startswith("/dev/"):
            print("[gs] practice mode on a SERIAL link: that is a HITL board or an aircraft. "
                  "Be sure it is the former.")
    if args.replay:
        # No live link: a replay serves the console and talks to no vehicle.
        print(f"[gs] replay: flight state and battery are read from "
              f"{'the simulator feed' if owner == 'feed' else 'MAVLink'} (vehicle {owner})")
        Bridge(
            ws_host=args.ws_host, ws_port=args.ws_port, json_port=args.json_port,
            json_host=args.json_host, vehicle=owner, mppts=mppts, console_origins=origins,
            command_token=args.command_token,
        ).run_replay(args.replay, args.replay_speed, args.replay_loop)
        return 0
    Bridge(
        vehicle=args.vehicle,
        mppts=mppts,
        packs=packs,
        aircraftsim_dir=args.aircraftsim_dir or None,
        aircraft=args.aircraft or None,
        firmware_dir=args.firmware_dir or None,
        flash_script=args.flash_script or None,
        mavlink_endpoint=args.mavlink or None,
        json_port=args.json_port,
        json_host=args.json_host,
        ws_host=args.ws_host,
        ws_port=args.ws_port,
        baud=args.baud,
        relay=relay,
        budget_bps=args.link_budget,
        log_dir=None if args.no_log else args.log_dir,
        command_token=args.command_token,
        trim_streams=not args.keep_all_streams,
        events_meta=args.events_meta,
        log_max_bytes=int(args.log_max_mb * 1e6) if args.log_max_mb else None,
        log_full_rate=args.log_full_rate,
        practice=args.practice,
        sim_api=args.sim_api,
        scripts_dir=args.scripts,
        raw_allow=args.raw_allow,
        console_origins=origins,
    ).run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
