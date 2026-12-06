# gs — Commandant ground-station daemon

Standalone Python daemon (pymavlink, **no MAVSDK**) that owns the MAVLink link to
the vehicle and exposes a thin WebSocket contract to the `console` UI. It holds
command authority and the protocol state machines: arm/mode/nav verbs, parameter
sync, and the mission / geofence / rally handshakes.

Why a separate process (not inside Next): a hot-reloading web framework must
never own arm/disarm or a mission upload.

Wire contract: [`../../docs/ws-contract.md`](../../docs/ws-contract.md).
Roadmap: [`../../docs/roadmap.md`](../../docs/roadmap.md).
Why each constant and rule is what it is: the comment above it in the source.

## Run

```bash
cd packages/gs
uv venv && uv pip install -e ".[dev]"   # first time
uv run python -m gs --vehicle mavlink --mavlink udpin:0.0.0.0:14550   # PX4 SITL in, ws://0.0.0.0:8790 out
uv run python -m gs --vehicle mavlink   # no link declared: lists what it sees, exits 2
uv run python -m gs --vehicle feed      # no autopilot: the simulator's JSON feed is the vehicle
uv run python -m gs --help
```

| Flag | Default | Notes |
|---|---|---|
| `--vehicle` | none: **required** (`$GS_VEHICLE`) | `mavlink`: an autopilot on `--mavlink` owns flight state and the battery. `feed`: no autopilot; the JSON feed owns them, no MAVLink link is opened, `--mavlink` is refused and nothing can be commanded. In the frame as `vehicleSource` and in the event log's session line |
| `--mppts` | none (`$GS_MPPTS`) | The solar MPPT in each slot, by DroneCAN node id, in slot order (`124,125`). One not listed is not shown, and gs says so once |
| `--wait-for-port` | off (`$GS_WAIT_FOR_PORT=1`) | At start, wait for a held serial port and tell the consoles why, instead of exiting. Set in the hub's `gs.env`: under systemd an exit is a silent restart loop |
| `--replay-owner` | none | With `--replay`, for a recording whose event log has no session line: `mavlink` or `feed`. Refused when it contradicts the recording |
| `--mavlink` | none: **required** with `--vehicle mavlink` (`$GS_MAVLINK`) | `udpin`/`udpout`/`tcp:host:port`, `serial:<dev>[:baud]`, or a bare `/dev/…`. Declared, never searched for: see below |
| `--baud` | 57600 | Serial only |
| `--json-port` | 14555 | The sim's flightlink JSON feed. Optional: a port clash disables it rather than killing the daemon |
| `--ws-host` / `--ws-port` | `127.0.0.1` / 8790 | The console endpoint. Any address beyond this machine needs `--command-token`: gs refuses to start without one |
| `--console-origin` | the dev console, `http://localhost:4300`, `http://127.0.0.1:4300` (`$GS_CONSOLE_ORIGINS`, comma-separated) | The page origins a browser may open the socket from; any other page is refused (403), so a web page in the operator's browser cannot claim command. A client that is not a browser sends no Origin and is let in |
| `--relay` / `--relay-token` | off | Outbound-only publish to the public relay (`COMMANDANT_RELAY`, `COMMANDANT_RELAY_TOKEN`) |
| `--relay-hz` | 5 | Telemetry rate republished to the relay |
| `--flight-id` | UTC timestamp | Label for this flight on the relay |
| `--log-dir` / `--no-log` | `./logs` (`$GS_LOG_DIR`) | The `.tlog`, its `.jsonl` feed sidecar and the session's event log |

## The vehicle link is declared

gs opens the endpoint it is told and no other (`endpoint.py`):

- **None given, or `auto`:** it prints the serial devices this machine can see
  (USB name, and who holds each), the conventional `udpin:0.0.0.0:14550`, and
  the exact `--mavlink` for each, then exits 2. Nothing is opened to make the
  list.
- **A serial port another process holds** is refused by that process's name and
  pid, at start (exit 2, or with `--wait-for-port` the same wait as a reopen)
  and before every reopen (gs waits, tells consoles why, and opens only when
  the holder lets go). Linux reads `/proc`, macOS asks `lsof`, and both nodes
  of a macOS port (`tty.X`, `cu.X`) count as one. If neither check can run, the
  port is refused: unknown is not free. On Linux a process owned by another
  user has an fd table gs cannot read unless it is root: the port is opened,
  and gs says which pids it could not check (a `statustext`, and
  `holderCheck: "partial"` with `uncheckedPids` on the `link` line). A serial
  port is opened with an exclusive lock.
- **A reopen** after a drop opens the same endpoint again.
- The endpoint and the vehicle's sysid/compid are in `gs --status` and in the
  event log (`session` and `link` lines).

## The event log: what went wrong, saved

Beside each session's first `.tlog`, `<same name>.events.jsonl`: one JSON object
per line. Each is queued by whoever says it (never blocking the MAVLink thread)
and written and fsynced by its own thread milliseconds later, so it survives gs
being killed or the hub losing power. The queue is bounded: if the disk stalls,
routine lines are shed first, and a line that matters is lost only when nothing
else is queued; then every console is told and the log carries a `dropped` line. If it can no longer be written, every console is told
once (`gs: the event log can no longer be written …`) and `--status` shows it.

