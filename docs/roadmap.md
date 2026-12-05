# Commandant — Implementation Roadmap

Status: **active** · Last updated: 2026-12-05. What each pass changed is in git
history; this file holds the plan, the scope rule and what is still open.

## Scope boundary (the two-plane rule)

Commandant owns the aircraft as a **flying vehicle** — flight/ops plane, MAVLink,
flight-rate. It does **not** write to power-system firmware (BMS, PowerBoard,
MPPT); that lives on the **T&M plane** and is Guppi's authority. See
AircraftSim `docs/architecture.md#two-planes`.

- **Missions** → 100% Commandant.
- **Params** → split by owner: **PX4/autopilot params → Commandant** (MAVLink
  `PARAM_SET`); **power-system firmware params → Guppi** (agent-gated NATS relay).
- **Display** → both tools may *read* any telemetry. Ownership is about *who writes*.

Decision rule for any new feature: *does it change how it flies, or how a
component behaves under test?* Flies → Commandant/MAVLink. Component → Guppi/NATS.

### Authority follows vehicle state

That rule alone cannot answer where an MPPT toggle belongs, so authority also
follows vehicle STATE:

- **On the bench / HITL** the power system is a component under test. **Guppi has
  full authority** over MPPTs, switches, loads and power-firmware params.
- **In flight** every power action is a flight action (the power system feeds
  propulsion and avionics), and there is no NATS link to an airborne aircraft at
  all. **Commandant has sole authority**, and any in-flight power verb is a
  MAVLink-side Commandant verb under the claim and the SIL-rehearsal gate.
- Guppi is **the data plane**: all flight telemetry and history land there.
  Commandant publishes outbound and subscribes to nothing.

Consequence for Phase 5: generic charting (chart-any-field, multi-plot,
time-window scrub, layout presets) is Guppi's viewer rebuilt worse. Commandant
keeps a fixed set of flight instruments and stops there, so the cockpit stays
fully useful with Guppi unreachable.

Open: PX4 does not model the MPPTs, so an in-flight power verb needs either
custom MAVLink through the autopilot or a companion relaying DroneCAN. Undecided.
## Target

SITL now, real aircraft later. Build against AircraftSim's PX4 SITL but keep the
link layer transport-general (UDP now; TCP/serial/radio-ready) so the same GCS
flies the real vehicle unchanged.

Reliability is the whole point: the connection / heartbeat / param-sync /
mission-handshake state machines are where a GCS's flakiness lives. We own these
state machines (pymavlink, not MAVSDK — see Architecture), so **every one gets
deterministic, tested handling against SITL** — this is non-negotiable, not a
nicety.

## Architecture

The link + command logic moves **out of the Next.js server** (`instrumentation.ts`)
into a **standalone, long-lived Python daemon** on **pymavlink**. A web framework
that hot-reloads must never own arm/disarm or a mission upload. The Cesium UI
becomes a thin client of the daemon over WebSocket/HTTP.

Commandant is now a **monorepo**:

```
Commandant/
  package.json            (npm workspace root)
  packages/
    console/              (Next + Cesium UI — thin client; was the repo root)
    gs/                   (Python pymavlink ground-station daemon)
  docs/roadmap.md
```

Decisions locked:
- **Language/core: Python + pymavlink. No MAVSDK.** We own the protocol state
  machines deliberately, so they can be made deterministic and tested against the
  sim. Reuse the arm / set_mode / takeoff / battery-injection patterns already in
  AircraftSim `packages/sim/src/aircraftsim/px4/mavlink_io.py`.
- **Routing: no mavlink-router needed for SITL** (revised after inspection).
  AircraftSim's PX4 container already *dual-unicasts*: offboard → host `:14540`
  (the sim's `mavlink_io`) and a dedicated GCS stream → host `:14550` (the gs
  daemon), via `PX4_OFFBOARD_TARGET` / `PX4_GCS_TARGET` in `docker/entrypoint.sh`.
  The fan-out already happens at the PX4 level, so gs just binds `:14550`.
  mavlink-router is **deferred** to when a real radio delivers a single stream, or
  a second consumer (e.g. QGC alongside gs) must share one stream.
