# Commandant WS contract (console ↔ gs)

Status: **draft** · The single interface between the `console` UI and the `gs`
daemon over `ws://localhost:8790`. Both sides build against this. All messages are
JSON. Messages are discriminated by a `type` field.

**Who may connect.** gs binds 127.0.0.1 unless told otherwise, and refuses to
start on any other address without a command token. A browser socket is refused
(HTTP 403, before the upgrade) unless its `Origin` is a declared console origin
(`--console-origin`, `GS_CONSOLE_ORIGINS`; default the dev console on this
machine): a web page in the operator's browser cannot claim command. A client
that is not a browser sends no `Origin` and is let in.

## gs → console

### `telemetry` (every ~40 ms, 25 Hz)
The existing telemetry frame, now tagged and link-annotated. All telemetry fields
from the Phase 0 frame remain unchanged (`lat`, `lon`, `alt`, `roll`, `pitch`,
`yaw`, `airspeed`, `throttle`, `aileron`, `elevator`, `voltage`, `current`,
`mode`, `armed`, `targetLat`, …, `genW`, `loadW`, `sunEpochMs`, `connected`, `t`).

```json
{ "type": "telemetry", "t": 1730000000000, "connected": true,
  "linkState": "alive", "lat": 37.4, "mode": "AUTO.LOITER", "...": "..." }
```

- `linkState`: `"connecting" | "alive" | "stale" | "lost"`.
- `connected` (bool) is kept for back-compat; `connected == (linkState === "alive")`.
- `dataAgeMs` (int | null): age of the newest **vehicle** data. `null` before any
  arrives.
- `t` (int): wall-clock ms since the epoch — a timestamp to **display or log**.
- `upMs` (int): monotonic ms since the gs daemon started.
- `ages` (object, optional): age in ms of each **message group** behind this
  frame — `position`, `attitude`, `airdata`, `wind`, `gps`, `battery`,
  `actuators`, `health`, `ekf`.

**`dataAgeMs` and `ages` answer different questions.** `dataAgeMs` is "is the
aircraft still talking". `ages` is "is this particular number still true", and
it is not the same question: a frame's fields arrive on different messages at
different rates, and three of them (`ACTUATOR_OUTPUT_STATUS`, `WIND_COV`,
`POSITION_TARGET_GLOBAL_INT`) are messages gs had to *ask* for, which a rebooted
or reconfigured autopilot simply stops sending. When a stream stops, its last
value stays in the frame and is re-broadcast indefinitely, indistinguishable
from a live reading — so losing the airspeed sensor takes EKF2's wind estimate
with it and the operator goes on being shown the last wind the aircraft ever saw
as the current wind. A group that has **never** been seen is absent from `ages`
rather than reported as 0: "no estimate yet" and "an estimate from four minutes
ago" are different things and a client should be able to say which it has. Ages
reset when the link is reopened, since that may be a different aircraft.

**Two clocks, and clients must difference the right one.** `t` is the wall
clock. The field hub is a Raspberry Pi with no RTC: it boots with a stale or
zero clock and steps — by an hour, or by decades — the moment it gets NTP, a GPS
fix, or the operator sets the date. Anything a client derives by subtracting two
`t` values therefore goes negative and *stays* negative for the length of the
step. The console's HUD throttle did exactly that and stopped updating for the
duration. So:

- **display or log a time** → `t`;
- **difference two frames, or decide a rate** → `upMs`, which cannot step or go
  backward. It doubles as a daemon-uptime readout.

Older daemons send no `upMs`; a client that needs to interoperate should fall
back to `t` and treat a backward move as "act now" rather than waiting it out.
gs's own durations (link health, retries, timeouts, TTLs) are all on the
monotonic clock for the same reason — a backward step used to make a dead link
report `alive` with a negative `dataAgeMs` for as long as the step lasted.

**One owner per key.** Every key in the frame comes from ONE declared source,
always. gs takes two feeds, MAVLink from the autopilot and the simulator's
flightlink JSON, and what the vehicle is, is declared at start with no default:
`--vehicle mavlink` or `--vehicle feed`. Every frame says which in
**`vehicleSource`** (`"mavlink"` | `"feed"`). These tables (gs `bridge.py`,
`FEED_KEYS`, `FEED_VEHICLE_KEYS`, `MAVLINK_OWNER`) are the whole rule. With
`vehicleSource: "mavlink"`:

| owner | keys |
|---|---|
| **the simulator's JSON feed** (what MAVLink has no carrier for) | `genW`, `loadW`, `propW`, `motorCurrent`, `motorRpm`, `irradiance`, `sunEpochMs` (the solar and power model); `trackDeg`; `windN`, `windE`, `windD` (the sim's MODELLED wind, never the wind shown); `truthLat`, `truthLon`, `truthAlt`, `daylight`, `cloudCover` (the scene) |
| **the vehicle's MAVLink** | every other key: position, attitude, air data, mode, armed, health, wind (`WIND_COV`), the **battery** (`voltage`, `current`, `batteryRemaining`, `batterySource`, `pack<unit>…`: `BATTERY_STATUS` and the packs' `BMS` arrays), the **target** (`targetLat`, `targetLon`, `targetAlt`, `targetAltFrame`: `POSITION_TARGET_GLOBAL_INT`), the MPPTs |

With `vehicleSource: "feed"` there is no autopilot (a flight-dynamics-only rig)
and no MAVLink link is opened. The feed then also owns flight state and the
battery: `lat`, `lon`, `alt`, `roll`, `pitch`, `yaw`, `airspeed`,
`groundspeed`, `heading`, `throttle`, `elevator`, `aileron`, `rudder`, `armed`
(bool), `mode` (string), `voltage`, `current`, `batteryRemaining`
(`batterySource` is then `"feed"`). The target is still not the feed's (only an
autopilot tracks one), and a `claim` is refused: there is nothing to command.

Where two MAVLink messages carry the same value, one owns it (`MAVLINK_OWNER`):

| key | owner | why |
|---|---|---|
| `heading`, `climb` | `VFR_HUD` | PX4 fills them from attitude and local vertical velocity, so they keep arriving with no global position (a bench, a GPS loss). Whole degrees. Age group `airdata` |
| `groundspeed` | `GLOBAL_POSITION_INT` | with the velocity it is made from (`vn`, `ve`, `trackDeg`). Goes stale with age group `position` |
| `aileron`, `elevator`, `rudder` | by the vehicle's `SYS_HITL` param: set, `HIL_ACTUATOR_CONTROLS`; clear, `ACTUATOR_OUTPUT_STATUS` | on a HITL board the PWM report is its real, idle outputs. Absent until the param is read |

Nothing is arbitrated at run time and nothing changes source on a timer. gs
used to hand the battery to the feed while the feed's last packet was under 3 s
old, the target to the feed whenever PX4's setpoint was 2 s quiet, and all of
flight state to the feed until a vehicle was seen, so a number on screen
changed source with nothing saying so (the target that way sat a constant
2310 m from the aircraft: the feed projects it about its own home). It also
switched `groundspeed`, `climb` and `heading` between two MAVLink messages on a
5 s timer, and the surfaces between two on a 1 s timer.

A feed that sends a key MAVLink owns (`voltage`, `current`, `batteryRemaining`,
`targetLat`, `targetLon`, `targetAlt`, or any flight-state key) is **ignored for
that key**, and gs says so once per key per session: a `statustext` beginning
`gs: the simulator's JSON feed sent …`, also in the event log, and listed in
`status.feedRefusedKeys`. The consequence to know: with `--vehicle mavlink` and
no autopilot on the link (a power-only bench rig) the frame has the feed's
power model and scene, and no position, mode or battery. A rig whose feed IS
the vehicle is started with `--vehicle feed`.

**The feed says what its run produces (`feed`).** The simulator sends a
field only when a part of its run produces it, never a default for a part the
run does not have (a rig with no solar model sends no `genW`), and never a
value PX4 reports in a flight (the battery: in SITL the sim's pack reaches PX4
and comes back as `BATTERY_STATUS`; in HITL it is the board's real packs).
Beside its frames it sends a manifest datagram, at the start and every second:

```json
{"type": "manifest", "run": "20261206T…_rev7_…", "rig": "hitl_5x_motor", "aircraft": "rev7",
 "fields": {"loadW": {"slot": "power", "variant": "sim"},
            "propW": {"slot": "motor", "variant": "hw"}}}
```

`variant` is `"sim"` (a model made it) or `"hw"` (read off real hardware).
gs believes a feed value only while the manifest it holds names its key; a
new manifest drops the keys it no longer names; and when the feed is silent
`FEED_QUIET_MS` (3 s, protocol.py) gs forgets the manifest and every value it
named. While gs holds one, every frame carries it as **`feed`**
(`{run, rig, aircraft, fields}`; absent: no simulator feed), and `status.feed`
holds it too. A crew console in a drill gets `feed.fields` without the
`SIM_TRUTH_KEYS`. The console shows a feed item only when `feed.fields` names
every key it needs (its one table, `console/src/shell/sources.ts`), and marks
the `sim` ones SIM. The key sets and constants are protocol.py's, written to
`protocol.gen.ts`.

A manifest may also carry **`px4Battery`** (`{slot, variant}`,
`FEED_PX4_BATTERY_KEY`): the run gives PX4 its battery (AircraftSim
`flightlink.px4_battery`: a flight on no real packs, i.e. SITL), and this is the
model that makes it. The console marks PX4's battery (`voltage`, `current`,
`batteryRemaining`) SIM from that word alone, and only while `batterySource` is
`"px4_instance0"` (never the real packs). The scene's sun time and daylight
follow the feed only while `feed.fields` names them: when the run ends the 3D
view returns to the real time and full day. Every frame carries
**`mpptNodes`** (`MPPT_NODES_FRAME_KEY`), the MPPT node in each slot gs was told
about (`--mppts`); a slot not listed shows nothing. Every frame also carries **`packNodes`**
(`PACK_NODES_FRAME_KEY`), the pack CAN node ids gs was told the aircraft flies on
(`--packs`), or `null` when none were: the console's `packs` means these, and
`mppt a` is the first entry of `mpptNodes`.

