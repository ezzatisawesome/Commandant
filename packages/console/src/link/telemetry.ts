import { JulianDate, SkyBox } from "cesium";
import { v4 as uuidv4 } from "uuid";
import { CAL_RESTORE_FIELD, MPPT_ACK_WAIT_MS, PACK_ACK_WAIT_MS } from "@/link/protocol.gen";

import type {
	AckMessage,
	StatusMessage,
	CommandName,
	FenceAckMessage,
	FenceItem,
	FenceMessage,
	LinkState,
	MissionAckMessage,
	MissionItem,
	MissionMessage,
	VehicleMissionMessage,
	ParamAckMessage,
	ParamValueMessage,
	RallyAckMessage,
	RallyItem,
	RallyMessage,
	ServerMessage,
	TelemetryFrame,
} from "@/types/app";
import { pushFrame, markLinkDiscontinuity, loadHistory, clearRun, type HistoryMessage } from "@/link/aircraft.store";
import { resetDerived } from "@/shell/derived.store";
import { $viewerStore } from "@/scene/cesium.store";
import { simSky } from "@/shell/sources";
import { $aircraftParams, type AircraftParamsMessage } from "@/params/aircraftParams.store";
import { applyDaylight } from "@/scene/renderQuality";
import { $linkState, $linkExpected, $commander, $gsReachable, $clientName, loseCommand } from "@/link/link.store";
import { $commandToken, $tokenRequired } from "@/link/token.store";
import { $presence, type PresenceMessage } from "@/link/presence.store";
import { $calibrationCopy, type CalibrationMessage } from "@/setup/calibrationCopy.store";
import { $replay } from "@/link/replay.store";
import { addLog, logKey } from "@/log/log.store";
import { statusLine, type StatusTextMessage } from "@/commands/lines";
import { $preflight, type PreflightMessage } from "@/link/preflight.store";
import { flashDone, flashLine, flashStarted, setFirmware, type FirmwareState, type FlashResult } from "@/setup/firmware.store";
import {
	upsertParam, upsertParams, setParamProgress, clearParams, markParamsStale,
} from "@/params/params.store";
import {
	$missionCurrent,
	$missionProgress,
	$missionReached,
	setMissionItems,
	markPlanRead,
	clearPlanRead,
	setVehicleMission,
	receiveVehicleMission,
} from "@/mission/mission.store";
import { setFenceItems, setRallyItems, setVehicleFence } from "@/geo/geo.store";
import { $practice, $practiceMode, receiveSharedPlan } from "@/ops/ops.store";
import type { OpsPlan, PlannedFault, PracticeState } from "@/ops/ops";
import type { PackAction } from "@/packs/packs";
import envs, { IS_VIEW } from "@/shell/envs";

/** MAV_SEVERITY_WARNING: what gs uses for its own operator notices. */
const SEVERITY_WARNING = 4;

// Silence allowed before a request is given up. gs retries a command itself at
// about 1 s, and allows 15 s for the final result after MAV_RESULT_IN_PROGRESS.
const COMMAND_TIMEOUT_MS = 5000;
const COMMAND_IN_PROGRESS_TIMEOUT_MS = 20000;
// gs sends a pack command once and waits PACK_ACK_WAIT_MS for the pack's answer; the console waits longer, to hear gs say so.
const PACK_COMMAND_TIMEOUT_MS = PACK_ACK_WAIT_MS + 3000;
// The same for an MPPT setting (gs mppt.py ACK_WAIT_MS).
const MPPT_COMMAND_TIMEOUT_MS = MPPT_ACK_WAIT_MS + 3000;
/** How long the console waits for a command's answer: a relay waits for its device, the rest for PX4. */
function commandTimeoutMs(name: unknown): number {
	return name === "pack" ? PACK_COMMAND_TIMEOUT_MS : name === "mppt" ? MPPT_COMMAND_TIMEOUT_MS : COMMAND_TIMEOUT_MS;
}
const PARAM_TIMEOUT_MS = 8000;
// A plan transfer's leash is on SILENCE, not the whole transfer: every
// mission_progress re-arms it. A fixed total said "timeout" on a long plan over
// a lossy 57600 radio while the upload went on to succeed.
const MISSION_TIMEOUT_MS = 20000;

// Reconnect backoff with jitter (a room of tablets must not retry in lockstep).
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 10000;

type Timer = ReturnType<typeof setTimeout>;
/** One request awaiting its reply, matched by id. */
interface Pending<T> {
	resolve: (ack: T) => void;
	reject: (err: Error) => void;
	timer: Timer;
}
type Reply = { ok: boolean; text: string };
type GeoAck = FenceAckMessage | RallyAckMessage;
type PendingMap<T> = Map<string, Pending<T>>;

