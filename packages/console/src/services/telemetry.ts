import { JulianDate, SkyBox } from "cesium";
import { v4 as uuidv4 } from "uuid";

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
import { pushFrame, markLinkDiscontinuity, loadHistory, clearRun, type HistoryMessage } from "@/stores/aircraft.store";
import { resetDerived } from "@/stores/derived.store";
import { $viewerStore } from "@/stores/cesium.store";
import { applyDaylight } from "@/lib/renderQuality";
import { $linkState, $commander, $gsReachable } from "@/stores/link.store";
import { $commandToken, $tokenRequired } from "@/stores/token.store";
import { $replay } from "@/stores/replay.store";
import { pushStatus } from "@/stores/statustext.store";
/** MAV_SEVERITY_WARNING — what gs uses for its own operator notices. */
const SEVERITY_WARNING = 4;
import {
	upsertParam, upsertParams, setParamProgress, clearParams, markParamsStale,
} from "@/stores/params.store";
import {
	$missionCurrent,
	$missionProgress,
	$missionReached,
	setMissionItems,
	markPlanRead,
	clearPlanRead,
	setVehicleMission,
	receiveVehicleMission,
} from "@/stores/mission.store";
import { setFenceItems, setRallyItems, setVehicleFence } from "@/stores/geo.store";
import { $practice, $practiceMode, receiveSharedPlan } from "@/stores/ops.store";
import type { OpsPlan, PlannedFault, PracticeState } from "@/lib/ops";
import envs, { IS_VIEW } from "@/lib/envs";

// How long a command waits for its ack before we give up (gs retries internally
// a few times at ~1 s, so this is generous enough to cover that). When gs relays
// a MAV_RESULT_IN_PROGRESS (final:false), the wait re-arms to the longer value —
// gs itself allows 15 s for the final result.
const COMMAND_TIMEOUT_MS = 5000;
const COMMAND_IN_PROGRESS_TIMEOUT_MS = 20000;

// Reconnect backoff: fast first retry, then grow (with jitter so a room full of
// tablets doesn't hammer the hub in lockstep), reset once a socket opens.
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 10000;