**Link health is attributed per source.** Only MAVLink speaks for the vehicle:
once any MAVLink vehicle has been seen, only MAVLink freshness sets
`linkState` and `dataAgeMs`. (A single shared "last message" timestamp once
let a live JSON power feed report `linkState:"alive"` for an hour while PX4's
MAVLink was dead.) With no vehicle ever seen, the feed's packets are the only
traffic there is and set `linkState` on their own.

**Solar MPPTs.** PX4 reads each Packet Digital MPPT off DroneCAN and sends it as
`DEBUG_FLOAT_ARRAY` named `MPPT` (`array_id` = the MPPT's node id, 1 Hz). gs puts
up to four in the frame as `mppt<slot>Node`, `…Faults` (bitmask: 1 over-voltage,
2 under-voltage, 4 over-current, 8 over-temperature), `…TempC`, `…InV`, `…InA`,
`…InW` (array side) and `…OutV`, `…OutA`, `…OutW` (bus side). A slot is the
MPPT's position in the **declared** list (`--mppts 124,125`: slot 1 is node
124), so an MPPT is the same slot on every run, whichever speaks first or is
missing; slots used to be positions among the nodes heard so far and moved when
a lower id spoke late. An MPPT that is not declared is not shown, and gs says
so once (`gs: MPPT node 41 is reporting but is not declared …`). Each slot has
its own entry in `ages` (`mppt1`, `mppt2`, …), so one MPPT going quiet shows as
that slot's age growing. These are the real converters; `genW` is still the
sim's modelled array.

**Battery: one source, and the frame says which.** `voltage` (V), `current`
(A) and `batteryRemaining` (%) come from PX4's `BATTERY_STATUS` and nowhere
else: it is what the vehicle itself believes and what flight uses. Real packs
(`BATTERY_STATUS.id` = CAN node id - 1) are read as one bus: mean voltage,
summed current, mean remaining; a pack PX4 reports with nothing measured leaves
the numbers. `BATTERY_STATUS` id 255 is PX4's battery instance 0: a simulator's
modelled pack in simulation, a power module on an airframe. gs cannot tell
which, so it is named for what it is, and is shown only on a vehicle that has
never reported a real pack. `batterySource` says which is on screen: `"packs"`,
`"px4_instance0"` (the console labels it "Battery (not a pack)"), or `"feed"`
with `--vehicle feed`; absent until a battery is heard. The change from
instance 0 to the packs is said once (`gs: the battery shown is now the real
packs …`) and recorded. Once a real pack is known the source does not go back,
whatever goes quiet:

- A battery id PX4 has not reported for 5 s, with the link up, is dropped from
  the three numbers and gs says so (`gs: PX4 has sent no battery report for
  pack 2 (battery id 40) for 5 s …`, severity 3).
- With no real pack measuring, `voltage`, `current` and `batteryRemaining` are
  **`null`**, and gs says so once (`gs: no real pack is reporting a measurement
  …`, severity 2). They never show the last value or another battery.

**Battery: `current` is charge-positive.** `current` is the pack's NET current
after solar: **positive while the pack is charging, negative while it is
discharging**, the BMS's convention. MAVLink's
`BATTERY_STATUS.current_battery` is the other way round (positive =
discharging), so gs negates it; a client never sees MAVLink's sign. No frame
field carries battery power or time remaining; a client that derives power as
`voltage * current` gets the same convention (positive = into the pack).
`motorCurrent` is the gross propulsion draw, a magnitude, and `mppt<slot>InA` /
`OutA` are the converters' own positive-forward currents.

**Battery packs.** PX4 hears each pack's BMS on DroneCAN and sends its status
as `DEBUG_FLOAT_ARRAY` named `BMS` (`array_id` = the pack's node id, 40..51;
layout version 1 or later). gs puts each pack in the frame under its **unit
number** (node id - 39), so a pack is the same key on every run whichever
speaks first: `pack<unit>…`, with its own entry in `ages` (`pack2`, …).

| key | |
|---|---|
| `pack<u>Node` | CAN node id |
| `pack<u>State` | `"disabled"` (off), `"active"` (on), `"lockout"` (locked out; it never comes back by itself), or `null` for a code gs does not know |
| `pack<u>ChargeOn`, `pack<u>DischargeOn` | the two switches (bool) |
| `pack<u>Faults` | the active faults by name, e.g. `["OV", "IMBALANCE"]` (`BIT<n>` for one newer than gs); `pack<u>FaultBits` is the raw mask |
| `pack<u>CellMinV`, `…CellMaxV`, `…CellSpreadV` | V; `null` while any cell is unmeasured |
| `pack<u>TempsC`, `pack<u>DieTempC` | the four thermistors (`null` = not fitted) and the chip, °C |
| `pack<u>UptimeS`, `pack<u>ChipResets` | the BMS's uptime, and how often its chip lost its settings |

A pack that stops reporting keeps its last values and its `ages` entry grows.
The console draws one tile per pack from these keys (state, switches, faults),
red when it is locked out, off while armed, or 5 s silent. In the cockpit a
tile opens the pack's on / off / clear commands ("Battery pack commands"
below); the read-only view shows no control. A link reopen keeps
the packs; they are forgotten only when a different sysid locks.

**Every change to a pack is said**, as a `statustext` (below) so it lands in
the log feed and, at warning or worse, in the alerts, with no new UI concept:
a state change (on, off, locked out), each fault raised or cleared, a restart
(uptime going backwards), the measurement chip resetting (its reset count
going up: the `AFE_RESET` fault bit lasts one reading), the charge switch
opening on a charge-only fault, a pack silent for 5 s while the vehicle link
is up, and its return. A fault that changes 3 times in 60 s is said once as
`fault_flapping` and then not again until it has held one state for 60 s
(`fault_settled` says which); state changes are never held back. These carry
extra fields beside `severity`, `text` and `t`:

```json
{ "type": "statustext", "severity": 2, "t": 1730000000000, "source": "pack",
  "event": "fault_raised", "pack": 2, "node": 41,
  "what": "Pack 2 raised SC: short circuit on discharge (100 A). The firmware's response: locks out.",
  "now": "Locked out: both switches open.",
  "do": "This pack stays off. Land on the remaining packs. Do not re-enable it in flight.",
  "text": "<what> Now: <now> Do: <do>",
  "codes": { "state": 2, "flags": 0, "faults": 64, "uptimeS": 601, "chipResets": 0, "fault": "SC", "bit": 6 } }
```

`event`: `state` | `fault_raised` | `fault_cleared` | `fault_flapping` |
`fault_settled` | `restart` | `chip_reset` | `charge_open` | `silent` |
`returned`. `now` is what the pack itself just reported (its state
and switches), never an assumption from the fault; `codes` are the raw words
(`flags`: 1 charge switch, 2 discharge switch, 4 balancing, 8 cells stale,
16 switch opening unconfirmed). Severity: a lockout, a fault that locks out,
`MISMATCH`, or a pack off or silent while armed is 2; silence on the ground and
faults that block "on" are 3; warnings 4; charge-only faults 5; recoveries 6.
`do` follows the firmware (bms-fsw `protection.py`): after `SC`, `DRIVER`,
`VDD_UV`, `3V3_UV`, `OTP_CRC` or `AFE_CUT` it never says to send on, and keeps
saying so after the lockout has ended and the fault has cleared. Each is also appended to gs's event log
(`packages/gs/README.md`).

**Setpoint altitude: `targetAltFrame`.** `targetAlt` is passed through as PX4
sent it, and `targetAltFrame` says what it is measured from: `"amsl"`
(`MAV_FRAME_GLOBAL[_INT]`, what PX4 sends), `"home"` (`…_RELATIVE_ALT[_INT]`)
or `"terrain"` (`…_TERRAIN_ALT[_INT]`).

A client should treat a large `dataAgeMs` as "these numbers describe the past"
even while `linkState` is still `alive`; the console shows a red `stale Ns` badge
past 3 s.

### `link` (on state change; optional, telemetry also carries `linkState`)
```json
{ "type": "link", "state": "stale", "lastMsgMs": 1730000000000 }
```

### `vehicle_reboot` (on the autopilot restarting)
```json
{ "type": "vehicle_reboot", "bootMs": 120, "t": 1730000000000,
  "aborted": ["command", "param refresh", "mission upload"] }
```
The vehicle's own uptime clock jumped backward — it restarted. On a bench or in
HITL this happens constantly: every restart, every flash. It is **not** a lost
link (telemetry keeps flowing) and gs keeps tracking the vehicle.

gs abandons every in-flight handshake first and names them in `aborted`. Each
was a conversation with a process that no longer exists, and left alone they
would each sit until their own timeout and report `timeout` — which tells the
operator the link is bad when the truth is that the vehicle rebooted, a
different problem with a different action. The individual `ack` / `param_ack` /
`mission_ack` carry `text: "vehicle rebooted"`. gs also re-requests the extra
streams, since the new instance is back on PX4's defaults.

