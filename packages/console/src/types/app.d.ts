export interface ClassicalOrbitalElements {
    semiMajorAxis: number,
    eccentricity: number,
    inclination: number,
    longitudeAscendingNode: number,
    argumentOfPeriapses: number,
    trueAnomaly: number,
}

export interface Satellite extends ClassicalOrbitalElements {
    _id: string,
    name: string,
    sensorRadius?: number,
}

// One decoded telemetry frame emitted by the MAVLink->WS bridge (server/bridge.ts).
// Fields are the latest-known value for each MAVLink source message; any may be
// undefined until its first message arrives.
// The Packet Digital MPPTs PX4 hears on DroneCAN (gs MPPT_FIELDS), slot 1..4 in
// the order gs was told (`--mppts 124,125`: slot 1 is node 124, on every run):
// `mppt1OutW`, `mppt2InV`, ... `Node` is the DroneCAN node id,
// `Faults` a bitmask (1 over-voltage, 2 under-voltage, 4 over-current, 8
// over-temperature), In* the array side, Out* the bus side.
type MpptFrame = {
    [K in `mppt${1 | 2 | 3 | 4}${"Node" | "Faults" | "TempC" | "InV" | "InA" | "InW" | "OutV" | "OutA" | "OutW"}`]?: number
};

// Each battery pack's own BMS status (gs packs.py FRAME_KEYS), keyed by the
// pack's unit number (CAN node id - 39), 1..12: `pack2State`, `pack2Faults`, ...
type PackUnit = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12;
type PackFrame =
    & { [K in `pack${PackUnit}${"Node" | "FaultBits" | "UptimeS" | "ChipResets"}`]?: number }
    & { [K in `pack${PackUnit}${"CellMinV" | "CellMaxV" | "CellSpreadV" | "DieTempC"}`]?: number | null }
    & { [K in `pack${PackUnit}State`]?: "disabled" | "active" | "lockout" | null }
    & { [K in `pack${PackUnit}${"ChargeOn" | "DischargeOn"}`]?: boolean }
    & { [K in `pack${PackUnit}Faults`]?: string[] }             // by name: "OV", "SC", ...
    & { [K in `pack${PackUnit}TempsC`]?: (number | null)[] };   // null = thermistor not fitted