// One in-flight command awaiting its ack (matched by id).
interface Pending {
	resolve: (ack: AckMessage) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

// One in-flight param_set awaiting its param_ack (matched by id).
interface PendingParam {
	resolve: (ack: ParamAckMessage) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

// A full param download can be slow (hundreds of params, re-requested gaps), so
// give param_set a longer leash than a command.
const PARAM_TIMEOUT_MS = 8000;

// A mission upload is the multi-item MISSION_COUNT/REQUEST/ITEM/ACK handshake (gs
// retransmits on timeout), so give it the longest leash. It is a leash on
// SILENCE, not on the whole transfer: every mission_progress re-arms it. gs
// itself only gives up on a stalled handshake, and PX4 pulls items one round
// trip at a time, so a long plan over a lossy 57600 radio outlasts any fixed
// total -- the console said "timeout" while the upload went on to succeed, and
// a second push then came back "busy".
const MISSION_TIMEOUT_MS = 20000;

// One mission_push awaiting its mission_ack (matched by id).
interface PendingMission {
	resolve: (ack: MissionAckMessage) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

// One fence_push / rally_push awaiting its ack (matched by id).
interface PendingTransfer {
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/** The silence timer on one plan transfer; see MISSION_TIMEOUT_MS. */
function armTransferTimer(
	pending: Map<string, PendingTransfer>,
	id: string,
	reject: (err: Error) => void,
): ReturnType<typeof setTimeout> {
	return setTimeout(() => {
		pending.delete(id);
		reject(new Error("timeout"));
	}, MISSION_TIMEOUT_MS);
}

// An ops_push or a practice request awaiting its reply. Both are answered at
// once by gs (nothing waits on the radio), so a command's leash is plenty.
interface PendingReply {
	resolve: (ack: { ok: boolean; text: string }) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export type PracticeRequest = "practice_start" | "practice_stop" | "fault_fire" | "fault_clear";

interface PendingGeo {
	resolve: (ack: FenceAckMessage | RallyAckMessage) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

// WebSocket client for the gs daemon. Carries two directions over one socket:
//   gs -> console: `telemetry` frames, `ack` responses, `link` state changes
//   console -> gs: `command` requests, and a `claim` to be the commander
// Auto-reconnects; pushes each telemetry frame into the aircraft store and drives
// the Cesium clock. Mirrors the source->store flow used by services/Satellite.ts.
export class TelemetryClient {
	private ws: WebSocket | null = null;
	private closed = false;
	private reconnectTimer: number | null = null;
	private reconnectDelay = RECONNECT_MIN_MS;
	private hadSession = false;
	// Commands sent but not yet acked, keyed by command id.
	private pending = new Map<string, Pending>();
	// param_set requests awaiting their param_ack, keyed by id (separate channel
	// from commands so a slow param write can't collide with a command ack).
	private pendingParams = new Map<string, PendingParam>();
	// mission_push requests awaiting their mission_ack, keyed by id.
	private pendingMissions = new Map<string, PendingMission>();
	// One in-flight status request. There is no id on the wire because there is
	// never more than one outstanding: it is a human asking a question.
	private pendingStatus: {
		resolve: (s: StatusMessage) => void;
		reject: (e: Error) => void;
		timer: ReturnType<typeof setTimeout>;
	} | null = null;
	// fence_push / rally_push requests awaiting their ack, keyed by id.
	private pendingFence = new Map<string, PendingGeo>();
	private pendingRally = new Map<string, PendingGeo>();
	// ops_push and practice_* requests awaiting ops_ack / practice_ack, by id.
	private pendingReplies = new Map<string, PendingReply>();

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
			// A synchronous throw (bad URL, mixed-content block) must not end the
			// retry loop for good.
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
				// Live-execution state from the previous socket is unknown now; the
				// plan the operator was editing is their own work and is left alone.
				$missionCurrent.set(null);
				$missionReached.set(null);
				$missionProgress.set(null);
				// The param table is NOT the operator's work — it is a read of the
				// vehicle, and gs cannot announce an event it missed. A dropped
				// socket is exactly a window where it was not watching: the daemon
				// may have restarted, the vehicle may have rebooted and reverted
				// unsaved writes, the radio may have been moved to another
				// aircraft. Keep the values, stop claiming they are current.
				markParamsStale();
				// Same reasoning for the plan panes: what the vehicle holds may
				// have changed while nobody was listening, so an empty panel
				// must go back to meaning "not asked" rather than "none".
				clearPlanRead();
				// And what the vehicle holds is no longer known: it may have
				// rebooted, or this may be a different aircraft.
				setVehicleMission(null);
				setVehicleFence(null);
				// gs may have restarted and forgotten the ops plan and the
				// session. If it still has them it says so on connect.
				receiveSharedPlan(null);
				$practice.set(null);
			}
			this.hadSession = true;
			// Bid to be the single active commander as soon as the socket is up, so
			// our commands are accepted (gs rejects non-commanders). Still
			// "connecting" until the first telemetry frame proves data is flowing.
			this.claim();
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
			// Discriminate on `type`. A message with no `type` is treated as a
			// telemetry frame for back-compat with the pre-envelope bridge.
			const type = (msg as { type?: string }).type;
			if (type === "ack") {
				this.resolveAck(msg as AckMessage);
			} else if (type === "link") {
				$linkState.set((msg as { state: LinkState }).state);
			} else if (type === "statustext") {
				const s = msg as { severity: number; text: string; t: number };
				pushStatus(s.severity, s.text, s.t);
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
				this.resolveParamAck(msg as ParamAckMessage);
			} else if (type === "mission") {
				// Readback after a pull: replace the editable plan wholesale.
				setMissionItems((msg as MissionMessage).items);
				markPlanRead("mission");
				// A readback is the one moment the draft and the vehicle provably
				// agree, so record it as what the vehicle holds.
				setVehicleMission((msg as MissionMessage).items);
				$missionProgress.set(null);
			} else if (type === "vehicle_mission") {
				// gs read the vehicle's plan on its own account (on arm, on a
				// change, after an upload). It is what the vehicle holds; the
				// draft follows only when there is no unsaved work in it.
				receiveVehicleMission((msg as VehicleMissionMessage).items);
				$missionProgress.set(null);
			} else if (type === "mission_progress") {
				const p = msg as { phase: "upload" | "download"; seq: number; count: number };
				$missionProgress.set({ phase: p.phase, seq: p.seq, count: p.count });
				if (p.count > 0 && p.seq + 1 >= p.count) $missionProgress.set(null);
				// gs runs one plan transfer at a time, so progress is progress
				// on whichever is pending (progress carries no request id).
				const transfers: Map<string, PendingTransfer>[] =
					[this.pendingMissions, this.pendingFence, this.pendingRally];
				for (const pending of transfers) {
					for (const [id, entry] of pending) {
						clearTimeout(entry.timer);
						entry.timer = armTransferTimer(pending, id, entry.reject);
					}
				}
			} else if (type === "mission_ack") {
				this.resolveMissionAck(msg as MissionAckMessage);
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
				this.resolveGeoAck(this.pendingFence, msg as FenceAckMessage);
			} else if (type === "rally_ack") {
				this.resolveGeoAck(this.pendingRally, msg as RallyAckMessage);
			} else if (type === "status") {
				const p = this.pendingStatus;
				if (p) {
					clearTimeout(p.timer);
					this.pendingStatus = null;
					p.resolve(msg as StatusMessage);
				}
			} else if (type === "commander") {
				// Another console took command. Said explicitly so this one can
				// grey out, rather than leaving the operator to discover it from
				// every action being rejected.
				const c = msg as { held?: boolean; text?: string };
				$commander.set(c.held === true);
				if (c.held !== true) {
					pushStatus(SEVERITY_WARNING,
						c.text || "another console took command", Date.now());
				}
			} else if (type === "vehicle_reboot") {
				// The autopilot restarted (on a bench or in HITL, constantly: every
				// restart, every flash). Params are the dangerous leftover — PX4
				// reverts anything that was not saved, so keeping the pre-reboot
				// values on screen shows an edit as applied when the vehicle has
				// dropped it. Drop the cache rather than show a value we cannot
				// vouch for, and say so in the log the operator is already reading.
				const r = msg as { bootMs?: number; t?: number };
				clearParams();
				// A reboot is a new run (every SITL run starts a fresh PX4): gs has
				// dropped its copy of the track, and so does the screen.
				clearRun();
				$missionCurrent.set(null);
				$missionReached.set(null);
				$missionProgress.set(null);
				pushStatus(SEVERITY_WARNING,
					"vehicle rebooted — parameters cleared, re-read them before trusting any value",
					r.t ?? Date.now());
			} else if (type === "ops") {
				receiveSharedPlan((msg as unknown as { plan: OpsPlan }).plan);
			} else if (type === "practice") {
				$practice.set(msg as unknown as PracticeState);
			} else if (type === "ops_ack" || type === "practice_ack") {
				const a = msg as unknown as { id: string; ok: boolean; text: string };
				this.noteAuthority(a);
				const p = this.pendingReplies.get(a.id);
				if (p) {
					clearTimeout(p.timer);
					this.pendingReplies.delete(a.id);
					p.resolve({ ok: a.ok, text: a.text });
				}
			} else if (type === "history") {
				// The run so far, sent once as this socket opens (gs track.py).
				loadHistory(msg as unknown as HistoryMessage);
			} else if (type === "telemetry" || type === undefined) {
				this.onTelemetry(msg as TelemetryFrame & { type?: string });
			} else {
				// A message type this build doesn't know (newer gs). Dropping it is the
				// only safe move: treating it as telemetry would blank the HUD and
				// wipe the trail.
				this.warnUnknown(type);
			}
		};