```json
{"t":1796356496789,"time":"2026-12-04T12:34:56.789Z","tUs":1796356496789012,"kind":"pack","severity":2,"text":"Pack 2 raised SC: ... Now: Locked out: both switches open. Do: Wait out the lockout ...","source":"pack","event":"fault_raised","pack":2,"node":41,"what":"...","now":"...","do":"...","codes":{"state":2,"flags":0,"faults":64,"uptimeS":601,"chipResets":0,"fault":"SC","bit":6}}
```

`t` is wall-clock ms and `time` the same in ISO UTC; `tUs` is the `.tlog`'s own
clock (anchored at start, immune to a clock step), to line an event up against
the frames. `kind` is one of:

| kind | what | fields |
|---|---|---|
| `session` | gs started | `vehicle` (`mavlink` or `feed`), `endpoint`, `mppts`, `version`, `practice` |
| `link` | the endpoint was opened or reopened; a vehicle was locked | `endpoint`, `reopens`, `holderCheck`, `uncheckedPids`, or `sysid`, `compid` |
| `console` | a console connected or disconnected | `peer`, `clients` |
| `commander` | command authority was taken, taken over or released | `peer` |
| `source` | the battery shown changed source | `text` (`batterySource px4_instance0 -> packs`) |
| `statustext` | every status text sent to consoles: PX4's STATUSTEXT and decoded events, and gs's own (`gs: ...`) | `severity`, `text` |
| `pack` | a battery pack changed (see ws-contract, "Battery packs") | the whole event: `severity`, `text`, `event`, `pack`, `node`, `what`, `now`, `do`, `codes` |
| `refusal` | a request gs or the vehicle turned down (`ok: false`) | `reply` (the ack's type), `asked` (e.g. `command arm`), `text`, `result`, `id` |
| `calibration` | gs kept a copy of the board's calibration (`calstore.py`, `<log dir>/calibration/<uid>.json`) | `uid`, `how` (`calibrated`, `adopted`, `kept`), `count` |

One file per session; it does not rotate with the tlog, and old ones are pruned
with the logs they sit beside. `--no-log` turns it off with the tlog.

## Properties worth knowing

These are load-bearing, each learned from a live failure, and each has a test.

- **A handler exception never kills the link.** Every mav-thread iteration is
  isolated and logged; a dead mav thread is indistinguishable from a dead radio
  at the console, which is the worst failure to debug.
- **Only MAVLink speaks for the vehicle.** Link health is tracked per source, so
  a live flightlink JSON feed cannot report `alive` for a dead autopilot. Frames
  carry `dataAgeMs`; see the contract.
- **One owner per value.** Every frame key comes from one declared source: the
  simulator's feed owns what MAVLink has no carrier for (`FEED_KEYS`), and the
  vehicle owns the rest, the battery included. The vehicle is MAVLink with
  `--vehicle mavlink` and the feed with `--vehicle feed` (`FEED_VEHICLE_KEYS`).
  Nothing changes source on a timer, between the feeds or between two MAVLink
  messages (`MAVLINK_OWNER`); a feed that sends a key it does not own is
  ignored for it and told so once. The frame's `batterySource` says which
  battery is shown.
- **Nothing unreadable is dropped quietly.** A pack or MPPT array with a layout
  below version 1, a non-finite or short array, a BMS array from a node that is
  no pack's, an undeclared MPPT and a second autopilot's heartbeat are each
  told to the consoles once per session and saved in the event log.
- **Integer parameters use PX4's byte-wise encoding.** PX4 memcpy's an int32 into
  the float field, so a naive read shows `1` as `1.4e-45` and a naive write of
  `1` stores `1065353216` — which PX4 then echoes back as success.
- **One vehicle, locked on.** The first autopilot heartbeat fixes sysid/compid.
  Other sources (a second GCS, a companion) can never overwrite mode or armed
  state, and TX targets the learned ids rather than a hard-coded 1. A reopen
  releases the lock but keeps the packs' state; they are forgotten only when a
  different sysid locks.
- **No `NaN`/`Infinity` on the wire.** `json.dumps` emits them happily and the
  browser's `JSON.parse` rejects them, so one NaN would poison every frame.
  Non-finite floats are sent as `null`.
- **The transport reopens.** A serial device that is not plugged in yet, or a
  dead TCP peer, is retried with backoff instead of killing the daemon.
- **A malformed WS message is acked, not fatal.** It used to close the socket and
  silently drop that client's command authority.
- **`PARAM_VALUE`s are coalesced** into `params` batches, so a ~1000-parameter
  refresh is a few dozen WS messages rather than a thousand.

## Tests

```bash
uv run pytest -q      # fake-PX4 integration + mav-thread unit tests
```

Ports come from a fixture that allocates free ones, so suites never collide.