export interface TelemetryFrame extends MpptFrame, PackFrame {
    t: number,              // bridge timestamp (ms epoch)
    lat?: number,           // deg   (GLOBAL_POSITION_INT)
    lon?: number,           // deg
    alt?: number,           // m MSL
    // Height above HOME. Not the same number as `alt`, and the one the mission
    // protocol speaks: items upload as GLOBAL_RELATIVE_ALT_INT. Authoring from
    // `alt` instead meant the altitude you set was not the altitude flown.
    relativeAlt?: number,   // m above home
    roll?: number,          // rad   (ATTITUDE)
    pitch?: number,         // rad
    yaw?: number,           // rad
    airspeed?: number,      // m/s   (VFR_HUD)
    groundspeed?: number,   // m/s
    heading?: number,       // deg   (VFR_HUD: whole degrees, and it survives a GPS loss)
    throttle?: number,      // %
    elevator?: number,      // %     (ACTUATOR_OUTPUT_STATUS, -100..100)
    aileron?: number,       // %
    rudder?: number,        // %
    voltage?: number | null,   // V     (BATTERY_STATUS)
    current?: number | null,   // A     NET pack current after solar: + charging, - discharging
    batteryRemaining?: number | null, // %
    /** Which battery the three above are: the real packs; PX4's battery
     *  instance 0, which is not a pack (a simulator's model, or a power
     *  module: gs cannot tell which); or the simulator's feed when that is the
     *  vehicle. One source, never switched on a timer. With "packs" and no pack
     *  measuring, the three are null: never the last value, never another battery. */
    batterySource?: "packs" | "px4_instance0" | "feed",
    /** What the vehicle is this session, as gs was told (`--vehicle`): an
     *  autopilot on MAVLink, or the simulator's feed with no autopilot. */
    vehicleSource?: "mavlink" | "feed",
    // Power decomposition (sim `flightlink` JSON path): solar vs load vs the
    // gross propulsion draw, so a near-zero net current in daylight is legible.
    genW?: number,          // W     solar array output
    loadW?: number,         // W     total electrical load
    propW?: number,         // W     propulsion demand
    motorCurrent?: number,  // A     gross propulsion pack current
    motorRpm?: number,      // rpm   propeller speed (the sim's JSBSim; no MAVLink carrier)
    loadFactor?: number,    // g     body-z specific force from PX4's IMU (HIGHRES_IMU), smoothed
    irradiance?: number,    // W/m^2 usable flux (incl. bank tilt)
    sunEpochMs?: number,    // ms    simulated instant (UTC epoch) for the sun/day-night clock
    // What someone outside would SEE (gs SCENE_KEYS, from a sim): drawn in the 3D
    // scene only, never shown as a reading.
    truthLat?: number,      // deg   where the aircraft really is (the sim's truth)
    truthLon?: number,      // deg
    truthAlt?: number,      // m MSL
    daylight?: number,      // 0..1  how much daylight there is (0 = night)
    cloudCover?: number,    // 0..1  how much of the sun cloud hides
    armed?: boolean,        // HEARTBEAT
    mode?: string,          // flight mode string
    // Autopilot's commanded position setpoint (POSITION_TARGET_GLOBAL_INT) — the
    // "what it wants to do" path, overlaid against the actual track.
    targetLat?: number,     // deg
    targetLon?: number,     // deg
    targetAlt?: number,     // m, measured from `targetAltFrame`
    targetAltFrame?: "amsl" | "home" | "terrain", // absent when the source does not say (the sim's feed)
    connected: boolean,     // bridge <-> MAVLink link alive
    linkState?: LinkState,
    // Age of the newest VEHICLE data in ms (null before any arrives). A live
    // frame with a large dataAgeMs means gs is re-serving a stale fix, which is
    // what a frozen simulator or a dead autopilot looks like from here.
    dataAgeMs?: number | null,
    // Monotonic ms since the gs daemon started. THIS is the clock to difference
    // for anything rate-related; `t` is a wall-clock timestamp for display and
    // the field hub is a Pi with no RTC, so `t` can step backward by an hour
    // the moment NTP lands. Absent from frames served by an older daemon.
    upMs?: number,
    // Age in ms of each MESSAGE GROUP behind this frame, keyed by group
    // ("position", "attitude", "airdata", "wind", "gps", "battery",
    // "actuators", "health", "ekf"). `dataAgeMs` says whether the aircraft is
    // still talking; this says whether a particular NUMBER is still true,
    // which is not the same question: the fields arrive on different messages
    // at different rates, and three of them are messages gs had to ask for and
    // which a rebooted autopilot stops sending. A stopped stream's last value
    // keeps being re-broadcast, so without this it is indistinguishable from a
    // live one. A group that has never been seen is ABSENT rather than 0 —
    // "no estimate yet" and "an estimate from four minutes ago" differ.
    ages?: Record<string, number>,