		ws.onclose = () => {
			if (this.ws !== ws) return; // a stale socket from before a reconnect
			// Only the console<->gs leg is down; the vehicle may be flying along fine.
			// Mark the link lost (HUD dot goes red) but keep the last frame, trail and
			// history on screen — wiping them on every WiFi blip was disorienting.
			$linkState.set("lost");
			$gsReachable.set(false);
			$commander.set(null); // authority is unknown again until we re-claim
			// The last frame, trail and history stay on screen (see above), but
			// nothing may pretend the gap did not happen:
			//
			//  - the flown/commanded paths and the sparklines must BREAK here. No
			//    `connected:false` frame is coming to trip the rising edge in
			//    aircraft.store, so the gap is marked explicitly; without it the
			//    path chorded straight across the outage.
			//  - derived geometry (AGL, wind, fence proximity, target distance)
			//    must GO. It is computed per frame and no frame will arrive to
			//    clear it, and unlike the raw cells it is not even dimmed when
			//    cold — a frozen clearance number read as current is the same lie
			//    as a frozen position reported alive.
			markLinkDiscontinuity();
			resetDerived();
			this.failAllPending("link closed");
			this.scheduleReconnect();
		};

		ws.onerror = () => {
			ws.close();
		};
	}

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
		// Prefer the daemon's explicit linkState; fall back to `connected` for the
		// pre-link-manager bridge.
		$linkState.set(frame.linkState ?? (frame.connected ? "alive" : "stale"));
		// Every frame of a replay says so, so joining or reloading mid-replay
		// still tells the truth. Latched off only by a frame that is not one.
		$replay.set(frame.replay === true);
		$practiceMode.set(frame.practice === true);
		pushFrame(frame as TelemetryFrame);