/** A reply to anything the console page sends by its wire shape (sendWire): an ack's verdict, words, and MAV_RESULT. */
export type WireReply = Reply & { result?: number };
/** A reply to scripts_list / script_get / script_save (or the script_ack refusing one of them). */
export interface ScriptReply extends Reply {
	items?: { name: string; lines?: number; modifiedMs?: number }[];
	/** The file's text, on a `script` reply. */
	body?: string;
}
/** Hears every non-telemetry message gs sends, after the client has handled it (the /console page's logs). */
export type MessageListener = (msg: { type: string } & Record<string, unknown>) => void;

export type PracticeRequest = "practice_start" | "practice_stop" | "fault_fire" | "fault_clear";

// `status` carries no id on the wire: there is never more than one outstanding.
const STATUS_ID = "status";

// WebSocket client for the gs daemon: telemetry, acks and state in; commands and
// the claim to be commander out. Auto-reconnects; pushes each frame into the
// aircraft store and drives the Cesium clock.
export class TelemetryClient {
	private ws: WebSocket | null = null;
	private closed = false;
	private reconnectTimer: number | null = null;
	private reconnectDelay = RECONNECT_MIN_MS;
	private hadSession = false;
	// Requests awaiting their reply, one map per reply type so a slow param
	// write cannot collide with a command ack.
	private pending: PendingMap<AckMessage> = new Map();            // commands and claims
	private pendingParams: PendingMap<ParamAckMessage> = new Map();
	private pendingMissions: PendingMap<MissionAckMessage> = new Map();
	private pendingReplies: PendingMap<Reply> = new Map();          // ops_push, practice_*, fault_inject
	private pendingFence: PendingMap<GeoAck> = new Map();
	private pendingRally: PendingMap<GeoAck> = new Map();
	private pendingStatus: PendingMap<StatusMessage> = new Map();   // at most one, under STATUS_ID
	private pendingScripts: PendingMap<ScriptReply> = new Map();    // scripts_list, script_get, script_save
	private listeners = new Set<MessageListener>();

	constructor(private url: string = envs.MAVLINK_WS_ENDPOINT) {}

	connect() {
		if (this.ws && this.ws.readyState !== WebSocket.CLOSED) return; // idempotent (HMR / re-mount)
		this.closed = false;
		$linkState.set("connecting");
		this.open();
	}