- **SIL-rehearsal is its own phase** (Phase 3): a command is not real-aircraft-
  eligible until it has been replayed against AircraftSim. Python colocation makes
  the daemon able to drive the sim directly for rehearsal.

```
PX4 SITL ─udp─> mavlink-router ─┬─> AircraftSim mavlink_io  (sim's own link)
                                ├─> Commandant daemon (pymavlink) ─WS/HTTP─> Cesium UI
                                └─> (QGC, optional, side-by-side)

command path:  UI → daemon → [authority gate] → [SIL-rehearsal vs AircraftSim] → pymavlink TX (+ACK) → router → PX4
```

The daemon's responsibilities: link/transport management, telemetry fan-out to
the UI, command ingress + authority gate, the protocol state machines (arm/mode,
param sync, mission), and the SIL-rehearsal gateway.

## Deployment — the hub

The field deployment is a **Linux "hub"** — usually a Raspberry Pi, but any
systemd machine with an AP-capable WiFi interface — that is both the ground station
and the base station. Turn the plane on; turn the hub on; join the hub's WiFi on
any phone/laptop; open the page; **you just see the plane, live.** No login, no
setup, multiple viewers at once.

```
   plane  ──radio/serial──►  HUB (Linux, e.g. a Pi) ──WiFi──►  phones / laptops
                             • gs daemon (owns the radio link)        browser →
                             • serves the console web app             commandant.local
                             • standalone WiFi AP (NM or hostapd)     → /flight, live
                             • mDNS: commandant.local (avahi)
```