    // --- straight from the autopilot's estimator, not reconstructed here -----
    // EKF velocity in NED (m/s), from GLOBAL_POSITION_INT vx/vy/vz. Doppler
    // derived, so far more accurate than differencing positions.
    vn?: number,
    ve?: number,
    vd?: number,
    /** Course over ground, deg true — atan2(ve, vn) computed in gs. */
    trackDeg?: number,
    /** Climb rate, m/s positive up. */
    climb?: number,
    // PX4 EKF2's own wind estimate (WIND_COV). Absent until the estimator has
    // one, which needs an airspeed sensor and some flight time.
    /** Wind speed, m/s. */
    windSpeed?: number,
    /** Direction the wind blows FROM, deg true. */
    windFromDeg?: number,
    /** Vertical wind component, m/s. */
    windDown?: number,
    /** 1-sigma horizontal uncertainty of the wind estimate, m/s. */
    windSigma?: number,  // richer link state (connected == linkState === "alive")
    /** Present and true only when gs is serving a RECORDED flight (--replay).
     *  Carried on every frame rather than announced once, so a console that
     *  joins mid-replay cannot mistake it for a live aircraft. */
    replay?: boolean,
    /** Present and true when gs was started with --practice: a practice session
     *  may inject faults into what this frame describes. On every frame, as
     *  `replay` is. */
    practice?: boolean,
    // Health / status (see docs/ws-contract.md), merged into the frame by gs.
    ekfOk?: boolean,        // EKF_STATUS_REPORT flags nominal
    gpsFix?: number,        // GPS_RAW_INT.fix_type (0 none … 3 3D … 6 RTK-fixed)
    gpsSats?: number | null, // satellites visible; null when the receiver does not say (MAVLink 255)
    failsafe?: boolean,     // vehicle in a failsafe
    sysHealthy?: boolean,   // SYS_STATUS: all enabled sensors healthy
    batteryWarning?: string | null, // e.g. "LOW" / "CRITICAL", else null
    // EXTENDED_SYS_STATE: what PX4 believes about being airborne. Not derived
    // from altitude here: an EKF drifting on the ground reads as a climb.
    landedState?: LandedState,
    // HOME_POSITION: where RTL returns to. Absent until PX4 has set one.
    homeLat?: number,       // deg
    homeLon?: number,       // deg
    homeAlt?: number,       // m MSL
}

export type LandedState = "on_ground" | "in_air" | "takeoff" | "landing";

// --- WS envelope (console <-> gs), see docs/ws-contract.md --------------------
// Link health as reported by the gs daemon's link manager.
export type LinkState = "connecting" | "alive" | "stale" | "lost";

// Commands the UI can issue. args shapes mirror AircraftSim/src/px4/mavlink_io.py.
export type CommandName =
    | "arm" | "disarm" | "set_mode"
    | "takeoff" | "land" | "rtl" | "hold" | "reposition"
    // Stream control. A rate change is a command, not a preference: it is
    // acked, retried and timed out like any other, so the console can say
    // whether PX4 took the rate. args: { msgId, hz } — hz 0 stops the stream.
    | "set_message_interval";

// console -> gs
export interface CommandMessage {
    type: "command",
    id: string,             // uuid; echoed back in the matching AckMessage
    name: CommandName,
    args: Record<string, unknown>,
}
// Bid to be the single commander. When `id` is set, gs replies with an AckMessage
// (text "commander" | "not commander") so the UI can confirm it holds authority.
/** Bid for command authority. `force` is an explicit takeover — the operator
 *  pressed "Take command". Without it gs grants only if authority is free, so a
 *  page merely loading can never pull it away from whoever is flying. */
export interface ClaimMessage { type: "claim", id?: string, force?: boolean }
/** gs telling a console whether it holds command authority. Sent unprompted to
 *  the console that just LOST it to a takeover, so its UI can grey out instead
 *  of leaving the operator to discover it from every action being rejected. */
export interface CommanderMessage { type: "commander", held: boolean, text?: string }
/** Ask the daemon what it currently believes: `{ type: "status" }` in, this
 *  back. Read-only, open to any client, and it allocates nothing — every field
 *  is state gs already keeps. Exists for the field: when commands time out or a
 *  stream is missing during a day-in-the-life run, the question is "what did gs
 *  doing?": the endpoint it was told, the budget that follows, the vehicle it
 *  locked onto. */