	private open() {
		if (this.closed) return;
		$linkState.set("connecting");
		let ws: WebSocket;
		try {
			ws = new WebSocket(this.url);
		} catch (err) {
			// A synchronous throw (bad URL, mixed-content block) must not end the retry loop.
			console.warn("telemetry: cannot open socket", err);
			this.scheduleReconnect();
			return;
		}
		this.ws = ws;

		ws.onopen = () => {
			this.reconnectDelay = RECONNECT_MIN_MS;
			$gsReachable.set(true);
			if (IS_VIEW) $commander.set(false); // watching, never commanding
			if (this.hadSession) {
				// A dropped socket is a window where nobody was watching: gs may have
				// restarted, the vehicle rebooted or been swapped. Everything read
				// from the vehicle stops claiming to be current; the operator's own
				// draft plan is left alone.
				$missionCurrent.set(null);
				$missionReached.set(null);
				$missionProgress.set(null);
				markParamsStale();
				clearPlanRead();
				setVehicleMission(null);
				setVehicleFence(null);
				receiveSharedPlan(null);
				$practice.set(null);
				$preflight.set(null);
			}
			this.hadSession = true;
			this.hello();
			// Bid, never take: a page merely loading must not pull authority from
			// whoever is flying. No reply (older gs) leaves authority unknown.
			// A page driven by automation (a screenshot, a test) or opened in a
			// background tab never bids: those are the consoles nobody remembers
			// holding command.
			if (autoClaimAllowed()) void this.bid(false).catch(() => { /* authority stays unknown */ });
			else if (!IS_VIEW) $commander.set(false);
		};

		ws.onmessage = (event) => {
			if (typeof event.data !== "string") return; // binary: not ours
			let msg: ServerMessage;
			try {
				msg = JSON.parse(event.data) as ServerMessage;
			} catch {
				return; // ignore malformed frames
			}
			if (!msg || typeof msg !== "object") return;
			// A message with no `type` is a telemetry frame (the pre-envelope bridge).
			const type = (msg as { type?: string }).type;
			if (type === "ack") {
				this.resolveAck(msg as AckMessage);
			} else if (type === "link") {
				const lm = msg as { state: LinkState; expected?: string };
				$linkState.set(lm.state);
				$linkExpected.set(lm.state !== "alive" && typeof lm.expected === "string" ? lm.expected : null);
			} else if (type === "statustext") {
				// The one log (log/log.store.ts): the Logs panel, the feed and the alerts all read it.
				addLog(statusLine(logKey("s"), msg as unknown as StatusTextMessage));
			} else if (type === "params") {
				// gs coalesces streamed PARAM_VALUEs into batches (one store write each).
				const items = (msg as { items?: unknown }).items;
				if (Array.isArray(items)) {
					upsertParams((items as ParamValueMessage[]).map((p) => ({ name: p.name, value: p.value, ptype: p.ptype, index: p.index })));
				}
			} else if (type === "param") {
				const p = msg as ParamValueMessage;
				upsertParam({ name: p.name, value: p.value, ptype: p.ptype, index: p.index });
			} else if (type === "param_progress") {
				const p = msg as { received: number; count: number; done?: boolean; error?: string };
				setParamProgress(p.received, p.count, p.done, p.error);
			} else if (type === "param_ack") {
				const a = msg as ParamAckMessage;
				this.settle(this.pendingParams, a.id, a);
			} else if (type === "mission") {
				// Readback after a pull: replaces the draft, and is the one moment the
				// draft and the vehicle provably agree.
				setMissionItems((msg as MissionMessage).items);
				markPlanRead("mission");
				setVehicleMission((msg as MissionMessage).items);
				$missionProgress.set(null);
			} else if (type === "vehicle_mission") {
				// gs read the vehicle's plan on its own account; the draft follows
				// only when it has no unsaved work.
				receiveVehicleMission((msg as VehicleMissionMessage).items);
				$missionProgress.set(null);
			} else if (type === "mission_progress") {
				const p = msg as { phase: "upload" | "download"; seq: number; count: number };
				$missionProgress.set({ phase: p.phase, seq: p.seq, count: p.count });
				if (p.count > 0 && p.seq + 1 >= p.count) $missionProgress.set(null);
				// gs runs one plan transfer at a time and progress carries no id, so
				// it re-arms the silence timer of whichever is pending.
				const transfers: PendingMap<never>[] = [this.pendingMissions, this.pendingFence, this.pendingRally];
				for (const pending of transfers) {
					for (const [id, entry] of pending) {
						clearTimeout(entry.timer);
						entry.timer = this.arm(pending, id, entry.reject, MISSION_TIMEOUT_MS);
					}
				}
			} else if (type === "mission_ack") {
				this.settlePlan(this.pendingMissions, msg as MissionAckMessage);
			} else if (type === "mission_current") {
				$missionCurrent.set((msg as { seq: number }).seq);
			} else if (type === "mission_reached") {
				$missionReached.set((msg as { seq: number }).seq);
			} else if (type === "fence") {
				setFenceItems((msg as FenceMessage).items);
				markPlanRead("fence");
				setVehicleFence((msg as FenceMessage).items);
			} else if (type === "rally") {
				setRallyItems((msg as RallyMessage).items);
				markPlanRead("rally");
			} else if (type === "fence_ack") {
				this.settlePlan(this.pendingFence, msg as FenceAckMessage);
			} else if (type === "rally_ack") {
				this.settlePlan(this.pendingRally, msg as RallyAckMessage);
			} else if (type === "status") {
				this.settle(this.pendingStatus, STATUS_ID, msg as StatusMessage);
			} else if (type === "firmware") {
				// The Firmware tab's state (gs flash.py): asked for, or sent unasked as a flash starts and ends.
				const m = msg as unknown as Partial<FirmwareState> & { id?: string };
				setFirmware(m);
				if (typeof m.id === "string") this.settle(this.pendingReplies, m.id, { ok: true, text: "" });
			} else if (type === "flash_ack") {
				const a = msg as unknown as { id: string; ok: boolean; text: string };
				this.noteAuthority(a, this.pendingReplies);
				this.settle(this.pendingReplies, a.id, { ok: a.ok, text: a.text });
			} else if (type === "flash_start") {
				const m = msg as unknown as { name: string; since: number };
				flashStarted(m.name, m.since);
			} else if (type === "flash_log") {
				flashLine(String((msg as unknown as { line: unknown }).line ?? ""));
			} else if (type === "flash_done") {
				flashDone(msg as unknown as FlashResult);
			} else if (type === "preflight") {
				$preflight.set(msg as unknown as PreflightMessage);
			} else if (type === "aircraft_params") {
				$aircraftParams.set(msg as unknown as AircraftParamsMessage);
			} else if (type === "calibration") {
				$calibrationCopy.set(msg as unknown as CalibrationMessage);
			} else if (type === "cal_ack") {
				const a = msg as unknown as { id: string; ok: boolean; text: string };
				this.noteAuthority(a, this.pendingReplies);
				this.settle(this.pendingReplies, a.id, { ok: a.ok, text: a.text });
			} else if (type === "presence") {
				$presence.set(msg as unknown as PresenceMessage);
			} else if (type === "commander") {
				// Another console took command: said, so this one greys out instead
				// of the operator finding out from every action being rejected.
				const c = msg as { held?: boolean; text?: string };
				if (c.held === true) $commander.set(true);
				else loseCommand(false, c.text || "another console took command");
				addLog({ key: logKey(), t: Date.now(), who: "gs", tone: "gs", kind: "px4", sev: c.held === true ? 6 : SEVERITY_WARNING,
					text: c.held === true ? "this console has command" : `lost command: ${c.text || "another console took command"}`,
					meta: "authority", detail: "gs `commander` message" });
			} else if (type === "vehicle_reboot") {
				// PX4 reverts every unsaved param on a restart, so the cached table
				// would show an edit the vehicle has dropped. A reboot is also a new
				// run: gs has dropped its copy of the track, and so does the screen.
				const r = msg as { bootMs?: number; t?: number; aborted?: unknown };
				clearParams();
				clearRun();
				$calibrationCopy.set(null);   // which board this is is confirmed again after a reboot (gs re-sends it)
				$missionCurrent.set(null);
				$missionReached.set(null);
				$missionProgress.set(null);
				addLog({ key: logKey(), t: r.t ?? Date.now(), who: "gs", tone: "gs", kind: "px4", sev: SEVERITY_WARNING,
					text: "vehicle rebooted — parameters cleared, re-read them before trusting any value", meta: "reboot",
					detail: `aborted: ${Array.isArray(r.aborted) && r.aborted.length ? r.aborted.join(", ") : "nothing"}` });
			} else if (type === "ops") {
				receiveSharedPlan((msg as unknown as { plan: OpsPlan }).plan);
			} else if (type === "practice") {
				$practice.set(msg as unknown as PracticeState);
			} else if (type === "ops_ack" || type === "practice_ack") {
				const a = msg as unknown as { id: string; ok: boolean; text: string };
				this.noteAuthority(a, this.pendingReplies);
				this.settle(this.pendingReplies, a.id, { ok: a.ok, text: a.text });
			} else if (type === "scripts" || type === "script" || type === "script_ack") {
				this.settleScript(msg as unknown as { type: string; id?: string } & Record<string, unknown>);
			} else if (type === "mission_current_ack") {
				const a = msg as unknown as { id: string; ok: boolean; text: string };
				this.noteAuthority(a, this.pendingReplies);
				this.settle(this.pendingReplies, a.id, { ok: a.ok, text: a.text });
			} else if (type === "cmd_log" || type === "cmd_history") {
				// The /console page's command log: its listener keeps it (commands/console.store.ts).
			} else if (type === "history") {
				// The run so far, sent once as this socket opens (gs track.py).
				loadHistory(msg as unknown as HistoryMessage);
			} else if (type === "telemetry" || type === undefined) {
				this.onTelemetry(msg as TelemetryFrame & { type?: string });
			} else {
				// A type this build does not know (newer gs). Treating it as telemetry
				// would blank the HUD and wipe the trail.
				this.warnUnknown(type);
			}
			if (type !== undefined && type !== "telemetry" && this.listeners.size > 0) {
				for (const fn of this.listeners) {
					try { fn(msg as unknown as { type: string } & Record<string, unknown>); } catch (err) { console.warn("telemetry: listener failed", err); }
				}
			}
		};

		ws.onclose = () => {
			if (this.ws !== ws) return; // a stale socket from before a reconnect
			$presence.set(null);
			$preflight.set(null);     // gs's list is not current without gs: the page must not offer Arm
			$calibrationCopy.set(null);   // nor is which board is on the link
			$aircraftParams.set(null);
			// Only the console<->gs leg is down. The last frame, trail and history
			// stay on screen (wiping them on every WiFi blip was disorienting), but
			// the paths and sparklines must BREAK here, since no `connected:false`
			// frame is coming to do it, and derived geometry must GO: a frozen
			// clearance number read as current is a frozen position reported alive.
			$linkState.set("lost");
			$gsReachable.set(false);
			loseCommand(null, "lost the link to gs"); // authority is unknown again until we re-claim
			markLinkDiscontinuity();
			resetDerived();
			this.failAllPending("link closed");
			this.scheduleReconnect();
		};

		ws.onerror = () => {
			ws.close();
		};
	}

