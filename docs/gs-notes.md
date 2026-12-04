# gs: why the code is the way it is

The reasoning, measurements and failures behind `packages/gs`, moved out of the
source on 2026-12-04 so the code keeps one line of why. Each entry is filed
under the constant, function or line it sat on in `bridge.py`, `flightlog.py`
or `relay.py` (names as they were then; a few have since merged, e.g.
`_owe_late_acks` into `_service_commands`, `_note_refusal` beside
`_emit_statustext`). Text is verbatim from the comments and docstrings.

## bridge.py

### module

MAVLink + JSON -> WebSocket telemetry bridge (Phase 0).

Faithful Python/pymavlink port of the TypeScript bridge that previously ran
inside the Next server (console/src/lib/bridge/bridge.ts). Browsers can't open
raw UDP, so this attaches to PX4's GCS MAVLink stream (via mavlink-router) and
re-serves a decoded JSON telemetry frame over a WebSocket the Cesium UI reads.
It is blind to whether PX4 is driven by the sim or a real airframe -- that is
what makes "sim == real aircraft" hold.

    PX4 ──MAVLink/UDP──► [gs] ──JSON/WS:8790──► console (Cesium)
         flightlink JSON/UDP:14555 ─┘  (the sim's power model and scene: FEED_KEYS)

The emitted frame shape is identical to the old bridge so the console needs no
change beyond no longer starting its own in-process bridge.

### validate_fence_plan

Check a FENCE plan and return it with `vertexCount` derived by gs.

`param1` on a fence vertex is, per MAVLink, how many vertices PX4 should
read as belonging to *this* polygon; consecutive same-kind vertices are one
shape, so a flat list can carry several. That makes the count structural,
not decorative: get it wrong and PX4 mis-slices the whole fence.

gs used to take it from the client and forward whatever arrived. Measured on
the pre-fix code, every one of these was accepted and acked `accepted`:
a 2-vertex "polygon" (param1=[2,2]), a 1-vertex one, a client claiming 7 for
3 vertices, a client omitting the count entirely (param1=[0,0,0], i.e. "this
polygon has no vertices"), and a circle of radius 0. In each case the
operator is told they have a geofence when they do not -- and the whole
point of a fence is that it is there when something else has already gone
wrong, so `accepted` has to mean it.

gs is the authority on the wire: it serves the console and anything else
that ever speaks this protocol, so it cannot depend on a client computing
this correctly. The count is therefore DERIVED here. A client that supplied
a different number is refused rather than silently corrected -- if the two
ends disagree about what the fence is, uploading either answer without
saying so is its own failure.

### plan_difference

Why the plan read back is not the plan that was sent, or None when it is.

Compared as console items (kind, position, altitude, every kind-specific
param), at the wire's precision: lat/lon are 1e-7 deg integers, the rest
float32. An accepted upload says PX4 took the transfer; only this says the
aircraft holds what the operator sent.

### mppt_frame

One MPPT as flat frame keys, `mppt<slot><suffix>`.

A slot is the MPPT's position in the DECLARED list (`--mppts`), so the same
MPPT is the same slot on every run, whichever speaks first, is missing or
is added later. Slots used to be positions among the nodes heard so far, in
ascending id: a lower id speaking late moved every other MPPT's readings to
another slot mid-flight. Each slot is its own age group (`mppt<slot>`): one
MPPT going quiet must not be hidden by the other still talking.

### param_echo_matches

Is a PARAM_VALUE echo the value we set?

PX4 stores a float param as float32, so compare there and not at a fixed
1e-4: 25000.1 comes back as 25000.0996 (a false "rejected"), and a gain of
1e-4 "matched" a stale echo of 5e-5 (a false "set"). Equal as float32, or
within a few float32 ulps of each other, is the vehicle's own value.

### json_value_ok

Is `v` a believable value for feed key `key`? Every value is a number
but `armed` (a bool) and `mode` (a short string), which only a feed that is
the vehicle sends (FEED_VEHICLE_KEYS).

Deliberately strict about type: `bool` is a subclass of `int` in Python, so
a numeric key must reject `True` explicitly or `{"alt": true}` becomes an
altitude of 1 m.

### _mono_ms

MONOTONIC ms. For every duration: link health, retries, timeouts, TTLs.

The field hub is a Raspberry Pi with no RTC. It boots with a stale or zero
clock and then steps -- by hours, or by decades -- the moment it gets NTP, a
GPS fix, or the operator sets the date. That is not an edge case on a hub;
it is what every cold boot without a network does.

Computing a duration from the wall clock then goes wrong in both directions,
and the backward one is unsafe. MEASURED on the pre-fix code, with a frame
that had just arrived: a 1 h backward step produced
`linkState="alive", dataAgeMs=-3600000` -- gs telling the console the
aircraft is live, and continuing to say so for an hour, which is precisely
the "stale aircraft shown as live" failure this daemon is built to prevent.
A forward step is merely loud: the link goes `lost` and every in-flight
command, param set and mission handshake expires in the same tick.

time.monotonic() cannot step and cannot go backward, so every comparison
below is against elapsed real time regardless of what the clock does.

Measured from daemon start rather than raw, for two reasons. It makes the
value a readable uptime (the `upMs` a client sees). And `0` is the "never
saw any traffic" sentinel for last_mav_at / last_json_at, while a raw
time.monotonic() is since-BOOT on Linux -- on a hub whose systemd unit
starts gs at boot that is a single-digit number of seconds, uncomfortably
close to the sentinel. The origin offset guarantees the two can never
collide, and that a `0` watermark still reads as "long ago" -- see
_MONO_ORIGIN_MS, which is a bug this function caused before it had one.

### _drain

Everything waiting in `q` now, without blocking.

The mav loop drains four of these once per received message, and they are
almost always empty. `get_nowait` on an empty queue takes the mutex and
raises; peeking at the underlying deque first does neither. MEASURED on a
recorded HITL flight (450 msg/s): 1250 -> 150 ns per empty drain, and the
loop's own cost per message 6.1 -> 3.8 us of thread CPU. The peek is
unlocked, which is safe here: an item put a moment later is picked up on
the next pass, one message or at most 0.5 s away.

### Bridge._on_reopen

Reset the per-link state a reopen invalidates (H5).

`_vehicle` locks onto the first autopilot heartbeat and is never
released on a live link -- that is what keeps a companion computer from
overwriting vehicle state. Across a reopen it is a trap: unplug the USB
autopilot, attach the radio to an aircraft with a different MAV_SYS_ID,
and the `src != self._vehicle` guard silently drops every message from
it. The console shows `connecting` forever with a perfectly healthy
radio, and commands keep going to a sysid that is not there. A reopened
link is a new link, so it starts with nothing locked.

`_last_pos_boot_ms` goes with it: the new vehicle's uptime clock is
unrelated to the old one's, and a lower value would be rejected as a
reordered frame.

### Bridge._open_with_retry

Open the DECLARED endpoint, retrying with backoff: the same one every
time, first open and reopen alike. A serial device that is not plugged
in yet, or a TCP peer that is not up, must not kill the daemon; a
serial port another process holds is not opened at all (endpoint.py),
and consoles are told why the link is down.

### Bridge._record_sends

Log what gs transmits, and count the writes that failed, by wrapping
the one place it leaves. pymavlink's serial write returns -1 rather
than raising (see SERIAL_WRITE_TIMEOUT_S); the mav loop reads the count.

Every send helper in pymavlink -- command_long_send, param_set_send,
mission_item_int_send -- ends at `conn.write`, so wrapping that covers
all of them and cannot be forgotten when a new one is added. Wrapping
each call site instead would have been a list to keep in step with the
code, and that list is wrong the first time somebody adds a message.

Commands are the half of a debrief that says what the OPERATOR did; a
log of only what arrived answers "what did the aircraft do" and leaves
"what were we asking it to do" to memory.

### Bridge._service_heartbeat

Mav-thread: announce ourselves to PX4 as a ground station, 1 Hz.

This is not cosmetic. Without it PX4's commander never sees a data link
at all (see GCS_HEARTBEAT_MS) and will run the datalink-loss failsafe
mid-flight with a perfectly healthy radio. We declare MAV_TYPE_GCS with
MAV_AUTOPILOT_INVALID -- the same identity QGC uses, and the identity
our own _on_mav ignores, so a second gs on the link can never be
mistaken for the vehicle.

### Bridge._drop_slow_clients

Close any console whose unsent backlog is running away.

`websockets.broadcast` is deliberately NOT flow-controlled -- from its
own docs, it "pushes the message synchronously to all connections even
if their write buffers are overflowing... messages will pile up in its
write buffer until the connection times out". That is the right
primitive here (one serialisation, no awaiting, so no console can delay
another or the 25 Hz tick), but it makes the backlog OUR memory, in the
flight-critical process, on a Pi. The relay had exactly this defect and
was given a guard; the hub, which matters more, had none -- three
broadcast sites and no write-buffer check anywhere in this file.

The 5 s ping/5 s timeout usually reclaims a vanished console first, so
this is the backstop for a socket that answers pings while its data path
is wedged. The threshold is deliberately well past what the ping cycle
allows (~10 s of 25 Hz telemetry) so that a console which is merely
briefly behind is not disconnected -- dropping one costs the operator
their command authority until they reconnect, which is its own hazard.

### Bridge.clamp_stream_hz

Cap a requested stream rate to the link's budget, visibly.

An operator picking a rate in the UI cannot know the link's budget, so a
50 Hz request off a phone would saturate a telemetry radio and drop the
commands it is competing with. Capping is announced on the statustext
channel rather than applied in silence, because a rate that was quietly
changed is indistinguishable from one the autopilot refused.

Both stream paths call this -- the tracked `set_message_interval`
command and the legacy unacked `{type:"stream"}` message -- so the
budget cannot be escaped by choosing the older spelling.

### Bridge._abandon_in_flight

Fail every in-flight handshake with `reason`, and say what was lost.

Shared by the two events that invalidate everything addressed to the
thing on the other end: a vehicle reboot, and a link reopen. It was
written for the reboot path only, and `_on_reopen` -- which can be
handing the link to a DIFFERENT airframe -- did not call it, so an arm
pressed just before a radio drop was retransmitted on the new link to
whatever answered there. See _on_reopen.

Must not be called with `self._lock` held: reporting transmits.

### Bridge._refuse_queued_writes

Answer every WRITE still waiting in a queue with `reason`, unsent.

The queues are drained only while a link is open: with the radio
unplugged the mav thread sits in _open_with_retry, and what a console
sent meanwhile waited here for as long as the outage lasted and went
out the moment a link came up -- an arm pressed at a dead link, carried
out minutes later, on whichever aircraft answered. _abandon_in_flight
covers what had been admitted; this is the same rule for what had not.

Reads (a param refresh, a plan pull) stay queued: late, they are
harmless, and a console asks for both as it connects.

### Bridge._on_vehicle_reboot

The vehicle restarted. Abandon everything addressed to the instance
that is gone, and say so.

Every in-flight handshake was a conversation with a process that no
longer exists: the autopilot will not answer a PARAM_SET it never
received, or ask for the next item of an upload it has forgotten. Left
alone they each sit until their own timeout and then report `timeout`,
which tells the operator the link is bad when the truth is that the
vehicle rebooted -- a much more useful thing to know, and a different
action.

Clients also hold state a reboot invalidates. Params are the dangerous
one: PX4 reverts anything that was not saved, so a console that keeps
showing the pre-reboot values will show an edit as applied when the
vehicle has dropped it. gs holds no param cache of its own, so this is
broadcast rather than handled here.

### Bridge._service_param_paced

Walk the param indices at a rate the link can spare.

The alternative, PARAM_REQUEST_LIST, hands the pacing to the autopilot,
which sends as fast as the link allows and starves everything else --
including the COMMAND_ACK for an arm the operator just pressed. Here gs
issues the reads, so the rate is ours to choose.

### Bridge._request_message

Ask the vehicle to stream a message, with a backoff that matters.

The caller re-asks on every heartbeat for anything it has not seen, and
this was throttled to once a second per message with no backoff and no
end. That is fine when the stream eventually arrives, which is what the
stand-in autopilot always did. Real PX4 ACCEPTS the request and then
sends nothing, forever, whenever the vehicle has no such data -- no
airspeed sensor means no WIND_COV, no configured actuators means no
ACTUATOR_OUTPUT_STATUS, no active setpoint means no POSITION_TARGET.
MEASURED against real PX4: 66 COMMAND_ACKs in 25 s, all ACCEPTED, for
three streams that never came.

On a 57600 radio that standing conversation costs 135 B/s up and 66 B/s
down -- 5.8% of a half-duplex link's air time, permanently, to re-ask a
question that was answered the first time. Backing off to a minute
makes it 1/60th of that while still recovering from a genuinely lost
request. The watermarks reset on a link reopen and on a vehicle lock,
so a reboot or a swapped radio starts asking promptly again.

### Bridge._note_boot_ms

Fold the vehicle's uptime clock forward. Returns False if this frame
is a reordered straggler the caller should ignore.

Lifted out of the GLOBAL_POSITION_INT handler without changing a line of
its reasoning, because that was the ONLY message feeding it -- and real
PX4 does not always send it. MEASURED against the firmware with no
position estimate: 22 SYSTEM_TIME and ZERO GLOBAL_POSITION_INT in 25
seconds. A vehicle on the bench, indoors, on a HITL rig, or simply
before GPS lock therefore had NO reboot detection at all -- and a reboot
is the event that invalidates every cached parameter, which is the whole
reason gs announces it. SYSTEM_TIME carries the same clock at 1 Hz and
PX4 sends it unconditionally, so it feeds this too.

### Bridge._on_statustext

Reassemble PX4's chunked status messages.

MAVLink 2 STATUSTEXT carries 50 characters. Anything longer is split
across several messages sharing an `id`, numbered by `chunk_seq`, and
the receiver is expected to join them. gs ignored both fields, so the
most important messages the autopilot sends -- the long ones, which are
the ones that explain a refusal -- reached the operator broken mid-word
across two log lines. MEASURED against real PX4: declining to arm sends
id=15 chunk_seq=0 "Arming denied: Resolve system health failures firs"
and id=15 chunk_seq=1 "t". The stand-in autopilot only ever sent short
strings, so five passes of testing could not see this.

id == 0 means "not chunked" and is the common case, so it costs nothing.

On a radio, chunks get lost and reordered, which decides the rest:
- chunks are held by seq and joined in order, so a reordered pair is
  still correct;
- a run is flushed on its terminating chunk (a NUL, or short of the full
  50 characters), which is how the sender marks the end;
- and a run with a hole in it is flushed anyway once it goes quiet,
  marked with an ellipsis. A dropped middle chunk must not swallow the
  whole message: a partial refusal reason beats silence, as long as the
  operator can see it is partial.

### Bridge._battery_bus

The bus's three numbers from the batteries PX4 is reporting now.
Called with the lock held, on every BATTERY_STATUS and every drop.

Real packs are the bus: mean voltage, summed current, mean remaining.
Once this vehicle has reported a real pack the source is "packs" and
does not go back, whatever goes quiet: with no real pack measuring, the
three are blank and gs says so. PX4's battery instance 0 is shown only
on a vehicle that has never reported a real pack.

### Bridge._trim_stream

Ask the vehicle to stop sending a message gs never reads.

Triggered by RECEIVING one, which makes it self-limiting and
self-healing: if PX4 honours the request the message stops arriving and
we stop asking, and if the vehicle reboots onto its defaults the next
one that arrives asks again. Backs off the same way _request_message
does, so a firmware that ignores the request costs a message a minute
rather than one per arrival.

The flight log loses these messages, which is the real cost. PX4's own
onboard ulog keeps far more than this ever would, and on the radio link
this is written for they would not have been sent at all.

### Bridge._apply_json

Fold one JSON feed frame into `latest`: the keys the feed owns
(FEED_KEYS), checked, and nothing else.

Lifted out of the socket loop so that replaying a recorded flight uses
exactly this rule rather than a second copy that would drift from it.

### Bridge.status

A snapshot of what this daemon currently believes.

Deliberately derived, not accumulated: nothing here is a counter kept
for the sake of this message, so asking costs nothing and the answer
cannot drift from the behaviour it describes.

### Bridge.run_replay

Serve a recorded flight to the console instead of a live link.

No MAVLink or JSON socket is opened at all: there is nothing to talk to,
and a replay that bound the live ports would collide with the daemon
actually flying the aircraft.

### `os.environ.setdefault("MAVLINK20", "1")`

PX4 speaks MAVLink 2; ACTUATOR_OUTPUT_STATUS (375), WIND_COV (231) and other
v2-only messages are absent from pymavlink's default v1.0 dialect.

Setting MAVLINK20 only works if nothing has imported mavutil yet, because
mavutil binds `mavutil.mavlink` to a dialect module at ITS import time. Any
consumer that imports pymavlink before gs -- the rehearsal gateway pulling in
AircraftSim, a test module, an interactive session -- silently leaves us on
the v1 dialect, and then every v2-only message vanishes: the actuator PWMs,
the EKF wind estimate. Nothing errors; the fields are simply never populated,
which is the hardest kind of failure to attribute. So: set the flag, then
rebind the dialect explicitly, which is order-independent.

### BOOT_MS_WRAP

time_boot_ms is uint32 MILLISECONDS, so the vehicle's uptime counter wraps at
49.7 days. For a solar aircraft meant to stay up for days to weeks that is a
flight event, not a theoretical one -- and at the wrap the counter jumps from
~2^32 to near zero, which is indistinguishable from a reboot unless the
previous value is taken into account. Calling it a reboot would abandon every
in-flight handshake and tell the console to throw away its param cache, with a
warning saying the aircraft restarted, 49.7 days into a healthy flight.

### BOOT_REBOOT_RATIO

A backward uptime jump is either a REORDERED frame or a REBOOT, and the old
rule -- "a gap of at least REBOOT_GAP_MS is a reboot, anything smaller is a
reorder" -- gets it wrong whenever the vehicle reboots within 5 s of its last
report. MEASURED: up 1.6 s and restarting at 0.2 s gives a 1.4 s gap, so every
post-reboot frame is dropped as reordered, `_last_pos_boot_ms` never advances,
and the position freezes PERMANENTLY while heartbeats keep linkState green --
the stale-aircraft-shown-as-live failure again. It takes a bench power-cycle or
a HITL restart to hit, which is to say it happens constantly.

Below REBOOT_GAP_MS the two are told apart by two further signals, because one
frame is not enough to decide:
  * a reorder moves the clock back by a fraction of the uptime (frames in
    flight), while a reboot takes it back to near zero -- so a candidate must
    have lost more than half of it;
  * a reorder is a blip in an otherwise ascending stream, while after a reboot
    the stream ASCENDS FROM THE NEW LOW VALUE. So a candidate is dropped and
    remembered, and confirmed only when the next frame continues from it.

### BOOT_REBOOT_MIN_UPTIME_MS

...and the vehicle must have been up at least this long for a backward jump to
be a reboot candidate at all.

Without this the discriminator is far too permissive in the first seconds of a
vehicle's life, because every test it applies is trivially satisfied there:
200 ms against 600 ms "loses more than half the uptime", and any later frame
"ascends from the suspect". So ordinary jitter -- two interleaved clocks, or
UDP frames arriving out of order on loopback -- reads as a reboot. MEASURED in
the browser end-to-end test: reboots declared at uptimes 200, 400 and 600 ms,
immediately after the vehicle locked, which then tripped the shared-sysid storm
warning and left the console believing it did not know the vehicle's mission.

Below the floor the frame is simply dropped as a reorder, which costs nothing:
a vehicle that really did restart two seconds in has nothing worth
invalidating yet, and `_last_pos_boot_ms` catches up on the next frame either
way.

### POS_PEERS_MAX

A vehicle cannot reboot repeatedly in a few seconds, so a RUN of reboot
conclusions is not a vehicle rebooting -- it is TWO SOURCES sharing a sysid,
each with its own uptime clock, and gs reading the alternation as a clock that
keeps restarting. MEASURED: two stand-ins at sysid 1 with both clocks
ascending produced 40 `vehicle_reboot` events from 80 frames and zero genuine
reboots. Each one aborts every in-flight command, param set and mission
handshake and tells the console to discard its parameter table, so at that rate
nothing completes and the console is unusable.

This happens for real: two flight controllers at the factory MAV_SYS_ID on one
bench, or mavlink-router merging two streams. It is a misconfiguration gs
cannot fix, and therefore one it has to NAME -- an operator can act on "two
vehicles are claiming sysid 1", and cannot act on a console that keeps
clearing itself.

### TARGET_STALE_MS

The commanded-path overlay (targetLat/Lon/Alt) is PX4's POSITION_TARGET_GLOBAL_INT
and nothing else (see FEED_KEYS). The sim's feed carried a target too, and the
two took turns on a 2 s timer: the feed projects the setpoint about ITS OWN
home (AircraftSim systems/flightlink.py) while the position on screen is PX4's
about PX4's origin, which put the orange path a constant 2310 m from the
aircraft whenever the feed had the turn.

### _AGE_GROUPS

`dataAgeMs` says how old the newest VEHICLE data is, which is the right answer
for "is the aircraft still talking". It is not the right answer for "is this
number still true", because the fields in a frame come from different messages
arriving at different rates -- and three of them are messages gs had to ASK
for, which a rebooted or reconfigured autopilot simply stops sending.

When a stream stops, its last value stays in `latest` and is re-broadcast in
every frame from then on, indistinguishable from a live reading. So an airspeed
sensor failure takes EKF2's wind estimate with it and the operator keeps being
shown the last wind the aircraft ever saw, as the current wind, indefinitely.
For an aircraft whose whole job is staying up on wind and sun, that is the
worst reading on the panel to be quietly wrong.

So each message group carries its own age. The groups are by MESSAGE, because
that is what actually stops: fields that arrive together go stale together.

### GPS_SATS_UNKNOWN

EXTENDED_SYS_STATE.landed_state, named. 0 (undefined) is absent, not a guess.
gs ignored this message although PX4 streams it on the GCS link, so neither gs
nor the console could say whether the aircraft was in the air: a rehearsal
that guessed from relative altitude read EKF drift on the runway as flight.

### LATE_ACK_WINDOW_MS

After a command times out its ACKs can still arrive (a saturated radio). For
this long they are owed echoes: never a verdict on the next command of that
number, and the first is told to the operator, whose console said "timeout"
about a vehicle that may well have acted.

### MODE_VERIFY_MS

A mode command's ACK is not its verdict. MEASURED against PX4 1.16 SITL:
DO_SET_MODE to AUTO.MISSION with an unflyable plan ACKs MAV_RESULT_ACCEPTED,
then commander says "Switching to Mission is currently not available" and the
vehicle stays in AUTO.LOITER -- while gs told the console "accepted". The
verdict is the mode the vehicle then reports. HEARTBEAT is 1 Hz on a fat pipe
and slower on a rate-capped radio, hence the margin.

### SERIAL_WRITE_TIMEOUT_S

A serial write with no timeout blocks until the peer reads. MEASURED on a pty
nobody reads: pymavlink's write (pyserial, write_timeout=None) stopped for
good after 15 heartbeats, freezing the mav thread -- no GCS heartbeat to PX4,
no telemetry, no reopen. 2 s is ~3x the time a 57600 radio takes to drain a
full 4 KiB tty buffer, so a write that waits that long is a stuck peer, not a
slow one. pymavlink turns the timeout into a -1 return; after a few in a row
the link is reopened like any other dead one.

### PARAM_GAP_READS

Gap reads per quiet sweep on a fat pipe (a radio takes the paced path). It was
20, and each sweep waits PARAM_GAP_QUIET_MS after its own replies, so the
refill ran at a fixed 13 params/s whatever the link. MEASURED against PX4
SITL with gs up before PX4 booted -- the field order, hub first -- PX4
answered the list with a fragment and the rest took 72 s instead of 0.8 s.

### PARAM_PACED_BELOW_BPS

A full PX4 param set is ~1000 values. PARAM_REQUEST_LIST makes the autopilot
send all of them as fast as the link will carry, which on localhost is free
and on a radio is the whole link for ten seconds. MEASURED on a 3.4 kB/s /
120 ms SiK link with a 400-param set: an `arm` issued one second into a
refresh took 3.02 s and came back ok=False -- it exhausted
CMD_MAX_TRIES x CMD_RETRY_MS and reported `timeout` while the link was
perfectly healthy. On localhost UDP the same sequence acks in 0.09 s, which is
why this never showed: the contention is invisible at 1 MB/s.

So on a narrow link gs does not ask for the flood. It walks the indices with
PARAM_REQUEST_READ at a rate it chooses, leaving the rest of the link for
flight. For 1000 params on that radio the trade is 10.7 s using 100 % of the
link (and commands failing) against 35.7 s using 30 % (and commands working),
which for a ground station is not a close call.

### PARAM_REFRESH_COOLDOWN_MS

How long a client that is NOT the commander must wait between full parameter
walks. A walk costs ~10 s of 30% of a 57600 link, which is fine occasionally
and is a standing tax if anyone may re-trigger it on completion. The commander
is exempt: after a vehicle reboot every parameter is stale and re-reading at
once is the right thing to do.

### PLAN_PULL_COOLDOWN_MS

The same tax, on the mission/fence/rally planes. All three share gs's single
`_mission` slot, and a pull holds it for up to MISSION_OP_TIMEOUT_MS *
MISSION_MAX_TRIES (~4.5 s) against a vehicle that does not answer -- so a
client looping pulls holds it permanently and the operator's geofence upload
is refused "busy" for as long as that lasts. Pulls were open to any client
with no commander gate and no cooldown, which is the same hole the parameter
walk above was given a cooldown for. The commander is exempt for the same
reason: re-reading the plan it just changed is the correct response.

### CLIENT_BACKLOG_MAX_BYTES

A console whose unsent backlog passes this is closed. See _drop_slow_clients:
`websockets.broadcast` has no backpressure, so the backlog is the daemon's
own memory. Well past the ~10 s of 25 Hz telemetry the 5 s ping cycle already
allows, because dropping a console costs the operator command authority.

### GCS_HEARTBEAT_MS

--- GCS heartbeat (H1) -----------------------------------------------------
PX4 decides whether a ground station is connected by RECEIVING heartbeats from
one: MavlinkReceiver::handle_message_heartbeat sets telemetry_status
.heartbeat_type_gcs, and commander's data_link_check() watches it. A GCS that
only listens is, to PX4, a GCS that was never there.

What follows from that, checked against the PX4 parameter metadata this repo
already bundles (console/public/px4-params.json) rather than assumed:
  COM_DL_LOSS_T  default 10   -- the threshold exists precisely for this
  NAV_DLL_ACT    default 0    -- "Disabled"
So on a STOCK airframe the consequence is the commander reporting the data
link lost while the operator sits there watching telemetry flow: wrong, and
visible, but not an automatic failsafe. Set NAV_DLL_ACT to any of its other
values (Hold / Return / Land / Terminate) -- which is a configuration a BVLOS
operator may well choose -- and the failsafe does run, on a healthy link.

Either way a GCS that never heartbeats is lying to the autopilot about its own
presence, and every real one (QGC, MAVProxy, MP) emits 1 Hz. So do we.

### SERIAL_GOODPUT_FRACTION

--- Link budget (H2) -------------------------------------------------------
On top of PX4's own GCS stream, gs asks for three messages PX4 does not send
by default. The rate used to be a hardcoded 25 Hz, which is free on localhost
UDP and ruinous on a radio: MEASURED, those three requests alone come to
6675 B/s, i.e. 133 % of a 57600 SiK link's usable goodput, before PX4's own
~1.2 kB/s stream. The link saturates and the radio drops frames -- and what
gets dropped is COMMAND_LONG and STATUSTEXT, the two things a GCS exists for.
So the rate is derived from what the transport can actually carry.

### _CDC_ACM_HINTS

A USB CDC-ACM device -- which is what a flight controller plugged into a
laptop is, on the bench and in HITL -- ignores the baud rate entirely. Line
coding is a no-op over USB: both ends accept whatever number is set and move
data at bus speed, megabytes per second.

Treating the number as real is not a small error. MEASURED on the pre-fix
code: `/dev/tty.usbmodem14201` (the macOS name) fell
through to the 57600 default and came out at 3456 B/s -- the same budget as a
SiK radio -- so gs asked for 1.9 Hz actuator output and switched the param
fetch to the paced walk. On the link where everything should be at full rate,
the bench and HITL sessions got radio behaviour.

The distinction is the device class, not the name's prefix: ttyACM/usbmodem
are CDC-ACM, while ttyUSB/usbserial are real UARTs behind an FTDI or CP210x
bridge, and ttyAMA/ttyS are the SoC's own UART -- which on a Pi hub is exactly
where the telemetry radio lives, so those must stay rate-limited.

### _TRIMMABLE

The extras gs asks for, by the type name a decoded message reports. Keyed by
name rather than by msg.get_msgId() so that anything shaped like a message
works here -- the id is a pymavlink implementation detail and the name is the
thing the rest of this file already dispatches on.
Messages real PX4 streams to a GCS by default that gs never reads, and that
nothing else is known to want. MEASURED against the firmware over a fat pipe,
quiet machine, a fresh PX4 for each run:
  off: 286 msg/s, 3.41% of a core here (an estimated 17.1% of a Pi 4's)
  on:  168 msg/s, 1.14%                                          (5.7%)
41% fewer messages, 67% less CPU, and ~10.9 kB/s of link.

NOTE the trim is STICKY: PX4 holds a channel's stream settings until the
vehicle reboots, so turning it back off with --keep-all-streams does not
restore the streams on an already-running autopilot. Measuring one setting
after the other without restarting PX4 in between reads as "no effect",
which cost a confused measurement before this was understood.
ATTITUDE_QUATERNION duplicates ATTITUDE, which gs does use; the other three
are estimator and IMU detail for a simulator or a companion computer, not for
a ground station.

Trimming them is per-CHANNEL in PX4, so it changes what OUR link carries and
nothing else: a companion on another channel keeps its streams. On a radio
PX4 is already pacing itself and these mostly will not appear; the case this
is for is USB and HITL, where bandwidth is free and the hub's CPU is not.

### `}`

LOCAL_POSITION_NED is NOT here, though gs reads it no more than the
others. This airframe's own px4-rc.mavlink carries a deliberate
  mavlink stream -r 50 -s LOCAL_POSITION_NED -u $udp_gcs_port_local
and nobody now remembers what consumes it. SET_MESSAGE_INTERVAL is scoped
to the CHANNEL, not to the client that asked, so switching it off would
switch it off for every other tool on that link as well -- silently, and
from inside a ground station that has no business deciding what else on
the network needs. The CPU this costs is a known quantity; what the trim
would break is not, and that asymmetry decides it.

### build_command: `if not (math.isfinite(lat) and math.isfinite(lon)):`

"Fly to here" with no here. An omitted or non-finite coordinate used to
go out as a NaN position: a fly-to command with no destination, sent to
an aircraft, for PX4 to interpret however it does. A missing altitude
is fine and means "keep the current one"; a missing POSITION is not.

### build_command: `raw_id = args.get("msgId")`

Stream control. The console speaks Hz, because that is the number an
operator picks; PX4 wants a period in microseconds, and -1 is how
"stop sending this" is spelled -- which is what a rate of 0 means.

This is a COMMAND, not a display preference, and that is the whole
point of it living here: routed through the normal command path it
gets retries, COMMAND_ACK matching and a timeout, so a rate PX4
refuses or does not support says so instead of vanishing.

### _INT_PTYPES

PX4 encodes integer params BYTE-WISE into PARAM_VALUE.param_value (the
MAV_PROTOCOL_CAPABILITY_PARAM_ENCODE_BYTEWISE convention): the int32's bytes are
memcpy'd into the float field. pymavlink hands us that float, so an INT32 of 1
arrives as 1.4e-45. Decode/encode through the bit pattern for integer types.

### mission_item_fields: `needs_position = kind not in ("rtl", "change_speed", "takeoff", "land"`

`float(item.get("lat") or 0.0)` was the whole of the coordinate handling,
so a missing, null or non-numeric lat/lon became 0/0 SILENTLY. build_command
refuses a reposition with no destination and a takeoff to alt <= 0 -- "the
last thing between a malformed request and an aircraft" -- but the mission
plane, which uploads many items at once, had neither check. A three-vertex
inclusion fence with no coordinates at all passed validate_fence_plan and
was uploaded as a fence at the null island; a rally point the same way, and
that is the position the aircraft diverts to. Beyond about +/-214 degrees
the int32 scaling overflows and the upload is reported as a radio
"timeout", blaming the link for a client-side fault, after MISSION_COUNT
has already gone out and left PX4 mid-transfer.
Which items MUST carry a position is a PX4 convention, not a blanket rule:
takeoff and land with lat/lon 0 mean "here", which is how a plan that
starts from wherever the aircraft happens to be is expressed, and RTL is
MAV_FRAME_MISSION and carries nothing. A waypoint, a loiter, a fence
vertex or a rally point at 0/0 is meaningless in every case, so those are
where a missing coordinate is a client bug rather than a convention.

### mission_item_fields: `if kind in _COMMAND_ONLY_KINDS:`

Frame by item class: command-only items (RTL) carry no position and MUST use
MAV_FRAME_MISSION or PX4 NAKs the whole mission as UNSUPPORTED (live-SITL
finding); fence vertices/circles are lat/lon-only (no alt) -> MAV_FRAME_GLOBAL;
everything else positional -> global relative-alt.

### PLAN_AUTO_QUIET_MS

--- The vehicle's plan, read without anyone asking ---------------------------
gs reads the mission when the vehicle arms, when PX4 says the mission changed
(MISSION_CURRENT's mission_id / total) and when another station finishes an
upload on a shared link, and hands it to every console as `vehicle_mission`.

PX4 serves ONE mission transfer at a time, and on a shared link (HITL: the
AircraftSim host uploads its plan and reads it back at start) gs sees PX4's
half of the other station's transfer. gs waits for that traffic to go quiet
before asking, so it never interleaves with a transfer that is not its own.

### OUTPUT_MAP_CHANNELS

The vehicle's own output map, read from its params rather than assumed: which
output channel carries which servo function (201 + k = Servo k+1), and which
surface each servo is (PX4 control_allocator CA_SV_CS<k>_TYPE). Fixed channel
positions read one airframe's wiring on every aircraft; on a HITL board they
decoded unmapped outputs (aileron pinned near -50 %). HIL_ACT_* is HITL's
simulated bank, PWM_MAIN_* the bank ACTUATOR_OUTPUT_STATUS reports otherwise.

### MPPT_ARRAY_NAME

The Packet Digital solar MPPTs. PX4 reads each one's mppt::Stream off DroneCAN
and sends it as the standard DEBUG_FLOAT_ARRAY, name "MPPT", array_id = the
MPPT's DroneCAN node id, at the 1 Hz the MPPT speaks (mojave-px4
src/modules/mavlink/streams/MPPT_STATUS.hpp, whose data[] layout this is).
data[0] is the layout version; the layout is append-only, so a newer one still
reads here and an older one (or another sender's "MPPT") is refused.

### FEED_KEYS

ONE OWNER PER FRAME KEY. A value an operator reads comes from one declared
source, always: either the vehicle's MAVLink, or the simulator's flightlink
JSON feed. This set is the whole table: the keys below are the feed's, and
every other key in the frame is MAVLink's (docs/ws-contract.md, "One owner per
key"). Nothing is arbitrated at run time. gs used to hand the battery and the
target from one source to the other on freshness timers, and all of flight
state to the feed until a vehicle was seen, so a number changed source with
nothing on screen saying so.

The feed owns exactly what MAVLink has no carrier for.

### `"windN", "windE", "windD",`

The sim's MODELLED wind (NED m/s, direction the air moves toward).

DO NOT DISPLAY THIS AS THE WIND. It is the environment model's intent, not
what the airframe experienced. MEASURED on a live flight: this feed said
6.21 m/s while PX4's EKF2, which only knows what the airframe actually
flew in, said 0.14 m/s. The wind the operator is shown comes from WIND_COV
and nowhere else; these are kept so the two can be COMPARED.

### VEHICLE_SOURCES

Keys a feed has sent that are MAVLink's. They are ignored, and gs says so once
per key per session (_apply_json), because a sender still writing them
believes it is driving a readout that it is not.
  battery: BATTERY_STATUS is what the vehicle itself believes and what flight
    uses. In simulation the simulator gives PX4 its modelled pack and PX4
    reports it like any battery (id 255, PX4_INSTANCE0_BATTERY_ID).
  target: POSITION_TARGET_GLOBAL_INT, the point PX4 is actually tracking.
  flight state: PX4's own estimate and mode. AircraftSim's feed never sent it.

WHO the vehicle is, is declared too: `--vehicle mavlink` or `--vehicle feed`
(VEHICLE_SOURCES), no default. With `feed` there is no autopilot at all (a
flight-dynamics-only rig): no MAVLink link is opened, and the flight state and
the battery (FEED_VEHICLE_KEYS, the second table) are the feed's. The frame
says which in `vehicleSource`, and the session line of the event log records
it. The target stays MAVLink's in both: only an autopilot tracks one.

### MAVLINK_OWNER

The MAVLink keys that two messages could carry, and the ONE that does. gs
used to switch between the two on freshness timers.
  heading, climb: VFR_HUD. PX4 fills them from attitude and the local
    vertical velocity, so they keep arriving with no global position (a
    bench, a GPS loss), where GLOBAL_POSITION_INT stops and its copies froze:
    a compass stuck at its first reading, the climb rate of the last fix.
    The cost is heading in whole degrees. Age group `airdata`.
  groundspeed: GLOBAL_POSITION_INT, with the velocity it is made from (vn,
    ve) and the track. Without a global position there is none, and it goes
    stale with the `position` age group. VFR_HUD's copy is not read.
  aileron, elevator, rudder: the outputs that fly the aircraft, by the
    vehicle's own SYS_HITL param (HITL_PARAM): set, HIL_ACTUATOR_CONTROLS (the
    commands the simulator flies; the board's PWM is then its real, idle
    outputs); clear, ACTUATOR_OUTPUT_STATUS. Until the param is read, neither.

### PX4_INSTANCE0_BATTERY_ID

BATTERY_STATUS.id of the battery that is not a pack on the CAN bus: PX4 sends
its instance - 1 (uint8), so 255 is PX4's battery instance 0, whatever feeds
it: a simulator's modelled pack, or a power module. gs cannot tell which, so
it is named for what it is (batterySource "px4_instance0"). Real packs are
their CAN node id - 1.

### _JSON_RANGES

The JSON feed is an UNAUTHENTICATED UDP socket. The command websocket has a
token because, as _serve says, the hub runs an open WiFi on a flight line and
anyone in range can reach it; this feed had no equivalent gate AND no type
check, so one packet could put `{"nested": [1,2,3]}` in the altitude field or
a 200 kB string in `mode` -- which then rode every 25 Hz telemetry frame to
every console (measured: a single packet took the frame from ~1 kB to 200 kB,
i.e. 5 MB/s per client). Values are now checked before they are believed.

What the feed owns includes the scene every console draws and the solar
figures, so these checks stand between a stray packet and the display.
Physically meaningful bounds. Anything outside is a bad sender, not a reading:
a mission upload of lat=500 already overflows int32 on the MAVLink side.

### `"sunEpochMs": (0.0, 4.1e12),`

An epoch in ms is ~1.8e12, past the 1e12 default bound, so the sim's sun
clock was refused on every frame of every HITL run on thror ("unusable
values for sunEpochMs ... Said once") and the console's globe fell back
to the hub's own clock: a run set at noon on the solstice drew whatever
time it was on the bench. 1970 to 2100.

### _ADDRESSED

Messages PX4 addresses to one sender. PX4 replies on the instance a request
came in on, so a link gs shares with another sender carries PX4's half of
that sender's conversation too. HITL is such a link: the JSBSim bridge
forwards the board's ONE USB instance to both the AircraftSim host (sysid
100) and gs; a radio fanned out by mavlink-router to gs and QGC is another.
(On SITL each has its own instance, and gs's tlog shows only its own
replies.) MEASURED on thror's HITL tlogs: 44
COMMAND_ACKs (21 "arm denied", 14 set-mode) and 11 complete mission uploads
with readback, all addressed to the host. gs matched them on command number
and mission type alone, so the host's verdict answered an operator's arm, and
gs answered the host's MISSION_REQUESTs during its own upload, interleaving
two plans into one transfer. Target 0 is a broadcast and stays ours.

### json_value_ok: `return False`

A JSON integer has no size limit and isfinite() converts to float
first: `{"alt": 1e400}` parses as inf, but `{"alt": 1000...0}` with
400 digits parses as an int and RAISED here, out of _apply_json and
out of the JSON thread, which then never read another packet.

### json_value_ok: `return True`

A NaN is a believable TYPE carrying no reading, which is a different
thing from a wrong type. Let it through and let dumps() render it as
null, which is the contract the console already reads (see
test_nan_from_json_feed_does_not_poison_frames). Rejecting it here
would drop the key entirely and turn "no reading" into "never seen".

### SIM_TRUTH_KEYS

A crew drilling against a sim is told what it would know in the air, and no
more. That comes by two channels:

  instruments -- what the aircraft's sensors measure and send. In the air
    there is no truth about the weather beyond them: a gust has to be found
    in PX4's wind estimate and the airspeed, a cloud in the solar power, a
    jammed surface in an output that runs to its stop while the attitude does
    not follow. So the sim's own values that no sensor on board measures
    (SIM_TRUTH_KEYS) are left out of a crew console's frames.
  eyes -- what someone standing outside sees: where the aircraft really is,
    whether it is day, whether cloud has come over (SCENE_KEYS). Every console
    gets these, and the console draws them in its 3D scene only, never as a
    reading: the ground view shows the aircraft flying on through a GPS loss
    that freezes the instruments.

The commander, who plants the faults, gets everything. Take a key out of
SIM_TRUTH_KEYS once the aircraft carries a sensor that sends it; both sets
are the sim's side channel (FEED_KEYS), never anything PX4 reports.

### _MONO_ORIGIN_MS

_mono_ms counts from this value rather than from 0, and the reason is a real
bug the monotonic switch introduced: `0` is the "never happened" sentinel for
every watermark in this file (_hb_at, a command's last_send_ms, _last_req_at,
_param_batch_at, a mission op's last). Under the old WALL clock `now - 0` was
~1.7e12 ms, so "never" always read as "long ago" and every
`now - last >= TIMEOUT` test fired. Measured from daemon start, `now - 0` is
just the uptime -- so for the first second of the daemon's life "never" reads
as "just now" and everything is SUPPRESSED: the first GCS heartbeat delayed,
a command queued at startup not transmitted, the stream requests skipped. An
origin longer than any timeout here restores the old meaning without
reintroducing the wall clock.

### Bridge.__init__: `self.json_host = json_host`

The JSON feed takes no token, so WHERE it listens is the only
access control it has. `--ws-host` existed for the command socket
and this had no equivalent, so it was pinned to every interface
with no way to narrow it; on a field hub's open WiFi that is the
whole flight line. Still 0.0.0.0 by default (the sim may be on
another machine), but 127.0.0.1 is now expressible.

### Bridge.__init__: `explicit = bool(events_meta or os.environ.get("GS_EVENTS_META"))`

Where the metadata came from. Only an operator's explicit choice
outranks the vehicle's own copy (_service_event_metadata); a file
found in a sibling checkout is a guess, and on a laptop with two
builds it guessed the SITL file for the 6X board.

### Bridge.__init__: `self.last_mav_at = 0`

Link freshness is tracked PER SOURCE, deliberately.

`last_mav_at` is the only thing that says the *vehicle* is alive, because
MAVLink is the flight link. `last_json_at` is the sim's supplementary
flightlink feed (power model, no PX4). Collapsing them into one timestamp
is how a live JSON feed reported `linkState:"alive"` for an hour while
PX4's MAVLink was dead and the console re-drew the same frozen position —
a GCS showing a stale aircraft as live, which is the worst failure it has.

### Bridge.__init__: `self._cmd_queue: queue.Queue[dict[str, Any]] = queue.Queue()`

--- command path --------------------------------------------------
All pymavlink I/O happens on the mav thread. The WS (asyncio) thread
hands commands off through this thread-safe queue; the mav thread owns
`_pending` (the in-flight COMMAND_ACK registry) exclusively.

### Bridge.__init__: `self._param_queue: queue.Queue[dict[str, Any]] = queue.Queue()`

--- param path (Phase 2) ------------------------------------------
Param requests (refresh/set) and fire-and-forget misc sends (stream
control) flow WS-thread -> mav-thread through these queues; all param
state below is mav-thread-owned.

### Bridge.__init__: `self._pos_peers: dict[str, int] = {}`

Where position frames arrive FROM, counted per peer. On a UDP or TCP
link pymavlink exposes the sender's address, and when two sources
share a sysid that address is the only thing that tells them apart --
so the storm report names them instead of asking the operator to go
looking. Bounded: a handful of peers on any real link, and a flood of
spoofed sources would be the finding, not a leak.

### Bridge.__init__: `self._mav_peer: str | None = None`

The peer the frame being folded arrived from, or None on a link that
has no such notion (serial). Set by the receive loop, read under the
lock by the folder; a plain attribute is enough since only the one
loop writes it and it is only ever a diagnostic.

### Bridge.__init__: `self._budget_pin = budget_bps`

What this transport can carry, and therefore what rate gs may ask PX4
for on its three extra streams. See link_budget_bps / budgeted_hz.
Usable goodput of the link, which sets the stream rates and the param
fetch strategy. Normally inferred from the endpoint -- but a UDP socket
says "fat pipe", and that is a lie exactly when mavlink-router (or any
other proxy) sits between gs and a telemetry radio: gs would then ask a
57600 link for 25 Hz streams and a PARAM_REQUEST_LIST flood. A pin is
the operator saying what is really downstream. It also survives a
reopen, which a derived value must not.

### Bridge._on_reopen: `aborted = (self._abandon_in_flight("link reopened")`

BEFORE releasing the lock, and before the lock is dropped below: every
in-flight handshake belonged to the link that just went away. This
used to be missing entirely, and the reopen docstring's own scenario
is what made it dangerous -- unplug the autopilot, attach the radio to
a different airframe, and an arm or a PARAM_SET still in `_pending`
was re-sent on the new link, addressed to TARGET_SYSTEM because the
sysid lock had just been dropped. The client was then told
accepted/timeout about an aircraft it never aimed at.

### Bridge._on_reopen: `self._forget_run()`

The track, the fence and mission read from the vehicle and the table of
position senders all describe the aircraft that was on the old link.
Kept, a console opened after the radio moved to another airframe was
handed the first one's track and fence as this one's.

### Bridge._on_reopen: `for group in [g for g in self._src_at if not g.startswith("pack")]:`

The packs are NOT forgotten here. A reopen is usually the same
aircraft back after a radio drop, and forgetting them re-announced
every pack as "heard for the first time" and lost a pack that had
gone silent or locked out during the outage. They go only when a
DIFFERENT sysid locks (_forget_packs, from _on_mav). Their ages
are kept with them: a pack's silence clock runs on link time.

### Bridge._mav_loop: `self.flight_log.write(msg.get_msgbuf(), msg.get_msgId())`

The raw frame, not a re-encode: a log is evidence, and a
re-encode records what gs believes rather than what the
aircraft said. The two differing is the kind of thing a
log exists to settle.

### _service_misc

--- misc fire-and-forget sends (legacy stream control) ------------------
The unacked `{type:"stream"}` message, kept for clients written against
the Phase 5 contract. The console now sends stream changes as a tracked
`set_message_interval` command instead, so it learns whether PX4 took
the rate; anything arriving here still gets the old best-effort send.

The Hz -> microseconds mapping is NOT repeated here: it comes from
build_command, so the two paths cannot drift into disagreeing about what
"0 Hz" means.

### Bridge._service_params: `self._broadcast({"type": "param_progress",`

Two tabs clicking Refresh must not double the radio load.
Say so rather than dropping it in silence: a client that
hears nothing cannot tell its request from a lost one,
and the console used to clear its table on the strength
of a request that was never going to be acted on.

### Bridge._service_params: `self._param_relisted = True`

Most of the table is missing: the list was cut short (PX4
still booting). One whole list is cheaper than hundreds of
single reads; once only, so a vehicle that keeps cutting
it short falls through to the reads below.

### Bridge._on_vehicle_reboot: `self._last_req_at.clear()`

The extra streams have to be re-requested: the new instance is back on
PX4's defaults and never saw our SET_MESSAGE_INTERVALs. The backoff
resets too, or a reboot after a long quiet spell would wait a minute
before asking -- see _request_message.

### Bridge._service_param_paced: `interval_ms = 1000.0 / param_read_hz(self.link_budget_bps)`

How many reads this tick is allowed, from the elapsed time and the rate.
The first tick after the count arrives gets a full burst: the budget
has been idle through the bootstrap, and making this tick wait out one
interval meant the walk did not start at all until the next one.

### Bridge._service_param_paced: `budget = min(allowed, PARAM_READ_BURST)`

Resume the walk where it left off rather than rescanning from zero.
This runs once per mav-loop iteration, i.e. once per received message,
so a scan from 0 over ~1000 params came to tens of thousands of index
checks per second -- on a Raspberry Pi, to issue at most 8 reads. The
cursor wraps once per pass, which also interleaves retries of indices
that never answered with new ones instead of letting the early ones
consume every burst.

### Bridge._start_param_set: `name = str(item.get("name") or "")`

The type the VEHICLE reported for this parameter beats the one the
client offered. PX4 compares the type on a PARAM_SET and silently
IGNORES a write whose type does not match -- no refusal, no ack,
nothing. gs then retried, timed out, and told the operator
"timeout", which points at the radio for what is actually a type
mismatch. MEASURED against real PX4: writing the int parameter
MAV_SYS_ID as REAL32 produced exactly that.

This is not the value cache gs deliberately does not keep. A
value is state that a reboot invalidates; a parameter's TYPE is a
property of the firmware, and gs has already seen it on every
PARAM_VALUE it forwarded. Using it costs a dict and removes a
whole class of silent failure, including for clients that cannot
know the type -- a script, or a console that has not read the
table yet, where `ptype` is optional and defaults to REAL32.

### Bridge._start_param_set: `self._report_param_ack(prior, ok=False, text="superseded by a newer se`

A second set of the same name used to overwrite the first job
silently: its client never got an answer, and the FIRST value's
echo, arriving next, "rejected" the second set. The first is
answered now, and its value is remembered so its echo is
recognised as stale rather than as the vehicle refusing.

### Bridge._service_missions: `text = "timeout (restart loop)"`

Backstop against a restart LOOP, which the ordinary `tries`
check cannot catch: `tries` resets to 0 on every bit of
progress -- right for bounding a stall, and exactly how the
pre-fix retry livelocked. Re-sending MISSION_COUNT made the
autopilot restart at seq 0, that request counted as progress,
the budget reset, and round it went. MEASURED at 5 % loss on a
3.4 kB/s link: 39 restarts, no completion in 90 s, and no
timeout ever reported -- the console sits on "uploading"
forever, which is worse than a clean failure. Retransmitting
one item (below) removes the cause; this bounds the class.

### Bridge._service_missions: `if op.get("last_seq") is None:`

A stall mid-transfer means ONE packet was lost: either
the autopilot's MISSION_REQUEST_INT or our
MISSION_ITEM_INT answering it. Re-sending MISSION_COUNT
makes the autopilot discard everything and restart from
seq 0, so a single lost frame costs the whole mission
again -- and MISSION_MAX_TRIES gets spent retransmitting
items that already arrived. MEASURED on a 3.4 kB/s /
120 ms link at 5 % loss: a 40-item upload burned all
three kickoffs and took 9.4 s, with no margin left.
So re-send the last item instead, and keep MISSION_COUNT
for the one case it is right for -- the autopilot never
answered the kickoff at all.

### Bridge._on_mav: `with self._lock:`

The lock guards `latest` and nothing else. It deliberately does NOT span
a MAVLink transmit: on the hub the link is a serial port, and a write
that blocks while the radio's buffer drains would hold this lock for
hundreds of ms. The 25 Hz WS broadcast takes the same lock, so the
asyncio loop -- and with it every client's ping -- stalls behind a radio
write. MEASURED: one 150 ms blocking write stalled the broadcast tick
458 ms, and a saturated 57600 link queues far longer than that. State
first, under the lock; protocol state machines and all I/O after it.

### Bridge._note_boot_ms: `suspect = self._boot_suspect`

Ambiguous: a reordered frame, or a reboot that happened
within REBOOT_GAP_MS of the last report. One frame cannot
say which, so a candidate is held and confirmed only when
the next frame continues from it. See BOOT_REBOOT_RATIO.

### Bridge._note_boot_ms: `self._boot_suspect = None`

Only just booted: ACCEPT the frame and resync, without
declaring a reboot. Dropping it instead was the first
version of this guard, and it reintroduced the H24
freeze -- every post-jump frame dropped, the watermark
never advancing, the position stuck forever.

### Bridge._on_mav_state: `L["relativeAlt"] = msg.relative_alt / 1000.0`

Height above HOME, which is a different number from `alt` and the
one the mission protocol actually speaks.

Mission items go up as MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, so a
waypoint's z is metres above home -- but the console only ever had
`alt` (MSL) to seed one from, so an altitude clicked on the globe
meant MSL when placed and relative-to-home when PX4 flew it.
Measured on this vehicle: alt 206.9 MSL against relativeAlt 97.8,
so home is at 109 m and every waypoint authored from `alt` was
109 m TOO HIGH. It is also why a "landing" taken from the
aircraft's own altitude ended up in the air rather than on ground.

Exposing it lets the console author in the frame it uploads in,
and lets it derive home's elevation (alt - relativeAlt) so the
plan can still be DRAWN at the right height on an MSL globe.

### Bridge._on_mav_state: `vn, ve, vd = msg.vx / 100.0, msg.vy / 100.0, msg.vz / 100.0`

EKF velocity in NED, cm/s on the wire. These were being thrown
away, and the console was reconstructing a worse version of the
same information by differencing consecutive positions — a 1.3 m
baseline at 10 Hz against 1.5 m of GPS noise. This is the
estimator's own output, derived from Doppler rather than position
differences, so track and groundspeed below are exact rather than
noise-limited.

### Bridge._on_mav_state: `if (getattr(msg, "coordinate_frame", 0) not in _GLOBAL_FRAMES`

Two checks that were missing, and whose absence put the commanded
path (orange) far away from the actual path (cyan) on the globe.

1. coordinate_frame. lat_int/lon_int are only degrees*1e7 for the
   GLOBAL frames. In MAV_FRAME_LOCAL_NED they are local metres, so
   dividing by 1e7 yields a point near null island — metres of
   offset become tens of degrees.
2. type_mask. The mask declares which components are VALID. PX4
   frequently publishes a velocity or acceleration setpoint with the
   position bits set to IGNORE, in which case lat_int/lon_int carry
   nothing meaningful and plotting them draws a line to noise.

When either check fails the setpoint is dropped AND cleared, so the
overlay disappears instead of freezing at a wrong position — the
same "stale data must not look live" rule as the link state.

### Bridge._on_mav_state: `mv = [v for v in (msg.voltages or []) if v != 65535]`

One message per pack (BATTERY_STATUS.id), each replacing its pack
whole: PX4 reports a pack that went quiet with nothing measured, and
it then leaves the bus's numbers. Packs in parallel are one bus: mean
voltage, summed current, mean remaining. Taken last-writer-wins, two
packs showed one pack's current and flipped between their voltages.

### Bridge._on_mav_state: `None if msg.current_battery == -1 else -msg.current_battery / 100.0,`

`current` is charge-positive (ws-contract.md), as the sim's
feed and the BMS report it. MAVLink's current_battery is the
other way round (positive = discharging), so it is negated:
un-negated, "Net amps" flipped sign whenever the source changed.

### Bridge._on_mav_state: `wx, wy = msg.wind_x, msg.wind_y`

PX4's EKF2 estimates wind as part of its state, fusing airspeed
with GPS velocity and a sideslip model, and reports it with
variances. The console used to solve its own wind triangle from
position differences; this is the estimator's answer, which has
strictly more information (and an uncertainty, which a hand-rolled
triangle cannot produce).

wind_x/y are NED components of the air's motion, i.e. the
direction it blows TOWARD. Aviation reports the direction it
blows FROM, so the bearing is the reciprocal.

### Bridge._on_mav_state: `f = msg.flags`

Healthy when attitude + horizontal velocity + absolute horizontal
position estimates are all valid.

Two message names, one bitmask. EKF_STATUS_REPORT is ArduPilot's
message; PX4 sends ESTIMATOR_STATUS, and both carry `flags` from
the same ESTIMATOR_STATUS_FLAGS enum. gs listened for the ArduPilot
one only, so against real PX4 `ekfOk` was never set and the EKF
chip read as unknown for the whole flight. MEASURED on the live
JSBSim rig (mojave-px4 v1.16.2): ESTIMATOR_STATUS 61, EKF_STATUS_REPORT
0, in a two-minute window. The stand-in sent the ArduPilot one.

### Bridge._on_statustext: `if run is not None:`

A run under this id whose SEVERITY changed is a different message
reusing the id, so flush rather than splice two messages together.
A different id is left alone: ids exist so concurrent runs can
interleave, and flushing one because another began would truncate
a message that was only interleaved. Abandoned runs are the
timeout's job.

### Bridge._on_statustext: `if isinstance(raw, bytes):`

PX4 fills a chunk to 50 BYTES; this measured CHARACTERS. One 2-byte
character makes a full chunk 49 characters long, so a full chunk read
as short and gs flushed the run mid-sentence -- the rest then formed a
fresh run starting at chunk_seq=1, which `_flush_text_run` marks
gapped. MEASURED: "Mission rejected: altitude >= 120 m above the fence
and below" came out as two console lines, the second
"...(incomplete)". PX4's own refusal strings carry exactly these
characters -- the degree sign, >=, micro, and the units
libevents_parse emits -- so this hit the long messages the chunking
code exists to reassemble. The existing tests all used ASCII.

### Bridge._on_statustext: `on_wire = len(text.rstrip("\x00").encode("utf-8", "replace"))`

pymavlink hands us a str, having already decoded with replacement.
Re-encoding can only over-count (a character split across the
boundary became one U+FFFD, three bytes), and over-counting means
"not terminated", which waits for the next chunk instead of
cutting the message short. Erring that way is the safe direction.

### Bridge._on_statustext: `complete = (run["last"] is not None and contiguous`

A terminating chunk no longer flushes on arrival. It used to, so the
measured PX4 pair arriving in the other order (seq=1 "t" first, then
seq=0 "Arming denied: ... failures firs") emitted "t ...(incomplete)"
and then the first half as a separate message. The terminator tells us
where the run ENDS, not that it is complete: hold until every chunk up
to it has arrived, and let `_expire_text_runs` cover the ones that
never do. The docstring promised a reordered pair was already correct;
it was only correct in one of the two orders.

### Bridge._on_mav_protocol: `if t in _MISSION_PROTOCOL:`

PX4 answering another sender on our link; see _ADDRESSED. Its
mission transfer is not ours to join, but it is worth knowing
about: PX4 serves one at a time, and an upload it accepts from
another station changes the plan gs told the consoles about.

### Bridge._on_mav_protocol: `if self._events is None:`

An EVENT, which this dialect cannot name. Decoded against the
firmware's metadata it is the sentence the STATUSTEXT would have
carried -- and sometimes did not: PX4 dropped "Mission rejected:
Landing waypoint/pattern required" on the way to the link while
this arrived intact. See events.py.

### Bridge._on_mav_protocol: `echo = self._ack_echoes.get(msg.command)`

(Another sender's ACK never gets here: see _ADDRESSED.)
A command that needed a retry is owed one ACK per extra send. The
first ACK resolves it; the rest are echoes, and an echo of a
retried ARM must not resolve the DISARM sent next (both are 400).

### Bridge._on_mav_protocol: `for e in self._pending.values():`

If the echo was never coming (the first SEND was lost,
not its ACK), this was the genuine reply to a command in
flight now. Count it against that command, so its retry
does not file an owed echo of its own: left uncounted,
every later command of this number lost its first ACK
the same way, went out twice and took a retry period.

### Bridge._on_mav_protocol: `return`

Before MISSION_COUNT, or past it: not an item of this
transfer. Stored, it filled a slot so `len >= count`
declared a readback complete with a real item missing --
the console showing a plan the vehicle does not hold.

### Bridge._on_mav_protocol: `armed = bool(msg.base_mode & mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARME`

A fence nobody downloaded was drawn nowhere: a console only had one
after pressing Download, so a fence another client uploaded (the
sim puts one up with its mission) never appeared, least of all on
the relay's read-only view, which cannot ask. Read it when the
vehicle arms: PX4 checks the fence before it will arm, so by then
it is the one being enforced. (MISSION_CURRENT's fence_id would say
when it changes, but pymavlink 2.4.50 does not decode it.)

### Bridge._on_mav_protocol: `with self._lock:`

PX4 omits ACTUATOR_OUTPUT_STATUS / WIND_COV / POSITION_TARGET on
the GCS link by default; ask for them, and keep asking while they
are not ARRIVING. This used to gate on "have we ever seen one?"
(`latest["aileron"] is not None`), which is satisfied forever by
a value from a vehicle that no longer exists. MEASURED on the
live JSBSim rig: actuators arrived at ~1350/min for ten minutes,
PX4 restarted, the stream stopped dead, and gs sent not one
re-request for the next seventeen minutes -- the chip read
"stale" with no way back short of restarting gs. A reboot resets
the request backoff, but the gate was never consulted again.
Age is the only honest gate: it is also what the console shows.

### Bridge._json_loop: `if self.flight_log is not None:`

Recorded BEFORE parsing, and whatever it is: on a flightdyn-only
rig this feed is the entire flight, and a feed sending malformed
frames is a thing somebody will need to see rather than a thing to
discard quietly. See FlightLog.write_json.

### Bridge._apply_json: `feed_vehicle = self.vehicle_source == "feed"`

Validate BEFORE believing any of it, and before the frame counts as
evidence of a live link. `last_json_at` was set unconditionally at the
top of this method, so a single malformed UDP packet from anyone in
WiFi range made `_link_state` report `alive` -- with a fabricated
position and armed state -- when no aircraft existed at all. A frame
that carries nothing believable is not a telemetry frame.

### Bridge.status: `"jsonRejected": self.json_rejected,`

Nonzero means something is sending this hub values it cannot
use -- a sim with a changed contract, or an unauthenticated
sender on the flight line. Worth seeing rather than silently
dropping. See json_value_ok.

### Bridge.status: `"linkReopens": self.link_reopens,`

--- things that went wrong quietly ---------------------------
Both of these are survivable by design, which is exactly why they
need surfacing: a daemon that reopened the link forty times, or
swallowed a hundred handler exceptions, is working and is also
telling you something.

### Bridge._on_ws_message: `cid = msg.get("id")`

A plain claim takes authority only if it is free, and a client
re-claiming keeps it. `force` is an explicit takeover.

The distinction is the whole point. The hub's premise is "join the
WiFi, open the page", so several people do -- and the first to
load held command until its socket dropped. A phone in someone's
pocket with the page open keeps answering gs's 5 s pings, so its
socket never drops, and the pilot at the laptop could not get
authority: every command, mission upload and param write refused,
with the only cure being to find that person. The console grew a
"Take command" button for exactly this and it re-sent a plain
claim, which was refused for the same reason -- a button that
could not do the thing it was named after.

So: a page merely loading must never take command from someone who
is flying (that is what a plain claim is, and it still refuses),
while an operator who pressed a button that says "Take command"
has stated their intent and gets it. The displaced client is told,
so its UI can grey out rather than silently have everything
rejected.

### Bridge._on_ws_message: `if not self._token_ok(msg.get("token")):`

Authority is gated HERE and nowhere else, because this is the only
door to it: every privileged path below already refuses anyone who
is not the commander, so a token checked once at the claim covers
commands, parameter writes, mission and fence uploads, and any
future one, without a list to keep in step.

Telemetry is deliberately NOT gated. The hub's premise is "join the
WiFi, open the page", and someone watching the aircraft fly is the
point of it; what needs a secret is arming one.

### Bridge._on_ws_message: `try:`

A stream rate is a command now, so it arrives here rather
than on the legacy `{type:"stream"}` path -- and the link
budget has to apply to both spellings, or the cap is only
a suggestion to whichever client asks the old way.

### Bridge._on_ws_message: `await self._send(ws, self.status())`

Ask the daemon what it thinks. Read-only, open to any client, and
it allocates nothing: every field below is state gs already keeps.

This exists for the field. When something is wrong during a
day-in-the-life run -- commands timing out, a stream missing, the
wrong rates on a radio -- the question is always "what did gs
decide?", and there was no way to ask. The answers that matter are
the ones gs INFERRED rather than was told: which transport it
found, what budget it derived from it, which vehicle it locked
onto, and whether it has been quietly reopening the link or
swallowing handler exceptions.

### Bridge._on_ws_message: `cid = msg.get("id")`

Deliberately open to any client, and pinned as such by H22: a
refresh is a read, a viewer wanting to see the param table takes
nothing from the operator, concurrent requests dedupe, and the
walk is paced to a share of the link. Tightening it to the
commander was my first instinct and it was wrong -- that test
exists to catch exactly that reflex.

What the dedupe does NOT cover is REPETITION. A walk is ~10 s on a
57600 radio, and a client that asks again the moment each one
finishes holds 30% of the operator's link for as long as it likes,
with nothing the operator can do about it. So non-commanders are
rate-limited between walks; the commander never is, because a
vehicle reboot clears every parameter and re-reading immediately
is the correct response to it.

### Bridge._on_ws_message: `if cid is not None:`

Only route an ack back when there is an id to route it under. An
id-less param_set used to be filed under the key `None`, so two
clients sending one would cross-deliver each other's verdicts.
(Commander-only, so one client in practice; the mission path
already guards this and the two should not differ.)

### Bridge._on_ws_message: `cid = msg.get("id")`

Not a display preference, despite how it reads. This sends
SET_MESSAGE_INTERVAL, which changes what the VEHICLE transmits,
for every client, out of a shared and finite link budget -- and it
was open to any phone on the hub's WiFi. That is the H14 failure
with a different trigger: a careless tab asking for a fat message
at a high rate is the operator's commands competing for a radio
they were already measured to lose. The clamp above bounds the
damage; the authority question is separate. A write to the
aircraft belongs to the console that holds command, exactly like a
param write or a mission upload.

### Bridge._on_ws_message: `plane = _PLAN_PLANES[mtype]`

Read the current plan; still open to any client, because the
result is broadcast to all and a viewer seeing the real plan is
the point. Rate-limited for non-commanders: see
PLAN_PULL_COOLDOWN_MS for what an unthrottled loop did to the
operator's own uploads.

### Bridge._on_ws_message: `mid = msg.get("id")`

"Jump to waypoint N" changes the flight path, so it answers like
one. A non-commander's request was dropped in SILENCE -- the only
privileged handler that did not refuse explicitly -- and a `seq`
that cannot pack as uint16 was logged on the hub with nothing sent
back, so the console showed no result either way.

### Bridge: `@staticmethod`

The drill is blind. The commander sets the faults up and fires them; the
rest of the crew is told that a practice session is on and where everyone
stands, but not what was planted or when. They are there to find the fault
from the aircraft, the way they would have to in the air. The public relay
is crew too.

### Bridge._broadcast_tick: `last = mav_at if mav_at else json_at`

A MAVLink vehicle, once seen, is the sole authority on link health:
the JSON feed must never keep the link green for a dead autopilot.
A pure flightlink run (no PX4) falls back to the JSON feed, which
is then genuinely the only source there is.

### Bridge._broadcast_tick: `frame["upMs"] = mono - _MONO_ORIGIN_MS`

`upMs` is new, and is the clock a CLIENT should difference.
The console was throttling its HUD and sampling its history on
`t` -- i.e. on this hub's wall clock -- so a backward NTP step
froze the HUD for the length of the step. Monotonic ms since
the daemon started cannot step, cannot go backward, and
doubles as a daemon-uptime readout.

### Bridge._broadcast_tick: `if src_at:`

Per-group ages, so a client can tell a stopped stream from a
live one instead of redrawing its last value forever. A group
that has never been seen is simply absent -- "no wind estimate
yet" and "a wind estimate from four minutes ago" are different
things and a client should be able to say which it has.

### Bridge._broadcast_tick: `print(f"[gs] link {self._last_link_state} -> {state}"`

Say it in the daemon's own log too. When the PX4 container
went away under a live run, every console was told and gs's
log recorded nothing -- so the operator reading the daemon
(the thing `commandant logs` shows) had no line to find.

## flightlog.py

### module

A replayable record of everything that crossed the link.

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

### FlightLog.write_json

Queue one JSON telemetry datagram, for the sidecar.

The MAVLink log could not hold these: they are not MAVLink frames, and
inventing a message id to smuggle them into a .tlog would break every
reader that makes the log worth writing. They go to a JSON Lines file
beside it, sharing its basename so a reader can pair them.

This path carries what MAVLink has no carrier for -- the solar and power
model, the sim's modelled wind -- and on a flightdyn-only rig it carries
the whole flight. A log that omitted it would be missing its own data
source on exactly the runs it was written for.

The raw datagram is kept even when it is not valid JSON, because a feed
sending malformed frames is a thing somebody will need to see.

### FlightLog.write_event

Append one line to the session's event log, and flush it now.

The record an operator reviews after a flight: every pack event, every
status text, every refused request, and the session's own facts (the
declared endpoint, the vehicle locked onto). One JSON object per line:
`t` (wall-clock ms), `time` (the same, ISO UTC), `tUs` (this log's
anchored clock, to line a line up against the .tlog), `kind`, then the
event's own fields.

Written on the caller's thread and fsynced per line, unlike the frames:
these are a few lines a minute, and the last ones before gs or the hub's
power dies are the ones wanted, so they must not be sitting in a queue,
a buffer or the page cache (flush alone stops at the page cache: see
FSYNC_INTERVAL_S). A failure stops the event log and is kept in
`events_error`, which the bridge tells every console once. The
wall clock is read fresh (CLOCKS): on a hub whose clock steps mid-flight
`t` steps with it and `tUs` does not.

### FlightLog._flush

Both open handles, on the FLUSH_INTERVAL_S timer.

The sidecar used to be flushed only from _sync(), which returns at the
top when fsync is off, so its flush bound was the 10 s fsync interval at
best and never at all with fsync_interval_s=0. MEASURED: 200 records
written with fsync off left the .jsonl at 0 bytes on disk after 3
seconds -- a kill -9, an OOM or a systemd restart took the entire flight
with it, and nothing could read the file while gs was running. That is
precisely what the 1 s flush exists to bound (see FLUSH_INTERVAL_S), and
it has to bound it for both halves of the log, not just the tlog.

### FlightLog._file_bytes

The size of the larger half of the current pair.

Rotation was gated on the tlog's position alone, and the json branch of
the writer loop returned before reaching the check. On a flightdyn-only
rig -- the case write_json's docstring calls out, where the sidecar
"carries the whole flight" -- the tlog position stays 0 forever, so
nothing ever rotated and _prune() (which only runs from _open_file)
never ran either. MEASURED with max_file_bytes=4096: 0 rotations and a
270,890-byte sidecar, 66x over the cap, on the way to the full card
MAX_FILE_BYTES exists to prevent.

### LOG_DISK_SHARE

Total across all files, by default sized from the disk rather than fixed.

It was a fixed 512 MiB, said to be "days of flying". It was not: a 57600
radio carries ~12 MB/hour, so ~42 h, and HITL over USB MEASURED on thror ~31
kB/s -- ~112 MB/hour, 4.6 h -- while HITL runs and flights last days. Pruning
then deleted the start of the run being flown. So the logs may take up to
LOG_DISK_SHARE of the filesystem, and always leave DISK_RESERVE_BYTES free,
whichever is smaller: a full card is still a daemon that cannot write
anything, including the logs that would explain why. `max_total_bytes` (or
gs --log-max-mb) pins a fixed cap instead.

### LOG_RATE_CAPS_HZ

Messages logged at most this often, by MAVLink id. HIL_ACTUATOR_CONTROLS (93)
is PX4's output to the simulator: 190 Hz MEASURED on thror, over half of
HITL's log bytes, and a record of commands that also reach the console as
telemetry. 10 Hz keeps the shape of every manoeuvre. --log-full-rate keeps all.

### FLUSH_INTERVAL_S

Two different timers, because they buy two different things and conflating
them is how the first version of this file justified the wrong one.

flush() moves our userspace buffer into the OS page cache. It does NOT reach
the card, so it protects against gs DYING -- kill -9, OOM, a systemd restart,
an unhandled crash -- and not against power loss. At a 57600 radio's ~3.5 kB/s
the 64 kB buffer holds ~18 seconds of flight, which is how much a crash would
otherwise take with it. It also makes the file readable while gs is running.

### FSYNC_INTERVAL_S

fsync() is the one that reaches the device, and it is the only thing that
survives the battery coming off -- which is the flight you most want the log
from. It costs real write amplification on an SD card, so it runs on a much
longer timer and bounds loss to that interval rather than eliminating it.
A filesystem's own commit (ext4 defaults to 5 s) already bounds this; doing it
here makes the bound ours rather than a mount option nobody checked. Set to 0
to leave durability entirely to the filesystem.

NOT MEASURED ON A REAL PI SD CARD: the cost here is reasoned, not timed. It
runs on the writer thread behind the queue, so a slow fsync shows up as queue
depth and then as `dropped`, never as a stalled link.

### FlightLog._open_file: `candidate = self.dir / f"{name}.tlog"`

Second resolution is not enough on a fast link: two rotations inside
one second produced the SAME name, reopened the same file in append
mode, and left one file growing past the cap that could never be
pruned (the live file is never deleted) -- the full-card failure the
cap exists to prevent, reached by way of the code meant to prevent it.

### FlightLog._safely: `self._fail(f"flight log write failed: {exc!r}")`

Not only OSError: a ValueError from a handle closed under a
rotation killed the writer thread outright, after which the
queue filled and counted drops while status() still said
"enabled" -- a log quietly not being written.

## relay.py

### module

Outbound publisher: push this hub's telemetry to the public relay.

Strictly one-way. The hub dials out, writes, and never reads a reply, so there
is no inbound path from the internet to the aircraft even if the relay were
hostile or compromised. Command authority stays on the hub's own WiFi.

Enabled with `python -m gs --relay wss://commandant.guppi.com/publish
--relay-token …`; absent those flags the daemon behaves exactly as before.

Two things it must never do: block the 25 Hz broadcast loop, or grow without
bound while the uplink is down. Both are handled by a latest-wins slot for
telemetry (a dropped frame is irrelevant, the next supersedes it) plus a bounded
queue for sparse events (statustext, mission/fence readbacks).

### TELEMETRY_BACKLOG_BYTES

Unsent bytes in the uplink's socket buffer past which a telemetry frame is
held back. Latest-wins stopped OUR queue growing, but every frame ws.send()
accepted still sat in the transport ahead of the keepalive ping; on a field
hotspot that is how a healthy socket reads as "keepalive ping timeout". Two
frames' worth: a backlog that size means the link is not keeping up, and the
next tick carries newer data anyway.

### _RESENT_TYPES

Message types the relay retains for late joiners (relay/server.py RETAINED,
less `telemetry`, which is resent at 5 Hz anyway, and `flight`, sent on every
connect). The relay DROPS its retained state when the publisher disconnects
and sets `link` to "lost"; gs sends `link` only on a state change and a plan
only on a readback. So after the first uplink drop -- every few minutes on
thror, see gs.log -- viewers read "lost" over live telemetry and a new viewer
never got the mission or the fence. The newest of each is resent on connect.

### RelayPublisher.__init__: `self.started_at_ms = int(time.time() * 1000)`

Captured ONCE, at construction, not per connection. The `flight`
message is re-announced on every reconnect and the relay RETAINS it
for late joiners, so stamping it at connect time meant a field hotspot
that drops every few minutes kept moving the flight's start forward:
a viewer opening the page three hours in was told the flight began
seconds ago, and any elapsed time derived from it was wrong.

