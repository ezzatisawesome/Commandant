// The Packet Digital MPPTs PX4 hears on DroneCAN (gs MPPT_FIELDS), slot 1..4 in
// the order gs was told (`--mppts 124,125`: slot 1 is node 124, on every run).
// `Faults` is a bitmask (1 over-voltage, 2 under-voltage, 4 over-current, 8
// over-temperature); In* is the array side, Out* the bus side.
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

// The radio and the outputs (gs _fold_rc, _fold_servo): microseconds, raw from PX4; null = no value.
type RcN = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18;
type ServoN = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16;
type RadioFrame =
    & { [K in `rc${RcN}`]?: number | null }
    & { [K in `servo${ServoN}`]?: number | null }
    & {
        rcCount?: number,                    // RC_CHANNELS.chancount: 0 = no receiver signal
        rcRssi?: number | null,              // 0..254; null = the receiver does not say
        rcReceiver?: "ok" | "fail" | null,   // SYS_STATUS: null = PX4 has no RC receiver
        rcState?: "ok" | "fail" | "heard" | "none",   // gs protocol.rc_state: the receiver, one word
    };

// One telemetry frame from gs (docs/ws-contract.md): the latest-known value of
// each field; any may be undefined until its first message arrives.
export interface TelemetryFrame extends MpptFrame, PackFrame, RadioFrame {
    t: number,              // bridge timestamp (ms epoch)
    lat?: number,           // deg   (GLOBAL_POSITION_INT)
    lon?: number,           // deg
    alt?: number,           // m MSL
    // Height above HOME, the one the mission protocol speaks (not `alt`).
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
    /** Which battery the three above are (one source, never switched on a
     *  timer). With "packs" and no pack measuring, the three are null. */
    batterySource?: "packs" | "px4_instance0" | "feed",
    /** What the vehicle is this session, as gs was told (`--vehicle`). */
    vehicleSource?: "mavlink" | "feed",
    /** The simulator feed's manifest gs holds: which feed fields this run produces and from where
     *  (shell/sources.ts reads it). Absent: no simulator feed, so no feed field has a source. */
    feed?: {
        run: string | null, rig: string | null, aircraft: string | null,
        fields: Record<string, { slot: string, variant: "sim" | "hw" }>,
        /** The run gives PX4 its battery (gs FEED_PX4_BATTERY_KEY): the model that makes the pack PX4 reports. */
        px4Battery?: { slot: string, variant: "sim" | "hw" },
    },
    /** The MPPT node in each slot gs was told about (--mppts): slot n is entry n-1; no entry, no MPPT. */
    mpptNodes?: number[],
    /** The pack CAN node ids gs was told the aircraft flies on (--packs), in order; null: none declared. */
    packNodes?: number[] | null,
    // Power decomposition (the sim's JSON feed): solar vs load vs propulsion.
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
    // Autopilot's commanded position setpoint (POSITION_TARGET_GLOBAL_INT).
    targetLat?: number,     // deg
    targetLon?: number,     // deg
    targetAlt?: number,     // m, measured from `targetAltFrame`
    targetAltFrame?: "amsl" | "home" | "terrain",
    connected: boolean,     // bridge <-> MAVLink link alive
    linkState?: LinkState,
    // Age of the newest VEHICLE data, ms: large on a live frame means gs is
    // re-serving a stale fix (a frozen simulator, a dead autopilot).
    dataAgeMs?: number | null,
    // Monotonic ms since gs started: THE clock to difference. `t` is wall-clock
    // and the hub is a Pi with no RTC, so it steps when NTP lands.
    upMs?: number,
    // Age in ms of each MESSAGE GROUP behind this frame ("position", "attitude",
    // "airdata", "wind", "gps", "battery", "actuators", "health", "ekf"): whether
    // a particular NUMBER is still true. A group never seen is ABSENT, not 0.
    ages?: Record<string, number>,

    // EKF velocity in NED (m/s), from GLOBAL_POSITION_INT vx/vy/vz.
    vn?: number,
    ve?: number,
    vd?: number,
    /** Course over ground, deg true — atan2(ve, vn) computed in gs. */
    trackDeg?: number,
    /** Climb rate, m/s positive up. */
    climb?: number,
    // PX4 EKF2's own wind estimate (WIND_COV); absent until it has one.
    /** Wind speed, m/s. */
    windSpeed?: number,
    /** Direction the wind blows FROM, deg true. */
    windFromDeg?: number,
    /** Vertical wind component, m/s. */
    windDown?: number,
    /** 1-sigma horizontal uncertainty of the wind estimate, m/s. */
    windSigma?: number,
    /** True on every frame of a RECORDED flight (--replay), so a console that
     *  joins mid-replay cannot mistake it for a live aircraft. */
    replay?: boolean,
    /** True on every frame when gs was started with --practice. */
    practice?: boolean,
    // Health / status (see docs/ws-contract.md), merged into the frame by gs.
    ekfOk?: boolean,        // EKF_STATUS_REPORT flags nominal
    gpsFix?: number,        // GPS_RAW_INT.fix_type (0 none … 3 3D … 6 RTK-fixed)
    gpsSats?: number | null, // satellites visible; null when the receiver does not say (MAVLink 255)
    failsafe?: boolean,     // vehicle in a failsafe
    sysHealthy?: boolean,   // SYS_STATUS: all enabled sensors healthy
    batteryWarning?: string | null, // e.g. "LOW" / "CRITICAL", else null
    // EXTENDED_SYS_STATE: what PX4 believes about being airborne.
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

// Commands the UI can issue: gs's named commands (gs/protocol.py COMMANDS).
export type { CommandName } from "@/link/protocol.gen";

// The console -> gs messages are built in link/telemetry.ts; their shapes
// are docs/ws-contract.md's.
/** Whether this console holds command authority; sent unprompted to the one
 *  that just LOST it to a takeover. */
export interface CommanderMessage { type: "commander", held: boolean, text?: string }
/** What the daemon currently believes, in reply to `{ type: "status" }`. */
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
    linkReopens: number,
    handlerErrors: number,
    upMs: number,
    version: string,
    relay: { connected: boolean, sent: number, dropped: number } | null,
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

// --- geofence + rally, see docs/ws-contract.md --------------------------------
// A fence polygon is a run of consecutive same-kind vertex items sharing a
// vertexCount; circles and rally points are single items.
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
// gs -> console
export interface TelemetryMessage extends TelemetryFrame { type: "telemetry" }
export interface AckMessage {
    // false = interim MAV_RESULT_IN_PROGRESS notice; the final ack follows (≤15 s).
    final?: boolean,
    type: "ack",
    id: string,             // the command's id
    ok: boolean,            // convenience: result === 0 (ACCEPTED) or a local accept
    result: number,         // MAV_RESULT when from a COMMAND_ACK, else -1
    text: string,           // human-readable ("accepted" | "timeout" | "not commander" | …)
}
export interface LinkMessage { type: "link", state: LinkState, lastMsgMs: number }
/** The autopilot restarted (its uptime jumped backward): anything it did not
 *  persist is gone, so a cached param value can no longer be vouched for. */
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
    id: string,             // the param_set's id
    name: string,
    value: number | null,   // the board's own PARAM_VALUE echo (null when none came); never the value sent
    sent?: number,          // what was asked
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
    id: string,             // the mission_push's id ("" for pull-side acks)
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
