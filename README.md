# Commandant

Flight/ops visualization for the solar airplane — a QGroundControl-style UI that
renders the aircraft as a 3D model on a Cesium globe, driven by live telemetry.
Built with **Next.js + React + Cesium + nanostores** (matching the Guppi platform
stack).

## How it runs

Two processes plus the simulator. The **gs daemon** (`packages/gs`, Python +
pymavlink) owns the MAVLink link, the command/param/mission state machines, and
serves telemetry over a WebSocket. The **console** (`packages/console`, Next +
Cesium) is a thin client of that socket.

```
PX4 / sim ──MAVLink udp:14550──► gs daemon ──WebSocket :8790──► browser (/flight)
           ──JSON udp:14555────┘  (sim's no-PX4 flightlink path, merged in)
```

## Run

Terminal 1 — the daemon:

```sh
cd packages/gs
uv venv && uv pip install -e ".[dev]"        # first time
uv run python -m gs --vehicle mavlink --mavlink udpin:0.0.0.0:14550   # PX4 SITL in, ws://127.0.0.1:8790 out
```

Ask a running daemon what it is doing — the field question, answered over ssh
rather than needing a browser:

```sh
uv run python -m gs --status          # or --ws-port, if it serves another
```

It prints the endpoint it was told, the budget derived from it, the param
strategy that follows, the vehicle sysid and compid it locked onto, which
battery it is showing, per-stream ages, what is in flight, and the two things
it survives silently: how often it has reopened the link and how many handler
exceptions it has swallowed. Both mean it is working *and* telling you
something.