		if (frame.sunEpochMs !== undefined) {
			const viewer = $viewerStore.get();
			if (viewer && !viewer.isDestroyed()) {
				viewer.clock.currentTime = JulianDate.fromDate(new Date(frame.sunEpochMs));
				// Follow the daylight: the haze, the ground going dark, the stars
				// (renderQuality.applyDaylight). `daylight` is what anyone outside
				// sees; a crew console in practice is not sent `irradiance` (gs
				// SIM_TRUTH_KEYS). Cloud is SkyLayer's.
				const day = frame.daylight ?? (frame.irradiance !== undefined ? Math.min(1, frame.irradiance / 200) : undefined);
				if (day !== undefined) applyDaylight(viewer, day, () => SkyBox.createEarthSkyBox());
			}
		}
	}

	// --- commanding ----------------------------------------------------------

	/**
	 * Send a command and resolve with its ack (matched by id). Rejects on timeout
	 * or if the socket isn't open. The returned ack carries `ok`/`text`, so a
	 * rejected command (e.g. "not commander") resolves with ok:false rather than
	 * throwing — only transport failures reject.
	 */
	sendCommand(name: CommandName, args: Record<string, unknown> = {}): Promise<AckMessage> {
		return new Promise((resolve, reject) => {
			if (IS_VIEW) {
				// send() drops outbound frames in the read-only build, so without
				// this the promise would never settle: the caller would sit on a
				// spinner for the full timeout and then report "timeout", which is
				// not what happened.
				reject(new Error("read-only view"));
				return;
			}
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				reject(new Error("not connected"));
				return;
			}
			const id = uuidv4();
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error("timeout"));
			}, COMMAND_TIMEOUT_MS);
			this.pending.set(id, { resolve, reject, timer });
			this.send({ type: "command", id, name, args });
		});
	}

	private resolveAck(ack: AckMessage) {
		const p = this.pending.get(ack.id);
		if (!p) return; // unknown/duplicate ack
		clearTimeout(p.timer);
		if (ack.final === false) {
			// PX4 said IN_PROGRESS: the real verdict is still coming. Re-arm the
			// timeout for the long haul instead of resolving with a non-answer.
			p.timer = setTimeout(() => {
				this.pending.delete(ack.id);
				p.reject(new Error("timeout"));
			}, COMMAND_IN_PROGRESS_TIMEOUT_MS);
			return;
		}
		this.pending.delete(ack.id);
		p.resolve(ack);
	}

	/**
	 * Bid to be the single commander and confirm the outcome. gs replies with an
	 * AckMessage (text "commander" | "not commander") whose `ok` we mirror into
	 * $commander. If no reply arrives (older gs), $commander stays null and the UI
	 * treats authority optimistically. Fire-and-forget from the caller's view.
	 */
	private claim() {
		// On connect, BID — never take. A page merely loading must not pull
		// authority away from whoever is flying, which is exactly what would
		// happen if this shared the "Take command" path. See bid().
		void this.bid(false).catch(() => { /* no confirm — authority stays unknown */ });
	}

	/**
	 * Re-bid for command authority on demand, resolving true if this client now
	 * holds it.
	 *
	 * The automatic claim on connect is not enough on its own. gs grants authority
	 * to the FIRST claimer and holds it until that socket drops, so a second
	 * console tab, or a reload that raced the old socket's close, leaves this
	 * client permanently without it — and gs rejects every mission/fence upload
	 * and param write from a non-commander. Without a way to ask again, the only
	 * cure was to find and close the other tab, with nothing on screen saying so.
	 */
	takeCommand(): Promise<boolean> {
		// The operator pressed a button that says "Take command", which is them
		// stating the intent. gs honours `force` by moving authority and telling
		// the console that held it. Without the flag this re-sent a plain claim
		// that gs refused for the same reason it refused the first one, so the
		// button could not do the thing it was named after.
		return this.bid(true);
	}

	/** Ask for command authority. `force` is an explicit takeover (see
	 *  takeCommand); without it, gs grants only if authority is free. */
	private bid(force: boolean): Promise<boolean> {
		return new Promise((resolve, reject) => {
			if (IS_VIEW) {
				// The hosted view has no route back to the hub by design.
				$commander.set(false);
				reject(new Error("read-only view"));
				return;
			}
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				reject(new Error("not connected"));
				return;
			}
			const id = uuidv4();
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error("timeout"));
			}, COMMAND_TIMEOUT_MS);
			this.pending.set(id, {
				resolve: (ack) => {
					$commander.set(ack.ok);
					// gs says WHY it refused. "needs the hub token" is the one
					// refusal the operator can act on, so it drives a prompt
					// rather than the generic "another console holds command".
					$tokenRequired.set(!ack.ok && /token/i.test(ack.text || ""));
					resolve(ack.ok);
				},
				reject,
				timer,
			});
			// The token rides on the claim, which is the only message gs gates:
			// every privileged path already refuses a non-commander, so one
			// secret at the door covers commands, parameter writes and plan
			// uploads. Empty is normal -- a hub running without a token accepts
			// it and announces that it is doing so.
			const token = $commandToken.get();
			this.send({ type: "claim", id, ...(force ? { force: true } : {}),
				...(token ? { token } : {}) });
		});
	}

	// --- parameters (Phase 2) ------------------------------------------------

	/** Ask the daemon what it currently believes — see StatusMessage.
	 *
	 *  Deliberately not wired to a store or polled: this is a diagnostic for a
	 *  person with a question, and a 1 Hz poll of it would be exactly the kind
	 *  of idle traffic a telemetry radio does not have room for. Call it from
	 *  the console, or read it from the daemon's own log line. */
	status(): Promise<StatusMessage> {
		return new Promise((resolve, reject) => {
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				reject(new Error("not connected"));
				return;
			}
			const timer = setTimeout(() => {
				this.pendingStatus = null;
				reject(new Error("timeout"));
			}, COMMAND_TIMEOUT_MS);
			this.pendingStatus = { resolve, reject, timer };
			this.send({ type: "status" });
		});
	}

	/** Request the full PX4 parameter list; results stream into the params store. */
	refreshParams() {
		// NOT clearParams(). gs dedupes a refresh request while one is already
		// walking the list (deliberately -- two tabs pressing Refresh must not
		// double the radio load), so clearing here threw away the values
		// already received and left the table holding only the TAIL of the walk
		// that was already running. gs then reported done, 720 of 720, and the
		// editor showed a partial table with no error at all.
		//
		// MEASURED against real PX4, 720 parameters: a raw client that was
		// listening from the start received all 721 names, while the browser's
		// table held 121 on one run and 361 on another -- whatever happened to
		// arrive after the clear.
		//
		// Overwriting in place is correct instead: a walk sends every
		// parameter, so the table is complete when it finishes either way. A
		// parameter that vanished from the vehicle would linger, which cannot
		// happen without new firmware -- and swapping vehicles reconnects the
		// socket, which does clear it.
		this.send({ type: "param_refresh" });
	}

	/**
	 * Write one parameter and resolve with its param_ack (matched by id). Like
	 * sendCommand, a gs-rejected write resolves with ok:false; only transport
	 * failures / timeout reject.
	 */
	setParam(name: string, value: number, ptype?: number): Promise<ParamAckMessage> {
		return new Promise((resolve, reject) => {
			if (IS_VIEW) {
				// send() drops outbound frames in the read-only build, so without
				// this the promise would never settle: the caller would sit on a
				// spinner for the full timeout and then report "timeout", which is
				// not what happened.
				reject(new Error("read-only view"));
				return;
			}
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				reject(new Error("not connected"));
				return;
			}
			const id = uuidv4();
			const timer = setTimeout(() => {
				this.pendingParams.delete(id);
				reject(new Error("timeout"));
			}, PARAM_TIMEOUT_MS);
			this.pendingParams.set(id, { resolve, reject, timer });
			this.send({ type: "param_set", id, name, value, ptype });
		});
	}

	/**
	 * Set a MAVLink message's rate (hz=0 stops it), and report what came back.
	 *
	 * This used to be fire-and-forget over `{type:"stream"}`: PX4's COMMAND_ACK
	 * arrived at gs, matched nothing, and was dropped, so a rate the autopilot
	 * refused or capped looked exactly like one it took. It now rides the
	 * ordinary command path, which means retries, a real result
	 * (accepted / unsupported / denied) and a timeout that says "timeout".
	 *
	 * Not a local display preference: it changes what the VEHICLE transmits,
	 * for every client, out of a finite link budget — so gs gates it on command
	 * authority and may clamp the rate. Both show up in the ack.
	 *
	 * Resolves with the ack, ok:false included — only a transport failure or a
	 * timeout rejects, matching sendCommand.
	 */
	setStream(msgId: number, hz: number): Promise<AckMessage> {
		return this.sendCommand("set_message_interval", { msgId, hz });
	}

	private resolveParamAck(ack: ParamAckMessage) {
		const p = this.pendingParams.get(ack.id);
		if (!p) return;
		clearTimeout(p.timer);
		this.pendingParams.delete(ack.id);
		p.resolve(ack);
	}

	// --- missions (Phase 4) --------------------------------------------------

	/**
	 * Upload a mission and resolve with its mission_ack (matched by id). Like
	 * sendCommand, a gs/PX4-rejected mission resolves with ok:false; only transport
	 * failures / timeout reject. Re-uploading mid-flight is just another push.
	 */
	pushMission(items: MissionItem[]): Promise<MissionAckMessage> {
		return new Promise((resolve, reject) => {
			if (IS_VIEW) {
				// send() drops outbound frames in the read-only build, so without
				// this the promise would never settle: the caller would sit on a
				// spinner for the full mission timeout and then report "timeout",
				// which is not what happened.
				reject(new Error("read-only view"));
				return;
			}
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				reject(new Error("not connected"));
				return;
			}
			const id = uuidv4();
			const timer = armTransferTimer(this.pendingMissions, id, reject);
			// An ACCEPTED upload is the other moment the two provably agree.
			// Recorded from the items that were actually sent, not from the draft
			// as it stands when the ack arrives -- the operator may have kept
			// editing during the handshake, which over a radio takes seconds.
			const sent = items.map((it) => ({ ...it }));
			this.pendingMissions.set(id, {
				resolve: (ack) => {
					if (ack.ok) setVehicleMission(sent);
					resolve(ack);
				},
				reject, timer,
			});
			this.send({ type: "mission_push", id, items });
		});
	}

	/** Download the vehicle's current mission; it arrives as a `mission` message. */
	pullMission() {
		this.send({ type: "mission_pull" });
	}

	/** Jump the active mission item (MISSION_SET_CURRENT). Fire-and-forget. */
	setCurrentMissionItem(seq: number) {
		this.send({ type: "mission_set_current", seq });
	}

	// gs rejects a write from a non-commander by NAME, and that reply is the only
	// place the loss of authority shows up — a claim granted at connect can be
	// stale by now. Mirroring it into $commander means the panels can say why an
	// upload failed and offer to take command, instead of reporting a bare
	// "rejected".
	private noteAuthority(ack: { ok: boolean; text?: string }) {
		if (!ack.ok && ack.text === "not commander") $commander.set(false);
		else if (ack.ok) $commander.set(true);
	}

	private resolveMissionAck(ack: MissionAckMessage) {
		this.noteAuthority(ack);
		const p = this.pendingMissions.get(ack.id);
		if (!p) return; // pull-side acks carry no id / unknown — ignore
		clearTimeout(p.timer);
		this.pendingMissions.delete(ack.id);
		p.resolve(ack);
	}

	// --- geofence + rally (Phase 4 extension) --------------------------------

	/** Upload a geofence and resolve with its fence_ack (matched by id). */
	pushFence(items: FenceItem[]): Promise<FenceAckMessage> {
		return this.pushGeo("fence_push", this.pendingFence, items) as Promise<FenceAckMessage>;
	}
	/** Download the vehicle's geofence; arrives as a `fence` message. */
	pullFence() {
		this.send({ type: "fence_pull" });
	}
	/** Upload rally points and resolve with its rally_ack (matched by id). */
	pushRally(items: RallyItem[]): Promise<RallyAckMessage> {
		return this.pushGeo("rally_push", this.pendingRally, items) as Promise<RallyAckMessage>;
	}
	/** Download the vehicle's rally points; arrives as a `rally` message. */
	pullRally() {
		this.send({ type: "rally_pull" });
	}

	// Shared fence/rally upload: same id-matched-ack handshake as pushMission.
	private pushGeo(
		type: "fence_push" | "rally_push",
		pending: Map<string, PendingGeo>,
		items: FenceItem[] | RallyItem[],
	): Promise<FenceAckMessage | RallyAckMessage> {
		return new Promise((resolve, reject) => {
			if (IS_VIEW) {
				// send() drops outbound frames in the read-only build, so without
				// this the promise would never settle: the caller would sit on a
				// spinner for the full mission timeout and then report "timeout",
				// which is not what happened.
				reject(new Error("read-only view"));
				return;
			}
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				reject(new Error("not connected"));
				return;
			}
			const id = uuidv4();
			const timer = armTransferTimer(pending, id, reject);
			// An accepted fence push is the other moment the draft and the
			// vehicle provably agree. From the items SENT, for the same reason as
			// the mission: the handshake takes seconds over a radio and the
			// operator may keep dragging vertices during it.
			const sent = items.map((it) => ({ ...it }));
			pending.set(id, {
				resolve: (ack) => {
					if (ack.ok && type === "fence_push") setVehicleFence(sent as FenceItem[]);
					resolve(ack);
				},
				reject, timer,
			});
			this.send({ type, id, items });
		});
	}

	// --- ops plan + practice (gs/practice.py) -----------------------------------

	/** Share an ops plan: gs holds it and hands it to every console. */
	pushOps(plan: OpsPlan): Promise<{ ok: boolean; text: string }> {
		return this.request({ type: "ops_push", plan });
	}

	/** Start or stop the practice session, or fire or clear one of its faults. */
	practice(type: PracticeRequest, faultId?: string): Promise<{ ok: boolean; text: string }> {
		return this.request(faultId === undefined ? { type } : { type, faultId });
	}

	/** Break something now: one fault, fired at once, starting a session if
	 *  none is running (gs Practice.inject). */
	injectFault(fault: PlannedFault): Promise<{ ok: boolean; text: string }> {
		return this.request({ type: "fault_inject", fault });
	}

	private request(body: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
		return new Promise((resolve, reject) => {
			if (IS_VIEW) {
				reject(new Error("read-only view"));
				return;
			}
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				reject(new Error("not connected"));
				return;
			}
			const id = uuidv4();
			const timer = setTimeout(() => {
				this.pendingReplies.delete(id);
				reject(new Error("timeout"));
			}, COMMAND_TIMEOUT_MS);
			this.pendingReplies.set(id, { resolve, reject, timer });
			this.send({ ...body, id });
		});
	}

	private resolveGeoAck(pending: Map<string, PendingGeo>, ack: FenceAckMessage | RallyAckMessage) {
		this.noteAuthority(ack);
		const p = pending.get(ack.id);
		if (!p) return; // pull-side / unknown
		clearTimeout(p.timer);
		pending.delete(ack.id);
		p.resolve(ack);
	}

	private failAllPending(reason: string) {
		for (const [, p] of this.pending) {
			clearTimeout(p.timer);
			p.reject(new Error(reason));
		}
		this.pending.clear();
		for (const [, p] of this.pendingParams) {
			clearTimeout(p.timer);
			p.reject(new Error(reason));
		}
		this.pendingParams.clear();
		for (const [, p] of this.pendingMissions) {
			clearTimeout(p.timer);
			p.reject(new Error(reason));
		}
		this.pendingMissions.clear();
		for (const [, p] of this.pendingReplies) {
			clearTimeout(p.timer);
			p.reject(new Error(reason));
		}
		this.pendingReplies.clear();
		for (const m of [this.pendingFence, this.pendingRally]) {
			for (const [, p] of m) {
				clearTimeout(p.timer);
				p.reject(new Error(reason));
			}
			m.clear();
		}
		// A status request outstanding when the link goes is not in `pending`
		// (there is no id on the wire for it), so without this it would sit
		// unsettled until its own 5 s timeout — or forever, on disconnect, where
		// no timer fires because the socket is gone. Every other request type is
		// settled here; this one has to be too.
		if (this.pendingStatus) {
			clearTimeout(this.pendingStatus.timer);
			this.pendingStatus.reject(new Error(reason));
			this.pendingStatus = null;
		}
	}

	// The single transmit chokepoint. In VIEW mode nothing leaves the browser,
	// so a hosted build cannot command even if a UI guard were missed or a
	// console user called a client method by hand. The relay also has no route
	// back to the hub, so this is belt and braces on top of the topology.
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
		$commander.set(null);
		this.ws?.close();
		this.ws = null;
	}
}

// Shared singleton: Aircraft.tsx owns its connect/disconnect lifecycle, and the
// command controls (CommandBar) send over the same socket. Pinned on globalThis
// so a dev hot-reload of this module reuses the live socket instead of leaving
// the panels holding a fresh, unconnected client.
const g = globalThis as { __telemetryClient?: TelemetryClient };
export const telemetryClient: TelemetryClient = g.__telemetryClient ?? (g.__telemetryClient = new TelemetryClient());