**A client must treat its cached params as unusable.** PX4 reverts anything that
was not saved, so a value read before the reboot can no longer be vouched for,
and showing it tells the operator an edit was applied when the vehicle has
dropped it. The console clears the cache and logs the reason. Mission execution
state (`mission_current`, `mission_reached`) belongs to the run that ended and
goes too; the stored plan itself usually survives in the autopilot, so it is
left alone — pull it to be sure.

### `history` (once, as a client connects)
```json
{ "type": "history",
  "track":  [[37.40005, -122.15468, 121.8], ...],
  "target": [[37.40012, -122.15470, 121.8], ...],
  "frames": [{ "type": "telemetry", ... }, ...] }
```
The run so far, sent to each console before its first `telemetry` frame, so a
page that reloads or opens mid-run draws where the aircraft has been instead
of starting blank. `track` is the flown path and `target` the commanded one
(at the aircraft's altitude), `[lat, lon, alt]` oldest first, thinned exactly
as the console thins its own trail (a vertex per 2 m, a >2 km jump dropped,
3000 points); `frames` are recent telemetry frames, one per 250 ms, up to 480
(the sparkline window). Only live-link frames are kept.

The run is the vehicle's: a `vehicle_reboot` clears it (every SITL run starts a
fresh PX4, the HITL rig reboots the board), so a new run never inherits the last
one's track, and the console clears its own on the same message. A reopened
MAVLink link clears gs's copy too, with the fence and mission it read, since
the reopened link may be a different aircraft; no message announces it, so a
console already connected keeps what it drew. Not sent while
gs is replaying a log. gs: `track.py`.

### `status` (ask the daemon what it decided)
console → gs: `{ "type": "status" }` → one `status` back.

```json
{ "type": "status", "endpoint": "serial:/dev/ttyUSB0:57600",
  "linkBudgetBps": 3456, "paramFetch": "paced",
  "vehicleSource": "mavlink", "mppts": [124, 125],
  "vehicle": [1, 1], "batterySource": "packs", "feedRefusedKeys": [],
  "linkState": "alive", "streamAges": { "position": 42 },
  "pendingCommands": 0, "missionOp": null,
  "linkReopens": 0, "handlerErrors": 0, "writeFailures": 0,
  "loopAgesS": { "mav": 0.3, "ws": 0.0 }, "watchdogStalls": 0,
  "host": { "throttledNow": [], "throttledSinceBoot": ["under-voltage"],
            "cpuTempC": 54.2, "logDiskFreeBytes": 21474836480 },
  "upMs": 91234, "version": "0.1.0" }
```

`host` is the hub itself, read from sysfs; any part a machine does not have is
`null` (a laptop has no throttle word). `throttledNow` / `throttledSinceBoot`
are the Pi firmware's conditions (`under-voltage`, `CPU frequency capped`,
`throttled`, `soft temperature limit`): under-voltage means the hub's supply is
too weak, and USB radios drop on it. Its onset, and a log disk under 256 MiB,
are also said once to every console as a `statustext` beginning `gs: hub`.
`writeFailures` counts serial writes that timed out (a peer that stopped
reading); `loopAgesS` is how long since each of gs's must-turn loops last
turned, which systemd's watchdog acts on.

Read-only, open to any client, and it **allocates nothing** — every field is
state gs already keeps, so asking cannot grow the daemon or drift from the
behaviour it describes.

This exists for the field. When something is wrong during a day-in-the-life run
— commands timing out, a stream missing, the wrong rates on a radio — the
question is always *"what is gs doing?"*, and there was no way to ask.
`endpoint` is the link gs was **told** (`--mavlink`): it opens that one, reopens
that one, and never searches for another. `vehicle` is the sysid and compid it
locked onto there; the budget follows from the endpoint. `flightLog.eventsPath`
is the session's event log.

`linkReopens` and `handlerErrors` are both recovered from silently, which is
precisely why they are here: a daemon that has reopened the link forty times, or
swallowed a hundred handler exceptions, is working *and* is telling you
something.

It is deliberately a request/response for a person with a question, not a stream
to poll — a 1 Hz poll of this is exactly the idle traffic a telemetry radio has
no room for.

### `ack` (response to a command)
```json
{ "type": "ack", "id": "<command id>", "ok": true, "result": 0, "text": "accepted" }
```
- `id` echoes the command's `id`.
- `result`: MAV_RESULT code when from a `COMMAND_ACK` (0 = ACCEPTED), else -1.
- `ok`: convenience bool (`result === 0`, or a local accept/reject).
- `text`: human-readable (e.g. `"not commander"`, `"timeout"`, `"accepted"`).
- `final` (optional, default true): `false` marks an interim notice relayed from a
  `MAV_RESULT_IN_PROGRESS` ack; the real verdict follows under the same `id`.

## console → gs

### `command`
```json
{ "type": "command", "id": "<uuid>", "name": "arm", "args": {} }
```

| name       | args                                   | MAVLink                                             |
|------------|----------------------------------------|----------------------------------------------------|
| `arm`      | `{ "force": false }`                   | `COMMAND_LONG` `MAV_CMD_COMPONENT_ARM_DISARM` p1=1  |
| `disarm`   | `{ "force": false }`                   | `COMMAND_LONG` `MAV_CMD_COMPONENT_ARM_DISARM` p1=0  |
| `set_mode` | `{ "main": 4, "sub": 3 }` (e.g. LOITER)| `COMMAND_LONG` `MAV_CMD_DO_SET_MODE`                |
| `takeoff`    | `{ "alt": 30 }`            | `COMMAND_LONG` `MAV_CMD_NAV_TAKEOFF` (p7=alt, lat/lon NaN) |
| `land`       | `{}`                       | `MAV_CMD_NAV_LAND`                         |
| `rtl`        | `{}`                       | `MAV_CMD_NAV_RETURN_TO_LAUNCH`             |
| `hold`       | `{}`                       | `MAV_CMD_NAV_LOITER_UNLIM` (or set_mode AUTO.LOITER) |
| `reposition` | `{ "lat", "lon", "alt" }`  | `MAV_CMD_DO_REPOSITION` ("fly to here"; FW = loiter-at-point) |
| `set_message_interval` | `{ "msgId": 30, "hz": 10 }` | `MAV_CMD_SET_MESSAGE_INTERVAL` (p2 = µs period, `-1` when hz ≤ 0) |
| `pack`       | `{ "node": 41, "action": "on" }` | `MAV_CMD_USER_2` (31011), mojave-px4's pack relay: p1 = node id, p2 = 0 off / 1 on / 2 clear faults |

Reuse the exact command shapes in `AircraftSim/packages/sim/src/aircraftsim/px4/mavlink_io.py`
(`arm`, `set_mode`, targets system 1 / component 1).

### `claim` (authority)
```json
{ "type": "claim", "id": "<uuid>" }
{ "type": "claim", "id": "<uuid>", "force": true }
```
Marks this WS connection as the single active commander. gs accepts `command`,
`param_set` and the `*_push` messages only from the current commander; others
get `ok:false, text:"not commander"`.

**A plain claim takes authority only if it is free.** This is what a page sends
on connect, and it must never pull authority away from whoever is flying.

**`force: true` is an explicit takeover**, and the hub needs one. The premise is
"join the WiFi, open the page", so several people do — and the first to load
held command until its socket dropped. A phone in someone's pocket with the page
open keeps answering gs's 5 s pings, so its socket never drops and the pilot at
the laptop could not get authority: every command, mission upload and param
write refused, with the only cure being to find that person. The console's "Take
command" button used to re-send a plain claim, which gs refused for the same
reason it refused the first one — a button that could not do the thing it was
named after. The operator pressing it has stated the intent, so `force` honours
it.

### `commander` (authority moved, unprompted)
```json
{ "type": "commander", "held": false, "text": "another console took command" }
```
Sent to the console that just **lost** authority to a takeover, so its UI can
grey out immediately rather than leaving the operator to discover it from every
action being rejected. A client should set its own authority state from `held`.
`text` names the taker as gs knows it (`"Ezzat's iPad (192.168.1.31) took
command"`), and `by` carries the same name and address.

### `calibration` (the board's calibration, kept) and `cal_keep`
```json
{ "type": "calibration", "uid": "0102…12", "stored": true,
  "saved": { "uid": "0102…12", "at": 1796356496789, "how": "calibrated", "params": { "CAL_GYRO0_ID": 2490378, "…": 0 } } }
{ "type": "cal_keep", "id": "<uuid>" }   →   { "type": "cal_ack", "id": "<uuid>", "ok": true, "text": "kept" }
```
gs asks for AUTOPILOT_VERSION once a vehicle locks; its uid names the board.
gs keeps one copy of the board's calibration per uid (`calstore.py`:
`CALIBRATION_SET_PATTERN`, the sensor slots, the level and airspeed offsets) in
`<log dir>/calibration/<uid>.json`: after PX4 says `[cal] calibration done` and
the table is read back (`calibrated`), or from the first full table of a board
that arrives calibrated with no copy kept (`adopted`). A table that merely
differs is never kept by itself. The console compares the board with `saved`
and offers Restore (written back through the Setup write path: diff, set,
readback, disarmed and commander only) or Keep the board's (`cal_keep`,
commander only). gs never writes the copy to the board on its own. Sent to a
console as it connects and whenever it changes; never relayed.

Which board this is is confirmed again after every reboot and link reopen (a
board swapped behind a router keeps the link and the sysid): gs forgets the uid,
the copy and the values read, sends `calibration` with `uid: null`, and asks
AUTOPILOT_VERSION again. A restore's every write carries the copy's board uid
(`param_set` field `calUid`, `CAL_RESTORE_FIELD`); gs refuses it unless that is
the uid the board confirmed since its latest reboot and the param is part of
the calibration. Nothing is adopted, kept or restored while the board's
`SYS_HITL` is not 0 or not read: in HITL the CAL slots are the simulator's.