	/** Hear every non-telemetry message (after the client's own handling). Returns the unsubscribe. */
	onMessage(fn: MessageListener): () => void {
		this.listeners.add(fn);
		return () => { this.listeners.delete(fn); };
	}

	private settleScript(m: { type: string; id?: string } & Record<string, unknown>) {
		if (typeof m.id !== "string") return; // an unasked `scripts` after a save: the listener has it
		if (m.type === "scripts") {
			this.settle(this.pendingScripts, m.id, { ok: true, text: "", items: Array.isArray(m.items) ? m.items as ScriptReply["items"] : [] });
		} else if (m.type === "script") {
			this.settle(this.pendingScripts, m.id, { ok: true, text: String(m.name ?? ""), body: typeof m.text === "string" ? m.text : "" });
		} else {
			const a = { ok: m.ok === true, text: String(m.text ?? "") };
			this.noteAuthority({ ...a, id: m.id }, this.pendingScripts);
			this.settle(this.pendingScripts, m.id, a);
		}
	}

	private simSkyShown = false;
	private warned = new Set<string>();
	private warnUnknown(type: string) {
		if (this.warned.has(type)) return;
		this.warned.add(type);
		console.warn(`telemetry: ignoring unknown message type "${type}"`);
	}

	// A telemetry frame: strip the envelope `type`, update link state, push to the
	// store, and drive the Cesium clock from the sim's simulated instant.
	private onTelemetry(msg: TelemetryFrame & { type?: string }) {
		const { type: _type, ...frame } = msg;
		void _type;
		// `connected` is the pre-link-manager bridge's only link signal.
		$linkState.set(frame.linkState ?? (frame.connected ? "alive" : "stale"));
		// On every frame, so joining or reloading mid-replay still tells the truth.
		$replay.set(frame.replay === true);
		$practiceMode.set(frame.practice === true);
		pushFrame(frame as TelemetryFrame);

		// The sim's sky, only while its manifest names it (shell/sources.ts simSky). When the run ends the scene
		// goes back to the real time and full day: a run's last night must not hold over a real flight.
		const viewer = $viewerStore.get();
		if (viewer && !viewer.isDestroyed()) {
			const sky = simSky(frame as TelemetryFrame);
			if (sky) {
				viewer.clock.currentTime = JulianDate.fromDate(new Date(sky.sunEpochMs));
				// `daylight` is what anyone outside sees; a crew console in practice
				// is not sent `irradiance` (gs SIM_TRUTH_KEYS). Cloud is SkyLayer's.
				if (sky.day !== null) applyDaylight(viewer, sky.day, () => SkyBox.createEarthSkyBox());
				this.simSkyShown = true;
			} else if (this.simSkyShown) {
				viewer.clock.currentTime = JulianDate.now();
				applyDaylight(viewer, 1, () => SkyBox.createEarthSkyBox());
				this.simSkyShown = false;
			}
		}
	}