export interface StatusMessage {
    type: "status",
    endpoint: string,              // the declared link; gs opens no other
    linkBudgetBps: number,
    linkBudgetPinned: boolean,
    paramFetch: "paced" | "flood",
    vehicle: [number, number] | null,   // locked sysid/compid
    linkState: LinkState,
    dataAgeMs: number | null,
    streamAges: Record<string, number>,
    bootMs?: number | null,
    commanderHeld: boolean,
    clients: number,
    pendingCommands: number,
    pendingParamSets: number,
    paramRefresh: { received: number, count: number } | null,
    missionOp: { op: string, plane: string } | null,
    /** Both survivable by design, which is why they are worth seeing: a daemon
     *  that reopened the link forty times is working, and is also telling you
     *  something. */
    linkReopens: number,
    handlerErrors: number,
    upMs: number,
    version: string,
    relay: { connected: boolean, sent: number, dropped: number } | null,
}
export interface StatusRequestMessage { type: "status" }
export interface ParamRefreshMessage { type: "param_refresh" } // request the full param list
export interface ParamSetMessage {
    type: "param_set",
    id: string,             // uuid; echoed back in the matching ParamAckMessage
    name: string,
    value: number,
    ptype?: number,         // MAV_PARAM_TYPE; gs infers if omitted
}
/**
 * Legacy unacked stream control (Phase 5). gs still honours it, but nothing in
 * the console sends it any more: a rate change goes out as a
 * `set_message_interval` command, which comes back with a result. Kept so a
 * client written against the old contract keeps working.
 */
export interface StreamMessage {
    type: "stream",
    /** Optional; when present gs replies with an `ack` under it. The request
     *  is authority-gated and the rate may be clamped to the link budget, so a
     *  client that wants to know what happened should send one. */
    id?: string,
    msgId: number,          // MAVLink message id to (de)activate
    hz: number,             // rate; 0 disables the stream
}

// --- missions (Phase 4), see docs/ws-contract.md -----------------------------
// Console-friendly item; gs maps each `kind` to a MISSION_ITEM_INT.
export type MissionKind =
    | "takeoff" | "waypoint" | "loiter_unlim" | "loiter_time" | "loiter_turns" | "loiter_to_alt"
    | "change_speed" | "rtl" | "land";
export interface MissionItem {
    seq: number,
    kind: MissionKind,
    lat?: number,           // deg (omitted for rtl and change_speed: a command has no place)
    lon?: number,           // deg
    alt?: number,           // m (relative-to-home)
    // kind-specific: radius / seconds / turns; change_speed: speed (m/s),
    // speedType (0 airspeed, 1 groundspeed), throttle (%); loiter_to_alt:
    // radius, headingRequired, exitXtrack
    params?: Record<string, number>,
}
export interface MissionPushMessage {
    type: "mission_push",
    id: string,             // uuid; echoed back in the matching MissionAckMessage
    items: MissionItem[],
}
export interface MissionPullMessage { type: "mission_pull" }
export interface MissionSetCurrentMessage { type: "mission_set_current", seq: number }

// --- geofence + rally (Phase 4 extension), see docs/ws-contract.md ------------
// Same handshake as missions, generalized by mission_type. Fence polygons are a
// run of consecutive same-kind vertex items sharing a vertexCount; circles and
// rally points are single items.
export type FenceKind =
    | "fence_inclusion" | "fence_exclusion"            // polygon vertices
    | "fence_circle_inclusion" | "fence_circle_exclusion"; // single-point circles
export interface FenceItem {
    seq: number,
    kind: FenceKind,
    lat: number,            // deg
    lon: number,            // deg
    // vertexCount for polygon vertices (gs packs it into param1); radius (m) for
    // circles. The console fills these at push time.
    params?: Record<string, number>,
}
export interface RallyItem {
    seq: number,
    kind: "rally",
    lat: number,            // deg
    lon: number,            // deg
    alt?: number,           // m (relative-to-home)
}
export interface FencePushMessage { type: "fence_push", id: string, items: FenceItem[] }
export interface FencePullMessage { type: "fence_pull" }
export interface RallyPushMessage { type: "rally_push", id: string, items: RallyItem[] }
export interface RallyPullMessage { type: "rally_pull" }

export type ClientMessage =
    | CommandMessage | ClaimMessage | ParamRefreshMessage | ParamSetMessage | StreamMessage
    | MissionPushMessage | MissionPullMessage | MissionSetCurrentMessage
    | FencePushMessage | FencePullMessage | RallyPushMessage | RallyPullMessage
    | StatusRequestMessage;