### `aircraft_params` (the aircraft's flight settings, from AircraftSim)
```json
{ "type": "aircraft_params", "name": "rev7", "file": "/…/config/aircraft/rev7/px4.toml",
  "params": { "FW_AIRSPD_TRIM": 11, "…": 0 },
  "boardOwned": { "prefixes": ["CAL_", "TC_", "SENS_BOARD_", "…"], "except": ["CAL_AIR_"] }, "reason": null }
```
What AircraftSim's `board upload` sends for the declared aircraft, and the rule
it keeps the board's own params by: gs (`aircraft.py`) runs `python -m
aircraftsim board params --aircraft <name> --json` in `--aircraftsim-dir`, again
whenever px4.toml's mtime changes. Neither gs nor the console parses px4.toml.
`params` null: `reason` says why (not configured, not read yet, AircraftSim's
own error). Sent to each console as it connects and when the answer changes;
never relayed. The Preflight "Parameters" line compares the board with the same
`params`.

### `preflight` (go / no-go, gs → each console)
```json
{ "type": "preflight", "armed": false, "blocking": ["packs"],
  "checks": [ { "key": "link", "label": "Link", "state": "go", "text": "telemetry is live", "required": true },
              { "key": "command", "label": "Command", "state": "go", "text": "you hold command", "required": true },
              { "key": "packs", "label": "Packs", "state": "nogo", "text": "Pack 2 is off",
                "fix": "Switch Pack 2 On (its tile → On).", "required": true,
                "do": [ { "label": "Pack 2 On", "command": "pack", "args": { "node": 41, "action": "on" } } ] },
              "…" ],
  "calibration": { "gyro": "calibrated", "accel": "calibrated", "mag": "absent", "level": "not", "airspeed": "calibrated" } }
```
gs works the list out (`preflight.py`) every 0.5 s and sends each console its
own copy when it changed (whether that console holds command is its own line);
never relayed. `state`: `go` ✓, `nogo` ✗, `wait` … (not known yet: it blocks
like a no-go), `off` – (does not apply: px4.toml not configured, RC not
required by `COM_RC_IN_MODE`, no wind estimate). `blocking` is the required
checks that are not `go`. With the link down only `link` (and `command`) are
sent. `calibration` is each sensor's state from the board's params, which the
Setup page shows too. The checks, in order: link; command; packs (each
`--packs` node reporting within 5 s, On, fault-free, voltages within 0.3 V,
the BMS equalisation limit; SoC is not used); calibration (each sensor's
params, and the board against the copy gs keeps); parameters against the
aircraft's `px4.toml` (`--aircraftsim-dir` + `--aircraft`, or
`AIRCRAFTSIM_DIR` + `AIRCRAFTSIM_AIRCRAFT`; unset, `off` and said so);
firmware commit (AUTOPILOT_VERSION, asked again after every reboot); GPS 3D
fix; RC (only with `COM_RC_IN_MODE` 0); the mission read back from the vehicle
and still the one PX4 holds; the geofence (gs reads it itself once per run, and
does not broadcast that read); PX4's own pre-arm bit (`SYS_STATUS`, the frame's
`prearmOk`) with what PX4 last listed failing; wind (never required).

**The Arm gate.** `{"type":"command","name":"arm","args":{"preflight":true}}`
(the Flight page's Preflight panel button) is refused unless `blocking` is empty when gs
receives it: `refused: not ready to arm (Packs: Pack 2 is off)`. The page may
send `"override": ["packs", …]` after the operator typed ANYWAY: accepted only
if it covers every blocking check and names neither `link` nor `command`
(`refused: the checks changed since you confirmed (...)` otherwise), and
recorded in the event log (`preflight_override`, with who confirmed it). An arm
from Preflight is never forced (`force` is refused): "anyway" goes past gs's
list, never PX4's own checks. A plain `arm` (the console, the command bar) is not
held to the list; PX4's own checks decide it as before.

### Flashing the board: `firmware_list`, `flash`
```json
{ "type": "firmware_list", "id": "<uuid>" }       →   { "type": "firmware", "id": "<uuid>", "reason": null,
   "dir": "/home/pi/firmware", "script": "/home/pi/Commandant/router/flash.sh",
   "images": [ { "name": "px4_fmu-v6x_default.px4", "bytes": 2091733, "modifiedMs": 1796356496789,
                 "commit": "a1b2c3d4e5", "boardId": 53, "valid": true } ],
   "running": null, "lines": [], "result": null }
{ "type": "flash", "id": "<uuid>", "name": "px4_fmu-v6x_default.px4" }   →   { "type": "flash_ack", "id": "<uuid>", "ok": true, "text": "flashing px4_fmu-v6x_default.px4" }
{ "type": "flash_start", "name": "px4_fmu-v6x_default.px4", "since": 1796356496789 }
{ "type": "flash_log", "line": "[flash] stopping the router service", "t": 1796356496790 }
{ "type": "flash_done", "ok": true, "text": "flashed a1b2c3d4e5 OK, router running", "code": 0, "commit": "a1b2c3d4e5", "name": "px4_fmu-v6x_default.px4" }
```
Both paths are declared, never searched for: `--firmware-dir` (GS_FIRMWARE_DIR,
the `.px4` images, not below it) and `--flash-script` (GS_FLASH_SCRIPT,
Commandant's `router/flash.sh`). Unset, `reason` says which and nothing can be
flashed. An image is a file name in that folder, never a path. `flash` is the
commander's, refused unless the board is on a live link and says it is
disarmed (a board that does not talk is flashed by hand), and one at a time.
gs runs `<script> <image>` in its own session and sends every line it prints
(stdout and stderr; a `\r` progress bar at most 4 per second) to every console,
never relayed. `ok` only when the script exits 0 **and** printed `flashed
<commit> OK, router running`. No output for 150 s (or 600 s in all) is a
stall: gs sends the group SIGTERM, which flash.sh turns into its exit path
(the router started again), and SIGKILL after 30 s. The verdict is also a `gs:`
statustext and an event-log line. While the board is flashed the router is
stopped, so the link goes down; the Firmware tab says so and waits for the
board to come back. A console that connects mid-flash is sent `firmware`.

### `hello` (a console names itself) and `presence` (who is connected)
```json
{ "type": "hello", "name": "Ezzat's MacBook" }
{ "type": "presence", "you": "k2",
  "commander": { "id": "k1", "name": "Ezzat's MacBook", "addr": "192.168.1.20", "since": 1796356496789 },
  "clients": [ { "id": "k1", "name": "Ezzat's MacBook", "addr": "192.168.1.20", "since": 1796356400000, "commanding": true },
               { "id": "k2", "name": null, "addr": "192.168.1.31", "since": 1796356450000, "commanding": false } ] }