	// --- requests ------------------------------------------------------------

	private arm<T>(pending: PendingMap<T>, id: string, reject: (err: Error) => void, ms: number): Timer {
		return setTimeout(() => {
			pending.delete(id);
			reject(new Error("timeout"));
		}, ms);
	}

	/**
	 * Send `body(id)` and resolve with its reply, passed through `finish` first.
	 * A reply that says no (ok:false) still resolves; only a transport failure
	 * or `ms` of silence rejects.
	 */
	private ask<T, R = T>(
		pending: PendingMap<T>, ms: number, body: (id: string) => unknown,
		opts: { finish?: (ack: T) => R; id?: string; inView?: boolean } = {},
	): Promise<R> {
		return new Promise((resolve, reject) => {
			if (IS_VIEW && !opts.inView) {
				// send() drops outbound frames in the read-only build, so without this
				// the caller would sit on a spinner and then report "timeout".
				reject(new Error("read-only view"));
				return;
			}
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				reject(new Error("not connected"));
				return;
			}
			const id = opts.id ?? uuidv4();
			const { finish } = opts;
			pending.set(id, {
				resolve: (ack) => resolve(finish ? finish(ack) : ack as unknown as R),
				reject,
				timer: this.arm(pending, id, reject, ms),
			});
			this.send(body(id));
		});
	}

	private settle<T>(pending: PendingMap<T>, id: string, ack: T) {
		const p = pending.get(id);
		if (!p) return; // unknown or duplicate (pull-side acks carry no id)
		clearTimeout(p.timer);
		pending.delete(id);
		p.resolve(ack);
	}

	// gs rejects a write from a non-commander by NAME, and that reply is the only
	// place a loss of authority shows: a claim granted at connect can be stale.
	// Only an answer to THIS console's own request says anything about its authority: an ack under an id it is
	// not waiting for is another console's (or a stale one), and taking it as "I command" let every console
	// believe it did.
	private noteAuthority<T>(ack: { id?: string; ok: boolean; text?: string }, pending: PendingMap<T>) {
		if (typeof ack.id !== "string" || !pending.has(ack.id)) return;
		if (!ack.ok && ack.text === "not commander") loseCommand(false, "a command was refused: not commander");
		else if (ack.ok) $commander.set(true);
	}

	private settlePlan<T extends MissionAckMessage | GeoAck>(pending: PendingMap<T>, ack: T) {
		this.noteAuthority(ack, pending);
		this.settle(pending, ack.id, ack);
	}

	// --- commanding ----------------------------------------------------------

	/** Send a command and resolve with its ack; "not commander" is ok:false, not a throw. */
	sendCommand(name: CommandName, args: Record<string, unknown> = {}): Promise<AckMessage> {
		return this.ask(this.pending, commandTimeoutMs(name), (id) => ({ type: "command", id, name, args }));
	}

	private resolveAck(ack: AckMessage) {
		if (ack.final !== false) {
			this.settle(this.pending, ack.id, ack);
			return;
		}
		// PX4 said IN_PROGRESS: the real verdict is still coming, so re-arm for
		// the long haul instead of resolving with a non-answer.
		const p = this.pending.get(ack.id);
		if (!p) return;
		clearTimeout(p.timer);
		p.timer = this.arm(this.pending, ack.id, p.reject, COMMAND_IN_PROGRESS_TIMEOUT_MS);
	}

	/**
	 * Take command authority, resolving true if this client now holds it. gs
	 * grants a plain claim only to the FIRST claimer, so a second tab, or a
	 * reload that raced the old socket's close, never got it; `force` moves it
	 * and tells the console that held it.
	 */
	takeCommand(): Promise<boolean> {
		return this.bid(true).then((a) => a.ok);
	}

	/** takeCommand with gs's answer in words, so a refusal can say why ("needs the hub token"). */
	takeCommandReply(): Promise<Reply> {
		return this.bid(true);
	}

	/** A plain claim: authority only if it is free. The /console page re-sends it when its name changes. */
	claimIfFree(): Promise<boolean> {
		return this.bid(false).then((a) => a.ok);
	}

	/** Tell gs this console's name, for every console's list of who is connected. Grants nothing. */
	hello() {
		if (IS_VIEW || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
		const name = $clientName.get().trim().slice(0, 40);
		if (name) this.send({ type: "hello", name });
	}

	/** Ask for command authority; without `force`, gs grants only if it is free. */
	private bid(force: boolean): Promise<Reply> {
		if (IS_VIEW) $commander.set(false); // the hosted view has no route back to the hub
		// The token rides on the claim, the only message gs gates: every
		// privileged path already refuses a non-commander. Empty is normal.
		const token = $commandToken.get();
		return this.ask(this.pending, COMMAND_TIMEOUT_MS,
			(id) => {
				// `name` labels this console in every other console's command log (gs `cmd_log.by`); it grants nothing.
				const name = $clientName.get().trim().slice(0, 40);
				return { type: "claim", id, ...(force ? { force: true } : {}), ...(token ? { token } : {}), ...(name ? { name } : {}) };
			},
			{
				finish: (ack) => {
					if (ack.ok) $commander.set(true);
					else loseCommand(false, `claim refused: ${ack.text || "refused"}`);
					// "needs the hub token" is the one refusal the operator can act
					// on, so it drives a prompt.
					$tokenRequired.set(!ack.ok && /token/i.test(ack.text || ""));
					return { ok: ack.ok, text: ack.text || "" };
				},
			});
	}

	/** Ask the daemon what it currently believes (StatusMessage). A diagnostic
	 *  for a person: never polled, a telemetry radio has no room for idle traffic. */
	status(): Promise<StatusMessage> {
		return this.ask(this.pendingStatus, COMMAND_TIMEOUT_MS, () => ({ type: "status" }),
			{ id: STATUS_ID, inView: true });
	}

	// --- parameters ----------------------------------------------------------

	/** Request the full PX4 parameter list; results stream into the params store. */
	refreshParams() {
		// NOT clearParams(): gs dedupes a refresh while one is already walking the
		// list, so clearing here left only the TAIL of that walk. MEASURED against
		// real PX4, 720 parameters: the table held 121 on one run and 361 on
		// another, with gs reporting done and no error.
		this.send({ type: "param_refresh" });
	}

	/** Write one parameter and resolve with its param_ack (ok:false when gs rejects). */
	/** Write one param; gs answers only once the board's echo matches. gs itself refuses a calibration, radio,
	 *  flight-mode or output param unless the vehicle is known disarmed. `calUid`: a calibration restore, for the
	 *  board the copy was kept for. */
	setParam(name: string, value: number, ptype?: number, opts: { calUid?: string } = {}): Promise<ParamAckMessage> {
		return this.ask(this.pendingParams, PARAM_TIMEOUT_MS,
			(id) => ({ type: "param_set", id, name, value, ptype,
				...(opts.calUid !== undefined ? { [CAL_RESTORE_FIELD]: opts.calUid } : {}) }));
	}

	/**
	 * Set a MAVLink message's rate (hz=0 stops it). It changes what the VEHICLE
	 * transmits, for every client, so it rides the command path: gs gates it on
	 * authority, may clamp it, and the ack says what PX4 did with it.
	 */
	setStream(msgId: number, hz: number): Promise<AckMessage> {
		return this.sendCommand("set_message_interval", { msgId, hz });
	}

	/**
	 * Switch one battery pack on or off, or clear its faults, through PX4's relay. The ack's text is the
	 * pack's answer in words (accepted and its state now, blocked by its interlocks, or PX4's reason).
	 */
	commandPack(node: number, action: PackAction): Promise<AckMessage> {
		return this.ask(this.pending, PACK_COMMAND_TIMEOUT_MS,
			(id) => ({ type: "command", id, name: "pack", args: { node, action } }));
	}

	// --- missions, geofence, rally -------------------------------------------

	/** Upload a mission and resolve with its mission_ack (ok:false when rejected). */
	pushMission(items: MissionItem[]): Promise<MissionAckMessage> {
		// An ACCEPTED upload is the other moment draft and vehicle provably agree.
		// Recorded from the items SENT: the handshake takes seconds over a radio
		// and the operator may keep editing during it.
		const sent = items.map((it) => ({ ...it }));
		return this.ask(this.pendingMissions, MISSION_TIMEOUT_MS,
			(id) => ({ type: "mission_push", id, items }),
			{ finish: (ack) => { if (ack.ok) setVehicleMission(sent); return ack; } });
	}

	/** Download the vehicle's current mission; it arrives as a `mission` message. */
	pullMission() {
		this.send({ type: "mission_pull" });
	}

	/** Jump the active mission item (MISSION_SET_CURRENT), under an id so only this console hears the answer. A
	 *  refusal is said in the log. */
	setCurrentMissionItem(seq: number): Promise<Reply> {
		return this.request({ type: "mission_set_current", seq }).then((r) => {
			if (!r.ok) addLog({ key: logKey(), t: Date.now(), who: "gs", tone: "gs", kind: "px4", sev: SEVERITY_WARNING,
				text: `jump to item ${seq} refused: ${r.text}`, meta: "mission", detail: "gs `mission_current_ack`" });
			return r;
		});
	}

	/** Upload a geofence and resolve with its fence_ack. */
	pushFence(items: FenceItem[]): Promise<FenceAckMessage> {
		const sent = items.map((it) => ({ ...it }));   // as pushMission: what was sent
		return this.ask(this.pendingFence, MISSION_TIMEOUT_MS,
			(id) => ({ type: "fence_push", id, items }),
			{ finish: (ack) => { if (ack.ok) setVehicleFence(sent); return ack; } }) as Promise<FenceAckMessage>;
	}
	/** Download the vehicle's geofence; arrives as a `fence` message. */
	pullFence() {
		this.send({ type: "fence_pull" });
	}
	/** Upload rally points and resolve with its rally_ack. */
	pushRally(items: RallyItem[]): Promise<RallyAckMessage> {
		return this.ask(this.pendingRally, MISSION_TIMEOUT_MS,
			(id) => ({ type: "rally_push", id, items })) as Promise<RallyAckMessage>;
	}
	/** Download the vehicle's rally points; arrives as a `rally` message. */
	pullRally() {
		this.send({ type: "rally_pull" });
	}

	// --- ops plan + practice (gs/practice.py) --------------------------------

	/** Share an ops plan: gs holds it and hands it to every console. */
	pushOps(plan: OpsPlan): Promise<Reply> {
		return this.request({ type: "ops_push", plan });
	}

	/** Start or stop the practice session, or fire or clear one of its faults. */
	practice(type: PracticeRequest, faultId?: string): Promise<Reply> {
		return this.request(faultId === undefined ? { type } : { type, faultId });
	}

	/** Break something now: one fault, fired at once, starting a session if
	 *  none is running (gs Practice.inject). */
	injectFault(fault: PlannedFault): Promise<Reply> {
		return this.request({ type: "fault_inject", fault });
	}

	// --- the /console page: messages it built itself (commands/parse.ts toWire) ---

	/**
	 * Send one message the console page built, under its own `id`, and resolve with its reply: `ack` for
	 * `command` / `command_raw`, `param_ack` for `param_set`, the practice or mission ack for the rest.
	 * The id is the caller's so it can follow the same command through gs's `cmd_log`.
	 */
	sendWire(msg: { type: string; id: string } & Record<string, unknown>): Promise<WireReply> {
		const opts = { id: msg.id };
		const body = () => msg;
		switch (msg.type) {
			case "command":
			case "command_raw": {
				return this.ask(this.pending, commandTimeoutMs(msg.name), body,
					{ ...opts, finish: (a) => { this.noteRefusal(a); return { ok: a.ok, text: a.text, result: a.result }; } });
			}
			case "param_set":
				return this.ask(this.pendingParams, PARAM_TIMEOUT_MS, body,
					{ ...opts, finish: (a) => { this.noteRefusal(a); return { ok: a.ok, text: a.text }; } });
			case "fault_inject":
			case "mission_set_current":
			case "practice_start":
			case "practice_stop":
			case "fault_fire":
			case "fault_clear":
				return this.ask(this.pendingReplies, COMMAND_TIMEOUT_MS, body, opts);
			default:
				return Promise.reject(new Error(`cannot send a "${msg.type}" message`));
		}
	}

	// Only a refusal by name moves authority here: an accepted command says nothing new about it.
	private noteRefusal(a: { ok: boolean; text?: string }) {
		if (!a.ok && a.text === "not commander") loseCommand(false, "a command was refused: not commander");
	}

	/** The scripts in gs's `--scripts` folder (refused with "no scripts folder" without one). */
	listScripts(): Promise<ScriptReply> {
		return this.ask(this.pendingScripts, COMMAND_TIMEOUT_MS, (id) => ({ type: "scripts_list", id }));
	}

	/** One script's text, in `body`. */
	getScript(name: string): Promise<ScriptReply> {
		return this.ask(this.pendingScripts, COMMAND_TIMEOUT_MS, (id) => ({ type: "script_get", id, name }));
	}

	/** Save a script (commander only, at most 64 KiB). */
	/** Ask gs to keep the board's calibration as it is now, in place of the copy it holds (cal_keep). */
	keepCalibration(): Promise<Reply> {
		return this.request({ type: "cal_keep" });
	}

	/** What gs can flash: the declared folder's images, and the run in progress or the last one (a `firmware`). */
	listFirmware(): Promise<Reply> {
		return this.request({ type: "firmware_list" });
	}

	/** Flash an image from gs's declared folder, by name (commander only, the vehicle known disarmed). The answer
	 *  is only that it started; its lines and verdict arrive as flash_log and flash_done. */
	flash(name: string): Promise<Reply> {
		return this.request({ type: "flash", name });
	}

	saveScript(name: string, text: string): Promise<ScriptReply> {
		return this.ask(this.pendingScripts, COMMAND_TIMEOUT_MS, (id) => ({ type: "script_save", id, name, text }));
	}

	// gs answers these at once (nothing waits on the radio): a command's leash is plenty.
	private request(body: Record<string, unknown>): Promise<Reply> {
		return this.ask(this.pendingReplies, COMMAND_TIMEOUT_MS, (id) => ({ ...body, id }));
	}

	private failAllPending(reason: string) {
		const all: PendingMap<never>[] = [
			this.pending, this.pendingParams, this.pendingMissions, this.pendingReplies,
			this.pendingFence, this.pendingRally, this.pendingStatus, this.pendingScripts,
		];
		for (const pending of all) {
			for (const p of pending.values()) {
				clearTimeout(p.timer);
				p.reject(new Error(reason));
			}
			pending.clear();
		}
	}

	// The single transmit chokepoint. In VIEW mode nothing leaves the browser, so
	// a hosted build cannot command even if a UI guard were missed.
	private send(obj: unknown) {
		if (IS_VIEW) {
			if (process.env.NODE_ENV !== "production") {
				console.warn("telemetry: suppressed outbound message in view mode", obj);
			}
			return;
		}
		this.ws?.send(JSON.stringify(obj));
	}

	// --- lifecycle -----------------------------------------------------------

	private scheduleReconnect() {
		if (this.closed || this.reconnectTimer !== null) return;
		const delay = this.reconnectDelay * (0.8 + Math.random() * 0.4);
		this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
		this.reconnectTimer = window.setTimeout(() => {
			this.reconnectTimer = null;
			this.open();
		}, delay);
	}

	disconnect() {
		this.closed = true;
		if (this.reconnectTimer !== null) {
			window.clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		this.failAllPending("disconnected");
		$linkState.set("lost");
		$gsReachable.set(false);
		loseCommand(null, "disconnected from gs");
		this.ws?.close();
		this.ws = null;
	}
}

// Shared singleton, pinned on globalThis so a dev hot-reload of this module
// reuses the live socket instead of leaving the panels with an unconnected client.
const g = globalThis as { __telemetryClient?: TelemetryClient };
export const telemetryClient: TelemetryClient = g.__telemetryClient ?? (g.__telemetryClient = new TelemetryClient());

/** Whether a page loading may bid for command: not under automation, not opened in a background tab. */
export function autoClaimAllowed(nav: { webdriver?: boolean } | undefined = globalThis.navigator,
	doc: { visibilityState?: string } | undefined = globalThis.document): boolean {
	if (nav?.webdriver) return false;
	return doc?.visibilityState !== "hidden";
}