// gs -> console
export interface TelemetryMessage extends TelemetryFrame { type: "telemetry" }
export interface AckMessage {
    // false = interim MAV_RESULT_IN_PROGRESS notice; the final ack follows (≤15 s).
    final?: boolean,
    type: "ack",
    id: string,             // matches the CommandMessage.id
    ok: boolean,            // convenience: result === 0 (ACCEPTED) or a local accept
    result: number,         // MAV_RESULT when from a COMMAND_ACK, else -1
    text: string,           // human-readable ("accepted" | "timeout" | "not commander" | …)
}
export interface LinkMessage { type: "link", state: LinkState, lastMsgMs: number }
/** The autopilot restarted: its uptime clock jumped backward. Not a lost link —
 *  telemetry keeps flowing — but anything the vehicle did not persist is gone,
 *  so a cached param value can no longer be vouched for. */
export interface VehicleRebootMessage {
    type: "vehicle_reboot",
    bootMs: number,         // the vehicle's uptime after the restart
    t: number,              // wall-clock ms, for the log
    aborted: string[],      // in-flight work gs gave up on, for the log
}
export interface StatusTextMessage {
    type: "statustext",
    severity: number,       // MAV_SEVERITY (0 emergency … 7 debug)
    text: string,
    t: number,              // ms epoch
    /** A battery pack's event (docs/ws-contract.md, "Battery packs"): `text`
     *  is already the whole sentence; these are its parts and the raw codes. */
    source?: "pack",
    event?: "state" | "fault_raised" | "fault_cleared" | "restart" | "charge_open" | "silent" | "returned",
    pack?: number, node?: number,
    what?: string, now?: string, do?: string,
    codes?: Record<string, unknown>,
}
export interface ParamValueMessage {
    type: "param",
    name: string,
    value: number,
    ptype: number,          // MAV_PARAM_TYPE
    index: number,          // position in the full list
    count: number,          // total params (for progress)
}
// gs coalesces the PARAM_VALUE stream into batches (one WS message per ~50 ms).
export interface ParamsBatchMessage {
    type: "params",
    items: ParamValueMessage[],
}
export interface ParamProgressMessage {
    type: "param_progress",
    received: number,
    count: number,
    done?: boolean,         // refresh finished (all values received, or given up)
    error?: string,         // set with `done` when gs gave up (e.g. "timeout")
}
export interface ParamAckMessage {
    type: "param_ack",
    id: string,             // matches the ParamSetMessage.id
    name: string,
    value: number,          // the value gs read back after the set
    ok: boolean,
    text: string,
}

export interface MissionMessage { type: "mission", count: number, items: MissionItem[] }
// What the vehicle holds, read by gs on its own account (on arm, when PX4 says
// the mission changed, after an upload). Never replaces an edited draft.
export interface VehicleMissionMessage { type: "vehicle_mission", count: number, items: MissionItem[] }
export interface MissionProgressMessage {
    type: "mission_progress",
    phase: "upload" | "download",
    seq: number,            // item just transferred
    count: number,          // total items
}
export interface MissionAckMessage {
    type: "mission_ack",
    id: string,             // matches MissionPushMessage.id ("" for pull-side acks)
    ok: boolean,
    result: number,         // MAV_MISSION_RESULT (0 = ACCEPTED)
    text: string,
}
export interface MissionCurrentMessage { type: "mission_current", seq: number }
export interface MissionReachedMessage { type: "mission_reached", seq: number }

export interface FenceMessage { type: "fence", count: number, items: FenceItem[] }
export interface RallyMessage { type: "rally", count: number, items: RallyItem[] }
export interface FenceAckMessage { type: "fence_ack", id: string, ok: boolean, result: number, text: string }
export interface RallyAckMessage { type: "rally_ack", id: string, ok: boolean, result: number, text: string }

export type ServerMessage =
    | TelemetryMessage | AckMessage | LinkMessage | StatusTextMessage
    | ParamValueMessage | ParamsBatchMessage | ParamProgressMessage | ParamAckMessage
    | MissionMessage | VehicleMissionMessage | MissionProgressMessage | MissionAckMessage
    | MissionCurrentMessage | MissionReachedMessage
    | FenceMessage | RallyMessage | FenceAckMessage | RallyAckMessage
    | VehicleRebootMessage
    | CommanderMessage
    | StatusMessage;