```
`hello` is open to any console and grants nothing; a name on a `claim` counts
too. gs (`presence.py`) keeps one entry per open socket: the address it sees,
the console's own name, when it connected, and who holds command since when.
Every change (a connect, a close, a claim, a name) sends each console the whole
record with `you` set to its own entry, socket by socket: addresses never ride
the relay. A socket that stops answering gs's pings (`WS_PING_S`, 5 s) is
closed within about three ping periods and leaves the record, and command with
it. A page under automation (`navigator.webdriver`) or loaded in a background
tab does not send the plain claim at connect.

## gs behavior

- **ACK tracking:** after TX, await the matching `COMMAND_ACK` (by command id),
  retry up to 3× at ~1 s, then `ack` with `ok:false, text:"timeout"`. Never
  fire-and-forget. A `MAV_RESULT_IN_PROGRESS` (5) ack stops the retries and
  extends the wait (15 s) for the final result. A `pack` command is the
  exception: sent once, with a 6 s wait (see "Battery pack commands").
- **JSON safety:** gs never emits `NaN`/`Infinity` (the browser's `JSON.parse`
  rejects them); a non-finite float is sent as `null`.
- **Transport:** the link is the one endpoint gs was started with. If it fails
  to open (radio not plugged in, TCP peer down) or errors repeatedly, gs reopens
  that same endpoint with backoff instead of dying; the link state goes `lost`
  meanwhile. A serial port another process holds is not opened: gs says which
  process and pid in a `statustext` and keeps waiting.
- **Link manager:** track last-message time; `alive` while fresh (<2 s), `stale`
  past that, `lost` after a longer gap / socket loss, `connecting` before first
  message. Emit `linkState` on every telemetry frame and a `link` message on
  transitions.
- **Authority:** single commander (see `claim`). No cross-plane reach (never
  touches Guppi / power-system firmware).

## Solar MPPT commands
An MPPT setting goes through PX4's relay (mojave-px4 `uavcan/mppt_control`, MAV_CMD_USER_1 = 31010; the
contract is mojave-fsw `docs/mppt-px4-integration.md` sections 2-3). console → gs:
```json
{ "type": "command", "id": "<uuid>", "name": "mppt", "args": { "node": 124, "field": "vout_set", "value": 25.0 } }
```
- `field`: `output` (1 on, 0 off), `vout_set` and `cvt_set` (V), `dcdc_en` (1 always charge, 0 only while
  armed), `algorithm` (0, 2 or 3; applies at the next output-on). gs refuses what cannot be a request at all;
  ranges are PX4's (it DENIES above `UAVCAN_MPPT_VMAX`, an output on before a `vout_set` at or below it, the
  constant-voltage algorithm before a `cvt_set` at or below it).
- Sent once, one MPPT request at a time (as packs), 6 s for the answer. Every change that can cut or cap the
  charge (`output` 0, `dcdc_en` 0, a `vout_set` or `cvt_set`, another `algorithm`; `mppt.cuts_power`) is refused
  unless the vehicle is known disarmed; only switching the output or the converter on goes while armed.
- `ok` only when PX4 ACCEPTED it **and** `result_param2` (the MPPT's value x 1000) equals the value sent: `MPPT
  124 vout_set = 25 V: confirmed, the MPPT reports 25`. A different readback is `ok:false` with both numbers; a
  DENIED carries PX4's own STATUSTEXT about the MPPT when one came within 2 s.

## Setup commands
```json
{ "type": "command", "id": "<uuid>", "name": "calibrate", "args": { "what": "accel" } }
{ "type": "command", "id": "<uuid>", "name": "calibrate_cancel", "args": {} }
{ "type": "command", "id": "<uuid>", "name": "actuator_test", "args": { "kind": "servo", "n": 3, "value": -0.5, "seconds": 3 } }
{ "type": "param_set", "id": "<uuid>", "name": "RC1_MIN", "value": 1000, "ptype": 9 }
```
- `calibrate` is MAV_CMD_PREFLIGHT_CALIBRATION with PX4's params for `gyro`, `mag`, `accel`, `level`,
  `airspeed`; its progress is PX4's `[cal] ...` STATUSTEXT. A `calibrate_cancel` sent while one runs is told
  `TEMPORARILY_REJECTED` by Commander before the calibration's own cancel check says `ACCEPTED`: gs sends the
  first as an interim ack (`final: false`, "cancel pending") and the second, or PX4's `[cal] calibration
  cancelled`, as the verdict. gs's own requests (stream rates, AUTOPILOT_VERSION) are noted, so their acks
  never answer an operator's command of the same number. `actuator_test` is MAV_CMD_ACTUATOR_TEST on
  Motor n / Servo n (1..8), a motor 0..1, a servo -1..1, at most 3 s. A motor test needs
  `"confirm": "PROPOFF"` (`MOTOR_TEST_CONFIRM`) in its args, or gs refuses it, whichever console sent it. A
  resend (no ack yet) asks only for what is left of the one hold, and none once it has run out: PX4 restarts
  the hold on every one it takes.
- gs refuses all three unless the vehicle is known to be disarmed (`refused: the vehicle is armed; ...`), and
  so any `param_set` whose NAME is a calibration, radio, flight-mode or output param
  (`DISARMED_PARAMS_PATTERN`), from whichever page or command line: gs decides from the name, never a flag. Commander-only, like every command. The names and numbers are
  `gs/protocol.py`'s.
- The frame carries the radio and the outputs for the Setup page: `rc1`..`rc18` (µs, raw), `rcCount`, `rcRssi`
  (null = not reported), `rcReceiver` (`"ok"`, `"fail"`, null = no receiver), age group `rc`; `servo1`..`servo16`
  (µs, SERVO_OUTPUT_RAW port 0), age group `servo`. gs asks PX4 for RC_CHANNELS at `RC_HZ` (10 Hz) itself,
  as one of its own stream requests (its ACK never answers an operator's), while the `rc` group is not arriving.
  The console draws the pilot's sticks and mode switch from these and the board's RC_MAP_*, RC<n>_* and
  COM_FLTMODE<n> (Flight dock → Radio, and Setup → Radio); `FLTMODE_REPORTS` (gs/protocol.py) is the `mode`
  PX4 reports for each COM_FLTMODE value, so a switch position whose mode PX4 is not flying is said.

## Battery pack commands
A battery pack is switched on or off, or its latched faults cleared, through
PX4's relay to the pack (mojave-px4 `bms_control.hpp`). console → gs:
```json
{ "type": "command", "id": "<uuid>", "name": "pack", "args": { "node": 41, "action": "off" } }
```
- `node` is the pack's CAN node id, 40..51 (the frame's `pack<u>Node`);
  `action` is `"on"`, `"off"` or `"clear"`. Anything else is refused by gs
  (`ok:false`, the reason in `text`) and not sent. Commander-only, like every
  other command.
- gs sends it **once** and waits 6 s for the ack (the pack may take 4.5 s to
  answer): a resend inside that window only meets PX4 still busy with the
  first. For the same reason one pack command is out at a time; a second sent
  while the first waits is refused (`"a pack command is still waiting for its
  answer ..."`).
- gs refuses `off` unless the vehicle is known disarmed (`bridge.armed_refusal`,
  the one statement of what waits for the ground); PX4 also refuses it while
  armed, flying or under load. `on` and `clear` are relayed while armed, since
  turning a pack back on after a lockout is a recovery.

The reply is the usual `ack`, with `result` the MAV_RESULT and `text` the
answer in words, always naming the pack:

| `ok` | `result` | `text` |
|---|---|---|
| true | 0 | `Pack 2 (node 41) on: accepted; it is now on` (the state is the pack's own, after the command) |
| false | 2 | `Pack 2 (node 41) on: the pack's interlocks blocked it (a fault, LOCKOUT or a silent AFE); it is now off` |
| false | 2 | PX4 refused before the pack heard it, with its reason: `Pack 2 (node 41) off: the vehicle is armed and PX4 does not switch a pack off while armed; disarm first` (also: not heard on CAN, status stale, in LOCKOUT, flying, under load, a missing threshold parameter) |
| false | 4 | `Pack 2 (node 41) on: the pack rejected the request or did not answer` |
| false | 1 | `... PX4 is busy with the previous pack request; try again` |
| false | 3 | `... not supported by this PX4 build (no mojave-px4 pack relay)` |
| false | -1 | `Pack 2 (node 41) on: no answer from PX4 in 6 s. ...; the pack may still have acted, so read its tile before sending again` |

On the wire, PX4's COMMAND_ACK carries the pack's `OutputCmd` RESULT_* in
`progress` and its state after the command in `result_param2`, except when
(`result`, `progress`) is (2, 0): then `result_param2` is PX4's refusal reason.
The wording mirrors mojave-fsw `tools/dut-driver/px4_bms.py` (`command_pack`).
The pack's tile shows the new state from its next status either way.

## Health / status (gs → console)
Merged into the `telemetry` frame (not separate messages):
- `ekfOk` (bool, from `EKF_STATUS_REPORT` flags), `gpsFix` (int, `GPS_RAW_INT.fix_type`),
  `gpsSats` (int | null: `null` when the receiver does not say, which MAVLink
  sends as 255), `failsafe` (bool), `sysHealthy` (bool, from `SYS_STATUS`),
  `prearmOk` (bool | null: PX4's pre-arm check bit in `SYS_STATUS`; null where not reported),
  `batteryWarning` (string | null), `landedState` (`"on_ground"` | `"in_air"` |
  `"takeoff"` | `"landing"` | null, from `EXTENDED_SYS_STATE.landed_state`;
  ages group `landed`), `homeLat` / `homeLon` (deg) / `homeAlt` (m AMSL), from
  `HOME_POSITION`: where RTL goes (ages group `home`).

## STATUSTEXT (gs → console)
```json
{ "type": "statustext", "severity": 4, "text": "...", "t": 1730000000000 }
```
`severity` is the MAV_SEVERITY level (0 emergency … 7 debug). gs's own notices
begin `gs:`. A battery pack's events come this way too, with `source: "pack"`
and the structured fields in "Battery packs" above; a client that ignores them
still shows the sentence. Every one is appended to gs's event log.

**Plain words and the fix.** Where gs knows one of PX4's messages (a refusal,
a failsafe, a preflight failure: the one table is gs `explain.py`), it adds
`why` (a plain sentence) and `fix` (what to do on this aircraft: the pack that
is off by name, the HITL bridge when `SYS_HITL` is set). `text` stays PX4's
own words. For `Arming denied: Resolve system health failures first`, `checks`
lists the failing checks PX4 reported in the 5 s before it (the STATUSTEXT and
EVENT of one check counted once), and `why`/`fix` cover each. A message gs does
not know has neither field; the console shows `why` bold, `fix` under it and
`text` small.
```json
{ "type": "statustext", "severity": 2, "text": "Arming denied: Resolve system health failures first",
  "why": "PX4 will not arm: battery 2 is not ready to fly (a pack is off, quiet, or too few packs are On).",
  "fix": "Switch Pack 2 On (its tile in Commandant → On).", "checks": ["Battery 2: failed to arm."], "t": 1730000000000 }
```

**How loud (gs `loudness.py`, the one table).** Every statustext also carries
`level` (`error` | `warning` | `info` | `quiet`: red, amber, plain, log only),
`repeat` (1 for the first, n for the n-th of the same message within 10 min of the
last) and `same` (the key repeats share), and `levelWhy` when `level` is not what
`severity` alone says. `severity` stays as PX4 or gs said it. The rules: PX4's
words at severity 3 or worse while disarmed are `warning` (they block the next
arm, nothing is flying) unless an operator's ARM through gs is being refused
after the estimator's first minute, which stays `error`; armed (or armed
unknown), PX4's severity stands. A pack that goes silent while disarmed is
`warning` (armed: `error`); a pack restart right after the vehicle was told to
reboot, or restarted, is `info`; gs's "no battery report for pack N" while
disarmed is `info` and "no real pack is reporting" `warning`. The console's one
reading of it is `log/level.ts` (`present`): an amber repeat does not interrupt
again and collapses into one line "×n"; a red one is raised again. The event log
keeps every one, tagged.