**`--vehicle mavlink|feed` (or `GS_VEHICLE`) is required, with no default: what
the vehicle is, is declared.** `mavlink` is an autopilot on `--mavlink`: it owns
flight state and the battery, and the simulator's JSON feed only adds what
MAVLink has no carrier for. `feed` is a rig with no autopilot: the feed owns
flight state and the battery, no MAVLink link is opened (giving `--mavlink` as
well is refused), and nothing can be commanded. Every frame carries
`vehicleSource` and the event log's session line records it; a replay reads it
from there, and a recording without one needs `--replay-owner mavlink|feed`.
`--mppts 124,125` (`GS_MPPTS`) declares the solar MPPT in each slot by DroneCAN
node id; an MPPT not listed is not shown, and gs says so once.
`--packs 40,41` (`GS_PACKS`) declares the battery packs the aircraft flies on, by
CAN node id, and `--aircraftsim-dir` + `--aircraft` (`AIRCRAFTSIM_DIR`,
`AIRCRAFTSIM_AIRCRAFT`) the aircraft whose `px4.toml` (as AircraftSim's `board
params` states it) Preflight checks against. **Preflight** is a panel on the
Flight page (open while disarmed, folded once armed, and opened from the strip's
PRE-ARM chip): every check as one line (✓ ✗ …) with the fix under each that
fails, and one Arm button that gs holds to the same list (`docs/ws-contract.md`,
`preflight`).
`--firmware-dir` and `--flash-script` (`GS_FIRMWARE_DIR`, `GS_FLASH_SCRIPT`:
the folder of `.px4` images and `router/flash.sh`) turn on **Setup → Firmware**:
pick an image, type FLASH, and gs runs the script with its output live on the page.

**`--mavlink` (or `GS_MAVLINK`) is required with `--vehicle mavlink`: the vehicle
link is declared, never searched for.** gs opens that one endpoint, reopens the same one after a drop,
and cannot tell, and does not care, whether PX4 SITL, a HITL rig or the aircraft
is on it. With no endpoint, or with the old `auto`, it prints the serial devices
this machine can see (with their USB names and who holds each), the conventional
UDP endpoint, and the exact flag for each, then exits. A serial port another
process holds is refused by name and pid; where that cannot be checked it is
refused too. (Under a service manager, `--wait-for-port` makes that a wait the
consoles are told about instead of an exit, which there is only a restart loop.) `auto` used to probe and take the first device that heartbeat, and
on 2026-12-03 it took a Pixhawk's USB port from the simulator bridge that owned
it.

```sh
uv run python -m gs --vehicle mavlink                                           # lists, exits 2
uv run python -m gs --vehicle mavlink --mavlink serial:/dev/ttyUSB0:57600       # a telemetry radio
uv run python -m gs --vehicle mavlink --mavlink serial:/dev/cu.usbmodem01:115200  # a Pixhawk on USB
uv run python -m gs --vehicle feed                                              # no autopilot: the sim's feed
```

The stream rates gs asks PX4 for follow the declared transport: full rate over
UDP/TCP/USB, and a bandwidth budget over a telemetry radio, where asking for
25 Hz costs more than the link has and the thing that gets dropped is your next
command.

Terminal 2 — the console:

```sh
npm install                                   # first time; also copies Cesium assets
npm run dev                                   # Next app on :4300
```

Terminal 3 — the sim, in `AircraftSim`. It starts the PX4 SITL container itself
(spawned at the scenario's site; the first build compiles PX4, ~30 min, once):

```sh
uv run python -m aircraftsim run --rig px4_autopilot --aircraft rev6 --seconds 1800
```

PX4 uploads and flies the scenario's mission (`missions/*.plan`): a runway
takeoff, then the loiter. Its MAVLink reaches gs on `udp:14550`, the battery
with it (the sim gives PX4 its modelled pack, and gs reads the battery from
PX4 only); the sim's solar and power model on `udp:14555`. Start gs first, or the
aircraft flies with nobody watching. Long flights: see AircraftSim's README,
"Long-running and perpetual flights".

Open http://localhost:4300 → redirects to `/flight` and autoconnects. In the
field the console is served by the Pi hub and the WS endpoint is host-relative
(`commandant.local`), so no configuration is needed on a phone or laptop.

## Planning a day, and practising it

The **Operations** dock panel (the people icon) is the day written down:

- **Crew.** Place the pilot in command, visual observers, the ground station,
  the launch crew and the spectator area on the globe. Each one is checked
  against the mission: the farthest the aircraft gets from them, how small it
  looks there, and which waypoints go past the VLOS limit or behind terrain.
  **Look** puts the camera where that person will stand, at eye height, with the
  aircraft at its true size. It follows the aircraft until you drag to look
  around (arrow keys too); the wheel zooms to 20×, with 7× binoculars a click
  away, and T looks back at the aircraft. Sight lines from each pilot and
  observer to the aircraft go amber past the limit and red behind a hill.
- **Run.** A timeline of the session: what is due when, sliding toward a
  "now" line as the clock runs (the wheel looks ahead). The faults are a
  script, one line each, loaded from a text file or edited in place:
  `at 2:00  gust 8 m/s from 270  expect RTL within 20s  -- PIC takes it`.
  Start a session, watch each response graded, and copy the debrief.
- **Break something live.** Press `/` anywhere on the flight page: `/gust`,
  `/gps`, `/link 45s`, `/gust 12 from 90`, then Enter. One-click buttons for
  each fault are in the Run tab. `/clear` undoes everything,
  `/stop` ends the session, `/take` takes command from another console.

There is no Share step: the console holding command hands its plan to gs as
it is edited, and gs hands it to every console on the hub and the public
viewer. Save/Open keep it as a `.ops.json` file.

Practice needs gs started with `--practice`. Without the flag gs still holds
and shares the plan, but refuses to inject anything, because it cannot tell a
simulator from the aircraft:

```sh
uv run python -m gs --vehicle mavlink --mavlink udpin:0.0.0.0:14550 --practice   # against PX4 SITL / AircraftSim
```

Wind, solar and power faults go through AircraftSim's API, which is only up
when the run is started through it (`make dev` in AircraftSim, then start the
run from its UI). GPS and airspeed faults are PX4's own failure injection and
need `SYS_FAILURE_EN = 1`. A link-loss drill is gs going silent on MAVLink;
what PX4 then does is `NAV_DLL_ACT`'s call. The Run tab checks all of this
before you start.

## Two deployments of one app

| Build | Where | Authority |
|---|---|---|
| **cockpit** (default) | the field hub, over its own WiFi | full command authority |
| **view** (`NEXT_PUBLIC_MODE=view`) | `commandant.guppidev.com` | read-only by construction |

The hosted viewer watches a relay the hub pushes to, outbound only. It is
read-only at three independent layers: the relay never interprets a viewer's
inbound bytes, never writes to the publisher's socket, and the view build
refuses to transmit at its single send chokepoint. Nothing on the internet can
reach an aircraft. See
[`docs/hosting.md`](docs/hosting.md) and [`packages/relay`](packages/relay).

Set `NEXT_PUBLIC_CESIUM_KEY` (Cesium Ion token) in `packages/console/.env` for
globe imagery.
The Airframe panel and the parameter editor's differs-from-px4.toml markers
read the aircraft's PX4 configuration from AircraftSim
(`config/aircraft/<name>/px4.toml`), at a path that is declared, never searched
for: `AIRCRAFTSIM_DIR` (the checkout, absolute) and `AIRCRAFTSIM_AIRCRAFT` (the
aircraft folder) in the same `.env`. Unset, the panel says so. `NEXT_PUBLIC_MAVLINK_WS_ENDPOINT` overrides the WS endpoint for a
split dev setup. The console↔gs message contract is `docs/ws-contract.md`.

## Tests

```sh
cd packages/gs      && uv run pytest -q   # 410 — protocol state machines vs a fake PX4, and what it refuses to believe
cd packages/relay   && uv run pytest -q   # 23 — fan-out, slow-viewer shedding, read-only guarantee
cd packages/cli     && uv run --group dev pytest -q   # 92 — hub installer, the systemd units, the lifecycle verbs
cd packages/console && npm test           # 606 — stores, WS client, validation (vitest)
cd packages/console && npm run typecheck
```

Everything checkable without an aircraft, in one command — this is the gate to
run before a SITL session, a HITL session, or a flight:

```sh
npm run preflight           # suites, typecheck, production build, frame diff
npm run preflight:soak      # and the simulated-radio rehearsals (~2 min)
```

It stops at the first failure and prints that stage's tail. It exists because
the gate was seven commands, and a seven-command gate gets run as two — and
because checking a suite by grepping its summary line misses a suite that passes
every test and still exits non-zero, which is how two unhandled rejections hid
in the console suite until this script checked the exit code.

**Does the UI actually work?** Not one unit test renders a component, so this
was a question nothing in the repo could answer. `e2e-functional.mjs` starts a
real gs, serves the production build, and drives real Chromium through the
operator's own sequence — ingest telemetry, read the vehicle's plan back, author
waypoints by clicking the globe, upload, do the same for a geofence, then arm
and run the mission from the command bar. 29 checks; exits nonzero.

```sh
cd packages/console && node scripts/e2e-functional.mjs      # starts everything
HEADED=1 node scripts/e2e-functional.mjs                    # watch it
# beside a running gs and dev server (which hold 8790, 14550, 14555 and .next):
E2E_WS_PORT=8891 E2E_MAV_PORT=14650 E2E_JSON_PORT=14655 \
  NEXT_DIST_DIR=.next-prod node scripts/e2e-functional.mjs
```

Two things the unit suites cannot ask, both against a simulated autopilot behind
a simulated telemetry radio (bandwidth, latency, packet loss) — which is where
the timeout and retry constants actually get exercised. Both are stochastic and
slow, so neither is in the suite; run them after touching a state machine or a
timing constant.

**Does the whole day work?** Walks the operator's own sequence once, in order —
link up, take command, read params, write one, upload a geofence and read it
back, upload a mission and read it back, arm, AUTO.MISSION, progress,
fly-to-here, RTL, disarm — and reports what each step cost. Exits non-zero if
any step fails, so it can gate a release.

```sh
cd packages/gs && uv run python scripts/day_in_the_life.py          # 57600 SiK
uv run python scripts/day_in_the_life.py --net                      # fat pipe
uv run python scripts/day_in_the_life.py --loss 0.08                # a worse day
```

Against a **real** autopilot — PX4 SITL, a HITL rig, or the aircraft on the
bench — point it with `--attach` and it runs the same steps with the same
pass/fail. That the stand-in is indistinguishable from the real thing is what
makes this the same test:

```sh
uv run python scripts/day_in_the_life.py --attach udpin:0.0.0.0:14550 --net
uv run python scripts/day_in_the_life.py --attach serial:/dev/ttyACM0:115200
```

**Did a refactor change the frame?** The emitted frame is the console's
contract, and it is built by a long branch that gets restructured. This feeds one
identical MAVLink sequence into the working tree and into any git ref, and diffs
the resulting frame field by field. Non-zero if a pre-existing field changed;
new fields are reported, not failed.

```sh
cd packages/gs && uv run python scripts/frame_diff.py              # vs HEAD~1
uv run python scripts/frame_diff.py --ref 657fe0f                  # vs any ref
```

**Where does it break?** Hammers one operation at a time to find the boundary.

```sh
cd packages/gs && uv run python scripts/radio_soak.py        # 57600 SiK, 5% loss
uv run python scripts/radio_soak.py --loss 0.1 --items 60    # and a worse day
```

A production build also asserts what the browser needs, which a dev build cannot:

```sh
cd packages/console && npm run build
find .next/static/chunks -name '*.js' -exec node --check {} \;   # must be silent
```

## Layout

```
packages/
  gs/gs/               # the daemon: bridge.py (the link, the state machines, the socket),
                       #   protocol.py (what gs and the console share; writes the console's copy),
                       #   mission.py and params.py (the plans and params on the wire), packs.py, practice.py, ...
  console/src/         # the UI, one folder per feature, each test beside its code
    app/               #   routes: / (→ /flight); (gcs)/ flight, console and setup share one shell
    shell/             #   the shell: the one connection, top bar, telemetry strip, dock
    link/              #   the WebSocket client of gs, the frame stores, protocol.gen.ts
    log/  commands/    #   the one log; the one command path, the console page, the command bar
    scene/             #   the globe, the aircraft, the HUD and what is drawn over them
    mission/ geo/      #   the plan and its editing; the geofence and rally points
    params/ packs/     #   the parameter editor and the airframe viewer; battery packs
    ops/               #   crew, practice faults, the drill timeline
    setup/             #   sensors, radio, flight modes, actuators (and the 3D surface view), MPPTs
  console/public/
    models/            #   solar-airplane.glb: Commandant's own model of the aircraft
    cesium/            #   Cesium runtime assets (generated, gitignored)
  cli/  relay/         # the hub installer; the public viewer's relay
router/                # the MAVLink router service
```