Decisions:
- **Plane ↔ hub = radio/serial** → this is the `gs` transport abstraction
  (UDP/TCP/**serial**); on the hub, `gs` attaches to the radio, not localhost UDP.
- **Hub ↔ clients = WiFi + browser.** `gs` binds `0.0.0.0`; the console's WS
  endpoint must be **host-relative** (`window.location.hostname`), so any client on
  the hub WiFi reaches the hub's `gs`. (Dev still falls back to localhost.)
- **Standalone AP** — works in a remote field, no infrastructure. A NetworkManager
  `shared` connection where NetworkManager runs the network (current Pi OS,
  Ubuntu, Debian), hostapd + dnsmasq + a dhcpcd static IP where dhcpcd does.
  `install` checks for systemd, a WiFi interface and one of those two rather
  than for a Pi, and refuses to take over an interface that is connected.
- **mDNS hostname** `commandant.local` (avahi) — how clients get in. (Captive
  portal considered and deferred.)
- **Zero-config UX:** connect → `commandant.local` → root redirects to `/flight`
  → telemetry autoconnects → the plane is on the globe. No auth to watch.
  Taking command asks once for the command token, which `commandant install`
  generates into `/etc/commandant/gs.env` and prints. (The token gate shipped
  before any install set a token, so until then a real hub was open to anyone
  on its WiFi.)
- **Hub = a `commandant` CLI** (`packages/cli`, modeled on Guppi's `packages/cli`):
  `commandant install` provisions the hub (WiFi AP, avahi
  `commandant.local`, systemd units autostarting `gs` + the served console),
  `commandant update` re-runs the installer, plus `status` / `up` / `down` /
  `logs` / `uninstall`. AP/mDNS/systemd configs ship as templates inside the CLI
  package; it's the single interface to the hub. **Still not validated on real
  hardware** — but no longer untested: 19 tests now cover everything decided
  before a command is issued, and two faults they caught would each have broken
  a real install (see the CLI entry dated 2026-10-18). "Untestable without the
  Pi" turned out to be true only of apt and systemd themselves.

---

## Phase 0 — Standalone Python link daemon + link manager (foundation)

Everything downstream needs the daemon, a TX path, and a robust link. The current
bridge (`src/lib/bridge/bridge.ts`) is RX-only and lives inside Next.

- [x] **Stand up the Python daemon** as a separate process; port the current
      RX + `SET_MESSAGE_INTERVAL` behavior off `bridge.ts`. Reuse
      `AircraftSim/packages/sim/src/aircraftsim/px4/mavlink_io.py` patterns. *(gs/bridge.py; MAVLink→WS and
      JSON→WS paths tested.)*
- [x] ~~mavlink-router in front~~ — **not needed for SITL**; PX4 dual-unicasts
      (:14540 sim, :14550 gs). Deferred to real-radio / second-consumer.
- [x] **WS contract** daemon ↔ Cesium UI (`docs/ws-contract.md`): tagged
      telemetry out + `command`/`claim` in, `ack`/`link` back. In-Next bridge
      disabled (`instrumentation.ts` is a no-op).
- [x] **Link manager.** connecting/alive(<2s)/stale(<5s)/lost; `linkState` on
      every frame + `link` on transitions; console indicator + auto-reconnect.
- [x] **Transport abstraction.** UDP/TCP/serial behind `open_connection`, and
      `--mavlink auto` means real-radio is not even a config change: gs probes
      USB/radio/UDP/TCP and re-probes on reopen. Per-transport bandwidth budget
      sets the stream rates. *(done — see the 2026-10-17 pass.)*
- [x] **Command ACK tracking.** `COMMAND_LONG` for arm/disarm/set_mode; 3 tries
      @1s then `ack{timeout}`; matched `COMMAND_ACK` routed to the originating
      client. Thread-safe TX funnelled onto the mav thread.
- [x] **Authority discipline.** Single-commander via `claim`. No cross-plane reach.
- [x] **Test harness.** Synthetic-MAVLink decode + command/ack + link-state tests
      green (packages/gs/tests). **Live PX4 end-to-end CONFIRMED** (2026-10-03):
      mojave PX4 (`mojave/sim-v1.16.2`) built once (arm64, cached at
      `solar-airplane-fsw/mojave-px4/build`), then 194 live frames flowed
      PX4→gs→WS, all `linkState:alive`, real changing attitude/position. Future
      runs hit the cached fast path.

## Phase 1 — Command authority

Control verbs. Small, high-value, and the prerequisite for missions.

- [x] Arm / disarm — `MAV_CMD_COMPONENT_ARM_DISARM` via `COMMAND_LONG`. (Reuse
      `mavlink_io.py`.)
- [x] Set flight mode (Manual / Stabilized / Auto / Loiter / RTL / Offboard) —
      `SET_MODE` / `COMMAND_LONG`. Reuse mode decode already in `bridge.ts`.
- [x] Takeoff / Land / RTL / Hold buttons — `MAV_CMD_NAV_TAKEOFF` / `_LAND` /
      `_RETURN_TO_LAUNCH` / `_LOITER_UNLIM`.
- [x] "Fly to here" — click globe → guided reposition (`MAV_CMD_DO_REPOSITION`).
      Note: on PX4 **fixed-wing** this is loiter-at-point, not a quad-style goto —
      build the UI/expectation accordingly.
- [x] Command UI: action bar + confirm-on-dangerous, ACK/failure feedback,
      disabled states driven by link + armed + mode.
- [x] `STATUSTEXT` log panel — surface PX4 warnings/errors/failsafe to the operator.
- [x] Health/status: EKF, GPS fix + sats, battery warning, failsafe state —
      ingest `SYS_STATUS`, `GPS_RAW_INT`, `EKF_STATUS_REPORT`.

## Phase 2 — PX4 parameters (view + edit live)

"View PX4 variables and edit them on the fly." Turns the read-only
`/api/airframe` panel into a live, writable editor.

- [x] Fetch full param set — `PARAM_REQUEST_LIST` → stream of `PARAM_VALUE`;
      hand-roll the missing-param / re-request sync robustly (index/count
      tracking, timeout, retransmit). Tested against SITL.
- [x] Searchable, filterable param table: name, value, type, units/min/max/desc.
      Metadata (units/min/max/description) is **not** on the MAVLink wire — source
      it from PX4's bundled `parameters.json`. Decide: bundle it, or ship
      value-only first.
- [x] Edit + write live — `PARAM_SET`, confirm via echoed `PARAM_VALUE`; dirty
      indicators; reject/rollback on mismatch.
- [x] Diff vs airframe defaults (reuse the airframe init script already read via
      `/api/airframe`); highlight changed-from-default.
- [x] Param snapshots: save / load / compare sets to file (local persistence).
      *(Done 2026-10-18. `lib/paramSnapshot.ts` + the Save/Compare buttons in the
      param editor.)*

      This is the one place Commandant deliberately keeps state on disk, and the
      exception is justified by the question a snapshot answers, which nothing
      else can: **what changed since the configuration that flew?** A param set
      is ~1000 values that a week of tuning moves a handful of, and after an
      incident "which handful" is the whole question.

      A file, not a server: the console is a static app served by the hub, so a
      download and a file picker need no backend and work on a phone whose only
      network is the hub's own WiFi. Plain versioned JSON, so it can be read,
      diffed and committed by anything.

      Three decisions worth keeping: types are **not** stored (PX4 owns those,
      and a snapshot that disagreed with the vehicle about a type would be worse
      than one that says nothing); a bad value rejects the **whole** file rather
      than loading half of it, because a half-loaded set is how a diff comes to
      be trusted while describing something else; and the diff reports **both**
      one-sided cases instead of intersecting them away, since a parameter in
      one and not the other usually means a firmware change — a more important
      finding than a changed number. Compared with a relative tolerance, so a
      float that merely round-tripped through MAVLink's float32 is not reported
      as an edit; a list full of noise is a list the operator stops reading.

## Phase 3 — SIL-rehearsal gateway

A hard contract: no uplinked command touches real hardware
until it has been replayed against AircraftSim SITL and passed. Built as its own
phase; the Phase 1/2 verbs (and Phase 4 missions) register with it.

- [ ] Rehearsal harness: daemon can drive an AircraftSim SITL run and apply a
      pending command/param/mission to it (Python colocation makes this direct).
- [ ] Verdict contract: a command is `rehearsed-ok` / `rehearsed-fail` with the
      sim's evidence, surfaced in the UI before any real-aircraft send.
- [ ] Authority tie-in: real-aircraft targets require a fresh passing rehearsal;
      SITL targets bypass (the target *is* the sim).
- [ ] Register each command verb (arm/mode/param-set/mission-upload) as it lands.

## Phase 4 — Mission planning on the fly

Create, edit, upload, and watch missions execute. All Commandant.

- [x] Waypoint authoring on the Cesium globe: click-to-add, drag-to-move.
- [x] Waypoint table: lat/lon/alt/speed/loiter; reorder; delete; per-item type
      (takeoff, waypoint, loiter time/turns/unlim, RTL, land) via
      `MISSION_ITEM_INT` frame/command fields.
- [x] **Upload** — hand-rolled `MISSION_COUNT` → `MISSION_REQUEST_INT` →
      `MISSION_ITEM_INT` → `MISSION_ACK` handshake (out-of-order requests,
      re-request, timeout, NAK decode). The most error-prone protocol; heaviest
      test coverage, and it routes through SIL-rehearsal.
- [x] **Download / read back** current mission — `MISSION_REQUEST_LIST`.
- [x] Live progress: highlight current item, distance-to-next —
      `MISSION_CURRENT`, `MISSION_ITEM_REACHED`. (Setpoint trail already exists.)
- [x] Edit mid-flight & re-upload without full restart; set-current item.
- [x] Later: geofence + rally points (`MAV_MISSION_TYPE_FENCE` / `_RALLY`).
- [x] **Mission files in PX4's format** — Open / Save a QGroundControl `.plan`
      (mission + geofence + rally) from the Mission panel
      (`console/src/lib/planFile.ts`). The same file QGC edits, a real aircraft
      flies and AircraftSim reads from its `missions/`. Strict on open: survey /
      complex items, terrain-relative legs and non-PX4 plans are refused with a
      reason, never partially loaded.

## Phase 5 — Configurable display

"Seeing data and adjusting what's shown." Pure viewer-side, no control stakes.
The solar/power/MPPT dashboard already exists; this generalizes the rest.

- [x] Add/remove/reorder HUD panels & fields (`components/flight/Hud.tsx` + store).
- [x] Chart any telemetry field, not a fixed set — generalize the `series()`
      sparkline helper over the whole frame.
- [x] On-demand stream control: turn MAVLink messages on/off and set rate from
      the UI — generalize the existing `SET_MESSAGE_INTERVAL` TX.
- [~] ~~Multi-plot, time-window select, pause-and-scrub~~ — **dropped.** This is
      Guppi's viewer rebuilt worse; see the scope boundary below. The cockpit
      keeps a fixed set of flight instruments so it stays fully useful with
      Guppi unreachable, and stops there.
- [~] ~~Layout presets (flight-test / power-debug / mission view)~~ — **dropped**,
      same reason. Show/hide/reorder and the per-field chart toggle stay; they
      are persisted per viewer in localStorage.

---

## Phase 6 — hosted viewer (commandant.guppidev.com)

Public, read-only visibility into a live flight. Flight **history** is Guppi's,
not Commandant's: Guppi is the data plane and already has the viewer for it, so
this phase deliberately ships no replay, no flight index and no archive UI.

- [x] `packages/relay` — outbound-only websocket relay; token to publish, open to
      watch; retains current state for instant page loads; tells viewers when the
      hub vanishes. Read-only by construction (viewer sockets are never read).
- [x] `gs --relay` — outbound publisher, 5 Hz, latest-wins queue, jittered
      reconnect. Cannot block the 25 Hz loop or grow unbounded.
- [x] Console `NEXT_PUBLIC_MODE=view` — relay endpoint, no command bar, no
      authoring, no param writes, and a transmit chokepoint that refuses to send.
- [x] **Deployed.** Relay on Fly (`commandant-relay.fly.dev`, token as a secret,
      one always-on machine); console on Vercel from the root `vercel.json`.
      Verified end to end over the public internet, including that an anonymous
      publish is refused and a viewer's `arm` reaches nothing. See
      [`hosting.md`](hosting.md).
- [ ] **DNS.** `commandant.guppidev.com` is attached to the Vercel project and
      needs one A record (`commandant` → `76.76.21.21`) at Namecheap. Note
      `guppi.com` is not ours — registered 1999, GoDaddy — hence `guppidev.com`.
- [ ] Guppi egress from the hub, so flights land in Guppi's store and viewer.

**Found while deploying** (would have bitten the hub too, not just the host):
`cesium` had a caret range and had resolved to 1.146, whose wasm-bindgen glue the
production minifier rewrites into a template literal with octal escapes. The
bundle then fails to parse and the page never mounts. Dev builds are unminified,
so only a real deployment surfaced it. Cesium is pinned to 1.128.0 and
`@zip.js/zip.js` held on 2.7.73; every build now runs `node --check` over all
emitted chunks. Do not widen either pin without loading a production build in a
browser.

## Known issue — PX4 SITL stalls on long flights (open)

Observed three times in one afternoon, at roughly 1 h, 2.5 h and 41 min. PX4
logs `ERROR [simulator_mavlink] poll timeout` once and its simulated clock never
advances again. Nothing crashes; both PX4 and the JSBSim bridge spin at full CPU,
so process-level health checks report healthy while the aircraft is frozen.

Mitigations applied (AircraftSim): the container CPU cap was raised from 2 to 4,
and the bridge's `enable_lockstep` can now be turned off per rig so the bridge
never blocks on PX4. **Neither is a cure** — the 41-minute freeze happened with
lockstep already disabled, because `px4_sitl_default` is still compiled with
`ENABLE_LOCKSTEP_SCHEDULER=yes` and PX4's clock still comes from sensor
timestamps. A real fix means rebuilding PX4 without the lockstep scheduler.

What Commandant contributes, and why this is in *this* roadmap: gs now reports
the failure instead of hiding it. Link health is attributed per source, so the
sim's JSON feed can no longer vouch for a dead autopilot, and every frame carries
`dataAgeMs`. The console shows a red `stale Ns` badge past 3 s. Before that fix
the console reported `alive` for an hour while redrawing one frozen position.

## Fifth pass — measured against real PX4, not against our own stand-in

Everything before this was validated against `packages/gs/scripts/radio_soak.py`'s
stand-in autopilot, which implements the protocol as we understand it — so it
could only ever confirm our own reading. `packages/gs/scripts/px4_sitl.sh`
builds the actual firmware (no simulator: `PX4_SIM_MODEL=none` boots it with no
airframe and a complete MAVLink stack). Four faults surfaced within an hour, all
of them invisible to the stand-in by construction.

**Chunked status messages were never reassembled.** STATUSTEXT holds 50
characters; longer messages arrive as several sharing an `id`, numbered by
`chunk_seq`. Measured: refusing to arm sends `id=15 chunk_seq=0 "Arming denied:
Resolve system health failures firs"` and `chunk_seq=1 "t"`. The operator saw
the reason a command was refused broken mid-word across two log lines — and the
longest messages are exactly the ones that explain a refusal.

**Stream requests never backed off.** gs re-asked for any stream it had not seen
on every heartbeat. Real PX4 *accepts* and then sends nothing when the vehicle
has no such data — 66 COMMAND_ACKs in 25 s, all ACCEPTED, for three streams that
never came. On a 57600 half-duplex radio: 201 B/s, 5.8% of air time,
permanently. Now backs off to once a minute: 12 ACKs in 25 s, 3.3 B/s.

**Reboot detection required a position.** The uptime clock was read from
`GLOBAL_POSITION_INT` alone. Measured on a vehicle with no position estimate:
22 `SYSTEM_TIME` and **zero** `GLOBAL_POSITION_INT` in 25 s. So on a bench,
indoors, on a HITL rig, or before GPS lock, a reboot went undetected — the one
event that invalidates every cached parameter. `SYSTEM_TIME` now feeds the same
discriminator; verified by restarting real PX4 under a running gs.

**Parameter writes vanished on a type mismatch.** PX4 silently ignores a
PARAM_SET whose type does not match: no refusal, no ack. gs retried, timed out
and reported `timeout`, pointing the operator at the radio. gs now remembers
each name's type from the PARAM_VALUEs it already forwards.

Much of the link was being decoded and discarded — `HIGHRES_IMU`,
`ATTITUDE_QUATERNION` and `ODOMETRY` are ~3480 of 8579 messages in 30 s
(10.9 kB/s, 39 MB/hour). gs now asks PX4 to stop sending them on its channel.
Measured on a quiet machine with a fresh PX4 for each run: **286 → 168 msg/s,
3.41% → 1.14% of a core** (an estimated 17.1% → 5.7% of a Pi 4's).

`LOCAL_POSITION_NED` is deliberately NOT trimmed, though gs reads it no more
than the others: this aircraft's own `px4-rc.mavlink` carries
`mavlink stream -r 50 -s LOCAL_POSITION_NED -u $udp_gcs_port_local` and nobody
now remembers what consumes it. `SET_MESSAGE_INTERVAL` is scoped to the
CHANNEL, not to the client that asked, so trimming it would silently remove it
for every other tool on that link. The CPU it costs is measured and bounded;
what the trim would break is not.

Two properties of the trim worth knowing: it is **sticky** (PX4 holds a
channel's stream settings until the vehicle reboots, so `--keep-all-streams`
does not restore them on a running autopilot), and AircraftSim is unaffected
because it attaches to the **offboard** link on 14540 while gs uses the GCS
link.

Pointing a real browser at real PX4 then found the worst one. With 720
parameters instead of the stand-in's 400, the table came up holding **121** of
them — on another run 361 — while gs reported `done, 720 of 720` and the editor
showed no error at all. `refreshParams()` cleared the table at the moment it
*sent* the request, and gs dedupes a refresh while a walk is already running, so
the table kept only whatever arrived after the clear. For a table you consult
before flying, that is the worst available failure. After the fix: 721 in 706 ms.

### Also closed this pass

- **No flight log.** gs decoded every frame and dropped it, so a field anomaly
  was unreproducible. Now a standard `.tlog` (8-byte big-endian microseconds +
  the raw frame) that pymavlink, MAVExplorer and QGC read directly, written off
  the link thread behind a bounded queue, rotated and capped. Measured over 15
  minutes of real PX4: 131,154 records, none dropped, 24 MB/hour.
- **No authentication on the gs WebSocket.** gs binds `0.0.0.0` and the hub runs
  an open WiFi on a flight line, so anyone in range could claim authority and
  arm the aircraft. Command authority now takes a token, gated at the claim —
  the only door to authority. Telemetry stays open, because watching the
  aircraft is what the hub is for.
- **A blank globe with no internet.** Imagery (ArcGIS) and terrain (Ion) are
  fetched over the WAN an isolated hub does not have, and neither promise had a
  `.catch`. The console now says so, and says that the aircraft, mission and
  geofence are still drawn to scale.

### Sixth pass — the first flight Commandant watched, and why a mission is refused

Against the real rig (mojave-px4 v1.16.2 + JSBSim in Docker): a mission
uploaded from Commandant was flown (11 m / 17 m / 1 m from three waypoints), a
geofence accepted, 955 parameters read in 0.8 s mid-flight, the whole flight
recorded and replayed. Four faults fixed (`ESTIMATOR_STATUS`, stream re-request
after a reboot, the readiness chip's "unchecked" state, link-loss logging).

**Why a mission is refused, and why Commandant could not say.** PX4 reports
feasibility failures through the **events protocol** (EVENT, id 410), decoded
against metadata the firmware build generates. The legacy STATUSTEXT is sent too
— except when it is dropped inside PX4, which is exactly what happened to
"Mission rejected: Landing waypoint/pattern required" (`MIS_TKO_LAND_REQ = 2`
from `rc.fw_defaults`). gs now decodes events with PX4's own vendored libevents
parser (`--events-meta`, autodetected from a `mojave-px4` sibling). Replaying the
recording: the dropped reason, the mode refusal with its argument rendered, and
`Landing aborted: terrain measurement not found` — the explanation for the
return to loiter — all reach the console. Replay also now streams instead of
pre-parsing: 4.2 s to the first frame on a 470k-record flight, was 301 s.



- Nothing has flown. The firmware rig has no simulator, so there is no position,
  no arming and no mission execution — `day_in_the_life.py --attach auto --net`
  against a HITL rig or an airframe remains the unclosed gap.
- The hub has never been provisioned on real hardware.
- Phase 3 (SIL rehearsal gateway).
- The flight log records MAVLink only; the JSON ingest path is not captured.

## Deferred (post-MVP)

- Flight log download & playback / scrub — `LOG_REQUEST_*`.
- Telemetry recording to disk + replay into the same UI.
- Multi-vehicle (bridge currently assumes a single sysid).
- Video feed panel.

## Open decisions

- ~~Daemon repo location~~ — **resolved**: monorepo in Commandant,
  `packages/gs` (Python) + `packages/console` (UI). Rehearsal imports the sim.
- PX4 param metadata: bundle `parameters.json` now, or value-only first.

## Key files

UI paths are under `packages/console/`; the daemon lives in `packages/gs/`.

| Concern | File |
|---|---|
| The daemon (replaced the RX-only bridge that lived in Next) | `packages/gs/src/gs/bridge.py` |
| Reuse: existing pymavlink link (arm/mode/takeoff/battery) | `../AircraftSim/packages/sim/src/aircraftsim/px4/mavlink_io.py` |
| WS client → store (repoint at the daemon) | `src/services/telemetry.ts` |
| Telemetry state | `src/stores/aircraft.store.ts` |
| Frame type | `src/types/app.d.ts` |
| HUD / instruments | `src/components/flight/Hud.tsx` (geometry in `src/lib/hud.ts`), `TelemetryStrip.tsx`, `HealthStrip.tsx` |
| Globe scene (waypoints go here) | `src/components/flight/Aircraft.tsx`, `src/components/Globe.tsx` |
| Airframe config (→ live param editor) | `src/app/api/airframe/route.ts` |
| Ports / endpoints | `src/lib/envs.ts` |