**A drop gs expected.** A `link` message for a state other than `alive` carries
`"expected": "reboot"` within 45 s of gs seeing the vehicle told to reboot (the
COMMAND_ACK of MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN to any sender, e.g. AircraftSim's
HITL setup), restart, or while gs flashes it: the console's link dot shows it
plainly instead of red. A command's `final` cmd_log may carry `level: "warning"`
for a failure worth knowing rather than a refusal (an MPPT that took the command
but reads back another value).

## Parameters
console → gs:
```json
{ "type": "param_refresh" }
{ "type": "param_set", "id": "<uuid>", "name": "FW_AIRSPD_TRIM", "value": 15.0, "ptype": 9 }
```
gs → console:
```json
{ "type": "params", "items": [ { "name": "FW_AIRSPD_TRIM", "value": 15.0, "ptype": 9, "index": 42, "count": 900 }, "..." ] }
{ "type": "param_progress", "received": 850, "count": 900 }
{ "type": "param_progress", "received": 900, "count": 900, "done": true }
{ "type": "param_progress", "received": 612, "count": 900, "done": true, "error": "timeout" }
{ "type": "param_ack", "id": "<uuid>", "name": "FW_AIRSPD_TRIM", "value": 15.0, "sent": 15.0, "ok": true, "text": "set" }
```
- `param_refresh` → `PARAM_REQUEST_LIST`; `PARAM_VALUE`s are **coalesced into
  `params` batches** (≤64 items or ~50 ms, whichever first) so a ~1000-param list
  is a few dozen WS messages, not a thousand. Index/count are tracked and gaps are
  re-requested after the stream goes quiet; after 10 fruitless sweeps gs gives up
  and sends `param_progress {done:true, error:"timeout"}`. Every `params` batch
  precedes the `done` marker. (A single `param` message is still accepted by the
  console for back-compat.)
- `param_set` → `PARAM_SET`; confirm against the echoed `PARAM_VALUE`
  (value match) → `param_ack`; mismatch/timeout → `ok:false`. `value` is the
  board's own echo (null when none came), `sent` what was asked: the console
  compares `value`. An integer param (the echo's `param_type`) matches only
  exactly; a float param as float32 within a few ulps.

## Stream control

A rate change is a **command**, so it is acked like one. console → gs:
```json
{ "type": "command", "id": "<uuid>", "name": "set_message_interval",
  "args": { "msgId": 30, "hz": 10 } }
```
→ `MAV_CMD_SET_MESSAGE_INTERVAL` with the rate converted to a period in
microseconds (`hz` 0 → `-1`, which stops the stream) → the usual
`ack {ok, result, text}`, with retries and a timeout. So a rate PX4 does not
support comes back `unsupported` rather than disappearing. Commander-only, like
every other command. Generalizes the daemon's hardcoded extra-stream requests.

The older fire-and-forget form is still accepted, for clients written against
it, and is still unacknowledged — gs sends it best-effort and reports nothing:
```json
{ "type": "stream", "id": "<uuid>", "msgId": 30, "hz": 10 }
```

**This is a write to the aircraft, not a display preference**, despite how it
reads: it changes what the *vehicle* transmits, for every client, out of a
shared and finite link budget. It was open to any phone on the hub's WiFi, which
is the param-refresh contention measured above with a different trigger — a
careless tab asking for a fat message at a high rate is the operator's commands
competing for a radio they were already measured to lose. So it is
**commander-only**, like a param write or a plan upload.

**The rate may be clamped** to what the transport can carry (see the link
budget). gs then sends a `statustext` saying so, because an operator picking a
rate in a dropdown cannot know the budget and a silent clamp looks like the
control not working.

`id` is optional but a client should send one: with it gs replies with an `ack`
under that id, so a refusal (`not commander`) or a clamp is visible instead of
the request appearing to do nothing.

## Missions

A console-friendly item shape; gs maps each `kind` to a `MISSION_ITEM_INT`
(lat/lon as int 1e7, `MAV_FRAME_GLOBAL_RELATIVE_ALT_INT` for waypoints):

| kind           | MAV_CMD                    | params used                     |
|----------------|----------------------------|---------------------------------|
| `takeoff`      | `NAV_TAKEOFF`              | alt                             |
| `waypoint`     | `NAV_WAYPOINT`            | lat, lon, alt                   |
| `loiter_unlim` | `NAV_LOITER_UNLIM`        | lat, lon, alt, (radius)         |
| `loiter_time`  | `NAV_LOITER_TIME`         | lat, lon, alt, seconds, radius  |
| `loiter_turns` | `NAV_LOITER_TURNS`        | lat, lon, alt, turns, radius. PX4 v1.16 has no mission support for it and refuses the upload; the console does not offer it |
| `loiter_to_alt`| `NAV_LOITER_TO_ALT` (31)  | lat, lon, alt, radius, (headingRequired), (exitXtrack) |
| `change_speed` | `DO_CHANGE_SPEED` (178)   | speed, (speedType), (throttle)  |
| `rtl`          | `NAV_RETURN_TO_LAUNCH`    | —                               |
| `land`         | `NAV_LAND`                | lat, lon                        |

Item: `{ "seq": 0, "kind": "waypoint", "lat": 37.4, "lon": -122.1, "alt": 80, "params": { "radius": 60 } }`

**`change_speed`** is a command, not a place: `{ "seq": 3, "kind": "change_speed",
"params": { "speedType": 0, "speed": 12.5 } }`. It carries no `lat`/`lon`/`alt`
(gs sends none on a readback and ignores any it is given; it goes up as
`MAV_FRAME_MISSION`), and takes effect from where it sits in the list. A client
must not plot it or route through it.
- `speed` (m/s, required, above 0) → param2.
- `speedType` → param1: `0` airspeed (the default when omitted), `1` groundspeed.
  Anything else is refused.
- `throttle` (%, 0..100, optional) → param3; omitted means "leave it" (-1 on the
  wire). `speed: -1` ("leave the speed") is accepted only beside a `throttle`.

gs refuses an item that would not change the speed (no speed, 0, a non-number)
in `mission_ack`, naming the item, before anything goes on the wire.

**`loiter_to_alt`** circles at `lat`/`lon` until the aircraft is at `alt`, then
goes on: the leg a descending-circles plan is made of. `radius` (m, negative =
counter-clockwise) is **param2** on the wire, not param3 as on the other
loiters; `headingRequired` (1 = leave on the heading to the next item) is
param1 and `exitXtrack` (1 = leave from the tangent rather than the centre)
param4. Both flags are omitted when 0.

A command gs has no kind for still reads back as `cmd_<MAV_CMD>` with its
position fields, and cannot be uploaded.

Numbers read back from the vehicle are float32 on the wire; gs reports them as
the shortest decimal that is the same float32 (`9.7`, not `9.699999809265137`).

console → gs:
```json
{ "type": "mission_push", "id": "<uuid>", "items": [ ... ] }
{ "type": "mission_pull" }
{ "type": "mission_set_current", "id": "<uuid>", "seq": 3 }
```
gs → console:
```json
{ "type": "mission", "count": 5, "items": [ ... ] }                 // after a pull
{ "type": "vehicle_mission", "count": 5, "items": [ ... ] }         // gs read it unasked
{ "type": "mission_progress", "phase": "upload", "seq": 3, "count": 5 }
{ "type": "mission_ack", "id": "<uuid>", "ok": true, "result": 0, "text": "accepted" }
{ "type": "mission_current", "seq": 2 }
{ "type": "mission_reached", "seq": 1 }
{ "type": "mission_current_ack", "id": "<uuid>", "ok": true, "result": 0, "text": "asked for waypoint 3" }
```

gs behavior (hand-rolled, on the mav thread; **the most error-prone protocol —
heaviest test coverage**):
- **push:** `MISSION_COUNT` → answer each `MISSION_REQUEST_INT` (out-of-order,
  retransmit, timeout) with `MISSION_ITEM_INT` → `MISSION_ACK`. Commander-gated.
- **A mission upload is verified by readback.** PX4's `MISSION_ACK` says it took
  the transfer, not what it stored. On an accepted upload of the mission plane
  gs reads the mission back and compares it, item by item (kind, position,
  altitude, every param the kind uses; lat/lon to 2e-7 deg, the rest to float32
  precision), with what it sent. `mission_ack` is `ok: true, text: "accepted,
  and read back the same"` only when they match. Otherwise `ok: false,
  result: -1` and `text` names the first difference (`the vehicle holds a
  different plan than was sent: item 3 (loiter_to_alt): radius sent -75, read
  back -60`), or says the readback itself failed (`the vehicle accepted the
  plan, but reading it back failed (timeout); Download to see what it holds`).
  Either way the vehicle may now hold a new plan: gs broadcasts what it read as
  `vehicle_mission` before the ack. The readback's items arrive as
  `mission_progress` with `phase: "download"`, so a client timing the upload on
  silence keeps waiting. Fence and rally uploads are not read back.
- **pull:** `MISSION_REQUEST_LIST` → `MISSION_COUNT` → request each item →
  collect `MISSION_ITEM_INT` → `MISSION_ACK` → emit `mission`.
- Ingest `MISSION_CURRENT` → `mission_current`, `MISSION_ITEM_REACHED` →
  `mission_reached`. `mission_set_current` → `MISSION_SET_CURRENT`.
- **`mission_set_current` is commander-gated and now answers**, with
  `mission_current_ack`. It used to drop a non-commander's request in silence --
  the only privileged handler that did not refuse explicitly -- and a `seq` that
  would not pack as uint16 was logged on the hub with nothing sent back. PX4
  replies to the message itself with `MISSION_CURRENT` rather than an ack, so
  `ok: true` means gs put it on the wire, and `mission_current` is the
  confirmation that the aircraft acted on it. It needs a string `id` (refused
  without one): its ack goes to the asker alone.
- **An ack goes to its asker.** A plan or jump ack whose asker has gone (or that
  had no id) is broadcast only when it is a failure; an `ok: true` ack is never
  broadcast. A console notes its own authority only from answers to ids it is
  waiting for, and the top bar's "You" comes from `presence` alone.
- **A pull is rate-limited for non-commanders** (`PLAN_PULL_COOLDOWN_MS`, 10 s),
  on all three planes. Pulls are open to any client because the result is
  broadcast to all, but they share gs's single mission slot: a client looping
  them held it continuously and the operator's own geofence upload came back
  `busy` for as long as that lasted. The commander is exempt, as with the
  parameter walk.
- **Item coordinates are validated.** `lat`/`lon` are required for `waypoint`,
  the `loiter_*` kinds, fence vertices/circles and `rally`, and must be finite
  and in range; `takeoff` and `land` may omit them (PX4's "here" convention) and
  `rtl` carries no position at all. `takeoff` requires `alt` above 0, as the
  single-command form already did. A missing coordinate used to become 0/0
  silently, so a fence or a rally point could be uploaded at the null island.
- `result` is the MAV_MISSION_RESULT code (0 = ACCEPTED).

### `vehicle_mission` (the plan the vehicle holds, unasked)

```json
{ "type": "vehicle_mission", "count": 2, "items": [ { "seq": 0, "kind": "takeoff", "...": "..." } ] }
```

Same item shape as `mission`. The difference is what a client may do with it:
`mission` answers an operator's Download and replaces their draft;
`vehicle_mission` is gs saying what the vehicle holds, and **a client must not
discard unsaved work for it**. The console records it as the vehicle's plan,
takes it as the draft only when the draft is empty or is still exactly the plan
the vehicle held before, and otherwise keeps the draft and says the vehicle
holds a different one.

gs reads the mission, without being asked:
- when the vehicle **arms** (as it does the fence), unless PX4's mission id
  says it is the mission gs already read;
- when **PX4 reports a different mission**: `MISSION_CURRENT.mission_id`
  changes (PX4 1.15+; read from the frame, since pymavlink 2.4.50 does not
  decode it), or `MISSION_CURRENT.total` differs from the count gs holds, or gs
  holds nothing and `total` is above 0 (so a disarmed vehicle's plan is shown
  as soon as it is seen);
- when **another station's upload is accepted** on a shared link (a
  `MISSION_ACK` addressed to someone else);
- after its **own upload**, as the verifying readback.

gs keeps the last one and sends it to every console as it connects, followed by
`mission_current` when known, so a page opened mid-flight draws the plan and
highlights the current item. It is dropped on a vehicle reboot and on a link
reopen. An operator's Download also updates it.

Two constraints shape the automatic read:
- **PX4 serves one mission transfer at a time, and gs does not join another
  station's.** On a shared link (HITL: the AircraftSim host uploads its mission
  and reads it back at start) gs hears PX4's half of that transfer. It answers
  none of it, and does not start its own read until no such traffic, on any
  plane, has been heard for 3 s (`PLAN_AUTO_QUIET_MS`). An operator's own
  transfer goes first; the automatic read takes the slot only when it is free.
- **It fails quietly.** Nobody asked, so a read that times out or is NAKed is
  not reported to consoles. gs retries it after 5 s, three times, then waits
  for the next trigger.

### Geofence + rally
Same handshake, generalized by **`mission_type`** (`MAV_MISSION_TYPE_FENCE`=1,
`MAV_MISSION_TYPE_RALLY`=2). Item kinds + MAV_CMD:

| kind                     | MAV_CMD                              | params                    |
|--------------------------|-------------------------------------|---------------------------|
| `fence_inclusion`        | `NAV_FENCE_POLYGON_VERTEX_INCLUSION`| vertexCount (p1), lat, lon|
| `fence_exclusion`        | `NAV_FENCE_POLYGON_VERTEX_EXCLUSION`| vertexCount (p1), lat, lon|
| `fence_circle_inclusion` | `NAV_FENCE_CIRCLE_INCLUSION`        | radius (p1), lat, lon     |
| `fence_circle_exclusion` | `NAV_FENCE_CIRCLE_EXCLUSION`        | radius (p1), lat, lon     |
| `rally`                  | `NAV_RALLY_POINT`                   | lat, lon, alt             |

console → gs: `fence_push {id,items}` / `fence_pull` / `rally_push {id,items}` /
`rally_pull`.
gs → console: `fence {count,items}` / `rally {count,items}` /
`fence_ack {id,ok,result,text}` / `rally_ack {id,ok,result,text}`.
(Polygon vertices of one inclusion/exclusion set share the same `vertexCount` and
are consecutive, per the MAVLink fence convention.)

**gs derives `vertexCount`; it does not trust it.** The count is structural —
`param1` tells PX4 how many of the following vertices are one polygon, so a
wrong or absent value mis-slices the whole fence. gs computes it from the actual
contiguous run. A client that supplies a *different* number is refused rather
than silently corrected: if the two ends disagree about what the fence is,
uploading either answer without saying so is its own failure. A client may
simply omit it.

**A fence gs can prove is not a fence is refused before it goes on the wire:**
a polygon run with fewer than 3 vertices, or a circle with radius ≤ 0. These
used to upload and come back `accepted`, which told the operator they had a
geofence when they had nothing — and a fence exists to be there when something
else has already gone wrong, so `accepted` has to mean it. The `fence_ack`
`text` names the offending item. The console applies the same rule while
authoring (the Upload button says why), but gs is the authority: it serves
clients other than the console.

## Param metadata
PX4's `parameters.json` (name/shortDesc/longDesc/min/max/units/type/default) is
bundled with the console and matched to live `param` values by name — units,
range validation, and help text. Not on the MAVLink wire.

## The relay leg (hosted viewer)

`packages/relay` serves the hosted viewer (`commandant.guppidev.com` on
Vercel, streaming from `wss://commandant-relay.fly.dev/`). The hub publishes the SAME
messages defined above, outbound, to `wss://…/publish` with a bearer token;
browsers subscribe at `wss://…/` and receive them verbatim.

```
 hub (gs --relay) ──wss /publish──► relay ──wss / ──► browsers (NEXT_PUBLIC_MODE=view)
```

- **Telemetry is republished at 5 Hz**, not 25: an internet viewer cannot perceive
  more and a field hotspot should not pay for it. `--relay-hz` tunes it.
- **Latest-wins for telemetry, ordered for events.** A telemetry frame queued
  while the uplink is down is replaced by the next; statustext and readbacks keep
  their order up to a bounded queue.
- **`flight`** is the one message only the relay leg carries:
  `{ "type": "flight", "id": "flight-20261006-1812", "startedAt": 1730000000000 }`.
- **Late joiners** get the retained `telemetry`, `link`, `mission`,
  `vehicle_mission`, `fence`, `rally` and `flight` immediately on connect, so a
  page load draws at once.
- **A missing hub** is reported to viewers as `link {state:"lost"}` rather than
  freezing the last frame, which would read as a live aircraft.

Direction is absolute: **no message travels from a viewer toward the hub.** Viewer
sockets are never read, the publisher socket is never written, and the view build
refuses to transmit. See `packages/relay/README.md`.

## Ops plans and practice

The day's plan -- who stands where, the VLOS limit, and the faults a practice
session throws -- and the session that runs it. gs: `practice.py`. Console:
`ops/ops.ts`, `ops/OpsPanel.tsx`.

console → gs (all commander-only):
```json
{ "type": "ops_push", "id": "<uuid>", "plan": { "name": "Coyote Hill", "vlosM": 800,
  "stations": [{ "id": "s1", "role": "pic", "name": "Alex", "lat": 37.4, "lon": -122.1, "eyeM": 1.7 }],
  "faults": [{ "id": "f1", "kind": "link_loss", "label": "", "params": { "durationS": 20 },
               "trigger": { "at": "time", "s": 240 },
               "expect": { "mode": "AUTO.RTL", "withinS": 30 }, "note": "PIC calls RTL" }] } }
{ "type": "practice_start", "id": "<uuid>" }
{ "type": "practice_stop",  "id": "<uuid>" }
{ "type": "fault_fire",  "id": "<uuid>", "faultId": "f1" }
{ "type": "fault_clear", "id": "<uuid>", "faultId": "f1" }
{ "type": "fault_inject", "id": "<uuid>", "fault": { "id": "live1", "kind": "gust", "params": { "speedMps": 12 } } }
```
gs → console:
```json
{ "type": "ops_ack", "id": "<uuid>", "ok": true, "text": "shared" }
{ "type": "practice_ack", "id": "<uuid>", "ok": false, "text": "fault injection is off: ..." }
{ "type": "ops", "plan": { ... } }
{ "type": "practice", "enabled": true, "active": true, "clockUpMs": 91234,
  "events": [{ "faultId": "f1", "state": "active", "how": "on schedule", "firedAtS": 240.0,
               "clearsAtS": 260.0, "verdict": { "state": "watching", "mode": "AUTO.RTL", "withinS": 30 } }],
  "modes": [{ "atS": 0.0, "mode": "AUTO.TAKEOFF" }] }
```

- **Holding a plan is open to any gs; firing one is not.** `practice_start` and
  `fault_fire` (and `fault_inject`) are refused unless gs was started with `--practice`, which is a
  person stating the vehicle is simulated. gs cannot tell (that is its design),
  so nothing a console sends can turn injection on.
- **The drill is blind.** The crew learns of a fault only from the aircraft,
  as it would in the air. Only the commander's console gets the full `ops`
  (with `faults`), `practice` (with `events`) and the `practice:` statustexts.
  Every other console, and the relay, gets `ops` with `faults: []` and
  `practice` with `events: []`: a session is on, and where everyone stands,
  but not what was planted or when. When command changes hands, the drill goes
  with it.
- **Instruments and eyes, nothing else.** A crew is told what it would know in
  the air. While gs runs with `--practice`, a crew console's telemetry frames
  leave out `SIM_TRUTH_KEYS` (the sim's modelled wind and irradiance), values no
  sensor on board measures: a gust shows up in PX4's wind estimate and the
  airspeed, a cloud in the solar power. Every console gets `SCENE_KEYS`, what
  someone outside would see: `truthLat`/`truthLon`/`truthAlt` (where the
  aircraft really is), `daylight` and `cloudCover` (0..1), and `sunEpochMs`.
  The console draws these in the 3D scene only (the aircraft in the ground
  view, the sky, cloud) and never as a reading, so the ground view keeps the
  aircraft flying through a GPS loss that freezes the instruments. The
  commander's frames keep everything. Take a key out of `SIM_TRUTH_KEYS` once
  the aircraft carries a sensor that sends it.
- `role`: `pic | vo | gcs | launch | spectator`. `trigger.at`: `time` (s after
  the vehicle **arms** following `practice_start`), `waypoint` (when
  `mission_current` reaches `seq`), or `manual`. Fault `kind` and its `params`
  are listed in `FAULT_KINDS` in `practice.py`; out-of-range values are refused
  by name in `ops_ack`.
- How a fault reaches the aircraft: `gust`, `cloud`, `cell_sag`, `rail_fault`
  are AircraftSim disturbances POSTed to `--sim-api` (only up when the run was
  started through the sim's API); `gps_loss`, `airspeed_fail` are PX4's
  `MAV_CMD_INJECT_FAILURE` (needs `SYS_FAILURE_EN=1`); `link_loss` is gs going
  deaf and mute on MAVLink -- no GCS heartbeat, nothing received -- so PX4 and
  every console see a dead radio.
- `fault_inject` breaks something live: the fault (same shape and limits as a
  planned one; its trigger is forced to manual) joins the plan, a session is
  started if none is running, and it fires at once. gs then sends `ops`
  (the plan grew) and `practice`, blind to the crew as above.
- A fault ends itself after its duration (0 = until `fault_clear`);
  `practice_stop` clears every active one. Each fire and clear is also said to
  the commander as a `statustext` beginning `practice:`.
- `verdict` grades an `expect`ed response: `pass` with `responseS` once the
  vehicle reaches the mode, `fail` past the window. A fault that did not inject
  (`state: "failed"`) is not graded.
- Every telemetry frame carries `practice: true` while gs runs with
  `--practice`, as it does `replay`, and `status` has a `practice` block.

## Authority confirm
`claim` may carry an `id`; gs replies with an `ack {id, ok, text:"commander"|"not
commander"}` so the console can show whether it holds command authority.

## The console (`/console`)

A terminal page: scripts on the left, the logs in the middle (PX4 text,
practice faults, gs notices), and at the bottom every command with its result
above the command line. It is its own page, so it is its own WS client: it
sends a plain `claim` on connect like the flight page, and "Take command"
sends `claim` with `force`. It parses what is typed into the messages already
listed here (`command`, `param_set`, `stream`, `fault_inject`, ...) plus the
four below; gs never parses console text.

### `name` on `claim`
```json
{ "type": "claim", "id": "<uuid>", "name": "you@laptop" }
```
Optional, at most 40 characters: what the command log calls this console
(`by`), kept only when the claim is granted. Without it, `by` is the
console's address. It labels; it grants nothing.

### `via` on any write
`command`, `command_raw` and `param_set` may carry `"via": "<text>"` (at most
80 characters), e.g. `"script loiter_trim_check.cmd run 4 line 6"`. gs repeats
it in `cmd_log` and the event log. It labels; it grants nothing.

### `cmd_log` (gs → every console)
Every `command`, `command_raw` and `param_set` (with a string `id`) from the
commander's console, as it moves. A write from a console without command is
refused to that console alone (and the event log): it never enters the shared
log, so a console without command or the hub token cannot fill it.
```json
{ "type": "cmd_log", "cmd": "<uuid>", "phase": "sent", "by": "you@laptop",
  "via": null, "asked": "command arm", "mavCmd": 400, "params": [1,0,0,0,0,0,0], "t": 1764950000000 }
{ "type": "cmd_log", "cmd": "<uuid>", "phase": "resent", "try": 2, "t": ... }
{ "type": "cmd_log", "cmd": "<uuid>", "phase": "interim", "ok": true, "result": 0,
  "text": "accepted; waiting for AUTO.LOITER", "t": ... }
{ "type": "cmd_log", "cmd": "<uuid>", "phase": "final", "ok": false, "result": -1, "text": "timeout", "t": ... }
```
`phase` is `sent` (gs accepted it for the link), `resent` (no answer yet,
sent again), `interim` (PX4 answered but it is not done: IN_PROGRESS, or a
mode PX4 accepted and has not yet reported), `final` (the verdict), or
`refused` (gs turned it down before queueing it: bad arguments, not on the
raw allowlist; nothing reached the aircraft). A `param_set` whose name or
value the link layer rejects shows as `sent` then a failed `final`. Only `sent` and
`refused` carry `by`, `via` and `asked`. `cmd` is the request's `id`; it is not
called `id` so that a client matching replies by `id` never takes a log line
for its answer.
`mavCmd`/`params` are absent for `param_set`, which carries `name` and
`value` instead. The requesting console still gets its own `ack` /
`param_ack` as before. Every `sent`, `refused` and `final` is also an event-log
line (`kind: "command"`), so a session's commands can be read back after
(a write's refusal is that line alone, not also a `refusal` line).

An `id` names one write until its `final`: a write reusing an id still in
flight (yours, or one copied from another console's `cmd_log`) is answered
`ok: false, "request id already in use"` and touches nothing else. The hosted
viewer (relay) gets `cmd_log` without `by` and `via`, never a `refused` line,
and never `scripts`. A message gs fails on is still answered under its own
`id`, so its write's log line closes and the id is free again.

### `cmd_history` (gs → a console, once, on connect)
```json
{ "type": "cmd_history", "items": [ /* the last 200 cmd_log messages, oldest first */ ] }
```

### `command_raw` (console → gs, commander)
```json
{ "type": "command_raw", "id": "<uuid>", "command": 192, "params": [-1,1,0,0,37.399,-122.175,80] }
```
A `COMMAND_LONG` by number, sent and acked like `command`. Off unless gs was
started with `--raw-allow FILE`, a TOML file the operator writes listing each
allowed command with its reason:
```toml
[[allow]]
command = 192
name = "MAV_CMD_DO_REPOSITION"
reason = "fly to a point by hand while testing"
```
A number not in the file is `refused` naming the file (its name, not its
path); without the flag every `command_raw` is refused ("raw commands are
off"). `params` is exactly 7 finite numbers. The file may not list 31011 (the
pack relay) or 511 (a stream rate): gs sends those through `pack` and `stream`
with checks a raw send would skip (one pack command at a time; the link
budget), and refuses to start with them listed.

### Scripts: `scripts_list`, `script_get`, `script_save`
Scripts are `.cmd` text files in the folder gs was started with
(`--scripts DIR`); without it, the three are refused ("no scripts folder").
A name is `[A-Za-z0-9_.-]+` ending `.cmd`, never a path. A file over 64 KiB
is listed but not read.
```json
{ "type": "scripts_list", "id": "<uuid>" }
{ "type": "scripts", "id": "<uuid>", "items": [{ "name": "preflight.cmd", "lines": 8, "modifiedMs": 1764950000000 }] }
{ "type": "script_get", "id": "<uuid>", "name": "preflight.cmd" }
{ "type": "script", "id": "<uuid>", "name": "preflight.cmd", "text": "arm\nmode mission\n" }
{ "type": "script_save", "id": "<uuid>", "name": "loiter.cmd", "text": "..." }     // commander only
{ "type": "script_ack", "id": "<uuid>", "ok": true, "text": "saved loiter.cmd" }
```
Listing and reading are open to any console; saving is the commander's, at
most 64 KiB. A save is an event-log line. Every console is sent a fresh
`scripts` (no `id`) after a save. The console runs a script itself, one line
at a time, each line waiting for its `final` (or its `wait`) before the next;
it stops on the first `ok: false`, and on losing command.

### Names, short forms and confirmations (console only; nothing new on the wire)
`mppt a` is the first node of `mpptNodes`, `pack 5` is unit 5 (CAN node 44),
`mppts` / `packs` are every declared one (`packNodes`); node ids still work. A
line that names several devices goes out as one `command` per device, each
waiting for its `final`. `mppt a on` is the console's sequence, not gs's: when
`cmd_log` shows no confirmed `vout_set` for that MPPT since its last confirmed
output off, it first sends `vout_set` = the board's `UAVCAN_MPPT_VMAX` (from
the parameter table; nothing is sent when it was not read), then `output` 1;
an output DENIED although a limit was thought held sends the limit once and
tries again. gs's gates apply to each step as usual (a `vout_set` while armed
is refused). A confirmation is either Enter on an empty prompt (an MPPT
setting, a pack off while another stays on the bus, a stick mode or disarm on
the ground) or its word typed (arm, force, a motor test, a pack off that may
leave the bus without one, a raw command, disarm or a stick mode while it may
be flying); typing another command instead cancels it and runs that one.
